/**
 * mcp-stdio 转发薄壳 e2e（BRD-015 R5.4/D3）：
 * 真实 Gateway MCP 端口 + `dist/minipibot gateway mcp-stdio` 子进程端到端连通
 * （initialize → tools/list → tools/call 经 stdin/stdout 行协议往返）；
 * 桥接子进程不加载 Pi SDK（RSS 低开销验证——薄壳仅 node:http/fetch）；
 * 常驻端口未启动时返回清晰 JSON-RPC error。
 * dist/minipibot 是 gitignore 的构建产物——未构建时 spawn 面用例跳过（先跑 npm run build:bin）。
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { createGateway } from "../../src/gateway/index.ts";
import { CapabilityCatalog } from "../../src/gateway/catalog.ts";
import { GatewayConcurrency } from "../../src/gateway/concurrency.ts";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const DIST_BIN = path.join(repoRoot, "dist", "minipibot");
const HAS_DIST = existsSync(DIST_BIN);
const SKIP_NO_DIST = HAS_DIST ? false : "dist/minipibot 未构建（先跑 npm run build:bin）";

function freePort(): Promise<number> {
	return new Promise((resolve, reject) => {
		const srv = net.createServer();
		srv.listen(0, "127.0.0.1", () => {
			const port = (srv.address() as { port: number }).port;
			srv.close(() => resolve(port));
		});
		srv.on("error", reject);
	});
}

interface Bridge {
	send(line: unknown): Promise<any>;
	child: ReturnType<typeof spawn>;
	close(): Promise<number | null>;
}

/** 拉起 dist/minipibot 入口的桥接子进程（产品路径），stdin 逐行写、stdout 逐行收。 */
function startBridge(port: number, token: string): Bridge {
	const child = spawn(process.execPath, [DIST_BIN, "gateway", "mcp-stdio"], {
		cwd: process.cwd(),
		env: { ...process.env, MINIPIBOT_MCP_SERVER_PORT: String(port), ...(token ? { MINIPIBOT_MCP_SERVER_TOKEN: token } : {}) },
		stdio: ["pipe", "pipe", "pipe"],
	});
	const lines: string[] = [];
	let pending: string[] = [];
	let waiters: Array<(line: string | undefined) => void> = [];
	let buffer = "";
	child.stdout!.setEncoding("utf8");
	child.stdout!.on("data", (chunk: string) => {
		buffer += chunk;
		let idx: number;
		while ((idx = buffer.indexOf("\n")) >= 0) {
			const line = buffer.slice(0, idx).trim();
			buffer = buffer.slice(idx + 1);
			if (!line) continue;
			const waiter = waiters.shift();
			if (waiter) waiter(line);
			else pending.push(line);
		}
	});
	const nextLine = (timeoutMs = 15_000): Promise<string | undefined> => {
		const queued = pending.shift();
		if (queued !== undefined) return Promise.resolve(queued);
		return new Promise((resolve) => {
			const timer = setTimeout(() => {
				waiters = waiters.filter((w) => w !== wrapped);
				resolve(undefined);
			}, timeoutMs);
			const wrapped = (line: string | undefined) => {
				clearTimeout(timer);
				resolve(line);
			};
			waiters.push(wrapped);
		});
	};
	return {
		child,
		async send(body: unknown) {
			child.stdin!.write(`${JSON.stringify(body)}\n`);
			const line = await nextLine();
			assert.ok(line !== undefined, `桥接未在超时内响应：${JSON.stringify(body)}`);
			return JSON.parse(line);
		},
		close: () => new Promise((resolve) => {
			child.stdin!.end();
			child.kill("SIGTERM");
			child.on("exit", (code) => resolve(code));
			void lines;
		}),
	};
}

const initialize = {
	jsonrpc: "2.0", id: 1, method: "initialize",
	params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "stdio-client", version: "0" } },
};

test("mcp-stdio：dist 入口端到端（initialize → tools/list → tools/call）+ RSS 薄壳验证", { skip: SKIP_NO_DIST }, async (t) => {
	const mcpPort = await freePort();
	const catalog = new CapabilityCatalog({
		skills: ["health"],
		resolver: (name) => (name === "health" ? { kind: "script", script: "echo health" } : null),
		describe: () => "巡检脚本",
		executors: { runScript: async (n) => `script-ok:${n}`, runPrompt: async () => "a" },
	});
	const gateway = createGateway({
		version: "test",
		a2a: { port: 0, bind: "127.0.0.1", token: "", skills: [], allowedOrigins: [], tokenEnv: "MINIPIBOT_A2A_SERVER_TOKEN" },
		mcp: { port: mcpPort, bind: "127.0.0.1", token: "", skills: ["health"], allowedOrigins: [], exposePrompts: false, tokenEnv: "MINIPIBOT_MCP_SERVER_TOKEN" },
		catalog,
		concurrency: new GatewayConcurrency(1),
		rateLimitPerMin: 10_000,
		requestTimeoutMs: 30_000,
	});
	const handle = await gateway.start();
	const bridge = startBridge(mcpPort, "");
	t.after(async () => {
		await bridge.close();
		await handle.close();
	});
	const init = await bridge.send(initialize);
	assert.equal(init.result?.serverInfo?.name, "minipibot", "initialize 经薄壳往返成功");
	bridge.child.stdin!.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
	const list = await bridge.send({ jsonrpc: "2.0", id: 2, method: "tools/list" });
	assert.deepEqual(list.result.tools.map((tool: { name: string }) => tool.name), ["skill_health"]);
	const call = await bridge.send({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "skill_health", arguments: {} } });
	assert.equal(call.result.content[0].text, "script-ok:health");
	// 薄壳 RSS 验证：不加载 Pi SDK（完整 SDK import ≈90MB+；薄壳应为 1/4 以下量级）。
	const { execFileSync } = await import("node:child_process");
	const rssKb = Number(execFileSync("ps", ["-o", "rss=", "-p", String(bridge.child.pid)], { encoding: "utf8" }).trim());
	assert.ok(rssKb > 0, "ps 取得桥接子进程 RSS");
	assert.ok(rssKb / 1024 < 120, `mcp-stdio 薄壳 RSS ${(rssKb / 1024).toFixed(1)}MB 应 <120MB（不加载 Pi SDK）`);
});

test("mcp-stdio：常驻 MCP 端口未启动 → 清晰 JSON-RPC error（不悬挂）", { skip: SKIP_NO_DIST }, async (t) => {
	const deadPort = await freePort(); // 端口空闲 = 无常驻服务
	const bridge = startBridge(deadPort, "");
	t.after(() => bridge.close());
	const reply = await bridge.send(initialize);
	assert.equal(reply.error?.code, -32603);
	assert.match(reply.error.message, /不可达|未配置|未启用/);
});

test("mcp-stdio：配置解析——config.json gateway.mcpServerPort 兜底 + token 注入", async (t) => {
	const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs");
	const { tmpdir } = await import("node:os");
	const path = await import("node:path");
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-stdio-cfg-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const port = await freePort();
	writeFileSync(path.join(dir, "config.json"), JSON.stringify({ gateway: { mcpServerPort: port } }));
	// resolveBridgeConfig 纯函数断言（不经 spawn；MINIPIBOT_STATE_DIR 指向临时目录）。
	const savedStateDir = process.env.MINIPIBOT_STATE_DIR;
	process.env.MINIPIBOT_STATE_DIR = dir;
	t.after(() => {
		if (savedStateDir === undefined) delete process.env.MINIPIBOT_STATE_DIR;
		else process.env.MINIPIBOT_STATE_DIR = savedStateDir;
	});
	const { resolveBridgeConfig } = await import("../../src/gateway/mcp-stdio.ts");
	const cfg = resolveBridgeConfig([]);
	assert.equal(cfg.port, port, "config.json gateway.mcpServerPort 兜底生效");
	assert.equal(cfg.token, "");
	// --port 显式参数优先 + env token 读取。
	const cfgArg = resolveBridgeConfig(["--port", "12345"]);
	assert.equal(cfgArg.port, 12345);
	process.env.MINIPIBOT_GATEWAY_TOKEN = "tk";
	const cfgToken = resolveBridgeConfig([]);
	assert.equal(cfgToken.token, "tk");
	delete process.env.MINIPIBOT_GATEWAY_TOKEN;
});

test("BRD-021 R2：negotiatedVersionFrom 纯函数矩阵", async (t) => {
	const { negotiatedVersionFrom } = await import("../../src/gateway/mcp-stdio.ts");
	assert.equal(negotiatedVersionFrom(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { protocolVersion: "2025-11-25" } })), "2025-11-25");
	assert.equal(negotiatedVersionFrom(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { protocolVersion: "2025-06-18", serverInfo: { name: "minipibot" } } })), "2025-06-18");
	assert.equal(negotiatedVersionFrom(JSON.stringify({ jsonrpc: "2.0", id: 1, result: {} })), null, "无 protocolVersion → null");
	assert.equal(negotiatedVersionFrom(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { protocolVersion: 42 } })), null, "非字符串 → null");
	assert.equal(negotiatedVersionFrom(JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32603, message: "不可达" } })), null, "error 响应 → null");
	assert.equal(negotiatedVersionFrom("不是 JSON"), null);
	assert.equal(negotiatedVersionFrom(""), null);
});

test("BRD-021 R2：协商版本跟踪 e2e——首请求无版本头，协商后头 = 服务端响应的 protocolVersion", { skip: SKIP_NO_DIST }, async (t) => {
	const seen: Array<string | undefined> = [];
	const srv = http.createServer((req, res) => {
		let body = "";
		req.on("data", (c: Buffer) => { body += c.toString(); });
		req.on("end", () => {
			const headerValue = req.headers["mcp-protocol-version"];
			seen.push(Array.isArray(headerValue) ? headerValue[0] : headerValue);
			const parsed = JSON.parse(body) as { id?: unknown; method?: unknown };
			// 假服务端故意「协商」到 2025-11-25（与请求的 2025-06-18 不同）——证明薄壳跟踪的是响应而非请求参数。
			const payload = parsed.id === 1
				? { jsonrpc: "2.0", id: 1, result: { protocolVersion: "2025-11-25", serverInfo: { name: "fake", version: "0" } } }
				: { jsonrpc: "2.0", id: (parsed.id ?? null) as unknown, result: {} };
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify(payload));
		});
	});
	await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
	const port = (srv.address() as { port: number }).port;
	const bridge = startBridge(port, "");
	t.after(async () => {
		await bridge.close();
		srv.close();
		srv.closeAllConnections?.();
	});
	const init = await bridge.send(initialize);
	assert.equal(init.result?.protocolVersion, "2025-11-25", "假服务端协商 2025-11-25 原样回传");
	const list = await bridge.send({ jsonrpc: "2.0", id: 2, method: "tools/list" });
	assert.deepEqual(list.result, {}, "tools/list 经薄壳往返成功");
	assert.deepEqual(seen, [undefined, "2025-11-25"], "首个请求无 mcp-protocol-version 头；协商后携带响应的 protocolVersion");
});
