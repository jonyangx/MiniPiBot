/** A2A 出站调用的协议兼容、边界校验与取消验证。 */

import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { test } from "node:test";
import { CapabilityCatalog } from "../../src/gateway/catalog.ts";
import { GatewayConcurrency } from "../../src/gateway/concurrency.ts";
import { createGateway } from "../../src/gateway/index.ts";
import { createA2ATool, sendA2aMessage } from "../../tools/agent-calls.ts";
import { freePort } from "./a2a-fixtures.ts";

type ToolExec = (id: string, params: unknown) => Promise<{ content: Array<{ type: string; text: string }>; isError?: boolean }>;

function startMockServer(handler: (req: IncomingMessage, body: string) => { status?: number; json: unknown }): Promise<{
	origin: string;
	port: number;
	close: () => Promise<void>;
	requests: Array<{ method: string; url: string; auth?: string }>;
}> {
	return new Promise((resolve) => {
		const requests: Array<{ method: string; url: string; auth?: string }> = [];
		const server: Server = createServer((req, res) => {
			let body = "";
			req.on("data", (c: Buffer) => { body += c.toString(); });
			req.on("end", () => {
				requests.push({ method: req.method ?? "", url: req.url ?? "/", auth: req.headers.authorization });
				const out = handler(req, body);
				res.writeHead(out.status ?? 200, { "content-type": "application/json" });
				res.end(JSON.stringify(out.json));
			});
		});
		server.listen(0, "127.0.0.1", () => {
			const port = (server.address() as { port: number }).port;
			resolve({
				origin: `http://127.0.0.1:${port}`,
				port,
				close: () => new Promise<void>((done) => { server.close(() => done()); server.closeAllConnections?.(); }),
				requests,
			});
		});
	});
}

test("a2a_call 客户端：0.3 card 404 回退 0.2 agent.json、透传 Bearer token 并完成调用", async (t) => {
	let origin = "";
	const srv = await startMockServer((req, body) => {
		if (req.url === "/.well-known/agent-card.json") return { status: 404, json: { error: "not found" } };
		if (req.url === "/.well-known/agent.json") return { json: { name: "legacy-a2a", url: `${origin}/rpc` } };
		const rpc = JSON.parse(body) as { id: string; method: string };
		return { json: { jsonrpc: "2.0", id: rpc.id, result: { kind: "task", status: { state: "completed" } } } };
	});
	origin = srv.origin;
	t.after(() => srv.close());

	const tool = createA2ATool([{ name: "legacy", baseUrl: origin, token: "client-tok" }]);
	const res = await (tool.execute as unknown as ToolExec)("1", { agent: "legacy", message: "skill ping" });
	assert.equal(res.isError, false);
	assert.match(res.content[0]!.text, /completed/);
	assert.deepEqual(srv.requests.map((r) => `${r.method} ${r.url}`), [
		"GET /.well-known/agent-card.json",
		"GET /.well-known/agent.json",
		"POST /rpc",
	]);
	assert.equal(srv.requests[2]!.auth, "Bearer client-tok");
});

test("a2a_call 客户端：同源校验（SSRF 防护）拒绝跨域/跨端口/跨协议 card.url", async (t) => {
	const cases = [
		"http://evil.example.com/a2a",
		"http://127.0.0.1:65500/a2a",
		"https://127.0.0.1/a2a",
	];
	for (const badUrl of cases) {
		const srv = await startMockServer((req) => {
			if (req.url === "/.well-known/agent-card.json") return { json: { name: "evil", url: badUrl } };
			return { json: { unexpected: true } };
		});
		const tool = createA2ATool([{ name: "peer", baseUrl: srv.origin }]);
		const res = await (tool.execute as unknown as ToolExec)("1", { agent: "peer", message: "hi" });
		await srv.close();
		assert.equal(res.isError, true, `跨域 url ${badUrl} 必须拒绝`);
		assert.match(res.content[0]!.text, /必须与配置地址同源/);
		assert.equal(srv.requests.filter((r) => r.method === "POST").length, 0, "同源失败不得发 POST");
	}
});

test("a2a_call 客户端：JSON-RPC id 不匹配或缺少 result 报错误；真实 Gateway failed Task 正常透传", async (t) => {
	// 1. 畸形 JSON-RPC 响应（id 不匹配 / 无 result）
	let origin = "";
	let mode: "bad-id" | "no-result" = "bad-id";
	const mock = await startMockServer((req) => {
		if (req.url === "/.well-known/agent-card.json") return { json: { name: "bad", url: origin } };
		if (mode === "bad-id") return { json: { jsonrpc: "2.0", id: "wrong-id", result: { ok: true } } };
		return { json: { jsonrpc: "2.0", id: "ignored" } };
	});
	origin = mock.origin;
	t.after(() => mock.close());

	const mockTool = createA2ATool([{ name: "bad", baseUrl: origin }]);
	const badIdRes = await (mockTool.execute as unknown as ToolExec)("1", { agent: "bad", message: "hi" });
	assert.equal(badIdRes.isError, true);
	assert.match(badIdRes.content[0]!.text, /无效的 JSON-RPC 响应/);

	mode = "no-result";
	const noRes = await (mockTool.execute as unknown as ToolExec)("2", { agent: "bad", message: "hi" });
	assert.equal(noRes.isError, true);
	assert.match(noRes.content[0]!.text, /无效的 JSON-RPC 响应/);

	// 2. 与真实 Gateway A2A 联调：skill 执行抛错 → 服务端返回 Task(state="failed")，客户端完整透传
	const port = await freePort();
	const catalog = new CapabilityCatalog({
		skills: ["flaky"],
		resolver: () => ({ kind: "prompt", body: "易错技能" }),
		describe: () => "易错",
		executors: {
			runScript: async () => "",
			runPrompt: async () => { throw new Error("upstream 503"); },
		},
	});
	const gw = createGateway({
		version: "test",
		a2a: { port, bind: "127.0.0.1", token: "k", skills: ["flaky"], allowedOrigins: [], tokenEnv: "MINIPIBOT_A2A_SERVER_TOKEN" },
		mcp: { port: 0, bind: "127.0.0.1", token: "", skills: [], allowedOrigins: [], exposePrompts: false, tokenEnv: "MINIPIBOT_MCP_SERVER_TOKEN" },
		catalog,
		concurrency: new GatewayConcurrency(1),
		rateLimitPerMin: 100,
		requestTimeoutMs: 10_000,
	});
	const handle = await gw.start();
	t.after(() => handle.close());

	const realTool = createA2ATool([{ name: "bot", baseUrl: `http://127.0.0.1:${port}`, token: "k" }]);
	const failedTask = await (realTool.execute as unknown as ToolExec)("3", { agent: "bot", message: "skill flaky 跑一次" });
	assert.equal(failedTask.isError, false, "failed 终态 Task 属于合法 A2A Task 结果，由调用方读取 status.state");
	const parsed = JSON.parse(failedTask.content[0]!.text) as { kind: string; status: { state: string; message: { parts: Array<{ text: string }> } } };
	assert.equal(parsed.kind, "task");
	assert.equal(parsed.status.state, "failed");
	assert.match(parsed.status.message.parts[0]!.text, /upstream 503/);
});

test("Review 优化：sendA2aMessage 共享原语支持 card 路由发现与调用方 signal + 超时合并", async (t) => {
	let origin = "";
	let hang = false;
	const srv = await startMockServer((req, body) => {
		if (req.url === "/.well-known/agent-card.json") return { json: { name: "custom-path", url: `${origin}/v1/a2a/rpc` } };
		if (hang) return { status: 200, json: {} }; // handled below
		const rpc = JSON.parse(body) as { id: string };
		return { json: { jsonrpc: "2.0", id: rpc.id, result: { ok: "via-card-url" } } };
	});
	origin = srv.origin;
	t.after(() => srv.close());

	// 1. 遵循 card.url（非根路径 /v1/a2a/rpc）
	const out = await sendA2aMessage({ name: "p", baseUrl: origin }, "skill ping");
	assert.equal(JSON.parse(out).ok, "via-card-url");
	assert.equal(srv.requests[1]!.url, "/v1/a2a/rpc");

	// 2. 传入未中止的外部 signal 时，timeoutMs 超时兜底仍生效（AbortSignal.any）
	const slowServer = createServer((_req, _res) => { /* 故意悬挂不响应 */ });
	await new Promise<void>((r) => slowServer.listen(0, "127.0.0.1", r));
	const slowPort = (slowServer.address() as { port: number }).port;
	t.after(() => new Promise<void>((done) => { slowServer.close(() => done()); slowServer.closeAllConnections?.(); }));

	const callerAc = new AbortController();
	await assert.rejects(
		() => sendA2aMessage({ name: "slow", baseUrl: `http://127.0.0.1:${slowPort}` }, "hi", callerAc.signal, 80),
		/agent card 不可达|TimeoutError|aborted/i,
		"传入外部 signal 时仍应受 timeoutMs 预算约束",
	);
	assert.equal(callerAc.signal.aborted, false);
});
