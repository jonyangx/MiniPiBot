/**
 * A2A 0.3 入站 server：协议（agent card 双路径 / message/send / tasks/get / JSON-RPC 错误码）、
 * skill 白名单（调用范围限定）、Bearer 认证、单并发 busy、body 上限、非 loopback fail-closed。
 * 执行层注入 fake（HTTP/协议/门禁全真验证，LLM/脚本内核另有各自测试）。
 */
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { randomUUID } from "node:crypto";
import { createA2aServer, createFileSkillResolver, fileSkillDescription } from "../../src/channel/a2a-server.ts";
import { fakeConfig } from "../helpers.ts";

interface Harness {
	endpoint: string;
	close(): Promise<void>;
	send(body: unknown): Promise<{ status: number; json: any }>;
	get(url: string): Promise<{ status: number; json: any }>;
}

async function startServer(over: {
	skills?: string[];
	token?: string;
	bind?: string;
	resolveSkill?: (name: string) => { kind: "script" | "prompt"; script?: string; body?: string } | null;
	executors?: { runScript?: (n: string, s: string) => Promise<string>; runPrompt?: (n: string, b: string, i: string) => Promise<string> };
}): Promise<Harness> {
	const calls: Array<{ kind: "script" | "prompt"; name: string; detail: string }> = [];
	const server = createA2aServer({
		port: 0,
		bind: over.bind ?? "127.0.0.1",
		token: over.token ?? "",
		skills: over.skills ?? ["weather"],
		skillDescriptions: { weather: "查天气" },
		resolveSkill: over.resolveSkill ?? ((name) => (name === "weather" ? { kind: "prompt", body: "# 查天气指引" } : null)),
		executors: {
			runScript: over.executors?.runScript ?? (async (name, script) => { calls.push({ kind: "script", name, detail: script }); return `script-ok:${name}`; }),
			runPrompt: over.executors?.runPrompt ?? (async (name, body, instruction) => { calls.push({ kind: "prompt", name, detail: `${body}|${instruction}` }); return `answer:${instruction}`; }),
		},
		version: "test",
	});
	const handle = await server.start();
	const base = `http://127.0.0.1:${handle.port}`;
	const doFetch = async (url: string, init?: RequestInit) => {
		const res = await fetch(url, { ...init, signal: AbortSignal.timeout(5_000) });
		return { status: res.status, json: await res.json().catch(() => null) };
	};
	return {
		endpoint: base,
		close: handle.close,
		send: (body) => doFetch(`${base}/`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
		get: (url) => doFetch(url),
	};
}

const messageSend = (text: string, id: string | number = 1) => ({
	jsonrpc: "2.0",
	id,
	method: "message/send",
	params: {
		configuration: { blocking: true },
		message: { kind: "message", role: "user", messageId: randomUUID(), parts: [{ kind: "text", text }] },
	},
});

test("agent card：两个 well-known 路径同卡，skills 列表即暴露范围", async (t) => {
	const h = await startServer({ skills: ["weather", "report"] });
	t.after(() => h.close());
	for (const p of ["/.well-known/agent-card.json", "/.well-known/agent.json"]) {
		const { status, json } = await h.get(`${h.endpoint}${p}`);
		assert.equal(status, 200);
		assert.equal(json.name, "minipibot");
		assert.equal(json.capabilities.streaming, false);
		assert.deepEqual(json.skills.map((s: { id: string }) => s.id).sort(), ["report", "weather"]);
		assert.match(json.description, /skill <name> <instruction>/);
	}
});

test("message/send：prompt skill 执行并返回终态 Task（completed）", async (t) => {
	const h = await startServer({});
	t.after(() => h.close());
	const { status, json } = await h.send(messageSend("skill weather 今天深圳天气如何"));
	assert.equal(status, 200);
	assert.equal(json.id, 1);
	assert.equal(json.result.kind, "task");
	assert.equal(json.result.status.state, "completed");
	const text = json.result.status.message.parts[0].text;
	assert.equal(text, "answer:今天深圳天气如何");
	assert.ok(json.result.id, "task id");
});

test("消息格式与白名单：非 skill 前缀 / 名单外 skill / 无指令均 -32602", async (t) => {
	const h = await startServer({ skills: ["weather"] });
	t.after(() => h.close());
	for (const [text, re] of [
		["随便聊聊", /skill <name>/],
		["skill news 今天的新闻", /不在 A2A 暴露名单/],
	] as const) {
		const { json } = await h.send(messageSend(text));
		assert.equal(json.error.code, -32602, text);
		assert.match(json.error.message, re);
	}
	// prompt skill 省略指令 → -32602
	const { json } = await h.send(messageSend("skill weather"));
	assert.equal(json.error.code, -32602);
	assert.match(json.error.message, /需要指令/);
	// 名单内但本地不可解析
	const h2 = await startServer({ skills: ["ghost"], resolveSkill: () => null });
	t.after(() => h2.close());
	const r2 = await h2.send(messageSend("skill ghost 干活"));
	assert.match(r2.json.error.message, /不可解析/);
});

test("script skill：固定脚本分流（resolveSkill kind=script），SKILL.md 正文存在也可走 script", async (t) => {
	const h = await startServer({
		skills: ["backup"],
		resolveSkill: () => ({ kind: "script", script: "echo backup" }),
	});
	t.after(() => h.close());
	const { json } = await h.send(messageSend("skill backup"));
	assert.equal(json.result.status.state, "completed");
	assert.equal(json.result.status.message.parts[0].text, "script-ok:backup");
});

test("执行失败：Task state=failed 带错误信息（不是 JSON-RPC error）", async (t) => {
	const h = await startServer({
		skills: ["boom"],
		resolveSkill: () => ({ kind: "prompt", body: "x" }),
		executors: { runPrompt: async () => { throw new Error("LLM 超时"); } },
	});
	t.after(() => h.close());
	const { json } = await h.send(messageSend("skill boom 指令"));
	assert.equal(json.result.status.state, "failed");
	assert.match(json.result.status.message.parts[0].text, /LLM 超时/);
});

test("tasks/get：取回最近任务；未知 id 报错；method not found 报 -32601", async (t) => {
	const h = await startServer({});
	t.after(() => h.close());
	const sent = await h.send(messageSend("skill weather 你好"));
	const taskId = sent.json.result.id;
	const got = await h.send({ jsonrpc: "2.0", id: 2, method: "tasks/get", params: { id: taskId } });
	assert.equal(got.json.result.id, taskId);
	assert.equal(got.json.result.status.state, "completed");
	const unknown = await h.send({ jsonrpc: "2.0", id: 3, method: "tasks/get", params: { id: "nope" } });
	assert.equal(unknown.json.error.code, -32602);
	const nf = await h.send({ jsonrpc: "2.0", id: 4, method: "message/stream", params: {} });
	assert.equal(nf.json.error.code, -32601);
});

test("Bearer 认证：配置 token 后未带/错 token 均 401；对则放行（card GET 免认证）", async (t) => {
	const h = await startServer({ token: "s3cret" });
	t.after(() => h.close());
	const no = await fetch(h.endpoint + "/", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(messageSend("skill weather hi")) });
	assert.equal(no.status, 401);
	assert.equal((await no.json()).error.code, -32001);
	const bad = await fetch(h.endpoint + "/", { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer wrong" }, body: JSON.stringify(messageSend("skill weather hi")) });
	assert.equal(bad.status, 401);
	const ok = await fetch(h.endpoint + "/", { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer s3cret" }, body: JSON.stringify(messageSend("skill weather hi")) });
	assert.equal(ok.status, 200);
	assert.equal((await ok.json()).result.status.state, "completed");
	const card = await h.get(`${h.endpoint}/.well-known/agent-card.json`);
	assert.equal(card.status, 200, "card 探测免认证");
});

test("单并发 busy：执行中第二个请求 -32000", async (t) => {
	let release!: () => void;
	const gate = new Promise<void>((r) => { release = r; });
	const h = await startServer({
		executors: { runPrompt: async () => { await gate; return "slow"; } },
	});
	t.after(() => h.close());
	const first = h.send(messageSend("skill weather 慢任务"));
	const second = await h.send(messageSend("skill weather 第二个"));
	assert.equal(second.json.error.code, -32000);
	assert.match(second.json.error.message, /busy/);
	release();
	const done = await first;
	assert.equal(done.json.result.status.state, "completed");
});

test("非 loopback 绑定且无 token：start fail-closed 拒绝", async () => {
	const server = createA2aServer({
		port: 0, bind: "0.0.0.0", token: "", skills: ["x"],
		skillDescriptions: {}, resolveSkill: () => null,
		executors: { runScript: async () => "", runPrompt: async () => "" }, version: "t",
	});
	await assert.rejects(() => server.start(), /MINIPIBOT_A2A_SERVER_TOKEN/);
});

test("请求体超 256KB → 413；非 JSON → 400；GET 非卡片路径 → 405", async (t) => {
	const h = await startServer({});
	t.after(() => h.close());
	const big = await fetch(h.endpoint + "/", { method: "POST", headers: { "content-type": "application/json" }, body: "x".repeat(300 * 1024) });
	assert.equal(big.status, 413);
	const bad = await fetch(h.endpoint + "/", { method: "POST", body: "not json" });
	assert.equal(bad.status, 400);
	const get = await h.get(`${h.endpoint}/random`);
	assert.equal(get.status, 405);
});

test("生产 skill 解析器：script 哈希校验优先、SKILL.md 正文剥 frontmatter、缺失返回 null", (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-a2a-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const config = fakeConfig(dir);
	// skill-a：只有 SKILL.md（frontmatter + 正文）→ prompt
	mkdirSync(path.join(dir, "skills", "skill-a"), { recursive: true });
	writeFileSync(path.join(dir, "skills", "skill-a", "SKILL.md"), `---\nname: skill-a\ndescription: 描述甲\n---\n\n正文指令甲\n`);
	const resolver = createFileSkillResolver(config);
	const a = resolver("skill-a");
	assert.equal(a?.kind, "prompt");
	assert.equal(a?.body, "正文指令甲");
	assert.equal(resolver("skill-b"), null, "无 SKILL.md 的返回 null");
	assert.equal(resolver("../escape"), null, "非法名返回 null");
	// description：frontmatter description 优先，缺失时正文首行
	assert.equal(fileSkillDescription(config, "skill-a"), "描述甲");
	writeFileSync(path.join(dir, "skills", "skill-a", "SKILL.md"), `---\nname: skill-a\n---\n\n首行摘要\n`);
	assert.equal(fileSkillDescription(config, "skill-a"), "首行摘要");
	// script 解析路径：已安装 skill 带 script.sh 时按需自动固化（哈希 pin）→ script 形态；
	// 内容漂移（被改写）后哈希不匹配 → 回落 prompt 形态（不执行漂移脚本）。
	const script = "#!/bin/bash\necho hi\n";
	writeFileSync(path.join(dir, "skills", "skill-a", "script.sh"), script);
	const asScript = resolver("skill-a");
	assert.equal(asScript?.kind, "script", "带 script.sh 的已安装 skill 自动固化后按 script 形态解析");
	assert.equal(asScript?.script, script);
	writeFileSync(path.join(dir, "skills", "skill-a", "script.sh"), "#!/bin/bash\necho tampered\n");
	const drifted = resolver("skill-a");
	assert.equal(drifted?.kind, "prompt", "script.sh 内容漂移 → 哈希不匹配 → 回落 prompt（不执行）");
});
