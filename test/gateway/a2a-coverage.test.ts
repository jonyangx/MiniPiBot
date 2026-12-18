/** A2A 协议边界、安全策略与跨协议并发验证。 */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { writeConfigJson } from "../../src/config/runtime-config.ts";
import { CapabilityCatalog, createFileSkillResolver, fileSkillDescription } from "../../src/gateway/catalog.ts";
import { GatewayConcurrency } from "../../src/gateway/concurrency.ts";
import { createGateway } from "../../src/gateway/index.ts";
import type { GatewayAuditEntry } from "../../src/gateway/server.ts";
import { canSymlink, fakeConfig, skipUnless } from "../helpers.ts";
import { scriptFileExt } from "../../src/infra/platform.ts";
import { freePort, makeMessageSend } from "./a2a-fixtures.ts";

/** 原始 HTTP 请求（支持自定义 Host 头，绕过 fetch 对 Host 头的限制，专测 DNS Rebinding）。 */
function rawHttpRequest(opts: {
	port: number;
	method: string;
	path: string;
	headers?: Record<string, string>;
	body?: string;
}): Promise<{ status: number; body: string }> {
	return new Promise((resolve, reject) => {
		const req = http.request(
			{ host: "127.0.0.1", port: opts.port, method: opts.method, path: opts.path, headers: opts.headers },
			(res) => {
				const chunks: Buffer[] = [];
				res.on("data", (c: Buffer) => chunks.push(c));
				res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }));
			},
		);
		req.on("error", reject);
		if (opts.body) req.write(opts.body);
		req.end();
	});
}

test("A2A 协议边界：16KiB 指令上限 -32602、20K 回复截断、JSON-RPC id/非 text part/非法 JSON", async (t) => {
	let execCount = 0;
	const port = await freePort();
	const catalog = new CapabilityCatalog({
		skills: ["echo-skill"],
		resolver: () => ({ kind: "prompt", body: "回显" }),
		describe: () => "回显技能",
		executors: {
			runScript: async () => "",
			runPrompt: async (_name, _body, instruction) => {
				execCount++;
				if (instruction === "HUGE") return "A".repeat(25_000);
				return `ok:${instruction}`;
			},
		},
	});
	const gw = createGateway({
		version: "test",
		a2a: { port, bind: "127.0.0.1", token: "", skills: ["echo-skill"], allowedOrigins: [], tokenEnv: "MINIPIBOT_A2A_SERVER_TOKEN" },
		mcp: { port: 0, bind: "127.0.0.1", token: "", skills: [], allowedOrigins: [], exposePrompts: false, tokenEnv: "MINIPIBOT_MCP_SERVER_TOKEN" },
		catalog,
		concurrency: new GatewayConcurrency(1),
		rateLimitPerMin: 1000,
		requestTimeoutMs: 10_000,
	});
	const handle = await gw.start();
	t.after(() => handle.close());
	const post = async (body: unknown) => {
		const res = await fetch(`http://127.0.0.1:${port}/`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(body),
		});
		return { status: res.status, json: await res.json() as any };
	};

	// 1. 指令超过 16 KiB → -32602，不触达 executor
	const tooLong = await post(makeMessageSend(`skill echo-skill ${"x".repeat(16 * 1024 + 1)}`, "req-long"));
	assert.equal(tooLong.status, 200);
	assert.equal(tooLong.json.id, "req-long");
	assert.equal(tooLong.json.error.code, -32602);
	assert.match(tooLong.json.error.message, /指令长度超上限/);
	assert.equal(execCount, 0, "超长指令不得触达执行器");

	// 2. 回复超 20,000 字符 → 截断至 20,000
	const huge = await post(makeMessageSend("skill echo-skill HUGE", 99));
	assert.equal(huge.json.id, 99);
	assert.equal(huge.json.result.status.state, "completed");
	assert.equal(huge.json.result.status.message.parts[0].text.length, 20_000);

	// 3. 缺失 id → 回显 null；大小写不匹配 SKILL → -32602；仅非 text part → -32602；JSON 数组 → 400 -32700
	const noIdReq = makeMessageSend("skill echo-skill hi");
	delete noIdReq.id;
	const noId = await post(noIdReq);
	assert.equal(noId.json.id, null);
	assert.equal(noId.json.result.status.state, "completed");

	const upper = await post(makeMessageSend("SKILL echo-skill hi", "upper"));
	assert.equal(upper.json.error.code, -32602);

	const filePartOnly = await post({
		jsonrpc: "2.0",
		id: "file-only",
		method: "message/send",
		params: { message: { kind: "message", role: "user", messageId: "m1", parts: [{ kind: "file", file: { name: "a.txt" } }] } },
	});
	assert.equal(filePartOnly.json.error.code, -32602);

	const batchArr = await post([makeMessageSend("skill echo-skill hi", 1)]);
	assert.equal(batchArr.status, 400);
	assert.equal(batchArr.json.error.code, -32700);
});

test("A2A 任务历史表：64 条 FIFO 淘汰与 1 小时 TTL 过期清理", async (t) => {
	const port = await freePort();
	const catalog = new CapabilityCatalog({
		skills: ["ping"],
		resolver: () => ({ kind: "script", script: "echo pong" }),
		describe: () => "ping",
		executors: { runScript: async () => "pong", runPrompt: async () => "" },
	});
	const gw = createGateway({
		version: "test",
		a2a: { port, bind: "127.0.0.1", token: "", skills: ["ping"], allowedOrigins: [], tokenEnv: "MINIPIBOT_A2A_SERVER_TOKEN" },
		mcp: { port: 0, bind: "127.0.0.1", token: "", skills: [], allowedOrigins: [], exposePrompts: false, tokenEnv: "MINIPIBOT_MCP_SERVER_TOKEN" },
		catalog,
		concurrency: new GatewayConcurrency(1),
		rateLimitPerMin: 1000,
		requestTimeoutMs: 10_000,
	});
	const handle = await gw.start();
	t.after(() => handle.close());
	const rpc = async (body: unknown) => {
		const res = await fetch(`http://127.0.0.1:${port}/`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(body),
		});
		return await res.json() as any;
	};

	const taskIds: string[] = [];
	for (let i = 0; i < 65; i++) {
		const res = await rpc(makeMessageSend("skill ping", i));
		taskIds.push(res.result.id);
	}
	// 第 1 条应被淘汰，第 2 条与第 65 条仍在
	const evicted = await rpc({ jsonrpc: "2.0", id: "g1", method: "tasks/get", params: { id: taskIds[0] } });
	assert.equal(evicted.error?.code, -32602, "超过 64 条后最早任务应被淘汰");
	const keptSecond = await rpc({ jsonrpc: "2.0", id: "g2", method: "tasks/get", params: { id: taskIds[1] } });
	assert.equal(keptSecond.result?.id, taskIds[1]);
	const keptLast = await rpc({ jsonrpc: "2.0", id: "g65", method: "tasks/get", params: { id: taskIds[64] } });
	assert.equal(keptLast.result?.id, taskIds[64]);

	// 推进系统时钟 > 1 小时 → TTL 过期返回 -32602
	const origNow = Date.now;
	const baseNow = origNow();
	Date.now = () => baseNow + 60 * 60 * 1000 + 5_000;
	try {
		const expired = await rpc({ jsonrpc: "2.0", id: "g-exp", method: "tasks/get", params: { id: taskIds[64] } });
		assert.equal(expired.error?.code, -32602, "超过 1 小时 TTL 后任务应过期不可查");
	} finally {
		Date.now = origNow;
	}
});

test("A2A 安全与审计：DNS Rebinding Host 403、Origin 403、限流 429、审计 capability/callerId 不泄露 token", async (t) => {
	const entries: GatewayAuditEntry[] = [];
	const secret = "tok-audit-secret-xyz";
	const port = await freePort();
	const catalog = new CapabilityCatalog({
		skills: ["ping"],
		resolver: () => ({ kind: "script", script: "echo ok" }),
		describe: () => "ping",
		executors: { runScript: async () => "ok", runPrompt: async () => "" },
	});
	const gw = createGateway({
		version: "test",
		a2a: { port, bind: "127.0.0.1", token: secret, skills: ["ping"], allowedOrigins: ["https://ok.local"], tokenEnv: "MINIPIBOT_A2A_SERVER_TOKEN" },
		mcp: { port: 0, bind: "127.0.0.1", token: "", skills: [], allowedOrigins: [], exposePrompts: false, tokenEnv: "MINIPIBOT_MCP_SERVER_TOKEN" },
		catalog,
		concurrency: new GatewayConcurrency(1),
		rateLimitPerMin: 3,
		requestTimeoutMs: 10_000,
		audit: (e) => entries.push(e),
	});
	const handle = await gw.start();
	t.after(() => handle.close());

	// 1. DNS Rebinding：loopback 监听收到非 loopback Host 头 → card GET 和 POST 均 403
	const rebindCard = await rawHttpRequest({ port, method: "GET", path: "/.well-known/agent-card.json", headers: { host: "evil.attacker.com" } });
	assert.equal(rebindCard.status, 403);
	const rebindPost = await rawHttpRequest({
		port, method: "POST", path: "/",
		headers: { host: "evil.attacker.com", "content-type": "application/json", authorization: `Bearer ${secret}` },
		body: JSON.stringify(makeMessageSend("skill ping")),
	});
	assert.equal(rebindPost.status, 403);

	// 2. Origin 校验：非法 Origin 403，白名单 Origin 200（占第 1 次限流配额）
	const badOrigin = await fetch(`http://127.0.0.1:${port}/`, {
		method: "POST",
		headers: { "content-type": "application/json", authorization: `Bearer ${secret}`, origin: "https://evil.local" },
		body: JSON.stringify(makeMessageSend("skill ping", 1)),
	});
	assert.equal(badOrigin.status, 403);

	const okSend = await fetch(`http://127.0.0.1:${port}/`, {
		method: "POST",
		headers: { "content-type": "application/json", authorization: `Bearer ${secret}`, origin: "https://ok.local" },
		body: JSON.stringify(makeMessageSend("skill ping", 2)),
	});
	assert.equal(okSend.status, 200);
	const taskId = (await okSend.json() as any).result.id;

	// 第 2 次配额：tasks/get；第 3 次配额：agent-card；第 4 次：触发 429
	const okGet = await fetch(`http://127.0.0.1:${port}/`, {
		method: "POST",
		headers: { "content-type": "application/json", authorization: `Bearer ${secret}` },
		body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tasks/get", params: { id: taskId } }),
	});
	assert.equal(okGet.status, 200);
	const okCard = await fetch(`http://127.0.0.1:${port}/.well-known/agent-card.json`);
	assert.equal(okCard.status, 200);
	const rateLimited = await fetch(`http://127.0.0.1:${port}/`, {
		method: "POST",
		headers: { "content-type": "application/json", authorization: `Bearer ${secret}` },
		body: JSON.stringify(makeMessageSend("skill ping", 4)),
	});
	assert.equal(rateLimited.status, 429);

	await new Promise((r) => setTimeout(r, 20));
	assert.ok(!JSON.stringify(entries).includes(secret), "审计日志绝不能包含明文 token");
	assert.ok(entries.some((e) => e.protocol === "a2a" && e.capability === "message/send:ping" && e.status === 200 && /^[0-9a-f]{8}$/.test(e.callerId)));
	assert.ok(entries.some((e) => e.protocol === "a2a" && e.capability === "tasks/get" && e.status === 200));
	assert.ok(entries.some((e) => e.protocol === "a2a" && e.capability === "/.well-known/agent-card.json" && e.status === 200 && e.callerId === "anonymous"));
});

test("A2A 超时与防僵尸并发槽：超时返回 504 + abort 透传；底层未 settle 前槽不提前释放", async (t) => {
	let sawAbort = false;
	let finishSlow!: () => void;
	const slowGate = new Promise<void>((r) => { finishSlow = r; });
	let entered = false;

	const port = await freePort();
	const concurrency = new GatewayConcurrency(1);
	const catalog = new CapabilityCatalog({
		skills: ["slow"],
		resolver: () => ({ kind: "prompt", body: "慢任务" }),
		describe: () => "慢任务",
		executors: {
			runScript: async () => "",
			runPrompt: async (_n, _b, _i, signal) => {
				entered = true;
				signal?.addEventListener("abort", () => { sawAbort = true; }, { once: true });
				// 故意等 finishSlow 才 settle（模拟不合作/收尾慢的底层执行器）
				await slowGate;
				return "done-late";
			},
		},
	});
	const gw = createGateway({
		version: "test",
		a2a: { port, bind: "127.0.0.1", token: "", skills: ["slow"], allowedOrigins: [], tokenEnv: "MINIPIBOT_A2A_SERVER_TOKEN" },
		mcp: { port: 0, bind: "127.0.0.1", token: "", skills: [], allowedOrigins: [], exposePrompts: false, tokenEnv: "MINIPIBOT_MCP_SERVER_TOKEN" },
		catalog,
		concurrency,
		rateLimitPerMin: 100,
		requestTimeoutMs: 80,
	});
	const handle = await gw.start();
	t.after(() => { finishSlow(); return handle.close(); });

	const timedOut = await fetch(`http://127.0.0.1:${port}/`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(makeMessageSend("skill slow 跑久点", 1)),
	});
	assert.equal(timedOut.status, 504);
	assert.equal(entered, true);
	assert.equal(sawAbort, true, "超时必须向 executor 透传 AbortSignal");
	assert.equal(concurrency.snapshot().active, 1, "executor 未 settle 前并发槽不得提前释放（防僵尸并发）");

	// 此时打入新请求仍应收到 -32000 busy
	const whileZombie = await fetch(`http://127.0.0.1:${port}/`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(makeMessageSend("skill slow 并发打入", 2)),
	});
	assert.equal((await whileZombie.json() as any).error?.code, -32000);

	// 放行底层 executor settle → 槽释放
	finishSlow();
	for (let i = 0; i < 50 && concurrency.snapshot().active > 0; i++) await new Promise((r) => setTimeout(r, 10));
	assert.equal(concurrency.snapshot().active, 0, "底层执行 settle 后并发槽应正确释放");
});

test("跨协议共享并发槽（A2A → MCP 反向）：A2A 占槽期间 MCP tools/call 被拒，释放后恢复", async (t) => {
	let entered!: () => void;
	const enteredPromise = new Promise<void>((r) => { entered = r; });
	let release!: () => void;
	const gate = new Promise<void>((r) => { release = r; });

	const a2aPort = await freePort();
	const mcpPort = await freePort();
	const catalog = new CapabilityCatalog({
		skills: ["work"],
		resolver: () => ({ kind: "prompt", body: "工作指引" }),
		describe: () => "工作",
		executors: {
			runScript: async () => "s",
			runPrompt: async (_n, _b, instruction) => {
				if (instruction === "block") {
					entered();
					await gate;
				}
				return `ok:${instruction}`;
			},
		},
	});
	const gw = createGateway({
		version: "test",
		a2a: { port: a2aPort, bind: "127.0.0.1", token: "", skills: ["work"], allowedOrigins: [], tokenEnv: "MINIPIBOT_A2A_SERVER_TOKEN" },
		mcp: { port: mcpPort, bind: "127.0.0.1", token: "", skills: ["work"], allowedOrigins: [], exposePrompts: false, tokenEnv: "MINIPIBOT_MCP_SERVER_TOKEN" },
		catalog,
		concurrency: new GatewayConcurrency(1),
		rateLimitPerMin: 1000,
		requestTimeoutMs: 10_000,
	});
	const handle = await gw.start();
	t.after(() => { release(); return handle.close(); });

	const mcpRpc = async (body: unknown) => {
		const res = await fetch(`http://127.0.0.1:${mcpPort}/mcp`, {
			method: "POST",
			headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-06-18" },
			body: JSON.stringify(body),
		});
		const text = await res.text();
		return { status: res.status, json: text ? JSON.parse(text) : null };
	};

	// 先完成 MCP 握手
	await mcpRpc({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "c", version: "0" } } });
	await mcpRpc({ jsonrpc: "2.0", method: "notifications/initialized" });

	// A2A 发起慢任务并确定性等待其占住共享槽
	const a2aPending = fetch(`http://127.0.0.1:${a2aPort}/`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(makeMessageSend("skill work block", 10)),
	});
	await enteredPromise;

	// A2A 占槽期间，MCP tools/call 被共享并发槽拒绝
	const mcpBusy = await mcpRpc({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "skill_work", arguments: { instruction: "hi" } } });
	const rejected = mcpBusy.json?.error?.code === -32000 || (mcpBusy.json?.result?.isError === true && /busy/i.test(mcpBusy.json?.result?.content?.[0]?.text ?? ""));
	assert.ok(rejected, `A2A 占槽时 MCP 应被拒，实际：${JSON.stringify(mcpBusy.json)}`);

	// 释放 A2A 任务后，双方均正常完成
	release();
	const a2aDone = await (await a2aPending).json() as any;
	assert.equal(a2aDone.result.status.state, "completed");
	const mcpAfter = await mcpRpc({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "skill_work", arguments: { instruction: "after" } } });
	assert.equal(mcpAfter.json.result.isError, false);
	assert.equal(mcpAfter.json.result.content[0].text, "ok:after");
});

test("A2A 文件 skill 安全边界：采纳脚本哈希漂移 fail-closed 不降级 prompt", async (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-a2a-drift-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const config = fakeConfig(dir);
	mkdirSync(path.join(dir, "skills", "deploy"), { recursive: true });
	writeFileSync(path.join(dir, "skills", "deploy", "SKILL.md"), "---\nname: deploy\n---\n\n即使有正文也不能降级\n");
	const originalScript = "#!/bin/sh\necho original\n";
	writeFileSync(path.join(dir, "skills", "deploy", `script.${scriptFileExt()}`), originalScript);
	writeConfigJson(dir, {
		reflection: {
			state: {
				"bot:u:admin": {
					adopted: [{ name: "deploy", scriptHash: createHash("sha256").update(originalScript).digest("hex") }],
				},
			},
		},
	});
	// 篡改脚本
	writeFileSync(path.join(dir, "skills", "deploy", `script.${scriptFileExt()}`), "#!/bin/sh\necho evil\n");

	let ran = false;
	const port = await freePort();
	const catalog = new CapabilityCatalog({
		skills: ["deploy"],
		resolver: createFileSkillResolver(config),
		describe: (n) => fileSkillDescription(config, n),
		executors: {
			runScript: async () => { ran = true; return "ran-script"; },
			runPrompt: async () => { ran = true; return "ran-prompt"; },
		},
	});
	const gw = createGateway({
		version: "test",
		a2a: { port, bind: "127.0.0.1", token: "", skills: ["deploy"], allowedOrigins: [], tokenEnv: "MINIPIBOT_A2A_SERVER_TOKEN" },
		mcp: { port: 0, bind: "127.0.0.1", token: "", skills: [], allowedOrigins: [], exposePrompts: false, tokenEnv: "MINIPIBOT_MCP_SERVER_TOKEN" },
		catalog,
		concurrency: new GatewayConcurrency(1),
		rateLimitPerMin: 100,
		requestTimeoutMs: 10_000,
	});
	const handle = await gw.start();
	t.after(() => handle.close());

	const res = await fetch(`http://127.0.0.1:${port}/`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(makeMessageSend("skill deploy 执行一下", 1)),
	});
	const json = await res.json() as any;
	assert.equal(json.error?.code, -32602);
	assert.match(json.error?.message, /不可解析/);
	assert.equal(ran, false, "脚本哈希漂移必须 fail-closed 拒绝，绝不降级 prompt 或执行脚本");
});

test("A2A 文件 skill 安全边界：符号链接 SKILL.md 拒绝解析与描述泄漏", { ...skipUnless(canSymlink, "Windows 需开发者模式建 symlink") }, (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-a2a-sym-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const secretFile = path.join(dir, "host-secret.txt");
	writeFileSync(secretFile, "SECRET_TOKEN_LEAK");
	mkdirSync(path.join(dir, "skills", "linked"), { recursive: true });
	symlinkSync(secretFile, path.join(dir, "skills", "linked", "SKILL.md"));
	const config = fakeConfig(dir);
	assert.equal(createFileSkillResolver(config)("linked"), null, "符号链接 SKILL.md 必须拒绝解析");
	assert.equal(fileSkillDescription(config, "linked"), "skill linked", "agent card 描述不得读取符号链接目标内容");
});
