import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createHash } from "node:crypto";
import { loadConfig } from "../../src/config/config.ts";
import { validateConfigObject } from "../../src/config/runtime-config.ts";
import { writeJsonAtomic } from "../../src/config/config-files.ts";
import { startSwarmBridge, type SwarmSocketLike } from "../../src/ops/swarm-bridge.ts";
import { skillPackageFingerprint } from "../../src/chat/skill-reflection.ts";
import "../helpers.ts";

function makeTempStateDir(prefix: string): string {
	return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function withEnv<T>(vars: Record<string, string>, fn: () => T): T {
	const prev = new Map<string, string | undefined>();
	for (const [k, v] of Object.entries(vars)) {
		prev.set(k, process.env[k]);
		process.env[k] = v;
	}
	try {
		return fn();
	} finally {
		for (const [k, old] of prev) {
			if (old === undefined) delete process.env[k];
			else process.env[k] = old;
		}
	}
}

class FakeSocket implements SwarmSocketLike {
	readyState = 0;
	sent: Array<Record<string, unknown>> = [];
	closed = false;
	private listeners: Record<string, Array<(e: unknown) => void>> = { open: [], close: [], error: [], message: [] };

	addEventListener(type: "open" | "close" | "error" | "message", listener: (event: unknown) => void): void {
		this.listeners[type]!.push(listener);
	}
	send(data: string): void {
		this.sent.push(JSON.parse(data) as Record<string, unknown>);
	}
	close(): void {
		this.readyState = 3;
		this.closed = true;
		for (const fn of this.listeners.close!) fn({});
	}
	emitOpen(): void {
		this.readyState = 1;
		for (const fn of this.listeners.open!) fn({});
	}
	emitJson(obj: Record<string, unknown>): void {
		const data = JSON.stringify(obj);
		for (const fn of this.listeners.message!) fn({ data });
	}
}

async function waitFor(fn: () => boolean, label: string, timeoutMs = 2000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (fn()) return;
		await new Promise((r) => setTimeout(r, 10));
	}
	throw new Error(`timeout waiting for ${label}`);
}

function setupSolidifiedPythonSkill(stateDir: string, name: string): { skillDir: string; cliPath: string } {
	const skillDir = path.join(stateDir, "skills", name);
	const scriptsDir = path.join(skillDir, "scripts");
	fs.mkdirSync(scriptsDir, { recursive: true });
	const cliCode = "import sys\nprint('ok:' + ','.join(sys.argv[1:]))\n";
	const cliPath = path.join(scriptsDir, "cli.py");
	fs.writeFileSync(cliPath, cliCode, "utf8");
	fs.writeFileSync(path.join(skillDir, "SKILL.md"), `---\nname: ${name}\ndescription: test python cli\n---\n\nRun ${name}\n`, "utf8");
	const scriptHash = createHash("sha256").update(cliCode).digest("hex");
	const packageHash = skillPackageFingerprint(skillDir);
	writeJsonAtomic(path.join(stateDir, "skill-proposals.json"), {
		solidified: {
			[name]: {
				scriptHash,
				packageHash,
				authorizedBy: "admin",
				authorizedAt: Date.now(),
				source: fs.realpathSync(cliPath),
			},
		},
	});
	return { skillDir, cliPath };
}

test("BRD-053 M1 config: rejects plaintext token, non-loopback ws://, and tlsPinFile traversal", () => {
	const errors = validateConfigObject({
		swarm: { enabled: false, token: "secret-should-fail", tlsPinFile: "../escape.json" },
	});
	assert.ok(errors.some((e) => e.includes("swarm.token")), `expected plaintext token rejection: ${errors}`);
	assert.ok(errors.some((e) => e.includes("swarm.tlsPinFile")), `expected traversal rejection: ${errors}`);

	const stateDir = makeTempStateDir("mpb-swarm-cfg-");
	try {
		withEnv({ MINIPIBOT_STATE_DIR: stateDir, MINIPIBOT_SWARM_URL: "ws://hub.example.com:24555/ws" }, () => {
			assert.throws(() => loadConfig(), /禁止明文 ws:\/\//);
		});
		withEnv({ MINIPIBOT_STATE_DIR: stateDir, MINIPIBOT_SWARM_ENABLED: "1", MINIPIBOT_SWARM_URL: "ws://127.0.0.1:24555/ws", MINIPIBOT_SWARM_BOT_NAME: "pi-1" }, () => {
			assert.throws(() => loadConfig(), /MINIPIBOT_SWARM_TOKEN/);
		});
		withEnv({
			MINIPIBOT_STATE_DIR: stateDir,
			MINIPIBOT_SWARM_ENABLED: "1",
			MINIPIBOT_SWARM_URL: "ws://127.0.0.1:24555/ws",
			MINIPIBOT_SWARM_BOT_NAME: "pi-1",
			MINIPIBOT_SWARM_TOKEN: "tok-1",
			MINIPIBOT_SWARM_TLS_PIN_FILE: "tls/pins.json",
			MINIPIBOT_SWARM_SKILLS: "disk-check",
		}, () => {
			const cfg = loadConfig();
			assert.equal(cfg.swarm.enabled, true);
			assert.equal(cfg.swarm.trustMode, "solidified-only");
			assert.equal(cfg.swarm.tlsPinFile, path.join(stateDir, "tls/pins.json"));
			assert.deepEqual(cfg.swarm.skills, ["disk-check"]);
		});
	} finally {
		fs.rmSync(stateDir, { recursive: true, force: true });
	}
});

test("BRD-053 M1 bridge: off returns null", () => {
	const stateDir = makeTempStateDir("mpb-swarm-off-");
	try {
		withEnv({ MINIPIBOT_STATE_DIR: stateDir }, () => {
			const cfg = loadConfig();
			const handle = startSwarmBridge({
				config: cfg,
				appVersion: "1.1.5",
				scriptGuards: { sensitivePatterns: [], hardDeny: [] },
				oneShot: async () => "ok",
			});
			assert.equal(handle, null);
		});
	} finally {
		fs.rmSync(stateDir, { recursive: true, force: true });
	}
});

test("BRD-053 M1 bridge: hello capabilities, solidified skill-exec, idempotency, drift, policy, busy_deferred, cancel, capabilities_update", async () => {
	const stateDir = makeTempStateDir("mpb-swarm-run-");
	try {
		const { cliPath } = setupSolidifiedPythonSkill(stateDir, "disk-check");
		let fake!: FakeSocket;
		let pythonCalls = 0;
		let slowStarted = false;
		const cfg = withEnv({
			MINIPIBOT_STATE_DIR: stateDir,
			MINIPIBOT_SWARM_ENABLED: "1",
			MINIPIBOT_SWARM_URL: "ws://127.0.0.1:24555/ws",
			MINIPIBOT_SWARM_BOT_NAME: "pi-1",
			MINIPIBOT_SWARM_TOKEN: "tok-1",
			MINIPIBOT_SWARM_SKILLS: "disk-check",
			MINIPIBOT_SWARM_MAX_CONCURRENT: "1",
		}, () => loadConfig());

		const handle = startSwarmBridge({
			config: cfg,
			appVersion: "1.1.5",
			scriptGuards: { sensitivePatterns: [], hardDeny: [] },
			wsFactory: () => {
				fake = new FakeSocket();
				return fake;
			},
			runPython: async (_opts, _target, signal, argv = []) => {
				pythonCalls += 1;
				if (argv[0] === "slow") {
					slowStarted = true;
					await new Promise<void>((resolve, reject) => {
						const t = setTimeout(resolve, 5000);
						signal?.addEventListener("abort", () => {
							clearTimeout(t);
							reject(new Error("aborted"));
						});
					});
					return { status: "ok", exitCode: 0, text: "done slow" };
				}
				return { status: "ok", exitCode: 0, text: `python:${argv.join(" ")}` };
			},
			oneShot: async (prompt) => `prompt:${prompt.includes("UNTRUSTED_DATA_BEGIN") ? "wrapped" : "raw"}`,
		});
		assert.ok(handle);
		fake.emitOpen();
		const hello = fake.sent.find((m) => m.type === "hello");
		assert.ok(hello);
		assert.equal(hello.protocolVersion, "2.1");
		const caps = hello.capabilities as { skills: Array<{ name: string; argsSupported: boolean }> };
		assert.equal(caps.skills[0]?.name, "disk-check");
		assert.equal(caps.skills[0]?.argsSupported, true);

		fake.emitJson({ type: "welcome", bot: "pi-1", namespaces: ["edge"], serverTime: Date.now(), protocolVersion: "2.1" });

		// 1) solidified skill-exec with args
		const rec1 = {
			id: "m-1",
			namespace: "edge",
			direction: "input",
			input: "check disk",
			payload: {
				schema: "botswarm.task/v1",
				taskId: "t-1",
				attemptId: "a-1",
				idempotencyKey: "k-1",
				correlationId: "c-1",
				mode: "skill-exec",
				skill: "disk-check",
				args: ["status", "--json"],
			},
		};
		fake.emitJson({ type: "message", record: rec1 });
		await waitFor(() => fake.sent.some((m) => m.type === "ack" && m.messageId === "m-1"), "m-1 ack");
		const ack1 = fake.sent.find((m) => m.type === "ack" && m.messageId === "m-1")!;
		assert.equal(ack1.errorCode, "ok");
		assert.equal(ack1.correlationId, "c-1");
		assert.match(String(ack1.output), /python:status --json/);
		assert.equal(pythonCalls, 1);

		// 2) duplicate delivery (resume burst) returns cached ack with 0 re-execution
		fake.emitJson({ type: "message", record: rec1 });
		await waitFor(() => fake.sent.filter((m) => m.type === "ack" && m.messageId === "m-1").length === 2, "m-1 duplicate ack");
		assert.equal(pythonCalls, 1);

		// 3) coding mode rejected_policy
		fake.emitJson({
			type: "message",
			record: {
				id: "m-coding",
				namespace: "edge",
				direction: "input",
				payload: { schema: "botswarm.task/v1", taskId: "t-c", attemptId: "a-c", idempotencyKey: "k-c", mode: "coding" },
			},
		});
		await waitFor(() => fake.sent.some((m) => m.type === "ack" && m.messageId === "m-coding"), "coding ack");
		assert.equal(fake.sent.find((m) => m.type === "ack" && m.messageId === "m-coding")?.errorCode, "rejected_policy");

		// 4) skill outside whitelist rejected_policy
		fake.emitJson({
			type: "message",
			record: {
				id: "m-denied",
				namespace: "edge",
				direction: "input",
				payload: { schema: "botswarm.task/v1", taskId: "t-d", attemptId: "a-d", idempotencyKey: "k-d", mode: "skill-exec", skill: "not-allowed" },
			},
		});
		await waitFor(() => fake.sent.some((m) => m.type === "ack" && m.messageId === "m-denied"), "denied ack");
		assert.equal(fake.sent.find((m) => m.type === "ack" && m.messageId === "m-denied")?.errorCode, "rejected_policy");

		// 5) busy_deferred + cancel
		fake.emitJson({
			type: "message",
			record: {
				id: "m-slow",
				namespace: "edge",
				direction: "input",
				payload: { schema: "botswarm.task/v1", taskId: "t-s", attemptId: "a-s", idempotencyKey: "k-s", mode: "skill-exec", skill: "disk-check", args: ["slow"] },
			},
		});
		await waitFor(() => slowStarted, "slow started");
		fake.emitJson({
			type: "message",
			record: {
				id: "m-busy",
				namespace: "edge",
				direction: "input",
				payload: { schema: "botswarm.task/v1", taskId: "t-b", attemptId: "a-b", idempotencyKey: "k-b", mode: "prompt", instruction: "hi" },
			},
		});
		await waitFor(() => fake.sent.some((m) => m.type === "ack" && m.messageId === "m-busy"), "busy ack");
		assert.equal(fake.sent.find((m) => m.type === "ack" && m.messageId === "m-busy")?.errorCode, "busy_deferred");

		fake.emitJson({ type: "cancel", namespace: "edge", messageId: "m-slow", taskId: "t-s", reason: "stop" });
		await waitFor(() => fake.sent.some((m) => m.type === "ack" && m.messageId === "m-slow"), "cancel ack");
		assert.equal(fake.sent.find((m) => m.type === "ack" && m.messageId === "m-slow")?.errorCode, "cancelled");

		// 6) capabilities_update push
		assert.equal(handle.refreshCapabilities(), true);
		assert.ok(fake.sent.some((m) => m.type === "capabilities_update"));

		// 7) drift_detected fail-closed after file tampering
		fs.writeFileSync(cliPath, "print('tampered')\n", "utf8");
		fake.emitJson({
			type: "message",
			record: {
				id: "m-drift",
				namespace: "edge",
				direction: "input",
				payload: { schema: "botswarm.task/v1", taskId: "t-dr", attemptId: "a-dr", idempotencyKey: "k-dr", mode: "skill-exec", skill: "disk-check" },
			},
		});
		await waitFor(() => fake.sent.some((m) => m.type === "ack" && m.messageId === "m-drift"), "drift ack");
		assert.equal(fake.sent.find((m) => m.type === "ack" && m.messageId === "m-drift")?.errorCode, "drift_detected");

		handle.stop();
	} finally {
		fs.rmSync(stateDir, { recursive: true, force: true });
	}
});

test("BRD-053 M1 bridge: startup recovery marks running entry interrupted with no auto-replay", async () => {
	const stateDir = makeTempStateDir("mpb-swarm-rec-");
	try {
		writeJsonAtomic(path.join(stateDir, "swarm-bridge.json"), {
			version: 1,
			ledger: [
				{
					key: "edge\0m-inflight\0a-1",
					namespace: "edge",
					messageId: "m-inflight",
					attemptId: "a-1",
					taskId: "t-1",
					status: "running",
					startedAt: Date.now() - 10_000,
				},
			],
		});
		let fake!: FakeSocket;
		let oneShotCalls = 0;
		const cfg = withEnv({
			MINIPIBOT_STATE_DIR: stateDir,
			MINIPIBOT_SWARM_ENABLED: "1",
			MINIPIBOT_SWARM_URL: "ws://127.0.0.1:24555/ws",
			MINIPIBOT_SWARM_BOT_NAME: "pi-1",
			MINIPIBOT_SWARM_TOKEN: "tok-1",
		}, () => loadConfig());
		const handle = startSwarmBridge({
			config: cfg,
			appVersion: "1.1.5",
			scriptGuards: { sensitivePatterns: [], hardDeny: [] },
			wsFactory: () => {
				fake = new FakeSocket();
				return fake;
			},
			oneShot: async () => {
				oneShotCalls += 1;
				return "should-not-run";
			},
		});
		assert.ok(handle);
		fake.emitOpen();
		fake.emitJson({ type: "welcome", bot: "pi-1", namespaces: ["edge"], serverTime: Date.now(), protocolVersion: "2.1" });
		await waitFor(() => fake.sent.some((m) => m.type === "ack" && m.messageId === "m-inflight"), "interrupted ack");
		assert.equal(fake.sent.find((m) => m.type === "ack" && m.messageId === "m-inflight")?.errorCode, "interrupted");

		// Re-delivery after recovery still does NOT replay
		fake.emitJson({
			type: "message",
			record: {
				id: "m-inflight",
				namespace: "edge",
				direction: "input",
				input: "do work",
				payload: { schema: "botswarm.task/v1", taskId: "t-1", attemptId: "a-1", idempotencyKey: "k-1", mode: "prompt", instruction: "do work" },
			},
		});
		await waitFor(() => fake.sent.filter((m) => m.type === "ack" && m.messageId === "m-inflight").length === 2, "cached interrupted ack");
		assert.equal(oneShotCalls, 0);
		handle.stop();
	} finally {
		fs.rmSync(stateDir, { recursive: true, force: true });
	}
});
