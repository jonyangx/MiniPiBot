import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { readBootReady, surveyBootState, writeBootReady } from "../../src/ops/boot-recovery.ts";
import { selfRepairPath, writeTransaction, type RepairTransaction } from "../../src/ops/self-repair-store.ts";
import { fakeConfig } from "../helpers.ts";

function fixture(t: TestContext): { stateDir: string; config: ReturnType<typeof fakeConfig> } {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-boot-test-"));
	t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
	return { stateDir: dir, config: fakeConfig(dir) };
}

function txOf(stateDir: string, phase: RepairTransaction["phase"], repairId = "rep-boot01"): RepairTransaction {
	return {
		repairId, project: "self", repoDir: "/tmp/repo",
		branch: "autofix/iss-1-abcd", worktreeDir: selfRepairPath(stateDir, "tmp", repairId),
		fromCommit: "a".repeat(40), chatKey: "b:u:admin", owner: "admin", phase,
		startedAt: 1, updatedAt: 1,
	};
}

test("boot-ready 握手：原子写 + 读回 + 坏文件视为未就绪", (t) => {
	const { stateDir, config } = fixture(t);
	assert.equal(readBootReady(stateDir), undefined);
	writeBootReady(config, { repairId: "rep-boot01", pid: process.pid, commit: "c".repeat(40) });
	const ready = readBootReady(stateDir);
	assert.equal(ready?.repairId, "rep-boot01");
	assert.equal(ready?.pid, process.pid);
	assert.ok(ready?.at !== undefined);
	// 坏 JSON / 缺字段 → 未就绪
	writeFileSync(path.join(stateDir, "self-repair", "boot-ready.json"), "garbage");
	assert.equal(readBootReady(stateDir), undefined);
	writeFileSync(path.join(stateDir, "self-repair", "boot-ready.json"), JSON.stringify({ pid: 1 }));
	assert.equal(readBootReady(stateDir), undefined);
});

test("surveyBootState：restarting→resume；rolled-back→告警；rolling-back→补完成", (t) => {
	const { stateDir, config } = fixture(t);
	assert.equal(surveyBootState(config), undefined, "无事务单 → undefined");
	writeTransaction(stateDir, txOf(stateDir, "restarting"));
	assert.deepEqual(surveyBootState(config)?.kind, "resume-verify");
	writeTransaction(stateDir, txOf(stateDir, "rolled-back"));
	assert.deepEqual(surveyBootState(config)?.kind, "rolled-back-alarm");
	writeTransaction(stateDir, txOf(stateDir, "rolling-back"));
	assert.deepEqual(surveyBootState(config)?.kind, "finish-rollback");
	// 安装中断进入恢复流程。
	writeTransaction(stateDir, txOf(stateDir, "installing"));
	assert.equal(surveyBootState(config)?.kind, "finish-rollback");
});

test("surveyBootState：verifying 活 pid 不动；死 pid 接手验收", (t) => {
	const { stateDir, config } = fixture(t);
	const tx = txOf(stateDir, "verifying");
	writeTransaction(stateDir, tx);
	// 无 boot-ready → 接手
	assert.deepEqual(surveyBootState(config)?.kind, "stale-verifying");
	// boot-ready 指向活进程（本进程）且 repairId 匹配 → 不动
	writeBootReady(config, { repairId: tx.repairId, pid: process.pid, commit: "c" });
	assert.equal(surveyBootState(config), undefined);
	// repairId 不匹配 → 接手
	writeBootReady(config, { repairId: "rep-other", pid: process.pid, commit: "c" });
	assert.deepEqual(surveyBootState(config)?.kind, "stale-verifying");
	// 死 pid → 接手
	writeBootReady(config, { repairId: tx.repairId, pid: 999_999_999, commit: "c" });
	assert.deepEqual(surveyBootState(config)?.kind, "stale-verifying");
	// pidAlive 注入缝
	writeBootReady(config, { repairId: tx.repairId, pid: 12345, commit: "c" });
	assert.equal(surveyBootState(config, () => true), undefined);
	assert.deepEqual(surveyBootState(config, () => false)?.kind, "stale-verifying");
});

test("F20（BRD-048）：EPERM 视为存活——verifying 事务下进行中的实例不被重复接手", (t) => {
	const { stateDir, config } = fixture(t);
	const tx = txOf(stateDir, "verifying");
	writeTransaction(stateDir, tx);
	writeBootReady(config, { repairId: tx.repairId, pid: 12345, commit: "c" });
	// 注入跨用户场景：signal 0 探测被 EPERM 拒绝（进程存在但无权限信号——如系统服务 vs 用户进程）。
	t.mock.method(process, "kill", (pid: number, signal?: string | number) => {
		if (signal === 0 && pid === 12345) throw Object.assign(new Error("Operation not permitted"), { code: "EPERM" });
		return true as unknown as void;
	});
	// 业务断言：EPERM = 进程在 → 不接手验收（旧口径把 EPERM 判死，与 workspaces/service 相反，
	// 会把进行中的实例当已死而重复拉起）。
	assert.equal(surveyBootState(config), undefined);
});
