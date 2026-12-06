import path from "node:path";
import { parseJsonRpcMessage, StdioTransport, StreamableHttpTransport, type JsonRpcMessage, type McpTransport, type McpTransportSendOptions, type StdioTransportOptions, type StreamableHttpTransportOptions } from "@earendil-works/pi-mcp";
import { log } from "../src/infra/logger.ts";

/**
 * BRD-008 C（FR-3①/C3）：旧 SSE 传输兼容适配器（02 §4.3①）。
 *
 * 旧协议形态（MCP 2024-11-05 之前的 HTTP+SSE 传输）：GET `{url}/sse` 开事件流，服务端先推
 * `endpoint` 事件（POST 消息端点）；客户端 JSON-RPC 消息 POST 到该端点，服务端响应经 SSE
 * 事件流回流。实现 pi-mcp `McpTransport` 五方法接口（接口小而稳，GATE2 实核），经
 * `createMcpExtension({ createTransport })` 注入——**不动 SDK 内部**（复用原则）。
 *
 * 自包含实现说明：pi-mcp exports map 仅导出 "."/"./oauth"/"./testing"——`TransportEvents`
 * 监听簿记与 `consumeSseStream` 不可深层导入，此处按同语义内联（emitClose 至多一次；
 * SSE 行解析 = 事件按空行分隔、`event:`/`data:` 字段）。
 *
 * fail-closed 面：
 * - endpoint 事件未到达/非法 → start 失败（server 记 init_failed，0 半开连接）；
 * - SSE 事件超 `maxEventBytes`（缺省 1MiB）→ emitError + close；
 * - 非 JSON-RPC 数据事件 → emitError（不静默丢弃）；
 * - `close()` 后 send 拒绝（abort）；
 * - `sseAdapter=false`（缺省）时 server 在 parseServerSpec 即被拒——本适配器只在开关显式
 *   开启后才可能被实例化（C3 降级路径：协议不兼容 → sseAdapter 保持 false + 目录诚实标注）。
 */

const DEFAULT_MAX_EVENT_BYTES = 1024 * 1024;

export interface SseLegacyTransportOptions {
	/** SSE 事件流 URL（服务端在 `endpoint` 事件给出 POST 端点）。 */
	url: string | URL;
	headers?: Record<string, string>;
	fetch?: typeof globalThis.fetch;
	/** 单事件字节上限（缺省 1MiB）。 */
	maxEventBytes?: number;
	/** start() 建流超时（缺省 10s——NFR-2 MCP 启动等待口径）。 */
	startTimeoutMs?: number;
	/** 诊断标签（server 名）。 */
	label?: string;
}

/** 监听簿记（TransportEvents 同语义：emitClose 至多一次；返回退订函数）。 */
class ListenerBookkeeping {
	private readonly messageListeners = new Set<(message: JsonRpcMessage) => void>();
	private readonly errorListeners = new Set<(error: Error) => void>();
	private readonly closeListeners = new Set<() => void>();
	private closeEmitted = false;

	onMessage(listener: (message: JsonRpcMessage) => void): () => void {
		this.messageListeners.add(listener);
		return () => this.messageListeners.delete(listener);
	}

	onError(listener: (error: Error) => void): () => void {
		this.errorListeners.add(listener);
		return () => this.errorListeners.delete(listener);
	}

	onClose(listener: () => void): () => void {
		this.closeListeners.add(listener);
		return () => this.closeListeners.delete(listener);
	}

	protected emitMessage(message: JsonRpcMessage): void {
		for (const listener of [...this.messageListeners]) listener(message);
	}

	protected emitError(error: unknown): void {
		const normalized = error instanceof Error ? error : new Error(String(error));
		for (const listener of [...this.errorListeners]) listener(normalized);
	}

	protected emitClose(): void {
		if (this.closeEmitted) return;
		this.closeEmitted = true;
		for (const listener of [...this.closeListeners]) listener();
	}
}

export class SseLegacyTransport extends ListenerBookkeeping implements McpTransport {
	private readonly options: SseLegacyTransportOptions;
	private readonly abort = new AbortController();
	private endpointUrl: string | undefined;
	private closed = false;
	private started = false;

	constructor(options: SseLegacyTransportOptions) {
		super();
		this.options = options;
	}

	async start(): Promise<void> {
		if (this.started) throw new Error("SSE transport already started");
		this.started = true;
		const doFetch = this.options.fetch ?? globalThis.fetch;
		const startTimeout = AbortSignal.timeout(this.options.startTimeoutMs ?? 10_000);
		const signal = AbortSignal.any([this.abort.signal, startTimeout]);
		const url = String(this.options.url);
		const response = await doFetch(url, {
			method: "GET",
			headers: { accept: "text/event-stream", ...(this.options.headers ?? {}) },
			redirect: "manual",
			signal,
		});
		if (!response.ok) throw new Error(`SSE 事件流建立失败：HTTP ${response.status}（${url}）`);
		if (!response.body) throw new Error("SSE 事件流响应无 body。");
		// 事件流常驻消费（endpoint 事件 → POST 端点；data 事件 → JSON-RPC 消息回流）。
		void this.consumeEventStream(response.body, url).catch((error: unknown) => {
			if (this.closed) return; // close() 触发的流终止不报错
			this.emitError(error instanceof Error ? error : new Error(String(error)));
			this.emitClose();
		});
		// endpoint 事件等待（start 超时内未到达 → 失败）。
		const deadline = Date.now() + (this.options.startTimeoutMs ?? 10_000);
		while (!this.endpointUrl) {
			if (this.abort.signal.aborted) throw new Error("SSE transport closed before endpoint event");
			if (Date.now() > deadline) throw new Error("SSE endpoint 事件未在超时内到达（旧协议握手失败）。");
			await new Promise((resolve) => setTimeout(resolve, 20));
		}
		log.debug("[mcp-sse] endpoint captured", { label: this.options.label, endpoint: this.endpointUrl });
	}

	/** SSE 行解析（事件按空行分隔；event:/data: 字段；超限即错——fail-closed）。 */
	private async consumeEventStream(stream: ReadableStream<Uint8Array>, baseUrl: string): Promise<void> {
		const reader = stream.getReader();
		const decoder = new TextDecoder();
		const maxBytes = this.options.maxEventBytes ?? DEFAULT_MAX_EVENT_BYTES;
		let buffer = "";
		let bytes = 0;
		let eventName: string | undefined;
		let dataLines: string[] = [];
		const dispatch = (): void => {
			if (!dataLines.length && !eventName) return;
			const data = dataLines.join("\n");
			const event = eventName;
			eventName = undefined;
			dataLines = [];
			if (!data) return;
			if (event === "endpoint") {
				this.endpointUrl = new URL(data.trim(), baseUrl).href;
				return;
			}
			if (!this.endpointUrl) return; // endpoint 之前的杂散事件：忽略（协议要求先 endpoint）
			// parseJsonRpcMessage 收已解析值（非 JSON 字符串）——解析失败按 emitError（不静默丢弃）。
			const parsed: unknown = JSON.parse(data);
			const message = parseJsonRpcMessage(parsed);
			this.emitMessage(message);
		};
		try {
			for (;;) {
				const { done, value } = await reader.read();
				if (done) break;
				bytes += value.byteLength;
				if (bytes > maxBytes * 8) throw new Error(`SSE 流累计超过 ${maxBytes * 8} 字节上限。`);
				buffer += decoder.decode(value, { stream: true });
				for (;;) {
					const idx = buffer.indexOf("\n");
					if (idx < 0) {
						if (buffer.length > maxBytes) throw new Error(`SSE 事件超过 ${maxBytes} 字节上限。`);
						break;
					}
					const line = buffer.slice(0, idx).replace(/\r$/, "");
					buffer = buffer.slice(idx + 1);
					if (line === "") {
						dispatch();
						continue;
					}
					if (line.startsWith(":")) continue; // 注释行
					if (line.startsWith("event:")) eventName = line.slice(6).trim();
					else if (line.startsWith("data:")) dataLines.push(line.slice(5).replace(/^ /, ""));
					else if (line.startsWith("id:") || line.startsWith("retry:")) continue; // 断线续传字段：旧适配器不续传（fail-closed 直连）
				}
			}
			dispatch();
			this.emitClose();
		} finally {
			reader.releaseLock();
			void reader.cancel().catch(() => {});
		}
	}

	async send(message: JsonRpcMessage, options?: McpTransportSendOptions): Promise<void> {
		if (this.closed) throw new Error("SSE transport closed");
		if (!this.endpointUrl) throw new Error("SSE transport not started（endpoint 未捕获）");
		options?.signal?.throwIfAborted();
		const doFetch = this.options.fetch ?? globalThis.fetch;
		const response = await doFetch(this.endpointUrl, {
			method: "POST",
			headers: { "content-type": "application/json", ...(this.options.headers ?? {}) },
			body: JSON.stringify(message),
			signal: options?.signal,
		});
		// 旧协议：响应经 SSE 流回流；POST 端点只回 202 Accepted（或 200 空 body）。
		if (!response.ok && response.status !== 202) {
			throw new Error(`SSE 消息端点拒绝：HTTP ${response.status}`);
		}
	}

	async close(): Promise<void> {
		if (this.closed) return;
		this.closed = true;
		this.abort.abort();
		this.emitClose();
	}
}

/** 传输工厂（经 createMcpExtension({ createTransport }) 注入；非 SSE 形态委托 pi-mcp 官方传输）。 */
export function createMcpTransportFactory(options?: { sseMaxEventBytes?: number; sseStartTimeoutMs?: number }): (entry: { name: string; config: Record<string, unknown> }, cwd: string, authProvider: unknown) => McpTransport {
	return (entry, cwd, authProvider) => {
		const config = entry.config as Record<string, unknown>;
		// SSE 旧传输（sseAdapter 条件接受后到达此处）。
		if (config.type === "sse") {
			if (typeof config.url !== "string") throw new Error(`server ${entry.name}：sse 形态需要 url`);
			const headers = (config.headers && typeof config.headers === "object" ? config.headers : undefined) as Record<string, string> | undefined;
			return new SseLegacyTransport({
				url: config.url,
				...(headers ? { headers } : {}),
				maxEventBytes: options?.sseMaxEventBytes,
				startTimeoutMs: options?.sseStartTimeoutMs,
				label: entry.name,
			});
		}
		// Streamable HTTP（B 缺省形态）——官方传输 + authProvider（OAuth 凭据注入点）。
		if (typeof config.url === "string") {
			const httpOptions: StreamableHttpTransportOptions = {
				url: config.url,
				...((config.headers && typeof config.headers === "object" ? config.headers : undefined) as Record<string, string> | undefined ? { headers: config.headers as Record<string, string> } : {}),
				...(authProvider ? { authProvider: authProvider as never } : {}),
			};
			return new StreamableHttpTransport(httpOptions);
		}
		// stdio（B 缺省形态）。
		if (typeof config.command === "string") {
			const stdioOptions: StdioTransportOptions = {
				command: config.command,
				...(Array.isArray(config.args) ? { args: config.args as readonly string[] } : {}),
				...(typeof config.cwd === "string" ? { cwd: path.resolve(cwd, config.cwd) } : {}),
				...(config.env && typeof config.env === "object" ? { env: config.env as Record<string, string> } : {}),
			};
			return new StdioTransport(stdioOptions);
		}
		throw new Error(`server ${entry.name}：无法识别的传输形态（需要 url/command/type=sse）`);
	};
}
