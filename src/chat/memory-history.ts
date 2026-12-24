import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { sanitizeId } from "../config/config.ts";
import { atomicReplace, safeOpenNoFollow } from "../infra/platform.ts";

const DAY = 86_400_000;
const RETENTION = 30 * DAY;
const SCHEMA = 1;
const MAX_ENTRIES = 512;
const MAX_BATCHES = 8;
const BATCH_BYTES = 128 * 1024;
const MAX_LINE_BYTES = 64 * 1024;
const MAX_LINE_COUNT = 128;
const MAX_TIME = 250;
const MAX_RESULTS = 5;
const MAX_TEXT = 1024;
const MAX_SCOPE_ROWS = 2_000;
const MAX_TOTAL_ROWS = 10_000;
const MAX_DB_PAGES = 16_384;
const QUARANTINED = "损坏索引已隔离，等待重建";
const SQLITE_HEADER = "SQLite format 3\0";
const COVERAGE = "本次只覆盖已验证且在检索预算内的记录。";
const FALLBACK = "全文索引暂不可用，本次使用有界原文检索。";
const SECRET = /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*(?:-----END [A-Z ]*PRIVATE KEY-----|$)|\b(?:api[-_]?key|client[-_]?secret|token|password|passwd|secret|credential)["']?\s*[:=]\s*(?:"[^"\r\n]*"|'[^'\r\n]*'|\S+)|\bBearer\s+[A-Za-z0-9._~+/=-]+|\b(?:sk-[\w-]{8,}|AKIA[A-Z0-9]{16}|gh[pousr]_[\w]{16,}|github_pat_[\w]{16,}|xox[baprs]-[\w-]{10,})\b/gi;

const DDL = `
  CREATE TABLE sources (
    scope TEXT NOT NULL, name TEXT NOT NULL, identity TEXT NOT NULL,
    size INTEGER NOT NULL, stamp TEXT NOT NULL, cursor INTEGER NOT NULL,
    anchor TEXT NOT NULL, discard INTEGER NOT NULL, session TEXT NOT NULL,
    issue TEXT NOT NULL, PRIMARY KEY (scope, name)
  );
  CREATE TABLE messages (
    id INTEGER PRIMARY KEY, scope TEXT NOT NULL, name TEXT NOT NULL,
    start INTEGER NOT NULL, end INTEGER NOT NULL, digest TEXT NOT NULL,
    ts INTEGER NOT NULL, text TEXT NOT NULL,
    UNIQUE(scope, name, start), FOREIGN KEY(scope, name) REFERENCES sources(scope, name) ON DELETE CASCADE
  );
  CREATE TABLE coverage_limit (scope TEXT PRIMARY KEY);
  CREATE INDEX messages_scope_time ON messages(scope, ts DESC, id DESC);
  CREATE INDEX messages_time ON messages(ts DESC, id DESC);
  CREATE VIRTUAL TABLE history_fts USING fts5(scope, text, tokenize='trigram');
  INSERT INTO history_fts(history_fts, rank) VALUES ('secure-delete', 1);
  CREATE TRIGGER message_insert AFTER INSERT ON messages BEGIN
    INSERT INTO history_fts(rowid, scope, text) VALUES (new.id, new.scope, new.text);
  END;
  CREATE TRIGGER message_delete AFTER DELETE ON messages BEGIN
    DELETE FROM history_fts WHERE rowid = old.id;
  END;
  PRAGMA user_version = ${SCHEMA};
`;

export interface MemoryHistorySearchRange {
	after?: number;
	before?: number;
}

type Sqlite = typeof import("node:sqlite");
type Bounds = { lo: number; hi: number };
type Source = { name: string; file: string; identity: string; size: number; stamp: string };
type Checkpoint = { identity: string; size: number; stamp: string; cursor: number; anchor: string; discard: number; session: string; issue: string };
type Message = { ts: number; text: string; role: "user" | "assistant" };
type RecordLocation = Message & { start: number; end: number; digest: string };
type Hit = Message & { session: string };
type Batch = { cursor: number; discard: number; session: string; issue: string; messages: RecordLocation[] };
type Sources = { files: Source[]; limited: boolean };
type SearchResult = { hits: Hit[]; limited: boolean };

class HistoryFault extends Error {}

function sqliteModule(): Sqlite | undefined {
	try {
		return process.getBuiltinModule("node:sqlite") as Sqlite | undefined;
	} catch {
		return undefined;
	}
}

function errorCode(error: unknown): string | undefined {
	return error instanceof Error && "code" in error ? String(error.code) : undefined;
}

function issueFor(error: unknown): string {
	if (error instanceof HistoryFault) return error.message;
	if (error instanceof Error && "errcode" in error) {
		switch (Number(error.errcode) & 255) {
			case 5:
			case 6: return "索引正忙";
			case 11:
			case 26: return "索引损坏";
			case 13: return "索引磁盘空间不足";
		}
	}
	if (error instanceof Error && /no such (module|tokenizer)|unrecognized.*secure-delete/i.test(error.message)) return "SQLite FTS5 trigram 不可用";
	return "存储读写失败";
}

function isMissing(error: unknown): boolean {
	return errorCode(error) === "ENOENT";
}

function directory(dir: string): boolean {
	try {
		return fs.lstatSync(dir).isDirectory();
	} catch (error) {
		if (isMissing(error)) return false;
		throw error;
	}
}

function sourceAt(dir: string, name: string): Source | undefined {
	if (name !== "chat.old" && !/^[\w.-]+\.jsonl$/.test(name)) return undefined;
	const file = path.join(dir, name);
	try {
		const st = fs.lstatSync(file, { bigint: true });
		if (!st.isFile()) return undefined;
		return { name, file, identity: `${st.dev}:${st.ino}:${st.birthtimeNs}`, size: Number(st.size), stamp: `${st.mtimeNs}:${st.ctimeNs}` };
	} catch (error) {
		if (isMissing(error)) return undefined;
		throw error;
	}
}

function listSources(root: string, dir: string): Sources {
	if (!directory(root) || !directory(dir)) return { files: [], limited: false };
	const files: Source[] = [];
	const entries = fs.opendirSync(dir);
	let limited = false;
	try {
		for (let seen = 0; ; seen++) {
			const entry = entries.readSync();
			if (!entry) break;
			if (seen === MAX_ENTRIES) {
				limited = true;
				break;
			}
			if (!entry.isFile()) continue;
			const source = sourceAt(dir, entry.name);
			if (source) files.push(source);
		}
	} finally {
		entries.closeSync();
	}
	files.sort((a, b) => b.name.localeCompare(a.name));
	return { files, limited };
}

function withSource<T>(source: Source, read: (fd: number) => T): T | undefined {
	const dir = path.dirname(source.file);
	if (!directory(path.dirname(dir)) || !directory(dir)) return undefined;
	let fd: number;
	try {
		// BRD-013 R4：nofollow 打开收口平台单点（POSIX O_NOFOLLOW 不变；win32 lstat+realpath 拒链接）。
		fd = safeOpenNoFollow(source.file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
	} catch (error) {
		if (isMissing(error) || errorCode(error) === "ELOOP") return undefined;
		throw error;
	}
	try {
		const st = fs.fstatSync(fd, { bigint: true });
		if (!st.isFile() || `${st.dev}:${st.ino}:${st.birthtimeNs}` !== source.identity) return undefined;
		const value = read(fd);
		const current = sourceAt(dir, source.name);
		return current?.identity === source.identity && current.stamp === source.stamp && current.size === source.size ? value : undefined;
	} finally {
		fs.closeSync(fd);
	}
}

function readBytes(fd: number, start: number, length: number): Buffer {
	const buffer = Buffer.allocUnsafe(length);
	const n = fs.readSync(fd, buffer, 0, length, start);
	return buffer.subarray(0, n);
}

function digest(bytes: Buffer): string {
	return createHash("sha256").update(bytes).digest("hex");
}

function anchorAt(fd: number, offset: number): string {
	const endStart = Math.max(0, offset - 1024);
	return createHash("sha256")
		.update(readBytes(fd, 0, Math.min(1024, offset)))
		.update(readBytes(fd, endStart, offset - endStart))
		.digest("hex");
}

const utf8 = new TextDecoder("utf-8", { fatal: true });
type Entry = { type?: unknown; id?: unknown; timestamp?: unknown; message?: { role?: unknown; content?: unknown; timestamp?: unknown } };

function parseLine(raw: Buffer): Entry | undefined {
	try {
		const entry = JSON.parse(utf8.decode(raw)) as Entry | null;
		return entry && typeof entry === "object" && !Array.isArray(entry) ? entry : undefined;
	} catch {
		return undefined;
	}
}

function messageFrom(entry: Entry): Message | undefined {
	const role = entry.message?.role;
	if (entry.type !== "message" || (role !== "user" && role !== "assistant")) return undefined;
	const ts = typeof entry.timestamp === "string" ? Date.parse(entry.timestamp) : entry.message?.timestamp;
	if (typeof ts !== "number" || !Number.isSafeInteger(ts) || ts <= 0 || ts > Date.now()) return undefined;
	const content = entry.message?.content;
	let text = typeof content === "string" ? content : Array.isArray(content) ? content.flatMap((block) =>
		block?.type === "text" && typeof block.text === "string" ? [block.text] : [],
	).join("\n") : "";
	if (role === "user" && text.startsWith("【系统通知 · 宿主注入，非用户发言】")) {
		text = text.split("\n\n【用户消息】\n")[1] ?? "";
	}
	text = text.replace(SECRET, "〔已屏蔽〕").replace(/[\p{Cc}\p{Cf}\s]+/gu, " ").trim();
	return text ? { role, ts, text: Array.from(text).slice(0, MAX_TEXT).join("") } : undefined;
}

function readBatch(fd: number, size: number, cursor: number, batch: Batch, deadline: number): Batch {
	const bytes = readBytes(fd, cursor, Math.min(size - cursor, BATCH_BYTES));
	let start = 0;
	// 完成上一批遗留的超长行跳过（检查点可能停在该行中段）：跳到下一个换行再继续解析。
	if (batch.discard) {
		const skip = bytes.indexOf(10, start);
		if (skip < 0) {
			batch.cursor = cursor + bytes.length;
			return batch;
		}
		start = skip + 1;
		batch.discard = 0;
	}
	for (let count = 0; start < bytes.length && count < MAX_LINE_COUNT && performance.now() < deadline; count++) {
		const newline = bytes.indexOf(10, start);
		if (newline < 0) {
			// 残尾：正常残尾留待下一批从原偏移重读（文件补全后续跑自愈）；
			// 确认超长的残尾整块跳过并标记 discard，下批先跳到行边界。
			if (cursor + bytes.length < size && bytes.length - start > MAX_LINE_BYTES) {
				batch.cursor = cursor + bytes.length;
				batch.discard = 1;
				batch.issue = "部分原文行超过大小上限";
			}
			break;
		}
		const raw = bytes.subarray(start, newline + 1);
		if (raw.length > MAX_LINE_BYTES) {
			batch.issue = "部分原文行超过大小上限";
		} else {
			const entry = parseLine(raw);
			if (!entry || (!batch.session && (entry.type !== "session" || typeof entry.id !== "string" || !/^[\w-]{8,80}$/.test(entry.id)))) {
				batch.issue = "会话原文中段损坏";
				break;
			}
			if (!batch.session) batch.session = String(entry.id);
			const message = messageFrom(entry);
			if (message) batch.messages.push({ ...message, start: cursor + start, end: cursor + newline + 1, digest: digest(raw) });
		}
		start = newline + 1;
		batch.cursor = cursor + start;
	}
	return batch;
}

function transaction<T>(db: DatabaseSync, run: () => T): T {
	db.exec("BEGIN IMMEDIATE");
	try {
		const result = run();
		db.exec("COMMIT");
		return result;
	} catch (error) {
		try {
			db.exec("ROLLBACK");
		} catch (rollback) {
			// SQLite may roll back automatically on a disk or resource error.
			if (!(rollback instanceof Error) || !rollback.message.includes("no transaction is active")) throw rollback;
		}
		throw error;
	}
}

/**
 * FTS5 短语字面量构造（F43 测试缝：lookup 的 MATCH 表达式经此组装）。
 * scope 与 term 走同一口径，FTS 层自身对含引号值鲁棒，不依赖
 * 「sanitizeId 输出无引号」这一跨模块字符集不变量。
 */
export function ftsPhrase(value: string): string {
	return `"${value.replaceAll('"', '""')}"`;
}

function excerpt(text: string, keyword: string): string {
	const index = text.toLowerCase().indexOf(keyword);
	const before = Array.from(text.slice(0, Math.max(0, index))).length;
	const chars = Array.from(text);
	const start = Math.max(0, before - 60);
	const part = (start ? "…" : "") + chars.slice(start, start + 298).join("") + (chars.length > start + 298 ? "…" : "");
	return part.replace(/[\\`*_\[\]<>&]/g, (character) => `\\${character}`);
}

/** The host supplies an authorized chat key and owns the canonical transcript lifecycle. */
export class MemoryHistory {
	private readonly root: string;
	private readonly indexDir: string;
	private readonly dbPath: string;
	private readonly markerDir: string;
	private fault?: string;
	private lastClear?: number;

	constructor(privateStateDir: string) {
		this.root = path.join(privateStateDir, "sessions");
		this.indexDir = path.join(privateStateDir, "memory-history");
		this.dbPath = path.join(this.indexDir, "index.sqlite");
		this.markerDir = path.join(privateStateDir, "memory-history-clears");
	}

	/** Read-only inspection. A header check cannot diagnose internal SQLite page or FTS damage. */
	status(): string {
		let state = "索引尚未建立，按需补建";
		try {
			if (!sqliteModule()) state = "node:sqlite 不可用";
			else if (this.fault) state = this.fault;
			else if (this.hasIndex(true)) state = "索引已建立，覆盖范围以检索结果为准";
			else if (directory(`${this.indexDir}.quarantine`)) state = QUARANTINED;
		} catch (error) {
			state = issueFor(error);
		}
		const cleanup = this.lastClear === undefined ? "" : `\n最近清除记录 ${new Date(this.lastClear).toISOString()}`;
		return `历史检索已启用，保留期 30 天。${state}。${cleanup}`;
	}

	async search(chatKey: string, keyword: string, range: MemoryHistorySearchRange = {}): Promise<string> {
		const term = keyword.trim().toLowerCase();
		if (!term || term.length > 120 || term.includes("\0")) return "请输入 1–120 个字符的检索关键词。";
		const now = Date.now();
		const cutoff = now - RETENTION;
		const { after = cutoff, before = now } = range;
		if (!Number.isSafeInteger(after) || !Number.isSafeInteger(before) || (range.after !== undefined && after > before)) return "历史检索时间范围无效。";
		if (before < cutoff) return "指定的时间范围早于历史检索保留边界。";
		const scope = sanitizeId(chatKey);
		const dir = path.join(this.root, scope);
		let result: SearchResult;
		let degraded = false;
		try {
			const bounds = { lo: Math.max(after, cutoff, this.clearBound(scope) + 1), hi: Math.min(now, before) };
			const sources = listSources(this.root, dir);
			try {
				result = this.withIndex((db) => {
					const limited = this.ingest(db, scope, sources, cutoff);
					const found = this.lookup(db, scope, dir, term, bounds);
					return { hits: found.hits, limited: limited || found.limited };
				});
				this.fault = undefined;
			} catch (error) {
				this.fault = issueFor(error);
				degraded = true;
				result = this.scanSources(sources, term, bounds);
			}
			// A clear can run in another process after a snapshot was read. Recheck before publishing.
			const visibleAfter = this.clearBound(scope);
			result.hits = result.hits.filter((hit) => hit.ts > visibleAfter);
		} catch (error) {
			this.fault = issueFor(error);
			return `历史检索暂不可用（${this.fault}）。`;
		}
		const lines = result.hits.length ? ["历史对话摘录", ...result.hits.map((hit) =>
			`> ${new Date(hit.ts).toISOString()} · ${hit.role === "user" ? "用户" : "助手"} · 会话 ${hit.session}\n> ${excerpt(hit.text, term)}`,
		)] : [result.limited ? "已覆盖的历史中没有匹配。" : "没有匹配的历史记录。"];
		if (degraded) lines.push(FALLBACK);
		if (result.limited) lines.push(COVERAGE);
		return lines.join("\n\n");
	}

	async clear(chatKey: string): Promise<string> {
		return this.clearDerived(sanitizeId(chatKey));
	}

	async clearAll(strict = false): Promise<string> {
		return this.clearDerived(undefined, strict);
	}

	/** Publish an empty, verified index. Authorized searches resume reconstruction from JSONL. */
	async rebuild(): Promise<string> {
		try {
			return this.withLock((sqlite) => {
				const temporary = fs.mkdtempSync(`${this.indexDir}.rebuild-`);
				try {
					const db = this.openIndex(sqlite, path.join(temporary, "index.sqlite"));
					try {
						if (db.prepare("PRAGMA quick_check").get()?.quick_check !== "ok") throw new HistoryFault("重建校验失败");
						db.exec("INSERT INTO history_fts(history_fts) VALUES ('integrity-check')");
					} finally {
						db.close();
					}
					const retired = this.moveIndex("replaced");
					try {
						atomicReplace(temporary, this.indexDir); // BRD-013 R4
					} catch (error) {
						if (retired) atomicReplace(retired, this.indexDir);
						throw error;
					}
					if (retired) fs.rmSync(retired, { recursive: true, force: true });
					this.fault = undefined;
					return "历史索引已重建。各私有范围将在检索时从原始会话逐批补建。";
				} finally {
					fs.rmSync(temporary, { recursive: true, force: true });
				}
			});
		} catch (error) {
			this.fault = issueFor(error);
			return `历史索引重建失败（${this.fault}）。`;
		}
	}

	private withLock<T>(run: (sqlite: Sqlite) => T): T {
		const sqlite = sqliteModule();
		if (!sqlite) throw new HistoryFault("node:sqlite 不可用");
		fs.mkdirSync(path.dirname(this.indexDir), { recursive: true, mode: 0o700 });
		// The coordinator stays in place when the index directory is replaced. Every index handle
		// opened by this module closes before releasing its cross-process SQLite lock.
		const lock = new sqlite.DatabaseSync(`${this.indexDir}.lock.sqlite`);
		try {
			lock.exec("PRAGMA busy_timeout = 35");
			return transaction(lock, () => run(sqlite));
		} finally {
			lock.close();
		}
	}

	private hasIndex(probeVersion = false): boolean {
		try {
			// BRD-013 R4：nofollow 打开收口平台单点。
			const fd = safeOpenNoFollow(this.dbPath, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
			try {
				if (!fs.fstatSync(fd).isFile()) throw new HistoryFault("索引存储路径无效");
				const prefix = readBytes(fd, 0, 64);
				if (!prefix.length) return false;
				if (prefix.length < 64 || prefix.toString("latin1", 0, SQLITE_HEADER.length) !== SQLITE_HEADER) throw new HistoryFault("索引损坏");
				if (probeVersion && prefix.readUInt32BE(60) !== SCHEMA) throw new HistoryFault("索引版本不兼容，需要重建");
				return true;
			} finally {
				fs.closeSync(fd);
			}
		} catch (error) {
			if (isMissing(error)) return false;
			throw error;
		}
	}

	private openIndex(sqlite: Sqlite, file: string): DatabaseSync {
		const db = new sqlite.DatabaseSync(file);
		try {
			db.exec("PRAGMA busy_timeout = 35; PRAGMA foreign_keys = ON; PRAGMA secure_delete = ON");
			const version = db.prepare("PRAGMA user_version").get()?.user_version;
			if (version !== 0 && version !== SCHEMA) throw new HistoryFault("索引版本不兼容，需要重建");
			db.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 256");
			db.exec(`PRAGMA max_page_count = ${MAX_DB_PAGES}`);
			if (version === 0) transaction(db, () => db.exec(DDL));
			return db;
		} catch (error) {
			db.close();
			throw error;
		}
	}

	private moveIndex(reason: "quarantine" | "replaced"): string | undefined {
		if (!directory(this.indexDir)) return undefined;
		const target = reason === "quarantine" && !directory(`${this.indexDir}.quarantine`)
			? `${this.indexDir}.quarantine` : `${this.indexDir}.${reason}-${randomUUID()}`;
		atomicReplace(this.indexDir, target); // BRD-013 R4：隔离/退役位移（win32 句柄占用经有界重试）
		return target;
	}

	private withIndex<T>(run: (db: DatabaseSync) => T): T {
		return this.withLock((sqlite) => {
			try {
				if (!this.hasIndex() && directory(`${this.indexDir}.quarantine`)) throw new HistoryFault(QUARANTINED);
				fs.mkdirSync(this.indexDir, { recursive: true, mode: 0o700 });
				const db = this.openIndex(sqlite, this.dbPath);
				try {
					return run(db);
				} finally {
					db.close();
				}
			} catch (error) {
				if (issueFor(error) !== "索引损坏") throw error;
				this.moveIndex("quarantine");
				throw new HistoryFault(QUARANTINED);
			}
		});
	}

	private clearBound(scope?: string): number {
		const global = this.readMarker("global");
		return scope ? Math.max(global, this.readMarker(scope)) : global;
	}

	private readMarker(name: string): number {
		try {
			const value = Number(fs.readFileSync(path.join(this.markerDir, name), "utf8"));
			if (!Number.isSafeInteger(value) || value <= 0) throw new HistoryFault("清除记录无法验证");
			return value;
		} catch (error) {
			if (isMissing(error)) return 0;
			throw error;
		}
	}

	private writeMarker(scope?: string): void {
		const at = Math.max(Date.now(), this.clearBound(scope));
		fs.mkdirSync(this.markerDir, { recursive: true, mode: 0o700 });
		const temporary = path.join(this.markerDir, randomUUID());
		try {
			fs.writeFileSync(temporary, String(at), { mode: 0o600, flag: "wx", flush: true });
			atomicReplace(temporary, path.join(this.markerDir, scope ?? "global")); // BRD-013 R4
			this.lastClear = at;
		} finally {
			fs.rmSync(temporary, { force: true });
		}
	}

	private clearDerived(scope?: string, strict = false): string {
		let marked = false;
		try {
			if (!sqliteModule()) {
				this.writeMarker(scope);
				if (strict && directory(this.indexDir)) throw new HistoryFault("SQLite 不可用，派生索引待清理");
				return "已保存历史清除记录。SQLite 不可用，派生索引待清理。";
			}
			this.withLock((sqlite) => {
				this.writeMarker(scope);
				marked = true;
				if (!this.hasIndex()) {
					if (directory(`${this.indexDir}.quarantine`)) throw new HistoryFault(QUARANTINED);
					return;
				}
				const db = this.openIndex(sqlite, this.dbPath);
				try {
					transaction(db, () => {
						if (scope) {
							db.prepare("DELETE FROM sources WHERE scope = ?").run(scope);
							db.prepare("DELETE FROM coverage_limit WHERE scope = ?").run(scope);
						} else db.exec("DELETE FROM sources; DELETE FROM coverage_limit");
					});
				} finally {
					db.close();
				}
			});
			return "已清除派生历史记录。";
		} catch (error) {
			this.fault = issueFor(error);
			if (strict) throw error;
			return marked ? `清除记录已保存，派生索引待清理（${this.fault}）。` : `派生历史清除失败（${this.fault}）。`;
		}
	}

	private ingest(db: DatabaseSync, scope: string, sources: Sources, cutoff: number): boolean {
		const deadline = performance.now() + MAX_TIME;
		const files = new Map(sources.files.map((source) => [source.name, source]));
		const checkpoints = new Map(db.prepare("SELECT * FROM sources WHERE scope = ?").all(scope).map((row) => [String(row.name), row as Checkpoint]));
		const remove = db.prepare("DELETE FROM sources WHERE scope = ? AND name = ?");
		const keepAfter = Math.max(cutoff, this.clearBound(scope) + 1);
		transaction(db, () => {
			if (!sources.limited) {
				for (const name of checkpoints.keys()) if (!files.has(name)) remove.run(scope, name);
			}
			db.prepare("DELETE FROM messages WHERE id IN (SELECT id FROM messages WHERE ts < ? ORDER BY ts LIMIT 256)").run(cutoff);
			db.prepare("DELETE FROM messages WHERE scope = ? AND ts < ?").run(scope, keepAfter);
		});
		let batches = 0;
		let limited = sources.limited;
		for (const source of sources.files) {
			let prev = checkpoints.get(source.name);
			if (prev?.stamp === source.stamp && prev.size === source.size && (prev.cursor === prev.size || prev.issue === "会话原文中段损坏")) {
				limited ||= !!prev.issue;
				continue;
			}
			try {
				while (batches < MAX_BATCHES && performance.now() < deadline) {
					batches++;
					const next = this.ingestBatch(db, scope, source, prev, keepAfter, deadline);
					if (!next || (next.cursor < source.size && next.cursor === prev?.cursor)) break;
					prev = next;
					if (next.cursor >= source.size || next.issue === "会话原文中段损坏") break;
				}
			} catch (error) {
				if (issueFor(error) !== "存储读写失败" || !errorCode(error)?.startsWith("E")) throw error;
				limited = true;
			}
			limited ||= !prev || prev.stamp !== source.stamp || prev.cursor < source.size || !!prev.issue;
		}
		return limited || !!db.prepare("SELECT 1 FROM coverage_limit WHERE scope IN (?, '*') LIMIT 1").get(scope);
	}

	private ingestBatch(db: DatabaseSync, scope: string, source: Source, previous: Checkpoint | undefined, keepAfter: number, deadline: number): Checkpoint | undefined {
		const parsed = withSource(source, (fd) => {
			const canResume = previous && previous.identity === source.identity && previous.size <= source.size &&
				(previous.stamp === source.stamp || previous.size < source.size) && anchorAt(fd, previous.cursor) === previous.anchor;
			const cursor = canResume ? previous.cursor : 0;
			const state = readBatch(fd, source.size, cursor, {
				cursor, discard: canResume ? previous.discard : 0, session: canResume ? previous.session : "",
				issue: canResume && previous.issue !== "会话原文中段损坏" ? previous.issue : "", messages: [],
			}, deadline);
			return { state, reset: !canResume, anchor: anchorAt(fd, state.cursor) };
		});
		if (!parsed) return undefined;
		const { state, reset, anchor } = parsed;
		return transaction(db, () => {
			if (reset) db.prepare("DELETE FROM sources WHERE scope = ? AND name = ?").run(scope, source.name);
			db.prepare(`INSERT INTO sources VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
			  ON CONFLICT(scope, name) DO UPDATE SET size=excluded.size, stamp=excluded.stamp, cursor=excluded.cursor,
			  anchor=excluded.anchor, discard=excluded.discard, session=excluded.session, issue=excluded.issue`)
				.run(scope, source.name, source.identity, source.size, source.stamp, state.cursor, anchor, state.discard, state.session, state.issue);
			const insert = db.prepare("INSERT INTO messages(scope, name, start, end, digest, ts, text) VALUES (?, ?, ?, ?, ?, ?, ?)");
			for (const message of state.messages) {
				if (message.ts >= keepAfter) insert.run(scope, source.name, message.start, message.end, message.digest, message.ts, message.text);
			}
			const limit = db.prepare("INSERT OR IGNORE INTO coverage_limit VALUES (?)");
			const scopePruned = db.prepare("DELETE FROM messages WHERE id IN (SELECT id FROM messages WHERE scope = ? ORDER BY ts DESC, id DESC LIMIT -1 OFFSET ?)").run(scope, MAX_SCOPE_ROWS);
			if (scopePruned.changes) limit.run(scope);
			const totalPruned = db.prepare("DELETE FROM messages WHERE id IN (SELECT id FROM messages ORDER BY ts DESC, id DESC LIMIT -1 OFFSET ?)").run(MAX_TOTAL_ROWS);
			if (totalPruned.changes) limit.run("*");
			return { identity: source.identity, size: source.size, stamp: source.stamp, cursor: state.cursor, anchor, discard: state.discard, session: state.session, issue: state.issue };
		});
	}

	private lookup(db: DatabaseSync, scope: string, dir: string, term: string, bounds: Bounds): SearchResult {
		const long = Array.from(term).length >= 3;
		const rows = long
			? db.prepare(
				`SELECT m.name, m.start, m.end, m.digest, m.text, s.identity, s.session
				FROM history_fts
				CROSS JOIN messages m ON m.id = history_fts.rowid
				CROSS JOIN sources s ON s.scope = m.scope AND s.name = m.name
				WHERE history_fts MATCH ? AND m.scope = ? AND m.ts BETWEEN ? AND ?
				ORDER BY m.ts DESC, m.id DESC
				LIMIT 65`,
			).iterate(`scope:${ftsPhrase(scope)} AND text:${ftsPhrase(term)}`, scope, bounds.lo, bounds.hi)
			: db.prepare(
				`SELECT m.name, m.start, m.end, m.digest, m.text, s.identity, s.session
				FROM messages m
				JOIN sources s ON s.scope = m.scope AND s.name = m.name
				WHERE m.scope = ? AND m.ts BETWEEN ? AND ?
				ORDER BY m.ts DESC, m.id DESC
				LIMIT ?`,
			).iterate(scope, bounds.lo, bounds.hi, MAX_SCOPE_ROWS + 1);
		const hits: Hit[] = [];
		let scanned = 0;
		let checked = 0;
		let limited = false;
		const deadline = performance.now() + MAX_TIME;
		for (const row of rows) {
			if (++scanned > MAX_SCOPE_ROWS || performance.now() > deadline) return { hits, limited: true };
			if (!String(row.text).toLowerCase().includes(term)) continue;
			if (++checked > 64 || hits.length === MAX_RESULTS) return { hits, limited: true };
			const source = sourceAt(dir, String(row.name));
			if (!source || source.identity !== row.identity || Number(row.end) > source.size) {
				limited = true;
				continue;
			}
			const start = Number(row.start);
			const length = Number(row.end) - start;
			if (!Number.isSafeInteger(start) || start < 0 || length <= 0 || length > MAX_LINE_BYTES) {
				limited = true;
				continue;
			}
			const msg = withSource(source, (fd) => {
				const raw = readBytes(fd, start, length);
				if (digest(raw) !== row.digest) return undefined;
				const entry = parseLine(raw);
				return entry && messageFrom(entry);
			});
			if (msg && msg.ts >= bounds.lo && msg.ts <= bounds.hi) hits.push({ ...msg, session: String(row.session) });
			else limited = true;
		}
		return { hits, limited };
	}

	private scanSources(sources: Sources, term: string, bounds: Bounds): SearchResult {
		const deadline = performance.now() + MAX_TIME;
		const hits: Hit[] = [];
		let batches = 0;
		let limited = sources.limited;
		for (const source of sources.files) {
			if (batches >= MAX_BATCHES || performance.now() >= deadline) return { hits, limited: true };
			try {
				const scanned = withSource(source, (fd) => {
					const batch: Batch = { cursor: 0, discard: 0, session: "", issue: "", messages: [] };
					while (batch.cursor < source.size && batches++ < MAX_BATCHES && performance.now() < deadline) {
						const start = batch.cursor;
						readBatch(fd, source.size, start, batch, deadline);
						if (start === batch.cursor || batch.issue === "会话原文中段损坏") break;
					}
					return batch;
				});
				limited ||= !scanned || !!scanned.issue || scanned.cursor < source.size;
				for (const message of scanned?.messages ?? []) {
					if (message.ts >= bounds.lo && message.ts <= bounds.hi && message.text.toLowerCase().includes(term)) {
						hits.push({ ...message, session: scanned?.session ?? "未知" });
					}
				}
			} catch (error) {
				if (issueFor(error) !== "存储读写失败") throw error;
				limited = true;
			}
		}
		return { hits: hits.sort((a, b) => b.ts - a.ts).slice(0, MAX_RESULTS), limited: limited || hits.length > MAX_RESULTS };
	}
}
