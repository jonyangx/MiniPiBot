import { lstat, readdir, rm, rmdir } from "node:fs/promises";
import path from "node:path";
import type { AppConfig } from "../config/config.ts";
import { log } from "../infra/logger.ts";

export interface CleanupStats {
	/** 删除的文件/目录条数（目录树整体记 1） */
	removed: number;
	/** 释放的字节数（文件大小合计；目录按树内文件合计） */
	bytes: number;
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
/** tmp 下的长期结构化容器目录：即使容器自身 mtime 较旧，也只递归清理内部过期子项，绝不整树删除活跃子目录。 */
const STRUCTURAL_ROOTS = new Set(["coding", "wecom-attachments", "tool-results", "media", "approval-undo", "scripts"]);

async function cleanEntry(target: string, cutoff: number, stats: CleanupStats, removeEmpty: boolean, preserveSelf = false): Promise<void> {
	const info = await lstat(target).catch(() => undefined);
	if (!info) return;
	const old = info.mtimeMs < cutoff;
	if (!info.isDirectory()) {
		if (!old) return;
		try {
			await rm(target, { force: true });
			stats.removed++;
			// symlink 自身不占用文件数据，不计入释放字节（lstat.size 是目标路径长度）。
			if (!info.isSymbolicLink()) stats.bytes += info.size;
		} catch { /* 单个条目失败不阻断本轮 */ }
		return;
	}
	if (old && !preserveSelf) {
		stats.bytes += await subtreeBytes(target);
		try {
			await rm(target, { recursive: true, force: true });
			stats.removed++;
		} catch { /* 整树失败留给下一轮 */ }
		return;
	}
	for (const child of await readdir(target).catch(() => [])) {
		await cleanEntry(path.join(target, child), cutoff, stats, true, false);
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
export async function cleanTempDir(tmpDir: string, cutoff: number): Promise<CleanupStats> {
	const stats: CleanupStats = { removed: 0, bytes: 0 };
	for (const child of await readdir(tmpDir).catch(() => [])) {
		await cleanEntry(path.join(tmpDir, child), cutoff, stats, true, STRUCTURAL_ROOTS.has(child));
	}
	return stats;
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
				if (stats.removed) {
					log.info("[tmp-cleanup] cleaned", { removed: stats.removed, mib: Math.round(stats.bytes / 1048576) });
				}
				return { ran: true, ...stats };
			} catch (err) {
				log.warn("[tmp-cleanup] run failed:", err);
				return { ran: true, removed: 0, bytes: 0 };
			}
		},
	};
}
