import { constants } from "node:fs";
import { lstat, mkdir, open, readdir, unlink, type FileHandle } from "node:fs/promises";
import path from "node:path";
import { isPosix, safeOpenAsyncNoFollow } from "../infra/platform.ts";
import type { TaskRun } from "./task-performance.ts";

export type TaskTraceEvent =
	| { type: "run"; runId: string; at: number; run: TaskRun }
	| { type: "feedback"; runId: string; at: number; chatKey: string; useful: boolean; correction?: string };

export interface TraceCheckpoint {
	filename: string;
	/** Byte position immediately after a complete JSONL line. */
	offset: number;
}

interface TraceOptions {
	now?: () => number;
	maxBytes?: number;
	retentionDays?: number;
}

interface Segment {
	filename: string;
	sequence: number;
	day: string;
}

const DAY_MS = 24 * 60 * 60 * 1_000;
const DEFAULT_MAX_BYTES = 2 * 1024 * 1024;
const LINE_FEED = 0x0a;
const SEGMENT_NAME = /^(\d{16})-(\d{4}-\d{2}-\d{2})\.jsonl$/;
const queues = new Map<string, Promise<void>>();

function segmentFromName(filename: string): Segment | undefined {
	const match = SEGMENT_NAME.exec(filename);
	if (!match || match[0] !== filename) return undefined;
	// 两个捕获组均必参与（16 位序号与日期段），非空匹配时恒有定义；undefined 回落与段名不合法路径一致（return undefined）。
	const sequenceText = match[1];
	const day = match[2];
	if (sequenceText === undefined || day === undefined) return undefined;
	const sequence = Number(sequenceText);
	const timestamp = Date.parse(day);
	if (sequence > 0 && Number.isSafeInteger(sequence) && Number.isFinite(timestamp)
		&& new Date(timestamp).toISOString().startsWith(day)) {
		return { filename, sequence, day };
	}
}

function object(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function text(value: unknown): value is string {
	return typeof value === "string" && value.length > 0;
}

function nonnegative(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function isRun(value: unknown): value is TaskRun {
	if (!object(value) || !text(value.chatKey) || typeof value.success !== "boolean"
		|| !nonnegative(value.elapsedMs) || !nonnegative(value.retries) || !Number.isSafeInteger(value.retries)
		|| (value.cost !== undefined && !nonnegative(value.cost))
		// BRD-029：Shell 任务类型（诊断/变更）可选字段。
		|| (value.taskType !== undefined && value.taskType !== "diagnosis" && value.taskType !== "mutation")) return false;
	const { subject, sample, failure } = value;
	// BRD-029：shell 主体必须有 owner（私有记录强制绑定所有者）。
	return object(subject) && (subject.kind === "skill" || subject.kind === "workflow" || subject.kind === "shell")
		&& text(subject.name) && text(subject.version) && (subject.owner === undefined || text(subject.owner))
		&& (subject.kind !== "shell" || text(subject.owner))
		&& (sample === undefined || (object(sample)
			&& (sample.input === undefined || typeof sample.input === "string")
			&& (sample.output === undefined || typeof sample.output === "string")))
		&& (failure === undefined || failure === "timeout" || failure === "source-unavailable"
			|| failure === "output-missing" || failure === "execution-error"
			// BRD-029：Shell 终态类别（denied/cancelled 单列——安全拦截与用户中止不是待消除失败）。
			|| failure === "goal-unmet" || failure === "unverified" || failure === "denied"
			|| failure === "cancelled" || failure === "launch-failed");
}

function isEvent(value: unknown): value is TaskTraceEvent {
	if (!object(value) || !text(value.runId) || !nonnegative(value.at)) return false;
	if (value.type === "run") return isRun(value.run);
	return value.type === "feedback" && text(value.chatKey) && typeof value.useful === "boolean"
		&& (value.correction === undefined || typeof value.correction === "string");
}

function parseLine(line: Buffer): TaskTraceEvent | undefined {
	try {
		const value: unknown = JSON.parse(line.toString("utf8"));
		return isEvent(value) ? value : undefined;
	} catch {
		return undefined;
	}
}

async function syncDirectory(dir: string): Promise<void> {
	if (!isPosix()) return; // win32 无目录句柄语义，跳过（BRD-013 R1：平台判定单点）
	const handle = await open(dir, constants.O_RDONLY | constants.O_DIRECTORY);
	try {
		await handle.sync();
	} finally {
		await handle.close();
	}
}

async function segmentSize(file: FileHandle): Promise<number> {
	const info = await file.stat();
	if (!info.isFile() || info.nlink !== 1) throw new Error("Invalid task trace segment");
	return info.size;
}

async function endsAtLine(file: FileHandle, offset: number): Promise<boolean> {
	if (offset === 0) return true;
	const last = Buffer.allocUnsafe(1);
	const { bytesRead } = await file.read(last, 0, 1, offset - 1);
	return bytesRead === 1 && last[0] === LINE_FEED;
}

/**
 * Append-only run journal for the service process. Operations on a resolved directory path
 * are serialized within the process. The caller owns example sanitization and checkpoint storage.
 */
export class TaskTrace {
	private readonly dir: string;
	private readonly now: () => number;
	private readonly maxBytes: number;
	private readonly retentionDays: number;

	constructor(stateDir: string, options: TraceOptions = {}) {
		this.dir = path.resolve(stateDir, "task-traces");
		this.now = options.now ?? Date.now;
		this.maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
		this.retentionDays = options.retentionDays ?? 14;
		if (!Number.isSafeInteger(this.maxBytes) || this.maxBytes < 1) throw new RangeError("Invalid task trace segment size");
		if (!Number.isSafeInteger(this.retentionDays) || this.retentionDays < 0) throw new RangeError("Invalid task trace retention");
	}

	private serialize<T>(operation: () => Promise<T>): Promise<T> {
		const result = (queues.get(this.dir) ?? Promise.resolve()).then(operation);
		const completion = result.then(() => {}, () => {});
		queues.set(this.dir, completion);
		void completion.then(() => {
			if (queues.get(this.dir) === completion) queues.delete(this.dir);
		});
		return result;
	}

	private day(): string {
		const date = new Date(this.now()).toISOString();
		if (date.length !== 24) throw new RangeError("Invalid task trace day");
		return date.slice(0, 10);
	}

	private async directoryExists(): Promise<boolean> {
		const info = await lstat(this.dir).catch((error: unknown) => {
			if (object(error) && error.code === "ENOENT") return undefined;
			throw error;
		});
		if (!info) return false;
		if (!info.isDirectory()) throw new Error("Invalid task trace directory");
		return true;
	}

	private async segments(): Promise<Segment[]> {
		if (!await this.directoryExists()) return [];
		const entries = await readdir(this.dir, { withFileTypes: true });
		const segments: Segment[] = [];
		for (const entry of entries) {
			if (!entry.isFile()) continue;
			const segment = segmentFromName(entry.name);
			if (segment) segments.push(segment);
		}
		return segments.sort((a, b) => a.sequence - b.sequence);
	}

	private async appendTo(segment: Segment, line: string, byteLength: number): Promise<boolean> {
		// BRD-013 R4：nofollow 打开收口平台单点（POSIX O_NOFOLLOW 不变；win32 lstat+realpath 拒链接）。
		const file = await safeOpenAsyncNoFollow(path.join(this.dir, segment.filename), constants.O_RDWR | constants.O_APPEND);
		try {
			const size = await segmentSize(file);
			if (size > 0 && (size + byteLength > this.maxBytes || !await endsAtLine(file, size))) return false;
			await file.writeFile(line);
			await file.sync();
			return true;
		} finally {
			await file.close();
		}
	}

	private async startSegment(sequence: number, day: string, line: string): Promise<void> {
		if (!Number.isSafeInteger(sequence)) throw new RangeError("Task trace segment sequence exhausted");
		const filename = `${String(sequence).padStart(16, "0")}-${day}.jsonl`;
		const file = await open(path.join(this.dir, filename), "ax", 0o600);
		try {
			await file.writeFile(line);
			await file.sync();
		} finally {
			await file.close();
		}
	}

	/** POSIX appends sync the file and directory entries before resolving. A failed append may have reached disk. */
	async append(event: TaskTraceEvent): Promise<void> {
		if (!isEvent(event)) throw new TypeError("Invalid task trace event");
		const line = `${JSON.stringify(event)}\n`;
		const byteLength = Buffer.byteLength(line);
		await this.serialize(async () => {
			const day = this.day();
			if (!await this.directoryExists()) await mkdir(this.dir, { recursive: true, mode: 0o700 });
			const latest = (await this.segments()).at(-1);
			// Leave a partial line intact after a crash. The next event starts a new segment.
			if (!latest || latest.day !== day || !await this.appendTo(latest, line, byteLength)) {
				await this.startSegment((latest?.sequence ?? 0) + 1, day, line);
			}
			await syncDirectory(this.dir);
			await syncDirectory(path.dirname(this.dir));
		});
	}

	private async scanSegment(
		segment: Segment,
		start: number,
		buffer: Buffer,
		visit: (event: TaskTraceEvent) => void | Promise<void>,
	): Promise<number> {
		const file = await safeOpenAsyncNoFollow(path.join(this.dir, segment.filename), constants.O_RDONLY);
		try {
			const size = await segmentSize(file);
			if (start > size || !await endsAtLine(file, start)) throw new RangeError("Invalid task trace checkpoint offset");
			let position = start;
			let completeOffset = start;
			let fragments: Buffer[] = [];
			while (position < size) {
				const { bytesRead } = await file.read(buffer, 0, Math.min(size - position, buffer.length), position);
				if (bytesRead === 0) break;
				const chunk = buffer.subarray(0, bytesRead);
				let lineStart = 0;
				let newline = chunk.indexOf(LINE_FEED);
				while (newline !== -1) {
					const part = chunk.subarray(lineStart, newline);
					const event = parseLine(fragments.length ? Buffer.concat([...fragments, part]) : part);
					if (event) await visit(event);
					fragments = [];
					lineStart = newline + 1;
					completeOffset = position + lineStart;
					newline = chunk.indexOf(LINE_FEED, lineStart);
				}
				if (lineStart < bytesRead) fragments.push(Buffer.from(chunk.subarray(lineStart)));
				position += bytesRead;
			}
			return completeOffset;
		} finally {
			await file.close();
		}
	}

	/** The awaited visitor may use other stores. Calling this journal again from the visitor would wait on the scan. */
	scan(
		checkpoint: TraceCheckpoint | undefined,
		visit: (event: TaskTraceEvent) => void | Promise<void>,
	): Promise<TraceCheckpoint | undefined> {
		return this.serialize(async () => {
			if (checkpoint !== undefined && (!object(checkpoint) || !text(checkpoint.filename)
				|| !segmentFromName(checkpoint.filename) || !Number.isSafeInteger(checkpoint.offset) || checkpoint.offset < 0)) {
				throw new RangeError("Invalid task trace checkpoint");
			}
			let next = checkpoint;
			const buffer = Buffer.allocUnsafe(64 * 1024);
			for (const segment of await this.segments()) {
				if (checkpoint && segment.filename < checkpoint.filename) continue;
				const start = segment.filename === checkpoint?.filename ? checkpoint.offset : 0;
				const offset = await this.scanSegment(segment, start, buffer, visit);
				if (offset > start) next = { filename: segment.filename, offset };
			}
			return next;
		});
	}

	/** Drop closed segments outside the retained UTC calendar days. Keep the newest segment writable. */
	cleanup(): Promise<number> {
		return this.serialize(async () => {
			const segments = await this.segments();
			const oldest = Date.parse(this.day()) - this.retentionDays * DAY_MS;
			let removed = 0;
			for (const segment of segments.slice(0, -1)) {
				if (Date.parse(segment.day) > oldest) continue;
				await unlink(path.join(this.dir, segment.filename));
				removed++;
			}
			if (removed > 0) await syncDirectory(this.dir);
			return removed;
		});
	}
}
