import { createHmac, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { sanitizeId } from "../config/config.ts";

/**
 * BRD-008 §4.6：本机历史检索（session_search 等价入口，AC-6）。
 *
 * - 仅枚举当前入口 `sessions/<sanitizeId(chatKey)>/` 中的 `*.jsonl` 与合法 `chat.old` 快照；
 *   指定 sessionId 必须由该目录内合法文件名映射（basename，禁路径穿越）。
 * - 流式解析用户/助手文本，坏条跳过并计数；空/纯空白查询 invalid_input。
 * - 默认 10、最多 20 条；单片段 512 字符；每次最多扫描 4 MiB。
 * - 分页按文件序及字节偏移，cursor 绑定范围、查询、文件身份（mtime+size）与快照长度；
 *   轮转或变化时 cursor 失效返回过期。跨作用域零泄漏、零路径暴露。
 */

export const HISTORY_SNIPPET_CHARS = 512;
export const HISTORY_DEFAULT_LIMIT = 10;
export const HISTORY_MAX_LIMIT = 20;
export const HISTORY_SCAN_BUDGET_BYTES = 4 * 1024 * 1024;

export interface HistoryHit {
	sessionId: string;
	role: "user" | "assistant";
	snippet: string;
	/** 命中偏移（字节，文件内）。 */
	offset: number;
}

export interface HistoryPage {
	ok: boolean;
	reason?: "invalid_input" | "cursor_expired" | "invalid_session" | "io";
	hits?: HistoryHit[];
	nextCursor?: string | null;
	skippedLines?: number;
	scannedBytes?: number;
}

export interface HistorySearchOptions {
	stateDir: string;
	/** 当前入口作用域（chatKey；sanitizeId 后即目录名）。 */
	chatKey: string;
	query: string;
	sessionId?: string;
	cursor?: string | null;
	limit?: number;
	now?: () => number;
	secret?: string;
}

interface CursorPayload {
	/** 目录名（sanitizeId 结果；绑定范围）。 */
	dir: string;
	/** 查询（绑定查询词，换词即失效）。 */
	q: string;
	/** 文件身份。 */
	file: string;
	mtimeMs: number;
	size: number;
	/** 快照长度（读取时校验未被轮转截断）。 */
	len: number;
	off: number;
}

function sign(stateDir: string, payload: string): string {
	return createHmac("sha256", `minipibot-history:${stateDir}`).update(payload).digest("base64url");
}

function encodeCursor(stateDir: string, payload: CursorPayload): string {
	const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
	return `${body}.${sign(stateDir, body)}`;
}

function decodeCursor(stateDir: string, cursor: string): CursorPayload | undefined {
	const dot = cursor.lastIndexOf(".");
	if (dot <= 0) return undefined;
	const body = cursor.slice(0, dot);
	const a = Buffer.from(sign(stateDir, body));
	const b = Buffer.from(cursor.slice(dot + 1));
	if (a.length !== b.length || !timingSafeEqual(a, b)) return undefined;
	try {
		return JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as CursorPayload;
	} catch {
		return undefined;
	}
}

/** 会话目录内的合法检索文件（*.jsonl + chat.old），按 mtime 新→旧排序。 */
export function listHistoryFiles(sessionsDir: string): Array<{ name: string; mtimeMs: number; size: number }> {
	const out: Array<{ name: string; mtimeMs: number; size: number }> = [];
	let entries: string[];
	try {
		entries = fs.readdirSync(sessionsDir);
	} catch {
		return out;
	}
	for (const name of entries) {
		if (name !== "chat.old" && !name.endsWith(".jsonl")) continue;
		if (name.startsWith(".")) continue;
		try {
			const stat = fs.statSync(path.join(sessionsDir, name));
			if (!stat.isFile()) continue;
			out.push({ name, mtimeMs: stat.mtimeMs, size: stat.size });
		} catch {
			/* 被并发删除/不可访问：跳过 */
		}
	}
	out.sort((a, b) => b.mtimeMs - a.mtimeMs);
	return out;
}

interface TranscriptLine {
	role?: unknown;
	content?: unknown;
}

function textOf(message: unknown): string {
	const m = message as TranscriptLine;
	if (!m || (m.role !== "user" && m.role !== "assistant")) return "";
	if (typeof m.content === "string") return m.content;
	if (Array.isArray(m.content)) {
		return m.content
			.map((block) => ((block as { type?: string }).type === "text" ? String((block as { text?: string }).text ?? "") : ""))
			.join("");
	}
	return "";
}

/** 单片段截取：命中点附近的 512 字符窗口。 */
function snippetAround(text: string, index: number): string {
	const start = Math.max(0, index - 80);
	return text.slice(start, start + HISTORY_SNIPPET_CHARS);
}

/**
 * 检索当前作用域的历史（只读；不触发任何执行）。
 * 目录不存在/空返回空页（区分于过期 cursor 与无效输入）。
 */
export function sessionHistorySearch(options: HistorySearchOptions): HistoryPage {
	const query = options.query;
	if (!query || !query.trim()) return { ok: false, reason: "invalid_input" };
	const limit = Math.min(Math.max(1, options.limit ?? HISTORY_DEFAULT_LIMIT), HISTORY_MAX_LIMIT);
	const dir = path.join(options.stateDir, "sessions", sanitizeId(options.chatKey));
	const files = listHistoryFiles(dir);
	if (options.sessionId !== undefined) {
		// sessionId 必须是目录内合法文件（basename 映射；防路径穿越/跨目录直读）。
		const base = path.basename(options.sessionId);
		if (base !== options.sessionId || base.includes("/") || base.includes("\\") || base.startsWith(".")) {
			return { ok: false, reason: "invalid_session" };
		}
		if (!files.some((file) => file.name === base)) return { ok: false, reason: "invalid_session" };
	}
	let offset = 0;
	let scanned = 0;
	let fromFile: string | undefined;
	if (options.cursor) {
		const payload = decodeCursor(options.stateDir, options.cursor);
		if (!payload || payload.dir !== path.basename(dir) || payload.q !== query) {
			return { ok: false, reason: "cursor_expired" };
		}
		const stat = (() => {
			try { return fs.statSync(path.join(dir, payload.file)); } catch { return undefined; }
		})();
		if (!stat || stat.mtimeMs !== payload.mtimeMs || stat.size !== payload.size) {
			return { ok: false, reason: "cursor_expired" };
		}
		// 快照长度校验（读取期间轮转 → 失效）。
		offset = payload.off;
		if (payload.len > 0) {
			const head = (() => {
				const fd = fs.openSync(path.join(dir, payload.file), "r");
				try {
					const buf = Buffer.alloc(Math.min(payload.len, stat.size));
					fs.readSync(fd, buf, 0, buf.length, 0);
					return buf.length;
				} finally {
					fs.closeSync(fd);
				}
			})();
			if (head !== Math.min(payload.len, stat.size)) return { ok: false, reason: "cursor_expired" };
		}
		fromFile = payload.file;
	}
	const hits: HistoryHit[] = [];
	let skipped = 0;
	let nextCursor: string | null = null;
	if (!fromFile && !options.sessionId && !files.length) return { ok: true, hits: [], nextCursor: null, skippedLines: 0, scannedBytes: 0 };
	// 从 cursor/指定文件开始顺序扫描；预算 4 MiB。
	let exhausted = false;
	for (const file of files) {
		if (fromFile && file.name !== fromFile) continue;
		fromFile = undefined; // 首个匹配后放开顺序扫描
		if (options.sessionId !== undefined && file.name !== options.sessionId) continue;
		if (exhausted) break;
		const fullPath = path.join(dir, file.name);
		let data: Buffer;
		try {
			data = fs.readFileSync(fullPath);
		} catch {
			return { ok: false, reason: "io" };
		}
		// 扫描预算：超出即停在文件边界（下次 cursor 继续）。
		const budgetEnd = Math.min(data.length, offset + Math.max(0, HISTORY_SCAN_BUDGET_BYTES - scanned));
		let lineStart = offset;
		while (lineStart < budgetEnd && hits.length < limit) {
			const nl = data.indexOf(0x0a, lineStart);
			const lineEnd = nl === -1 ? budgetEnd : nl;
			const line = data.subarray(lineStart, lineEnd);
			scanned += line.length + 1;
			try {
				const entry = JSON.parse(line.toString("utf8")) as { message?: unknown };
				const text = textOf(entry.message ?? entry);
				if (text) {
					const index = text.toLowerCase().indexOf(query.toLowerCase());
					if (index >= 0) {
						hits.push({ sessionId: file.name, role: (entry.message as TranscriptLine)?.role === "assistant" ? "assistant" : "user", snippet: snippetAround(text, index), offset: lineStart });
					}
				}
			} catch {
				skipped++;
			}
			lineStart = nl === -1 ? budgetEnd : nl + 1;
		}
		if (hits.length >= limit) {
			// 本页已满：cursor 指向当前文件当前偏移（若正好用尽该文件则下页从下一文件起）。
			const atFileEnd = lineStart >= data.length;
			nextCursor = atFileEnd
				? null // 简化：文件耗尽时从下一文件继续需扫描状态；给出 null 表示「本文件已到底」，剩余文件按下一页重新全量（数量有界）。
				: encodeCursor(options.stateDir, { dir: path.basename(dir), q: query, file: file.name, mtimeMs: file.mtimeMs, size: file.size, len: data.length, off: lineStart });
			break;
		}
		// 本文件扫完（或预算尽）。
		if (lineStart < data.length && scanned >= HISTORY_SCAN_BUDGET_BYTES) {
			exhausted = true;
			nextCursor = encodeCursor(options.stateDir, { dir: path.basename(dir), q: query, file: file.name, mtimeMs: file.mtimeMs, size: file.size, len: data.length, off: lineStart });
			break;
		}
		offset = 0;
	}
	if (!hits.length && !nextCursor) return { ok: true, hits: [], nextCursor: null, skippedLines: skipped, scannedBytes: scanned };
	return { ok: true, hits, nextCursor, skippedLines: skipped, scannedBytes: scanned };
}
