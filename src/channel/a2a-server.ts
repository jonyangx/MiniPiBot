/**
 * A2A 0.3 入站 server：其他 agent 经 A2A 协议（JSON-RPC over HTTP）调用 MiniPiBot。
 * 可调用范围**严格限定在配置的 skill 名单**（MINIPIBOT_A2A_SKILLS）——不在名单的 skill 一律拒绝；
 * skill 执行分两类：
 *   - script skill（已采纳固定脚本 script.sh，哈希校验）：宿主 runShellScript 全套护栏执行（无参固定动作）；
 *   - prompt skill（SKILL.md 正文）：一次性无工具 LLM 会话（createOneShotAsk 同款信任模型——无 bash/无 memory），
 *     A2A 消息文本作为用户指令。
 * 协议（与 tools/agent-calls.ts 客户端对称）：
 *   - GET /.well-known/agent-card.json 与 /.well-known/agent.json → agent card（两个路径同卡，0.3/0.2 探测兼容）；
 *   - POST（任意路径）→ JSON-RPC：message/send（同步执行，返回终态 Task）、tasks/get（最近任务查询）；
 *   - 认证：MINIPIBOT_A2A_SERVER_TOKEN 非空时要求 Authorization: Bearer；非 loopback 绑定强制 token（fail-closed）。
 * 并发：同时只执行一个 A2A 任务（Pi 低资源保护），第二个请求回 JSON-RPC error（busy）。
 */
import { randomUUID } from "node:crypto";
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { resolveExecutableSkillScript, stripFrontmatter } from "../chat/skill-reflection.ts";
import type { AppConfig } from "../config/config.ts";
import { log } from "../infra/logger.ts";

/** A2A skill 名约定（与 skill-reflection 的 SKILL_NAME_RE 一致）。 */
const SKILL_NAME_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
/** 消息文本协议：`skill <name> <指令>`——name 必须在暴露名单内。 */
const SKILL_MSG_RE = /^skill\s+([a-z0-9-]+)\s*([\s\S]*)$/;
const MAX_BODY_BYTES = 256 * 1024;
const MAX_TASK_HISTORY = 64;
const TASK_TTL_MS = 60 * 60 * 1000;
const MAX_SKILL_MD_CHARS = 16 * 1024;
const MAX_REPLY_CHARS = 20_000;

export interface A2aSkillResolution {
	kind: "script" | "prompt";
	/** kind=script：固定脚本全文（已过哈希校验） */
	script?: string;
	/** kind=prompt：SKILL.md 正文（剥 frontmatter） */
	body?: string;
}

/** skill 解析层（读盘：skills/<name>/SKILL.md + 采纳哈希），生产实现 createFileSkillResolver。 */
export type SkillResolver = (name: string) => A2aSkillResolution | null;

/** skill 执行层（生产：runShellScript / createOneShotAsk；测试注入 fake）。 */
export interface A2aExecutors {
	runScript: (skillName: string, script: string) => Promise<string>;
	runPrompt: (skillName: string, body: string, instruction: string) => Promise<string>;
}

export interface A2aServerOptions {
	port: number;
	bind: string;
	token: string;
	/** 暴露的 skill 名单（调用范围）；空名单 = server 启动但全部拒绝（引导 card 为空） */
	skills: string[];
	/** AgentSkill 描述来源（name → description；生产从 SKILL.md frontmatter/body 摘取） */
	skillDescriptions: Record<string, string>;
	resolveSkill: SkillResolver;
	executors: A2aExecutors;
	/** agent card 的 version 字段（应用版本） */
	version: string;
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

const loopback = (host: string): boolean =>
	host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]";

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

/**
 * 生产 skill 解析器：先读已采纳/已固化固定脚本（resolveExecutableSkillScript 含 sha256 哈希校验，
 * 内容漂移即 null——回落 prompt 形态），否则读 SKILL.md 正文（剥 frontmatter）。
 */
export function createFileSkillResolver(config: AppConfig): SkillResolver {
	return (name) => {
		if (!SKILL_NAME_RE.test(name)) return null;
		const script = resolveExecutableSkillScript(config, name);
		if (script !== null) return { kind: "script", script };
		try {
			const raw = fs.readFileSync(path.join(config.stateDir, "skills", name, "SKILL.md"), "utf8").trim();
			const body = stripFrontmatter(raw).slice(0, MAX_SKILL_MD_CHARS);
			if (body) return { kind: "prompt", body };
		} catch { /* 文件缺失：null */ }
		return null;
	};
}

/** 生产 skill 描述（agent card 用）：frontmatter description 字段，否则正文首行截断。 */
export function fileSkillDescription(config: AppConfig, name: string): string {
	try {
		const raw = fs.readFileSync(path.join(config.stateDir, "skills", name, "SKILL.md"), "utf8").trim();
		const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(raw);
		const desc = fm?.[1]?.split("\n").find((l) => l.startsWith("description:"))?.slice(12).trim();
		if (desc) return desc.slice(0, 200);
		const firstLine = stripFrontmatter(raw).split("\n").find((l) => l.trim()) ?? "";
		return firstLine.trim().slice(0, 200);
	} catch {
		return `skill ${name}`;
	}
}

export function createA2aServer(opts: A2aServerOptions): {
	start(): Promise<{ port: number; close(): Promise<void> }>;
} {
	// fail-closed：非 loopback 绑定必须配 token（暴露面不能裸奔）。
	if (!loopback(opts.bind) && !opts.token) {
		return {
			start: () => Promise.reject(new Error(
				`A2A server 绑定 ${opts.bind}（非 loopback）必须配置 MINIPIBOT_A2A_SERVER_TOKEN（Bearer 认证）`,
			)),
		};
	}

	const skills = opts.skills.filter((n) => SKILL_NAME_RE.test(n));
	const tasks = new Map<string, TaskRecord>();
	let busy = false;

	const pruneTasks = (): void => {
		const nowMs = Date.now();
		for (const [id, rec] of tasks) {
			if (rec.expiresAt <= nowMs) tasks.delete(id);
		}
	};

	const agentCard = (endpoint: string) => ({
		name: "minipibot",
		description: "MiniPiBot A2A server. Only the skills listed here are callable. Send message text as: 'skill <name> <instruction>'. Script skills run their fixed script (no arguments); prompt skills answer the instruction with a one-shot no-tools LLM turn.",
		url: endpoint,
		version: opts.version,
		capabilities: { streaming: false, pushNotifications: false, stateTransitionHistory: false },
		defaultInputModes: ["text"],
		defaultOutputModes: ["text"],
		skills: skills.map((id) => ({
			id,
			name: id,
			description: opts.skillDescriptions[id] ?? `skill ${id}`,
			inputModes: ["text"],
			outputModes: ["text"],
			tags: ["minipibot"],
		})),
	});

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

	/** message/send 主体：skill 白名单 → 分流执行 → 终态 Task。 */
	const handleSend = async (rpcId: string | number | null, message: unknown): Promise<{ http: number; body: string }> => {
		const text = typeof message === "object" && message !== null
			? String((message as { parts?: unknown }).parts && Array.isArray((message as { parts: unknown[] }).parts)
				? ((message as { parts: Array<{ kind?: string; text?: unknown }> }).parts.find((p) => p?.kind === "text" && typeof p.text === "string")?.text ?? "")
				: "")
			: "";
		const match = SKILL_MSG_RE.exec(text.trim());
		if (!match) {
			return { http: 200, body: rpcError(rpcId, -32602,
				`消息文本须为 'skill <name> <指令>'（name 限 agent card skills 列表）；当前暴露：${skills.join(", ") || "（空）"}`) };
		}
		const name = match[1] ?? "";
		const instruction = (match[2] ?? "").trim();
		if (!skills.includes(name)) {
			return { http: 200, body: rpcError(rpcId, -32602,
				`skill「${name}」不在 A2A 暴露名单（MINIPIBOT_A2A_SKILLS）；可调用：${skills.join(", ") || "（空）"}`) };
		}
		const resolution = opts.resolveSkill(name);
		if (resolution === null) {
			return { http: 200, body: rpcError(rpcId, -32602,
				`skill「${name}」在名单内但本地不可解析（SKILL.md 缺失或脚本哈希漂移且无正文）`) };
		}
		if (busy) {
			return { http: 200, body: rpcError(rpcId, -32000, "server busy：另一 A2A 任务正在执行（单并发），请稍后重试") };
		}
		busy = true;
		const taskId = randomUUID();
		const contextId = randomUUID();
		try {
			let reply: string;
			if (resolution.kind === "script") {
				reply = await opts.executors.runScript(name, resolution.script ?? "");
			} else {
				if (!instruction) {
					return { http: 200, body: rpcError(rpcId, -32602,
						`prompt skill「${name}」需要指令：'skill ${name} <指令>'（固定脚本 skill 才可省略指令）`) };
				}
				reply = await opts.executors.runPrompt(name, resolution.body ?? "", instruction);
			}
			log.info("[a2a] skill task completed", { skill: name, kind: resolution.kind, taskId });
			return { http: 200, body: JSON.stringify({ jsonrpc: "2.0", id: rpcId, result: saveTask(taskId, contextId, "completed", reply) }) };
		} catch (error) {
			const message = (error as Error).message ?? String(error);
			log.error("[a2a] skill task failed:", { skill: name, taskId, message: message.slice(0, 200) });
			return { http: 200, body: JSON.stringify({ jsonrpc: "2.0", id: rpcId, result: saveTask(taskId, contextId, "failed", `skill 执行失败：${message.slice(0, 500)}`) }) };
		} finally {
			busy = false;
		}
	};

	const server = http.createServer((req, res) => {
		const url = (req.url ?? "/").split("?")[0] ?? "/";
		// agent card：两个 well-known 路径同卡（0.3 agent-card.json / 0.2 agent.json——客户端探测两路径）。
		if (req.method === "GET" && (url === "/.well-known/agent-card.json" || url === "/.well-known/agent.json")) {
			const endpoint = `http://${req.headers.host ?? `${opts.bind}:${opts.port}`}`;
			const card = agentCard(endpoint);
			res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
			res.end(JSON.stringify(card));
			return;
		}
		if (req.method !== "POST") {
			res.writeHead(405, { "content-type": "application/json" });
			res.end(rpcError(null, -32601, "仅支持 POST（JSON-RPC message/send / tasks/get）与 GET agent card"));
			return;
		}
		// 认证：token 配置后必须 Bearer 匹配（card 探测 GET 免认证——公开元数据）。
		if (opts.token && req.headers.authorization !== `Bearer ${opts.token}`) {
			res.writeHead(401, { "content-type": "application/json", "www-authenticate": "Bearer" });
			res.end(rpcError(null, -32001, "unauthorized：缺少或错误的 Bearer token（MINIPIBOT_A2A_SERVER_TOKEN）"));
			return;
		}
		const chunks: Buffer[] = [];
		let size = 0;
		let aborted = false;
		req.on("data", (chunk: Buffer) => {
			size += chunk.length;
			if (size > MAX_BODY_BYTES) {
				aborted = true;
				res.writeHead(413, { "content-type": "application/json" });
				res.end(rpcError(null, -32602, `请求体超过上限 ${MAX_BODY_BYTES} 字节`));
				req.destroy();
				return;
			}
			chunks.push(chunk);
		});
		req.on("error", () => { aborted = true; });
		req.on("end", async () => {
			if (aborted || res.writableEnded) return;
			let rpc: { id?: unknown; method?: unknown; params?: unknown };
			try {
				rpc = JSON.parse(Buffer.concat(chunks).toString("utf8")) as typeof rpc;
				if (!rpc || typeof rpc !== "object" || typeof rpc.method !== "string") throw new Error("not a request");
			} catch {
				res.writeHead(400, { "content-type": "application/json" });
				res.end(rpcError(null, -32700, "JSON 解析失败或非 JSON-RPC 请求"));
				return;
			}
			const rpcId = (typeof rpc.id === "string" || typeof rpc.id === "number") ? rpc.id : null;
			const method: string = rpc.method;
			const params = (typeof rpc.params === "object" && rpc.params !== null ? rpc.params : {}) as Record<string, unknown>;
			try {
				if (method === "message/send") {
					const { http: status, body } = await handleSend(rpcId, params.message);
					res.writeHead(status, { "content-type": "application/json" });
					res.end(body);
				} else if (method === "tasks/get") {
					const id = typeof params.id === "string" ? params.id : "";
					const rec = tasks.get(id);
					if (!rec) {
						res.writeHead(200, { "content-type": "application/json" });
						res.end(rpcError(rpcId, -32602, `未知任务 id（仅保留最近 ${MAX_TASK_HISTORY} 个、1 小时内）`));
					} else {
						res.writeHead(200, { "content-type": "application/json" });
						res.end(JSON.stringify({ jsonrpc: "2.0", id: rpcId, result: rec.task }));
					}
				} else {
					res.writeHead(200, { "content-type": "application/json" });
					res.end(rpcError(rpcId, -32601, `method not found: ${method}（支持 message/send、tasks/get）`));
				}
			} catch (error) {
				log.error("[a2a] handler error:", (error as Error).message);
				if (!res.writableEnded) {
					res.writeHead(500, { "content-type": "application/json" });
					res.end(rpcError(rpcId, -32603, `internal: ${(error as Error).message.slice(0, 200)}`));
				}
			}
		});
	});

	return {
		start: () => new Promise((resolve, reject) => {
			server.once("error", reject);
			server.listen(opts.port, opts.bind, () => {
				const port = (server.address() as { port: number } | null)?.port ?? opts.port;
				log.info("[a2a] server listening", { bind: opts.bind, port, skills: skills.length, auth: opts.token ? "bearer" : "none" });
				resolve({
					port,
					close: () => new Promise((done) => {
						server.close(() => done());
						// 长连接的 keep-alive socket 关停兜底：销毁现存连接避免 close() 悬挂。
						server.closeAllConnections?.();
					}),
				});
			});
		}),
	};
}
