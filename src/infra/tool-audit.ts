import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { log } from "./logger.ts";
import { syncDirIfSupported, type PlatformId } from "./platform.ts";
import { isPidAlive } from "../ops/service.ts";

/**
 * BRD-008 §4.3/§5.1：受管调用审计的结构化持久写入（appendDurable）。
 *
 * - 固定字段一行 UTF-8 JSON（含 schema 版本、eventId、正文摘要校验和、结尾 LF）。
 * - 独立轮转序列 `logs/tool-audit.<generation>.jsonl`，按代际保留最近 N 份；
 *   淘汰旧段后再创建新段；字节与份数上限可配（缺省每份 100 MiB、3 份，与日志同规）。
 * - eventId=(callId,kind) 幂等：同 ID 同正文先补同步再幂等 committed；同 ID 不同正文是
 *   存储冲突，报 failed 并保留原记录。
 * - 短事务对同一 stateDir 的服务/终端使用排他锁（独立锁文件 + PID 活性检测），
 *   锁持有者不可证明已退出时按忙/不可用处理。
 * - 写入前验证活动段尾部：残缺尾（无 LF/校验和不符）截回最后有效偏移并 fsync；
 *   非尾部的结构性损坏禁止继续派发需审动作（failed/corrupt），查询返回损坏诊断。
 * - 与普通 RotatingLogger 完全独立：不用截断/清空降级路径，任何一步失败都显式返回。
 */

export type AuditEventKind = "requested" | "approval_requested" | "approval_decided" | "started" | "settled";

/** 审计事件（脱敏后写入；身份字段由调用方以 HMAC 别名提供）。 */
export interface AuditEvent {
	callId: string;
	approvalId: string | null;
	kind: AuditEventKind;
	at: number;
	botRef: string;
	subjectRef: string;
	entry: string;
	sessionRef: string;
	taskRef?: string;
	toolId: string;
	verb: string;
	/** 宿主判定：approved | denied | policy_denied | not_applicable ... */
	decision: string;
	backend: string;
	/** started 事件固定 false；重启恢复的 dispatch intent 为 null；settled 反映事实。 */
	executionStarted: boolean | null;
	/** 终态专属。 */
	durationMs?: number;
	status?: string;
	reasonCode?: string;
}

export type AuditStage = "encode" | "lock" | "rotate" | "open" | "write" | "sync" | "directory_sync" | "tail" | "corrupt" | "conflict";

export type AuditWriteResult =
	| { kind: "committed"; eventId: string; generation: number; offset: number }
	| { kind: "failed"; stage: AuditStage; reasonCode: string }
	| { kind: "uncertain"; stage: AuditStage; reasonCode: string };

const SCHEMA_VERSION = 1;
const DEFAULT_MAX_BYTES = 100 * 1024 * 1024;
const DEFAULT_MAX_FILES = 3;
/** 事件编码体积上限：min(maxBytes, 2 KiB)，超过明确失败（stage=encode）。 */
const MAX_EVENT_BYTES = 2048;

interface StoredEvent extends AuditEvent {
	schemaVersion: number;
	eventId: string;
	bodySha256: string;
}

export function auditEventId(callId: string, kind: AuditEventKind): string {
	return `${callId}:${kind}`;
}

/** 事件正文（不含 schema/eventId/checksum）的规范化 JSON。 */
function canonicalBody(event: AuditEvent): string {
	return JSON.stringify(event);
}

function encodeEvent(event: AuditEvent): { line: Buffer; eventId: string; bodySha256: string } | { error: string } {
	const eventId = auditEventId(event.callId, event.kind);
	if (!event.callId || !event.kind) return { error: "callId/kind required" };
	if (event.durationMs !== undefined && (!Number.isSafeInteger(event.durationMs) || event.durationMs < 0)) {
		return { error: "durationMs must be a non-negative integer" };
	}
	const bodySha256 = createHash("sha256").update(canonicalBody(event), "utf8").digest("hex");
	const stored: StoredEvent = { schemaVersion: SCHEMA_VERSION, eventId, bodySha256, ...event };
	let text: string;
	try {
		text = JSON.stringify(stored);
	} catch (err) {
		return { error: `encode: ${(err as Error).message}` };
	}
	if (text.includes("\n") || text.includes("\r")) return { error: "event contains raw newline" };
	const line = Buffer.from(`${text}\n`, "utf8");
	return { line, eventId, bodySha256 };
}


/** 尽力删除（清理失败只记 debug，不影响主流程结果判定）。 */
function removeQuiet(file: string, label: string): void {
	try {
		fs.rmSync(file, { force: true });
	} catch (err) {
		log.debug("[tool-audit] cleanup failed:", label, (err as Error).message);
	}
}

interface LockInfo { pid: number; instance: string; at: number }

/**
 * 跨进程排他锁（短事务）：锁文件 wx 创建 + PID 活性检测。
 * 返回 release 函数；busy 时返回 undefined（锁持有者不可证明已退出 → 忙/不可用）。
 */
export function acquireExclusiveLock(lockFile: string, instance: string): (() => void) | undefined {
	try {
		fs.mkdirSync(path.dirname(lockFile), { recursive: true, mode: 0o700 });
	} catch {
		return undefined; // 目录不可创建 = 存储不可用（fail-closed，按忙/不可用处理）
	}
	// 已有锁：读取持有者；可证明已退出（同机 PID 不存在）或损坏/空锁超过宽限期 → 抢占清理；否则按忙处理。
	let info: LockInfo | undefined;
	let lockExists = false;
	try {
		const raw = fs.readFileSync(lockFile, "utf8");
		lockExists = true;
		info = JSON.parse(raw) as LockInfo;
	} catch (err) {
		const code = (err as NodeJS.ErrnoException).code;
		if (code !== "ENOENT") lockExists = true;
		info = undefined;
	}
	if (info) {
		if (typeof info.pid === "number" && isPidAlive(info.pid)) return undefined;
		removeQuiet(lockFile, "stale lock");
	} else if (lockExists) {
		// 0 字节或半写损坏锁文件：超过 5s 宽限期（给并发创建者写完 JSON 的窗口）即判定僵死清理，防止永久死锁。
		try {
			const st = fs.statSync(lockFile);
			if (Date.now() - st.mtimeMs >= 5_000) removeQuiet(lockFile, "corrupt stale lock");
			else return undefined;
		} catch { /* 已消失，继续 wx 抢锁 */ }
	}
	let fd: number;
	try {
		fd = fs.openSync(lockFile, "wx", 0o600);
	} catch {
		return undefined; // 竞态抢锁失败 = 忙
	}
	const lockToken = `${instance}:${randomUUID()}`;
	try {
		const record: LockInfo = { pid: process.pid, instance: lockToken, at: Date.now() };
		let written = 0;
		const data = Buffer.from(JSON.stringify(record), "utf8");
		while (written < data.length) {
			const n = fs.writeSync(fd, data, written, data.length - written);
			if (n <= 0) throw new Error(`writeSync ${n}`);
			written += n;
		}
		fs.fsyncSync(fd);
	} catch (err) {
		fs.closeSync(fd);
		removeQuiet(lockFile, "lock record write");
		log.debug("[tool-audit] lock record write failed:", (err as Error).message);
		return undefined;
	}
	fs.closeSync(fd);
	let released = false;
	return () => {
		if (released) return;
		released = true;
		// 仅删除属于自己的锁（防过期清理后误删新持有者的活跃锁）。
		try {
			const current = JSON.parse(fs.readFileSync(lockFile, "utf8")) as LockInfo;
			if (current?.instance !== lockToken) return;
		} catch { /* 文件已不存在或已换主 */ return; }
		removeQuiet(lockFile, "lock release");
	};
}

export interface ToolAuditOptions {
	stateDir: string;
	/** 单段字节上限（>0）；缺省 100 MiB。测试可用极小值验证轮转。 */
	maxBytes?: number;
	/** 保留段数（含活动段）：1..10；轮转时最旧的被删除覆盖。缺省 3。 */
	maxFiles?: number;
	now?: () => number;
	/** 进程实例标识（锁与恢复判属用）；缺省 pid+启动随机串。 */
	instance?: string;
	/** 注入目录 fsync（测试故障注入）；缺省走平台封装 syncDirIfSupported。 */
	fsyncDir?: (dir: string) => void;
	/** 平台覆盖（测试注入 win32 目录 fsync 降级）。 */
	platform?: PlatformId;
}

interface SegmentInfo { generation: number; path: string; size: number }

/**
 * 审计存储：appendDurable / queryByCallId / 修复残缺尾 / 损坏诊断。
 * 实例内串行（Node 单线程 + 同步 IO）；跨进程经排他锁互斥。
 */
export class ToolAuditStore {
	private readonly opts: Required<Pick<ToolAuditOptions, "maxBytes" | "maxFiles">> & ToolAuditOptions;
	private readonly dir: string;
	private readonly lockFile: string;
	private readonly instance: string;
	private corrupted = false;
	private repaired = false;

	constructor(options: ToolAuditOptions) {
		const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
		const maxFiles = options.maxFiles ?? DEFAULT_MAX_FILES;
		if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) throw new RangeError(`maxBytes must be positive, got ${maxBytes}`);
		if (!Number.isInteger(maxFiles) || maxFiles < 1 || maxFiles > 10) throw new RangeError(`maxFiles must be integer in [1,10], got ${maxFiles}`);
		this.opts = { ...options, maxBytes, maxFiles };
		this.dir = path.join(options.stateDir, "logs");
		this.lockFile = path.join(options.stateDir, "logs", "tool-audit.lock");
		this.instance = options.instance ?? `${process.pid}.${Math.random().toString(36).slice(2, 10)}`;
	}

	private prefix(): string {
		return path.join(this.dir, "tool-audit");
	}

	private activePath(generation: number): string {
		return `${this.prefix()}.${generation}.jsonl`;
	}

	/** 列出现有段（升序）。活动段 = 最大代际。 */
	private segments(): SegmentInfo[] {
		const out: SegmentInfo[] = [];
		const re = /^tool-audit\.(\d+)\.jsonl$/;
		let entries: string[];
		try {
			entries = fs.readdirSync(this.dir);
		} catch {
			return out;
		}
		for (const entry of entries) {
			const m = re.exec(entry);
			if (!m) continue;
			try {
				out.push({ generation: Number(m[1]), path: path.join(this.dir, entry), size: fs.statSync(path.join(this.dir, entry)).size });
			} catch {
				/* 被并发删除时跳过 */
			}
		}
		out.sort((a, b) => a.generation - b.generation);
		return out;
	}

	private syncDir(dir: string): void {
		syncDirIfSupported(dir, { platform: this.opts.platform, fsyncDir: this.opts.fsyncDir });
	}

	/**
	 * 验证活动段尾部：完整行必须有 LF、UTF-8 合法、校验和匹配。
	 * 残缺尾截回最后有效偏移并 fsync（tail 修复）；非尾部损坏标 corrupted。
	 * 返回活动段的有效字节长度。
	 */
	private validateActiveTail(file: string): { okBytes: number; truncatedTail: boolean; corrupt: boolean } {
		let data: Buffer;
		try {
			data = fs.readFileSync(file);
		} catch {
			return { okBytes: 0, truncatedTail: false, corrupt: false };
		}
		let offset = 0;
		let truncatedTail = false;
		while (offset < data.length) {
			const nl = data.indexOf(0x0a, offset);
			if (nl === -1) {
				// 无结尾 LF：尾部残缺行
				truncatedTail = true;
				break;
			}
			const line = data.subarray(offset, nl);
			if (!this.lineValid(line)) {
				if (nl === data.length - 1) {
					// 最后一行校验失败也按残缺尾处理（可安全截除）
					truncatedTail = true;
				} else {
					return { okBytes: offset, truncatedTail: false, corrupt: true };
				}
				break;
			}
			offset = nl + 1;
		}
		if (truncatedTail && offset < data.length) {
			try {
				const fd = fs.openSync(file, "r+");
				try {
					fs.ftruncateSync(fd, offset);
					fs.fsyncSync(fd);
				} finally {
					fs.closeSync(fd);
				}
				log.warn("[tool-audit] truncated incomplete tail record", { file: path.basename(file), kept: offset, dropped: data.length - offset });
			} catch {
				return { okBytes: offset, truncatedTail: true, corrupt: false };
			}
		}
		return { okBytes: offset, truncatedTail, corrupt: false };
	}

	private lineValid(line: Buffer): boolean {
		try {
			const text = line.toString("utf8");
			const parsed = JSON.parse(text) as StoredEvent;
			if (typeof parsed.eventId !== "string" || typeof parsed.bodySha256 !== "string") return false;
			const { schemaVersion: _s, eventId: _e, bodySha256: _b, ...event } = parsed;
			const expected = createHash("sha256").update(canonicalBody(event as AuditEvent), "utf8").digest("hex");
			return expected === parsed.bodySha256;
		} catch {
			return false;
		}
	}

	/** 追加一条审计事件（幂等 eventId / 显式阶段化失败）。 */
	appendDurable(event: AuditEvent): AuditWriteResult {
		const encoded = encodeEvent(event);
		if ("error" in encoded) return { kind: "failed", stage: "encode", reasonCode: encoded.error };
		const { line, eventId, bodySha256 } = encoded;
		if (line.length > Math.min(this.opts.maxBytes, MAX_EVENT_BYTES)) {
			return { kind: "failed", stage: "encode", reasonCode: "event_too_large" };
		}
		const release = acquireExclusiveLock(this.lockFile, this.instance);
		if (!release) return { kind: "failed", stage: "lock", reasonCode: "audit_busy" };
		try {
			if (this.corrupted) return { kind: "failed", stage: "corrupt", reasonCode: "audit_corrupt" };
			fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
			// 活动段 = 当前最大代际；仅轮转时开新代际。
			const segsNow = this.segments();
			const generation = segsNow.length ? segsNow[segsNow.length - 1].generation : 1;
			const active = this.activePath(generation);
			let size = 0;
			let existed = false;
			try {
				size = fs.statSync(active).size;
				existed = true;
			} catch {
				/* 首段不存在 */
			}
			if (existed) {
				const tail = this.validateActiveTail(active);
				if (tail.corrupt) {
					this.corrupted = true;
					return { kind: "failed", stage: "corrupt", reasonCode: "audit_corrupt" };
				}
				if (tail.truncatedTail) this.repaired = true;
				size = tail.okBytes;
				// 幂等：同 eventId 且正文摘要一致的既有行 → 补同步后幂等 committed。
				const existing = this.findEvent(active, eventId);
				if (existing) {
					if (existing.bodySha256 === bodySha256) {
						return { kind: "committed", eventId, generation, offset: existing.offset };
					}
					return { kind: "failed", stage: "conflict", reasonCode: "event_conflict" };
				}
				if (size + line.length > this.opts.maxBytes) {
					const rotateResult = this.rotate(generation, line);
					return rotateResult;
				}
			}
			return this.appendLine(active, generation, line, existed ? size : 0, eventId);
		} finally {
			release();
		}
	}

	/** 轮转：淘汰最旧段（保留 maxFiles 份）→ 新代际写入。 */
	private rotate(currentGeneration: number, line: Buffer): AuditWriteResult {
		const segs = this.segments();
		while (segs.length >= this.opts.maxFiles) {
			const oldest = segs.shift()!;
			try { fs.rmSync(oldest.path, { force: true }); } catch (err) {
				return { kind: "failed", stage: "rotate", reasonCode: `remove oldest: ${(err as Error).message}` };
			}
		}
		try {
			this.syncDir(this.dir);
		} catch (err) {
			return { kind: "uncertain", stage: "directory_sync", reasonCode: `dir sync after rotate: ${(err as Error).message}` };
		}
		const nextGen = currentGeneration + 1;
		const stored = JSON.parse(line.toString("utf8").trim()) as StoredEvent;
		return this.appendLine(this.activePath(nextGen), nextGen, line, 0, auditEventId(stored.callId, stored.kind));
	}

	private appendLine(file: string, generation: number, line: Buffer, startSize: number, eventId: string): AuditWriteResult {
		let fd: number;
		try {
			fd = fs.openSync(file, "a");
		} catch (err) {
			return { kind: "failed", stage: "open", reasonCode: `open: ${(err as Error).message}` };
		}
		try {
			let written = 0;
			while (written < line.length) {
				let n: number;
				try {
					n = fs.writeSync(fd, line, written, line.length - written);
				} catch (err) {
					return { kind: "uncertain", stage: "write", reasonCode: `write: ${(err as Error).message}` };
				}
				if (n <= 0) return { kind: "uncertain", stage: "write", reasonCode: `write returned ${n}` };
				written += n;
			}
			try {
				fs.fsyncSync(fd);
			} catch (err) {
				return { kind: "uncertain", stage: "sync", reasonCode: `fsync: ${(err as Error).message}` };
			}
		} finally {
			fs.closeSync(fd);
		}
		if (startSize === 0) {
			try {
				this.syncDir(this.dir);
			} catch (err) {
				return { kind: "uncertain", stage: "directory_sync", reasonCode: `dir sync: ${(err as Error).message}` };
			}
		}
		return { kind: "committed", eventId, generation, offset: startSize + line.length };
	}

	/** 段内查找事件（行级线性扫描；小段与幂等查证场景足够）。 */
	private findEvent(file: string, eventId: string): { bodySha256: string; offset: number } | undefined {
		let data: Buffer;
		try {
			data = fs.readFileSync(file);
		} catch {
			return undefined;
		}
		let offset = 0;
		while (offset < data.length) {
			const nl = data.indexOf(0x0a, offset);
			if (nl === -1) break;
			const line = data.subarray(offset, nl);
			try {
				const parsed = JSON.parse(line.toString("utf8")) as StoredEvent;
				if (parsed.eventId === eventId) return { bodySha256: parsed.bodySha256, offset };
			} catch { /* 坏行跳过 */ }
			offset = nl + 1;
		}
		return undefined;
	}

	/** 按调用 ID 查询保留段内的全部事件（含轮转历史；坏行跳过并计数）。 */
	queryByCallId(callId: string): { events: Array<StoredEvent & { generation: number }>; skippedLines: number; corrupt: boolean } {
		const events: Array<StoredEvent & { generation: number }> = [];
		let skipped = 0;
		let corrupt = false;
		for (const seg of this.segments()) {
			let data: Buffer;
			try {
				data = fs.readFileSync(seg.path);
			} catch {
				continue;
			}
			let offset = 0;
			while (offset < data.length) {
				const nl = data.indexOf(0x0a, offset);
				if (nl === -1) {
					skipped++;
					break;
				}
				const line = data.subarray(offset, nl);
				try {
					const parsed = JSON.parse(line.toString("utf8")) as StoredEvent;
					if (!this.lineValid(line)) {
						// 校验失败：尾部残缺可容忍；中部损坏标记
						if (nl !== data.length - 1) corrupt = true;
						skipped++;
					} else if (parsed.callId === callId) {
						events.push({ ...parsed, generation: seg.generation });
					}
				} catch {
					skipped++;
				}
				offset = nl + 1;
			}
		}
		events.sort((a, b) => a.at - b.at);
		return { events, skippedLines: skipped, corrupt: corrupt || this.corrupted };
	}

	/** 诊断：存储是否处于损坏锁定状态（阻断需审动作派发）。 */
	isCorrupted(): boolean {
		return this.corrupted;
	}

	/** 尾部是否发生过修复（诊断可见）。 */
	hasRepairedTail(): boolean {
		return this.repaired;
	}

	/** 保留范围内是否有指定调用 ID 的记录（doctor --tool-audit）。 */
	hasRecordWithinRetention(callId: string): boolean {
		return this.queryByCallId(callId).events.length > 0;
	}
}
