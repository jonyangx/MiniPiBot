import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { writeJsonAtomic } from "../../src/config/config-files.ts";
import { swarmDoctorChecks } from "../../src/ops/doctor-swarm.ts";
import { parseTasksCommand, renderTasksDomain, renderTasksOverview } from "../../src/ops/tasks-status.ts";
import { buildSwarmStatusPayload } from "../../src/cli/commands/swarm.ts";
import { fakeConfig } from "../helpers.ts";

function makeTempDir(prefix: string): string {
	return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("BRD-053 M3 /tasks swarm: parse, disabled, live status, and offline snapshot", () => {
	const stateDir = makeTempDir("mpb-swarm-tasks-");
	try {
		assert.deepEqual(parseTasksCommand("/tasks swarm"), { kind: "domain", domain: "swarm" });
		const cfg = fakeConfig(stateDir);
		const off = renderTasksDomain({ config: cfg }, "swarm", Date.now());
		assert.match(off, /桥未启用/);
		const overview = renderTasksOverview({ config: cfg }, Date.now());
		assert.match(overview, /swarm/);

		cfg.swarm = {
			...cfg.swarm,
			enabled: true,
			botName: "pi-edge",
			url: "wss://hub.example.com:24555/ws",
			token: "secret-tok",
		};
		const live = renderTasksDomain({
			config: cfg,
			swarm: {
				status: () => ({
					enabled: true,
					connected: true,
					inFlight: 1,
					ledgerSize: 3,
					pendingInterrupted: 1,
					lastConnectedAt: new Date().toISOString(),
				}),
			},
		}, "swarm", Date.now());
		assert.match(live, /pi-edge/);
		assert.match(live, /已连接/);
		assert.match(live, /在途 1/);
		assert.match(live, /待上报中断 1/);

		writeJsonAtomic(path.join(stateDir, "swarm-bridge.json"), {
			version: 1,
			ledger: [
				{ key: "k1", namespace: "ops", messageId: "m1", attemptId: "a1", status: "done", startedAt: 1 },
				{ key: "k2", namespace: "ops", messageId: "m2", attemptId: "a1", status: "interrupted", startedAt: 2 },
			],
		});
		const snap = renderTasksDomain({ config: cfg }, "swarm", Date.now());
		assert.match(snap, /离线快照/);
		assert.match(snap, /interrupted=1/);
	} finally {
		fs.rmSync(stateDir, { recursive: true, force: true });
	}
});

test("BRD-053 M3 doctor-swarm: disabled info, enabled ok (no token leak), unreachable warn, drift warn", async () => {
	const stateDir = makeTempDir("mpb-swarm-doc-");
	try {
		const cfg = fakeConfig(stateDir);
		const off = await swarmDoctorChecks(cfg, { skipProbe: true });
		assert.equal(off.length, 1);
		assert.equal(off[0]?.status, "info");

		const secret = "very-secret-pair-token-12345";
		cfg.swarm = {
			...cfg.swarm,
			enabled: true,
			url: "wss://hub.example.com:24555/ws",
			botName: "pi-1",
			tokenEnv: "MINIPIBOT_SWARM_TOKEN",
			token: secret,
			skills: ["disk-check"],
			tlsPinFile: path.join(stateDir, "tls/pins.json"),
		};
		// Trigger drift on disk-check
		const skillDir = path.join(stateDir, "skills", "disk-check");
		fs.mkdirSync(skillDir, { recursive: true });
		fs.writeFileSync(path.join(skillDir, "script.sh"), "echo changed\n", "utf8");
		fs.writeFileSync(path.join(skillDir, "SKILL.md"), "---\nname: disk-check\n---\ncheck\n", "utf8");
		writeJsonAtomic(path.join(stateDir, "skill-proposals.json"), {
			solidified: {
				"disk-check": {
					scriptHash: "0000",
					authorizedBy: "admin",
					authorizedAt: Date.now(),
					source: path.join(skillDir, "script.sh"),
				},
			},
		});

		const okChecks = await swarmDoctorChecks(cfg, {
			fetchImpl: async (u) => {
				const url = String(u);
				if (url.endsWith("/api/health")) return new Response(JSON.stringify({ ok: true }), { status: 200 });
				return new Response(JSON.stringify({ protocolVersion: "2.0", supportedProtocolVersions: ["2.0", "2.1"] }), { status: 200 });
			},
		});
		const serialized = JSON.stringify(okChecks);
		assert.ok(!serialized.includes(secret), "token value must never appear in doctor output");
		assert.equal(okChecks.find((c) => c.id === "swarm-hub")?.status, "ok");
		assert.match(okChecks.find((c) => c.id === "swarm-hub")?.detail ?? "", /2\.1/);
		assert.equal(okChecks.find((c) => c.id === "swarm-skills")?.status, "warn");

		const downChecks = await swarmDoctorChecks(cfg, {
			fetchImpl: async () => { throw new Error("ECONNREFUSED"); },
		});
		assert.equal(downChecks.find((c) => c.id === "swarm-hub")?.status, "warn");
	} finally {
		fs.rmSync(stateDir, { recursive: true, force: true });
	}
});

test("BRD-053 M3 CLI swarm status payload summarizes ledger without leaking token", () => {
	const stateDir = makeTempDir("mpb-swarm-cli-");
	try {
		const cfg = fakeConfig(stateDir);
		cfg.swarm = {
			...cfg.swarm,
			enabled: true,
			url: "wss://hub.example.com:24555/ws",
			botName: "pi-1",
			token: "secret-should-not-leak",
		};
		writeJsonAtomic(path.join(stateDir, "swarm-bridge.json"), {
			version: 1,
			ledger: [
				{ key: "k1", namespace: "ops", messageId: "m1", attemptId: "a1", status: "done", startedAt: 1 },
				{ key: "k2", namespace: "ops", messageId: "m2", attemptId: "a1", status: "running", startedAt: 2 },
				{ key: "k3", namespace: "ops", messageId: "m3", attemptId: "a1", status: "interrupted", startedAt: 3 },
			],
		});
		const payload = buildSwarmStatusPayload(cfg, "1.1.5");
		assert.equal(payload.tokenConfigured, true);
		assert.deepEqual(payload.ledger, { total: 3, running: 1, done: 1, interrupted: 1 });
		assert.ok(!JSON.stringify(payload).includes("secret-should-not-leak"));
	} finally {
		fs.rmSync(stateDir, { recursive: true, force: true });
	}
});
