/**
 * BRD-008 C（FR-3①/C3，TC-18/52 配套）：SSE 旧传输兼容适配器测试。
 *
 * 受控旧协议 SSE server（node:http 内嵌）：
 * - GET /sse → SSE 流；首个事件 `event: endpoint\ndata: /messages?sid=…`；
 * - POST /messages → JSON-RPC 请求 → 202 + 经 SSE 流回流回显响应。
 * 断言：endpoint 捕获/消息回流/发送拒绝（closed）/endpoint 超时 fail-closed/工厂分派
 * （sse→SseLegacyTransport、command→StdioTransport、url→StreamableHttpTransport、未知→throw）。
 */
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { after, before, test } from "node:test";
import { createMcpTransportFactory, SseLegacyTransport } from "../../tools/mcp-sse-transport.ts";

let server: Server;
let baseUrl = "";
const sseClients = new Set<import("node:http").ServerResponse>();

before(async () => {
	server = createServer((request, response) => {
		const url = request.url ?? "";
		if (url.startsWith("/sse")) {
			response.writeHead(200, { "content-type": "text/event-stream", connection: "keep-alive" });
			response.write(`event: endpoint\ndata: /messages?sid=${Date.now()}\n\n`);
			sseClients.add(response);
			request.on("close", () => sseClients.delete(response));
			return;
		}
		if (url.startsWith("/messages")) {
			let body = "";
			request.on("data", (chunk: Buffer) => {
				body += chunk.toString();
			});
			request.on("end", () => {
				response.writeHead(202);
				response.end();
				try {
					const message = JSON.parse(body) as { id?: unknown; method?: string };
					const reply = { jsonrpc: "2.0", id: message.id ?? null, result: { echo: message.method ?? "?", protocol: "sse-legacy" } };
					for (const client of sseClients) client.write(`data: ${JSON.stringify(reply)}\n\n`);
				} catch {
					/* 非 JSON body：不回流 */
				}
			});
			return;
		}
		if (url.startsWith("/no-endpoint")) {
			// SSE 流但不发 endpoint 事件（fail-closed 探针）。
			response.writeHead(200, { "content-type": "text/event-stream", connection: "keep-alive" });
			response.write(": keepalive\n\n");
			sseClients.add(response);
			return;
		}
		response.writeHead(404);
		response.end();
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});

after(async () => {
	for (const client of sseClients) client.end();
	await new Promise<void>((resolve) => server.close(() => resolve()));
});

test("SSE 传输：endpoint 捕获 → send → SSE 流响应回流（旧协议全链）", async () => {
	const transport = new SseLegacyTransport({ url: `${baseUrl}/sse`, startTimeoutMs: 5000 });
	const received: string[] = [];
	const unsubscribe = transport.onMessage((message) => {
		const parsed = message as { result?: { echo?: string } };
		if (parsed.result?.echo) received.push(parsed.result.echo);
	});
	await transport.start();
	await transport.send({ jsonrpc: "2.0", id: 1, method: "tools/list" } as never);
	const deadline = Date.now() + 3000;
	while (!received.length && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
	assert.deepEqual(received, ["tools/list"], "服务端响应经 SSE 流回流（旧协议消息-响应解耦）");
	unsubscribe();
	await transport.close();
});

test("SSE 传输：close 后 send 拒绝；endpoint 未到达 fail-closed（start 超时）", async () => {
	const transport = new SseLegacyTransport({ url: `${baseUrl}/sse`, startTimeoutMs: 5000 });
	await transport.start();
	await transport.close();
	await assert.rejects(
		transport.send({ jsonrpc: "2.0", id: 2, method: "x" } as never),
		/closed/,
		"close 后 send 拒绝",
	);
	// endpoint 事件未到达 → start 失败（fail-closed，不悬挂）。
	const noEndpoint = new SseLegacyTransport({ url: `${baseUrl}/no-endpoint`, startTimeoutMs: 800 });
	await assert.rejects(noEndpoint.start(), /endpoint 事件未在超时内到达/);
});

test("传输工厂分派：sse → SseLegacyTransport / command → Stdio / url → StreamableHttp / 未知 → throw", () => {
	const factory = createMcpTransportFactory();
	const sse = factory({ name: "s", config: { url: `${baseUrl}/sse`, type: "sse" } }, "/tmp", undefined);
	assert.ok(sse instanceof SseLegacyTransport, "sse 形态 → SseLegacyTransport");
	const stdio = factory({ name: "s", config: { command: "node", args: ["x.js"] } }, "/tmp", undefined);
	assert.ok(stdio, "stdio 形态 → StdioTransport（pi-mcp 官方）");
	const http = factory({ name: "s", config: { url: "https://x/mcp" } }, "/tmp", undefined);
	assert.ok(http, "url 形态 → StreamableHttpTransport（pi-mcp 官方）");
	assert.throws(() => factory({ name: "s", config: { foo: 1 } }, "/tmp", undefined), /无法识别的传输形态/, "未知形态明确失败（不静默）");
});
