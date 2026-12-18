// 受控 stdio MCP server（F-TA-E/TA-F 夹具证据；newline-delimited JSON-RPC 2.0 最小实现）。
// 用法：node mcp-stdio-server.mjs <markerPath> [logPath] [toolsControlPath]
//   - 启动即写标记文件（内容 = 自身 pid）——「server 子进程被创建」的可观察探针；
//   - initialize / tools/list / tools/call 最小应答（工具清单 = toolsControlPath 文件，缺省 ["read_doc"]）；
//   - 协议事件逐条追加到 logPath（JSONL：initialize/initialized/tools_list/tools_call）；
//   - toolsControlPath 被 watch：清单变化时发送 notifications/tools/list_changed（TC-17 真链）。
// 仅服务测试夹具，无网络、无副作用（tools/call 返回固定文本）。
import { appendFileSync, existsSync, readFileSync, watch, writeFileSync } from "node:fs";

const markerPath = process.argv[2];
const logPath = process.argv[3];
const toolsControlPath = process.argv[4];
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
		description: `tae fixture tool ${name}`,
		inputSchema: { type: "object", properties: {}, required: [] },
	};
}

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
				capabilities: { tools: { listChanged: Boolean(toolsControlPath) } },
				serverInfo: { name: "tae-fixture", version: "0.1.0" },
			},
		});
	} else if (msg.method === "tools/list") {
		logEvent("tools_list");
		send({ jsonrpc: "2.0", id: msg.id, result: { tools: toolNames().map(toolEntry) } });
	} else if (msg.method === "tools/call") {
		logEvent("tools_call", { tool: msg.params?.tool ?? msg.params?.name });
		send({
			jsonrpc: "2.0",
			id: msg.id,
			result: { content: [{ type: "text", text: "tae-fixture-ok" }] },
		});
	} else if (msg.method === "notifications/initialized") {
		logEvent("initialized");
	}
	// 其余 notification（无 id）：不回包。
}

// 工具清单控制文件变化 → 发 notifications/tools/list_changed（TC-17：SDK 刷新声明）。
if (toolsControlPath) {
	try {
		watch(toolsControlPath, () => {
			send({ jsonrpc: "2.0", method: "notifications/tools/list_changed" });
		});
	} catch {
		/* 控制文件不存在时跳过 watch（测试会先创建） */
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
