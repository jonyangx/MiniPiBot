/**
 * A2A 0.3 协议（BRD-015 R4 迁移自 test/channel/a2a-server.test.ts）：
 * 协议（agent card 双路径 / message/send / tasks/get / JSON-RPC 错误码）、skill 白名单、
 * Bearer 认证、单并发 busy、body 上限、非 loopback fail-closed——断言零修改通过（零破坏兼容）。
 * 另加：/a2a 别名路径、MINIPIBOT_GATEWAY_SKILLS 配置回落与 config.json 明文 token 拒绝。
 * 执行层注入 fake（HTTP/协议/门禁全真验证，LLM/脚本内核另有各自测试）。
 */
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import net from "node:net";
import { test } from "node:test";
import { randomUUID } from "node:crypto";
import { createGateway } from "../../src/gateway/index.ts";
import { CapabilityCatalog, createFileSkillResolver, fileSkillDescription } from "../../src/gateway/catalog.ts";
import { GatewayConcurrency } from "../../src/gateway/concurrency.ts";
import { fakeConfig } from "../helpers.ts";
import { scriptFileExt } from "../../src/infra/platform.ts";

/** 取一个空闲端口（gateway 语义：port 0 = 协议未启用；测试用临时空闲端口模拟「启用」）。 */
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

interface Harness {
	endpoint: string;
	close(): Promise<void>;
	send(body: unknown, headers?: Record<string, string>): Promise<{ status: number; json: any }>;
	get(url: string, headers?: Record<string, string>): Promise<{ status: number; json: any }>;
}

async function startServer(over: {
	skills?: string[];
	token?: string;
	bind?: string;
	callers?: Array<{ name: string; tokenEnv: string; protocols?: string[]; skills?: string[] }>;
	resolveSkill?: (name: string) => { kind: "script" | "prompt"; script?: string; body?: string } | null;
	executors?: { runScript?: (n: string, s: string) => Promise<string>; runPrompt?: (n: string, b: string, i: string) => Promise<string> };
}): Promise<Harness> {
	const calls: Array<{ kind: "script" | "prompt"; name: string; detail: string }> = [];
	const skills = over.skills ?? ["weather"];
	const catalog = new CapabilityCatalog({
		skills,
		resolver: over.resolveSkill ?? ((name) => (name === "weather" ? { kind: "prompt", body: "# 查天气指引" } : null)),
		describe: (name) => (name === "weather" ? "查天气" : `skill ${name}`),
		executors: {
			runScript: over.executors?.runScript ?? (async (name, script) => { calls.push({ kind: "script", name, detail: script }); return `script-ok:${name}`; }),
			runPrompt: over.executors?.runPrompt ?? (async (name, body, instruction) => { calls.push({ kind: "prompt", name, detail: `${body}|${instruction}` }); return `answer:${instruction}`; }),
		},
	});
	const gateway = createGateway({
		version: "test",
		callers: over.callers,
		a2a: { port: await freePort(), bind: over.bind ?? "127.0.0.1", token: over.token ?? "", skills, allowedOrigins: [], tokenEnv: "MINIPIBOT_A2A_SERVER_TOKEN" },
		mcp: { port: 0, bind: "127.0.0.1", token: "", skills: [], allowedOrigins: [], exposePrompts: false, tokenEnv: "MINIPIBOT_MCP_SERVER_TOKEN" },
		catalog,
		concurrency: new GatewayConcurrency(1),
		rateLimitPerMin: 10_000,
		requestTimeoutMs: 30_000,
	});
	const handle = await gateway.start();
	const a2a = handle.endpoints.find((e) => e.protocol === "a2a")!;
	const base = `http://127.0.0.1:${a2a.port}`;
	const doFetch = async (url: string, init?: RequestInit) => {
		const res = await fetch(url, { ...init, signal: AbortSignal.timeout(5_000) });
		return { status: res.status, json: await res.json().catch(() => null) };
	};
	return {
		endpoint: base,
		close: () => handle.close(),
		send: (body, headers: Record<string, string> = {}) =>
			doFetch(`${base}/`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) }),
		get: (url, headers: Record<string, string> = {}) => doFetch(url, { headers }),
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

test("R7.1 caller 投影：agent card 与 message/send 按 caller.skills 裁剪；越权与名单外同路径拒绝（不泄漏存在性）", async (t) => {
	const prevToken = process.env.MPB_CI_TOKEN;
	process.env.MPB_CI_TOKEN = "ci-secret-1";
	t.after(() => {
		if (prevToken === undefined) delete process.env.MPB_CI_TOKEN;
		else process.env.MPB_CI_TOKEN = prevToken;
	});
	const h = await startServer({
		skills: ["weather", "report"],
		token: "pub-token",
		callers: [{ name: "ci", tokenEnv: "MPB_CI_TOKEN", skills: ["weather"] }],
	});
	t.after(() => h.close());
	const ci = { authorization: "Bearer ci-secret-1" };
	const pub = { authorization: "Bearer pub-token" };

	// agent card：caller 视野 = 生效名单；公共 token 看协议全名单
	const ciCard = await h.get(`${h.endpoint}/.well-known/agent-card.json`, ci);
	assert.deepEqual(ciCard.json.skills.map((s: { id: string }) => s.id), ["weather"], "caller card 只列生效名单");
	const pubCard = await h.get(`${h.endpoint}/.well-known/agent-card.json`, pub);
	assert.deepEqual(pubCard.json.skills.map((s: { id: string }) => s.id).sort(), ["report", "weather"], "公共 token 看全名单");

	// caller 调生效名单内 skill → 正常执行
	const ok = await h.send(messageSend("skill weather 今天天气"), ci);
	assert.equal(ok.json.result?.status?.state, "completed", `生效名单内可调：${JSON.stringify(ok.json)}`);

	// caller 调协议名单内但 caller.skills 外的 skill → 拒绝文案的「可调用」列表只回显生效名单
	// （请求名回显是调用方自己供的，不算泄漏；旧实现此处会回显全名单 weather, report = 泄漏）
	const leaked = await h.send(messageSend("skill report 月报"), ci);
	assert.equal(leaked.json.error?.code, -32602);
	const leakedMsg = String(leaked.json.error?.message);
	assert.match(leakedMsg, /可调用：weather$/, `回显列表只含生效名单：${leakedMsg}`);
	assert.ok(!leakedMsg.split("可调用：")[1]?.includes("report"), `可调用列表不得含视野外名字：${leakedMsg}`);

	// 名单外 skill 同一错误码与文案形态（同路径拒绝——caller 无法借错误差异探测名单）
	const outside = await h.send(messageSend("skill ghost 探测"), ci);
	assert.equal(outside.json.error?.code, leaked.json.error?.code, "越权与名单外同错误码");
	assert.match(String(outside.json.error?.message), /不在 A2A 暴露名单/);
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
	let entered!: () => void;
	const enteredPromise = new Promise<void>((r) => { entered = r; });
	let release!: () => void;
	const gate = new Promise<void>((r) => { release = r; });
	const h = await startServer({
		executors: { runPrompt: async () => { entered(); await gate; return "slow"; } },
	});
	t.after(() => { release(); return h.close(); });
	const first = h.send(messageSend("skill weather 慢任务"));
	await enteredPromise;
	const second = await h.send(messageSend("skill weather 第二个"));
	assert.equal(second.json.error.code, -32000);
	assert.match(second.json.error.message, /busy/);
	release();
	const done = await first;
	assert.equal(done.json.result.status.state, "completed");
});

test("非 loopback 绑定且无 token：start fail-closed 拒绝", async () => {
	const gateway = createGateway({
		version: "t",
		a2a: { port: await freePort(), bind: "0.0.0.0", token: "", skills: ["x"], allowedOrigins: [], tokenEnv: "MINIPIBOT_A2A_SERVER_TOKEN" },
		mcp: { port: 0, bind: "127.0.0.1", token: "", skills: [], allowedOrigins: [], exposePrompts: false, tokenEnv: "MINIPIBOT_MCP_SERVER_TOKEN" },
		catalog: new CapabilityCatalog({ skills: ["x"], resolver: () => null, describe: () => "x", executors: { runScript: async () => "", runPrompt: async () => "" } }),
		concurrency: new GatewayConcurrency(1),
		rateLimitPerMin: 60,
		requestTimeoutMs: 30_000,
	});
	await assert.rejects(() => gateway.start(), /MINIPIBOT_A2A_SERVER_TOKEN/);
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

// ---- BRD-015 新增：/a2a 别名路径 + /healthz 探针 ----

test("R1/R4：POST /a2a 与 POST / 同义处理；GET /healthz 免认证返回最小载荷", async (t) => {
	const h = await startServer({ token: "k1" });
	t.after(() => h.close());
	const alias = await fetch(`${h.endpoint}/a2a`, { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer k1" }, body: JSON.stringify(messageSend("skill weather 别名路径")) });
	assert.equal(alias.status, 200);
	assert.equal((await alias.json()).result.status.state, "completed");
	const health = await h.get(`${h.endpoint}/healthz`);
	assert.equal(health.status, 200);
	assert.deepEqual(health.json, { status: "ok", protocol: "a2a", version: "test" }, "healthz 固定最小载荷（不泄露名单/运行态）");
});

// ---- BRD-015 R6：配置向后兼容（旧环境变量一等配置项 + gatewaySkills 回落 + 明文 token 拒写） ----

test("配置兼容：MINIPIBOT_A2A_SKILLS 优先于 MINIPIBOT_GATEWAY_SKILLS；MCP 未配名单回落全局", async (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-gw-cfg-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const saved = { ...process.env };
	try {
		process.env.MINIPIBOT_STATE_DIR = dir;
		process.env.MINIPIBOT_GATEWAY_SKILLS = "alpha,beta";
		process.env.MINIPIBOT_A2A_SKILLS = "alpha-only";
		delete process.env.MINIPIBOT_MCP_SKILLS;
		const { loadConfig } = await import("../../src/config/config.ts");
		const config = loadConfig();
		assert.deepEqual(config.a2aSkills, ["alpha-only"], "A2A 显式名单优先");
		assert.deepEqual(config.mcpSkills, ["alpha", "beta"], "MCP 未配名单回落 gatewaySkills");
		assert.equal(config.gatewayMaxConcurrency, 1);
		assert.equal(config.gatewayRateLimit, 60);
		// BRD-021 R4：Gateway 入站单请求超时独立调参（env > config.json > 默认 600000）。
		assert.equal(config.gatewayRequestTimeoutMs, 600000, "默认 10min（与聊天轮超时解耦）");
		process.env.MINIPIBOT_GATEWAY_REQUEST_TIMEOUT_MS = "5000";
		assert.equal(loadConfig().gatewayRequestTimeoutMs, 5000, "env 覆盖生效");
		delete process.env.MINIPIBOT_GATEWAY_REQUEST_TIMEOUT_MS;
		writeFileSync(path.join(dir, "config.json"), JSON.stringify({ gateway: { requestTimeoutMs: 45000 } }), { mode: 0o600 });
		assert.equal(loadConfig().gatewayRequestTimeoutMs, 45000, "config.json 分层生效");
		writeFileSync(path.join(dir, "config.json"), JSON.stringify({ gateway: { requestTimeoutMs: -1 } }), { mode: 0o600 });
		assert.throws(() => loadConfig(), /requestTimeoutMs/, "schema fail-closed 拒非法值");
	} finally {
		for (const k of Object.keys(process.env)) {
			if (!(k in saved)) delete process.env[k];
			else process.env[k] = saved[k]!;
		}
	}
});

test("R6：config.json gateway 段明文 token 启动即拒（fail-closed）；非法并发值同样拒", async (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-gw-tok-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const saved = { ...process.env };
	try {
		process.env.MINIPIBOT_STATE_DIR = dir;
		for (const k of ["MINIPIBOT_GATEWAY_TOKEN", "MINIPIBOT_A2A_SKILLS", "MINIPIBOT_GATEWAY_SKILLS", "MINIPIBOT_MCP_SKILLS"]) delete process.env[k];
		writeFileSync(path.join(dir, "config.json"), JSON.stringify({ gateway: { mcpServerToken: "plaintext-leak" } }), { mode: 0o600 });
		const { loadConfig } = await import("../../src/config/config.ts");
		assert.throws(() => loadConfig(), /拒绝明文凭据/);
		writeFileSync(path.join(dir, "config.json"), JSON.stringify({ gateway: { maxConcurrency: 8 } }), { mode: 0o600 });
		assert.throws(() => loadConfig(), /maxConcurrency/);
	} finally {
		for (const k of Object.keys(process.env)) {
			if (!(k in saved)) delete process.env[k];
			else process.env[k] = saved[k]!;
		}
	}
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
	// script 哈希校验路径（readAdoptedScript 在 skill-proposals.json 无记录时返回 null → 回落 prompt）
	const script = "#!/bin/bash\necho hi\n";
	writeFileSync(path.join(dir, "skills", "skill-a", `script.${scriptFileExt()}`), script);
	const stillPrompt = resolver("skill-a");
	assert.equal(stillPrompt?.kind, "prompt", "未采纳（无 pin）的脚本文件不构成 script skill");
});
