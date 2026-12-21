/**
 * MCP 协议适配器（BRD-015 R5）：官方 SDK Streamable HTTP（无状态 JSON 模式）——
 * initialize → tools/list → tools/call（script/prompt）→ 白名单外拒绝 → 非法参数拒绝 →
 * Origin 403 → Bearer 401；Prompts 投影（P1）；跨协议共享并发槽（UC-003）。
 * 标准裸 JSON-RPC 调用（BRD 验收允许的两种客户端形态之一）。
 */
import assert from "node:assert/strict";
import net from "node:net";
import { test } from "node:test";
import { createGateway } from "../../src/gateway/index.ts";
import { CapabilityCatalog } from "../../src/gateway/catalog.ts";
import { GatewayConcurrency } from "../../src/gateway/concurrency.ts";
import { mcpSdkLoaded } from "../../src/gateway/protocols/mcp.ts";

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
	mcpPort: number;
	a2aPort: number;
	close(): Promise<void>;
	rpc(body: unknown, headers?: Record<string, string>): Promise<{ status: number; json: any }>;
}

const calls: Array<{ skill: string; body: string; instruction: string }> = [];

async function startMcp(over: { skills?: string[]; token?: string; allowedOrigins?: string[]; exposePrompts?: boolean; slow?: boolean; callers?: Array<{ name: string; tokenEnv: string; protocols?: string[]; skills?: string[] }> } = {}): Promise<Harness> {
	calls.length = 0;
	const skills = over.skills ?? ["health", "digest"];
	const catalog = new CapabilityCatalog({
		skills,
		resolver: (name) => {
			if (name === "health") return { kind: "script", script: "echo health" };
			if (name === "digest") return { kind: "prompt", body: "# 摘要指引" };
			return null;
		},
		describe: (name) => (name === "health" ? "巡检脚本" : "日志摘要"),
		executors: {
			runScript: async (skillName) => { calls.push({ skill: skillName, body: "", instruction: "" }); return `script-ok:${skillName}`; },
			runPrompt: async (skillName, body, instruction) => {
				calls.push({ skill: skillName, body, instruction });
				if (over.slow) await new Promise((r) => setTimeout(r, 1_000));
				return `answer:${instruction}`;
			},
		},
	});
	const gateway = createGateway({
		version: "test",
		callers: over.callers,
		a2a: { port: await freePort(), bind: "127.0.0.1", token: over.token ?? "", skills, allowedOrigins: over.allowedOrigins ?? [], tokenEnv: "MINIPIBOT_A2A_SERVER_TOKEN" },
		mcp: { port: await freePort(), bind: "127.0.0.1", token: over.token ?? "", skills, allowedOrigins: over.allowedOrigins ?? [], exposePrompts: over.exposePrompts ?? false, tokenEnv: "MINIPIBOT_MCP_SERVER_TOKEN" },
		catalog,
		concurrency: new GatewayConcurrency(1),
		rateLimitPerMin: 10_000,
		requestTimeoutMs: 30_000,
	});
	const handle = await gateway.start();
	const mcpPort = handle.endpoints.find((e) => e.protocol === "mcp")!.port;
	const a2aPort = handle.endpoints.find((e) => e.protocol === "a2a")!.port;
	const base = `http://127.0.0.1:${mcpPort}/mcp`;
	return {
		mcpPort, a2aPort,
		close: () => handle.close(),
		rpc: async (body, headers = {}) => {
			const res = await fetch(base, {
				method: "POST",
				headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers },
				body: JSON.stringify(body),
				signal: AbortSignal.timeout(10_000),
			});
			const text = await res.text();
			const json = text ? JSON.parse(text.split("\n").filter((l) => l.startsWith("data:")).pop()?.slice(5).trim() || text) : null;
			return { status: res.status, json };
		},
	};
}

const initialize = (id: number | string = 1) => ({
	jsonrpc: "2.0", id, method: "initialize",
	params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test-client", version: "0" } },
});
const VERSION_HEADERS = { "mcp-protocol-version": "2025-06-18" };

async function handshake(h: Harness, headers: Record<string, string> = {}): Promise<void> {
	const init = await h.rpc(initialize(), headers);
	assert.equal(init.status, 200, `initialize 失败：${JSON.stringify(init.json)}`);
	const notified = await h.rpc({ jsonrpc: "2.0", method: "notifications/initialized" }, headers);
	assert.equal(notified.status, 202, "notifications/initialized → 202");
}

test("R5：initialize → tools/list（skill_<name> 映射）→ tools/call script 与 prompt", async (t) => {
	const h = await startMcp();
	t.after(() => h.close());
	await handshake(h, VERSION_HEADERS);
	const list = await h.rpc({ jsonrpc: "2.0", id: 2, method: "tools/list" }, VERSION_HEADERS);
	assert.equal(list.status, 200);
	const names = list.json.result.tools.map((tool: { name: string }) => tool.name).sort();
	assert.deepEqual(names, ["skill_digest", "skill_health"]);
	assert.equal(list.json.result.tools.find((tool: { name: string }) => tool.name === "skill_health").description, "巡检脚本");
	// script 类：无参调用
	const callScript = await h.rpc({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "skill_health", arguments: {} } }, VERSION_HEADERS);
	assert.equal(callScript.status, 200);
	assert.equal(callScript.json.result.isError, false);
	assert.equal(callScript.json.result.content[0].text, "script-ok:health");
	// prompt 类：instruction 参数
	const callPrompt = await h.rpc({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "skill_digest", arguments: { instruction: "总结今天的日志" } } }, VERSION_HEADERS);
	assert.equal(callPrompt.json.result.isError, false);
	assert.equal(callPrompt.json.result.content[0].text, "answer:总结今天的日志");
	assert.deepEqual(calls.find((c) => c.skill === "digest"), { skill: "digest", body: "# 摘要指引", instruction: "总结今天的日志" }, "prompt skill 经 catalog 注入正文与指令");
});

test("R5/D4：白名单外 tool 拒绝；prompt 缺 instruction / 超长 instruction 拒绝（非法参数）", async (t) => {
	const h = await startMcp();
	t.after(() => h.close());
	await handshake(h, VERSION_HEADERS);
	const unknown = await h.rpc({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "skill_ghost", arguments: {} } }, VERSION_HEADERS);
	const unknownRejected = unknown.json.error != null
		|| unknown.json.result?.isError === true && /not found|not found/i.test(unknown.json.result?.content?.[0]?.text ?? "");
	assert.ok(unknownRejected, "未注册工具 → JSON-RPC error 或 isError 工具结果（SDK 形态）");
	const noArgs = await h.rpc({ jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "skill_digest", arguments: {} } }, VERSION_HEADERS);
	assert.ok(noArgs.json.error ?? noArgs.json.result?.isError === true, "缺 instruction → 参数错误");
	const tooLong = await h.rpc({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "skill_digest", arguments: { instruction: "x".repeat(17 * 1024) } } }, VERSION_HEADERS);
	assert.ok(tooLong.json.error ?? tooLong.json.result?.isError === true, "超 16KiB instruction → 参数错误");
	const list = await h.rpc({ jsonrpc: "2.0", id: 8, method: "tools/list" }, VERSION_HEADERS);
	assert.ok(!JSON.stringify(list.json).includes("fetch_url") && !JSON.stringify(list.json).includes("read_document"), "内置工具绝不暴露（D4）");
});

test("R2：非法 Origin 403；Bearer 401（对则放行）", async (t) => {
	const h = await startMcp({ token: "mk", allowedOrigins: ["https://good.dev"] });
	t.after(() => h.close());
	const evil = await h.rpc(initialize(), { origin: "https://evil.dev" });
	assert.equal(evil.status, 403);
	const noAuth = await fetch(`http://127.0.0.1:${h.mcpPort}/mcp`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json" }, body: JSON.stringify(initialize()), signal: AbortSignal.timeout(5_000) });
	assert.equal(noAuth.status, 401);
	const ok = await h.rpc(initialize(), { authorization: "Bearer mk", ...VERSION_HEADERS });
	assert.equal(ok.status, 200);
});

test("UC-003：跨协议共享并发槽——MCP 执行中，A2A 请求 busy 拒绝（反之亦然）", async (t) => {
	const h = await startMcp({ slow: true });
	t.after(() => h.close());
	await handshake(h, VERSION_HEADERS);
	const mcpCall = h.rpc({ jsonrpc: "2.0", id: 10, method: "tools/call", params: { name: "skill_digest", arguments: { instruction: "慢任务" } } }, VERSION_HEADERS);
	// 确定性等待：慢执行器先记 calls 再入睡——calls.length===1 即槽已被 MCP 占住。
	for (let i = 0; i < 200 && calls.length === 0; i++) await new Promise((r) => setTimeout(r, 10));
	assert.equal(calls.length, 1, "MCP 执行已占住共享槽");
	// MCP 占住槽 → A2A 打入被共享槽拒绝
	const a2a = await fetch(`http://127.0.0.1:${h.a2aPort}/`, {
		method: "POST", headers: { "content-type": "application/json" },
		body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "message/send", params: { message: { kind: "message", role: "user", messageId: "m", parts: [{ kind: "text", text: "skill digest 指令" }] } } }),
		signal: AbortSignal.timeout(10_000),
	});
	const a2aJson = await a2a.json();
	assert.equal(a2aJson.error.code, -32000, "A2A 被 MCP 占用的共享槽拒绝");
	assert.match(a2aJson.error.message, /busy/);
	// MCP 自身第二个调用同样被拒
	const second = await h.rpc({ jsonrpc: "2.0", id: 11, method: "tools/call", params: { name: "skill_health", arguments: {} } }, VERSION_HEADERS);
	assert.ok(second.json.error?.code === -32000 || second.json.result?.isError === true, "第二个 MCP 调用 busy");
	const done = await mcpCall;
	assert.equal(done.json.result.content[0].text, "answer:慢任务");
});

test("R5：未启用 MCP 时 SDK 零加载；启用并调用后加载（懒加载，子进程验证）", async (t) => {
	// 模块级加载状态跨用例共享——本文件早前用例可能已触发加载；懒加载保证必须在干净子进程验证。
	const { execFile } = await import("node:child_process");
	const { promisify } = await import("node:util");
	const run = promisify(execFile);
	const port = await freePort();
	const script = `
		import { createGateway } from "./src/gateway/index.ts";
		import { CapabilityCatalog } from "./src/gateway/catalog.ts";
		import { GatewayConcurrency } from "./src/gateway/concurrency.ts";
		import { mcpSdkLoaded } from "./src/gateway/protocols/mcp.ts";
		import assert from "node:assert/strict";
		const catalog = new CapabilityCatalog({ skills: ["w"], resolver: () => ({ kind: "prompt", body: "b" }), describe: () => "d", executors: { runScript: async () => "s", runPrompt: async () => "a" } });
		const mcpOn = process.env.MCP_ON === "1";
		const gw = createGateway({ version: "t", a2a: { port: mcpOn ? 0 : ${port}, bind: "127.0.0.1", token: "", skills: ["w"], allowedOrigins: [], tokenEnv: "T" }, mcp: { port: mcpOn ? ${port} : 0, bind: "127.0.0.1", token: "", skills: ["w"], allowedOrigins: [], exposePrompts: false, tokenEnv: "T" }, catalog, concurrency: new GatewayConcurrency(1), rateLimitPerMin: 100, requestTimeoutMs: 30000 });
		const handle = await gw.start();
		assert.equal(mcpSdkLoaded(), false, "启动后 SDK 未加载");
		if (mcpOn) {
			const res = await fetch("http://127.0.0.1:${port}/mcp", { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "c", version: "0" } } }) });
			assert.equal(res.status, 200);
			assert.equal(mcpSdkLoaded(), true, "首个 MCP 请求触发懒加载");
		} else {
			await fetch("http://127.0.0.1:${port}/healthz");
			assert.equal(mcpSdkLoaded(), false, "A2A 流量不触发 SDK 加载");
		}
		await handle.close();
		process.exit(0);
	`;
	await run(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", script], { cwd: process.cwd(), timeout: 30_000, env: { ...process.env, MCP_ON: "0" } });
	await run(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", script], { cwd: process.cwd(), timeout: 30_000, env: { ...process.env, MCP_ON: "1" } });
});

test("R5 P1：Prompts 投影——prompt 类 skill 正文为只读模板（script 类不投影）", async (t) => {
	const h = await startMcp({ exposePrompts: true });
	t.after(() => h.close());
	await handshake(h, VERSION_HEADERS);
	const list = await h.rpc({ jsonrpc: "2.0", id: 30, method: "prompts/list" }, VERSION_HEADERS);
	assert.equal(list.status, 200);
	const names = list.json.result.prompts.map((p: { name: string }) => p.name);
	assert.deepEqual(names, ["skill_digest"], "仅 prompt 类投影");
	const got = await h.rpc({ jsonrpc: "2.0", id: 31, method: "prompts/get", params: { name: "skill_digest" } }, VERSION_HEADERS);
	assert.equal(got.json.result.messages[0].content.text, "# 摘要指引");
	assert.equal(calls.length, 0, "prompts/get 不触发 LLM 调用");
});

// ---- BRD-021 Phase 1：2026-07-28 前向兼容（现代语义仅由逐请求声明激活；legacy 零变化）----

const MODERN = "2026-07-28";
const MODERN_HEADERS = { "mcp-protocol-version": MODERN };
const modernMeta = (): Record<string, unknown> => ({ _meta: { "io.modelcontextprotocol/protocolVersion": MODERN } });

test("BRD-021 R1.2：server/discover 宿主直答（supportedVersions/capabilities/serverInfo/缓存提示）+ 通知 202 + legacy 不拦截", async (t) => {
	const h = await startMcp({ exposePrompts: true });
	t.after(() => h.close());
	const res = await h.rpc({ jsonrpc: "2.0", id: 40, method: "server/discover", params: modernMeta() }, MODERN_HEADERS);
	assert.equal(res.status, 200);
	const result = res.json.result;
	assert.equal(result.supportedVersions[0], MODERN, "现代版本在支持列表首位");
	assert.ok(result.supportedVersions.includes("2025-11-25"), "SDK 导出并入支持列表");
	assert.deepEqual(result.capabilities, { tools: {}, prompts: {} }, "capabilities 与 McpServer 装配一致（含 P1 投影）");
	assert.equal(result._meta["io.modelcontextprotocol/serverInfo"].name, "minipibot");
	assert.equal(result._meta["io.modelcontextprotocol/serverInfo"].version, "test");
	assert.equal(result.resultType, "complete");
	assert.equal(result.ttlMs, 30_000);
	assert.equal(result.cacheScope, "private");
	assert.equal(calls.length, 0, "discover 不触发任何执行");
	const notif = await h.rpc({ jsonrpc: "2.0", method: "server/discover", params: modernMeta() }, MODERN_HEADERS);
	assert.equal(notif.status, 202, "discover 通知 → 202 空回执");
	// legacy 请求打 discover 不被宿主拦截（仍由 SDK 报 method not found）——不引诱 legacy 客户端用新方法
	await handshake(h, VERSION_HEADERS);
	const legacyDiscover = await h.rpc({ jsonrpc: "2.0", id: 41, method: "server/discover" }, VERSION_HEADERS);
	assert.ok(legacyDiscover.json.error != null, "legacy discover 走 SDK（-32601 method not found）");
});

test("BRD-021 R1.1：不支持版本 → -32022（supported/requested 规范形态）；通知 202 吞掉；头声明同拒；列表内旧版本直通", async (t) => {
	const h = await startMcp();
	t.after(() => h.close());
	const bad = await h.rpc({ jsonrpc: "2.0", id: 42, method: "tools/list", params: { _meta: { "io.modelcontextprotocol/protocolVersion": "1999-01-01" } } }, MODERN_HEADERS);
	assert.equal(bad.status, 200);
	assert.equal(bad.json.error.code, -32022);
	assert.equal(bad.json.error.message, "Unsupported protocol version");
	assert.equal(bad.json.error.data.supported[0], MODERN);
	assert.ok(bad.json.error.data.supported.includes("2025-11-25"));
	assert.equal(bad.json.error.data.requested, "1999-01-01");
	assert.equal(calls.length, 0, "坏版本请求不触达执行");
	const badNotif = await h.rpc({ jsonrpc: "2.0", method: "notifications/initialized", params: { _meta: { "io.modelcontextprotocol/protocolVersion": "1999-01-01" } } }, MODERN_HEADERS);
	assert.equal(badNotif.status, 202, "坏版本通知 → 202 空回执（fail-closed 吞掉不执行）");
	const badHeader = await h.rpc({ jsonrpc: "2.0", id: 43, method: "tools/list", params: {} }, { "mcp-protocol-version": "1999-01-01" });
	assert.equal(badHeader.json.error?.code, -32022, "仅头声明不支持版本同拒");
	assert.equal(badHeader.json.error.data.requested, "1999-01-01");
	// 支持列表内的旧版本声明（非现代）→ 直通 SDK 正常服务，且不注入缓存提示
	await handshake(h, VERSION_HEADERS);
	const oldList = await h.rpc({ jsonrpc: "2.0", id: 44, method: "tools/list", params: { _meta: { "io.modelcontextprotocol/protocolVersion": "2025-06-18" } } }, VERSION_HEADERS);
	assert.equal(oldList.status, 200);
	assert.equal(oldList.json.result.tools.length, 2);
	assert.equal(oldList.json.result.ttlMs, undefined, "非现代声明不注入缓存提示");
});

test("BRD-021 R1.3：现代请求响应注入 resultType/ttlMs/cacheScope；现代 initialize 不破；legacy 零变化", async (t) => {
	const h = await startMcp();
	t.after(() => h.close());
	const modernList = await h.rpc({ jsonrpc: "2.0", id: 50, method: "tools/list", params: modernMeta() }, MODERN_HEADERS);
	assert.equal(modernList.status, 200);
	assert.ok(Array.isArray(modernList.json.result.tools));
	assert.equal(modernList.json.result.resultType, "complete");
	assert.equal(modernList.json.result.ttlMs, 30_000);
	assert.equal(modernList.json.result.cacheScope, "private");
	const modernCall = await h.rpc({ jsonrpc: "2.0", id: 51, method: "tools/call", params: { name: "skill_health", arguments: {}, ...modernMeta() } }, MODERN_HEADERS);
	assert.equal(modernCall.json.result.resultType, "complete", "tools/call 注入 resultType");
	assert.equal(modernCall.json.result.ttlMs, undefined, "call 非 cacheable——无 ttlMs/cacheScope");
	assert.equal(modernCall.json.result.content[0].text, "script-ok:health");
	// 现代 initialize（混合客户端）：SDK 握手照常服务，注入不破坏结果
	const modernInit = await h.rpc({ jsonrpc: "2.0", id: 52, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "c", version: "0" }, _meta: { "io.modelcontextprotocol/protocolVersion": MODERN } } }, MODERN_HEADERS);
	assert.equal(modernInit.status, 200);
	assert.equal(modernInit.json.result.serverInfo.name, "minipibot");
	// legacy 请求零注入（既有行为不变量）
	await handshake(h, VERSION_HEADERS);
	const legacyList = await h.rpc({ jsonrpc: "2.0", id: 53, method: "tools/list" }, VERSION_HEADERS);
	assert.equal(legacyList.json.result.resultType, undefined);
	assert.equal(legacyList.json.result.ttlMs, undefined);
	assert.equal(legacyList.json.result.cacheScope, undefined);
});

test("BRD-021 R1.3：augmentResultFor2026 纯函数矩阵（list 三字段 / call 仅 resultType / 未知方法）", async (t) => {
	const { augmentResultFor2026 } = await import("../../src/gateway/protocols/mcp.ts");
	assert.deepEqual(
		augmentResultFor2026("tools/list", { tools: [] }),
		{ tools: [], resultType: "complete", ttlMs: 30_000, cacheScope: "private" },
	);
	assert.deepEqual(
		augmentResultFor2026("prompts/list", { prompts: [] }),
		{ prompts: [], resultType: "complete", ttlMs: 30_000, cacheScope: "private" },
	);
	const call = augmentResultFor2026("tools/call", { content: [], isError: false });
	assert.equal(call.ttlMs, undefined, "call 非 cacheable——无 ttlMs");
	assert.deepEqual(call, { content: [], isError: false, resultType: "complete" });
	assert.deepEqual(augmentResultFor2026("ping", {}), { resultType: "complete" });
});

test("R7.1 caller 投影：tools/list 只注册生效名单；名单外工具调用走同一 not found 路径", async (t) => {
	const prev = process.env.MPB_MCP_CI_TOKEN;
	process.env.MPB_MCP_CI_TOKEN = "mcp-ci-secret";
	t.after(() => {
		if (prev === undefined) delete process.env.MPB_MCP_CI_TOKEN;
		else process.env.MPB_MCP_CI_TOKEN = prev;
	});
	const h = await startMcp({
		skills: ["health", "digest"],
		token: "pub-token",
		callers: [{ name: "ci", tokenEnv: "MPB_MCP_CI_TOKEN", skills: ["digest"] }],
	});
	t.after(() => h.close());
	const ci = { authorization: "Bearer mcp-ci-secret" };
	const pub = { authorization: "Bearer pub-token" };

	// caller 视野：tools/list 只列 skill_digest
	await handshake(h, ci);
	const ciList = await h.rpc({ jsonrpc: "2.0", id: 61, method: "tools/list" }, ci);
	const ciNames = (ciList.json.result?.tools ?? []).map((x: { name: string }) => x.name);
	assert.deepEqual(ciNames, ["skill_digest"], `caller tools/list 只列生效名单：${JSON.stringify(ciNames)}`);

	// 名单外工具调用：与任何未知工具同路径 not found（不泄漏 skill_health 存在）
	const ciCall = await h.rpc({ jsonrpc: "2.0", id: 62, method: "tools/call", params: { name: "skill_health", arguments: {} } }, ci);
	const ciCallText = JSON.stringify(ciCall.json);
	assert.ok(/(Method not found|-32601|not found)/i.test(ciCallText), `名单外工具应 not found：${ciCallText}`);
	const ghost = await h.rpc({ jsonrpc: "2.0", id: 63, method: "tools/call", params: { name: "skill_totally_absent", arguments: {} } }, ci);
	assert.equal(JSON.stringify(ghost.json).length > 0, true);
	assert.ok(
		!/skill_health|巡检/.test(JSON.stringify(ghost.json)),
		"未知工具错误不得提及被裁剪的 skill",
	);

	// 公共 token 视野：两工具都在（存量语义零改动）
	await handshake(h, pub);
	const pubList = await h.rpc({ jsonrpc: "2.0", id: 64, method: "tools/list" }, pub);
	const pubNames = (pubList.json.result?.tools ?? []).map((x: { name: string }) => x.name).sort();
	assert.deepEqual(pubNames, ["skill_digest", "skill_health"]);
});
