/**
 * MCP 协议适配器（BRD-015 R5，D2 官方 SDK 定案）。
 * 基于官方 `@modelcontextprotocol/sdk`（McpServer + StreamableHTTPServerTransport）在独立端口
 * 挂载 `/mcp` 端点（无状态 JSON 模式）；**仅在 MCP 端口启用时动态懒加载 SDK**（未启用零加载）。
 * 安全护栏由 Gateway 宿主前置把关（恒定时间 Bearer / Origin / 256KiB / 限流 / 审计）——
 * 绝不依赖 SDK 默认无认证行为。
 * 严格白名单能力映射（D4）：仅 CapabilityCatalog 中 MCP 名单内的 skill 注册为 Tool
 * （命名 `skill_<name>`；script 类无参、prompt 类收 instruction ≤16KiB）；每次 tools/call
 * 均经跨协议共享并发槽执行。Prompts 投影（P1，exposePrompts）：prompt 类 skill 的 SKILL.md
 * 正文作为只读模板暴露（不触发 LLM、不暴露其他本地文件）。
 * BRD-021 Phase 1（2026-07-28 前向兼容，宿主层先行——SDK 1.32.2 尚不支持该协议）：逐请求
 * 版本声明门禁（-32022 + supported/requested）、server/discover 宿主直答、现代请求响应注入
 * resultType/ttlMs/cacheScope 缓存提示；legacy（initialize 握手）请求行为逐字节不变。
 */
import { callerEffectiveSkills } from "../callers.ts";
import type { CapabilityCatalog } from "../catalog.ts";
import type { GatewayConcurrency } from "../concurrency.ts";
import type { GatewayProtocolAdapter, GatewayRequestContext } from "./types.ts";

const MAX_INSTRUCTION_CHARS = 16 * 1024;
const MCP_PATH = "/mcp";

// ---- BRD-021 Phase 1（2026-07-28 前向兼容，宿主层先行——SDK 1.32.2 尚不支持该协议）----
const MODERN_PROTOCOL_VERSION = "2026-07-28";
const MCP_VERSION_META_KEY = "io.modelcontextprotocol/protocolVersion";
const MCP_SERVER_INFO_META_KEY = "io.modelcontextprotocol/serverInfo";
/** list 类结果缓存提示 TTL：catalog 每次 resolve 读盘（名单内 skill 更新免重启生效），30s 保持新鲜度承诺。 */
const LIST_TTL_MS = 30_000;

/** 请求的协议版本声明（R1.1）：params._meta[键]（规范主通道）> MCP-Protocol-Version 头（辅）；都缺 = legacy 请求。 */
function declaredProtocolVersionOf(parsedBody: unknown, headerValue: unknown): string | undefined {
	if (parsedBody !== null && typeof parsedBody === "object" && !Array.isArray(parsedBody)) {
		const params = (parsedBody as { params?: unknown }).params;
		if (params !== null && typeof params === "object" && !Array.isArray(params)) {
			const meta = (params as { _meta?: unknown })._meta;
			if (meta !== null && typeof meta === "object" && !Array.isArray(meta)) {
				const v = (meta as Record<string, unknown>)[MCP_VERSION_META_KEY];
				if (typeof v === "string" && v.length > 0) return v;
			}
		}
	}
	return typeof headerValue === "string" && headerValue.trim().length > 0 ? headerValue.trim() : undefined;
}

/** JSON-RPC method 提取（单对象请求；batch 数组/缺 method → undefined——batch 走 legacy 直通）。 */
function methodOf(parsedBody: unknown): string | undefined {
	if (parsedBody !== null && typeof parsedBody === "object" && !Array.isArray(parsedBody)) {
		const m = (parsedBody as { method?: unknown }).method;
		if (typeof m === "string") return m;
	}
	return undefined;
}

/** JSON-RPC notification 判定：对象且无 id 键。 */
function isNotificationBody(parsedBody: unknown): boolean {
	return parsedBody !== null && typeof parsedBody === "object" && !Array.isArray(parsedBody) && !Object.hasOwn(parsedBody, "id");
}

/** 支持列表合成（D2）：现代版本在前 + SDK 导出（升级自动拓宽）。 */
function supportedVersionsOf(sdkList: readonly string[]): string[] {
	return [MODERN_PROTOCOL_VERSION, ...sdkList];
}

/** 现代请求成功结果注入（R1.3）：list 类补 resultType/ttlMs/cacheScope，其余补 resultType；error 原样。导出供单测。 */
export function augmentResultFor2026(method: string, result: Record<string, unknown>): Record<string, unknown> {
	if (method === "tools/list" || method === "prompts/list") {
		return { ...result, resultType: "complete", ttlMs: LIST_TTL_MS, cacheScope: "private" };
	}
	return { ...result, resultType: "complete" };
}

/** SDK + zod 懒加载缓存（未启用 MCP 时这些 import 永不发生——零内存开销）。 */
let sdkPromise: Promise<{
	McpServer: (typeof import("@modelcontextprotocol/sdk/server/mcp.js"))["McpServer"];
	StreamableHTTPServerTransport: (typeof import("@modelcontextprotocol/sdk/server/streamableHttp.js"))["StreamableHTTPServerTransport"];
	McpError: (typeof import("@modelcontextprotocol/sdk/types.js"))["McpError"];
	z: typeof import("zod")["z"];
	SUPPORTED_PROTOCOL_VERSIONS: string[];
	LATEST_PROTOCOL_VERSION: string;
}> | null = null;

/** 测试观测点：SDK 是否已被加载（未启用 MCP 的进程必须保持 false）。 */
export function mcpSdkLoaded(): boolean {
	return sdkPromise !== null;
}

function loadSdk(): ReturnType<typeof loadSdkInternal> {
	if (!sdkPromise) {
		sdkPromise = loadSdkInternal().catch((err) => {
			sdkPromise = null;
			throw err;
		});
	}
	return sdkPromise;
}

async function loadSdkInternal() {
	const [{ McpServer }, { StreamableHTTPServerTransport }, types, { z }] = await Promise.all([
		import("@modelcontextprotocol/sdk/server/mcp.js"),
		import("@modelcontextprotocol/sdk/server/streamableHttp.js"),
		import("@modelcontextprotocol/sdk/types.js"),
		import("zod"),
	]);
	return {
		McpServer, StreamableHTTPServerTransport, McpError: types.McpError, z,
		// BRD-021：协议版本支持列表由 SDK 导出注入——SDK 升级自动拓宽（门禁/discover 应答共用）。
		SUPPORTED_PROTOCOL_VERSIONS: types.SUPPORTED_PROTOCOL_VERSIONS,
		LATEST_PROTOCOL_VERSION: types.LATEST_PROTOCOL_VERSION,
	};
}

export interface McpAdapterOptions {
	/** 暴露名单（协议子集；由 gateway 配置解析） */
	skills: string[];
	catalog: CapabilityCatalog;
	concurrency: GatewayConcurrency;
	/** MCP server 的 version 字段（应用版本） */
	version: string;
	/** P1：将 prompt 类 skill 的 SKILL.md 正文投影为只读 Prompt 模板 */
	exposePrompts: boolean;
}

/** 忙/失败映射：槽满 → JSON-RPC error（-32000）；执行失败 → isError 工具结果（MCP 规范形态）。 */
export function createMcpAdapter(opts: McpAdapterOptions): GatewayProtocolAdapter {
	const respondJson = (ctx: GatewayRequestContext, status: number, payload: unknown): void => {
		if (ctx.res.writableEnded) return;
		ctx.res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
		ctx.res.end(JSON.stringify(payload));
	};

	const adapter: GatewayProtocolAdapter = {
		name: "mcp",
		isPublicRoute: () => false,
		async handle(ctx) {
			if (ctx.pathname !== MCP_PATH) {
				respondJson(ctx, 404, { error: { code: -32601, message: "not found：MCP 端点为 /mcp（另有 GET /healthz）" } });
				return;
			}
			// 在加载 SDK / 构建 McpServer / 读盘前先校验 POST JSON 体，避免坏请求浪费 CPU 与 SD I/O。
			let parsedBody: unknown;
			if (ctx.req.method === "POST") {
				try {
					parsedBody = JSON.parse(ctx.body.toString("utf8"));
				} catch {
					respondJson(ctx, 400, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "JSON 解析失败或非 JSON-RPC 请求" } });
					return;
				}
			}
			const { McpServer, StreamableHTTPServerTransport, McpError, z, SUPPORTED_PROTOCOL_VERSIONS, LATEST_PROTOCOL_VERSION } = await loadSdk();
			ctx.signal.throwIfAborted();
			// BRD-021 R1.1 逐请求版本门禁：声明（_meta 主 / 头辅）不在支持列表 → HTTP 200 JSON-RPC error
			// -32022（data.supported/requested，规范形态，客户端从 supported 择一重试）；notification 声明
			// → 202 空回执吞掉不执行（fail-closed）。声明缺失 = legacy 请求，直通 SDK 不变。
			const declaredVersion = declaredProtocolVersionOf(parsedBody, ctx.req.headers["mcp-protocol-version"]);
			if (declaredVersion !== undefined && declaredVersion !== MODERN_PROTOCOL_VERSION
				&& !SUPPORTED_PROTOCOL_VERSIONS.includes(declaredVersion)) {
				if (isNotificationBody(parsedBody)) {
					if (!ctx.res.writableEnded) { ctx.res.writeHead(202); ctx.res.end(); }
					return;
				}
				respondJson(ctx, 200, {
					jsonrpc: "2.0",
					id: (parsedBody as { id?: unknown } | null)?.id ?? null,
					error: {
						code: -32022,
						message: "Unsupported protocol version",
						data: { supported: supportedVersionsOf(SUPPORTED_PROTOCOL_VERSIONS), requested: declaredVersion },
					},
				});
				return;
			}
			// BRD-021 R1.2：server/discover 宿主直答（仅现代声明请求——legacy 请求打 discover 仍由 SDK 报
			// method not found，不引诱 legacy 客户端用新方法）。通知 → 202。
			const isModern = declaredVersion === MODERN_PROTOCOL_VERSION;
			if (isModern) {
				// SDK 1.32.2 的 transport 对不在自身支持列表的 MCP-Protocol-Version 头直接 400——现代请求统一
				// 把头改写为 SDK 支持的最新版（宿主内部适配；响应不回显版本头，客户端不可见）。req.headers 与
				// rawHeaders 都要写：@hono/node-server 的 Web Request 转换读 rawHeaders 快照而非 req.headers。
				ctx.req.headers["mcp-protocol-version"] = LATEST_PROTOCOL_VERSION;
				const raw = ctx.req.rawHeaders;
				let foundVersionHeader = false;
				for (let i = 0; i + 1 < raw.length; i += 2) {
					if (raw[i]?.toLowerCase() === "mcp-protocol-version") {
						raw[i + 1] = LATEST_PROTOCOL_VERSION;
						foundVersionHeader = true;
					}
				}
				if (!foundVersionHeader) raw.push("mcp-protocol-version", LATEST_PROTOCOL_VERSION);
				if (ctx.req.method === "POST" && methodOf(parsedBody) === "server/discover") {
					if (isNotificationBody(parsedBody)) {
						if (!ctx.res.writableEnded) { ctx.res.writeHead(202); ctx.res.end(); }
						return;
					}
					respondJson(ctx, 200, {
						jsonrpc: "2.0",
						id: (parsedBody as { id?: unknown } | null)?.id ?? null,
						result: {
							supportedVersions: supportedVersionsOf(SUPPORTED_PROTOCOL_VERSIONS),
							capabilities: { tools: {}, ...(opts.exposePrompts ? { prompts: {} } : {}) },
							_meta: { [MCP_SERVER_INFO_META_KEY]: { name: "minipibot", version: opts.version } },
							resultType: "complete",
							ttlMs: LIST_TTL_MS,
							cacheScope: "private",
						},
					});
					return;
				}
			}
			// 无状态模式：每请求一个 McpServer + transport（官方 stateless 形态；注册时即读盘，
			// 名单内 skill 更新免重启生效——BRD-015 R3.1 变更感知）。
			// R7.1 投影：named caller 配置 skills 子集时只注册生效名单（tools/list 与
			// tools/call 同视野——名单外工具 SDK 回 not found，不泄漏存在性）。
			const visibleSkills = callerEffectiveSkills(ctx.caller, opts.skills);
			const server = new McpServer(
				{ name: "minipibot", version: opts.version },
				{ capabilities: { tools: {}, ...(opts.exposePrompts ? { prompts: {} } : {}) } },
			);
			for (const name of visibleSkills) {
				const initial = opts.catalog.resolve(name);
				const kind = initial?.kind;
				// 名单内但本地不可解析（SKILL.md 缺失/脚本漂移）：注册为占位工具，
				// 调用时给清晰错误（tools/list 与 card 仍如实呈现暴露面）。
				const description = opts.catalog.describe(name);
				const inputSchema: Record<string, ReturnType<typeof z.string>> = kind === "prompt" ? { instruction: z.string().max(MAX_INSTRUCTION_CHARS) } : {};
				server.registerTool(`skill_${name}`, { description, inputSchema }, async (args: Record<string, unknown>) => {
					const resolution = opts.catalog.resolve(name);
					if (resolution === null) {
						throw new McpError(-32602, `skill「${name}」在名单内但本地不可解析（SKILL.md 缺失或脚本哈希漂移）`);
					}
					const instruction = resolution.kind === "prompt" ? String((args as { instruction?: unknown })?.instruction ?? "") : "";
					if (resolution.kind === "prompt" && !instruction.trim()) {
						throw new McpError(-32602, `prompt skill「${name}」需要 instruction 参数（≤ ${MAX_INSTRUCTION_CHARS} 字符）`);
					}
					if (ctx.signal.aborted) {
						throw new McpError(-32000, "server busy：请求已中止");
					}
					// 跨协议共享并发槽（与 A2A 同一护栏；槽满立即拒绝）。
					if (!opts.concurrency.tryAcquire()) {
						throw new McpError(-32000, "server busy：另一 Gateway 任务正在执行（跨协议共享并发槽），请稍后重试");
					}
					ctx.capability = `tools/call:skill_${name}`;
					const execPromise = opts.catalog.execute(name, resolution, instruction, ctx.signal);
					void execPromise.then(() => {}, () => {}).finally(() => { opts.concurrency.release(); });
					try {
						const abortWait = new Promise<never>((_, reject) => {
							if (ctx.signal.aborted) { reject(new Error("aborted")); return; }
							ctx.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
						});
						const text = await Promise.race([execPromise, abortWait]);
						return { content: [{ type: "text" as const, text: text.slice(0, 20_000) }], isError: false };
					} catch (error) {
						if (ctx.signal.aborted) throw new McpError(-32000, "server busy：请求超时或连接中断");
						return {
							content: [{ type: "text" as const, text: `skill 执行失败：${String((error as { message?: unknown })?.message ?? error).slice(0, 500)}` }],
							isError: true,
						};
					}
				});
				// P1 Prompts 投影：prompt 类 skill 的 SKILL.md 正文作为只读模板（不触发 LLM）。
				if (opts.exposePrompts && initial?.kind === "prompt") {
					const body = initial.body ?? "";
					server.registerPrompt(
						`skill_${name}`,
						{ description: `${description}（只读模板）` },
						async () => ({
							messages: [{ role: "user" as const, content: { type: "text" as const, text: body.slice(0, MAX_INSTRUCTION_CHARS) } }],
						}),
					);
				}
			}
			const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
			ctx.res.once("close", () => {
				void transport.close().catch(() => undefined);
			});
			// BRD-021 R1.3：现代请求成功响应注入缓存提示——实例级 send 包装（Protocol 层唯一出站口；
			// enableJsonResponse 的 JSON 序列化在其下游，注入先于序列化）。error 响应与通知原样透传。
			if (isModern && ctx.req.method === "POST" && parsedBody !== null && typeof parsedBody === "object"
				&& !Array.isArray(parsedBody) && Object.hasOwn(parsedBody, "id") && methodOf(parsedBody) !== undefined) {
				const requestShape = { id: (parsedBody as { id: unknown }).id, method: methodOf(parsedBody) as string };
				const originalSend = transport.send.bind(transport);
				transport.send = async (message: unknown, sendOptions?: unknown): Promise<void> => {
					if (message !== null && typeof message === "object" && (message as { id?: unknown }).id === requestShape.id
						&& (message as { result?: unknown }).result !== null && typeof (message as { result?: unknown }).result === "object") {
						const m = message as Record<string, unknown>;
						message = { ...m, result: augmentResultFor2026(requestShape.method, m.result as Record<string, unknown>) };
					}
					return (originalSend as (msg: unknown, opts?: unknown) => Promise<void>)(message, sendOptions);
				};
			}
			try {
				await server.connect(transport);
				ctx.signal.throwIfAborted();
				await transport.handleRequest(ctx.req, ctx.res, parsedBody);
			} finally {
				await transport.close().catch(() => undefined);
				await server.close().catch(() => undefined);
			}
		},
	};
	return adapter;
}
