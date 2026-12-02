// 受控 stdio MCP server（F-TA-E 夹具证据；newline-delimited JSON-RPC 2.0 最小实现）。
// 用法：node mcp-stdio-server.mjs <markerPath>
//   - 启动即写标记文件（内容 = 自身 pid）——「server 子进程被创建」的可观察探针；
//   - initialize / tools/list / tools/call 最小应答（1 个读工具 read_doc）。
// 仅服务测试夹具，无网络、无副作用（tools/call 返回固定文本）。
import { writeFileSync } from "node:fs";

const markerPath = process.argv[2];
if (markerPath) writeFileSync(markerPath, String(process.pid));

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
		send({
			jsonrpc: "2.0",
			id: msg.id,
			result: { content: [{ type: "text", text: "tae-fixture-ok" }] },
		});
	}
	// notifications/initialized 等 notification（无 id）：不回包。
}
