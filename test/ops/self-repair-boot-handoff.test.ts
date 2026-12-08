import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { readBootReady } from "../../src/ops/boot-recovery.ts";
import { selfRepairPath, writeTransaction, type RepairTransaction } from "../../src/ops/self-repair-store.ts";
import { runSelfRepairBootHandoff } from "../../src/ops/serve.ts";
import { fakeConfig } from "../helpers.ts";

function fixture(t: TestContext): { stateDir: string; config: ReturnType<typeof fakeConfig> } {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-handoff-test-"));
	t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
	return { stateDir: dir, config: fakeConfig(dir) };
}

function txOf(stateDir: string, phase: RepairTransaction["phase"], repairId = "rep-handoff01"): RepairTransaction {
	return {
		repairId,
		project: "self",
		repoDir: "/tmp/repo",
		branch: "autofix/iss-1-abcd",
		worktreeDir: selfRepairPath(stateDir, "tmp", repairId),
		fromCommit: "a".repeat(40),
		toCommit: "b".repeat(40),
		chatKey: "bot:u:admin",
		owner: "admin",
		phase,
		startedAt: 1,
		updatedAt: 1,
	};
}

test("restarting + 企微通道认证成功：写入 boot-ready.json 并调用 beginVerify", async (t) => {
	const { stateDir, config } = fixture(t);
	config.selfRepair.bootTimeoutS = 18;
	const tx = txOf(stateDir, "restarting", "rep-auth-ok");
	writeTransaction(stateDir, tx);

	let seenWaitMs: number | undefined;
	const verified: Array<{ repairId: string; toCommit?: string }> = [];
	let pickupCalled = false;

	await runSelfRepairBootHandoff({
		config,
		appVersion: "v-test-commit",
		selfRepair: {
			beginVerify: (got) => { verified.push(got); },
			handlePickup: async () => { pickupCalled = true; },
		},
		waitForChannelReady: async (timeoutMs) => {
			seenWaitMs = timeoutMs;
			return true;
		},
		isStopping: () => false,
	});

	assert.equal(seenWaitMs, 15_000, "waitMs = (bootTimeoutS - 3) * 1000 且在 [5000, 25000] 内");
	const ready = readBootReady(stateDir);
	assert.ok(ready, "认证成功后应写入 boot-ready.json");
	assert.equal(ready.repairId, "rep-auth-ok");
	assert.equal(ready.pid, process.pid);
	assert.equal(ready.commit, "v-test-commit");
	assert.equal(verified.length, 1);
	assert.equal(verified[0]?.repairId, "rep-auth-ok");
	assert.equal(pickupCalled, false);
});

test("restarting + 企微通道认证失败/超时或停机：拒绝写 boot-ready.json 且不调用 beginVerify", async (t) => {
	const { stateDir, config } = fixture(t);
	config.selfRepair.bootTimeoutS = 60; // clamp upper bound to 25_000
	writeTransaction(stateDir, txOf(stateDir, "restarting", "rep-auth-fail"));

	let seenWaitMs: number | undefined;
	let beginVerifyCalled = false;

	await runSelfRepairBootHandoff({
		config,
		appVersion: "v-test-commit",
		selfRepair: {
			beginVerify: () => { beginVerifyCalled = true; },
			handlePickup: async () => {},
		},
		waitForChannelReady: async (timeoutMs) => {
			seenWaitMs = timeoutMs;
			return false;
		},
		isStopping: () => false,
	});

	assert.equal(seenWaitMs, 25_000, "waitMs 上限为 25000ms");
	assert.equal(readBootReady(stateDir), undefined, "通道未认证绝不能写 boot-ready.json");
	assert.equal(beginVerifyCalled, false, "通道未认证不应调用 beginVerify");

	// 即使认证返回 true，但服务已进入 stopping，同样拒写 boot-ready.json
	await runSelfRepairBootHandoff({
		config,
		appVersion: "v-test-commit",
		selfRepair: {
			beginVerify: () => { beginVerifyCalled = true; },
			handlePickup: async () => {},
		},
		waitForChannelReady: async () => true,
		isStopping: () => true,
	});

	assert.equal(readBootReady(stateDir), undefined);
	assert.equal(beginVerifyCalled, false);
});

test("restarting + 离线模式（无 waitForChannelReady）：立即写 boot-ready.json 并调用 beginVerify", async (t) => {
	const { stateDir, config } = fixture(t);
	writeTransaction(stateDir, txOf(stateDir, "restarting", "rep-offline"));

	const verified: Array<{ repairId: string }> = [];

	await runSelfRepairBootHandoff({
		config,
		appVersion: "v-offline",
		selfRepair: {
			beginVerify: (got) => { verified.push(got); },
			handlePickup: async () => {},
		},
	});

	const ready = readBootReady(stateDir);
	assert.ok(ready, "离线模式应直接写入 boot-ready.json");
	assert.equal(ready.repairId, "rep-offline");
	assert.equal(ready.commit, "v-offline");
	assert.equal(verified.length, 1);
	assert.equal(verified[0]?.repairId, "rep-offline");
});

test("rolled-back：先等待企微通道认证完成再调用 handlePickup（保证告警不静默丢失）", async (t) => {
	const { stateDir, config } = fixture(t);
	const tx = txOf(stateDir, "rolled-back", "rep-rb01");
	tx.rollbackReason = "boot timeout";
	writeTransaction(stateDir, tx);

	const order: string[] = [];
	let seenWaitMs: number | undefined;
	let releaseAuth!: (ready: boolean) => void;
	const authGate = new Promise<boolean>((resolve) => { releaseAuth = resolve; });
	let receivedKind: string | undefined;
	let receivedRepairId: string | undefined;

	const handoff = runSelfRepairBootHandoff({
		config,
		appVersion: "v-old",
		selfRepair: {
			beginVerify: () => { order.push("beginVerify"); },
			handlePickup: async (pickup) => {
				order.push("handlePickup");
				receivedKind = pickup.kind;
				receivedRepairId = pickup.tx.repairId;
			},
		},
		waitForChannelReady: async (timeoutMs) => {
			seenWaitMs = timeoutMs;
			order.push("waitForChannelReady:start");
			const ok = await authGate;
			order.push("waitForChannelReady:resolved");
			return ok;
		},
		isStopping: () => false,
	});

	// 推进微任务队列，确认在通道认证前 handlePickup 尚未执行
	await Promise.resolve();
	await Promise.resolve();
	assert.deepEqual(order, ["waitForChannelReady:start"]);
	assert.equal(seenWaitMs, 30_000);

	releaseAuth(true);
	await handoff;

	assert.deepEqual(order, [
		"waitForChannelReady:start",
		"waitForChannelReady:resolved",
		"handlePickup",
	]);
	assert.equal(receivedKind, "rolled-back-alarm");
	assert.equal(receivedRepairId, "rep-rb01");
	assert.equal(readBootReady(stateDir), undefined, "rolled-back 不应写入 boot-ready.json");
});
