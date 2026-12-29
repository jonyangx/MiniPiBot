import { lstat, mkdir, readdir, rename, rm, rmdir } from "node:fs/promises";
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { AppConfig } from "../config/config.ts";
import { log } from "../infra/logger.ts";
import { enforceTrashCapacity, sweepExpired } from "../infra/trash.ts";

export interface CleanupStats {
	/** 删除的文件/目录条数（目录树整体记 1） */
	removed: number;
	/** 释放的字节数（文件大小合计；目录按树内文件合计） */
	bytes: number;
}

/** BRD-018 F2：dry-run 选项——只统计「将删什么」，不动盘。 */
export interface CleanOptions {
	dryRun?: boolean;
}

export interface TempCleaner {
	/** 到达配置小时且当天未跑过则执行一次；返回本次是否执行与清理量。 */
	maybeRun(now?: number): Promise<CleanupStats & { ran: boolean }>;
}

async function subtreeBytes(dir: string): Promise<number> {
	let bytes = 0;
	for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
		const target = path.join(dir, entry.name);
		if (entry.isDirectory()) bytes += await subtreeBytes(target);
		else bytes += (await lstat(target).catch(() => undefined))?.size ?? 0;
	}
	return bytes;
}

/**
 * 删除 mtime 早于 cutoff 的单个条目。
 * - 文件/symlink：symlink 只按自身 mtime 判定，绝不跟随（unlink 不影响目标）。
 * - 老目录：整树删除（树内的年轻文件也一并删除——目录本身已停用）。
 * - 年轻目录：递归清理老孩子；清空后移除该目录（removeEmpty，tmpDir 根除外）。
 */
/**
 * tmp 下的长期结构化容器目录：即使容器自身 mtime 较旧，也只递归清理内部过期子项，
 * 绝不整树删除活跃子目录。BRD-018 §3 总账中标记为受保护的条目必须都在此（F3 ledger 守卫测试钉死）。
 * - checkpoints（F3 发现补登）：根目录只在新增工作区时更新 mtime，而内层检查点随编码会话
 *   持续写入——整树删会误删活跃工作区的新鲜检查点。
 * - npm-cache（F3 发现补登）：/update 运行期间 npm 持续写缓存，而根 mtime 只在首次创建
 *   时更新——整树删可能砸中正在进行的 /update（npm ci 读写缓存被 ENOENT 打断）。
 * - self-repair：自修 git worktree 隔离目录；在途自修工作树不可因根 mtime 陈旧被整树误删。
 * - lock-stage（2026-12 散落收敛补登）：acquireDirectoryLock 暂存父目录——暂存子目录毫秒级存在，
 *   但父目录 mtime 更新与 mkdtemp 之间存在窄窗口，整树删可能砸中在途获锁；宁可漏保护不可误删。
 */
// [新增] "trash" 键（与 approval-undo 同构的自保护容器——trash 自身状态不可因根
//   mtime 陈旧被整树误删）。仅追加集合键（union 只增不减）；trash 内部条目过期由
//   trash 自身的保留期清扫删除（UC-004），不依赖本清单的 mtime 语义。
// 用例文档：docs/domains/002-reversible-deletion/usecases/002-retention-governance/usecase.md
// 应用规则：BR-014（结构化容器注册准入）；BR-015（ledger 守卫
//   test/ops/tmp-cleanup-ledger.test.ts 总账已同步补登 trash 条目）。
export const STRUCTURAL_ROOTS = new Set(["coding", "wecom-attachments", "tool-results", "media", "approval-undo", "scripts", "checkpoints", "npm-cache", "self-repair", "trash", "lock-stage"]);

async function cleanEntry(target: string, cutoff: number, stats: CleanupStats, removeEmpty: boolean, preserveSelf = false, dryRun = false): Promise<void> {
	const info = await lstat(target).catch(() => undefined);
	if (!info) return;
	const old = info.mtimeMs < cutoff;
	if (!info.isDirectory()) {
		if (!old) return;
		stats.removed++;
		// symlink 自身不占用文件数据，不计入释放字节（lstat.size 是目标路径长度）。
		if (!info.isSymbolicLink()) stats.bytes += info.size;
		if (dryRun) return;
		try {
			await rm(target, { force: true });
		} catch { /* 单个条目失败不阻断本轮 */ }
		return;
	}
	if (old && !preserveSelf) {
		stats.bytes += await subtreeBytes(target);
		stats.removed++;
		if (dryRun) return;
		try {
			await rm(target, { recursive: true, force: true });
		} catch { /* 整树失败留给下一轮 */ }
		return;
	}
	const children = await readdir(target).catch(() => [] as string[]);
	if (dryRun) {
		// dry-run：子项计数进临时 stats，便于判断「全部子项都会被删 → 本目录会被清空移除」。
		const sub: CleanupStats = { removed: 0, bytes: 0 };
		for (const child of children) {
			await cleanEntry(path.join(target, child), cutoff, sub, true, false, true);
		}
		stats.removed += sub.removed;
		stats.bytes += sub.bytes;
		if (removeEmpty && !preserveSelf && children.length > 0 && sub.removed === children.length) stats.removed++;
		return;
	}
	for (const child of children) {
		await cleanEntry(path.join(target, child), cutoff, stats, true, false, false);
	}
	if (!removeEmpty || preserveSelf) return;
	const remaining = await readdir(target).catch(() => ["keep"]);
	if (!remaining.length) {
		try {
			await rmdir(target);
			stats.removed++;
		} catch { /* 并发写入或已消失 */ }
	}
}

/** 递归清理 tmpDir 下 mtime 早于 cutoff 的条目；tmpDir 根及结构化容器自身永不整树删除。 */
export async function cleanTempDir(tmpDir: string, cutoff: number, opts: CleanOptions = {}): Promise<CleanupStats> {
	const stats: CleanupStats = { removed: 0, bytes: 0 };
	for (const child of await readdir(tmpDir).catch(() => [])) {
		// BRD-045：tmp/trash 由 trash 自身的保留期清扫（sweepExpired，默认 7 天）独占治理，
		// 绝不可被 3 天 mtime 清理穿透（renameSync 保留旧文件 mtime 会导致 Day 1 载荷丢失）。
		if (child === "trash") continue;
		await cleanEntry(path.join(tmpDir, child), cutoff, stats, true, STRUCTURAL_ROOTS.has(child), opts.dryRun === true);
	}
	return stats;
}

export interface CapacityStats extends CleanupStats {
	/** enforcement 开始时的超限字节数（总量 − 预算；未超限 = 0） */
	overBytes: number;
}

/**
 * BRD-018 F1 容量护栏：tmp 总量超过 maxBytes 时按 mtime 升序驱逐最老叶子条目
 * （文件/symlink，symlink 只 unlink 本身不计字节），直到回到预算内。
 * 最后手段阀门——3 天窗口内总量理论上无界（spillover/media 无自过期上限）；
 * 压力下可能驱逐在途数据（默认关闭，运营者显式配置 tmp.maxTotalMiB 才启用）。
 * 结构化容器本身绝不删除；驱逐后自底向上清空残留空目录（tmpDir 根与容器除外）。
 */
export async function enforceCapacity(tmpDir: string, maxBytes: number, opts: CleanOptions = {}): Promise<CapacityStats> {
	const stats: CapacityStats = { removed: 0, bytes: 0, overBytes: 0 };
	if (!(maxBytes > 0)) return stats;
	interface Leaf { path: string; mtimeMs: number; size: number; symlink: boolean }
	const leaves: Leaf[] = [];
	const dirs: string[] = [];
	const walk = async (dir: string): Promise<void> => {
		for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
			// BRD-045：tmp/trash 容量护栏由 enforceTrashCapacity 按条目原子驱逐，不可拆散删除内部文件。
			if (dir === tmpDir && entry.name === "trash") continue;
			const target = path.join(dir, entry.name);
			if (entry.isDirectory()) {
				dirs.push(target);
				await walk(target);
			} else {
				const info = await lstat(target).catch(() => undefined);
				if (!info) continue;
				leaves.push({ path: target, mtimeMs: info.mtimeMs, size: info.isSymbolicLink() ? 0 : info.size, symlink: info.isSymbolicLink() });
			}
		}
	};
	await walk(tmpDir);
	const total = leaves.reduce((sum, leaf) => sum + leaf.size, 0);
	stats.overBytes = Math.max(0, total - maxBytes);
	if (total <= maxBytes) return stats;
	const victim = total - maxBytes;
	let freed = 0;
	for (const leaf of [...leaves].sort((a, b) => a.mtimeMs - b.mtimeMs)) {
		if (freed >= victim) break;
		if (!opts.dryRun) {
			try {
				await rm(leaf.path, { force: true }); // symlink 只 unlink 链接本身，绝不跟随
			} catch {
				continue; /* 单条失败不阻断 */
			}
		}
		freed += leaf.size;
		stats.removed++;
		stats.bytes += leaf.size;
	}
	// 驱逐后自底向上清空残留空目录（深度优先收集 → 逆序即叶子在前；tmpDir 根与结构化容器除外）。
	if (!opts.dryRun) {
		const protectedDirs = new Set([tmpDir, ...[...STRUCTURAL_ROOTS].map((name) => path.join(tmpDir, name))]);
		for (const dir of [...dirs].reverse()) {
			if (protectedDirs.has(dir)) continue;
			const remaining = await readdir(dir).catch(() => ["keep"]);
			if (!remaining.length) await rmdir(dir).catch(() => { /* 并发写入 */ });
		}
	}
	return stats;
}

export interface TmpUsageEntry { name: string; bytes: number }

export interface TmpUsage {
	/** 总字节（文件实占；symlink 不计） */
	totalBytes: number;
	/** 顶层条目分解（按字节降序；根下散文件逐条计入） */
	top: TmpUsageEntry[];
	/** 最老叶子条目的 mtime（无条目 = 0） */
	oldestMs: number;
	/** 叶子条目数（文件 + symlink） */
	leafCount: number;
}

/**
 * BRD-018 F2/F4 共用：tmp 占用盘点（同步实现——doctor 体检是同步函数）。只读，不动盘。
 * symlink 只按自身 mtime 计年龄、不计字节（与清扫口径一致）。
 */
export function collectTmpUsage(tmpDir: string): TmpUsage {
	const usage: TmpUsage = { totalBytes: 0, top: [], oldestMs: 0, leafCount: 0 };
	const recordLeaf = (info: fs.Stats): number => {
		usage.leafCount++;
		usage.oldestMs = usage.oldestMs === 0 ? info.mtimeMs : Math.min(usage.oldestMs, info.mtimeMs);
		const bytes = info.isSymbolicLink() ? 0 : info.size;
		usage.totalBytes += bytes;
		return bytes;
	};
	const walk = (dir: string): number => {
		let entries: fs.Dirent[];
		try {
			entries = fs.readdirSync(dir, { withFileTypes: true });
		} catch {
			return 0;
		}
		let bytes = 0;
		for (const e of entries) {
			const p = path.join(dir, e.name);
			if (e.isDirectory()) {
				bytes += walk(p);
				continue;
			}
			try {
				bytes += recordLeaf(fs.lstatSync(p));
			} catch { /* 竞态消失 */ }
		}
		return bytes;
	};
	let entries: fs.Dirent[];
	try {
		entries = fs.readdirSync(tmpDir, { withFileTypes: true });
	} catch {
		return usage; // tmp/ 不存在或不可读 = 空盘点
	}
	for (const e of entries) {
		const p = path.join(tmpDir, e.name);
		if (e.isDirectory()) {
			usage.top.push({ name: e.name, bytes: walk(p) });
		} else {
			try {
				usage.top.push({ name: e.name, bytes: recordLeaf(fs.lstatSync(p)) });
			} catch { /* 竞态消失 */ }
		}
	}
	usage.top.sort((a, b) => b.bytes - a.bytes);
	return usage;
}

/**
 * 临时目录维护调度（挂 60s sweeper）：每天到达配置小时（本地时区）后执行一次，
 * 删除 mtime 早于 olderThanDays 的临时文件/目录。进行中的附件与编码工作区
 * 文件 mtime 较新，不会被误删。lastRun 仅存内存：进程重启后同日可能重跑一次，
 * 删除是幂等的，无副作用。
 */
export function createTempCleaner(config: AppConfig): TempCleaner {
	const tmpDir = config.tmpDir;
	let lastRunDate = "";
	return {
		async maybeRun(now = Date.now()) {
			const date = new Date(now);
			const key = `${date.getFullYear()}-${date.getMonth() + 1}-${date.getDate()}`;
			// BRD-006 R6 热键：tmp 配置调用时取值（config 对象被 sweeper 热重载原地更新）。
			const tmpCleanup = config.tmpCleanup;
			const due = tmpCleanup.enabled && key !== lastRunDate && date.getHours() >= tmpCleanup.hour;
			if (!due) return { ran: false, removed: 0, bytes: 0 };
			lastRunDate = key;
			try {
				const cutoff = now - tmpCleanup.olderThanDays * 24 * 60 * 60 * 1000;
				const stats = await cleanTempDir(tmpDir, cutoff);
				// [新增] tmp 清理后串行驱动 trash 保留期清扫 + 容量护栏（同进程串行，先 tmp 后
				//   trash；trash 关闭或 retentionDays=0 / maxTotalMiB=0 时各自 no-op）。
				//   失败仅 log.warn，不外抛（tmp 清理同款容错口径——内层 try/catch 保证 tmp
				//   统计不受 trash 故障影响）。
				// 用例文档：docs/domains/002-reversible-deletion/usecases/002-retention-governance/usecase.md
				// 应用规则：BR-012（retentionDays 默认 7，0 = 关闭清扫）；BR-013（最旧优先驱逐）；
				//   BR-014（trash 已注册 STRUCTURAL_ROOTS，容器根不受本流程整树删除）。
				let trashRemoved = 0;
				let trashBytes = 0;
				try {
					const trashCfg = config.delete?.trash;
					if (trashCfg?.enabled && trashCfg.retentionDays > 0) {
						const swept = await sweepExpired({ stateDir: config.stateDir, config: trashCfg }, now);
						trashRemoved += swept.removed;
						trashBytes += swept.bytes;
					}
					if (trashCfg?.enabled && trashCfg.maxTotalMiB > 0) {
						const evicted = await enforceTrashCapacity({ stateDir: config.stateDir, config: trashCfg }, trashCfg.maxTotalMiB * 1048576);
						trashRemoved += evicted.removed;
						trashBytes += evicted.bytes;
					}
					if (trashRemoved) {
						log.info("[tmp-cleanup] trash governed", { removed: trashRemoved, mib: Math.round(trashBytes / 1048576) });
					}
				} catch (err) {
					log.warn("[tmp-cleanup] trash sweep failed:", err);
				}
				// F1 容量护栏：age 清理后总量仍超限时按 mtime 升序驱逐最老条目（默认关闭）。
				const maxBytes = tmpCleanup.maxTotalMiB * 1048576;
				const cap = maxBytes > 0 ? await enforceCapacity(tmpDir, maxBytes) : { removed: 0, bytes: 0, overBytes: 0 };
				if (cap.removed) {
					log.info("[tmp-cleanup] capacity enforced", { maxMib: tmpCleanup.maxTotalMiB, evicted: cap.removed, mib: Math.round(cap.bytes / 1048576) });
				}
				const merged: CleanupStats = { removed: stats.removed + cap.removed + trashRemoved, bytes: stats.bytes + cap.bytes + trashBytes };
				if (merged.removed) {
					log.info("[tmp-cleanup] cleaned", { removed: merged.removed, mib: Math.round(merged.bytes / 1048576) });
				}
				return { ran: true, ...merged };
			} catch (err) {
				log.warn("[tmp-cleanup] run failed:", err);
				return { ran: true, removed: 0, bytes: 0 };
			}
		},
	};
}

/* ---------------- stateDir 根目录散落临时产物收敛（存量 + 崩溃残留一次性清扫） ---------------- */

/**
 * 背景：历史版本把 mkdtemp 暂存建在目标同级（目录锁/运维脚本/skill 安装暂存），
 * 原子写暂存与目标同目录——进程被 SIGKILL/断电（Pi 第一故障源）打斷时残留物
 * 散落在 stateDir 根目录与 skills/、bin/ 下。代码已收敛到 tmp/（见各调用点），
 * 本节提供存量与崩溃残留的收敛清扫：
 * - 只认「已知散落模式」且 mtime 早于保留期的条目（缺省 24h，在途操作绝不受影响）；
 * - 动作是**移动**到 `<tmpDir>/root-swept/<批次>/`（不删除原内容，可人工检查；
 *   之后随 tmp-cleanup 按常规保留期过期回收）——绝不触碰任何状态/配置/凭据文件；
 * - 默认 dry-run 只报清单；绝不递归进入子目录、绝不跟随 symlink。
 */

export interface ScatterEntry {
	/** 绝对路径 */
	path: string;
	/** 位置（stateDir 根 / skills / bin） */
	location: string;
	/** 散落类别（可读） */
	kind: string;
	mtimeMs: number;
}

export interface ScatterSweepResult {
	scanned: ScatterEntry[];
	moved: number;
	failed: number;
	sweepDir?: string;
}

/** 已知散落模式：仅匹配「暂存产物」命名，任何状态/配置/凭据文件名都不可能命中。 */
const SCATTER_RULES: ReadonlyArray<{ dir: string; match: (name: string) => boolean; kind: string }> = [
	// 原子写残留：writeJsonAtomic / writeJsonDurable / writeTextAtomic / boot-recovery / recovery
	// 暂存名形如 `config.json.<uuid>.tmp` / `.config.json.<uuid>.tmp`——任何状态文件本身不以 .tmp 结尾。
	{ dir: ".", match: (n) => n.toLowerCase().endsWith(".tmp"), kind: "原子写暂存残留" },
	// 目录锁暂存残留：acquireDirectoryLock 旧式 `${lock}-XXXX`（.config-json.lock-* / .pi-runtime.lock-*）。
	// 在持锁目录名恒为 `.config-json.lock` / `.pi-runtime.lock`（无 -XXXX 后缀），不会命中。
	{ dir: ".", match: (n) => /^\.[-\w.]+\.lock-[a-zA-Z0-9]+$/.test(n), kind: "目录锁暂存残留" },
	// skill 安装暂存残留：旧式 skills/.install-XXXX（伪 skill 目录，会被技能扫描误认）。
	{ dir: "skills", match: (n) => /^\.install-[a-zA-Z0-9]+$/.test(n), kind: "skill 安装暂存残留" },
	// 运维脚本/更新二进制暂存残留：旧式 bin/.minipibot-scripts-XXXX、bin/.minipibot-update-bin-<txid>。
	{ dir: "bin", match: (n) => /^\.minipibot-(scripts|update-bin)-[a-zA-Z0-9-]+$/.test(n), kind: "更新暂存残留" },
];

function scanScatterDir(root: string, dir: string, cutoffMs: number, out: ScatterEntry[]): void {
	const base = path.join(root, dir);
	let names: string[];
	try { names = fs.readdirSync(base, { encoding: "utf8" }); }
	catch { return; /* 目录缺失/不可读 → 该位置无散落 */ }
	for (const name of names) {
		const target = path.join(base, name);
		const rule = SCATTER_RULES.find((r) => r.dir === dir && r.match(name));
		if (!rule) continue;
		const info = fs.lstatSync(target, { throwIfNoEntry: false });
		if (!info || info.mtimeMs >= cutoffMs) continue; // 年轻条目 = 可能在途，绝不触碰
		out.push({ path: target, location: dir === "." ? "stateDir 根" : dir, kind: rule.kind, mtimeMs: info.mtimeMs });
	}
}

/** 扫描 stateDir 根/skills/bin 下已知散落模式（只读不动盘；young 条目不报）。 */
export function collectRootScatter(stateDir: string, opts?: { olderThanMs?: number }): ScatterEntry[] {
	const cutoffMs = Date.now() - (opts?.olderThanMs ?? 24 * 60 * 60 * 1000);
	const out: ScatterEntry[] = [];
	for (const dir of new Set(SCATTER_RULES.map((r) => r.dir))) {
		scanScatterDir(stateDir, dir, cutoffMs, out);
	}
	return out.sort((a, b) => a.path.localeCompare(b.path));
}

/** 把扫描到的散落条目移动到 <tmpDir>/root-swept/<批次>/；单条失败跳过不阻断。 */
export async function sweepRootScatter(stateDir: string, tmpDir: string, opts?: { olderThanMs?: number; dryRun?: boolean }): Promise<ScatterSweepResult> {
	const scanned = collectRootScatter(stateDir, opts);
	const dryRun = opts?.dryRun !== false;
	if (dryRun || !scanned.length) return { scanned, moved: 0, failed: 0 };
	const sweepDir = path.join(tmpDir, "root-swept", `${Date.now()}-${randomUUID().slice(0, 8)}`);
	await mkdir(sweepDir, { recursive: true, mode: 0o700 });
	let moved = 0;
	let failed = 0;
	for (const entry of scanned) {
		let dest = path.join(sweepDir, path.basename(entry.path));
		try {
			await rename(entry.path, dest);
			moved++;
		} catch {
			// 同名碰撞（极罕见）或跨设备：换名重试一次，仍失败则保留原处（fail-open 不破坏现场）。
			dest = path.join(sweepDir, `${randomUUID().slice(0, 8)}-${path.basename(entry.path)}`);
			try { await rename(entry.path, dest); moved++; }
			catch { failed++; }
		}
	}
	if (moved) log.info("[tmp-cleanup] root scatter swept", { moved, failed, sweepDir });
	return { scanned, moved, failed, sweepDir };
}
