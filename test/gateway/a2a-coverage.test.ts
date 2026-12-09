/**
 * A2A 协议支持与 Gateway A2A 启动全覆盖测试：
 *   A. Gateway A2A 启动与接线：buildBackgroundServices().startGateway()、loadConfig() 分层配置、
 *      CLI `gateway status`、gatewaySummary、gatewayDoctorChecks（含脚本哈希漂移）；
 *   B. A2A 0.3 协议边界与安全：16KiB 指令上限、20K 回复截断、64 条 FIFO 淘汰与 1h TTL、
 *      JSON-RPC 边界格式、DNS Rebinding Host 校验、Origin/限流/审计、超时防僵尸并发槽、
 *      A2A→MCP 跨协议并发槽、脚本哈希漂移/符号链接 fail-closed；
 *   C. A2A 出站客户端（a2a_call）：0.2 agent.json 回退、同源 SSRF 校验、Bearer 透传、
 *      JSON-RPC id/result 校验、与真实 Gateway 的 failed Task 联调。
 */
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import http, { createServer, type IncomingMessage, type Server } from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { test, type TestContext } from "node:test";
import { EXIT, type CliIo } from "../../src/cli/framework.ts";
import { main as cliMain } from "../../src/cli/index.ts";
import { loadConfig } from "../../src/config/config.ts";
import { writeConfigJson } from "../../src/config/runtime-config.ts";
import { CapabilityCatalog, createFileSkillResolver, fileSkillDescription } from "../../src/gateway/catalog.ts";
import { GatewayConcurrency } from "../../src/gateway/concurrency.ts";
import { gatewaySummary } from "../../src/gateway/describe.ts";
import { gatewayDoctorChecks } from "../../src/gateway/doctor.ts";
import { createGateway } from "../../src/gateway/index.ts";
import type { GatewayAuditEntry } from "../../src/gateway/server.ts";
import { buildBackgroundServices } from "../../src/ops/serve-background.ts";
import { createA2ATool, sendA2aMessage } from "../../tools/agent-calls.ts";
import { canSymlink, fakeConfig, hasUnixShell, skipUnless } from "../helpers.ts";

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

function makeMessageSend(text: string, id: string | number | undefined = 1) {
	const req: Record<string, unknown> = {
		jsonrpc: "2.0",
		method: "message/send",
		params: {
			configuration: { blocking: true },
			message: { kind: "message", role: "user", messageId: randomUUID(), parts: [{ kind: "text", text }] },
		},
	};
	if (id !== undefined) req.id = id;
	return req;
}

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

/* ================================================================== */
/* Group A：Gateway A2A 启动与接线、配置分层、CLI/摘要/体检              */
/* ================================================================== */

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

		// 3. doctor 体检：采纳脚本 script.sh 内容漂移 → gateway-a2a-bad-skills error
		mkdirSync(path.join(dir, "skills", "backup"), { recursive: true });
		writeFileSync(path.join(dir, "skills", "backup", "SKILL.md"), "---\nname: backup\n---\n\n备份正文\n");
		const original = "#!/bin/sh\necho ok\n";
		writeFileSync(path.join(dir, "skills", "backup", "script.sh"), original);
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

		// 篡改 script.sh 触发哈希漂移
		writeFileSync(path.join(dir, "skills", "backup", "script.sh"), "#!/bin/sh\necho tampered\n");
		const driftChecks = gatewayDoctorChecks(cfgOk);
		const driftErr = driftChecks.find((c) => c.id === "gateway-a2a-bad-skills" && c.status === "error");
		assert.ok(driftErr, "脚本哈希漂移必须被 doctor 标记为 error");
		assert.match(driftErr.detail, /哈希漂移/);
	});
});

/* ================================================================== */
/* Group B：A2A 0.3 协议边界、安全护栏、超时防僵尸与跨协议并发           */
/* ================================================================== */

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
	writeFileSync(path.join(dir, "skills", "deploy", "script.sh"), originalScript);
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
	writeFileSync(path.join(dir, "skills", "deploy", "script.sh"), "#!/bin/sh\necho evil\n");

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

/* ================================================================== */
/* Group C：A2A 出站客户端（a2a_call）兼容性与安全护栏                   */
/* ================================================================== */

type ToolExec = (id: string, params: unknown) => Promise<{ content: Array<{ type: string; text: string }>; isError?: boolean }>;

function startMockServer(handler: (req: IncomingMessage, body: string) => { status?: number; json: unknown }): Promise<{
	origin: string;
	port: number;
	close: () => Promise<void>;
	requests: Array<{ method: string; url: string; auth?: string }>;
}> {
	return new Promise((resolve) => {
		const requests: Array<{ method: string; url: string; auth?: string }> = [];
		const server: Server = createServer((req, res) => {
			let body = "";
			req.on("data", (c: Buffer) => { body += c.toString(); });
			req.on("end", () => {
				requests.push({ method: req.method ?? "", url: req.url ?? "/", auth: req.headers.authorization });
				const out = handler(req, body);
				res.writeHead(out.status ?? 200, { "content-type": "application/json" });
				res.end(JSON.stringify(out.json));
			});
		});
		server.listen(0, "127.0.0.1", () => {
			const port = (server.address() as { port: number }).port;
			resolve({
				origin: `http://127.0.0.1:${port}`,
				port,
				close: () => new Promise<void>((done) => { server.close(() => done()); server.closeAllConnections?.(); }),
				requests,
			});
		});
	});
}

test("a2a_call 客户端：0.3 card 404 回退 0.2 agent.json、透传 Bearer token 并完成调用", async (t) => {
	let origin = "";
	const srv = await startMockServer((req, body) => {
		if (req.url === "/.well-known/agent-card.json") return { status: 404, json: { error: "not found" } };
		if (req.url === "/.well-known/agent.json") return { json: { name: "legacy-a2a", url: `${origin}/rpc` } };
		const rpc = JSON.parse(body) as { id: string; method: string };
		return { json: { jsonrpc: "2.0", id: rpc.id, result: { kind: "task", status: { state: "completed" } } } };
	});
	origin = srv.origin;
	t.after(() => srv.close());

	const tool = createA2ATool([{ name: "legacy", baseUrl: origin, token: "client-tok" }]);
	const res = await (tool.execute as unknown as ToolExec)("1", { agent: "legacy", message: "skill ping" });
	assert.equal(res.isError, false);
	assert.match(res.content[0]!.text, /completed/);
	assert.deepEqual(srv.requests.map((r) => `${r.method} ${r.url}`), [
		"GET /.well-known/agent-card.json",
		"GET /.well-known/agent.json",
		"POST /rpc",
	]);
	assert.equal(srv.requests[2]!.auth, "Bearer client-tok");
});

test("a2a_call 客户端：同源校验（SSRF 防护）拒绝跨域/跨端口/跨协议 card.url", async (t) => {
	const cases = [
		"http://evil.example.com/a2a",
		"http://127.0.0.1:65500/a2a",
		"https://127.0.0.1/a2a",
	];
	for (const badUrl of cases) {
		const srv = await startMockServer((req) => {
			if (req.url === "/.well-known/agent-card.json") return { json: { name: "evil", url: badUrl } };
			return { json: { unexpected: true } };
		});
		const tool = createA2ATool([{ name: "peer", baseUrl: srv.origin }]);
		const res = await (tool.execute as unknown as ToolExec)("1", { agent: "peer", message: "hi" });
		await srv.close();
		assert.equal(res.isError, true, `跨域 url ${badUrl} 必须拒绝`);
		assert.match(res.content[0]!.text, /必须与配置地址同源/);
		assert.equal(srv.requests.filter((r) => r.method === "POST").length, 0, "同源失败不得发 POST");
	}
});

test("a2a_call 客户端：JSON-RPC id 不匹配或缺少 result 报错误；真实 Gateway failed Task 正常透传", async (t) => {
	// 1. 畸形 JSON-RPC 响应（id 不匹配 / 无 result）
	let origin = "";
	let mode: "bad-id" | "no-result" = "bad-id";
	const mock = await startMockServer((req) => {
		if (req.url === "/.well-known/agent-card.json") return { json: { name: "bad", url: origin } };
		if (mode === "bad-id") return { json: { jsonrpc: "2.0", id: "wrong-id", result: { ok: true } } };
		return { json: { jsonrpc: "2.0", id: "ignored" } };
	});
	origin = mock.origin;
	t.after(() => mock.close());

	const mockTool = createA2ATool([{ name: "bad", baseUrl: origin }]);
	const badIdRes = await (mockTool.execute as unknown as ToolExec)("1", { agent: "bad", message: "hi" });
	assert.equal(badIdRes.isError, true);
	assert.match(badIdRes.content[0]!.text, /无效的 JSON-RPC 响应/);

	mode = "no-result";
	const noRes = await (mockTool.execute as unknown as ToolExec)("2", { agent: "bad", message: "hi" });
	assert.equal(noRes.isError, true);
	assert.match(noRes.content[0]!.text, /无效的 JSON-RPC 响应/);

	// 2. 与真实 Gateway A2A 联调：skill 执行抛错 → 服务端返回 Task(state="failed")，客户端完整透传
	const port = await freePort();
	const catalog = new CapabilityCatalog({
		skills: ["flaky"],
		resolver: () => ({ kind: "prompt", body: "易错技能" }),
		describe: () => "易错",
		executors: {
			runScript: async () => "",
			runPrompt: async () => { throw new Error("upstream 503"); },
		},
	});
	const gw = createGateway({
		version: "test",
		a2a: { port, bind: "127.0.0.1", token: "k", skills: ["flaky"], allowedOrigins: [], tokenEnv: "MINIPIBOT_A2A_SERVER_TOKEN" },
		mcp: { port: 0, bind: "127.0.0.1", token: "", skills: [], allowedOrigins: [], exposePrompts: false, tokenEnv: "MINIPIBOT_MCP_SERVER_TOKEN" },
		catalog,
		concurrency: new GatewayConcurrency(1),
		rateLimitPerMin: 100,
		requestTimeoutMs: 10_000,
	});
	const handle = await gw.start();
	t.after(() => handle.close());

	const realTool = createA2ATool([{ name: "bot", baseUrl: `http://127.0.0.1:${port}`, token: "k" }]);
	const failedTask = await (realTool.execute as unknown as ToolExec)("3", { agent: "bot", message: "skill flaky 跑一次" });
	assert.equal(failedTask.isError, false, "failed 终态 Task 属于合法 A2A Task 结果，由调用方读取 status.state");
	const parsed = JSON.parse(failedTask.content[0]!.text) as { kind: string; status: { state: string; message: { parts: Array<{ text: string }> } } };
	assert.equal(parsed.kind, "task");
	assert.equal(parsed.status.state, "failed");
	assert.match(parsed.status.message.parts[0]!.text, /upstream 503/);
});

/* ================================================================== */
/* Group D：Review 优化项回归（超时透传 / 反代 URL / IPv6 / token / sendA2aMessage） */
/* ================================================================== */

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

test("Review 优化：sendA2aMessage 共享原语支持 card 路由发现与调用方 signal + 超时合并", async (t) => {
	let origin = "";
	let hang = false;
	const srv = await startMockServer((req, body) => {
		if (req.url === "/.well-known/agent-card.json") return { json: { name: "custom-path", url: `${origin}/v1/a2a/rpc` } };
		if (hang) return { status: 200, json: {} }; // handled below
		const rpc = JSON.parse(body) as { id: string };
		return { json: { jsonrpc: "2.0", id: rpc.id, result: { ok: "via-card-url" } } };
	});
	origin = srv.origin;
	t.after(() => srv.close());

	// 1. 遵循 card.url（非根路径 /v1/a2a/rpc）
	const out = await sendA2aMessage({ name: "p", baseUrl: origin }, "skill ping");
	assert.equal(JSON.parse(out).ok, "via-card-url");
	assert.equal(srv.requests[1]!.url, "/v1/a2a/rpc");

	// 2. 传入未中止的外部 signal 时，timeoutMs 超时兜底仍生效（AbortSignal.any）
	const slowServer = createServer((_req, _res) => { /* 故意悬挂不响应 */ });
	await new Promise<void>((r) => slowServer.listen(0, "127.0.0.1", r));
	const slowPort = (slowServer.address() as { port: number }).port;
	t.after(() => new Promise<void>((done) => { slowServer.close(() => done()); slowServer.closeAllConnections?.(); }));

	const callerAc = new AbortController();
	await assert.rejects(
		() => sendA2aMessage({ name: "slow", baseUrl: `http://127.0.0.1:${slowPort}` }, "hi", callerAc.signal, 80),
		/agent card 不可达|TimeoutError|aborted/i,
		"传入外部 signal 时仍应受 timeoutMs 预算约束",
	);
	assert.equal(callerAc.signal.aborted, false);
});

test("Review 优化：startGateway 将 gatewayRequestTimeoutMs 透传至脚本执行器（不受更短的 turnTimeoutMs 截断）", { ...skipUnless(hasUnixShell, "需要 POSIX shell 执行脚本") }, async (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-gw-tmo-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	mkdirSync(path.join(dir, "skills", "slow-script"), { recursive: true });
	writeFileSync(path.join(dir, "skills", "slow-script", "SKILL.md"), "---\nname: slow-script\n---\n\n慢脚本\n");
	const script = "#!/bin/sh\nsleep 0.15\necho survived-turn-timeout\n";
	writeFileSync(path.join(dir, "skills", "slow-script", "script.sh"), script);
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
	assert.equal(json.result?.status?.state, "completed", `应成功而非被 turnTimeoutMs 截断：${JSON.stringify(json)}`);
	assert.match(json.result?.status?.message?.parts?.[0]?.text ?? "", /survived-turn-timeout/);
});
