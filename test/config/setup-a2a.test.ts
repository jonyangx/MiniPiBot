/**
 * `minipibot setup a2a` 与 config.json A2A 配置分层测试：
 *   - 入站 A2A Server 配置写入 config.json gateway.*（port/bind/publicUrl/skills/origins/concurrency/rateLimit/timeoutMs）
 *   - 凭据隔离：--token / --generate-token 写 <stateDir>/.env（0600），绝不写 config.json、绝不回显 stdout
 *   - 快捷子命令：add-skill / remove-skill / disable / status / add-agent / remove-agent / list-agents
 *   - schema fail-closed：config.json a2a.agents[].token 明文凭据与 gateway.*token* 均拒启
 *   - 端到端闭环：minipibot setup a2a 写 config.json + .env → loadConfig() → buildBackgroundServices().startGateway() → a2a_call 调通
 */
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { test, type TestContext } from "node:test";
import { EXIT, type CliIo } from "../../src/cli/framework.ts";
import { main as cliMain } from "../../src/cli/index.ts";
import { loadConfig } from "../../src/config/config.ts";
import { readEnvFile } from "../../src/config/env-file.ts";
import { readConfigJson } from "../../src/config/runtime-config.ts";
import { buildBackgroundServices } from "../../src/ops/serve-background.ts";
import { createA2ATool } from "../../tools/agent-calls.ts";
import "../helpers.ts";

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

function makeMemoryIo(): { io: CliIo; stdoutText: () => string; stderrText: () => string } {
	const stdin = new PassThrough();
	stdin.end();
	const stdout = new PassThrough();
	const stderr = new PassThrough();
	const outChunks: Buffer[] = [];
	const errChunks: Buffer[] = [];
	stdout.on("data", (c: Buffer | string) => outChunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
	stderr.on("data", (c: Buffer | string) => errChunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
	return {
		io: { stdin, stdout, stderr, isTTY: false },
		stdoutText: () => Buffer.concat(outChunks).toString("utf8"),
		stderrText: () => Buffer.concat(errChunks).toString("utf8"),
	};
}

async function withEnv(t: TestContext, fn: (dir: string, run: (args: string[]) => Promise<{ code: number; stdout: string; stderr: string }>) => Promise<void> | void): Promise<void> {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-setup-a2a-"));
	const saved = { ...process.env };
	const clearKeys = [
		"MINIPIBOT_STATE_DIR",
		"MINIPIBOT_A2A_SERVER_PORT",
		"MINIPIBOT_A2A_SERVER_BIND",
		"MINIPIBOT_A2A_SERVER_TOKEN",
		"MINIPIBOT_A2A_PUBLIC_URL",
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
		"MINIPIBOT_MCP_ALLOWED_ORIGINS",
		"MINIPIBOT_A2A_AGENT_CODER_TOKEN",
		"CUSTOM_PEER_TOKEN",
	];
	for (const k of clearKeys) delete process.env[k];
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
	const run = async (args: string[]) => {
		const { io, stdoutText, stderrText } = makeMemoryIo();
		const code = await cliMain(["--state-dir", dir, ...args], io);
		return { code, stdout: stdoutText(), stderr: stderrText() };
	};
	await fn(dir, run);
}

test("setup a2a：配置入站 Server 写入 config.json，token 写入 .env 且绝不落盘 config.json 或回显", async (t) => {
	await withEnv(t, async (dir, run) => {
		const res = await run([
			"setup", "a2a",
			"--port", "41241",
			"--bind", "0.0.0.0",
			"--public-url", "https://bot.example.com/",
			"--skills", "Daily-Brief,backup",
			"--origins", "https://ui.example.com",
			"--concurrency", "2",
			"--rate-limit", "120",
			"--timeout-ms", "180000",
			"--token", "my-super-secret-token",
		]);
		assert.equal(res.code, EXIT.ok, res.stderr);
		assert.ok(!res.stdout.includes("my-super-secret-token"), "stdout 绝不回显明文 token");

		// 校验 config.json 内容（无明文 token）
		const rawJson = readFileSync(path.join(dir, "config.json"), "utf8");
		assert.ok(!rawJson.includes("my-super-secret-token"), "config.json 绝不包含明文 token");
		const doc = readConfigJson(dir) as { gateway?: Record<string, unknown> };
		assert.deepEqual(doc.gateway, {
			a2aServerPort: 41241,
			a2aServerBind: "0.0.0.0",
			a2aPublicUrl: "https://bot.example.com",
			a2aSkills: ["daily-brief", "backup"],
			allowedOrigins: ["https://ui.example.com"],
			maxConcurrency: 2,
			rateLimit: 120,
			requestTimeoutMs: 180000,
		});

		// 校验 .env 落盘 token
		const dotenv = readEnvFile(path.join(dir, ".env"));
		assert.equal(dotenv.get("MINIPIBOT_A2A_SERVER_TOKEN"), "my-super-secret-token");

		// loadConfig 正确读取 config.json + .env（无真实 env 覆盖）
		const cfg = loadConfig();
		assert.equal(cfg.a2aServerPort, 41241);
		assert.equal(cfg.a2aServerBind, "0.0.0.0");
		assert.equal(cfg.a2aPublicUrl, "https://bot.example.com");
		assert.equal(cfg.a2aServerToken, "my-super-secret-token");
		assert.deepEqual(cfg.a2aSkills, ["daily-brief", "backup"]);
		assert.equal(cfg.gatewayMaxConcurrency, 2);
		assert.equal(cfg.gatewayRateLimit, 120);
		assert.equal(cfg.gatewayRequestTimeoutMs, 180000);
		assert.deepEqual(cfg.gatewayAllowedOrigins, ["https://ui.example.com"]);

		// 真实 env 优先级仍高于 config.json
		process.env.MINIPIBOT_A2A_SERVER_PORT = "42999";
		process.env.MINIPIBOT_A2A_SERVER_BIND = "127.0.0.1";
		const overridden = loadConfig();
		assert.equal(overridden.a2aServerPort, 42999);
		assert.equal(overridden.a2aServerBind, "127.0.0.1");
		delete process.env.MINIPIBOT_A2A_SERVER_PORT;
		delete process.env.MINIPIBOT_A2A_SERVER_BIND;

		// --clear-public-url / disable 生效
		const cleared = await run(["setup", "a2a", "--clear-public-url"]);
		assert.equal(cleared.code, EXIT.ok);
		assert.equal(loadConfig().a2aPublicUrl, undefined);

		const disabled = await run(["setup", "a2a", "disable"]);
		assert.equal(disabled.code, EXIT.ok);
		assert.equal(loadConfig().a2aServerPort, 0);
	});
});

test("setup a2a：--generate-token 生成 256-bit 随机凭据；add-skill / remove-skill 与非 loopback 无 token 告警", async (t) => {
	await withEnv(t, async (dir, run) => {
		// 非 loopback 无 token 给明确告警
		const warnRes = await run(["setup", "a2a", "--port", "41241", "--bind", "0.0.0.0"]);
		assert.equal(warnRes.code, EXIT.ok);
		assert.match(warnRes.stdout, /fail-closed 拒绝/);

		// --generate-token 生成 64 hex 写入 .env，不回显原文
		const genRes = await run(["setup", "a2a", "--generate-token"]);
		assert.equal(genRes.code, EXIT.ok);
		const generated = readEnvFile(path.join(dir, ".env")).get("MINIPIBOT_A2A_SERVER_TOKEN") ?? "";
		assert.match(generated, /^[0-9a-f]{64}$/);
		assert.ok(!genRes.stdout.includes(generated), "--generate-token 不在 stdout 回显明文");

		// add-skill / remove-skill
		const add1 = await run(["setup", "a2a", "add-skill", "weather", "daily-brief"]);
		assert.equal(add1.code, EXIT.ok);
		assert.deepEqual(loadConfig().a2aSkills, ["weather", "daily-brief"]);

		const rm1 = await run(["setup", "a2a", "remove-skill", "weather"]);
		assert.equal(rm1.code, EXIT.ok);
		assert.deepEqual(loadConfig().a2aSkills, ["daily-brief"]);

		// status 展示完整摘要且不泄露 token
		const statusRes = await run(["setup", "a2a", "status"]);
		assert.equal(statusRes.code, EXIT.ok);
		assert.match(statusRes.stdout, /已启用（0\.0\.0\.0:41241/);
		assert.match(statusRes.stdout, /Bearer token 已配置/);
		assert.ok(!statusRes.stdout.includes(generated));
	});
});

test("setup a2a：add-agent / list-agents / remove-agent 写 config.json a2a.agents（仅存 tokenEnv 引用，拒明文 token）", async (t) => {
	await withEnv(t, async (dir, run) => {
		const add1 = await run([
			"setup", "a2a", "add-agent", "coder",
			"--url", "http://10.0.0.5:41241/",
			"--token", "coder-secret-123",
		]);
		assert.equal(add1.code, EXIT.ok, add1.stderr);
		assert.ok(!add1.stdout.includes("coder-secret-123"), "add-agent 不回显明文 token");

		const add2 = await run([
			"setup", "a2a", "add-agent", "reviewer",
			"--url", "https://rev.example.com",
			"--token-env", "CUSTOM_PEER_TOKEN",
		]);
		assert.equal(add2.code, EXIT.ok, add2.stderr);

		// config.json 只存 tokenEnv，绝不含明文
		const rawJson = readFileSync(path.join(dir, "config.json"), "utf8");
		assert.ok(!rawJson.includes("coder-secret-123"));
		const doc = readConfigJson(dir) as { a2a?: { agents?: unknown[] } };
		assert.deepEqual(doc.a2a?.agents, [
			{ name: "coder", baseUrl: "http://10.0.0.5:41241", tokenEnv: "MINIPIBOT_A2A_AGENT_CODER_TOKEN" },
			{ name: "reviewer", baseUrl: "https://rev.example.com", tokenEnv: "CUSTOM_PEER_TOKEN" },
		]);

		// loadConfig 自动从 .env / process.env 解析 tokenEnv
		process.env.CUSTOM_PEER_TOKEN = "rev-from-env";
		const cfg = loadConfig();
		assert.deepEqual(cfg.a2aAgents, [
			{ name: "coder", baseUrl: "http://10.0.0.5:41241", token: "coder-secret-123" },
			{ name: "reviewer", baseUrl: "https://rev.example.com", token: "rev-from-env" },
		]);

		const listRes = await run(["setup", "a2a", "list-agents"]);
		assert.equal(listRes.code, EXIT.ok);
		assert.match(listRes.stdout, /coder → http:\/\/10\.0\.0\.5:41241/);
		assert.match(listRes.stdout, /reviewer → https:\/\/rev\.example\.com/);

		const rmRes = await run(["setup", "a2a", "remove-agent", "coder"]);
		assert.equal(rmRes.code, EXIT.ok);
		assert.deepEqual(loadConfig().a2aAgents.map((a) => a.name), ["reviewer"]);

		// 手工向 config.json a2a.agents 注入明文 token → loadConfig fail-closed 拒启
		writeFileSync(
			path.join(dir, "config.json"),
			JSON.stringify({ a2a: { agents: [{ name: "evil", baseUrl: "http://127.0.0.1:41241", token: "plaintext-leak" }] } }),
			{ mode: 0o600 },
		);
		assert.throws(() => loadConfig(), /拒绝明文凭据/);
	});
});

test("setup a2a：非法参数与冲突选项 fail-closed 拒绝，minipibot config set gateway.* 可用", async (t) => {
	await withEnv(t, async (_dir, run) => {
		const badSub = await run(["setup", "a2a", "unknown-verb"]);
		assert.equal(badSub.code, EXIT.usage);

		const conflictTok = await run(["setup", "a2a", "--token", "abc", "--generate-token"]);
		assert.equal(conflictTok.code, EXIT.usage);

		const badPort = await run(["setup", "a2a", "--port", "70000"]);
		assert.equal(badPort.code, EXIT.error);

		const badSkill = await run(["setup", "a2a", "--skills", "../escape"]);
		assert.equal(badSkill.code, EXIT.error);

		const badUrl = await run(["setup", "a2a", "--public-url", "https://user:pass@evil.com"]);
		assert.equal(badUrl.code, EXIT.error);

		// minipibot config set gateway.a2aServerPort 同样受支持且经 schema 校验
		const setPort = await run(["config", "set", "gateway.a2aServerPort", "41245"]);
		assert.equal(setPort.code, EXIT.ok, setPort.stderr);
		assert.equal(loadConfig().a2aServerPort, 41245);
	});
});

test("端到端闭环：minipibot setup a2a 写 config.json → loadConfig → startGateway → a2a_call 调通", async (t) => {
	await withEnv(t, async (dir, run) => {
		const port = await freePort();
		// 准备一个 prompt skill（但用真实 script 采纳或者 tasks/get + agent-card 验证）
		mkdirSync(path.join(dir, "skills", "hello"), { recursive: true });
		writeFileSync(path.join(dir, "skills", "hello", "SKILL.md"), "---\nname: hello\ndescription: 打招呼技能\n---\n\n向用户问好\n");

		// 1. 仅通过 minipibot setup a2a 完成服务端与客户端配置（全部落盘 config.json + .env）
		const r1 = await run([
			"setup", "a2a",
			"--port", String(port),
			"--bind", "127.0.0.1",
			"--skills", "hello",
			"--token", "e2e-setup-token",
		]);
		assert.equal(r1.code, EXIT.ok, r1.stderr);

		const r2 = await run([
			"setup", "a2a", "add-agent", "self-bot",
			"--url", `http://127.0.0.1:${port}`,
			"--token", "e2e-setup-token",
		]);
		assert.equal(r2.code, EXIT.ok, r2.stderr);

		// 2. loadConfig() 直接从 config.json + .env 加载完整配置并启动 Gateway
		const cfg = loadConfig();
		assert.equal(cfg.a2aServerPort, port);
		assert.equal(cfg.a2aAgents.length, 1);
		assert.equal(cfg.a2aAgents[0]!.token, "e2e-setup-token");

		const bg = buildBackgroundServices({
			config: cfg,
			appVersion: "1.0.1-e2e",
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
		assert.ok(handle);

		// 3. 验证 agent card 与 a2a_call 客户端基于 config.json 的 a2aAgents 正常互通（名单外拒绝证明认证与协议全链打通）
		const cardRes = await fetch(`http://127.0.0.1:${port}/.well-known/agent-card.json`);
		assert.equal(cardRes.status, 200);
		const card = await cardRes.json() as { skills: Array<{ id: string; description: string }> };
		assert.deepEqual(card.skills.map((s) => [s.id, s.description]), [["hello", "打招呼技能"]]);

		const tool = createA2ATool(cfg.a2aAgents) as unknown as {
			execute: (id: string, params: unknown) => Promise<{ content: Array<{ text: string }>; isError: boolean }>;
		};
		// 用无指令的 prompt skill 验证完整经过：agent card 探测 → 同源校验 → Bearer 认证 → message/send 参数校验
		const checked = await tool.execute("1", { agent: "self-bot", message: "skill hello" });
		assert.equal(checked.isError, true);
		assert.match(checked.content[0]!.text, /需要指令/);
	});
});
