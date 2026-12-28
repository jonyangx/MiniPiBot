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

test("BRD-053 M2 bridge: local-admin-approval waiting_approval, denied, timeout, and cancel during wait", async () => {
	const stateDir = makeTempStateDir("mpb-swarm-apr-");
	try {
		let fake!: FakeSocket;
		let verdictQueue: Array<"approved" | "denied" | "timeout" | "block"> = ["approved", "denied", "timeout", "block"];
		let oneShotCalls = 0;
		const cfg = withEnv({
			MINIPIBOT_STATE_DIR: stateDir,
			MINIPIBOT_SWARM_ENABLED: "1",
			MINIPIBOT_SWARM_URL: "ws://127.0.0.1:24555/ws",
			MINIPIBOT_SWARM_BOT_NAME: "pi-1",
			MINIPIBOT_SWARM_TOKEN: "tok-1",
			MINIPIBOT_SWARM_TRUST_MODE: "local-admin-approval",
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
			requestApproval: async (req) => {
				const next = verdictQueue.shift() ?? "denied";
				if (next === "block") {
					await new Promise<void>((_, reject) => req.signal.addEventListener("abort", () => reject(new Error("aborted"))));
				}
				return next as "approved" | "denied" | "timeout";
			},
			oneShot: async () => {
				oneShotCalls += 1;
				return "diag ok";
			},
		});
		assert.ok(handle);
		fake.emitOpen();
		fake.emitJson({ type: "welcome", bot: "pi-1", namespaces: ["ops"], serverTime: Date.now(), protocolVersion: "2.1" });

		// 1) Approved path emits waiting_approval -> running -> ok
		fake.emitJson({
			type: "message",
			record: {
				id: "m-ok",
				namespace: "ops",
				direction: "input",
				payload: { schema: "botswarm.task/v1", taskId: "t-ok", attemptId: "a-1", idempotencyKey: "k-ok", mode: "readonly-diag", instruction: "check" },
			},
		});
		await waitFor(() => fake.sent.some((m) => m.type === "ack" && m.messageId === "m-ok"), "m-ok ack");
		assert.equal(fake.sent.find((m) => m.type === "ack" && m.messageId === "m-ok")?.errorCode, "ok");
		assert.ok(fake.sent.some((m) => m.type === "progress" && m.messageId === "m-ok" && m.phase === "waiting_approval"));
		assert.ok(fake.sent.some((m) => m.type === "progress" && m.messageId === "m-ok" && m.phase === "running"));
		assert.equal(oneShotCalls, 1);

		// 2) Denied -> rejected_policy (0 model calls)
		fake.emitJson({
			type: "message",
			record: {
				id: "m-deny",
				namespace: "ops",
				direction: "input",
				payload: { schema: "botswarm.task/v1", taskId: "t-d", attemptId: "a-1", idempotencyKey: "k-d", mode: "readonly-diag", instruction: "check" },
			},
		});
		await waitFor(() => fake.sent.some((m) => m.type === "ack" && m.messageId === "m-deny"), "m-deny ack");
		assert.equal(fake.sent.find((m) => m.type === "ack" && m.messageId === "m-deny")?.errorCode, "rejected_policy");
		assert.equal(oneShotCalls, 1);

		// 3) Timeout -> timeout (0 model calls)
		fake.emitJson({
			type: "message",
			record: {
				id: "m-to",
				namespace: "ops",
				direction: "input",
				payload: { schema: "botswarm.task/v1", taskId: "t-to", attemptId: "a-1", idempotencyKey: "k-to", mode: "readonly-diag", instruction: "check" },
			},
		});
		await waitFor(() => fake.sent.some((m) => m.type === "ack" && m.messageId === "m-to"), "m-to ack");
		assert.equal(fake.sent.find((m) => m.type === "ack" && m.messageId === "m-to")?.errorCode, "timeout");
		assert.equal(oneShotCalls, 1);

		// 4) Cancel while waiting_approval -> cancelled (0 model calls)
		fake.emitJson({
			type: "message",
			record: {
				id: "m-can",
				namespace: "ops",
				direction: "input",
				payload: { schema: "botswarm.task/v1", taskId: "t-c", attemptId: "a-1", idempotencyKey: "k-c", mode: "readonly-diag", instruction: "check" },
			},
		});
		await waitFor(() => fake.sent.some((m) => m.type === "progress" && m.messageId === "m-can" && m.phase === "waiting_approval"), "m-can waiting");
		fake.emitJson({ type: "cancel", namespace: "ops", messageId: "m-can", taskId: "t-c", reason: "hub cancel" });
		await waitFor(() => fake.sent.some((m) => m.type === "ack" && m.messageId === "m-can"), "m-can ack");
		assert.equal(fake.sent.find((m) => m.type === "ack" && m.messageId === "m-can")?.errorCode, "cancelled");
		assert.equal(oneShotCalls, 1);

		handle.stop();
	} finally {
		fs.rmSync(stateDir, { recursive: true, force: true });
	}
});

test("BRD-053 M2 bridge: large output uploads redacted artifact with sha256, attaches evidence, reports usage, and falls back on error", async () => {
	const stateDir = makeTempStateDir("mpb-swarm-art-");
	try {
		let fake!: FakeSocket;
		let uploadedPayload = "";
		let uploadedSha = "";
		let failNextUpload = false;
		const usageEvents: Array<{ messageId: string; elapsedMs?: number }> = [];
		const secret = "sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789";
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
			artifactThresholdBytes: 1024,
			wsFactory: () => {
				fake = new FakeSocket();
				return fake;
			},
			uploadArtifact: async (req) => {
				if (failNextUpload) throw new Error("hub 503");
				uploadedPayload = req.content;
				uploadedSha = req.sha256;
				return { id: "art-uuid-1", sha256: req.sha256 };
			},
			onUsage: (e) => {
				usageEvents.push({ messageId: e.messageId, elapsedMs: e.usage.elapsedMs });
			},
			oneShot: async () => `token=${secret}\n${"L".repeat(2048)}`,
		});
		assert.ok(handle);
		fake.emitOpen();
		fake.emitJson({ type: "welcome", bot: "pi-1", namespaces: ["ops"], serverTime: Date.now(), protocolVersion: "2.1" });

		// 1) Upload succeeds, secret redacted from BOTH artifact and inline ack
		fake.emitJson({
			type: "message",
			record: {
				id: "m-big",
				namespace: "ops",
				direction: "input",
				payload: { schema: "botswarm.task/v1", taskId: "t-big", attemptId: "a-1", idempotencyKey: "k-big", correlationId: "corr-1", mode: "prompt", instruction: "dump" },
			},
		});
		await waitFor(() => fake.sent.some((m) => m.type === "ack" && m.messageId === "m-big"), "m-big ack");
		const bigAck = fake.sent.find((m) => m.type === "ack" && m.messageId === "m-big")!;
		assert.deepEqual(bigAck.evidence, ["art-uuid-1"]);
		assert.ok(!String(bigAck.output).includes(secret), "secret leaked into ack.output");
		assert.ok(!uploadedPayload.includes(secret), "secret leaked into uploaded artifact");
		assert.equal(uploadedSha, createHash("sha256").update(uploadedPayload, "utf8").digest("hex"));
		assert.equal((bigAck.usage as { billingSource?: string })?.billingSource, "estimated");
		assert.ok(usageEvents.some((u) => u.messageId === "m-big" && typeof u.elapsedMs === "number"));

		// 2) Upload fails -> falls back to truncated inline output without throwing
		failNextUpload = true;
		fake.emitJson({
			type: "message",
			record: {
				id: "m-big-fail",
				namespace: "ops",
				direction: "input",
				payload: { schema: "botswarm.task/v1", taskId: "t-bf", attemptId: "a-1", idempotencyKey: "k-bf", mode: "prompt", instruction: "dump" },
			},
		});
		await waitFor(() => fake.sent.some((m) => m.type === "ack" && m.messageId === "m-big-fail"), "m-big-fail ack");
		const failAck = fake.sent.find((m) => m.type === "ack" && m.messageId === "m-big-fail")!;
		assert.equal(failAck.errorCode, "ok");
		assert.equal(failAck.evidence, undefined);
		assert.match(String(failAck.output), /artifact upload failed/);

		handle.stop();
	} finally {
		fs.rmSync(stateDir, { recursive: true, force: true });
	}
});

test("BRD-053 config: agent-session trustMode accepted, unknown rejected", () => {
	const stateDir = makeTempStateDir("mpb-swarm-agcfg-");
	try {
		const base = {
			MINIPIBOT_STATE_DIR: stateDir,
			MINIPIBOT_SWARM_ENABLED: "1",
			MINIPIBOT_SWARM_URL: "ws://127.0.0.1:24555/ws",
			MINIPIBOT_SWARM_BOT_NAME: "pi-1",
			MINIPIBOT_SWARM_TOKEN: "tok-1",
		};
		withEnv({ ...base, MINIPIBOT_SWARM_TRUST_MODE: "agent-session" }, () => {
			assert.equal(loadConfig().swarm.trustMode, "agent-session");
		});
		withEnv({ ...base, MINIPIBOT_SWARM_TRUST_MODE: "full-agent" }, () => {
			assert.throws(() => loadConfig(), /trustMode 非法/);
		});
	} finally {
		fs.rmSync(stateDir, { recursive: true, force: true });
	}
});

test("BRD-053 bridge: agent-session routes prompt/readonly-diag/@mention through runAgentTask with fenced prompt; coding and local-admin-only stay rejected", async () => {
	const stateDir = makeTempStateDir("mpb-swarm-agent-");
	try {
		let fake!: FakeSocket;
		let agentCalls = 0;
		let lastPrompt = "";
		let oneShotCalls = 0;
		const secret = "sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789";
		const cfg = withEnv({
			MINIPIBOT_STATE_DIR: stateDir,
			MINIPIBOT_SWARM_ENABLED: "1",
			MINIPIBOT_SWARM_URL: "ws://127.0.0.1:24555/ws",
			MINIPIBOT_SWARM_BOT_NAME: "pi-1",
			MINIPIBOT_SWARM_TOKEN: "tok-1",
			MINIPIBOT_SWARM_TRUST_MODE: "agent-session",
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
			runAgentTask: async (prompt) => {
				agentCalls += 1;
				lastPrompt = prompt;
				return `agent done (token=${secret})`;
			},
			oneShot: async () => {
				oneShotCalls += 1;
				return "should-not-run";
			},
		});
		assert.ok(handle);
		fake.emitOpen();
		const hello = fake.sent.find((m) => m.type === "hello");
		assert.equal((hello?.capabilities as { trustMode?: string })?.trustMode, "agent-session");
		fake.emitJson({ type: "welcome", bot: "pi-1", namespaces: ["edge"], serverTime: Date.now(), protocolVersion: "2.1" });

		// 1) prompt mode -> runAgentTask with fenced prompt, sanitized output, ok ack
		fake.emitJson({
			type: "message",
			record: {
				id: "m-ap",
				namespace: "edge",
				direction: "input",
				payload: { schema: "botswarm.task/v1", taskId: "t-ap", attemptId: "a-1", idempotencyKey: "k-ap", mode: "prompt", instruction: "summarize uptime" },
			},
		});
		await waitFor(() => fake.sent.some((m) => m.type === "ack" && m.messageId === "m-ap"), "m-ap ack");
		const apAck = fake.sent.find((m) => m.type === "ack" && m.messageId === "m-ap")!;
		assert.equal(apAck.errorCode, "ok");
		assert.ok(!String(apAck.output).includes(secret), "secret leaked into agent ack.output");
		assert.match(lastPrompt, /受限执行代理/);
		assert.match(lastPrompt, /UNTRUSTED_DATA_BEGIN/);
		assert.match(lastPrompt, /summarize uptime/);
		assert.equal(agentCalls, 1);
		assert.equal(oneShotCalls, 0);

		// 2) readonly-diag allowed under agent-session (no waiting_approval), still agent executor
		fake.emitJson({
			type: "message",
			record: {
				id: "m-diag",
				namespace: "edge",
				direction: "input",
				payload: { schema: "botswarm.task/v1", taskId: "t-diag", attemptId: "a-1", idempotencyKey: "k-diag", mode: "readonly-diag", instruction: "diag" },
			},
		});
		await waitFor(() => fake.sent.some((m) => m.type === "ack" && m.messageId === "m-diag"), "m-diag ack");
		assert.equal(fake.sent.find((m) => m.type === "ack" && m.messageId === "m-diag")?.errorCode, "ok");
		assert.ok(!fake.sent.some((m) => m.type === "progress" && m.messageId === "m-diag" && m.phase === "waiting_approval"));
		assert.equal(agentCalls, 2);

		// 3) legacy pure-text @mention (no payload) -> agent executor with 来信内容 fence
		fake.emitJson({
			type: "message",
			record: { id: "m-legacy", namespace: "edge", direction: "input", input: "check load" },
		});
		await waitFor(() => fake.sent.some((m) => m.type === "ack" && m.messageId === "m-legacy"), "m-legacy ack");
		assert.equal(fake.sent.find((m) => m.type === "ack" && m.messageId === "m-legacy")?.errorCode, "ok");
		assert.match(lastPrompt, /来信内容/);
		assert.match(lastPrompt, /check load/);
		assert.equal(agentCalls, 3);

		// 4) coding mode stays rejected (BRD-053 D3 red line unchanged)
		fake.emitJson({
			type: "message",
			record: {
				id: "m-coding2",
				namespace: "edge",
				direction: "input",
				payload: { schema: "botswarm.task/v1", taskId: "t-c2", attemptId: "a-1", idempotencyKey: "k-c2", mode: "coding" },
			},
		});
		await waitFor(() => fake.sent.some((m) => m.type === "ack" && m.messageId === "m-coding2"), "coding2 ack");
		assert.equal(fake.sent.find((m) => m.type === "ack" && m.messageId === "m-coding2")?.errorCode, "rejected_policy");
		assert.equal(agentCalls, 3);

		// 5) approvalPolicy=local-admin-only under agent-session -> rejected (approval bridging stays local-admin-approval-only)
		fake.emitJson({
			type: "message",
			record: {
				id: "m-apr",
				namespace: "edge",
				direction: "input",
				payload: { schema: "botswarm.task/v1", taskId: "t-apr", attemptId: "a-1", idempotencyKey: "k-apr", mode: "prompt", instruction: "x", approvalPolicy: "local-admin-only" },
			},
		});
		await waitFor(() => fake.sent.some((m) => m.type === "ack" && m.messageId === "m-apr"), "m-apr ack");
		const aprAck = fake.sent.find((m) => m.type === "ack" && m.messageId === "m-apr")!;
		assert.equal(aprAck.errorCode, "rejected_policy");
		assert.match(String(aprAck.output), /local-admin-approval 本地审批桥/);
		assert.equal(agentCalls, 3);

		// 6) skill outside whitelist still rejected_policy
		fake.emitJson({
			type: "message",
			record: {
				id: "m-denied2",
				namespace: "edge",
				direction: "input",
				payload: { schema: "botswarm.task/v1", taskId: "t-d2", attemptId: "a-1", idempotencyKey: "k-d2", mode: "skill-exec", skill: "not-allowed" },
			},
		});
		await waitFor(() => fake.sent.some((m) => m.type === "ack" && m.messageId === "m-denied2"), "denied2 ack");
		assert.equal(fake.sent.find((m) => m.type === "ack" && m.messageId === "m-denied2")?.errorCode, "rejected_policy");
		assert.equal(agentCalls, 3);
		assert.equal(oneShotCalls, 0);

		handle.stop();
	} finally {
		fs.rmSync(stateDir, { recursive: true, force: true });
	}
});

test("BRD-053 bridge: agent-session without wired executor fails closed with rejected_policy (never silent one-shot downgrade)", async () => {
	const stateDir = makeTempStateDir("mpb-swarm-agentfc-");
	try {
		let fake!: FakeSocket;
		let oneShotCalls = 0;
		const cfg = withEnv({
			MINIPIBOT_STATE_DIR: stateDir,
			MINIPIBOT_SWARM_ENABLED: "1",
			MINIPIBOT_SWARM_URL: "ws://127.0.0.1:24555/ws",
			MINIPIBOT_SWARM_BOT_NAME: "pi-1",
			MINIPIBOT_SWARM_TOKEN: "tok-1",
			MINIPIBOT_SWARM_TRUST_MODE: "agent-session",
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
		fake.emitJson({
			type: "message",
			record: {
				id: "m-fc",
				namespace: "edge",
				direction: "input",
				payload: { schema: "botswarm.task/v1", taskId: "t-fc", attemptId: "a-1", idempotencyKey: "k-fc", mode: "prompt", instruction: "do it" },
			},
		});
		await waitFor(() => fake.sent.some((m) => m.type === "ack" && m.messageId === "m-fc"), "m-fc ack");
		const fcAck = fake.sent.find((m) => m.type === "ack" && m.messageId === "m-fc")!;
		assert.equal(fcAck.errorCode, "rejected_policy");
		assert.match(String(fcAck.output), /未装配受限 agent 执行器/);
		assert.equal(oneShotCalls, 0);
		handle.stop();
	} finally {
		fs.rmSync(stateDir, { recursive: true, force: true });
	}
});

test("BRD-053 bridge: TOFU precheck dials IP-address wss targets (no SNI servername; 2026-12-28 实发「Setting the TLS ServerName to an IP address is not permitted」)", { skip: process.platform === "win32" ? "win32 无 openssl 生成自签证书" : false }, async () => {
	// 真实历史错误复现：verifySwarmTofuPin 曾无条件 servername: host——host 为 IP 时
	// Node tls.connect 直接抛错，预检永远失败（预检通过后 wsFactory 才有机会建连）。
	// 修复后 IP 直连省略 servername，Node 以 host 做 IP SAN 校验。
	const { execFileSync } = await import("node:child_process");
	const tlsMod = await import("node:tls");
	const { verifySwarmTofuPin } = await import("../../src/ops/swarm-bridge.ts");
	const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mpb-tofu-ip-"));
	try {
		let key: string, cert: string;
		try {
			execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-keyout", path.join(tmp, "k.pem"), "-out", path.join(tmp, "c.pem"), "-days", "2", "-nodes", "-subj", "/CN=mpb-tofu-test", "-addext", "subjectAltName=IP:127.0.0.1"], { stdio: "ignore", timeout: 15_000 });
		} catch {
			return; // openssl 缺席（环境性）：跳过
		}
		key = fs.readFileSync(path.join(tmp, "k.pem"), "utf8");
		cert = fs.readFileSync(path.join(tmp, "c.pem"), "utf8");
		const server = tlsMod.createServer({ key, cert });
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		const port = (server.address() as { port: number }).port;
		try {
			const pinFile = path.join(tmp, "pins.json");
			const fp = await verifySwarmTofuPin({ url: `wss://127.0.0.1:${port}/ws`, pinFile, timeoutMs: 5000 });
			// normalizeCertFingerprint 返回 `sha256:<hex>` 形态
			assert.match(fp, /^sha256:[0-9a-f]{64}$/);
			const pins = JSON.parse(fs.readFileSync(pinFile, "utf8"));
			const stored = pins.pins[`127.0.0.1:${port}`].fingerprint;
			assert.ok([fp, fp.replace(/^sha256:/, "")].includes(stored), `pin store fingerprint mismatch: ${stored}`);
		} finally {
			server.close();
		}
	} finally {
		fs.rmSync(tmp, { recursive: true, force: true });
	}
});
