/**
 * A2A 0.3 协议适配器（BRD-015 R4，自 src/channel/a2a-server.ts 迁移——路由/错误码/消息格式
 * 100% 兼容，存量部署零破坏）。协议层只负责 AgentCard 构造、JSON-RPC message/send & tasks/get
 * 编解码、64 条/1h LRU 任务表；HTTP 监听/认证/限流/Origin/并发槽全部由 Gateway 宿主提供。
 * 协议（与 tools/agent-calls.ts 客户端对称）：
 *   - GET /.well-known/agent-card.json 与 /.well-known/agent.json → agent card（两路径同卡，免认证）；
 *   - POST（任意路径，含 /a2a）→ JSON-RPC：message/send（同步执行，返回终态 Task）、tasks/get；
 *   - 消息文本 `skill <name> <指令>`——name 必须在 CapabilityCatalog 暴露名单内。
 * 并发：执行类请求经跨协议共享并发槽（GatewayConcurrency），槽满回 -32000 busy。
 */
import { randomUUID } from "node:crypto";
import { callerEffectiveSkills } from "../callers.ts";
import type { CapabilityCatalog } from "../catalog.ts";
import type { GatewayConcurrency } from "../concurrency.ts";
import type { GatewayProtocolAdapter, GatewayRequestContext } from "./types.ts";

/** 消息文本协议：`skill <name> <指令>`——name 必须在暴露名单内。 */
const SKILL_MSG_RE = /^skill\s+([a-z0-9-]+)\s*([\s\S]*)$/;
const MAX_TASK_HISTORY = 64;
const TASK_TTL_MS = 60 * 60 * 1000;
const MAX_REPLY_CHARS = 20_000;
const MAX_INSTRUCTION_CHARS = 16 * 1024;
const SAFE_HOST_RE = /^(?:[a-z0-9.-]+|\[[0-9a-f:]+\])(?::\d{1,5})?$/i;

/** host:port 格式化（无括号 IPv6 地址自动补方括号，确保可解析为合法 URL）。 */
function formatHostPort(bind: string, port: number): string {
	const host = bind.includes(":") && !bind.startsWith("[") ? `[${bind}]` : bind;
	return `${host}:${port}`;
}

/** 从 X-Forwarded-Proto 解析协议（仅认严格 http/https，防伪造任意 scheme）。 */
function forwardedProto(raw: string | string[] | undefined): "http" | "https" | undefined {
	const first = (Array.isArray(raw) ? raw[0] : raw)?.split(",")[0]?.trim().toLowerCase();
	return first === "https" || first === "http" ? first : undefined;
}

export interface A2aAdapterOptions {
	/** 暴露名单（协议子集；由 gateway 配置解析） */
	skills: string[];
	catalog: CapabilityCatalog;
	concurrency: GatewayConcurrency;
	/** agent card 的 version 字段（应用版本） */
	version: string;
	/** agent card url 回退（host 头缺失时用 bind:port 拼接） */
	bind: string;
	port: number;
	/** 可选：显式对外公网/反代 URL（如 https://bot.example.com）；配置后 agent card url 固定返回该值 */
	publicUrl?: string;
}

interface A2aTask {
	jsonrpc: "2.0";
	id: string | number | null;
	result: {
		kind: "task";
		id: string;
		contextId: string;
		status: { state: "completed" | "failed"; message?: unknown };
		artifacts?: unknown[];
		metadata?: Record<string, unknown>;
	};
}

interface TaskRecord {
	task: A2aTask["result"];
	expiresAt: number;
}

/** JSON-RPC error body（HTTP 状态码由调用方定）。 */
const rpcError = (id: string | number | null, code: number, message: string) =>
	JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } });

const textPart = (text: string): { kind: "text"; text: string } => ({ kind: "text", text: text.slice(0, MAX_REPLY_CHARS) });

const agentMessage = (text: string): { kind: "message"; role: "agent"; messageId: string; parts: ReturnType<typeof textPart>[] } => ({
	kind: "message",
	role: "agent",
	messageId: randomUUID(),
	parts: [textPart(text)],
});

const respondJson = (ctx: GatewayRequestContext, status: number, body: string): void => {
	if (ctx.res.destroyed || ctx.res.writableEnded || ctx.res.headersSent) return;
	ctx.res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
	ctx.res.end(body);
};

export function createA2aAdapter(opts: A2aAdapterOptions): GatewayProtocolAdapter {
	const skills = opts.skills;
	const catalog = opts.catalog;
	const tasks = new Map<string, TaskRecord>();

	const pruneTasks = (): void => {
		const nowMs = Date.now();
		for (const [id, rec] of tasks) {
			if (rec.expiresAt <= nowMs) tasks.delete(id);
		}
	};

	/** agent card 按 caller 投影（R7.1）：named caller 配置 skills 子集时只列生效名单；匿名/公共 token 看协议全名单。 */
	const agentCard = (endpoint: string, caller: GatewayRequestContext["caller"]) => {
		const visible = callerEffectiveSkills(caller, skills);
		return {
			name: "minipibot",
			description: "MiniPiBot A2A server. Only the skills listed here are callable. Send message text as: 'skill <name> <instruction>'. Script skills run their fixed script (no arguments); prompt skills answer the instruction with a one-shot no-tools LLM turn.",
			url: endpoint,
			version: opts.version,
			capabilities: { streaming: false, pushNotifications: false, stateTransitionHistory: false },
			defaultInputModes: ["text"],
			defaultOutputModes: ["text"],
			skills: visible.map((id) => ({
				id,
				name: id,
				description: catalog.describe(id),
				inputModes: ["text"],
				outputModes: ["text"],
				tags: ["minipibot"],
			})),
		};
	};

	const saveTask = (id: string, contextId: string, state: "completed" | "failed", text: string): A2aTask["result"] => {
		const task: A2aTask["result"] = {
			kind: "task",
			id,
			contextId,
			status: { state, message: agentMessage(text) },
		};
		pruneTasks();
		tasks.set(id, { task, expiresAt: Date.now() + TASK_TTL_MS });
		while (tasks.size > MAX_TASK_HISTORY) {
			const oldest = tasks.keys().next().value;
			if (oldest === undefined) break;
			tasks.delete(oldest);
		}
		return task;
	};

	/** message/send 主体：skill 白名单（按 caller 投影）→ 占并发槽 → 分流执行 → 终态 Task。 */
	const handleSend = async (ctx: GatewayRequestContext, rpcId: string | number | null, message: unknown): Promise<void> => {
		// R7.1 投影：named caller 的生效名单（越权与名单外同路径拒绝，文案只回显生效名单）。
		const allowed = callerEffectiveSkills(ctx.caller, skills);
		const text = typeof message === "object" && message !== null
			? String((message as { parts?: unknown }).parts && Array.isArray((message as { parts: unknown[] }).parts)
				? ((message as { parts: Array<{ kind?: string; text?: unknown }> }).parts.find((p) => p?.kind === "text" && typeof p.text === "string")?.text ?? "")
				: "")
			: "";
		const match = SKILL_MSG_RE.exec(text.trim());
		if (!match) {
			respondJson(ctx, 200, rpcError(rpcId, -32602,
				`消息文本须为 'skill <name> <指令>'（name 限 agent card skills 列表）；当前暴露：${allowed.join(", ") || "（空）"}`));
			return;
		}
		const name = match[1] ?? "";
		const instruction = (match[2] ?? "").trim();
		if (!allowed.includes(name)) {
			respondJson(ctx, 200, rpcError(rpcId, -32602,
				`skill「${name}」不在 A2A 暴露名单（MINIPIBOT_A2A_SKILLS）；可调用：${allowed.join(", ") || "（空）"}`));
			return;
		}
		const resolution = catalog.resolve(name);
		if (resolution === null) {
			respondJson(ctx, 200, rpcError(rpcId, -32602,
				`skill「${name}」在名单内但本地不可解析（SKILL.md 缺失或脚本哈希漂移且无正文）`));
			return;
		}
		if (!instruction && resolution.kind === "prompt") {
			respondJson(ctx, 200, rpcError(rpcId, -32602,
				`prompt skill「${name}」需要指令：'skill ${name} <指令>'（固定脚本 skill 才可省略指令）`));
			return;
		}
		if (instruction.length > MAX_INSTRUCTION_CHARS) {
			respondJson(ctx, 200, rpcError(rpcId, -32602,
				`指令长度超上限（${instruction.length} > ${MAX_INSTRUCTION_CHARS} 字符）`));
			return;
		}
		if (ctx.signal.aborted) {
			respondJson(ctx, 200, rpcError(rpcId, -32000, "server busy：请求已中止"));
			return;
		}
		// 跨协议共享并发槽：槽满立即拒绝（Pi 低资源保护；另一请求可能是 MCP 打入的）。
		if (!opts.concurrency.tryAcquire()) {
			respondJson(ctx, 200, rpcError(rpcId, -32000, "server busy：另一 Gateway 任务正在执行（跨协议共享并发槽），请稍后重试"));
			return;
		}
		const taskId = randomUUID();
		const contextId = randomUUID();
		ctx.capability = `message/send:${name}`;
		// abort 信号透传至底层执行；并发槽仅在底层执行真正 settle 后释放（防断连提前释槽引发僵尸并发）。
		const execPromise = catalog.execute(name, resolution, instruction, ctx.signal);
		void execPromise.then(() => {}, () => {}).finally(() => { opts.concurrency.release(); });
		try {
			const abortWait = new Promise<never>((_, reject) => {
				if (ctx.signal.aborted) { reject(new Error("aborted")); return; }
				ctx.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
			});
			const reply = await Promise.race([execPromise, abortWait]);
			respondJson(ctx, 200, JSON.stringify({ jsonrpc: "2.0", id: rpcId, result: saveTask(taskId, contextId, "completed", reply) }));
		} catch (error) {
			if (ctx.signal.aborted) {
				respondJson(ctx, 200, rpcError(rpcId, -32000, "server busy：请求超时或连接中断，执行未完成"));
				return;
			}
			const message = String((error as { message?: unknown })?.message ?? error);
			respondJson(ctx, 200, JSON.stringify({ jsonrpc: "2.0", id: rpcId, result: saveTask(taskId, contextId, "failed", `skill 执行失败：${message.slice(0, 500)}`) }));
		}
	};

	const adapter: GatewayProtocolAdapter = {
		name: "a2a",
		isPublicRoute: (method, pathname) =>
			method === "GET" && (pathname === "/.well-known/agent-card.json" || pathname === "/.well-known/agent.json"),
		async handle(ctx) {
			const url = ctx.pathname;
			// agent card：两个 well-known 路径同卡（0.3 agent-card.json / 0.2 agent.json——客户端探测两路径）。
			if (ctx.req.method === "GET" && (url === "/.well-known/agent-card.json" || url === "/.well-known/agent.json")) {
				const endpoint = opts.publicUrl || (() => {
					const rawHost = ctx.req.headers.host?.trim();
					const safeHost = rawHost && SAFE_HOST_RE.test(rawHost) ? rawHost : formatHostPort(opts.bind, opts.port);
					const proto = forwardedProto(ctx.req.headers["x-forwarded-proto"]) ?? "http";
					return `${proto}://${safeHost}`;
				})();
				respondJson(ctx, 200, JSON.stringify(agentCard(endpoint, ctx.caller)));
				return;
			}
			if (ctx.req.method !== "POST") {
				respondJson(ctx, 405, rpcError(null, -32601, "仅支持 POST（JSON-RPC message/send / tasks/get）与 GET agent card"));
				return;
			}
			let rpc: { id?: unknown; method?: unknown; params?: unknown };
			try {
				rpc = JSON.parse(ctx.body.toString("utf8")) as typeof rpc;
				if (!rpc || typeof rpc !== "object" || typeof rpc.method !== "string") throw new Error("not a request");
			} catch {
				respondJson(ctx, 400, rpcError(null, -32700, "JSON 解析失败或非 JSON-RPC 请求"));
				return;
			}
			const rpcId = (typeof rpc.id === "string" || typeof rpc.id === "number") ? rpc.id : null;
			const method: string = rpc.method;
			const params = (typeof rpc.params === "object" && rpc.params !== null ? rpc.params : {}) as Record<string, unknown>;
			ctx.capability = method;
			if (method === "message/send") {
				await handleSend(ctx, rpcId, params.message);
			} else if (method === "tasks/get") {
				const id = typeof params.id === "string" ? params.id : "";
				const rec = tasks.get(id);
				if (!rec || rec.expiresAt <= Date.now()) {
					if (rec) tasks.delete(id);
					respondJson(ctx, 200, rpcError(rpcId, -32602, `未知任务 id（仅保留最近 ${MAX_TASK_HISTORY} 个、1 小时内）`));
				} else {
					respondJson(ctx, 200, JSON.stringify({ jsonrpc: "2.0", id: rpcId, result: rec.task }));
				}
			} else {
				respondJson(ctx, 200, rpcError(rpcId, -32601, `method not found: ${method}（支持 message/send、tasks/get）`));
			}
		},
	};
	return adapter;
}
