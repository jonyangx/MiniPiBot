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
 */
import type { CapabilityCatalog } from "../catalog.ts";
import type { GatewayConcurrency } from "../concurrency.ts";
import type { GatewayProtocolAdapter, GatewayRequestContext } from "./types.ts";

const MAX_INSTRUCTION_CHARS = 16 * 1024;
const MCP_PATH = "/mcp";

/** SDK + zod 懒加载缓存（未启用 MCP 时这些 import 永不发生——零内存开销）。 */
let sdkPromise: Promise<{
	McpServer: (typeof import("@modelcontextprotocol/sdk/server/mcp.js"))["McpServer"];
	StreamableHTTPServerTransport: (typeof import("@modelcontextprotocol/sdk/server/streamableHttp.js"))["StreamableHTTPServerTransport"];
	McpError: (typeof import("@modelcontextprotocol/sdk/types.js"))["McpError"];
	z: typeof import("zod")["z"];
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
	const [{ McpServer }, { StreamableHTTPServerTransport }, { McpError }, { z }] = await Promise.all([
		import("@modelcontextprotocol/sdk/server/mcp.js"),
		import("@modelcontextprotocol/sdk/server/streamableHttp.js"),
		import("@modelcontextprotocol/sdk/types.js"),
		import("zod"),
	]);
	return { McpServer, StreamableHTTPServerTransport, McpError, z };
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
			const { McpServer, StreamableHTTPServerTransport, McpError, z } = await loadSdk();
			// 无状态模式：每请求一个 McpServer + transport（官方 stateless 形态；注册时即读盘，
			// 名单内 skill 更新免重启生效——BRD-015 R3.1 变更感知）。
			const server = new McpServer(
				{ name: "minipibot", version: opts.version },
				{ capabilities: { tools: {}, ...(opts.exposePrompts ? { prompts: {} } : {}) } },
			);
			for (const name of opts.skills) {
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
			ctx.res.on("close", () => {
				void transport.close().catch(() => undefined);
			});
			await server.connect(transport);
			try {
				await transport.handleRequest(ctx.req, ctx.res, parsedBody);
			} finally {
				await transport.close().catch(() => undefined);
				await server.close().catch(() => undefined);
			}
		},
	};
	return adapter;
}
