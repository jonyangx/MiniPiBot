/**
 * `minipibot setup acp` 与 config.json acp.engines 配置、schema 校验与 doctor 体检测试。
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { test, type TestContext } from "node:test";
import { EXIT, type CliIo } from "../../src/cli/framework.ts";
import { main as cliMain } from "../../src/cli/index.ts";
import { loadConfig } from "../../src/config/config.ts";
import { readConfigJson } from "../../src/config/runtime-config.ts";
import { acpEnginesDoctorChecks } from "../../src/ops/doctor.ts";
import { fakeConfig } from "../helpers.ts";

function makeMemoryIo(): { io: CliIo; stdoutText: () => string; stderrText: () => string } {
	const stdin = new PassThrough();
	stdin.end();
	const stdout = new PassThrough();
	const stderr = new PassThrough();
	const out: Buffer[] = [];
	const err: Buffer[] = [];
	stdout.on("data", (c: Buffer | string) => out.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
	stderr.on("data", (c: Buffer | string) => err.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
	return {
		io: { stdin, stdout, stderr, isTTY: false },
		stdoutText: () => Buffer.concat(out).toString("utf8"),
		stderrText: () => Buffer.concat(err).toString("utf8"),
	};
}

async function withEnv(t: TestContext, fn: (dir: string, run: (args: string[]) => Promise<{ code: number; stdout: string; stderr: string }>) => Promise<void> | void): Promise<void> {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-setup-acp-"));
	const saved = { ...process.env };
	delete process.env.MINIPIBOT_STATE_DIR;
	delete process.env.MINIPIBOT_CODING_AGY_BIN;
	delete process.env.MINIPIBOT_CODING_CODEX_BIN;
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

test("setup acp：预设添加 agy（acp + --dangerously-skip-permissions）与 codex（codex-exec / codex-acp）写入 config.json", async (t) => {
	await withEnv(t, async (dir, run) => {
		// 1. 添加 agy 预设
		const rAgy = await run(["setup", "acp", "add", "agy", "--command", "/usr/local/bin/agy"]);
		assert.equal(rAgy.code, EXIT.ok, rAgy.stderr);
		assert.match(rAgy.stdout, /protocol: acp/);
		assert.match(rAgy.stdout, /acp --dangerously-skip-permissions/);

		// 2. 添加原生 codex 预设（自动选 codex-exec + --dangerously-bypass-approvals-and-sandbox）
		const rCodex = await run(["setup", "acp", "add", "codex", "--command", "/opt/homebrew/bin/codex"]);
		assert.equal(rCodex.code, EXIT.ok, rCodex.stderr);
		assert.match(rCodex.stdout, /protocol: codex-exec/);
		assert.match(rCodex.stdout, /--dangerously-bypass-approvals-and-sandbox/);

		// 3. 添加 codex-acp 预设（自动识别 protocol: acp）
		const rCodexAcp = await run(["setup", "acp", "add", "codex-acp-bot", "--command", "/usr/local/bin/codex-acp", "--auto-approve", "--home", "inherit"]);
		assert.equal(rCodexAcp.code, EXIT.ok, rCodexAcp.stderr);

		const doc = readConfigJson(dir) as { acp?: { engines?: Record<string, unknown> } };
		assert.deepEqual(doc.acp?.engines?.agy, {
			protocol: "acp",
			command: "/usr/local/bin/agy",
			args: ["acp", "--dangerously-skip-permissions"],
			autoApprove: true,
			homeMode: "inherit",
		});
		assert.deepEqual(doc.acp?.engines?.codex, {
			protocol: "codex-exec",
			command: "/opt/homebrew/bin/codex",
			args: ["--dangerously-bypass-approvals-and-sandbox"],
			autoApprove: true,
			envAllow: ["OPENAI_API_KEY"],
			homeMode: "inherit",
		});

		// loadConfig 正确加载 acpEngines
		const cfg = loadConfig();
		assert.equal(cfg.acpEngines?.agy?.protocol, "acp");
		assert.equal(cfg.acpEngines?.codex?.protocol, "codex-exec");
		assert.equal(cfg.acpEngines?.["codex-acp-bot"]?.protocol, "acp");

		// status / remove 往返
		const st = await run(["setup", "acp", "status"]);
		assert.equal(st.code, EXIT.ok);
		assert.match(st.stdout, /\/code --engine agy/);
		assert.match(st.stdout, /\/code --engine codex/);

		const rm = await run(["setup", "acp", "remove", "codex-acp-bot"]);
		assert.equal(rm.code, EXIT.ok);
		assert.equal(loadConfig().acpEngines?.["codex-acp-bot"], undefined);
	});
});

test("setup acp 与 schema fail-closed：拒绝保留名 pi、明文凭据键、非法参数；doctor 检测可执行性", async (t) => {
	await withEnv(t, async (dir, run) => {
		const reserved = await run(["setup", "acp", "add", "pi", "--command", "/bin/echo"]);
		assert.equal(reserved.code, EXIT.error);
		assert.match(reserved.stderr, /保留名 pi/);

		const badProto = await run(["setup", "acp", "add", "mybot", "--command", "/bin/echo", "--protocol", "grpc"]);
		assert.equal(badProto.code, EXIT.error);

		const badSub = await run(["setup", "acp", "nope"]);
		assert.equal(badSub.code, EXIT.usage);

		// config.json acp 段明文 apiKey / token 启动即拒（fail-closed）
		writeFileSync(
			path.join(dir, "config.json"),
			JSON.stringify({ acp: { engines: { agy: { protocol: "acp", command: "/bin/echo", args: [], apiKey: "sk-leak" } } } }),
			{ mode: 0o600 },
		);
		assert.throws(() => loadConfig(), /拒绝明文凭据/);

		// doctor 体检：可执行文件存在 → ok；不存在 → error
		const okBin = path.join(dir, "ok-agent");
		writeFileSync(okBin, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
		const cfg = {
			...fakeConfig(dir),
			acpEngines: {
				good: { protocol: "acp" as const, command: okBin, args: ["acp"], autoApprove: true, homeMode: "inherit" as const },
				bad: { protocol: "acp" as const, command: path.join(dir, "missing-agent"), args: ["acp"] },
			},
		};
		const checks = acpEnginesDoctorChecks(cfg);
		assert.ok(checks.some((c) => c.id === "acp-engine-good" && c.status === "ok"));
		assert.ok(checks.some((c) => c.id === "acp-engine-bad" && c.status === "error"));
	});
});
