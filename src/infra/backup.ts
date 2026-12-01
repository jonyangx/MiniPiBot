/**
 * 记忆类文件（SOUL/MEMORY/USER/corrections）的写前备份轮换：
 * agent 修改这些文件前先备份原文件（用户同意 agent 修改 = 工具调用那一刻），
 * 最多保留 maxBackups 份（默认 5），后续直接覆盖最旧的。
 * 备份与原文件同目录：`<file>.bak.1`（最新）… `<file>.bak.5`（最旧）。
 * 直接操作原文件——不区分工作区/宿主区，无中间工作副本。
 */
import fs from "node:fs";
import { log } from "./logger.ts";

export const MAX_MEMORY_BACKUPS = 5;

/**
 * 写前备份：把 file 当前内容轮换为 .bak.1（旧的 .bak.1→.bak.2 …最旧的被覆盖）。
 * 文件不存在或读取失败时静默跳过（首次写入无可备份，失败不阻塞主流程）。
 */
export function backupFileRotating(file: string, maxBackups: number = MAX_MEMORY_BACKUPS): void {
	if (maxBackups < 1) return;
	try {
		const stat = fs.statSync(file);
		if (!stat.isFile()) return;
	} catch {
		return; // 无原文件（首次写入）：无需备份
	}
	// .bak.5（最旧）被覆盖丢弃，其余整体后移一位。
	for (let i = maxBackups; i > 1; i--) {
		const from = `${file}.bak.${i - 1}`;
		const to = `${file}.bak.${i}`;
		if (from === to) continue;
		try {
			fs.rmSync(to, { force: true }); // Windows rename 目标存在会 EPERM：先删目标
			fs.renameSync(from, to); // from 不存在（链未填满）时静默跳过
		} catch {
			/* rename 失败（如文件锁竞态）跳过该槽位，不阻塞写入 */
		}
	}
	try {
		fs.copyFileSync(file, `${file}.bak.1`);
		log.info("[backup] rotated", { file, maxBackups });
	} catch (err) {
		log.warn("[backup] copy failed:", { file, message: (err as Error).message });
	}
}
