import { readableError } from "../infra/error-message.ts";
import net from "node:net";
import fs from "node:fs";
import path from "node:path";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { platformId, type PlatformId } from "../infra/platform.ts";
import type { AppConfig } from "../config/config.ts";
import { log } from "../infra/logger.ts";

const CONTROL_FRAME_MAX_BYTES = 4096;
const CONTROL_TIMEOUT_MS = 5_000;

/**
 * 本机控制通道（BRD-013 R2）：服务进程监听一个本机端点，运营者 CLI（stop/restart
 * 的前置优雅关停）经它下发指令——补上 Windows「外部 SIGTERM 强杀不进 handler、
 * run-state 永记 unclean」的缺口：控制通道 shutdown 走 serve.ts 既有 shutdown 链，
 * markCleanShutdown 语义统一。
 *
 * - POSIX 端点：`<stateDir>/ctrl.sock`（unix socket；stateDir 本身 0700）
 * - Windows 端点：`\\.\pipe\minipibot-ctrl-<sha256(stateDir)[:8]>`（命名管道，同机任意用户可连
 *   → 因此必须校验共享秘密，不能只靠管道名）
 * - 协议：单行 JSON `{token, cmd, reason?}\n`；token 存 `<stateDir>/ctrl-token`（0600）。
 *   token 不匹配一律静默断开（不回错误细节，避免探测面）。
 */

/** 控制通道端点路径（命名管道名 / unix socket 路径）。 */
export function controlEndpoint(config: AppConfig, opts?: { platform?: PlatformId }): string {
	const platform = opts?.platform ?? platformId();
	const hash = createHash("sha256").update(config.stateDir).digest("hex").slice(0, 8);
	if (platform === "win32") return `\\\\.\\pipe\\minipibot-ctrl-${hash}`;
	return path.join(config.stateDir, "ctrl.sock");
}

function tokenPath(config: AppConfig): string {
	return path.join(config.stateDir, "ctrl-token");
}

/** 读（或首次创建）通道 token。创建失败/读取失败 throw——调用方据此不启动/不下发。 */
function ensureToken(config: AppConfig): string {
	const p = tokenPath(config);
	try {
		const token = fs.readFileSync(p, "utf8").trim();
		if (token) return token;
	} catch { /* 首次创建 */ }
	const token = randomBytes(24).toString("hex");
	fs.mkdirSync(config.stateDir, { recursive: true });
	fs.writeFileSync(p, `${token}\n`, { mode: 0o600, flag: "wx" });
	return token;
}

/** 恒定时间比较（防逐字节探测）。 */
function tokenMatches(expected: string, got: string): boolean {
	const a = createHash("sha256").update(expected).digest();
	const b = createHash("sha256").update(got).digest();
	return timingSafeEqual(a, b);
}

export interface ControlChannel {
	/** 停止监听（POSIX 同时清理 socket 文件）；已连接会话立即断开。 */
	close(): void;
}

export interface StartControlChannelOptions {
	/** 收到 shutdown 指令时回调（serve.ts 接线：reason 记入日志并触发既有优雅关停）。 */
	onShutdown?: (reason?: string) => void;
	platform?: PlatformId;
}

/** 启动控制通道监听。端点被占用（并发实例）→ throw（调用方按并发冲突处理，不静默吞）。 */
export async function startControlChannel(config: AppConfig, opts: StartControlChannelOptions = {}): Promise<ControlChannel> {
	const endpoint = controlEndpoint(config, opts);
	const platform = opts?.platform ?? platformId();
	const token = ensureToken(config);
	if (platform !== "win32") fs.rmSync(endpoint, { force: true }); // 清理崩溃残留的 stale socket
	const sockets = new Set<net.Socket>();
	const server = net.createServer((socket) => {
		sockets.add(socket);
		socket.once("close", () => sockets.delete(socket));
		socket.setTimeout(CONTROL_TIMEOUT_MS, () => socket.destroy());
		const chunks: Buffer[] = [];
		let bytes = 0;
		const readFrame = (chunk: Buffer): void => {
			const newline = chunk.indexOf(0x0a);
			const end = newline < 0 ? chunk.length : newline;
			bytes += end;
			if (bytes > CONTROL_FRAME_MAX_BYTES) { socket.destroy(); return; }
			if (end) chunks.push(chunk.subarray(0, end));
			if (newline < 0) return;
			socket.off("data", readFrame);
			let parsed: unknown;
			try { parsed = JSON.parse(Buffer.concat(chunks, bytes).toString("utf8")); }
			catch { socket.destroy(); return; }
			if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) { socket.destroy(); return; }
			const msg = parsed as { token?: unknown; cmd?: unknown; reason?: unknown };
			if (msg.cmd !== "shutdown" || (msg.reason !== undefined && typeof msg.reason !== "string")) {
				socket.destroy();
				return;
			}
			if (typeof msg.token !== "string" || !tokenMatches(token, msg.token)) {
				socket.destroy(); // token 不匹配：静默断开（不回错误细节，避免探测面）
				return;
			}
			const reason = msg.reason;
			// 先写回执。若客户端提前断开，已认证的请求也只触发一次。
			const shutdown = (): void => {
				socket.off("close", shutdown);
				socket.off("finish", shutdown);
				socket.destroy();
				log.info("[control] shutdown via control channel", { reason });
				opts.onShutdown?.(reason);
			};
			socket.once("close", shutdown);
			socket.once("finish", shutdown);
			socket.end(`${JSON.stringify({ ok: true })}\n`);
		};
		socket.on("data", readFrame);
		socket.on("error", () => { /* 客户端半途断开：忽略 */ });
	});
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(endpoint, () => resolve());
	});
	return {
		close(): void {
			server.close();
			for (const socket of sockets) socket.destroy();
			if (platform !== "win32") fs.rmSync(endpoint, { force: true });
		},
	};
}

export interface ControlSendResult {
	/** true = 服务已确认关停指令（通道语义：回执即代表服务将走优雅关停）。 */
	ok: boolean;
	detail: string;
}

/** 测试注入缝：net.connect 的替身。 */
type ConnectFn = (endpoint: string, cb: () => void) => net.Socket;

/** 向服务进程下发控制指令（CLI 侧）。服务未运行/token 缺失/超时 → ok:false + 原因。 */
export async function sendControlCommand(
	config: AppConfig,
	cmd: "shutdown",
	opts: { platform?: PlatformId; timeoutMs?: number; reason?: string; connect?: ConnectFn } = {},
): Promise<ControlSendResult> {
	const endpoint = controlEndpoint(config, opts);
	let token: string;
	try {
		token = fs.readFileSync(path.join(config.stateDir, "ctrl-token"), "utf8").trim();
	} catch {
		return { ok: false, detail: "无控制通道凭据（服务未运行或从未启动）" };
	}
	const timeoutMs = opts.timeoutMs ?? CONTROL_TIMEOUT_MS;
	const connect = opts.connect ?? net.connect;
	return await new Promise<ControlSendResult>((resolve) => {
		let settled = false;
		const done = (result: ControlSendResult): void => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			resolve(result);
		};
		const timer = setTimeout(() => {
			socket.destroy();
			done({ ok: false, detail: "控制通道超时" });
		}, timeoutMs);
		let socket: net.Socket;
		try {
			socket = connect(endpoint, () => {
				socket.write(`${JSON.stringify({ token, cmd, reason: opts.reason })}\n`);
			});
		} catch (err) {
			clearTimeout(timer);
			done({ ok: false, detail: `控制通道连接失败: ${readableError(err)}` });
			return;
		}
		let buffer = "";
		socket.on("data", (chunk: Buffer) => {
			buffer += chunk.toString("utf8");
			if (!buffer.includes("\n")) return;
			socket.destroy();
			let reply: { ok?: unknown } | null;
			try { reply = JSON.parse(buffer.slice(0, buffer.indexOf("\n"))) as typeof reply; } catch { reply = null; }
			done(reply?.ok === true
				? { ok: true, detail: "服务已确认关停指令" }
				: { ok: false, detail: "控制通道回执异常（token 不匹配或指令被拒）" });
		});
		socket.on("error", () => {
			done({ ok: false, detail: "控制通道不可达（服务未运行）" });
		});
		socket.on("close", () => {
			done({ ok: false, detail: "控制通道已关闭（无回执）" });
		});
	});
}
