import fs from "node:fs";
import path from "node:path";
import { execFile, execFileSync } from "node:child_process";
import { dirSymlinkType } from "../infra/platform.ts";
import { npmInvocation } from "./pi-runtime.ts";
import { log } from "../infra/logger.ts";

/**
 * BRD-012 R3/R5：自修闭环的宿主确定性 git / 执行助手。
 * 全部经注入的 run 缝（OpsDeps.run 同形）——测试可注 fake，生产用 hostExec。
 * 严禁经模型转译；本模块不 import pi SDK（boot-rollback CLI 零 SDK 负载）。
 */

export type HostRun = (cmd: string, args: string[], timeoutMs: number, cwd?: string) => Promise<{ stdout: string; stderr: string }>;

export const GIT_TIMEOUT_MS = 120_000;
export const NPM_TIMEOUT_MS = 600_000;

/** 生产执行实现：与 ops.ts DEFAULT_RUN 同语义（npm 逻辑名翻译 + execFile SIGKILL）。 */
export const hostExec: HostRun = (cmd, args, timeoutMs, cwd) => {
	let realCmd = cmd;
	let realArgs = args;
	if (cmd === "npm") {
		const npm = npmInvocation();
		realCmd = npm.cmd;
		realArgs = [...npm.preArgs, ...args];
	}
	return new Promise((resolve, reject) => {
		execFile(realCmd, realArgs, { cwd, timeout: timeoutMs, killSignal: "SIGKILL", maxBuffer: 8 * 1024 * 1024, encoding: "utf8" }, (err, stdout, stderr) => {
			if (err) {
				const e = err as Error & { stdout?: string; stderr?: string };
				e.stdout = String(stdout ?? "");
				e.stderr = String(stderr ?? "");
				reject(e);
				return;
			}
			resolve({ stdout: String(stdout ?? ""), stderr: String(stderr ?? "") });
		});
	});
};

async function git(run: HostRun, args: string[], cwd: string): Promise<string> {
	const out = await run("git", args, GIT_TIMEOUT_MS, cwd);
	return out.stdout;
}

/** 校验目录是可用 git 仓库。 */
export async function assertGitRepo(run: HostRun, repoDir: string): Promise<void> {
	if (!fs.existsSync(path.join(repoDir, ".git"))) {
		throw new Error(`不是 git 仓库：${repoDir}`);
	}
	await git(run, ["rev-parse", "--git-dir"], repoDir);
}

export async function headCommit(run: HostRun, repoDir: string): Promise<string> {
	return (await git(run, ["rev-parse", "HEAD"], repoDir)).trim();
}

export async function currentBranch(run: HostRun, repoDir: string): Promise<string> {
	const out = await git(run, ["rev-parse", "--abbrev-ref", "HEAD"], repoDir);
	return out.trim();
}

export async function isClean(run: HostRun, repoDir: string): Promise<boolean> {
	const out = await git(run, ["status", "--porcelain"], repoDir);
	return out.trim() === "";
}

/** 基于 baseCommit 创建隔离 worktree 与修复分支。 */
export async function createWorktree(run: HostRun, opts: { repoDir: string; worktreeDir: string; branch: string; baseCommit: string }): Promise<void> {
	fs.mkdirSync(path.dirname(opts.worktreeDir), { recursive: true, mode: 0o700 });
	await git(run, ["worktree", "add", "-b", opts.branch, opts.worktreeDir, opts.baseCommit], opts.repoDir);
}

export async function removeWorktree(run: HostRun, repoDir: string, worktreeDir: string, opts?: { force?: boolean }): Promise<void> {
	try {
		await git(run, ["worktree", "remove", worktreeDir, ...(opts?.force ? ["--force"] : [])], repoDir);
	} catch (err) {
		// 目录已被 tmp-cleanup 清掉等场景：直接强清注册表条目。
		try { await git(run, ["worktree", "prune"], repoDir); } catch { /* 尽力 */ }
		if (opts?.force) throw err;
	}
}

export async function diffNameStatus(run: HostRun, repoDir: string, from: string): Promise<Array<{ status: string; file: string }>> {
	// --no-renames：防 R100\told\tnew 拼接破坏红线前缀匹配；同时纳入未跟踪文件（防新建文件绕过红线并在 normalizeCommit 的 git add -A 落库）。
	const out = await git(run, ["diff", "--name-status", "--no-renames", from], repoDir);
	const tracked = out.split("\n").filter((l) => l.trim()).flatMap((l) => {
		const parts = l.trim().split(/\t+/);
		const status = parts[0] ?? "M";
		const files = parts.slice(1).filter(Boolean);
		return files.map((file) => ({ status, file }));
	});
	const seen = new Set(tracked.map((e) => e.file));
	try {
		const untracked = await git(run, ["ls-files", "--others", "--exclude-standard"], repoDir);
		for (const raw of untracked.split("\n")) {
			const file = raw.trim();
			if (!file || seen.has(file)) continue;
			seen.add(file);
			tracked.push({ status: "A", file });
		}
	} catch { /* 非关键或 fake run 未实现 ls-files 时保留 diff 结果 */ }
	return tracked;
}

export async function diffStat(run: HostRun, repoDir: string, from: string): Promise<string> {
	return (await git(run, ["diff", "--stat", from], repoDir)).slice(0, 3000);
}

/** 单文件 diff 摘录（审阅卡高危文件展示，限长）。 */
export async function fileDiff(run: HostRun, repoDir: string, from: string, file: string, maxChars: number): Promise<string> {
	const out = await git(run, ["diff", from, "--", file], repoDir);
	return out.length > maxChars ? `${out.slice(0, maxChars)}\n…（已截断）` : out;
}

/** worktree 内规范化提交（固定作者标识 + Issue 追溯信息），返回 toCommit。 */
export async function normalizeCommit(run: HostRun, worktreeDir: string, opts: { message: string }): Promise<string> {
	await git(run, ["add", "-A"], worktreeDir);
	await run("git", ["commit",
		"-m", opts.message.slice(0, 200),
		"--author", "MiniPiBot Self-Repair <self-repair@minipibot.invalid>",
		"--no-verify",
	], GIT_TIMEOUT_MS, worktreeDir);
	return (await git(run, ["rev-parse", "HEAD"], worktreeDir)).trim();
}

/** fast-forward 合并（分歧即抛——fail-closed，不做危险合并）。 */
export async function ffMerge(run: HostRun, repoDir: string, toCommit: string): Promise<void> {
	await run("git", ["merge", "--ff-only", toCommit], GIT_TIMEOUT_MS, repoDir);
}

export async function resetTo(run: HostRun, repoDir: string, commit: string): Promise<void> {
	await run("git", ["reset", "--hard", commit], GIT_TIMEOUT_MS, repoDir);
}

/** 未推送提交数（D2 /update 警告用）。 */
export async function unpushedCount(run: HostRun, repoDir: string, target: string): Promise<number> {
	try {
		const out = await git(run, ["rev-list", "--count", `${target}..HEAD`], repoDir);
		return Number(out.trim() || "0");
	} catch {
		return 0;
	}
}

export async function listAutofixBranches(run: HostRun, repoDir: string): Promise<Array<{ branch: string; commitDate: number }>> {
	const out = await git(run, ["for-each-ref", "--format=%(refname:short)%09%(committerdate:unix)", "refs/heads/autofix/"], repoDir);
	return out.split("\n").filter((l) => l.trim()).map((l) => {
		const [branch, date] = l.split("\t");
		return { branch, commitDate: Number(date || 0) };
	});
}

/** 分支环形治理：保留最近 keep 个 autofix/* 分支，返回被删除的分支名。 */
export async function pruneAutofixBranches(run: HostRun, repoDir: string, keep = 10): Promise<string[]> {
	const branches = (await listAutofixBranches(run, repoDir)).sort((a, b) => b.commitDate - a.commitDate);
	const removed: string[] = [];
	for (const b of branches.slice(keep)) {
		try {
			await git(run, ["branch", "-D", b.branch], repoDir);
			removed.push(b.branch);
		} catch (err) {
			log.warn("[self-repair] 分支清理失败:", b.branch, (err as Error).message);
		}
	}
	return removed;
}

/** 磁盘可用空间（MiB）；自修建 worktree / 复制备份前预检（<200MiB 拒绝）。 */
export function diskFreeMb(dir: string): number {
	const statfs = fs.statfsSync(dir);
	return Math.floor((statfs.bavail * statfs.bsize) / (1024 * 1024));
}

/**
 * worktree 内 node_modules 指向主仓（门禁构建直接用主仓 devDeps，省一次全量安装）；
 * package-lock.json 变更时由安装阶段替换为真实 npm ci。win32 用 junction。
 * 外部项目若 .gitignore 未忽略符号链接形态的 node_modules（如仅写了 node_modules/），
 * 则撤回链接并返回 false，防止污染 git 工作树。
 */
export function nodeModulesSymlink(worktreeDir: string, repoDir: string, opts?: { isSelf?: boolean }): boolean {
	const target = path.join(repoDir, "node_modules");
	const link = path.join(worktreeDir, "node_modules");
	if (!fs.existsSync(target)) return false; // 主仓无 node_modules（未安装依赖）时跳过，由门禁报错提示
	try {
		fs.rmSync(link, { force: true, recursive: true });
		fs.symlinkSync(target, link, dirSymlinkType());
	} catch (err) {
		log.warn("[self-repair] node_modules 链接失败（门禁构建可能缺依赖）:", (err as Error).message);
		return false;
	}
	if (!opts?.isSelf) {
		try {
			execFileSync("git", ["check-ignore", "-q", "node_modules"], { cwd: worktreeDir, timeout: 3_000, stdio: "ignore" });
		} catch {
			try { fs.rmSync(link, { force: true }); } catch { /* 忽略 */ }
			log.info("[self-repair] 外部项目未忽略 node_modules 符号链接，已跳过链接以防污染工作树");
			return false;
		}
	}
	return true;
}
