/**
 * agent-calls 工具测试：a2a_call（本地 http mock）与 claude_code（真实 cli 冒烟 + 拒绝路径）。
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { createA2ATool, createClaudeCodeTool } from "../../tools/agent-calls.ts";

type Execute = (id: string, params: unknown) => Promise<{ content: Array<{ type: string; text: string }>; isError?: boolean }>;

function toolText(result: { content: Array<{ text: string }> }): string {
	return result.content.map((c) => c.text).join("");
}

/** 本地 A2A mock 服务：GET /.well-known/agent.json + POST /（JSON-RPC）。 */
function startA2aMock(handler: (pathname: string, body: string | undefined) => unknown): Promise<{ origin: string; stop: () => void; requests: string[] }> {
	return new Promise((resolve) => {
		const requests: string[] = [];
		const server: Server = createServer((req: IncomingMessage, res) => {
			let body = "";
			req.on("data", (chunk: Buffer) => {
				body += chunk.toString();
			});
			req.on("end", () => {
				requests.push(`${req.method} ${req.url}`);
				const payload = handler(req.url ?? "/", body || undefined);
				res.setHeader("content-type", "application/json");
				res.end(JSON.stringify(payload));
			});
		});
		server.listen(0, "127.0.0.1", () => {
			const address = server.address();
			const origin = typeof address === "object" && address ? `http://127.0.0.1:${address.port}` : "http://127.0.0.1:0";
			resolve({ origin, stop: () => server.close(), requests });
		});
	});
}

test("a2a_call: 未知 agent / 缺参拒绝，不发起网络请求", async () => {
	const tool = createA2ATool([{ name: "coder", baseUrl: "http://127.0.0.1:1" }]);
	const execute = tool.execute as unknown as Execute;
	const missing = await execute("id", {});
	assert.match(toolText(missing), /必填/);
	const unknown = await execute("id", { agent: "ghost", message: "hi" });
	assert.match(toolText(unknown), /未知 agent/);
});

test("a2a_call: agent card 不可达返回 ERROR", async () => {
	const tool = createA2ATool([{ name: "dead", baseUrl: "http://127.0.0.1:1" }]);
	const execute = tool.execute as unknown as Execute;
	const result = await execute("id", { agent: "dead", message: "hi" });
	assert.match(toolText(result), /agent card 不可达/);
});

test("a2a_call: 正常链路（card + message/send）经本地 http 服务", async (t) => {
	let rpcIdReceived: unknown;
	// origin 在 listen 回调后才可知：先占位，card handler 闭包读变量
	let serverOrigin = "";
	const server = await startA2aMock((pathname, body) => {
		if (pathname.endsWith(".well-known/agent-card.json")) {
			return { name: "test-agent", url: serverOrigin };
		}
		const rpc = JSON.parse(body ?? "{}") as { id?: unknown; method?: string; params?: { message?: { parts?: Array<{ text?: string }> } } };
		rpcIdReceived = rpc.id;
		assert.equal(rpc.method, "message/send");
		assert.equal(rpc.params?.message?.parts?.[0]?.text, "帮我算 1+1");
		return {
			jsonrpc: "2.0",
			id: rpc.id,
			result: { kind: "message", parts: [{ kind: "text", text: "a2a-reply-ok" }] },
		};
	});
	serverOrigin = server.origin;
	t.after(() => server.stop());

	const tool = createA2ATool([{ name: "peer", baseUrl: server.origin }]);
	const execute = tool.execute as unknown as Execute;
	const result = await execute("id", { agent: "peer", message: "帮我算 1+1" });
	assert.match(toolText(result), /a2a-reply-ok/);
	assert.ok(server.requests.some((r) => r.includes("agent-card.json")), "应先取 agent card");
	assert.ok(server.requests.some((r) => r.startsWith("POST /")), "应发出 message/send POST");
	assert.ok(rpcIdReceived !== undefined, "JSON-RPC id 应被回显");
});

test("a2a_call: JSON-RPC error 返回 ERROR 文本", async (t) => {
	let serverOrigin = "";
	const server = await startA2aMock((pathname) => {
		if (pathname.endsWith(".well-known/agent-card.json")) return { name: "err-agent", url: serverOrigin };
		return { jsonrpc: "2.0", id: 1, error: { code: -32000, message: "task rejected" } };
	});
	serverOrigin = server.origin;
	t.after(() => server.stop());

	const tool = createA2ATool([{ name: "peer", baseUrl: server.origin }]);
	const execute = tool.execute as unknown as Execute;
	const result = await execute("id", { agent: "peer", message: "hi" });
	assert.match(toolText(result), /a2a error: task rejected/);
});

test("claude_code: workdir 白名单外拒绝、空 workdirs 拒绝、缺 task 拒绝", async (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-agentcalls-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));

	const empty = createClaudeCodeTool({ workdirs: [] });
	assert.match(toolText(await (empty.execute as unknown as Execute)("id", { task: "x" })), /未配置任何允许的工作目录/);

	const tool = createClaudeCodeTool({ workdirs: [dir] });
	const execute = tool.execute as unknown as Execute;
	assert.match(toolText(await execute("id", {})), /task 必填/);
	assert.match(toolText(await execute("id", { task: "t", workdir: "/etc" })), /不在白名单/);

	const missingDir = path.join(dir, "nope");
	assert.match(toolText(await execute("id", { task: "t", workdir: missingDir })), /工作目录不存在/);
});

test("claude_code: taskWorkspace 启用时白名单根目录拒绝（防生成物污染根目录）", async (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-agentcalls-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const workspace = path.join(dir, "tmp");
	fs.mkdirSync(workspace);

	const tool = createClaudeCodeTool({ workdirs: [dir], taskWorkspace: workspace });
	const execute = tool.execute as unknown as Execute;
	const result = await execute("id", { task: "t", workdir: dir });
	assert.match(toolText(result), /根目录/);
});

test("claude_code: workdir 白名单子目录放行（真实 cli 冒烟）", { timeout: 120_000 }, async (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-agentcalls-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const sub = path.join(dir, "project");
	fs.mkdirSync(sub);

	const tool = createClaudeCodeTool({ workdirs: [dir] });
	const execute = tool.execute as unknown as Execute;
	const result = await execute("id", { task: "只回答数字：2+2=?", workdir: sub });
	const text = toolText(result);
	assert.ok(!text.startsWith("ERROR"), `不应报错: ${text.slice(0, 200)}`);
	assert.match(text, /4/);
});

test("claude_code: 绝对路径 bin 不存在时前置报错；SDK spawn 失败归一为 ERROR 文本", async (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-agentcalls-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const missing = path.join(dir, "no-such-claude");
	const tool = createClaudeCodeTool({ workdirs: [dir], bin: missing });
	const execute = tool.execute as unknown as Execute;
	const result = await execute("id", { task: "t" });
	assert.match(toolText(result), /找不到 claude 可执行文件/);

	// 逃生舱名字解析失败：SDK spawn 失败经错误归一返回 ERROR 文本（不崩溃）。
	// fake 模拟真 SDK 的 spawn 失败路径（真实 SDK 行为同为抛错 → 同一归一出口）。
	const { setClaudeQueryImplForTests } = await import("../../tools/claude-sdk.ts");
	setClaudeQueryImplForTests(async function* () {
		throw new Error("spawn no-such-claude-on-path ENOENT");
	});
	try {
		const toolPath = createClaudeCodeTool({ workdirs: [dir], bin: "no-such-claude-on-path" });
		const result2 = await (toolPath.execute as unknown as Execute)("id", { task: "t" });
		assert.match(toolText(result2), /ERROR/);
	} finally {
		setClaudeQueryImplForTests(null);
	}
});

test("claude_code: taskWorkspace 未指定 workdir 时自动新建任务子目录", { timeout: 120_000 }, async (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-agentcalls-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const workspace = path.join(dir, "tmp");
	fs.mkdirSync(workspace);

	const tool = createClaudeCodeTool({ workdirs: [dir], taskWorkspace: workspace });
	const execute = tool.execute as unknown as Execute;
	const result = await execute("id", { task: "只回答数字：3+3=?" });
	const text = toolText(result);
	assert.ok(!text.startsWith("ERROR"), `不应报错: ${text.slice(0, 200)}`);
	assert.match(text, /6/);
	// 任务子目录已创建
	const entries = fs.readdirSync(workspace).filter((n) => n.startsWith("task-"));
	assert.ok(entries.length >= 1, `task- 子目录应存在: ${entries}`);
});
