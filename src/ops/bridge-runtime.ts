/**
 * 桥共享运行时原语（BRD-052 架构合并项）：orca-bridge 与 ease-bridge 共用的
 * 低层原语单点——CLI 子进程执行、字节安全分片、markdown 降级、轮询器（单 timer
 * 变频 + 重入保护 + 读时对账去抖）、有界 seen 去重、状态文件读写。
 *
 * 设计裁定（BRD-052 §5 沿用）：**两桥并存不合并**——各自独立 timer、状态文件与
 * 推送目标（两编排域生命周期不同）；合并的只是「桥骨架机械件」，域逻辑（事件分类、
 * 跟踪通道、答复闭环）各桥自持。本文件只收**与域无关**的原语，不 import 任何桥。
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { log } from "../infra/logger.ts";
import { spawnSpec, restrictToOwner } from "../infra/platform.ts";
import { writeJsonAtomic } from "../config/config-files.ts";
// F14（BRD-047）：输出截断复用 coding-exec runProcess 的 capture 原语（单点，不另造）。
import { cappedCapture } from "../../tools/coding-exec.ts";

/** CLI stdout/stderr 捕获上限（256KiB——与 orca-status execSync maxBuffer 同口径；
 * 超限丢弃后续并带显式标记，JSON 损坏可诊断，不无界累积耗尽 Pi 内存）。 */
export const CLI_OUTPUT_CAPTURE_LIMIT = 256 * 1024;

export interface CliRunResult {
	ok: boolean;
	exitCode: number | null;
	stdout: string;
	stderr: string;
	error?: string;
}

/** 截断捕获的 Buffer 解码；有丢弃字节时补显式标记（logger 同款形态）。 */
export function decodeCaptured(buf: Buffer, state: { received: number }): string {
	const text = buf.toString("utf8");
	const dropped = state.received - buf.length;
	return dropped > 0 ? `${text}\n…[truncated ${dropped} bytes]` : text;
}

/** 通用 CLI 子进程执行（argv 直跑 + SIGKILL 超时 + 截断捕获；两桥与受管工具共用）。
 * 与域相关的部分（bin 候选解析、env 注入）由调用方先行完成。 */
export function runCliProcess(
	program: string,
	args: string[],
	opts: { timeoutMs?: number; env?: Record<string, string>; verbatimArgs?: boolean; errorLabel?: string } = {},
): Promise<CliRunResult> {
	// 错误文本带域前缀（如 "orca CLI"/"ease-cli"）：quietErrorKind 分类按域前缀匹配
	// （解析与 spawn 之间二进制消失的罕见竞态仍归 cli-missing，不误判 runtime-unavailable）。
	const label = opts.errorLabel ?? "CLI";
	return new Promise((resolve) => {
		let spec;
		try {
			spec = spawnSpec(program, args);
		} catch (err) {
			resolve({ ok: false, exitCode: null, stdout: "", stderr: "", error: `${label} 解析失败: ${(err as Error).message}` });
			return;
		}
		const child = spawn(spec.program, spec.args, {
			stdio: ["ignore", "pipe", "pipe"],
			windowsHide: true,
			windowsVerbatimArguments: opts.verbatimArgs ?? spec.windowsVerbatimArguments,
			env: opts.env ? { ...process.env, ...opts.env } : process.env,
			signal: AbortSignal.timeout(opts.timeoutMs ?? 30_000),
			killSignal: "SIGKILL",
		});
		let out: Buffer = Buffer.alloc(0);
		let errOut: Buffer = Buffer.alloc(0);
		const stdoutState = { received: 0 };
		const stderrState = { received: 0 };
		let spawnError: Error | undefined;
		child.on("error", (e) => { spawnError = e; });
		child.stdout?.on("data", (d: Buffer) => { stdoutState.received += d.length; out = cappedCapture(out, d, CLI_OUTPUT_CAPTURE_LIMIT); });
		child.stderr?.on("data", (d: Buffer) => { stderrState.received += d.length; errOut = cappedCapture(errOut, d, CLI_OUTPUT_CAPTURE_LIMIT); });
		child.once("close", (code) => {
			if (spawnError) {
				const errno = (spawnError as NodeJS.ErrnoException).code;
				resolve({ ok: false, exitCode: null, stdout: decodeCaptured(out, stdoutState), stderr: decodeCaptured(errOut, stderrState), error: errno === "ENOENT" ? `未找到 ${label}（${program}）` : spawnError.message });
				return;
			}
			resolve({ ok: code === 0, exitCode: code, stdout: decodeCaptured(out, stdoutState), stderr: decodeCaptured(errOut, stderrState) });
		});
	});
}

/** 流式 CLI 子进程句柄（runCliStream 产物）。stdout 不聚合——行已实时回调。 */
export interface CliStreamHandle {
	/** 结束态（exitCode/错误；stdout 恒空串——帧已逐行回调，聚合无意义）。 */
	done: Promise<CliRunResult>;
	/** 立即终止（SIGKILL；幂等）。 */
	kill(): void;
}

/** 单行缓冲上限（防御无换行巨帧撑爆内存；超出截断并标记）。 */
const STREAM_LINE_CAP_BYTES = 64 * 1024;

/**
 * 流式 CLI 子进程（SSE 逐帧消费）：stdout 按行实时回调（runCliProcess 的流式对应物——
 * 长驻订阅面不能等进程退出才吐帧，问题卡会延迟到窗口结束）。stderr 截断聚合；无超时
 * 杀钟（静默预算由调用方经 CLI 自身参数控制，如 watch-stream --timeout；宿主不猜）。
 * 域无关原语（bin 解析/env 注入由调用方先行完成，同 runCliProcess 分工）。
 */
export function runCliStream(
	program: string,
	args: string[],
	opts: { onLine: (line: string) => void; env?: Record<string, string>; errorLabel?: string },
): CliStreamHandle {
	const label = opts.errorLabel ?? "CLI";
	let spec;
	try {
		spec = spawnSpec(program, args);
	} catch (err) {
		return { done: Promise.resolve({ ok: false, exitCode: null, stdout: "", stderr: "", error: `${label} 解析失败: ${(err as Error).message}` }), kill(): void {} };
	}
	const child = spawn(spec.program, spec.args, {
		stdio: ["ignore", "pipe", "pipe"],
		windowsHide: true,
		env: opts.env ? { ...process.env, ...opts.env } : process.env,
	});
	let pending: Buffer = Buffer.alloc(0);
	let pendingDropped = 0;
	let errOut: Buffer = Buffer.alloc(0);
	const stderrState = { received: 0 };
	let spawnError: Error | undefined;
	let settled = false;
	child.on("error", (e) => { spawnError = e; });
	child.stdout?.on("data", (d: Buffer) => {
		// 行切分按字节找 0x0A（多字节 UTF-8 字符不会被切错——换行符单字节且行整体解码）。
		pending = Buffer.concat([pending, d]);
		for (;;) {
			const nl = pending.indexOf(0x0a);
			if (nl < 0) break;
			const line = pending.subarray(0, nl);
			pending = pending.subarray(nl + 1);
			const text = line.toString("utf8").replace(/\r$/, "");
			if (text.trim()) opts.onLine(text);
		}
		// 单行缓冲护栏：无换行巨帧截断（标记丢弃字节数，续帧续收）。
		if (pending.length > STREAM_LINE_CAP_BYTES) {
			pendingDropped += pending.length - STREAM_LINE_CAP_BYTES;
			pending = pending.subarray(pending.length - STREAM_LINE_CAP_BYTES);
		}
	});
	child.stderr?.on("data", (d: Buffer) => { stderrState.received += d.length; errOut = cappedCapture(errOut, d, CLI_OUTPUT_CAPTURE_LIMIT); });
	const done = new Promise<CliRunResult>((resolve) => {
		child.once("close", (code) => {
			if (settled) return;
			settled = true;
			// 尾行（无换行结束）也回调——流式契约不丢最后一帧。
			if (pending.length) {
				const text = pending.toString("utf8").replace(/\r$/, "");
				if (text.trim()) opts.onLine(text);
			}
			if (spawnError) {
				const errno = (spawnError as NodeJS.ErrnoException).code;
				resolve({ ok: false, exitCode: null, stdout: "", stderr: decodeCaptured(errOut, stderrState), error: errno === "ENOENT" ? `未找到 ${label}（${program}）` : spawnError.message });
				return;
			}
			resolve({ ok: code === 0, exitCode: code, stdout: "", stderr: pendingDropped > 0 ? `${decodeCaptured(errOut, stderrState)}\n…[stream line dropped ${pendingDropped} bytes]` : decodeCaptured(errOut, stderrState) });
		});
	});
	return {
		done,
		kill(): void {
			if (!settled) child.kill("SIGKILL");
		},
	};
}

export function isFormatOrSizeError(msg: string): boolean {
	return /markdown|bad format|invalid format|unsupported format|content format/i.test(msg);
}

/** 剥离 markdown 与图标用于主动推送格式报错降级重试。 */
export function stripMarkdownForFallback(text: string): string {
	return text.replace(/\*\*/g, "").replace(/`/g, "'").replace(/[\u{1F300}-\u{1FAFF}\u2600-\u27BF]/gu, "").replace(/  +/g, " ").trim();
}

/** 按 UTF-8 字节预算按行分片（按 Unicode 码点切分，严禁切断 UTF-16 代理对）。 */
export function splitLinesByBytes(lines: string[], maxBytes: number): string[][] {
	const budget = Math.max(1, maxBytes);
	const chunks: string[][] = [];
	let current: string[] = [];
	let currentBytes = 0;
	const pushHardClip = (line: string): void => {
		let part = "";
		let partBytes = 0;
		for (const cp of line) {
			const b = Buffer.byteLength(cp, "utf8");
			if (part && partBytes + b > budget) {
				chunks.push([part]);
				part = cp;
				partBytes = b;
			} else {
				part += cp;
				partBytes += b;
			}
		}
		if (part) chunks.push([part]);
	};
	for (const line of lines) {
		const lineBytes = Buffer.byteLength(line, "utf8");
		const sep = current.length ? 1 : 0;
		if (current.length && currentBytes + sep + lineBytes > budget) {
			chunks.push(current);
			current = [];
			currentBytes = 0;
		}
		if (lineBytes > budget) {
			if (current.length) { chunks.push(current); current = []; currentBytes = 0; }
			pushHardClip(line);
			continue;
		}
		current.push(line);
		currentBytes += (current.length > 1 ? 1 : 0) + lineBytes;
	}
	if (current.length) chunks.push(current);
	return chunks.length ? chunks : [[]];
}

/** 有界 seen 去重（FIFO；桥轮询消息/事件幂等推送的基元）。 */
export class BoundedSeen {
	private ids: Set<string>;
	private cap: number;
	constructor(initial: string[] = [], cap = 256) {
		this.ids = new Set(initial.slice(-cap));
		this.cap = cap;
	}
	has(id: string): boolean {
		return this.ids.has(id);
	}
	mark(ids: string[]): void {
		for (const id of ids) {
			this.ids.add(id);
			while (this.ids.size > this.cap) {
				const first = this.ids.values().next().value;
				if (first === undefined) break;
				this.ids.delete(first);
			}
		}
	}
	toArray(): string[] {
		return [...this.ids];
	}
	get size(): number {
		return this.ids.size;
	}
}

/** 桥状态文件路径（`<stateDir>/<name>`；name 如 orca-bridge.json / ease-bridge.json）。 */
export function bridgeStatePath(stateDir: string, name: string): string {
	return path.join(stateDir, name);
}

/** 桥状态读取（文件缺失/损坏返回 fallback；调用方负责域内消毒）。 */
export function readBridgeJson<T>(stateDir: string, name: string, fallback: T): T {
	try {
		const raw = fs.readFileSync(bridgeStatePath(stateDir, name), "utf8");
		const doc = JSON.parse(raw) as T;
		return doc && typeof doc === "object" ? doc : fallback;
	} catch {
		return fallback;
	}
}

/** 桥状态写入（原子写 + 0600 收紧；失败只记日志不外抛——桥 tick 永不因落盘失败崩溃）。 */
export function writeBridgeJson<T>(stateDir: string, name: string, state: T): void {
	try {
		writeJsonAtomic(bridgeStatePath(stateDir, name), state);
		try { restrictToOwner(bridgeStatePath(stateDir, name)); } catch { /* 收紧失败不致命 */ }
	} catch (err) {
		log.warn("[bridge] 状态写入失败:", (err as Error).message);
	}
}

export interface BridgePoller {
	stop(): void;
	/** 立即执行一轮（无去抖；完成后按最新间隔重排）。 */
	tickNow(): Promise<void>;
	/** 读时对账（去抖合并 + 在途合并；fire-and-forget 语义）。 */
	readSync(): Promise<void>;
	/** 最近一次 tick 完成时刻（0 = 尚未跑过）。 */
	lastTickDoneAt(): number;
}

/**
 * 桥轮询器（单 timer 变频 + 重入保护 + 早期首拍 + 读时对账去抖——orca/ease 同构骨架）：
 * - `getIntervalMs` 每拍结算后现读（桥按跟踪态变频，BRD-043 R7② 同款）；
 * - tick 重入保护在 poller 内（onTick 无需自查）；
 * - stop 后不再排拍；在途 tick 自然结束。
 */
export function createBridgePoller(opts: {
	getIntervalMs(): number;
	onTick(): Promise<void>;
	/** 首拍延时（缺省 3000ms；0 = 立即）。 */
	earlyMs?: number;
	/** readSync 去抖窗口（缺省 5000ms）。 */
	debounceMs?: number;
}): BridgePoller {
	let timer: ReturnType<typeof setInterval> | undefined;
	let early: ReturnType<typeof setTimeout> | undefined;
	let stopped = false;
	let inFlight = false;
	let lastDoneAt = 0;
	const debounceMs = opts.debounceMs ?? 5_000;
	const arm = (): void => {
		if (stopped) return;
		if (timer) clearInterval(timer);
		timer = setInterval(() => { void tick(); }, Math.max(1, opts.getIntervalMs()));
	};
	const tick = async (): Promise<void> => {
		if (inFlight || stopped) return;
		inFlight = true;
		try {
			await opts.onTick();
		} finally {
			inFlight = false;
			lastDoneAt = Date.now();
			arm();
		}
	};
	early = setTimeout(() => { void tick(); }, opts.earlyMs ?? 3_000);
	return {
		stop(): void {
			stopped = true;
			if (timer) clearInterval(timer);
			timer = undefined;
			if (early) clearTimeout(early);
			early = undefined;
		},
		tickNow(): Promise<void> {
			const p = tick();
			void p.then(() => arm()).catch(() => {});
			return p;
		},
		readSync(): Promise<void> {
			if (stopped || inFlight) return Promise.resolve();
			if (lastDoneAt && Date.now() - lastDoneAt < debounceMs) return Promise.resolve();
			return this.tickNow();
		},
		lastTickDoneAt(): number {
			return lastDoneAt;
		},
	};
}
