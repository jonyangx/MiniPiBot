import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
	beginRun,
	MAX_RECOVERY_RECORDS,
	markCleanShutdown,
	markUncleanShutdown,
	readRecoveryStatus,
	recoveryFilePath,
	type RecoveryRecord,
} from "../../src/ops/recovery.ts";
import { fakeConfig } from "../helpers.ts";

/** 写一个手工构造的 run-state.json（用于 stale/live/malformed 场景）。 */
function seedRunState(stateDir: string, runs: unknown[]): void {
	mkdirSync(stateDir, { recursive: true });
	// BRD-006 R6：状态在 config.json runtime.runState（写坏 config.json = 损坏场景）。
	writeFileSync(path.join(stateDir, "config.json"), JSON.stringify({ runtime: { runState: { runs } } }));
}

/** 从磁盘读回 run-state.json 的 runs（结构校验交给被测代码）。 */
function readRaw(stateDir: string): { runs: RecoveryRecord[] } {
	const doc = JSON.parse(readFileSync(path.join(stateDir, "config.json"), "utf8")) as { runtime?: { runState?: { runs: RecoveryRecord[] } } };
	return { runs: doc.runtime?.runState?.runs ?? [] };
}

test("recovery: 正常转换 —— beginRun 落记录、markClean/readRecoveryStatus 报 clean", (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-recovery-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const config = fakeConfig(dir);
	assert.equal(readRecoveryStatus(config), null, "无文件 → null");

	const t0 = 1_700_000_000_000;
	const begun = beginRun(config, { pid: process.pid, now: t0, pidAlive: () => false });
	assert.deepEqual(begun, { pid: process.pid, startedAt: t0, prior: null });
	assert.ok(existsSync(path.join(config.stateDir, "config.json")));

	const status = readRecoveryStatus(config, { pidAlive: () => false });
	assert.equal(status?.lastRun?.kind, "stale-unclean", "end 缺失 + pid 死 → 非正常关闭（原因未知）");
	assert.equal(status?.runCount, 1);
	assert.equal(status?.uncleanCount, 1);

	const marked = markCleanShutdown(config, "SIGTERM");
	assert.equal(marked?.pid, process.pid, "mark 落在本代（process.pid）记录上");
	assert.equal(readRecoveryStatus(config, { pidAlive: () => false })?.lastRun?.kind, "clean");
	assert.equal(readRecoveryStatus(config, { pidAlive: () => false })?.lastRun?.kind, "clean");
});

test("recovery: stale unclean —— 上轮未收尾且 pid 已死，不声称 OOM", (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-recovery-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	seedRunState(dir, [{ pid: 4242, startedAt: 1_700_000_000_000 }]);
	const status = readRecoveryStatus(fakeConfig(dir), { pidAlive: () => false });
	assert.equal(status?.lastRun?.kind, "stale-unclean");
	assert.equal(status?.lastRun?.pid, 4242);
	assert.equal(status?.lastRun?.endedAt, undefined);
	assert.ok(!JSON.stringify(status).includes("oom") && !JSON.stringify(status).toLowerCase().includes("oom"),
		"任何输出都不得出现 OOM 字样");
	// 下一次 beginRun 观察到同一结论并落新记录。
	const begun = beginRun(fakeConfig(dir), { pid: 4243, now: 1_700_000_060_000 });
	assert.equal(begun.prior?.kind, "stale-unclean");
	assert.equal(readRaw(dir).runs.length, 2);
});

test("recovery: live marker —— 上轮 pid 仍存活 → live；refuseLive 可拒绝并发启动", (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-recovery-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const config = fakeConfig(dir);
	seedRunState(dir, [{ pid: 999_999, startedAt: 1_700_000_000_000 }]);
	assert.equal(readRecoveryStatus(config, { pidAlive: () => true })?.lastRun?.kind, "live");

	// refuseLive 返回非 0 → 不落新记录（并发实例被拒绝）。
	const refused = beginRun(config, { pid: 4244, now: 1_700_000_060_000, pidAlive: () => true, refuseLive: () => 7 });
	assert.equal(refused.prior?.kind, "live");
	assert.equal(readRaw(dir).runs.length, 1, "被拒绝的启动不得追加记录");

	// refuseLive 返回 0 → 放行（caller 自行处理并发）。
	const allowed = beginRun(config, { pid: 4244, now: 1_700_000_060_000, pidAlive: () => true, refuseLive: () => 0 });
	assert.equal(allowed.prior?.kind, "live");
	assert.equal(readRaw(dir).runs.length, 2);
});

test("recovery: malformed 文件 —— 损坏/非数组/非法条目按空历史处理且不抛错", (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-recovery-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const config = fakeConfig(dir);

	writeFileSync(path.join(config.stateDir, "config.json"), "{ not json !!!");
	assert.equal(readRecoveryStatus(config), null);
	const begun1 = beginRun(config, { pid: 1, now: 1_700_000_000_000 });
	assert.equal(begun1.prior, null);

	writeFileSync(path.join(config.stateDir, "config.json"), JSON.stringify({ runtime: { runState: { runs: "nope" } } }));
	assert.equal(readRecoveryStatus(config), null);

	writeFileSync(path.join(config.stateDir, "config.json"), JSON.stringify({ runtime: { runState: {
		runs: [
			"junk",
			{ pid: -1, startedAt: 1 },
			{ pid: 2, startedAt: "x" },
			{ pid: 3, startedAt: 1_700_000_000_000, end: { at: 1_700_000_000_100, kind: "clean" } },
		],
	} } }));
	const status = readRecoveryStatus(config, { pidAlive: () => false });
	assert.equal(status?.lastRun?.kind, "clean", "只保留合法条目，末条为 clean");
	assert.equal(status?.runCount, 1);
});

test("recovery: unclean self-report 与历史证据保留（跨本轮可查）", (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-recovery-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const config = fakeConfig(dir);
	seedRunState(dir, [
		{ pid: 11, startedAt: 1_700_000_000_000, end: { at: 1_700_000_060_000, kind: "clean" } },
		{ pid: 12, startedAt: 1_700_000_120_000, end: { at: 1_700_000_180_000, kind: "unclean", detail: "fatal: loop error" } },
	]);
	const status = readRecoveryStatus(config, { pidAlive: () => false });
	assert.equal(status?.lastRun?.kind, "unclean");
	assert.equal(status?.lastRun?.detail, "fatal: loop error");
	assert.equal(status?.uncleanCount, 1);
	// 上一轮 clean 证据仍在（回看窗口），供 doctor 归因序列。
	assert.ok(readRaw(dir).runs[0].end?.kind === "clean");
});

test("recovery: 环形有界 —— 超过上限截断到最末 MAX_RECOVERY_RECORDS 条", (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-recovery-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const config = fakeConfig(dir);
	const runs = Array.from({ length: MAX_RECOVERY_RECORDS + 30 }, (_, i) => ({
		pid: 100 + i,
		startedAt: 1_700_000_000_000 + i * 1000,
		end: { at: 1_700_000_000_000 + i * 1000 + 500, kind: "clean" as const },
	}));
	seedRunState(dir, runs);
	beginRun(config, { pid: 1, now: 1_700_001_000_000 });
	const stored = readRaw(dir).runs;
	assert.ok(stored.length <= MAX_RECOVERY_RECORDS);
	assert.equal(stored.at(-1)?.pid, 1, "最末条是本代");
	assert.equal(readRecoveryStatus(config, { pidAlive: () => false })?.lastRun?.kind, "stale-unclean");
});

test("recovery: 文件权限 600；本代闭环 begin→mark→status；pid 1 存活不误判", (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-recovery-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const config = fakeConfig(dir);
	beginRun(config, { pid: process.pid, now: 1_700_000_000_000 });
	assert.equal(statSync(path.join(config.stateDir, "config.json")).mode & 0o777, 0o600);
	markCleanShutdown(config);
	const status = readRecoveryStatus(config);
	assert.equal(status?.lastRun?.kind, "clean");
	// 注入 pid=1（macOS 上恒活）也不误报 stale：alive 判定交给 kill(0) 的事实。
	const config2 = fakeConfig(path.join(dir, "nested"));
	beginRun(config2, { pid: 1, now: 1_700_000_000_000 });
	assert.equal(readRecoveryStatus(config2)?.lastRun?.kind, "live");
});

test("recovery: markUnclean —— 显式异常收尾后 doctor 读到 unclean + detail", (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-recovery-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const config = fakeConfig(dir);
	beginRun(config, { pid: process.pid, now: 1_700_000_000_000 });
	markUncleanShutdown(config, "test fatal");
	const status = readRecoveryStatus(config, { pidAlive: () => false });
	assert.equal(status?.lastRun?.kind, "unclean");
	assert.equal(status?.lastRun?.detail, "test fatal");
	// 外代进程调用 mark 静默跳过（不覆盖他人记录）。
	seedRunState(dir, [{ pid: process.pid + 500_000, startedAt: 1 }]);
	assert.equal(markCleanShutdown(config), null);
});
