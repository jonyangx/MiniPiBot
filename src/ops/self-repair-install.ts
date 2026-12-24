import { readableError } from "../infra/error-message.ts";
import fs from "node:fs";
import path from "node:path";
import type { AppConfig } from "../config/config.ts";
import { withRuntimeLock, installRuntime } from "./pi-runtime.ts";
import { hasPendingUpdate, restoreRuntimePointer } from "./update-recovery.ts";
import { currentRuntime } from "../infra/sdk.ts";
import { log } from "../infra/logger.ts";
import { atomicReplace, platformId } from "../infra/platform.ts";
import {
	assertGitRepo, diffNameStatus, ffMerge, headCommit, hostExec, isClean,
	normalizeCommit, resetTo, NPM_TIMEOUT_MS, GIT_TIMEOUT_MS,
} from "./self-repair-git.ts";
import type { HostRun } from "./self-repair-git.ts";
import {
	selfRepairPath, readTransaction, writeTransaction, archiveTransaction, resolveProject,
	type RepairTransaction, type ResolvedProject,
} from "./self-repair-store.ts";
import { containsPath } from "../infra/workspaces.ts";

/**
 * BRD-012 R5/R6：本地原子安装、发布快照与回滚。
 * - 一切破坏性动作前先写 active.json 事务单（phase: installing）；
 * - 全程持有 withRuntimeLock（与 /update、pi install 互斥）；
 * - 任一步失败即恢复 fromCommit / 备份产物，绝不带着半装状态重启；
 * - 回滚实现本模块单点共享：验收失败 / 看门狗 boot-rollback / 人工 /reflect rollback。
 */

export interface InstallDeps {
	config: AppConfig;
	run?: HostRun;
	now?: () => number;
}

/** 在移动 node_modules 前先记录恢复意图。 */
function stashNodeModules(config: AppConfig, tx: RepairTransaction): void {
	const nm = path.join(tx.repoDir, "node_modules");
	const baseline = fs.lstatSync(nm, { throwIfNoEntry: false });
	if (!baseline) {
		tx.nodeModulesWasAbsent = true;
		writeTransaction(config.stateDir, tx);
		return;
	}
	const backup = path.join(tx.repoDir, ".git", "minipibot-repair-backups", tx.repairId, "node_modules.prev");
	fs.mkdirSync(path.dirname(backup), { recursive: true, mode: 0o700 });
	if (fs.lstatSync(backup, { throwIfNoEntry: false })) throw new Error("同一事务的依赖备份已存在。");
	tx.backupNodeModules = backup;
	tx.nodeModulesBaseline = { dev: baseline.dev, ino: baseline.ino };
	writeTransaction(config.stateDir, tx);
	atomicReplace(nm, backup);
}

function restoreNodeModules(tx: RepairTransaction): void {
	const nm = path.join(tx.repoDir, "node_modules");
	if (tx.nodeModulesWasAbsent) {
		fs.rmSync(nm, { force: true, recursive: true });
	} else if (tx.backupNodeModules) {
		const backup = fs.lstatSync(tx.backupNodeModules, { throwIfNoEntry: false });
		if (backup) {
			verifyNodeModulesBaseline(tx, backup);
			fs.rmSync(nm, { force: true, recursive: true });
			atomicReplace(tx.backupNodeModules, nm);
		}
		const live = fs.lstatSync(nm, { throwIfNoEntry: false });
		if (!live) throw new Error("依赖备份和原目录均不存在。");
		verifyNodeModulesBaseline(tx, live);
	}
}

function verifyNodeModulesBaseline(tx: RepairTransaction, entry: fs.Stats): void {
	const baseline = tx.nodeModulesBaseline;
	if (baseline && (baseline.dev !== entry.dev || baseline.ino !== entry.ino)) throw new Error("依赖目录与安装前记录的基线不一致。");
}

async function changedFiles(run: HostRun, tx: RepairTransaction): Promise<Set<string>> {
	const files = await diffNameStatus(run, tx.repoDir, tx.fromCommit);
	return new Set(files.map((f) => f.file));
}

/**
 * self 源码模式本地安装：worktree 规范化提交 → 主仓核验干净 → 记录 fromCommit →
 * ff-only 合入 → 按需 npm ci（package-lock.json 变更时）/ pi-runtime 刷新 → 失败全量恢复。
 */
export async function installSelfSource(deps: InstallDeps, tx: RepairTransaction): Promise<RepairTransaction> {
	const run = deps.run ?? hostExec;
	const config = deps.config;
	return withRuntimeLock(config.stateDir, async () => {
		if (hasPendingUpdate(config.stateDir)) return fail(config, tx, "应用更新尚未结束，暂不能安装自修版本。");
		// worktree 内规范化提交
		let toCommit: string;
		try {
			toCommit = await normalizeCommit(run, tx.worktreeDir, {
				message: tx.issueId ? `fix(${tx.issueId}): self-repair ${tx.repairId}` : `fix: self-repair ${tx.repairId}`,
			});
		} catch (err) {
			return fail(config, tx, `worktree 提交失败：${readableError(err)}`);
		}
		// 主仓核验干净（防覆盖人工现场）
		if (!(await isClean(run, tx.repoDir))) {
			return fail(config, tx, "主源码目录存在未提交改动，拒绝自动安装；请先人工处理（worktree 与分支已保留）。");
		}
		const fromCommit = await headCommit(run, tx.repoDir);
		const next: RepairTransaction = { ...tx, fromCommit, toCommit, phase: "installing", installPrepared: true };
		writeTransaction(config.stateDir, next);
		try {
			await ffMerge(run, tx.repoDir, toCommit);
		} catch {
			return fail(config, next, "主分支已偏离修复基线（无法 fast-forward），已中止安装；请人工 rebase 或重开修复（分支已保留）。");
		}
		try {
			const changed = await changedFiles(run, next);
			if (changed.has("package.json") || changed.has("package-lock.json")) {
				stashNodeModules(config, next);
				const npmArgs = ["ci", "--no-audit", "--no-fund"];
				if (!config.selfRepair.enabled) npmArgs.push("--omit=dev");
				try { await run("npm", npmArgs, NPM_TIMEOUT_MS, tx.repoDir); }
				catch (error) { throw new Error(`npm ci 失败：${readableError(error)}`, { cause: error }); }
			}
			if (changed.has("deploy/pi-runtime.json")) {
				next.runtimeBefore = currentRuntime(config.stateDir) ?? null;
				writeTransaction(config.stateDir, next);
				await installRuntime(config.stateDir, {
					update: true,
					manifest: path.join(tx.repoDir, "deploy", "pi-runtime.json"),
				});
			}
		} catch (error) {
			return rollbackInstall(deps, next, error);
		}
		return { ...next, phase: "installing" };
	});
}

/** 同目录暂存 + 原子替换（防跨挂载点 EXDEV 导致 rename 失败或损坏目标）。 */
function copyAndAtomicReplace(src: string, dest: string, mode = 0o755): void {
	const stage = `${dest}.stage.${process.pid}.${Date.now()}`;
	try {
		fs.copyFileSync(src, stage);
		try { fs.chmodSync(stage, mode); } catch { /* Windows 无 chmod 语义 */ }
		atomicReplace(stage, dest);
	} catch (err) {
		try { fs.rmSync(stage, { force: true }); } catch { /* ignore */ }
		throw err;
	}
}

/** self 二进制模式：主仓核验干净 → worktree 提交 → 在 worktree 构建二进制 → 冒烟 → 同步主仓 → 备份旧可执行 → 同目录原子替换。 */
export async function installSelfBinary(deps: InstallDeps, tx: RepairTransaction): Promise<RepairTransaction> {
	const run = deps.run ?? hostExec;
	const config = deps.config;
	return withRuntimeLock(config.stateDir, async () => {
		if (hasPendingUpdate(config.stateDir)) return fail(config, tx, "应用更新尚未结束，暂不能安装自修版本。");
		const executable = process.env.MINIPIBOT_COMPILED_EXECUTABLE;
		if (!executable) return fail(config, tx, "未配置 MINIPIBOT_COMPILED_EXECUTABLE，无法进行二进制安装。");
		// 主仓核验干净（fail-closed，与 installSelfSource 一致）
		if (!(await isClean(run, tx.repoDir))) {
			return fail(config, tx, "主源码目录存在未提交改动，拒绝自动安装；请先人工处理（worktree 与分支已保留）。");
		}
		const fromCommit = await headCommit(run, tx.repoDir);
		// 先在 worktree 规范化提交并从 worktreeDir 编译（而非未修改的 tx.repoDir）。
		const buildCwd = tx.worktreeDir && fs.existsSync(tx.worktreeDir) ? tx.worktreeDir : tx.repoDir;
		let toCommit = tx.toCommit;
		if (tx.worktreeDir && fs.existsSync(tx.worktreeDir)) {
			try {
				toCommit = (await ensureWorktreeCommit(run, tx.worktreeDir, tx.issueId ? `fix(${tx.issueId}): self-repair ${tx.repairId}` : `fix: self-repair ${tx.repairId}`))
					?? toCommit
					?? (await headCommit(run, tx.worktreeDir));
			} catch (err) {
				return fail(config, { ...tx, fromCommit }, `worktree 提交失败：${readableError(err)}`);
			}
		}
		const stage = selfRepairPath(config.stateDir, "tmp-stage", `${tx.repairId}.bin`);
		fs.mkdirSync(path.dirname(stage), { recursive: true, mode: 0o700 });
		fs.rmSync(stage, { force: true });
		try {
			const buildMjs = path.join(buildCwd, "scripts", "build-bin.mjs");
			if (fs.existsSync(buildMjs)) {
				await run(process.execPath, [buildMjs, `--outfile=${stage}`], NPM_TIMEOUT_MS, buildCwd);
			} else {
				await run("bash", ["scripts/build-bin.sh", `--outfile=${stage}`], NPM_TIMEOUT_MS, buildCwd);
			}
			// 冒烟经 node（产物是 node shebang 的 JS 文件——win32 无法直接 execFile；node 忽略 shebang）。
			await run(process.execPath, [stage, "help"], 30_000, config.stateDir);
		} catch (err) {
			fs.rmSync(stage, { force: true });
			return fail(config, { ...tx, fromCommit, toCommit }, `二进制构建/冒烟失败：${readableError(err).slice(0, 300)}`);
		}
		const backup = selfRepairPath(config.stateDir, "backups", tx.repairId, "minipibot.prev");
		fs.mkdirSync(path.dirname(backup), { recursive: true, mode: 0o700 });
		try {
			fs.copyFileSync(executable, backup, fs.constants.COPYFILE_EXCL);
			const fd = fs.openSync(backup, "r+");
			try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
		} catch (err) {
			fs.rmSync(stage, { force: true });
			return fail(config, { ...tx, fromCommit, toCommit }, `备份旧可执行文件失败：${readableError(err)}`);
		}
		const next: RepairTransaction = { ...tx, fromCommit, toCommit, backupBinary: backup, binaryPath: executable, phase: "installing", installPrepared: true };
		writeTransaction(config.stateDir, next);
		try {
			if (toCommit && toCommit !== fromCommit) await ffMerge(run, tx.repoDir, toCommit);
			copyAndAtomicReplace(stage, executable);
			// win32：.exe → .mjs 内容替换令既有计划任务 Command 失效，按新 XML 幂等重注册。
			if (platformId() === "win32") {
				const { refreshWindowsTask } = await import("./service-install.ts");
				await refreshWindowsTask(config);
			}
		} catch (error) {
			return rollbackInstall(deps, next, error);
		} finally {
			try { fs.rmSync(stage, { force: true }); } catch { /* ignore */ }
		}
		return next;
	});
}

/**
 * worktree 有未提交改动时规范化提交（外部项目流程：修复子会话只改文件不保证提交）；
 * 无改动返回 undefined。返回 toCommit。
 */
async function ensureWorktreeCommit(run: HostRun, worktreeDir: string, message: string): Promise<string | undefined> {
	await run("git", ["add", "-A"], GIT_TIMEOUT_MS, worktreeDir);
	const staged = await run("git", ["diff", "--cached", "--name-only"], GIT_TIMEOUT_MS, worktreeDir);
	if (!staged.stdout.trim()) return undefined;
	return normalizeCommit(run, worktreeDir, { message });
}

/** 外部项目安装：worktree 规范化提交 → 合入目标分支 → installCmd → restartCmd（不重启 MiniPiBot 自身）。 */
export async function installExternal(deps: InstallDeps, tx: RepairTransaction, project: ResolvedProject): Promise<RepairTransaction> {
	const run = deps.run ?? hostExec;
	const config = deps.config;
	return withRuntimeLock(config.stateDir, async () => {
		if (!(await isClean(run, tx.repoDir))) {
			return fail(config, tx, `项目 ${project.name} 工作树存在未提交改动，拒绝自动安装（分支已保留）。`);
		}
		const fromCommit = await headCommit(run, tx.repoDir);
		// 修复子会话可能留下未提交改动——先规范化提交（无改动则维持 tx.toCommit）
		let wtCommit: string | undefined;
		try {
			wtCommit = await ensureWorktreeCommit(run, tx.worktreeDir, `fix: self-repair ${tx.repairId} (${project.name})`);
		} catch (err) {
			return fail(config, tx, `worktree 提交失败：${readableError(err)}`);
		}
		const target = wtCommit ?? tx.toCommit ?? (await headCommit(run, tx.worktreeDir));
		const next: RepairTransaction = { ...tx, fromCommit, toCommit: target, phase: "installing", installPrepared: true, rollbackCommand: project.rollbackCmd };
		writeTransaction(config.stateDir, next);
		try {
			await ffMerge(run, tx.repoDir, target);
		} catch {
			return fail(config, next, "目标分支已偏离修复基线（无法 fast-forward），已中止（分支已保留）。");
		}
		try {
			for (const [label, cmd] of [["installCmd", project.installCmd], ["restartCmd", project.restartCmd]] as const) {
				if (!cmd) continue;
				const argv = splitCommand(cmd);
				if (!argv.length) throw new Error(`${label} 配置为空。`);
				const bin = argv[0];
				// 防御守卫：argv.length 已判非空，bin 不可能 undefined；undefined 分支复用上方既有「配置为空」错误路径。
				if (bin === undefined) throw new Error(`${label} 配置为空。`);
				next.externalMayHaveChanged = true;
				writeTransaction(config.stateDir, next);
				await run(bin, argv.slice(1), NPM_TIMEOUT_MS, tx.repoDir);
			}
		} catch (error) {
			return rollbackInstall(deps, next, error);
		}
		return next;
	});
}

/**
 * 统一回滚入口（验收失败 / 看门狗 / 人工）：恢复 fromCommit / 备份产物，
 * 置 phase=rolled-back 并保留事务单（旧版进程启动后读取并告警归档）。
 * 立即重启由调用方负责（deps.restart / boot-guard 的 start.sh / systemd Restart）。
 */
export async function rollbackToBaseline(deps: InstallDeps, opts: { repairId?: string; reason: string; manual?: boolean; restart?: () => void }): Promise<RepairTransaction | undefined> {
	const { stateDir } = deps.config;
	if (!fs.existsSync(stateDir)) return undefined;
	const rolled = await withRuntimeLock(stateDir, async () => {
		const tx = readTransaction(stateDir);
		if (tx && opts.repairId && tx.repairId !== opts.repairId && ["installing", "restarting", "verifying", "rolling-back", "rollback-failed"].includes(tx.phase)) {
			throw new Error("另一个自修事务正在安装、验收或等待恢复。");
		}
		const target = opts.repairId && tx?.repairId !== opts.repairId ? readArchived(deps.config, opts.repairId) : tx;
		return target && rollbackTransaction(deps, target, opts.reason, opts.manual);
	});
	if (rolled?.phase === "rolled-back") opts.restart?.();
	return rolled;
}

async function rollbackInstall(deps: InstallDeps, target: RepairTransaction, error: unknown): Promise<RepairTransaction> {
	const reason = `安装失败：${readableError(error).slice(0, 240)}`;
	const result = await rollbackTransaction(deps, target, reason);
	return result.phase === "rolled-back"
		? fail(deps.config, result, `${reason}（已恢复基线）`)
		: result;
}

async function rollbackTransaction(deps: InstallDeps, target: RepairTransaction, reason: string, manual?: boolean): Promise<RepairTransaction> {
	const run = deps.run ?? hostExec;
	const { stateDir } = deps.config;
	const transaction: RepairTransaction = { ...target, phase: "rolling-back", rollbackReason: reason, rollbackVerified: false,
		interruptedInstallRecovery: target.interruptedInstallRecovery || target.phase === "installing", ...(manual ? { manualRollback: true } : {}) };
	if (target.installPrepared === false) {
		transaction.phase = "rolled-back";
		transaction.rollbackVerified = true;
		writeTransaction(stateDir, transaction);
		return transaction;
	}
	writeTransaction(stateDir, transaction);
	try {
		if (target.backupBinary) {
			const executable = target.binaryPath ?? process.env.MINIPIBOT_COMPILED_EXECUTABLE;
			if (!executable) throw new Error("无法确定需要恢复的二进制路径。");
			copyAndAtomicReplace(target.backupBinary, executable);
			// win32：产物类型随备份切换（.exe↔.mjs），计划任务 Command 需按恢复后形态幂等重注册。
			if (platformId() === "win32") {
				const { refreshWindowsTask } = await import("./service-install.ts");
				await refreshWindowsTask(deps.config);
			}
		}
		if (target.fromCommit) {
			await assertGitRepo(run, target.repoDir);
			const head = await headCommit(run, target.repoDir);
			if (transaction.interruptedInstallRecovery && target.toCommit && head !== target.fromCommit && head !== target.toCommit) {
				throw new Error("安装中断后发现未知提交，需要人工核对当前工作树。");
			}
			await resetTo(run, target.repoDir, target.fromCommit);
			if (await headCommit(run, target.repoDir) !== target.fromCommit) throw new Error("源码提交与基线不一致。");
			restoreNodeModules(target);
		}
		if (target.runtimeBefore !== undefined) restoreRuntimePointer(stateDir, target.runtimeBefore);
		if (target.project !== "self") {
			const command = target.rollbackCommand ?? safeResolveExternal(deps.config, target.project)?.rollbackCmd;
			if (command) {
				const argv = splitCommand(command);
				if (!argv.length) throw new Error("外部项目回滚命令为空。");
				const bin = argv[0];
				// 防御守卫：argv.length 已判非空，bin 不可能 undefined；undefined 分支复用上方既有「回滚命令为空」错误路径。
				if (bin === undefined) throw new Error("外部项目回滚命令为空。");
				await run(bin, argv.slice(1), NPM_TIMEOUT_MS, target.repoDir);
			} else if (target.externalMayHaveChanged) throw new Error("外部部署已开始，缺少能恢复外部状态的回滚命令。");
		}
		fs.rmSync(selfRepairPath(stateDir, "boot-ready.json"), { force: true });
		transaction.phase = "rolled-back";
		transaction.rollbackVerified = true;
	} catch (error) {
		log.error("[self-repair] 回滚执行失败（事务保留供人工处置）:", (error as Error).message);
		transaction.phase = "rollback-failed";
		transaction.rollbackReason = `${reason}（恢复失败：${readableError(error).slice(0, 200)}）`;
	}
	writeTransaction(stateDir, transaction);
	return transaction;
}

/** repairId 合法形态（chat 输入 /reflect rollback <id> 防路径穿越：仅字母/数字/下划线/连字符，≤64）。 */
const REPAIR_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * 读归档事务。repairId 来自 chat 文本，三重防线：
 * ① 格式白名单；② 目录列举精确匹配（readHistory 同款，未列出即不存在，穿越串永不进 join）；
 * ③ realpath 前缀校验（拒符号链接逃逸到 history 目录外）。
 */
function readArchived(config: AppConfig, repairId: string): RepairTransaction | undefined {
	if (!REPAIR_ID_RE.test(repairId)) return undefined;
	const dir = selfRepairPath(config.stateDir, "history");
	const name = `${repairId}.json`;
	let entries: string[];
	try { entries = fs.readdirSync(dir); } catch { return undefined; }
	if (!entries.includes(name)) return undefined;
	const file = path.join(dir, name);
	try {
		if (!containsPath(fs.realpathSync(dir), fs.realpathSync(file))) return undefined;
		const raw = JSON.parse(fs.readFileSync(file, "utf8")) as RepairTransaction;
		if (raw && raw.repairId === repairId) return raw;
	} catch { /* 忽略 */ }
	return undefined;
}

function safeResolveExternal(config: AppConfig, name: string): ResolvedProject | undefined {
	try { return resolveProject(config, name); } catch { return undefined; }
}

/** 安装失败收尾：清理 worktree、归档失败事务、Issue 回 open（由调用方处理 Issue）。 */
function fail(config: AppConfig, tx: RepairTransaction, reason: string): RepairTransaction {
	log.warn("[self-repair] 安装失败:", reason);
	const failed: RepairTransaction = { ...tx, phase: "failed", rollbackReason: reason };
	archiveTransaction(config.stateDir, failed);
	return failed;
}

/** worktree 清理与分支环形治理（安装成功归档后调用）。 */
export async function cleanupRepairWorkspace(deps: InstallDeps, tx: RepairTransaction, keepBranch: boolean): Promise<void> {
	const run = deps.run ?? hostExec;
	try {
		const { removeWorktree } = await import("./self-repair-git.ts");
		await removeWorktree(run, tx.repoDir, tx.worktreeDir, { force: true });
	} catch (err) {
		log.warn("[self-repair] worktree 清理失败（tmp-cleanup 兜底）:", (err as Error).message);
	}
	if (!keepBranch && tx.repoDir) {
		try { await run("git", ["branch", "-D", tx.branch], 30_000, tx.repoDir); } catch { /* 尽力 */ }
	}
	// 备份环形清理（最多 5 份：stateDir 备份与同文件系统 .git 内 node_modules 备份）
	pruneBackups(deps.config.stateDir, 5);
	if (tx.repoDir) pruneDirByMtime(path.join(tx.repoDir, ".git", "minipibot-repair-backups"), 5);
	// 临时 stage 清理
	try { fs.rmSync(selfRepairPath(deps.config.stateDir, "tmp-stage"), { force: true, recursive: true }); } catch { /* 忽略 */ }
}

function pruneDirByMtime(dir: string, keep: number): string[] {
	let entries: string[];
	try { entries = fs.readdirSync(dir); } catch { return []; }
	const dated = entries
		.map((name) => ({ name, mtime: fs.statSync(path.join(dir, name)).mtimeMs }))
		.sort((a, b) => (b.mtime - a.mtime) || b.name.localeCompare(a.name));
	const removed: string[] = [];
	for (const e of dated.slice(keep)) {
		try {
			fs.rmSync(path.join(dir, e.name), { force: true, recursive: true });
			removed.push(e.name);
		} catch { /* 尽力 */ }
	}
	return removed;
}

/** backups 环形清理：保留最近 keep 个 repairId 目录（按 mtime）。 */
export function pruneBackups(stateDir: string, keep = 5): string[] {
	return pruneDirByMtime(selfRepairPath(stateDir, "backups"), keep);
}

/** 项目命令解析：空白切分（运营者配置信任级 = 等同 systemd unit），拒绝 shell 元字符。 */
export function splitCommand(cmd: string): string[] {
	if (/[;&|<>()\\\r\n"$`]/.test(cmd)) {
		throw new Error(`项目命令包含 shell 元字符，拒绝执行：${cmd}`);
	}
	return cmd.trim().split(/\s+/).filter(Boolean);
}

/** boot-rollback CLI 入口（零 SDK 依赖路径：仅 store + git + config-files）。 */
export async function runBootRollbackCli(stateDir: string, repoDir: string, reason: string, repairId?: string): Promise<number> {
	const config = { stateDir, repoDir } as AppConfig;
	const tx = await rollbackToBaseline({ config }, { repairId: repairId || undefined, reason });
	if (!tx) {
		console.error("未找到可回滚的自修事务（active.json 或历史记录）。");
		return 1;
	}
	if (tx.phase !== "rolled-back") {
		console.error(tx.rollbackReason ?? "回滚未完成。");
		return 1;
	}
	console.log(`[boot-rollback] 已恢复至 ${tx.fromCommit || tx.backupBinary || "基线"}；phase=${tx.phase}`);
	return 0;
}
