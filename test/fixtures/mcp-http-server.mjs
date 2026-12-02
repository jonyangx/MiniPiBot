// 受控 Streamable HTTP MCP server（F-TA-F 终验夹具；POST 同 URL、application/json 响应、
// GET SSE 流 405（客户端按规范容忍）、mcp-session-id 会话头、DELETE 尽力关会话）。
// 用法：node mcp-http-server.mjs <port> <markerPath> <logPath> [toolsControlPath]
// 协议事件逐条追加到 logPath（JSONL：initialize/initialized/tools_list/tools_call）。
// 仅服务测试夹具，绑定 127.0.0.1，无外发网络。
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import http from "node:http";

const port = Number.parseInt(process.argv[2], 10);
const markerPath = process.argv[3];
const logPath = process.argv[4];
const toolsControlPath = process.argv[5];
if (markerPath) writeFileSync(markerPath, String(process.pid));

function toolNames() {
	if (!toolsControlPath || !existsSync(toolsControlPath)) return ["read_doc"];
	try {
		const parsed = JSON.parse(readFileSync(toolsControlPath, "utf8"));
		return Array.isArray(parsed) ? parsed : ["read_doc"];
	} catch {
		return ["read_doc"];
	}
}

function logEvent(event, extra) {
	if (!logPath) return;
	try {
		appendFileSync(logPath, JSON.stringify({ event, at: new Date().toISOString(), ...extra }) + "\n");
	} catch {
		/* 夹具日志失败不致影响协议 */
	}
}

function toolEntry(name) {
	return {
		name,
		description: `taf fixture tool ${name}`,
		inputSchema: { type: "object", properties: {}, required: [] },
	};
}

function respond(res, status, body, extraHeaders = {}) {
	const headers = { ...extraHeaders };
	if (body === undefined) {
		res.writeHead(status, headers);
		res.end();
		return;
	}
	headers["content-type"] = "application/json";
	res.writeHead(status, headers);
	res.end(JSON.stringify(body));
}

const server = http.createServer((req, res) => {
	if (req.method === "GET") {
		// 无 GET SSE 流：405（客户端按 MCP Streamable HTTP 规范容忍并跳过）。
		respond(res, 405);
		return;
	}
	if (req.method === "DELETE") {
		// 会话关闭（客户端 best-effort）。
		respond(res, 200);
		return;
	}
	if (req.method !== "POST") {
		respond(res, 405);
		return;
	}
	const chunks = [];
	req.on("data", (chunk) => chunks.push(chunk));
	req.on("end", () => {
		let msg;
		try {
			msg = JSON.parse(Buffer.concat(chunks).toString("utf8"));
		} catch {
			respond(res, 400, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } });
			return;
		}
		if (!("id" in msg)) {
			// notification：202 无响应体（客户端 discard）。
			if (msg.method === "notifications/initialized") logEvent("initialized");
			respond(res, 202);
			return;
		}
		if (msg.method === "initialize") {
			logEvent("initialize");
			respond(
				res,
				200,
				{
					jsonrpc: "2.0",
					id: msg.id,
					result: {
						protocolVersion: msg.params?.protocolVersion ?? "2024-11-05",
						capabilities: { tools: {} },
						serverInfo: { name: "taf-http-fixture", version: "0.1.0" },
					},
				},
				{ "mcp-session-id": "taf-session-1" },
			);
		} else if (msg.method === "tools/list") {
			logEvent("tools_list");
			respond(res, 200, { jsonrpc: "2.0", id: msg.id, result: { tools: toolNames().map(toolEntry) } });
		} else if (msg.method === "tools/call") {
			logEvent("tools_call", { tool: msg.params?.tool ?? msg.params?.name });
			respond(res, 200, { jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "taf-http-fixture-ok" }] } });
		} else {
			respond(res, 200, { jsonrpc: "2.0", id: msg.id, result: {} });
		}
	});
});

server.listen(port, "127.0.0.1", () => {
	const actual = server.address()?.port ?? port;
	if (markerPath) writeFileSync(markerPath, `${process.pid}\n${actual}`);
	logEvent("listening", { port: actual });
});
