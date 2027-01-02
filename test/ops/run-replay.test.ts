import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { RunLog } from "../../src/ops/run-log.ts";
import { REPLAY_PREFIX, buildReplayPlan } from "../../src/ops/run-replay.ts";

function fixture(t: { after: (fn: () => void) => void }): string {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-replay-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

function seedRun(stateDir: string, runId: string): void {
	const log = RunLog.open({ stateDir, runId });
	log.append({ type: "run_start", state: "acting", detail: "替换 charge() 调用并跑测试" });
	log.append({ type: "tool_result", detail: "edit_file" });
	log.append({ type: "stop", state: "settled", detail: "本轮结束" });
	log.close();
}

test("重放计划：任务记录提供工作区与目标；提示词带只读前缀；fromSeq 统计既有事件", (t) => {
	const dir = fixture(t);
	seedRun(dir, "ct-a1");
	const verdict = buildReplayPlan({
		stateDir: dir,
		runId: "ct-a1",
		fromSeq: 2,
		readTask: () => ({ id: "ct-a1", goal: "替换 charge() 调用", workspaceRoot: "/srv/app" }),
	});
	assert.equal(verdict.ok, true);
	if (!verdict.ok) return;
	assert.equal(verdict.plan.promptSource, "task-record");
	assert.ok(verdict.plan.prompt.startsWith(REPLAY_PREFIX));
	assert.match(verdict.plan.prompt, /原始任务：替换 charge\(\) 调用/);
	assert.equal(verdict.plan.workspaceRoot, "/srv/app");
	assert.equal(verdict.plan.priorEvents, 2);
});

test("重放计划：缺工作区身份 ⇒ 拒绝（绝不在未知目录只读执行）", (t) => {
	const dir = fixture(t);
	seedRun(dir, "ct-a2");
	const verdict = buildReplayPlan({ stateDir: dir, runId: "ct-a2" });
	assert.equal(verdict.ok, false);
	if (!verdict.ok) assert.match(verdict.reason, /工作区身份/);
});

test("重放计划：--prompt 优先于任务记录；无事件/未知 run 拒绝", (t) => {
	const dir = fixture(t);
	seedRun(dir, "ct-a3");
	const explicit = buildReplayPlan({
		stateDir: dir,
		runId: "ct-a3",
		explicitPrompt: "只看 checkout.py 的并发问题",
		readTask: () => ({ id: "ct-a3", goal: "任务记录里的目标", workspaceRoot: "/srv/app" }),
	});
	assert.equal(explicit.ok, true);
	if (explicit.ok) {
		assert.equal(explicit.plan.promptSource, "explicit");
		assert.match(explicit.plan.prompt, /只看 checkout\.py 的并发问题/);
	}
	const missing = buildReplayPlan({ stateDir: dir, runId: "ct-none" });
	assert.equal(missing.ok, false);
	if (!missing.ok) assert.match(missing.reason, /无事件/);
	// 空运行：只有非决策事件时拒绝
	const empty = RunLog.open({ stateDir: dir, runId: "ct-a4" });
	empty.append({ type: "replay", detail: "x" });
	empty.close();
	const noSignal = buildReplayPlan({ stateDir: dir, runId: "ct-a4", readTask: () => undefined });
	assert.equal(noSignal.ok, false);
});

test("重放计划：无任务记录时用 run_start 摘要但无工作区仍拒（需要 --prompt + 记录）", (t) => {
	const dir = fixture(t);
	seedRun(dir, "ct-a5");
	const verdict = buildReplayPlan({ stateDir: dir, runId: "ct-a5", readTask: () => undefined });
	assert.equal(verdict.ok, false, "无记录 ⇒ 无工作区身份 ⇒ 拒绝");
	if (!verdict.ok) assert.match(verdict.reason, /工作区/);
});
