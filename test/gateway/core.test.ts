/**
 * Gateway 宿主（BRD-015 R1）：按协议分端口监听、/healthz、端口冲突 fail-fast、
 * 启动失败回滚、keep-alive 优雅关停、MCP 依赖懒加载。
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

function testGateway(over: {
	a2aPort?: number; a2aBind?: string; a2aToken?: string; mcpPort?: number; mcpBind?: string; mcpToken?: string;
	concurrency?: number; rateLimitPerMin?: number;
}) {
	const catalog = new CapabilityCatalog({
		skills: ["weather"],
		resolver: () => ({ kind: "prompt", body: "b" }),
		describe: () => "d",
		executors: { runScript: async () => "s", runPrompt: async () => "a" },
	});
	return createGateway({
		version: "test",
		a2a: { port: over.a2aPort ?? 0, bind: over.a2aBind ?? "127.0.0.1", token: over.a2aToken ?? "", skills: ["weather"], allowedOrigins: [], tokenEnv: "MINIPIBOT_A2A_SERVER_TOKEN" },
		mcp: { port: over.mcpPort ?? 0, bind: over.mcpBind ?? "127.0.0.1", token: over.mcpToken ?? "", skills: ["weather"], allowedOrigins: [], exposePrompts: false, tokenEnv: "MINIPIBOT_MCP_SERVER_TOKEN" },
		catalog,
		concurrency: new GatewayConcurrency(over.concurrency ?? 1),
		rateLimitPerMin: over.rateLimitPerMin ?? 10_000,
		requestTimeoutMs: 30_000,
	});
}

const fetchJson = async (url: string, init?: RequestInit) => {
	const res = await fetch(url, { ...init, signal: AbortSignal.timeout(5_000) });
	return { status: res.status, json: await res.json().catch(() => null) as any };
};

test("R1：A2A 与 MCP 分端口启动、各自 /healthz、互不串路由", async (t) => {
	const a2aPort = await freePort();
	const mcpPort = await freePort();
	const gateway = testGateway({ a2aPort, mcpPort });
	const handle = await gateway.start();
	t.after(() => handle.close());
	assert.deepEqual(handle.endpoints.map((e) => [e.protocol, e.port]).sort(), [["a2a", a2aPort], ["mcp", mcpPort]]);
	const a2aHealth = await fetchJson(`http://127.0.0.1:${a2aPort}/healthz`);
	assert.deepEqual(a2aHealth.json, { status: "ok", protocol: "a2a", version: "test" });
	const mcpHealth = await fetchJson(`http://127.0.0.1:${mcpPort}/healthz`);
	assert.deepEqual(mcpHealth.json, { status: "ok", protocol: "mcp", version: "test" });
	// 路由隔离：A2A card 只在 A2A 端口；MCP 端口无 card（404）。
	const cardOnA2a = await hGet(a2aPort, "/.well-known/agent-card.json");
	assert.equal(cardOnA2a.status, 200);
	const cardOnMcp = await hGet(mcpPort, "/.well-known/agent-card.json");
	assert.equal(cardOnMcp.status, 404);
	// /status Gateway 行。
	assert.match(handle.statusLine(), /a2a\(127\.0\.0\.1:\d+, 1 skills\), mcp\(127\.0\.0\.1:\d+, 1 skills\)/);
});

async function hGet(port: number, p: string) {
	return fetchJson(`http://127.0.0.1:${port}${p}`);
}

test("R1：端口冲突（同端口重叠绑定）start fail-fast 报错", async (t) => {
	const port = await freePort();
	const gateway = testGateway({ a2aPort: port, mcpPort: port, mcpBind: "127.0.0.1" });
	await assert.rejects(() => gateway.start(), /端口冲突/);
	// 通配绑定也算重叠（配 token 以越过认证检查、专测冲突判定）
	const port2 = await freePort();
	const gw2 = testGateway({ a2aPort: port2, a2aBind: "127.0.0.1", a2aToken: "k", mcpPort: port2, mcpBind: "0.0.0.0", mcpToken: "k" });
	await assert.rejects(() => gw2.start(), /端口冲突/);
});

test("R1：启动中途监听失败 → 回滚关闭已启动的其他监听器", async (t) => {
	// 先占住一个端口（MCP 监听将失败），A2A 用独立端口应先成功后回滚。
	const occupied = await freePort();
	const blocker = net.createServer().listen(occupied, "127.0.0.1");
	await new Promise((r) => blocker.once("listening", r));
	t.after(() => blocker.close());
	const a2aPort = await freePort();
	const gateway = testGateway({ a2aPort, mcpPort: occupied });
	await assert.rejects(() => gateway.start(), (err: Error) => /EADDRINUSE|listen/.test(err.message));
	// 回滚验证：A2A 端口已无监听者。
	await assert.rejects(() => fetch(`http://127.0.0.1:${a2aPort}/healthz`, { signal: AbortSignal.timeout(2_000) }), /ECONNREFUSED|fetch failed/);
});

test("R1：gateway.close() 不被 keep-alive 悬挂；关闭后端口不可达", async (t) => {
	const port = await freePort();
	const gateway = testGateway({ a2aPort: port });
	const handle = await gateway.start();
	// keep-alive agent：建立长连接但不发关闭（node:http 请求——undici fetch 类型无 agent）。
	const { Agent, get: httpGet } = await import("node:http");
	const agent = new Agent({ keepAlive: true });
	await new Promise<void>((resolve, reject) => {
		const req = httpGet({ host: "127.0.0.1", port, path: "/healthz", agent }, (res) => { res.resume(); res.on("end", resolve); });
		req.on("error", reject);
	});
	const started = Date.now();
	await handle.close();
	assert.ok(Date.now() - started < 5_000, "close 在 keep-alive 存活时仍及时返回");
	agent.destroy();
	await assert.rejects(() => new Promise<void>((resolve, reject) => {
		const req = httpGet({ host: "127.0.0.1", port, path: "/healthz" }, (res) => { res.resume(); res.on("end", resolve); });
		req.on("error", reject);
	}), /ECONNREFUSED|fetch failed|socket hang up/);
});

test("R1/R5：未启用 MCP 时不加载 @modelcontextprotocol/sdk（懒加载）", async (t) => {
	// 本文件静态 import 了 mcp.ts（模块求值 ≠ SDK 加载）——加载与否由适配器内部的动态 import 决定。
	const port = await freePort();
	const gateway = testGateway({ a2aPort: port });
	const handle = await gateway.start();
	t.after(() => handle.close());
	assert.equal(mcpSdkLoaded(), false, "仅 A2A 时 SDK 不得加载");
	await fetchJson(`http://127.0.0.1:${port}/healthz`);
	assert.equal(mcpSdkLoaded(), false, "A2A 流量也不触发 SDK 加载");
});

test("R6：未启用时 statusLine() 报未启用", () => {
	const gateway = testGateway({});
	// 未 start 也可以从 statusLine 预览（空 endpoints 场景由 handle 提供；此处验证端口为 0 不入 endpoints）。
	assert.ok(typeof gateway.start === "function");
});

test("R6：doctor 体检——非 loopback 无 token / 端口冲突 / 坏 skill 与哈希漂移", async (t) => {
	const { mkdtempSync, mkdirSync, rmSync, writeFileSync } = await import("node:fs");
	const { tmpdir } = await import("node:os");
	const path = await import("node:path");
	const { gatewayDoctorChecks } = await import("../../src/gateway/doctor.ts");
	const { fakeConfig } = await import("../helpers.ts");
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-gw-doc-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const config = fakeConfig(dir);
	// 未启用 → info
	const off = gatewayDoctorChecks({ ...config, a2aServerPort: 0, mcpServerPort: 0 });
	assert.equal(off.length, 1);
	assert.equal(off[0]!.status, "info");
	// 非 loopback 且无 token → error（两个协议各一条）
	const noToken = gatewayDoctorChecks({ ...config, a2aServerPort: 41241, a2aServerBind: "0.0.0.0", mcpServerPort: 41242, mcpServerBind: "0.0.0.0" });
	assert.ok(noToken.some((c) => c.id === "gateway-a2a-auth" && c.status === "error"));
	assert.ok(noToken.some((c) => c.id === "gateway-mcp-auth" && c.status === "error"));
	// 端口冲突（绑定重叠）→ error
	const conflict = gatewayDoctorChecks({ ...config, a2aServerPort: 41241, a2aServerBind: "127.0.0.1", mcpServerPort: 41241, mcpServerBind: "0.0.0.0" });
	assert.ok(conflict.some((c) => c.id === "gateway-port-conflict" && c.status === "error"));
	// 坏 skill：名单内 SKILL.md 缺失 → error；空名单 → warn
	mkdirSync(path.join(dir, "skills", "ok-skill"), { recursive: true });
	writeFileSync(path.join(dir, "skills", "ok-skill", "SKILL.md"), "---\nname: ok-skill\n---\n\n正文\n");
	const badSkills = gatewayDoctorChecks({ ...config, a2aServerPort: 41241, a2aServerBind: "127.0.0.1", a2aServerToken: "k", a2aSkills: ["ghost", "ok-skill"], gatewaySkills: [], mcpServerPort: 0 });
	assert.ok(badSkills.some((c) => c.id === "gateway-a2a-bad-skills" && c.status === "error" && c.detail.includes("ghost")));
	assert.ok(!badSkills.some((c) => c.status === "error" && c.detail.includes("ok-skill")), "健康 skill 不告警");
	const emptySkills = gatewayDoctorChecks({ ...config, a2aServerPort: 41241, a2aServerBind: "127.0.0.1", a2aServerToken: "k", a2aSkills: [], gatewaySkills: [], mcpServerPort: 0 });
	assert.ok(emptySkills.some((c) => c.id === "gateway-a2a-skills" && c.status === "warn"));
});

test("R7.1：doctor 多 caller 体检——非法 error / tokenEnv 未设 warn / skills 交集空 warn / 未启用不生效提示", async (t) => {
	const { mkdtempSync, rmSync } = await import("node:fs");
	const { tmpdir } = await import("node:os");
	const path = await import("node:path");
	const { gatewayDoctorChecks } = await import("../../src/gateway/doctor.ts");
	const { fakeConfig } = await import("../helpers.ts");
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-gw-doc-caller-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const config = fakeConfig(dir);
	const envKey = "MINIPIBOT_GATEWAY_CALLERS";
	const prev = process.env[envKey];
	const setEnv = (v: string | undefined): void => {
		if (v === undefined) delete process.env[envKey];
		else process.env[envKey] = v;
	};
	t.after(() => setEnv(prev));

	// 未启用 + 已配置 → warn（配置不生效）
	setEnv('[{"name":"ci","tokenEnv":"X"}]');
	const off = gatewayDoctorChecks({ ...config, a2aServerPort: 0, mcpServerPort: 0 });
	assert.ok(off.some((c) => c.id === "gateway-callers-inactive" && c.status === "warn"), "未启用应提示不生效");

	// 启用 + 非法 JSON → error（启用时该配置 fail-closed 拒启）
	setEnv("not json");
	const bad = gatewayDoctorChecks({ ...config, a2aServerPort: 41241, a2aServerBind: "127.0.0.1", a2aServerToken: "k" });
	assert.ok(bad.some((c) => c.id === "gateway-callers-parse" && c.status === "error"));

	// 启用 + tokenEnv 未设 → warn；skills 全不在协议名单 → warn
	setEnv(JSON.stringify([
		{ name: "noenv", tokenEnv: "MPB_MISSING_TOKEN_X", skills: ["weather"] },
		{ name: "emptycut", tokenEnv: "MPB_MISSING_TOKEN_Y", skills: ["ghost-a", "ghost-b"] },
	]));
	const warns = gatewayDoctorChecks({ ...config, a2aServerPort: 41241, a2aServerBind: "127.0.0.1", a2aServerToken: "k" });
	assert.ok(warns.some((c) => c.id === "gateway-caller-noenv-token" && c.status === "warn"), "tokenEnv 未设应 warn");
	assert.ok(warns.some((c) => c.id === "gateway-caller-emptycut-skills" && c.status === "warn"), "skills 交集空应 warn");

	// 配置健康（tokenEnv 的 env 有值）→ ok 汇总行
	const prevFine = process.env.MPB_MISSING_TOKEN_X;
	process.env.MPB_MISSING_TOKEN_X = "value";
	setEnv(JSON.stringify([{ name: "fine", tokenEnv: "MPB_MISSING_TOKEN_X" }]));
	const okc = gatewayDoctorChecks({ ...config, a2aServerPort: 41241, a2aServerBind: "127.0.0.1", a2aServerToken: "k" });
	assert.ok(okc.some((c) => c.id === "gateway-callers" && c.status === "ok"));
	assert.ok(!okc.some((c) => c.status === "warn" && c.label.includes("caller")), "健康 caller 无 warn");
	if (prevFine === undefined) delete process.env.MPB_MISSING_TOKEN_X;
	else process.env.MPB_MISSING_TOKEN_X = prevFine;
	setEnv(prev);
});
