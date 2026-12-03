import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { test, type TestContext } from "node:test";
import { splitCommand } from "../../src/ops/self-repair-install.ts";
import {
	assertGitRepo, createWorktree, diffNameStatus, diffStat, diskFreeMb, ffMerge,
	fileDiff, GIT_TIMEOUT_MS, headCommit, hostExec, isClean, listAutofixBranches,
	nodeModulesSymlink, normalizeCommit, pruneAutofixBranches, removeWorktree, resetTo,
	unpushedCount,
} from "../../src/ops/self-repair-git.ts";

const exec = promisify(execFile);

/** 建一个带初始提交的真实 git 仓库（局部 user 配置，供 commit 用）。 */
export async function initRepo(t: TestContext, name = "repo"): Promise<string> {
	const dir = path.join(mkdtempSync(path.join(tmpdir(), "mpb-srgit-test-")), name);
	mkdirSync(dir, { recursive: true });
	t.after(() => rmSync(path.dirname(dir), { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
	const runGit = async (args: string[]) => { await exec("git", args, { cwd: dir }); };
	await runGit(["init", "-q", "-b", "main"]);
	await runGit(["config", "user.email", "t@example.invalid"]);
	await runGit(["config", "user.name", "tester"]);
	mkdirSync(path.join(dir, "src"), { recursive: true });
	writeFileSync(path.join(dir, "README.md"), "base\n");
	writeFileSync(path.join(dir, "src", "app.ts"), "export const x = 1;\n");
	await runGit(["add", "-A"]);
	await runGit(["commit", "-q", "-m", "init"]);
	return dir;
}

const run = hostExec;

async function currentBranchOf(dir: string): Promise<string> {
	return (await exec("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd: dir })).stdout.trim();
}

test("git 助手：worktree 生命周期 + diff + 规范化提交 + ff 合并 + reset", async (t) => {
	const repo = await initRepo(t);
	await assertGitRepo(run, repo);
	const base = await headCommit(run, repo);
	assert.match(base, /^[0-9a-f]{40}$/);
	assert.equal(await isClean(run, repo), true);
	const worktree = path.join(path.dirname(repo), "wt");
	const branch = "autofix/test-1";
	await createWorktree(run, { repoDir: repo, worktreeDir: worktree, branch, baseCommit: base });
	assert.equal(await currentBranchOf(worktree), branch);
	// worktree 里改 tracked 文件 → diff 可见
	writeFileSync(path.join(worktree, "README.md"), "changed\n");
	const files = await diffNameStatus(run, worktree, base);
	assert.deepEqual(files, [{ status: "M", file: "README.md" }]);
	assert.match(await diffStat(run, worktree, base), /README\.md/);
	const diffText = await fileDiff(run, worktree, base, "README.md", 3000);
	assert.match(diffText, /changed/);
	// 规范化提交：作者固定 + no-verify
	const toCommit = await normalizeCommit(run, worktree, { message: "fix: test" });
	assert.notEqual(toCommit, base);
	const author = (await exec("git", ["log", "-1", "--format=%an <%ae>"], { cwd: worktree })).stdout.trim();
	assert.equal(author, "MiniPiBot Self-Repair <self-repair@minipibot.invalid>");
	// 主仓 ff 合并 → HEAD 前进
	await ffMerge(run, repo, toCommit);
	assert.equal(await headCommit(run, repo), toCommit);
	// reset 回基线
	await resetTo(run, repo, base);
	assert.equal(await headCommit(run, repo), base);
	// 分歧 ff-only 拒绝
	writeFileSync(path.join(repo, "src", "app.ts"), "export const x = 2;\n");
	await exec("git", ["commit", "-aqm", "diverge"], { cwd: repo });
	await assert.rejects(ffMerge(run, repo, toCommit));
	await resetTo(run, repo, base);
	// 清理 worktree
	await removeWorktree(run, repo, worktree, { force: true });
	assert.ok(!existsSync(worktree));
});

test("unpushedCount / autofix 分支环形治理 / 磁盘预检", async (t) => {
	const repo = await initRepo(t);
	const base = await headCommit(run, repo);
	// origin ref 不存在 → catch → 0
	assert.equal(await unpushedCount(run, repo, "origin/main"), 0);
	const wt = path.join(path.dirname(repo), "wt2");
	await createWorktree(run, { repoDir: repo, worktreeDir: wt, branch: "autofix/count-1", baseCommit: base });
	writeFileSync(path.join(wt, "README.md"), "one\n");
	await normalizeCommit(run, wt, { message: "one" });
	writeFileSync(path.join(wt, "README.md"), "two\n");
	await normalizeCommit(run, wt, { message: "two" });
	// 把 main（仓库 HEAD）快进到分支顶端，再造 origin/main 指向 base → 未推送计数 2
	await exec("git", ["merge", "--ff-only", "autofix/count-1"], { cwd: repo });
	await exec("git", ["update-ref", "refs/remotes/origin/main", base], { cwd: repo });
	assert.equal(await unpushedCount(run, repo, "origin/main"), 2);
	// 分支治理：13 个分支只保留最近 10
	for (let i = 0; i < 12; i++) {
		await exec("git", ["branch", `autofix/keep-${String(i).padStart(2, "0")}`], { cwd: repo });
	}
	const branches = await listAutofixBranches(run, repo);
	assert.equal(branches.length, 13); // count-1 + keep-00..11
	const removed = await pruneAutofixBranches(run, repo, 10);
	assert.equal(removed.length, 3);
	assert.equal((await listAutofixBranches(run, repo)).length, 10);
	await removeWorktree(run, repo, wt, { force: true });
	assert.ok(diskFreeMb(repo) > 0);
});

test("nodeModulesSymlink：主仓无 node_modules 跳过；有则建立目录链接", async (t) => {
	const repo = await initRepo(t);
	const wt = path.join(path.dirname(repo), "wt3");
	await createWorktree(run, { repoDir: repo, worktreeDir: wt, branch: "autofix/nm", baseCommit: await headCommit(run, repo) });
	nodeModulesSymlink(wt, repo); // 主仓无 node_modules → no-op
	assert.ok(!existsSync(path.join(wt, "node_modules")));
	mkdirSync(path.join(repo, "node_modules"), { recursive: true });
	writeFileSync(path.join(repo, "node_modules", "index.js"), "module.exports = 1;\n");
	nodeModulesSymlink(wt, repo);
	assert.ok(existsSync(path.join(wt, "node_modules", "index.js")));
	await removeWorktree(run, repo, wt, { force: true });
});

test("splitCommand：空白切分直跑 argv，shell 元字符拒绝", () => {
	assert.deepEqual(splitCommand("npm run build"), ["npm", "run", "build"]);
	assert.deepEqual(splitCommand("  /usr/bin/make   -j2  "), ["/usr/bin/make", "-j2"]);
	for (const bad of ["a && b", "a; b", "a | b", "a > out", "a < in", "echo $(x)", "echo `x`", 'echo "x"', "a\nb", "a & b", "echo $HOME"]) {
		assert.throws(() => splitCommand(bad), /shell 元字符/, `应拒绝：${bad}`);
	}
});

test("hostExec：git 正常执行；失败时错误携带 stdout/stderr", async (t) => {
	const repo = await initRepo(t);
	const ok = await run("git", ["rev-parse", "HEAD"], GIT_TIMEOUT_MS, repo);
	assert.match(ok.stdout.trim(), /^[0-9a-f]{40}$/);
	await assert.rejects(
		run("git", ["rev-parse", "definitely-not-a-ref"], GIT_TIMEOUT_MS, repo),
		(err: Error & { stdout?: string }) => typeof err.stdout === "string",
	);
});
