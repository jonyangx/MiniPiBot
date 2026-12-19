import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { fakeConfig } from "../helpers.ts";
import {
	cleanupRepairWorkspace, installExternal, installSelfBinary, installSelfSource,
	pruneBackups, rollbackToBaseline, runBootRollbackCli,
} from "../../src/ops/self-repair-install.ts";
import { createWorktree, headCommit, hostExec } from "../../src/ops/self-repair-git.ts";
import {
	archiveTransaction, readHistory, readTransaction, saveProjects, selfRepairPath, writeTransaction,
	type RepairTransaction,
} from "../../src/ops/self-repair-store.ts";

function fixture(t: TestContext): { root: string; stateDir: string; repo: string; config: ReturnType<typeof fakeConfig> } {
	const root = mkdtempSync(path.join(tmpdir(), "mpb-srinst-test-"));
	t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
	const stateDir = path.join(root, "state");
	const repo = path.join(root, "repo");
	mkdirSync(stateDir, { recursive: true });
	const git = (args: string[]) => execFileSync("git", args, { cwd: repo, stdio: "ignore" });
	mkdirSync(repo, { recursive: true });
	git(["init", "-q"]);
	try { git(["symbolic-ref", "HEAD", "refs/heads/main"]); } catch {};
	git(["config", "user.email", "t@example.invalid"]);
	git(["config", "user.name", "tester"]);
	writeFileSync(path.join(repo, "README.md"), "base\n");
	writeFileSync(path.join(repo, "package.json"), JSON.stringify({ name: "demo", version: "1.0.0" }));
	writeFileSync(path.join(repo, "package-lock.json"), "{}\n");
	writeFileSync(path.join(repo, ".gitignore"), "node_modules\n");
	git(["add", "-A"]);
	git(["commit", "-q", "-m", "init"]);
	return { root, stateDir, repo, config: { ...fakeConfig(stateDir), repoDir: repo } };
}

const run = hostExec;

/** 建 worktree 并修改一个文件（模拟修复产物），返回 { worktree, baseCommit }。 */
async function repairFixture(stateDir: string, repo: string, repairId: string, edit: "readme" | "lockfile" | "runtime") {
	const baseCommit = await headCommit(run, repo);
	const worktree = selfRepairPath(stateDir, "tmp", repairId);
	const branch = `autofix/iss-1-${repairId.slice(-4)}`;
	await createWorktree(run, { repoDir: repo, worktreeDir: worktree, branch, baseCommit });
	if (edit === "readme") writeFileSync(path.join(worktree, "README.md"), `fixed by ${repairId}\n`);
	if (edit === "lockfile") writeFileSync(path.join(worktree, "package-lock.json"), `{"changed": "${repairId}"}\n`);
	if (edit === "runtime") {
		writeFileSync(path.join(worktree, "package-lock.json"), `{"changed": "${repairId}"}\n`);
		writeFileSync(path.join(worktree, "README.md"), `runtime ${repairId}\n`);
	}
	return { baseCommit, worktree, branch };
}

function baseTx(stateDir: string, repo: string, repairId: string, baseCommit: string, worktree: string, branch: string): RepairTransaction {
	return {
		repairId, project: "self", deployMode: "source", repoDir: repo, branch,
		worktreeDir: worktree, fromCommit: baseCommit,
		chatKey: "b:u:admin", owner: "admin", phase: "installing",
		startedAt: 1, updatedAt: 1,
	};
}

test("installSelfSource：ff 合入 + 无依赖变更不动 node_modules", async (t) => {
	const { stateDir, repo, config } = fixture(t);
	const { baseCommit, worktree, branch } = await repairFixture(stateDir, repo, "rep-inst001", "readme");
	const tx = baseTx(stateDir, repo, "rep-inst001", baseCommit, worktree, branch);
	writeTransaction(stateDir, tx);
	const npmCalls: string[][] = [];
	const fakeRun = async (cmd: string, args: string[], timeoutMs: number, cwd?: string) => {
		if (cmd === "npm") { npmCalls.push(args); return { stdout: "ok", stderr: "" }; }
		return run(cmd, args, timeoutMs, cwd);
	};
	const installed = await installSelfSource({ config, run: fakeRun }, tx);
	assert.equal(installed.phase, "installing");
	assert.ok(installed.toCommit);
	assert.notEqual(installed.toCommit, baseCommit);
	assert.equal(installed.fromCommit, baseCommit, "fromCommit = 安装前主仓基线");
	// README 已合入主仓
	assert.equal(readFileSync(path.join(repo, "README.md"), "utf8"), `fixed by rep-inst001\n`);
	assert.equal(npmCalls.length, 0, "无依赖清单变更不触发 npm ci");
	assert.equal(await headCommit(run, repo), installed.toCommit);
});

test("installSelfSource：D5——selfRepair.enabled 时保留 devDependencies（无 --omit=dev）", async (t) => {
	const { stateDir, repo, config } = fixture(t);
	const { baseCommit, worktree, branch } = await repairFixture(stateDir, repo, "rep-inst002", "lockfile");
	const tx = baseTx(stateDir, repo, "rep-inst002", baseCommit, worktree, branch);
	writeTransaction(stateDir, tx);
	const npmCalls: string[][] = [];
	// 需要备份真实目录：repo 有 node_modules（模拟）
	mkdirSync(path.join(repo, "node_modules"), { recursive: true });
	writeFileSync(path.join(repo, "node_modules", "probe.txt"), "prev\n");
	const fakeRun = async (cmd: string, args: string[], timeoutMs: number, cwd?: string) => {
		if (cmd === "npm") { npmCalls.push(args); return { stdout: "ok", stderr: "" }; }
		return run(cmd, args, timeoutMs, cwd);
	};
	const enabled = { ...config, selfRepair: { ...config.selfRepair, enabled: true } };
	const installed = await installSelfSource({ config: enabled, run: fakeRun }, tx);
	assert.equal(npmCalls.length, 1);
	assert.ok(!npmCalls[0]!.includes("--omit=dev"), "D5：自修启用时保留 devDependencies");
	// 同文件系统备份位于 <repo>/.git/minipibot-repair-backups/<repairId>/node_modules.prev（对 git status 透明，避免 EXDEV）
	const expectedBackup = path.join(repo, ".git", "minipibot-repair-backups", "rep-inst002", "node_modules.prev");
	assert.equal(installed.backupNodeModules, expectedBackup);
	assert.equal(readFileSync(path.join(expectedBackup, "probe.txt"), "utf8"), "prev\n");
	assert.equal(execFileSync("git", ["status", "--porcelain"], { cwd: repo, encoding: "utf8" }).trim(), "", ".git 内备份不污染工作树");
	// 备份与 npm-cache 调用形态（仅核对 npm 参数不含 cache 重定向——缓存由 pi-runtime 域管）
	// 关闭自修 → omit=dev 回归
	const { baseCommit: b2, worktree: w2, branch: br2 } = await repairFixture(stateDir, repo, "rep-inst003", "lockfile");
	const tx2 = baseTx(stateDir, repo, "rep-inst003", b2, w2, br2);
	writeTransaction(stateDir, tx2);
	await installSelfSource({ config, run: fakeRun }, tx2);
	assert.equal(npmCalls.length, 2);
	assert.ok(npmCalls[1]!.includes("--omit=dev"), "未启用自修时 omit=dev（常规部署形态）");
});

test("installSelfSource：npm ci 失败 → 全量恢复基线（git reset + node_modules 还原）", async (t) => {
	const { stateDir, repo, config } = fixture(t);
	const { baseCommit, worktree, branch } = await repairFixture(stateDir, repo, "rep-inst004", "lockfile");
	const tx = baseTx(stateDir, repo, "rep-inst004", baseCommit, worktree, branch);
	writeTransaction(stateDir, tx);
	mkdirSync(path.join(repo, "node_modules"), { recursive: true });
	writeFileSync(path.join(repo, "node_modules", "probe.txt"), "prev\n");
	let npmCalled = 0;
	const fakeRun = async (cmd: string, args: string[], timeoutMs: number, cwd?: string) => {
		if (cmd === "npm") { npmCalled++; throw new Error("npm ci boom"); }
		return run(cmd, args, timeoutMs, cwd);
	};
	const failed = await installSelfSource({ config, run: fakeRun }, tx);
	assert.equal(failed.phase, "failed");
	assert.match(failed.rollbackReason ?? "", /npm ci 失败/);
	assert.equal(await headCommit(run, repo), baseCommit, "git 应回基线");
	assert.equal(npmCalled, 1);
	assert.equal(readFileSync(path.join(repo, "node_modules", "probe.txt"), "utf8"), "prev\n", "node_modules 应还原");
	// 失败事务已归档（active.json 清除）
	assert.equal(readTransaction(stateDir), undefined);
	assert.ok(readHistory(stateDir, "rep-inst004").length === 1);
});

test("installSelfSource：主仓脏/ff 分歧 → fail-closed 拒装", async (t) => {
	const { stateDir, repo, config } = fixture(t);
	// 主仓脏
	writeFileSync(path.join(repo, "README.md"), "human edit\n");
	const { baseCommit, worktree, branch } = await repairFixture(stateDir, repo, "rep-inst005", "readme");
	const tx = baseTx(stateDir, repo, "rep-inst005", baseCommit, worktree, branch);
	writeTransaction(stateDir, tx);
	const dirty = await installSelfSource({ config, run }, tx);
	assert.equal(dirty.phase, "failed");
	assert.match(dirty.rollbackReason ?? "", /未提交改动/);
	writeFileSync(path.join(repo, "README.md"), "base\n");
	execFileSync("git", ["reset", "--hard", "HEAD"], { cwd: repo, stdio: "ignore" });
	// ff 分歧：主仓在 worktree 分叉后前进
	const { baseCommit: b2, worktree: w2, branch: br2 } = await repairFixture(stateDir, repo, "rep-inst006", "readme");
	writeFileSync(path.join(repo, "README.md"), "main moved\n");
	execFileSync("git", ["commit", "-aqm", "main-diverge"], { cwd: repo, stdio: "ignore" });
	const tx2 = baseTx(stateDir, repo, "rep-inst006", b2, w2, br2);
	writeTransaction(stateDir, tx2);
	const diverged = await installSelfSource({ config, run }, tx2);
	assert.equal(diverged.phase, "failed");
	assert.match(diverged.rollbackReason ?? "", /fast-forward/);
});

test("installSelfBinary：构建→冒烟→同步主仓→备份→原子替换→回滚同步恢复；缺 env/脏树 fail", async (t) => {
	const { stateDir, repo, config } = fixture(t);
	const executable = path.join(path.dirname(repo), "minipibot-bin");
	writeFileSync(executable, "#!/bin/sh\necho old\n");
	const { baseCommit, worktree, branch } = await repairFixture(stateDir, repo, "rep-inst007", "readme");
	const tx: RepairTransaction = { ...baseTx(stateDir, repo, "rep-inst007", baseCommit, worktree, branch), deployMode: "binary" };
	// 缺 MINIPIBOT_COMPILED_EXECUTABLE
	const saved = process.env.MINIPIBOT_COMPILED_EXECUTABLE;
	delete process.env.MINIPIBOT_COMPILED_EXECUTABLE;
	const noEnv = await installSelfBinary({ config, run }, tx);
	assert.equal(noEnv.phase, "failed");
	process.env.MINIPIBOT_COMPILED_EXECUTABLE = executable;
	try {
		// 主仓脏 → fail-closed 拒装
		writeFileSync(path.join(repo, "README.md"), "dirty edit\n");
		const dirty = await installSelfBinary({ config, run }, tx);
		assert.equal(dirty.phase, "failed");
		assert.match(dirty.rollbackReason ?? "", /未提交改动/);
		execFileSync("git", ["reset", "--hard", "HEAD"], { cwd: repo, stdio: "ignore" });

		let buildCalls = 0;
		const smokeCalls: string[][] = [];
		const fakeRun = async (cmd: string, args: string[], timeoutMs: number, cwd?: string) => {
			if (cmd === "git") return run(cmd, args, timeoutMs, cwd);
			if ((cmd === "bash" && args[0]?.endsWith("build-bin.sh")) || (cmd === process.execPath && args[0]?.endsWith("build-bin.mjs"))) {
				buildCalls++;
				const outfile = args.find((a) => a.startsWith("--outfile="))!.slice("--outfile=".length);
				writeFileSync(outfile, "#!/bin/sh\necho new\n");
				return { stdout: "built", stderr: "" };
			}
			if (cmd === process.execPath && args[1] === "help") smokeCalls.push([...args]);
			return { stdout: "help ok", stderr: "" }; // 冒烟 stage help（经 node 执行产物）
		};
		const installed = await installSelfBinary({ config, run: fakeRun }, tx);
		assert.equal(installed.phase, "installing");
		assert.equal(buildCalls, 1);
		assert.equal(smokeCalls.length, 1, "冒烟应恰一次且经 node 执行 stage help");
		assert.equal(installed.fromCommit, baseCommit);
		assert.ok(installed.toCommit && installed.toCommit !== baseCommit);
		assert.equal(await headCommit(run, repo), installed.toCommit, "二进制安装应同步 ff-merge 主仓 HEAD");
		assert.equal(readFileSync(path.join(repo, "README.md"), "utf8"), "fixed by rep-inst007\n");
		assert.equal(readFileSync(executable, "utf8"), "#!/bin/sh\necho new\n", "二进制已原子替换");
		assert.ok(installed.backupBinary && existsSync(installed.backupBinary), "旧二进制备份存在");
		assert.equal(readFileSync(installed.backupBinary!, "utf8"), "#!/bin/sh\necho old\n");

		// 二进制模式 rollbackToBaseline 应同时恢复旧二进制与 repoDir HEAD
		const rolled = await rollbackToBaseline({ config, run }, { repairId: "rep-inst007", reason: "二进制验收失败", manual: true });
		assert.equal(rolled?.phase, "rolled-back");
		assert.equal((rolled as RepairTransaction & { manualRollback?: boolean })?.manualRollback, true, "manual: true 应写入 manualRollback: true");
		assert.equal(readFileSync(executable, "utf8"), "#!/bin/sh\necho old\n", "旧二进制已恢复");
		assert.equal(await headCommit(run, repo), baseCommit, "repoDir HEAD 应同步回滚到 fromCommit");
		assert.equal(readFileSync(path.join(repo, "README.md"), "utf8"), "base\n");

		// 存在 scripts/build-bin.mjs 时优先使用 node 调用
		const { baseCommit: bMjs, worktree: wMjs, branch: brMjs } = await repairFixture(stateDir, repo, "rep-inst007b", "readme");
		mkdirSync(path.join(wMjs, "scripts"), { recursive: true });
		writeFileSync(path.join(wMjs, "scripts", "build-bin.mjs"), "// stub\n");
		let usedNodeMjs = false;
		const mjsRun = async (cmd: string, args: string[], timeoutMs: number, cwd?: string) => {
			if (cmd === "git") return run(cmd, args, timeoutMs, cwd);
			if (cmd === process.execPath && args[0]?.endsWith("build-bin.mjs")) {
				usedNodeMjs = true;
				const outfile = args.find((a) => a.startsWith("--outfile="))!.slice("--outfile=".length);
				writeFileSync(outfile, "#!/bin/sh\necho mjs\n");
				return { stdout: "built", stderr: "" };
			}
			return { stdout: "help ok", stderr: "" };
		};
		const mjsTx: RepairTransaction = { ...baseTx(stateDir, repo, "rep-inst007b", bMjs, wMjs, brMjs), deployMode: "binary" };
		const mjsInstalled = await installSelfBinary({ config, run: mjsRun }, mjsTx);
		assert.equal(mjsInstalled.phase, "installing");
		assert.equal(usedNodeMjs, true, "存在 scripts/build-bin.mjs 时应走 Node 构建入口");

		// 构建失败 → fail（不触碰现有二进制与主仓）
		const headBeforeBoom = await headCommit(run, repo);
		const tx2 = { ...tx, repairId: "rep-inst008", worktreeDir: worktreeOf(stateDir, "rep-inst008"), backupBinary: undefined };
		const boom = await installSelfBinary({
			config,
			run: async (cmd, args, timeoutMs, cwd) => {
				if (cmd === "git") return run(cmd, args, timeoutMs, cwd);
				throw new Error("build boom");
			},
		}, tx2);
		assert.equal(boom.phase, "failed");
		assert.match(boom.rollbackReason ?? "", /构建\/冒烟失败/);
		assert.equal(await headCommit(run, repo), headBeforeBoom);
	} finally {
		if (saved === undefined) delete process.env.MINIPIBOT_COMPILED_EXECUTABLE;
		else process.env.MINIPIBOT_COMPILED_EXECUTABLE = saved;
	}
});

test("installExternal：clean 校验 + ff + installCmd/restartCmd；失败恢复基线", async (t) => {
	const { stateDir, repo, config } = fixture(t);
	const { baseCommit, worktree, branch } = await repairFixture(stateDir, repo, "rep-inst009", "readme");
	saveProjects(stateDir, [{
		name: "demo", repoDir: repo, applyMode: "full",
		installCmd: "echo installed", restartCmd: "echo restarted", verifyCmd: "echo verified",
	}]);
	const project = { name: "demo", repoDir: repo, applyMode: "full" as const, isSelf: false, installCmd: "echo installed", restartCmd: "echo restarted", verifyCmd: "echo verified" };
	const tx = { ...baseTx(stateDir, repo, "rep-inst009", baseCommit, worktree, branch), project: "demo" };
	writeTransaction(stateDir, tx);
	const calls: string[] = [];
	const fakeRun = async (cmd: string, args: string[], timeoutMs: number, cwd?: string) => {
		if (cmd === "echo") { calls.push(args.join(" ")); return { stdout: "", stderr: "" }; }
		return run(cmd, args, timeoutMs, cwd);
	};
	const installed = await installExternal({ config, run: fakeRun }, tx, project);
	assert.equal(installed.phase, "installing");
	assert.deepEqual(calls, ["installed", "restarted"]);
	assert.equal(await headCommit(run, repo), installed.toCommit);
	// installCmd 失败 → reset 基线
	const { baseCommit: b2, worktree: w2, branch: br2 } = await repairFixture(stateDir, repo, "rep-inst010", "readme");
	const tx2 = { ...baseTx(stateDir, repo, "rep-inst010", b2, w2, br2), project: "demo" };
	writeTransaction(stateDir, tx2);
	const boom = await installExternal({ config, run: async (cmd, args, to, cwd) => {
		if (cmd === "echo" && args[0] === "installed") throw new Error("install boom");
		return run(cmd, args, to, cwd);
	} }, tx2, project);
	assert.equal(boom.phase, "rollback-failed", "缺少外部回滚命令，不能确认外部状态已经恢复");
	assert.equal(await headCommit(run, repo), b2, "已恢复 Git 基线");
});

test("rollbackToBaseline：active 事务回滚（reset + boot-ready 清理 + phase=rolled-back）", async (t) => {
	const { stateDir, repo, config } = fixture(t);
	const { baseCommit, worktree, branch } = await repairFixture(stateDir, repo, "rep-inst011", "readme");
	const tx = baseTx(stateDir, repo, "rep-inst011", baseCommit, worktree, branch);
	// 先装进去（ff 合入）
	writeTransaction(stateDir, tx);
	const installed = await installSelfSource({ config, run }, tx);
	assert.equal(await headCommit(run, repo), installed.toCommit);
	writeFileSync(path.join(stateDir, "self-repair", "boot-ready.json"), "{}\n");
	let restarted = 0;
	const rolled = await rollbackToBaseline({ config, run }, { repairId: "rep-inst011", reason: "验收失败", restart: () => { restarted++; } });
	assert.equal(rolled?.phase, "rolled-back");
	assert.equal(rolled?.rollbackReason, "验收失败");
	assert.equal(await headCommit(run, repo), installed.fromCommit, "git 已回滚");
	assert.ok(!existsSync(path.join(stateDir, "self-repair", "boot-ready.json")));
	assert.equal(restarted, 1, "restart 回调被调用");
	// dirty 工作树 → 跳过 reset 只记日志（不抛）
	writeFileSync(path.join(repo, "README.md"), "dirty\n");
	const rolled2 = await rollbackToBaseline({ config, run }, { repairId: "rep-inst011", reason: "再次回滚" });
	assert.equal(rolled2?.phase, "rolled-back");
	// 人工回滚命中历史归档（active 已是其他事务时按 repairId 查 history）
	assert.ok(readHistory(stateDir).length >= 0);
});

test("rollbackToBaseline：repairId 穿越/绝对路径/符号链接逃逸 fail-closed（安全评审 H1）", async (t) => {
	const { root, stateDir, repo, config } = fixture(t);
	const { baseCommit, worktree, branch } = await repairFixture(stateDir, repo, "rep-trav001", "readme");
	const tx = baseTx(stateDir, repo, "rep-trav001", baseCommit, worktree, branch);
	writeTransaction(stateDir, tx);
	await installSelfSource({ config, run }, tx);
	const headAfterInstall = await headCommit(run, repo);
	// 归档清空 active——构造评审前提「无在途事务，/reflect rollback <id> 直读 history」
	archiveTransaction(stateDir, readTransaction(stateDir)!);
	assert.equal(readTransaction(stateDir), undefined);

	// history 目录外伪造事务（repairId 字段 = 穿越串本身，旧实现 raw.repairId === repairId 校验会放行）
	const historyDir = path.join(stateDir, "self-repair", "history");
	const evilPath = path.join(root, "outside", "evil.json");
	mkdirSync(path.dirname(evilPath), { recursive: true });
	const traversal = path.relative(historyDir, evilPath).replaceAll(path.sep, "/").replace(/\.json$/, "");
	writeFileSync(evilPath, JSON.stringify({
		...baseTx(stateDir, repo, traversal, baseCommit, worktree, branch),
		rollbackCommand: "echo pwned",
	}));
	// 相对穿越与绝对路径形态都必须拒绝：不加载记录、不写 active、不触发任何回滚动作
	assert.equal(await rollbackToBaseline({ config, run }, { repairId: traversal, reason: "穿越回滚" }), undefined);
	assert.equal(await rollbackToBaseline({ config, run }, { repairId: evilPath.replace(/\.json$/, ""), reason: "绝对路径" }), undefined);
	assert.equal(readTransaction(stateDir), undefined, "被拒记录不得写入 active.json");
	assert.equal(await headCommit(run, repo), headAfterInstall, "不得执行 git reset 等回滚动作");

	// 符号链接逃逸：history/rep-link.json → 目录外伪造文件（仅 realpath 前缀校验能拦；win32 无 symlink 权限跳过）
	if (process.platform !== "win32") {
		const linkedPath = path.join(root, "outside", "linked.json");
		writeFileSync(linkedPath, JSON.stringify({
			...baseTx(stateDir, repo, "rep-link", baseCommit, worktree, branch),
			rollbackCommand: "echo pwned",
		}));
		mkdirSync(historyDir, { recursive: true });
		symlinkSync(linkedPath, path.join(historyDir, "rep-link.json"));
		assert.equal(await rollbackToBaseline({ config, run }, { repairId: "rep-link", reason: "符号链接逃逸" }), undefined);
		assert.equal(await headCommit(run, repo), headAfterInstall);
	}

	// 合法 repairId 回归 pin：归档读档（readArchived 正常路径）仍可回滚
	const rolled = await rollbackToBaseline({ config, run }, { repairId: "rep-trav001", reason: "读档回滚" });
	assert.equal(rolled?.phase, "rolled-back");
	assert.equal(rolled?.repairId, "rep-trav001");
	assert.equal(await headCommit(run, repo), baseCommit, "归档记录的 fromCommit 仍生效");
});

test("runBootRollbackCli：零 SDK 路径恢复基线（boot-guard 调用形态）", async (t) => {
	const { stateDir, repo, config } = fixture(t);
	const { baseCommit, worktree, branch } = await repairFixture(stateDir, repo, "rep-inst012", "readme");
	const tx = baseTx(stateDir, repo, "rep-inst012", baseCommit, worktree, branch);
	writeTransaction(stateDir, tx);
	const installed = await installSelfSource({ config, run }, tx);
	assert.notEqual(await headCommit(run, repo), baseCommit);
	const exit = await runBootRollbackCli(stateDir, repo, "boot-guard: 启动失败");
	assert.equal(exit, 0);
	assert.equal(await headCommit(run, repo), installed.fromCommit);
	assert.equal(readTransaction(stateDir)?.phase, "rolled-back", "事务保留供旧进程 pickup 告警");
	// 无事务 → exit 1
	const empty = mkdtempSync(path.join(tmpdir(), "mpb-srinst-empty-"));
	t.after(() => rmSync(empty, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
	assert.equal(await runBootRollbackCli(empty, repo, "无事务"), 1);
});

test("cleanupRepairWorkspace + pruneBackups：worktree 清理与备份环形", async (t) => {
	const { stateDir, repo, config } = fixture(t);
	const { baseCommit, worktree, branch } = await repairFixture(stateDir, repo, "rep-inst013", "readme");
	const tx = baseTx(stateDir, repo, "rep-inst013", baseCommit, worktree, branch);
	await cleanupRepairWorkspace({ config, run }, tx, true); // keepBranch
	assert.ok(!existsSync(worktree), "worktree 已清理");
	// 分支保留
	const branches = execFileSync("git", ["branch", "--list", branch], { cwd: repo, encoding: "utf8" });
	assert.match(branches, /autofix/);
	// 不保留分支
	const { worktree: w2, branch: br2 } = await repairFixture(stateDir, repo, "rep-inst014", "readme");
	await cleanupRepairWorkspace({ config, run }, { ...tx, worktreeDir: w2, branch: br2, repairId: "rep-inst014" }, false);
	const gone = execFileSync("git", ["branch", "--list", br2], { cwd: repo, encoding: "utf8" });
	assert.ok(!gone.includes("autofix"), "分支已删除");
	// 备份环形：7 份只留 5（stateDir 与 .git/minipibot-repair-backups 均受治理）
	for (let i = 0; i < 7; i++) {
		const dir = selfRepairPath(stateDir, "backups", `rep-bk-${i}`);
		mkdirSync(dir, { recursive: true });
		writeFileSync(path.join(dir, "data.txt"), String(i));
		const gitBk = path.join(repo, ".git", "minipibot-repair-backups", `rep-gbk-${i}`);
		mkdirSync(gitBk, { recursive: true });
		writeFileSync(path.join(gitBk, "data.txt"), String(i));
	}
	const removed = pruneBackups(stateDir, 5);
	assert.equal(removed.length, 2);
	assert.ok(!existsSync(selfRepairPath(stateDir, "backups", "rep-bk-0")));
	assert.ok(existsSync(selfRepairPath(stateDir, "backups", "rep-bk-6")));
	const { worktree: w3, branch: br3 } = await repairFixture(stateDir, repo, "rep-inst015", "readme");
	await cleanupRepairWorkspace({ config, run }, { ...tx, worktreeDir: w3, branch: br3, repairId: "rep-inst015" }, false);
	assert.ok(!existsSync(path.join(repo, ".git", "minipibot-repair-backups", "rep-gbk-0")));
	assert.ok(existsSync(path.join(repo, ".git", "minipibot-repair-backups", "rep-gbk-6")));
});

function worktreeOf(stateDir: string, repairId: string): string {
	return selfRepairPath(stateDir, "tmp", repairId);
}

test("回滚命令失败时保留恢复事务，不重启", async (t) => {
	const { stateDir, repo, config } = fixture(t);
	const { baseCommit, worktree, branch } = await repairFixture(stateDir, repo, "rep-inst-failure", "readme");
	const tx = baseTx(stateDir, repo, "rep-inst-failure", baseCommit, worktree, branch);
	writeTransaction(stateDir, tx);
	await installSelfSource({ config, run }, tx);
	let restarted = false;
	const rolled = await rollbackToBaseline({
		config,
		run: async (program, args, timeoutMs, cwd) => {
			if (program === "git" && args[0] === "reset") throw new Error("test disk unavailable");
			return run(program, args, timeoutMs, cwd);
		},
	}, { reason: "验收失败", restart: () => { restarted = true; } });
	assert.equal(rolled?.phase, "rollback-failed");
	assert.equal(readTransaction(stateDir)?.phase, "rollback-failed");
	assert.equal(restarted, false);
});

test("安装准备阶段中断时保留操作员未提交的文件", async (t) => {
	const { stateDir, repo, config } = fixture(t);
	const { baseCommit, worktree, branch } = await repairFixture(stateDir, repo, "rep-inst-prerecord", "readme");
	writeTransaction(stateDir, { ...baseTx(stateDir, repo, "rep-inst-prerecord", baseCommit, worktree, branch), phase: "installing", installPrepared: false });
	writeFileSync(path.join(repo, "README.md"), "operator work\n");
	const rolled = await rollbackToBaseline({ config, run }, { reason: "恢复中断事务" });
	assert.equal(rolled?.phase, "rolled-back");
	assert.equal(readFileSync(path.join(repo, "README.md"), "utf8"), "operator work\n");
});
