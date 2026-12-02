// 受控 stdio MCP server（F-TA-E 夹具证据；newline-delimited JSON-RPC 2.0 最小实现）。
// 用法：node mcp-stdio-server.mjs <markerPath> [logPath]
//   - 启动即写标记文件（内容 = 自身 pid）——「server 子进程被创建」的可观察探针；
//   - initialize / tools/list / tools/call 最小应答（1 个读工具 read_doc）；
//   - 协议事件逐条追加到 logPath（JSONL：initialize/initialized/tools_list/tools_call）——
//     「SDK ↔ server 真实协议往返」的可观察证据（F-TA-E 修复验证轮）。
// 仅服务测试夹具，无网络、无副作用（tools/call 返回固定文本）。
import { appendFileSync, writeFileSync } from "node:fs";

const markerPath = process.argv[2];
const logPath = process.argv[3];
if (markerPath) writeFileSync(markerPath, String(process.pid));

function logEvent(event, extra) {
	if (!logPath) return;
	try {
		appendFileSync(logPath, JSON.stringify({ event, at: new Date().toISOString(), ...extra }) + "\n");
	} catch {
		/* 夹具日志失败不致影响协议 */
	}
}

let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
	buf += chunk;
	let idx;
	while ((idx = buf.indexOf("\n")) >= 0) {
		const line = buf.slice(0, idx).trim();
		buf = buf.slice(idx + 1);
		if (!line) continue;
		let msg;
		try {
			msg = JSON.parse(line);
		} catch {
			continue;
		}
		handle(msg);
	}
});

function send(obj) {
	process.stdout.write(JSON.stringify(obj) + "\n");
}

function handle(msg) {
	if (msg.method === "initialize") {
		logEvent("initialize");
		send({
			jsonrpc: "2.0",
			id: msg.id,
			result: {
				protocolVersion: msg.params?.protocolVersion ?? "2024-11-05",
				capabilities: { tools: {} },
				serverInfo: { name: "tae-fixture", version: "0.1.0" },
			},
		});
	} else if (msg.method === "tools/list") {
		logEvent("tools_list");
		send({
			jsonrpc: "2.0",
			id: msg.id,
			result: {
				tools: [
					{
						name: "read_doc",
						description: "tae fixture read tool",
						inputSchema: { type: "object", properties: {}, required: [] },
					},
				],
			},
		});
	} else if (msg.method === "tools/call") {
		logEvent("tools_call", { tool: msg.params?.tool });
		send({
			jsonrpc: "2.0",
			id: msg.id,
			result: { content: [{ type: "text", text: "tae-fixture-ok" }] },
		});
	}
	else if (msg.method === "notifications/initialized") {
		logEvent("initialized");
	}
	// notifications/initialized 等 notification（无 id）：不回包。
}
