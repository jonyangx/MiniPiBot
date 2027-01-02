import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { log } from "../infra/logger.ts";
import { redactText } from "../infra/redact.ts";
import { scrubTaskText } from "./task-notify.ts";
import { sanitizeId } from "../config/config.ts";

/**
 * BRD-059 R1：运行事件日志（append-only，编码类 run 专用）。
 *
 * 定位：**宿主侧的可回放时间线**，不是 transcript 的替代。编码子会话按装配不变量保持 inMemory
 * （BRD-059 D2），所以「钉住第 N 步、只改一个变量再跑」原本无从下手——本模块把宿主能观察到的
 * 决策/工具/验收边界按严格递增 seq 落成 JSONL，供 `/run show` 看时间线、`/run replay` 做
 * 只读重放对照。
 *
 * 三条硬约束（与 029/049 的取证纪律同口径）：
 * - **只记录元信息**：detail 只存标签级摘要（工具名、检查结论、终态），经 redactText + 临时路径
 *   擦除，绝不存命令原文/完整输出/脚本体；大对象一律给 payloadRef（既有产物/记录句柄）。
 * - **有界（轮转）**：单文件 ≤ MAX_RUN_LOG_FILE_BYTES（20MiB），保留 RUN_LOG_FILES（3）份——
 *   与主日志同口径的「写入前轮转」：`.2` 丢、`.1`→`.2`、当前→`.1`、新文件继续写。轮转丢弃的
 *   属最早事件，读取时用 rotated 标记明示「更早事件已按上限删除」，绝不假装时间线完整。
 * - **fail-open**：任何写盘异常只记日志，绝不影响编码委派主流程。
 */
export type RunEventType = "run_start" | "tool_result" | "check" | "model_output" | "human_decision" | "stop" | "replay";

export interface RunEvent {
	/** 严格递增（1 起）：回放/对账的定位键 */
	seq: number;
	at: string;
	type: RunEventType;
	/** FSM 风格的可选状态标签（如 coding/checking/waiting_human） */
	state?: string;
	/** 标签级摘要（≤300 字符，已脱敏 + 临时路径擦除） */
	detail?: string;
	/** 大体积内容的句柄（产物 ID / 记录文件 / 检查点），本表只存引用 */
	payloadRef?: string;
	tokens?: number;
	costUsd?: number;
	latencyMs?: number;
}

/** 单份事件日志上限（20MiB）与保留份数（3：current + .1 + .2）。 */
export const MAX_RUN_LOG_FILE_BYTES = 20 * 1024 * 1024;
export const RUN_LOG_FILES = 3;
const DETAIL_MAX_CHARS = 300;

export function runsRoot(stateDir: string): string {
	return path.join(stateDir, "runs");
}

export function runLogPath(stateDir: string, runId: string): string {
	return path.join(runsRoot(stateDir), sanitizeId(runId), "events.jsonl");
}

/** 轮转份路径：index 0 = 当前，1 = .1，2 = .2（越界抛错由调用方保证）。 */
function rotatedPath(stateDir: string, runId: string, index: number): string {
	const base = runLogPath(stateDir, runId);
	return index === 0 ? base : `${base}.${index}`;
}

function label(detail: string | undefined, stateDir: string): string | undefined {
	if (detail === undefined) return undefined;
	const clipped = detail.length > DETAIL_MAX_CHARS ? `${detail.slice(0, DETAIL_MAX_CHARS)}…` : detail;
	return scrubTaskText(redactText(clipped), stateDir);
}

export class RunLog {
	private seq = 0;
	private bytes = 0;
	private closed = false;
	private readonly file: string;
	private readonly stateDir: string;
	private readonly now: () => number;
	private readonly runId: string;
	/** 单份上限（缺省 MAX_RUN_LOG_FILE_BYTES；仅测试/诊断缝会改写）。 */
	private maxBytes = MAX_RUN_LOG_FILE_BYTES;

	private constructor(opts: { stateDir: string; runId: string; now: () => number }) {
		this.stateDir = opts.stateDir;
		this.runId = opts.runId;
		this.now = opts.now;
		this.file = runLogPath(opts.stateDir, opts.runId);
		try {
			const dir = path.dirname(this.file);
			fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
			// meta.json 只为「列表可回查」：目录名是 sanitizeId(runId)，二次 sanitize 会得到另一个目录，
			// 因此 listRuns 必须能拿回原始 runId，readRun 才可用（否则 CLI 列表项点不开）。
			const metaFile = path.join(dir, "meta.json");
			if (!fs.existsSync(metaFile)) {
				fs.writeFileSync(metaFile, `${JSON.stringify({ runId: this.runId, createdAt: new Date(this.now()).toISOString() })}\n`, { mode: 0o600, flag: "wx" });
			}
			this.bytes = fs.existsSync(this.file) ? fs.statSync(this.file).size : 0;
			this.seq = this.readLastSeq();
		} catch (err) {
			log.warn("[run-log] 初始化失败，本次 run 不记录", { runId: opts.runId, err: (err as Error).message });
			this.closed = true;
		}
	}

	/** 打开（或续写）一个 run 的日志。runId 由调用方给（编码任务用任务 ID，否则自生成）。 */
	static open(opts: { stateDir: string; runId?: string; now?: () => number; /** 诊断/测试缝：覆盖单份上限（缺省 20MiB） */ maxFileBytes?: number }): RunLog {
		const run = new RunLog({ stateDir: opts.stateDir, runId: opts.runId && opts.runId.trim() ? opts.runId.trim() : `run-${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`, now: opts.now ?? Date.now });
		if (opts.maxFileBytes !== undefined && Number.isSafeInteger(opts.maxFileBytes) && opts.maxFileBytes > 0) run.maxBytes = opts.maxFileBytes;
		return run;
	}

	get id(): string {
		return this.runId;
	}

	/** 追加一条事件（fail-open；超限后只写一次 truncated 并停写）。 */
	append(event: Omit<RunEvent, "seq" | "at"> & { at?: string }): void {
		if (this.closed) return;
		try {
			const record: RunEvent = {
				seq: this.seq + 1,
				at: event.at ?? new Date(this.now()).toISOString(),
				type: event.type,
				...(event.state ? { state: event.state } : {}),
				...(event.detail === undefined ? {} : { detail: label(event.detail, this.stateDir) }),
				...(event.payloadRef ? { payloadRef: event.payloadRef } : {}),
				...(typeof event.tokens === "number" ? { tokens: event.tokens } : {}),
				...(typeof event.costUsd === "number" ? { costUsd: event.costUsd } : {}),
				...(typeof event.latencyMs === "number" ? { latencyMs: event.latencyMs } : {}),
			};
			const line = `${JSON.stringify(record)}\n`;
			const lineBytes = Buffer.byteLength(line, "utf8");
			// 写入前轮转（与主日志 logger.ts 同策略）：超单份上限就把文件链往后挪一格，最老一份丢弃。
			if (this.bytes > 0 && this.bytes + lineBytes > this.maxBytes) this.rotate();
			fs.appendFileSync(this.file, line, { mode: 0o600 });
			this.seq = record.seq;
			this.bytes += lineBytes;
		} catch (err) {
			log.warn("[run-log] 追加失败（不影响主流程）", { runId: this.runId, err: (err as Error).message });
		}
	}

	close(): void {
		this.closed = true;
	}

	/** 轮转：丢 .2 → .1 挪 .2 → current 挪 .1 → 新空文件。失败仅记日志（fail-open，不阻塞事件）。 */
	private rotate(): void {
		try {
			const oldest = rotatedPath(this.stateDir, this.runId, RUN_LOG_FILES - 1);
			fs.rmSync(oldest, { force: true });
			for (let i = RUN_LOG_FILES - 2; i >= 1; i--) {
				const from = rotatedPath(this.stateDir, this.runId, i);
				if (!fs.existsSync(from)) continue;
				fs.renameSync(from, rotatedPath(this.stateDir, this.runId, i + 1));
			}
			fs.renameSync(this.file, rotatedPath(this.stateDir, this.runId, 1));
			this.bytes = 0;
			log.info("[run-log] 已轮转", { runId: this.runId, files: RUN_LOG_FILES, maxBytes: this.maxBytes });
		} catch (err) {
			log.warn("[run-log] 轮转失败，继续追加当前文件", { runId: this.runId, err: (err as Error).message });
			this.bytes = 0; // 避免每条都触发轮转重试
		}
	}

	private readLastSeq(): number {
		try {
			const raw = fs.readFileSync(this.file, "utf8").trimEnd();
			if (!raw) return 0;
			const lines = raw.split("\n");
			for (let i = lines.length - 1; i >= 0; i--) {
				const parsed = JSON.parse(lines[i]!) as Partial<RunEvent>;
				if (typeof parsed.seq === "number" && Number.isFinite(parsed.seq)) return parsed.seq;
			}
		} catch {
			/* 损坏/不存在：从 0 起（不阻塞新事件） */
		}
		return 0;
	}
}

export interface RunEventPage {
	runId: string;
	events: RunEvent[];
	bytes: number;
	/** 存在轮转前的更早文件（`.1/.2`）——时间线可能已被上限丢弃，勿当完整 */
	rotated: boolean;
}

/** 读取单个 run 的事件（可选只取 seq > fromSeq 的部分：回放/增量观测用）。 */
export function readRun(stateDir: string, runId: string, opts: { fromSeq?: number; limit?: number } = {}): RunEventPage {
	const file = runLogPath(stateDir, runId);
	const events: RunEvent[] = [];
	let bytes = 0;
	let rotated = false;
	// 按「最老 → 最新」串起轮转链（.2 → .1 → current），保证 readRun 看到的是时间线而非碎片。
	for (let index = RUN_LOG_FILES - 1; index >= 0; index--) {
		const partPath = rotatedPath(stateDir, runId, index);
		let raw: string;
		try {
			raw = fs.readFileSync(partPath, "utf8");
		} catch {
			continue;
		}
		if (index > 0 && raw.trim()) rotated = true;
		bytes += Buffer.byteLength(raw, "utf8");
		for (const line of raw.split("\n")) {
			if (!line.trim()) continue;
			let parsed: RunEvent;
			try {
				parsed = JSON.parse(line) as RunEvent;
			} catch {
				continue; // 坏行跳过（崩溃时的半行），不阻塞其余时间线
			}
			if (opts.fromSeq !== undefined && parsed.seq <= opts.fromSeq) continue;
			events.push(parsed);
			if (opts.limit !== undefined && events.length >= opts.limit) break;
		}
		if (opts.limit !== undefined && events.length >= opts.limit) break;
	}
	events.sort((a, b) => a.seq - b.seq);
	return { runId, events, bytes, rotated };
}

export interface RunSummary {
	runId: string;
	events: number;
	bytes: number;
	startedAt?: string;
	lastAt?: string;
	lastType?: RunEventType;
}

/** 列出 runs（按最近写入倒序；只看目录元数据 + 末行，不做全量解析）。 */
export function listRuns(stateDir: string, limit = 20): RunSummary[] {
	const root = runsRoot(stateDir);
	let dirs: fs.Dirent[];
	try {
		dirs = fs.readdirSync(root, { withFileTypes: true });
	} catch {
		return [];
	}
	const rows: Array<RunSummary & { mtime: number }> = [];
	for (const entry of dirs) {
		if (!entry.isDirectory()) continue;
		const file = path.join(root, entry.name, "events.jsonl");
		let stat: fs.Stats;
		try {
			stat = fs.statSync(file);
		} catch {
			continue;
		}
		// runId 以 meta.json 为准（目录名是 sanitizeId 结果）；缺失时退回目录名（旧目录/手工拷贝）。
		let runId = entry.name;
		try {
			const meta = JSON.parse(fs.readFileSync(path.join(root, entry.name, "meta.json"), "utf8")) as { runId?: unknown };
			if (typeof meta.runId === "string" && meta.runId) runId = meta.runId;
		} catch {
			/* 无 meta：退回目录名 */
		}
		const page = readRun(stateDir, runId);
		rows.push({
			runId,
			events: page.events.length,
			bytes: page.bytes,
			startedAt: page.events[0]?.at,
			lastAt: page.events.at(-1)?.at,
			lastType: page.events.at(-1)?.type,
			mtime: stat.mtimeMs,
		});
	}
	rows.sort((a, b) => b.mtime - a.mtime);
	return rows.slice(0, Math.max(1, limit)).map(({ mtime: _mtime, ...rest }) => rest);
}

/**
 * 保留期清理（每日低峰随既有 pruner 车道执行）：按目录 mtime 删早于 `olderThanDays` 的 run，
 * 并把总数收敛到 `maxRuns`（先删最旧）。轮转只挡单 run 体积，总量仍需这一层——
 * 3 份 × 20MiB × 无限 run 会把 SD 卡写满。
 */
export interface PruneRunsOptions {
	stateDir: string;
	olderThanDays?: number;
	maxRuns?: number;
	now?: number;
	dryRun?: boolean;
}

export interface PruneRunsResult {
	removed: string[];
	kept: number;
	bytesFreed: number;
}

export function pruneRuns(opts: PruneRunsOptions): PruneRunsResult {
	const now = opts.now ?? Date.now();
	const olderThanDays = opts.olderThanDays ?? 30;
	const maxRuns = opts.maxRuns ?? 50;
	const root = runsRoot(opts.stateDir);
	const result: PruneRunsResult = { removed: [], kept: 0, bytesFreed: 0 };
	let dirs: Array<{ name: string; mtime: number; bytes: number }>;
	try {
		dirs = fs.readdirSync(root, { withFileTypes: true })
			.filter((entry) => entry.isDirectory())
			.map((entry) => {
				const dir = path.join(root, entry.name);
				let mtime = 0;
				let bytes = 0;
				try {
					mtime = fs.statSync(dir).mtimeMs;
					for (const file of fs.readdirSync(dir)) {
						try { bytes += fs.statSync(path.join(dir, file)).size; } catch { /* 单文件不可读忽略 */ }
					}
				} catch { /* 目录不可读：按最旧处理 */ }
				return { name: entry.name, mtime, bytes };
			})
			// 最新在前：先保留，再决定谁超龄/超额
			.sort((a, b) => b.mtime - a.mtime);
	} catch {
		return result;
	}
	const cutoff = now - olderThanDays * 86400_000;
	dirs.forEach((dir, index) => {
		const tooOld = dir.mtime > 0 && dir.mtime < cutoff;
		const overflow = index >= maxRuns;
		if (!tooOld && !overflow) { result.kept += 1; return; }
		if (opts.dryRun) { result.removed.push(dir.name); result.bytesFreed += dir.bytes; return; }
		try {
			fs.rmSync(path.join(root, dir.name), { recursive: true, force: true });
			result.removed.push(dir.name);
			result.bytesFreed += dir.bytes;
		} catch (err) {
			log.warn("[run-log] 清理失败", { run: dir.name, err: (err as Error).message });
			result.kept += 1;
		}
	});
	return result;
}
