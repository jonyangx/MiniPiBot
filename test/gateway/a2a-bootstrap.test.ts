/** A2A 网关启动接线、配置、CLI 与体检验证。 */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { test, type TestContext } from "node:test";
import { EXIT, type CliIo } from "../../src/cli/framework.ts";
import { main as cliMain } from "../../src/cli/index.ts";
import { loadConfig } from "../../src/config/config.ts";
import { writeConfigJson } from "../../src/config/runtime-config.ts";
import { CapabilityCatalog } from "../../src/gateway/catalog.ts";
import { GatewayConcurrency } from "../../src/gateway/concurrency.ts";
import { gatewaySummary } from "../../src/gateway/describe.ts";
import { gatewayDoctorChecks } from "../../src/gateway/doctor.ts";
import { createGateway } from "../../src/gateway/index.ts";
import { buildBackgroundServices } from "../../src/ops/serve-background.ts";
import { fakeConfig, hasUnixShell, skipUnless } from "../helpers.ts";
import { scriptFileExt } from "../../src/infra/platform.ts";
import { freePort, makeMessageSend } from "./a2a-fixtures.ts";

async function withIsolatedEnv<T>(t: TestContext, fn: (dir: string) => Promise<T> | T): Promise<T> {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-a2a-cov-"));
	const saved = { ...process.env };
	const keysToClear = [
		"MINIPIBOT_STATE_DIR",
		"MINIPIBOT_A2A_SERVER_PORT",
		"MINIPIBOT_A2A_SERVER_BIND",
		"MINIPIBOT_A2A_SERVER_TOKEN",
		"MINIPIBOT_A2A_SKILLS",
		"MINIPIBOT_A2A_AGENTS",
		"MINIPIBOT_GATEWAY_TOKEN",
		"MINIPIBOT_GATEWAY_SKILLS",
		"MINIPIBOT_GATEWAY_MAX_CONCURRENCY",
		"MINIPIBOT_GATEWAY_RATE_LIMIT",
		"MINIPIBOT_GATEWAY_REQUEST_TIMEOUT_MS",
		"MINIPIBOT_MCP_SERVER_PORT",
		"MINIPIBOT_MCP_SERVER_BIND",
		"MINIPIBOT_MCP_SERVER_TOKEN",
		"MINIPIBOT_MCP_SKILLS",
		"MINIPIBOT_MCP_ALLOWED_ORIGINS",
		"MINIPIBOT_WECOM_ENABLED",
	];
	for (const k of keysToClear) delete process.env[k];
	process.env.MINIPIBOT_STATE_DIR = dir;
	t.after(() => {
		for (const k of Object.keys(process.env)) {
			if (!(k in saved)) delete process.env[k];
			else process.env[k] = saved[k]!;
		}
		for (const [k, v] of Object.entries(saved)) {
			if (!(k in process.env)) process.env[k] = v;
		}
		rmSync(dir, { recursive: true, force: true });
	});
	return await fn(dir);
}

function makeMemoryIo(): { io: CliIo; stdoutText: () => string; stderrText: () => string } {
	const stdin = new PassThrough();
	stdin.end();
	const stdout = new PassThrough();
	const stderr = new PassThrough();
	const outChunks: Buffer[] = [];
	const errChunks: Buffer[] = [];
	stdout.on("data", (chunk: Buffer | string) => outChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
	stderr.on("data", (chunk: Buffer | string) => errChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
	return {
		io: { stdin, stdout, stderr, isTTY: false },
		stdoutText: () => Buffer.concat(outChunks).toString("utf8"),
		stderrText: () => Buffer.concat(errChunks).toString("utf8"),
	};
}

test("Gateway 启动接线：a2aServerPort=0 且 mcpServerPort=0 时 startGateway 返回 undefined", async (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-bg-off-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const config = fakeConfig(dir);
	const bg = buildBackgroundServices({
		config,
		appVersion: "1.0.1-test",
		runtime: {} as never,
		toolset: {} as never,
		client: null,
		scriptGuards: { sensitivePatterns: [], hardDeny: [] },
	});
	t.after(async () => {
		bg.scheduler.stop();
		await bg.workflowManager.close();
	});
	const handle = await bg.startGateway();
	assert.equal(handle, undefined, "两协议端口均为 0 时不启动任何监听器");
});

test("Gateway 启动接线：离线模式仅启用 A2A，token 回落 gatewayToken，card/healthz/close 全链生效", async (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-bg-a2a-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	mkdirSync(path.join(dir, "skills", "daily-brief"), { recursive: true });
	writeFileSync(
		path.join(dir, "skills", "daily-brief", "SKILL.md"),
		"---\nname: daily-brief\ndescription: 每日简报\n---\n\n生成简报正文\n",
	);
	const port = await freePort();
	const config = {
		...fakeConfig(dir),
		a2aServerPort: port,
		a2aServerBind: "127.0.0.1",
		a2aServerToken: "",
		gatewayToken: "shared-gw-token",
		a2aSkills: ["daily-brief"],
		wecom: { enabled: false, botId: "", secret: "", notifyChatid: "" },
	};
	const bg = buildBackgroundServices({
		config,
		appVersion: "1.2.3-test",
		runtime: {} as never,
		toolset: {} as never,
		client: null,
		scriptGuards: { sensitivePatterns: [], hardDeny: [] },
	});
	const handle = await bg.startGateway();
	t.after(async () => {
		await handle?.close();
		bg.scheduler.stop();
		await bg.workflowManager.close();
	});
	assert.ok(handle, "startGateway 应返回 GatewayHandle");
	assert.deepEqual(handle.endpoints, [{ protocol: "a2a", bind: "127.0.0.1", port, skills: 1 }]);
	assert.equal(handle.statusLine(), `a2a(127.0.0.1:${port}, 1 skills)`);

	// /healthz 免认证
	const health = await fetch(`http://127.0.0.1:${port}/healthz`, { signal: AbortSignal.timeout(5_000) });
	assert.equal(health.status, 200);
	assert.deepEqual(await health.json(), { status: "ok", protocol: "a2a", version: "1.2.3-test" });

	// agent-card 免认证且展示真实文件 skill 描述
	const cardRes = await fetch(`http://127.0.0.1:${port}/.well-known/agent-card.json`, { signal: AbortSignal.timeout(5_000) });
	assert.equal(cardRes.status, 200);
	const card = await cardRes.json() as { version: string; skills: Array<{ id: string; description: string }> };
	assert.equal(card.version, "1.2.3-test");
	assert.deepEqual(card.skills.map((s) => [s.id, s.description]), [["daily-brief", "每日简报"]]);

	// token 兜底链生效：缺 token → 401；用 gatewayToken 查 tasks/get → 200（过认证进入协议层）
	const unauth = await fetch(`http://127.0.0.1:${port}/`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tasks/get", params: { id: "x" } }),
	});
	assert.equal(unauth.status, 401);
	const authed = await fetch(`http://127.0.0.1:${port}/`, {
		method: "POST",
		headers: { "content-type": "application/json", authorization: "Bearer shared-gw-token" },
		body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tasks/get", params: { id: "x" } }),
	});
	assert.equal(authed.status, 200);
	assert.equal((await authed.json() as { error?: { code?: number } }).error?.code, -32602);
});

test("Gateway 启动接线：非 loopback 绑定认证策略（无 token fail-closed / 公共 gatewayToken 放行 / 独立 token 优先）", async (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-bg-bind-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));

	// 1. 0.0.0.0 且无任何 token → fail-closed 拒绝
	const portFail = await freePort();
	const bgFail = buildBackgroundServices({
		config: { ...fakeConfig(dir), a2aServerPort: portFail, a2aServerBind: "0.0.0.0", a2aServerToken: "", gatewayToken: "" },
		appVersion: "test",
		runtime: {} as never,
		toolset: {} as never,
		client: null,
		scriptGuards: { sensitivePatterns: [], hardDeny: [] },
	});
	t.after(async () => { bgFail.scheduler.stop(); await bgFail.workflowManager.close(); });
	await assert.rejects(() => bgFail.startGateway(), /MINIPIBOT_A2A_SERVER_TOKEN/);

	// 2. 0.0.0.0 仅配公共 gatewayToken → 启动成功且要求该 token
	const portShared = await freePort();
	const bgShared = buildBackgroundServices({
		config: { ...fakeConfig(dir), a2aServerPort: portShared, a2aServerBind: "0.0.0.0", a2aServerToken: "", gatewayToken: "gw-only" },
		appVersion: "test",
		runtime: {} as never,
		toolset: {} as never,
		client: null,
		scriptGuards: { sensitivePatterns: [], hardDeny: [] },
	});
	const handleShared = await bgShared.startGateway();
	t.after(async () => { await handleShared?.close(); bgShared.scheduler.stop(); await bgShared.workflowManager.close(); });
	assert.ok(handleShared);
	const okShared = await fetch(`http://127.0.0.1:${portShared}/`, {
		method: "POST",
		headers: { "content-type": "application/json", authorization: "Bearer gw-only" },
		body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tasks/get", params: { id: "none" } }),
	});
	assert.equal(okShared.status, 200);

	// 3. 同时配 a2aServerToken 与 gatewayToken → a2aServerToken 优先（gatewayToken 被拒 401）
	const portDedicated = await freePort();
	const bgDedicated = buildBackgroundServices({
		config: { ...fakeConfig(dir), a2aServerPort: portDedicated, a2aServerBind: "127.0.0.1", a2aServerToken: "a2a-only", gatewayToken: "gw-fallback" },
		appVersion: "test",
		runtime: {} as never,
		toolset: {} as never,
		client: null,
		scriptGuards: { sensitivePatterns: [], hardDeny: [] },
	});
	const handleDed = await bgDedicated.startGateway();
	t.after(async () => { await handleDed?.close(); bgDedicated.scheduler.stop(); await bgDedicated.workflowManager.close(); });
	const rejectedFallback = await fetch(`http://127.0.0.1:${portDedicated}/`, {
		method: "POST",
		headers: { "content-type": "application/json", authorization: "Bearer gw-fallback" },
		body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tasks/get", params: { id: "none" } }),
	});
	assert.equal(rejectedFallback.status, 401, "独立 a2aServerToken 优先，不得接受公共 gatewayToken");
	const acceptedDed = await fetch(`http://127.0.0.1:${portDedicated}/`, {
		method: "POST",
		headers: { "content-type": "application/json", authorization: "Bearer a2a-only" },
		body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tasks/get", params: { id: "none" } }),
	});
	assert.equal(acceptedDed.status, 200);
});

test("配置分层：loadConfig 解析 A2A 端口/绑定/凭据/名单/agents，非法配置 fail-closed", async (t) => {
	await withIsolatedEnv(t, (dir) => {
		// .env 基础值 + config.json 分层
		writeFileSync(
			path.join(dir, ".env"),
			[
				"MINIPIBOT_A2A_SERVER_PORT=41241",
				"MINIPIBOT_A2A_SERVER_BIND=0.0.0.0",
				"MINIPIBOT_GATEWAY_TOKEN=from-dotenv",
				"MINIPIBOT_A2A_AGENTS=coder=http://10.0.0.5:41241/,reviewer=https://a2a.example.com@sk-rev",
			].join("\n"),
			{ mode: 0o600 },
		);
		writeConfigJson(dir, {
			gateway: {
				maxConcurrency: 2,
				rateLimit: 120,
				skills: ["Alpha", "bad skill!", "alpha"],
				a2aSkills: [], // 显式空数组覆盖全局 gateway.skills
				allowedOrigins: ["https://console.local"],
			},
		});
		const cfg1 = loadConfig();
		assert.equal(cfg1.a2aServerPort, 41241);
		assert.equal(cfg1.a2aServerBind, "0.0.0.0");
		assert.equal(cfg1.gatewayToken, "from-dotenv");
		assert.equal(cfg1.gatewayMaxConcurrency, 2);
		assert.equal(cfg1.gatewayRateLimit, 120);
		assert.deepEqual(cfg1.gatewaySkills, ["alpha"], "规范化为小写去重且滤除非法名");
		assert.deepEqual(cfg1.a2aSkills, [], "config.json 显式空 a2aSkills 覆盖全局 skills");
		assert.deepEqual(cfg1.mcpSkills, ["alpha"], "mcp 未单配回落全局 skills");
		assert.deepEqual(cfg1.gatewayAllowedOrigins, ["https://console.local"]);
		assert.deepEqual(cfg1.a2aAgents, [
			{ name: "coder", baseUrl: "http://10.0.0.5:41241", token: undefined },
			{ name: "reviewer", baseUrl: "https://a2a.example.com", token: "sk-rev" },
		]);

		// 真实 env 覆盖 .env 与 config.json
		process.env.MINIPIBOT_A2A_SERVER_PORT = "42000";
		process.env.MINIPIBOT_A2A_SKILLS = "Daily-Brief,INVALID NAME,daily-brief";
		const cfg2 = loadConfig();
		assert.equal(cfg2.a2aServerPort, 42000);
		assert.deepEqual(cfg2.a2aSkills, ["daily-brief"]);

		// 非法端口范围拒启
		process.env.MINIPIBOT_A2A_SERVER_PORT = "70000";
		assert.throws(() => loadConfig(), /MINIPIBOT_A2A_SERVER_PORT/);
		process.env.MINIPIBOT_A2A_SERVER_PORT = "41241";

		// 非法 MINIPIBOT_A2A_AGENTS 拒启
		process.env.MINIPIBOT_A2A_AGENTS = "bad-entry-no-equals";
		assert.throws(() => loadConfig(), /MINIPIBOT_A2A_AGENTS/);
		process.env.MINIPIBOT_A2A_AGENTS = "peer=ftp://10.0.0.1:41241";
		assert.throws(() => loadConfig(), /http\(s\)/);
		delete process.env.MINIPIBOT_A2A_AGENTS;

		// config.json gateway 任意含 token 的键名均 fail-closed 拒绝
		for (const badKey of ["a2aServerToken", "gatewayToken", "token"]) {
			writeFileSync(path.join(dir, "config.json"), JSON.stringify({ gateway: { [badKey]: "leak" } }), { mode: 0o600 });
			assert.throws(() => loadConfig(), /拒绝明文凭据/, `gateway.${badKey} 必须拒写`);
		}
	});
});

test("CLI gateway status、gatewaySummary 与 doctor 脚本哈希漂移体检", async (t) => {
	await withIsolatedEnv(t, async (dir) => {
		// 1. 未启用态
		const offSummary = gatewaySummary(fakeConfig(dir));
		assert.match(offSummary, /Gateway 未启用/);

		// 2. 启用 A2A + 公共 gatewayToken：CLI `gateway status` 文本与 --json 均不回显明文 token
		process.env.MINIPIBOT_A2A_SERVER_PORT = "41241";
		process.env.MINIPIBOT_A2A_SERVER_BIND = "0.0.0.0";
		process.env.MINIPIBOT_GATEWAY_TOKEN = "super-secret-do-not-print";
		process.env.MINIPIBOT_A2A_SKILLS = "backup";

		const textIo = makeMemoryIo();
		const codeText = await cliMain(["--state-dir", dir, "gateway", "status"], textIo.io);
		assert.equal(codeText, EXIT.ok);
		assert.match(textIo.stdoutText(), /\[a2a\] 0\.0\.0\.0:41241（非 loopback）/);
		assert.match(textIo.stdoutText(), /Bearer token 已配置/);
		assert.match(textIo.stdoutText(), /127\.0\.0\.1:41241\/\.well-known\/agent-card\.json/);
		assert.ok(!textIo.stdoutText().includes("super-secret-do-not-print"), "status 输出绝不回显明文 token");

		const jsonIo = makeMemoryIo();
		const codeJson = await cliMain(["--state-dir", dir, "--json", "gateway", "status"], jsonIo.io);
		assert.equal(codeJson, EXIT.ok);
		const parsed = JSON.parse(jsonIo.stdoutText()) as { ok: boolean; data: { summary: string } };
		assert.equal(parsed.ok, true);
		assert.match(parsed.data.summary, /\[a2a\]/);
		assert.ok(!jsonIo.stdoutText().includes("super-secret-do-not-print"));

		// 非法子命令 → EXIT.usage
		const badIo = makeMemoryIo();
		const codeBad = await cliMain(["--state-dir", dir, "gateway", "start"], badIo.io);
		assert.equal(codeBad, EXIT.usage);

		// 3. doctor 体检：采纳脚本内容漂移 → gateway-a2a-bad-skills error
		mkdirSync(path.join(dir, "skills", "backup"), { recursive: true });
		writeFileSync(path.join(dir, "skills", "backup", "SKILL.md"), "---\nname: backup\n---\n\n备份正文\n");
		const original = "#!/bin/sh\necho ok\n";
		writeFileSync(path.join(dir, "skills", "backup", `script.${scriptFileExt()}`), original);
		writeConfigJson(dir, {
			reflection: {
				state: {
					"bot:u:admin": {
						adopted: [{ name: "backup", scriptHash: createHash("sha256").update(original).digest("hex") }],
					},
				},
			},
		});
		const cfgOk = loadConfig();
		const okChecks = gatewayDoctorChecks(cfgOk);
		assert.ok(!okChecks.some((c) => c.status === "error"), "哈希匹配时 doctor 无 error");

		// 篡改脚本触发哈希漂移
		writeFileSync(path.join(dir, "skills", "backup", `script.${scriptFileExt()}`), "#!/bin/sh\necho tampered\n");
		const driftChecks = gatewayDoctorChecks(cfgOk);
		const driftErr = driftChecks.find((c) => c.id === "gateway-a2a-bad-skills" && c.status === "error");
		assert.ok(driftErr, "脚本哈希漂移必须被 doctor 标记为 error");
		assert.match(driftErr.detail, /哈希漂移/);
	});
});

test("Review 优化：a2aServerToken 空白裁剪防绕过 fail-closed；MINIPIBOT_A2A_AGENTS 支持 token 含 @", async (t) => {
	await withIsolatedEnv(t, async () => {
		process.env.MINIPIBOT_A2A_SERVER_TOKEN = "   ";
		process.env.MINIPIBOT_GATEWAY_TOKEN = "real-gw-token";
		process.env.MINIPIBOT_MCP_SERVER_TOKEN = "  ";
		process.env.MINIPIBOT_A2A_AGENTS = "peer=https://a2a.example.com@tok@with@at";
		const cfg = loadConfig();
		assert.equal(cfg.a2aServerToken, "", "纯空白 a2aServerToken 应裁剪为空串");
		assert.equal(cfg.mcpServerToken, "", "纯空白 mcpServerToken 应裁剪为空串");
		assert.equal(cfg.a2aServerToken || cfg.gatewayToken, "real-gw-token", "裁剪后正确回落 gatewayToken");
		assert.deepEqual(cfg.a2aAgents, [{ name: "peer", baseUrl: "https://a2a.example.com", token: "tok@with@at" }]);
	});
});

test("Review 优化：Agent Card 支持 publicUrl 与 X-Forwarded-Proto: https；IPv6 摘要自动补方括号", async (t) => {
	// 1. publicUrl 显式覆盖
	const port1 = await freePort();
	const catalog = new CapabilityCatalog({
		skills: ["ping"],
		resolver: () => ({ kind: "script", script: "echo ok" }),
		describe: () => "ping",
		executors: { runScript: async () => "ok", runPrompt: async () => "" },
	});
	const gw1 = createGateway({
		version: "test",
		a2a: { port: port1, bind: "127.0.0.1", token: "", skills: ["ping"], allowedOrigins: [], tokenEnv: "T", publicUrl: "https://bot.example.com" },
		mcp: { port: 0, bind: "127.0.0.1", token: "", skills: [], allowedOrigins: [], exposePrompts: false, tokenEnv: "T" },
		catalog,
		concurrency: new GatewayConcurrency(1),
		rateLimitPerMin: 100,
		requestTimeoutMs: 10_000,
	});
	const h1 = await gw1.start();
	t.after(() => h1.close());
	const c1 = await (await fetch(`http://127.0.0.1:${port1}/.well-known/agent-card.json`)).json() as { url: string };
	assert.equal(c1.url, "https://bot.example.com", "配置 publicUrl 时 card.url 固定返回该值");

	// 2. 无 publicUrl 时遵循 X-Forwarded-Proto: https（并拒绝非法协议如 javascript）
	const port2 = await freePort();
	const gw2 = createGateway({
		version: "test",
		a2a: { port: port2, bind: "127.0.0.1", token: "", skills: ["ping"], allowedOrigins: [], tokenEnv: "T" },
		mcp: { port: 0, bind: "127.0.0.1", token: "", skills: [], allowedOrigins: [], exposePrompts: false, tokenEnv: "T" },
		catalog,
		concurrency: new GatewayConcurrency(1),
		rateLimitPerMin: 100,
		requestTimeoutMs: 10_000,
	});
	const h2 = await gw2.start();
	t.after(() => h2.close());
	const cHttps = await (await fetch(`http://127.0.0.1:${port2}/.well-known/agent-card.json`, {
		headers: { "x-forwarded-proto": "https, http" },
	})).json() as { url: string };
	assert.equal(cHttps.url, `https://127.0.0.1:${port2}`);
	const cBadProto = await (await fetch(`http://127.0.0.1:${port2}/.well-known/agent-card.json`, {
		headers: { "x-forwarded-proto": "javascript" },
	})).json() as { url: string };
	assert.equal(cBadProto.url, `http://127.0.0.1:${port2}`, "非法 X-Forwarded-Proto 必须回落 http");

	// 3. gatewaySummary 对 IPv6 绑定与 publicUrl 的格式化
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-ipv6-sum-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const ipv6Sum = gatewaySummary({ ...fakeConfig(dir), a2aServerPort: 41241, a2aServerBind: "::1" });
	assert.match(ipv6Sum, /http:\/\/\[::1\]:41241\/\.well-known\/agent-card\.json/);
	const wildV6Sum = gatewaySummary({ ...fakeConfig(dir), a2aServerPort: 41241, a2aServerBind: "::" });
	assert.match(wildV6Sum, /http:\/\/\[::1\]:41241\/\.well-known\/agent-card\.json/);
	const pubSum = gatewaySummary({ ...fakeConfig(dir), a2aServerPort: 41241, a2aServerBind: "127.0.0.1", a2aPublicUrl: "https://bot.example.com" });
	assert.match(pubSum, /https:\/\/bot\.example\.com\/\.well-known\/agent-card\.json/);
});

for (const scenario of [
	{
		title: "Gateway 脚本使用网关超时预算",
		script: "#!/bin/sh\nsleep 0.15\necho survived-turn-timeout\n",
		state: "completed",
		message: /survived-turn-timeout/,
	},
	{
		title: "Gateway 生产脚本非零退出报告失败",
		script: "#!/bin/sh\nexit 7\n",
		state: "failed",
		message: /退出码 7/,
	},
]) {
	test(scenario.title, { ...skipUnless(hasUnixShell, "需要 POSIX shell 执行脚本") }, async (t) => {
		const dir = mkdtempSync(path.join(tmpdir(), "mpb-gw-tmo-"));
		t.after(() => rmSync(dir, { recursive: true, force: true }));
		mkdirSync(path.join(dir, "skills", "slow-script"), { recursive: true });
		writeFileSync(path.join(dir, "skills", "slow-script", "SKILL.md"), "---\nname: slow-script\n---\n\n慢脚本\n");
		const script = scenario.script;
		writeFileSync(path.join(dir, "skills", "slow-script", `script.${scriptFileExt()}`), script);
		writeConfigJson(dir, {
			reflection: {
				state: {
					"bot:u:admin": {
						adopted: [{ name: "slow-script", scriptHash: createHash("sha256").update(script).digest("hex") }],
					},
				},
			},
		});
		const port = await freePort();
		// 故意将 turnTimeoutMs 设为极短 40ms，而 gatewayRequestTimeoutMs 设为 5000ms：
		// 若脚本执行器误用 turnTimeoutMs 将在 40ms 被杀；透传 gatewayRequestTimeoutMs 后应成功返回。
		const config = {
			...fakeConfig(dir),
			turnTimeoutMs: 40,
			gatewayRequestTimeoutMs: 5_000,
			a2aServerPort: port,
			a2aServerBind: "127.0.0.1",
			a2aSkills: ["slow-script"],
		};
		const bg = buildBackgroundServices({
			config,
			appVersion: "test",
			runtime: {} as never,
			toolset: {} as never,
			client: null,
			scriptGuards: { sensitivePatterns: [], hardDeny: [] },
		});
		const handle = await bg.startGateway();
		t.after(async () => {
			await handle?.close();
			bg.scheduler.stop();
			await bg.workflowManager.close();
		});
		const res = await fetch(`http://127.0.0.1:${port}/`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(makeMessageSend("skill slow-script", 1)),
		});
		const json = await res.json() as any;
		assert.equal(json.result?.status?.state, scenario.state);
		assert.match(json.result?.status?.message?.parts?.[0]?.text ?? "", scenario.message);
	});
}
