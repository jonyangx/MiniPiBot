import fs from "node:fs";
import path from "node:path";
import { platformId } from "./platform.ts";

export type LogLevel = "debug" | "info" | "warn" | "error";

const LEVELS: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

/** 默认与硬顶：单文件默认 100 MiB（可配 ≤ 此值）；文件总数（含当前）上限 10，默认 3。 */
export const MAX_LOG_BYTES = 100 * 1024 * 1024;
export const DEFAULT_LOG_BYTES = MAX_LOG_BYTES;
export const MAX_LOG_FILES = 10;
export const DEFAULT_LOG_FILES = 3;

/** init 之前 / close 之后的兜底过滤级别（与默认装配一致）。 */
const DEFAULT_LEVEL: LogLevel = "info";

export interface LoggerOptions {
	/** 日志目录，如 <stateDir>/logs */
	dir: string;
	fileName?: string;
	/** 单文件上限字节数：(0, 100 MiB]；超过即轮转。默认 100 MiB；可为极小值便于测试。 */
	maxBytes?: number;
	/** 最多保留文件数（含当前）：整数 1..10；轮转时最旧的被覆盖删除。默认 3。 */
	maxFiles?: number;
	level?: LogLevel;
	mirrorStdout?: boolean;
}

interface ResolvedOptions {
	dir: string;
	fileName: string;
	maxBytes: number;
	maxFiles: number;
	level: LogLevel;
	mirrorStdout: boolean;
}

function formatValue(v: unknown): string {
	if (typeof v === "string") return v;
	if (v instanceof Error) return v.stack ?? `${v.name}: ${v.message}`;
	try {
		const s = JSON.stringify(v);
		return s ?? String(v);
	} catch {
		return String(v);
	}
}

const NL = Buffer.from("\n", "utf8");

/** 回退到 buf 第 end 字节之前的完整 UTF-8 码点边界，避免截出残缺多字节序列。 */
function snapToCodePointStart(buf: Buffer, end: number): number {
	let p = Math.min(end, buf.length);
	// 不变量：p 恒在 [0, buf.length] 内，buf[p] 不可能 undefined；?? 0 与原位运算对 undefined 的 JS 求值（undefined→NaN→0）逐位一致。
	while (p > 0 && ((buf[p] ?? 0) & 0xc0) === 0x80) p--;
	return p;
}

/**
 * 生成一条 ≤ maxBytes 字节的完整记录（含换行）。
 * 超长消息按 UTF-8 码点边界截断，并带显式标记 `…[truncated N bytes]`。
 * maxBytes 小到连头部+标注都放不下时，退化为最短记录（仍带 truncated 标记），绝不越界。
 */
function encodeRecord(header: string, levelTag: string, message: string, maxBytes: number): Buffer {
	// 常规路径（未超限）：只做两次 byteLength 扫描 + 一次编码，省掉两个中间 Buffer 与 concat
	//（实测 3.41µs → 2.30µs，字节与旧实现一致）。超限路径仍需 bodyBuf 做码点安全截断。
	const headerBytes = Buffer.byteLength(header, "utf8");
	const bodyBytes = Buffer.byteLength(message, "utf8");
	if (headerBytes + bodyBytes + NL.length <= maxBytes) {
		return Buffer.from(`${header}${message}\n`, "utf8");
	}
	const headerBuf = Buffer.from(header, "utf8");
	const bodyBuf = Buffer.from(message, "utf8");
	// 按“全部字节被截断”的最坏情况预留标注宽度，一次算出安全切点（标注位数只会更少，不会溢出）。
	const markerWorst = Buffer.byteLength(` …[truncated ${bodyBuf.length} bytes]`, "utf8");
	const kept = Math.max(0, maxBytes - headerBuf.length - NL.length - markerWorst);
	const cut = snapToCodePointStart(bodyBuf, kept);
	const marker = Buffer.from(` …[truncated ${bodyBuf.length - cut} bytes]`, "utf8");
	const record = Buffer.concat([headerBuf, bodyBuf.subarray(0, cut), marker, NL]);
	if (record.length <= maxBytes) return record;
	let degenerate = Buffer.from(`[${levelTag.charAt(0)}] …[truncated]\n`, "utf8");
	if (degenerate.length > maxBytes) {
		const dCut = snapToCodePointStart(degenerate, Math.max(0, maxBytes - NL.length));
		degenerate = Buffer.concat([degenerate.subarray(0, dCut), NL]);
	}
	return degenerate;
}

/**
 * 零依赖轮转文件日志（硬化版）：
 * - 同步写（低量级、崩溃不丢序）；单文件 ≤ maxBytes（默认 100 MiB），超过即轮转。
 * - 文件布局：minipibot.log（当前）、minipibot.log.1 … minipibot.log.(N-1)；
 *   轮转整体位移，最旧者删除覆盖；文件总数（含当前）≤ maxFiles（整数 1..10，默认 3）。
 *   maxFiles=1 时轮转直接清空重建，绝不产生 .1；init 时顺带清理超出 maxFiles 的历史遗留编号文件，
 *   并丢弃任何超限的受管文件（当前/编号），保证重启后所有文件 ≤ maxBytes。
 * - 单条记录超长时按 UTF-8 码点边界截断并带显式标记，文件绝不越过单文件上限。
 * - init 之前 / close 之后 / 文件不可用：仅输出 stdout（按默认级别 info 过滤），不落盘、不建目录、不丢记录。
 * - 轮转失败（如目录只读）时截断当前文件兜底，绝不放任无限增长；错误打到 stderr。
 * - close() 幂等；进程退出前调用以释放句柄。init() 可在 close 后重新启用落盘。
 */
export class RotatingLogger {
	private opts: ResolvedOptions | null = null;
	private fd: number | null = null;
	private size = 0;

	init(opts: LoggerOptions): void {
		const dir = opts.dir;
		if (typeof dir !== "string" || dir.length === 0) {
			throw new TypeError("[logger] dir must be a non-empty string");
		}
		const maxFiles = opts.maxFiles ?? DEFAULT_LOG_FILES;
		if (!Number.isInteger(maxFiles) || maxFiles < 1 || maxFiles > MAX_LOG_FILES) {
			throw new RangeError(`[logger] maxFiles must be an integer in [1, ${MAX_LOG_FILES}], got ${opts.maxFiles}`);
		}
		const maxBytes = opts.maxBytes ?? DEFAULT_LOG_BYTES;
		if (
			typeof maxBytes !== "number" ||
			!Number.isSafeInteger(maxBytes) ||
			maxBytes <= 0 ||
			maxBytes > MAX_LOG_BYTES
		) {
			throw new RangeError(
				`[logger] maxBytes must be a safe integer in [1, ${MAX_LOG_BYTES}], got ${opts.maxBytes}`,
			);
		}
		const level = opts.level ?? DEFAULT_LEVEL;
		if (!(level in LEVELS)) {
			throw new RangeError(`[logger] level must be one of ${Object.keys(LEVELS).join("/")}, got ${opts.level}`);
		}
		const filled: ResolvedOptions = {
			dir,
			fileName: opts.fileName ?? "minipibot.log",
			maxBytes,
			maxFiles,
			level,
			mirrorStdout: opts.mirrorStdout ?? true,
		};
		fs.mkdirSync(filled.dir, { recursive: true });
		this.pruneStaleFiles(filled);
		this.normalizeOversizedFiles(filled);
		this.opts = filled;
		this.reopen();
	}

	/** 关闭文件句柄（幂等）；之后调用仅落 stdout。 */
	close(): void {
		if (this.fd !== null) {
			try {
				fs.closeSync(this.fd);
			} catch {
				/* already closed */
			}
			this.fd = null;
		}
		this.size = 0;
	}

	/** init 时清理超出 maxFiles 的历史遗留编号文件（如上一进程用更大 maxFiles 留下的 .5）。 */
	private pruneStaleFiles(opts: ResolvedOptions): void {
		const escaped = opts.fileName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
		const numbered = new RegExp(`^${escaped}\\.(\\d+)$`);
		let entries: string[];
		try {
			entries = fs.readdirSync(opts.dir);
		} catch {
			return;
		}
		for (const entry of entries) {
			const m = numbered.exec(entry);
			if (m && Number(m[1]) >= opts.maxFiles) {
				try {
					fs.rmSync(path.join(opts.dir, entry), { force: true });
				} catch {
					/* 不可删则忽略，轮转时仍会尽力清理 */
				}
			}
		}
	}

	/**
	 * init 时丢弃超限的历史文件（当前文件或 .1..maxFiles-1）。
	 * 上一进程崩溃/外部写入可能留下超过 maxBytes 的文件：不处理的话会被轮转链永久保留，
	 * 且“先轮转再写”会把超限当前文件整体挪进 .1，破坏“每文件 ≤ maxBytes”的总约束。
	 */
	private normalizeOversizedFiles(opts: ResolvedOptions): void {
		for (let i = 0; i < opts.maxFiles; i++) {
			const p =
				i === 0
					? path.join(opts.dir, opts.fileName)
					: path.join(opts.dir, `${opts.fileName}.${i}`);
			let size: number;
			try {
				size = fs.statSync(p).size;
			} catch {
				continue; // 不存在
			}
			if (size > opts.maxBytes) {
				try {
					fs.rmSync(p, { force: true });
					console.error(`[logger] dropped oversized log ${path.basename(p)} (${size}B > ${opts.maxBytes}B cap)`);
				} catch (err) {
					console.error(`[logger] failed to drop oversized log ${path.basename(p)}:`, err);
				}
			}
		}
	}

	private reopen(): void {
		if (this.fd !== null) {
			try {
				fs.closeSync(this.fd);
			} catch {
				/* already closed */
			}
			this.fd = null;
		}
		const { dir, fileName } = this.opts!;
		this.fd = fs.openSync(path.join(dir, fileName), "a");
		this.size = fs.fstatSync(this.fd).size;
	}

	/**
	 * 轮转：.i → .(i+1) 整体位移，最旧文件删除覆盖；maxFiles=1 直接清空重建（绝不产生 .1）。
	 * 返回 true 表示当前文件已清空（size=0）且句柄可用，可安全写入任意 ≤ maxBytes 的记录。
	 */
	private rotate(): boolean {
		const { dir, fileName, maxFiles } = this.opts!;
		const basePath = path.join(dir, fileName);
		if (this.fd !== null) {
			try {
				fs.closeSync(this.fd);
			} catch {
				/* ignore */
			}
			this.fd = null;
		}
		let cleared = false;
		if (maxFiles === 1) {
			try {
				fs.rmSync(basePath, { force: true });
				cleared = true;
			} catch {
				/* 目录不可写等：走截断兜底 */
			}
		} else {
			try {
				fs.rmSync(path.join(dir, `${fileName}.${maxFiles - 1}`), { force: true });
			} catch {
				/* 缺失/不可删均不阻断后续位移 */
			}
			for (let i = maxFiles - 2; i >= 1; i--) {
				try {
					fs.renameSync(path.join(dir, `${fileName}.${i}`), path.join(dir, `${fileName}.${i + 1}`));
				} catch {
					/* 缺失的中间文件属正常（首次轮转），跳过 */
				}
			}
			if (platformId() === "win32") {
				// BRD-013 R4：win32 上 tailer/杀毒/索引器可持有日志句柄，rename 会 EPERM——
				// 改走复制截断（copy → truncate 当前路径，自身 fd 继续 append，句柄不受影响）。
				try {
					fs.copyFileSync(basePath, path.join(dir, `${fileName}.1`));
					fs.truncateSync(basePath, 0);
					cleared = true;
				} catch {
					/* 复制/截断失败：走截断兜底 */
				}
			} else {
				try {
					fs.renameSync(basePath, path.join(dir, `${fileName}.1`));
					cleared = true;
				} catch {
					/* rename 失败（目录只读/文件被占用）：走截断兜底 */
				}
			}
		}
		if (!cleared) {
			// 兜底：轮转失败绝不能放任当前文件无限增长（吞错误继续 append 会越滚越大）
			try {
				fs.truncateSync(basePath, 0);
				cleared = true;
				console.error("[logger] rotate failed, truncated current log to stay under cap");
			} catch (err) {
				console.error("[logger] rotation failed and truncate fallback failed:", err);
			}
		}
		try {
			this.reopen();
		} catch (err) {
			console.error("[logger] reopen after rotation failed, falling back to stdout:", err);
			return false;
		}
		return cleared && this.size === 0;
	}

	private write(level: LogLevel, args: unknown[]): void {
		const opts = this.opts;
		const minLevel = opts ? opts.level : DEFAULT_LEVEL;
		if (LEVELS[level] < LEVELS[minLevel]) return;
		const header = `${new Date().toISOString()} [${level.toUpperCase()}] `;
		const message = args.map(formatValue).join(" ");
		const toFile = opts !== null && this.fd !== null;
		// stdout 兜底：init 前 / close 后 / 文件不可用时保证记录不丢；mirror 仅在落盘正常时去重
		if (toFile ? opts!.mirrorStdout : true) {
			// eslint-disable-next-line no-console
			(level === "error" ? console.error : level === "warn" ? console.warn : console.log)((header + message).trimEnd());
		}
		if (!toFile) return;
		let record: Buffer;
		try {
			record = encodeRecord(header, level.toUpperCase(), message, opts!.maxBytes);
		} catch (err) {
			console.error("[logger] record encode failed:", err);
			return;
		}
		try {
			if (this.size + record.length > opts!.maxBytes && !this.rotate()) {
				console.error("[logger] rotation unavailable, dropping file write (stdout mirrored)");
				return;
			}
			// writeSync 对常规文件通常一次写全，但按短写语义循环保证记录完整性
			let written = 0;
			while (written < record.length) {
				const n = fs.writeSync(this.fd!, record, written, record.length - written);
				if (n <= 0) throw new Error(`[logger] writeSync returned ${n} bytes`);
				written += n;
			}
			this.size += written;
		} catch (err) {
			console.error("[logger] file write failed:", err);
			if (this.fd !== null) {
				try {
					fs.closeSync(this.fd);
				} catch {
					/* ignore */
				}
				this.fd = null;
			}
		}
	}

	debug(...args: unknown[]): void {
		this.write("debug", args);
	}
	info(...args: unknown[]): void {
		this.write("info", args);
	}
	warn(...args: unknown[]): void {
		this.write("warn", args);
	}
	error(...args: unknown[]): void {
		this.write("error", args);
	}
}

/** 进程级单例；main() 里 log.init() 后落盘生效。 */
export const log = new RotatingLogger();
