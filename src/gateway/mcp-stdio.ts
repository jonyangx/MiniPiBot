/**
 * 本机 stdio ↔ loopback MCP HTTP 转发薄壳（BRD-015 R5.4，D3 定案）。
 * `minipibot gateway mcp-stdio`——供 Claude Desktop / Cursor 等只支持 stdio 的 MCP 客户端拉起。
 * **架构硬约束**：绝不加载 Pi SDK 或创建第二个 ModelRuntime——本模块是纯协议转发层
 * （stdin 逐行 JSON-RPC → http://127.0.0.1:<mcpPort>/mcp → stdout），复用常驻服务的
 * 并发槽与审计日志，守住单进程内存预算。常驻服务/MCP 端口未启动时返回清晰的 JSON-RPC error。
 * 依赖仅 node 内置（零第三方 import——包括 pi 自身模块也不引，保证进程最小化）。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const FORWARD_TIMEOUT_MS = 30 * 60 * 1000; // prompt skill 一次 LLM 会话可能较慢；兜底上限防永久悬挂

/** 从 JSON-RPC 响应行提取协商后的协议版本（initialize 的 result.protocolVersion；非响应/无字段 → null）。 */
export function negotiatedVersionFrom(text: string): string | null {
	try {
		const parsed = JSON.parse(text) as { result?: { protocolVersion?: unknown } } | null;
		const v = parsed?.result?.protocolVersion;
		return typeof v === "string" && v.length > 0 ? v : null;
	} catch {
		return null;
	}
}

interface BridgeConfig { host: string; port: number; token: string }

/** 读取 dotenv 文件（KEY=VALUE，引号与行内注释；与 config.ts 口径一致的最小子集）。 */
function readEnvFileAt(p: string): Record<string, string> {
	const out: Record<string, string> = {};
	try {
		if (!fs.existsSync(p)) return out;
		for (const line of fs.readFileSync(p, "utf8").split("\n")) {
			const trimmed = line.trim();
			if (!trimmed || trimmed.startsWith("#")) continue;
			const eq = trimmed.indexOf("=");
			if (eq <= 0) continue;
			let value = trimmed.slice(eq + 1).trim();
			if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1);
			out[trimmed.slice(0, eq).trim()] = value;
		}
	} catch { /* 读取失败按空处理 */ }
	return out;
}

/** 桥接配置：真实环境变量 > <stateDir>/.env > config.json gateway 段。 */
export function resolveBridgeConfig(argv: string[]): BridgeConfig {
	const env = (name: string): string | undefined => {
		const v = process.env[name];
		return v === undefined || v === "" ? undefined : v;
	};
	const stateDir = path.resolve(env("MINIPIBOT_STATE_DIR") ?? path.join(os.homedir(), ".minipibot"));
	const dotenv = readEnvFileAt(path.join(stateDir, ".env"));
	const lookup = (name: string): string | undefined => env(name) ?? dotenv[name];
	// --port 显式参数优先（测试/高级用法），否则走分层配置。
	const portArg = argv.includes("--port") ? Number(argv[argv.indexOf("--port") + 1]) : NaN;
	let port = Number.isSafeInteger(portArg) && portArg > 0 && portArg <= 65535 ? portArg : 0;
	if (!port) {
		port = Number(lookup("MINIPIBOT_MCP_SERVER_PORT") ?? "");
	}
	// config.json gateway.mcpServerPort 兜底（gateway 未在 env 配置时的分层来源）。
	if (!Number.isSafeInteger(port) || port <= 0 || port > 65535) {
		try {
			const doc = JSON.parse(fs.readFileSync(path.join(stateDir, "config.json"), "utf8")) as { gateway?: { mcpServerPort?: unknown } };
			const v = Number((doc.gateway as Record<string, unknown> | undefined)?.mcpServerPort ?? 0);
			if (Number.isSafeInteger(v) && v > 0 && v <= 65535) port = v;
		} catch { /* 无 config.json：保持 0 */ }
	}
	const rawBind = (lookup("MINIPIBOT_MCP_SERVER_BIND") ?? "127.0.0.1").trim();
	const host = rawBind === "::1" || rawBind === "[::1]" || rawBind === "::" || rawBind === "[::]" ? "[::1]" : "127.0.0.1";
	const token = lookup("MINIPIBOT_MCP_SERVER_TOKEN") ?? lookup("MINIPIBOT_GATEWAY_TOKEN") ?? "";
	return { host, port: Number.isSafeInteger(port) && port > 0 && port <= 65535 ? port : 0, token };
}

/** 单条 JSON-RPC 转发：POST /mcp，响应（JSON 或 SSE data 帧）逐行写回 stdout。
 * 协议头（BRD-021 R2）：协商完成前不发 mcp-protocol-version，之后携带协商值（薄壳只跟踪不裁决）。 */
async function forward(cfg: BridgeConfig, line: string, negotiated: string | null, write: (s: string) => void): Promise<void> {
	let id: unknown = null;
	let isNotification = false;
	const payloadText = line;
	try {
		const parsed = JSON.parse(line) as Record<string, unknown>;
		isNotification = Boolean(parsed && typeof parsed === "object" && !Array.isArray(parsed) && !Object.hasOwn(parsed, "id"));
		id = parsed?.id ?? null;
	} catch {
		write(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "mcp-stdio：stdin 行不是合法 JSON" } }));
		return;
	}
	const rpcError = (code: number, message: string): void => {
		if (isNotification) return; // JSON-RPC 2.0 规定 notification 绝不回写响应
		write(JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } }));
	};
	if (!cfg.port) {
		rpcError(-32603, "MiniPiBot Gateway MCP 端口未配置或未启用（MINIPIBOT_MCP_SERVER_PORT=0）——请先在常驻服务开启 MCP 端口后重试");
		return;
	}
	const headers: Record<string, string> = {
		"content-type": "application/json",
		accept: "application/json, text/event-stream",
	};
	if (negotiated !== null) headers["mcp-protocol-version"] = negotiated;
	if (cfg.token) headers.authorization = `Bearer ${cfg.token}`;
	let res: Response;
	try {
		res = await fetch(`http://${cfg.host}:${cfg.port}${"/mcp"}`, {
			method: "POST", headers, body: payloadText,
			signal: AbortSignal.timeout(FORWARD_TIMEOUT_MS), redirect: "error",
		});
	} catch (error) {
		rpcError(-32603, `MiniPiBot Gateway MCP 端口不可达，请运行 minipibot gateway status 检查服务与端口配置（${cfg.host}:${cfg.port}/mcp）：${(error instanceof Error ? error.message : String(error)).slice(0, 200)}`);
		return;
	}
	const contentType = res.headers.get("content-type") ?? "";
	const text = await res.text().catch(() => "");
	if (!res.ok) {
		rpcError(-32603, `gateway /mcp HTTP ${res.status}${text ? `：${text.slice(0, 200)}` : ""}`);
		return;
	}
	if (!text) return; // 202 Accepted（notification 回执）：stdio 侧无响应可写
	if (contentType.includes("text/event-stream")) {
		// SSE 帧：逐条 data: 行写回（enableJsonResponse 服务端通常返回 JSON；此处兜底流式形态）
		for (const l of text.split("\n")) {
			const trimmed = l.trim();
			if (trimmed.startsWith("data:")) write(trimmed.slice(5).trim());
		}
		return;
	}
	write(text);
}

/** 桥接主循环：stdin 逐行 → 转发 → stdout；stdout 关闭（客户端退出）即结束。 */
export async function runMcpStdioBridge(argv: string[]): Promise<number> {
	const cfg = resolveBridgeConfig(argv);
	let closed = false;
	// BRD-021 R2：协商版本跟踪——首个 initialize 响应的 result.protocolVersion 记下后，
	// 后续转发请求携带该值；协商前不发版本头（服务端按缺省协商）。
	let negotiated: string | null = null;
	const write = (s: string): void => {
		if (closed) return;
		const out = s.trim();
		if (negotiated === null) {
			const v = negotiatedVersionFrom(out);
			if (v !== null) negotiated = v;
		}
		process.stdout.write(`${out}\n`);
	};
	process.stdout.on("close", () => { closed = true; });
	process.stdout.on("error", () => { closed = true; });
	const lines = createLineReader();
	for await (const line of lines) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		if (closed) return 0;
		try {
			await forward(cfg, trimmed, negotiated, write);
		} catch (error) {
			let id: unknown = null;
			try { id = (JSON.parse(trimmed) as { id?: unknown })?.id ?? null; } catch { /* 保持 null */ }
			write(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32603, message: `mcp-stdio 转发失败，请检查 Gateway 服务状态；重试前先确认原操作是否已完成：${(error instanceof Error ? error.message : String(error)).slice(0, 200)}` } }));
		}
	}
	return 0;

	// stdin 逐行读取（node:readline 延迟引入——保持模块顶层零业务依赖）。
	async function* createLineReader(): AsyncGenerator<string> {
		const { createInterface } = await import("node:readline");
		const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
		for await (const line of rl) yield line;
	}
}

// 直接以 node --experimental-strip-types src/gateway/mcp-stdio.ts 运行（dist/minipibot
// 入口 bin-entry.ts 对 `gateway mcp-stdio` 子命令同样直接拉起本文件——绕过 CLI 的完整进程装配）。
// bundle 上下文必须跳过：bun 打包后 import.meta.url === argv[1]（包文件本身）恒成立，
// 守卫若触发会与 bin-entry 的显式分派叠加成两个桥实例（每条 stdin 行处理两次——2026-12-28
// mcp-stdio e2e 切换 dist 入口实发）；bin-entry bootstrap 先设 MINIPIBOT_COMPILED_EXECUTABLE，
// 以此区分「bundle 内被入口驱动」与「本文件被直接当入口运行」。
if (!process.env.MINIPIBOT_COMPILED_EXECUTABLE && process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
	runMcpStdioBridge(process.argv.slice(2))
		.then((code) => process.exit(code))
		.catch((err: unknown) => {
			console.error("[mcp-stdio]", err);
			process.exit(1);
		});
}
