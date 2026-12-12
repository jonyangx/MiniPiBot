import { readableError } from "../infra/error-message.ts";
/**
 * BRD-017 R1：会话保留期清理——补上 sessions/ 最后一个无界写盘点。
 *
 * 现状背景：单 chatKey 内 2MB 轮转（chat.old 一份）有界，但 chatKey 目录数量本身无界；
 * tmp-cleanup 只作用 <stateDir>/tmp。长期运行的 Pi 上 sessions/ 只增不减——SD 卡第一
 * 故障源的项目不允许这个洞。
 *
 * 判定：目录内「最后写入的 transcript 文件」（*.jsonl 与 chat.old）的 mtime = 最后一次
 * 真实对话时间（TTL dispose→重开不触碰 JSONL 文件，mtime 天然只被真实消息推进；判定
 * 刻意排除 index.json——BRD-017 R2 的 flush 会更新目录但不是对话活动）。
 *
 * 护栏：只处理 sessions/ 根下名字匹配 sanitizeId 输出格式的目录（可读前缀 ≤41 字符 +
 * `-` + 64 hex）；router.activeKeys 命中的目录跳过（在途会话的 JSONL 被删会让写入落进
 * 已 unlink 的 inode）；删除失败记 error 继续其余目录。
 */
import fs from "node:fs";
import path from "node:path";
import type { AppConfig } from "../config/config.ts";
import { sanitizeId } from "../config/config.ts";
import type { ChatRouter } from "../chat/router.ts";
import { log } from "../infra/logger.ts";

/** sanitizeId 输出格式：可读前缀（含 `_` 规避前缀，≤41 字符）+ `-` + SHA256 64 hex。 */
const SANITIZED_DIR_RE = /^[A-Za-z0-9_-]{1,41}-[0-9a-f]{64}$/;

export interface PruneCandidate {
	/** sanitizeId(chatKey) 目录名 */
	dir: string;
	bytes: number;
	lastActiveMs: number;
}

export interface PruneResult {
	/** 扫描到的合法会话目录数 */
	scanned: number;
	/** 达到保留期、将被（或已被）删除的目录 */
	candidates: PruneCandidate[];
	pruned: number;
	freedBytes: number;
	/** 名字不匹配 sanitizeId 格式而跳过的条目数（绝不碰，防误删非会话目录） */
	skipped: number;
	errors: string[];
}

/** 目录内最后活动时间：transcript 文件（*.jsonl / chat.old）的最大 mtime；无 transcript 时回退目录 mtime。 */
function lastTranscriptMtime(dir: string): number {
	let newest = 0;
	try {
		for (const f of fs.readdirSync(dir)) {
			if (!(f.endsWith(".jsonl") || f === "chat.old")) continue;
			try {
				const st = fs.statSync(path.join(dir, f));
				if (st.isFile()) newest = Math.max(newest, st.mtimeMs);
			} catch { /* 竞态消失的文件：忽略 */ }
		}
	} catch { /* 目录不可读：回退 0（视为过期）由外层 try 保护 */ }
	if (newest > 0) return newest;
	try {
		return fs.statSync(dir).mtimeMs;
	} catch {
		return 0;
	}
}

function dirBytes(dir: string): number {
	let bytes = 0;
	try {
		for (const f of fs.readdirSync(dir)) {
			try { bytes += fs.statSync(path.join(dir, f)).size; } catch { /* 竞态 */ }
		}
	} catch { /* 不可读目录按 0 计 */ }
	return bytes;
}

export interface PruneOptions {
	stateDir: string;
	/** 保留天数（≤0 = 关闭：直接返回空结果） */
	retentionDays: number;
	/** 活跃保护名单（chatKey；sanitizeId(key) 命中的目录跳过） */
	activeKeys?: Iterable<string>;
	/** 默认删除；true 只列候选不动盘（CLI 默认展示态） */
	dryRun?: boolean;
	now?: () => number;
}

export function pruneSessions(opts: PruneOptions): PruneResult {
	const result: PruneResult = { scanned: 0, candidates: [], pruned: 0, freedBytes: 0, skipped: 0, errors: [] };
	if (!(opts.retentionDays > 0)) return result;
	const root = path.join(opts.stateDir, "sessions");
	let entries: string[] = [];
	try {
		entries = fs.readdirSync(root);
	} catch {
		return result; // sessions/ 不存在 = 无会话
	}
	const cutoff = (opts.now ?? (() => Date.now()))() - opts.retentionDays * 24 * 60 * 60 * 1000;
	const active = new Set([...(opts.activeKeys ?? [])].map((key) => sanitizeId(key)));
	for (const name of entries) {
		const dir = path.join(root, name);
		let isDir = false;
		try { isDir = fs.statSync(dir).isDirectory(); } catch { continue; }
		if (!isDir) continue;
		if (!SANITIZED_DIR_RE.test(name)) {
			result.skipped += 1;
			continue;
		}
		result.scanned += 1;
		if (active.has(name)) continue; // 进程内在途会话保护
		const lastActiveMs = lastTranscriptMtime(dir);
		if (lastActiveMs >= cutoff) continue;
		const bytes = dirBytes(dir);
		result.candidates.push({ dir: name, bytes, lastActiveMs });
		if (opts.dryRun) continue;
		try {
			fs.rmSync(dir, { recursive: true, force: true });
			result.pruned += 1;
			result.freedBytes += bytes;
		} catch (err) {
			result.errors.push(`${name}: ${readableError(err)}`);
		}
	}
	return result;
}

export interface SessionPruner {
	/** 60s sweeper 每 tick 调用；内部按「每日到达 MINIPIBOT_TMP_CLEANUP_HOUR 后跑一次」门控（与 tmp-cleanup 同时刻，独立去重）。 */
	maybeRun(): Promise<void>;
}

/** serve 装配的每日清理器：门控逻辑与 tmp-cleanup 同构（lastRunDate + hour），随 sweeper 驱动。 */
export function createSessionPruner(config: AppConfig, router: ChatRouter, now: () => Date = () => new Date()): SessionPruner {
	let lastRunDate = "";
	return {
		async maybeRun(): Promise<void> {
			const nowDate = now();
			const key = `${nowDate.getFullYear()}-${nowDate.getMonth()}-${nowDate.getDate()}`;
			if (key === lastRunDate) return;
			if (nowDate.getHours() < config.tmpCleanup.hour) return; // 与 tmp-cleanup 同一低峰时刻
			lastRunDate = key;
			const days = config.sessionRetentionDays;
			if (!(days > 0)) return;
			const result = pruneSessions({ stateDir: config.stateDir, retentionDays: days, activeKeys: router.activeKeys(), now: () => nowDate.getTime() });
			if (result.pruned > 0) {
				log.info("[session-retention] pruned expired sessions", {
					retentionDays: days, pruned: result.pruned,
					mib: Math.round(result.freedBytes / 1048576), skipped: result.skipped,
				});
			}
			if (result.errors.length) log.error("[session-retention] prune errors:", result.errors);
		},
	};
}
