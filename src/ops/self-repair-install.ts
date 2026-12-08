import fs from "node:fs";
import path from "node:path";
import type { AppConfig } from "../config/config.ts";
import { withRuntimeLock, installRuntime } from "./pi-runtime.ts";
import { hasPendingUpdate } from "./update-recovery.ts";
import { log } from "../infra/logger.ts";
import { atomicReplace } from "../infra/platform.ts";
import {
	assertGitRepo, createWorktree, diffNameStatus, ffMerge, headCommit, hostExec, isClean,
	nodeModulesSymlink, normalizeCommit, resetTo, NPM_TIMEOUT_MS, GIT_TIMEOUT_MS,
} from "./self-repair-git.ts";
import type { HostRun } from "./self-repair-git.ts";
import {
	selfRepairPath, readTransaction, writeTransaction, archiveTransaction, resolveProject,
	type RepairTransaction, type ResolvedProject,
} from "./self-repair-store.ts";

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

/** 备份 node_modules（mv 原目录 → 同文件系统 .git 内部备份位，防跨挂载点 EXDEV 且对 git status 透明），返回备份路径；无 node_modules 返回 undefined。 */
function stashNodeModules(_config: AppConfig, tx: RepairTransaction): string | undefined {
	const nm = path.join(tx.repoDir, "node_modules");
	if (!fs.existsSync(nm)) return undefined;
	const backup = path.join(tx.repoDir, ".git", "minipibot-repair-backups", tx.repairId, "node_modules.prev");
	fs.mkdirSync(path.dirname(backup), { recursive: true, mode: 0o700 });
	fs.rmSync(backup, { force: true, recursive: true });
	atomicReplace(nm, backup); // BRD-013 R4：目录位移同样走平台原子替换单点（win32 AV 占用经有界重试）
	return backup;
}

function restoreNodeModules(tx: RepairTransaction): void {
	if (!tx.backupNodeModules) return;
	const nm = path.join(tx.repoDir, "node_modules");
	fs.rmSync(nm, { force: true, recursive: true });
	if (fs.existsSync(tx.backupNodeModules)) atomicReplace(tx.backupNodeModules, nm); // BRD-013 R4
}

async function changedFiles(run: HostRun, tx: RepairTransaction): Promise<Set<string>> {
	const files = await diffNameStatus(run, tx.repoDir, tx.fromCommit).catch(() => []);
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
		const active = readTransaction(config.stateDir);
		if (active && active.repairId === tx.repairId) writeTransaction(config.stateDir, { ...active, phase: "installing" });
		// worktree 内规范化提交
		let toCommit: string;
		try {
			toCommit = await normalizeCommit(run, tx.worktreeDir, {
				message: tx.issueId ? `fix(${tx.issueId}): self-repair ${tx.repairId}` : `fix: self-repair ${tx.repairId}`,
			});
		} catch (err) {
			return fail(config, tx, `worktree 提交失败：${(err as Error).message}`);
		}
		// 主仓核验干净（防覆盖人工现场）
		if (!(await isClean(run, tx.repoDir))) {
			return fail(config, tx, "主源码目录存在未提交改动，拒绝自动安装；请先人工处理（worktree 与分支已保留）。");
		}
		const fromCommit = await headCommit(run, tx.repoDir);
		const next: RepairTransaction = { ...tx, fromCommit, toCommit, phase: "installing" };
		writeTransaction(config.stateDir, next);
		try {
			await ffMerge(run, tx.repoDir, toCommit);
		} catch {
			return fail(config, next, "主分支已偏离修复基线（无法 fast-forward），已中止安装；请人工 rebase 或重开修复（分支已保留）。");
		}
		// 依赖变更才动 node_modules（D5：self 自修启用时保留 devDependencies）
		const changed = await changedFiles(run, next);
		if (changed.has("package.json") || changed.has("package-lock.json")) {
			const backup = stashNodeModules(config, next);
			next.backupNodeModules = backup;
			writeTransaction(config.stateDir, next);
			const npmArgs = ["ci", "--no-audit", "--no-fund"];
			if (!config.selfRepair.enabled) npmArgs.push("--omit=dev");
			try {
				await run("npm", npmArgs, NPM_TIMEOUT_MS, tx.repoDir);
			} catch (err) {
				await resetTo(run, tx.repoDir, fromCommit);
				restoreNodeModules(next);
				return fail(config, { ...next, backupNodeModules: undefined }, `npm ci 失败，已恢复基线：${(err as Error).message.slice(0, 300)}`);
			}
		}
		// 私有 Pi 运行时变更才刷新
		if (changed.has("deploy/pi-runtime.json")) {
			try {
				await installRuntime(config.stateDir, {
					update: true,
					manifest: path.join(tx.repoDir, "deploy", "pi-runtime.json"),
				});
			} catch (err) {
				await resetTo(run, tx.repoDir, fromCommit);
				restoreNodeModules(next);
				return fail(config, { ...next, backupNodeModules: undefined }, `pi-runtime 刷新失败，已恢复基线：${(err as Error).message.slice(0, 300)}`);
			}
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
				return fail(config, { ...tx, fromCommit }, `worktree 提交失败：${(err as Error).message}`);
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
			await run(stage, ["help"], 30_000, config.stateDir); // 冒烟
		} catch (err) {
			fs.rmSync(stage, { force: true });
			return fail(config, { ...tx, fromCommit, toCommit }, `二进制构建/冒烟失败：${(err as Error).message.slice(0, 300)}`);
		}
		// 替换二进制前先同步主仓 HEAD（保持源码仓与二进制一致）
		const merged = Boolean(toCommit && toCommit !== fromCommit);
		if (merged && toCommit) {
			try {
				await ffMerge(run, tx.repoDir, toCommit);
			} catch {
				fs.rmSync(stage, { force: true });
				return fail(config, { ...tx, fromCommit, toCommit }, "主分支已偏离修复基线（无法 fast-forward），已中止安装；请人工 rebase 或重开修复（分支已保留）。");
			}
		}
		const backup = selfRepairPath(config.stateDir, "backups", tx.repairId, "minipibot.prev");
		fs.mkdirSync(path.dirname(backup), { recursive: true, mode: 0o700 });
		try {
			fs.copyFileSync(executable, backup, fs.constants.COPYFILE_EXCL);
		} catch (err) {
			fs.rmSync(stage, { force: true });
			if (merged) await resetTo(run, tx.repoDir, fromCommit).catch(() => {});
			return fail(config, { ...tx, fromCommit, toCommit }, `备份旧可执行文件失败：${(err as Error).message}`);
		}
		const next: RepairTransaction = { ...tx, fromCommit, toCommit, backupBinary: backup, phase: "installing" };
		writeTransaction(config.stateDir, next);
		try {
			copyAndAtomicReplace(stage, executable);
		} catch (err) {
			if (merged) await resetTo(run, tx.repoDir, fromCommit).catch(() => {});
			throw err;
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
			return fail(config, tx, `worktree 提交失败：${(err as Error).message}`);
		}
		const target = wtCommit ?? tx.toCommit ?? (await headCommit(run, tx.worktreeDir));
		const next: RepairTransaction = { ...tx, fromCommit, toCommit: target, phase: "installing" };
		writeTransaction(config.stateDir, next);
		try {
			await ffMerge(run, tx.repoDir, target);
		} catch {
			return fail(config, next, "目标分支已偏离修复基线（无法 fast-forward），已中止（分支已保留）。");
		}
		for (const [label, cmd] of [["installCmd", project.installCmd], ["restartCmd", project.restartCmd]] as const) {
			if (!cmd) continue;
			const argv = splitCommand(cmd);
			if (!argv.length) return fail(config, next, `${label} 配置为空。`);
			try {
				await run(argv[0], argv.slice(1), NPM_TIMEOUT_MS, tx.repoDir);
			} catch (err) {
				await resetTo(run, tx.repoDir, fromCommit);
				return fail(config, { ...next }, `${label}（${cmd}）执行失败，已恢复基线：${(err as Error).message.slice(0, 300)}`);
			}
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
	const run = deps.run ?? hostExec;
	const config = deps.config;
	const tx = readTransaction(config.stateDir);
	const target = opts.repairId && tx?.repairId !== opts.repairId
		? readArchived(config, opts.repairId)
		: tx;
	if (!target) {
		log.warn("[self-repair] 回滚目标不存在", { repairId: opts.repairId });
		return undefined;
	}
	const manualPatch = opts.manual ? { manualRollback: true } : {};
	writeTransaction(config.stateDir, { ...target, phase: "rolling-back", rollbackReason: opts.reason, ...manualPatch });
	try {
		if (target.deployMode === "binary") {
			const executable = process.env.MINIPIBOT_COMPILED_EXECUTABLE;
			if (target.backupBinary && executable && fs.existsSync(target.backupBinary)) {
				// 绝不先删 executable 再移动：同目录拷贝暂存 + 原子替换，且保留 backupBinary 供重试。
				copyAndAtomicReplace(target.backupBinary, executable);
			}
			if (target.fromCommit && target.repoDir && fs.existsSync(path.join(target.repoDir, ".git"))) {
				await resetTo(run, target.repoDir, target.fromCommit);
			}
		} else if (target.fromCommit) {
			await assertGitRepo(run, target.repoDir);
			if (!(await isClean(run, target.repoDir))) {
				log.warn("[self-repair] 回滚时工作树不干净，仍强制重置到基线 commit 以防停留在损坏版本");
			}
			await resetTo(run, target.repoDir, target.fromCommit);
			restoreNodeModules(target);
		}
		// 外部项目：优先 rollbackCmd
		if (target.project !== "self" && !target.deployMode) {
			const project = safeResolveExternal(config, target.project);
			if (project?.rollbackCmd) {
				const argv = splitCommand(project.rollbackCmd);
				if (argv.length) await run(argv[0], argv.slice(1), NPM_TIMEOUT_MS, target.repoDir).catch(() => undefined);
			}
		}
	} catch (err) {
		log.error("[self-repair] 回滚执行失败（事务保留供人工处置）:", (err as Error).message);
		const failed: RepairTransaction = { ...target, phase: "rolled-back", rollbackReason: `${opts.reason}（回滚动作本身失败：${(err as Error).message.slice(0, 200)}）`, ...manualPatch };
		writeTransaction(config.stateDir, failed);
		return failed;
	}
	const rolled: RepairTransaction = { ...target, phase: "rolled-back", rollbackReason: opts.reason, ...manualPatch };
	// 保留 active.json（旧版进程启动 pickup → 告警归档）；但清 boot-ready
	try { fs.rmSync(path.join(config.stateDir, "self-repair", "boot-ready.json"), { force: true }); } catch { /* 忽略 */ }
	writeTransaction(config.stateDir, rolled);
	opts.restart?.();
	return rolled;
}

function readArchived(config: AppConfig, repairId: string): RepairTransaction | undefined {
	const file = selfRepairPath(config.stateDir, "history", `${repairId}.json`);
	try {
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
	console.log(`[boot-rollback] 已恢复至 ${tx.fromCommit || tx.backupBinary || "基线"}；phase=${tx.phase}`);
	return 0;
}
