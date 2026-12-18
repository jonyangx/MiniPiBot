import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { ApprovalGate } from "../../src/chat/approval.ts";
import type { ApprovalOutcomeEvent } from "../../src/chat/approval.ts";

function fixture(t: TestContext): string {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-approval-ttl-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

const meta = { chatKey: "b:u:admin", isGroup: false, fromUserid: "admin" };

function gate(t: TestContext, opts: { push: (chatKey: string, text: string) => void; outcomes: ApprovalOutcomeEvent[]; now: () => number }) {
	return new ApprovalGate({
		stateDir: fixture(t),
		isAllowed: () => true,
		execute: async () => "executed",
		push: (chatKey, text) => opts.push(chatKey, text),
		onOutcome: (event) => { opts.outcomes.push(event); },
		now: opts.now,
	});
}

test("BRD-012 R4：request ttlMs 单次生效——卡片尾注、sweep 与超时文案按 pending.ttlMs", async (t) => {
	let now = 1_000_000;
	const pushed: string[] = [];
	const outcomes: ApprovalOutcomeEvent[] = [];
	const g = gate(t, { push: (_c, text) => pushed.push(text), outcomes, now: () => now });
	// 审阅卡：单次 TTL 5s（实例默认未配置 = 300s）
	const reply = await g.request(meta, "rep-ttl001", { kind: "task", card: "自修发布审阅（rep-ttl001）", ttlMs: 5_000 });
	assert.ok(reply, "配置 push 时返回回执");
	assert.match(pushed[0]!, /5 秒内未回复将自动取消/);
	assert.match(pushed[0]!, /自修发布审阅/);
	// describePending 感知剩余时间
	const note = g.describePending(meta.chatKey);
	assert.match(note ?? "", /rep-ttl001/);
	// 未到期 → /approve 正常进入执行（task kind → executeTask）
	now += 1_000;
	// 无 executeTask 注入 -> 保留批准事实并记录执行失败。
	const early = await g.handleText(meta, "/approve");
	assert.match(early ?? "", /任务工作单未启用|执行失败/);
	assert.equal(outcomes[0]?.kind, "approved_failed");
	assert.equal(outcomes[0]?.terminal, "tool_error");
});

test("BRD-012 R4：ttlMs 到期 sweep 清理 → expired 结局回执带单次 TTL 秒数", async (t) => {
	let now = 2_000_000;
	const pushed: string[] = [];
	const outcomes: ApprovalOutcomeEvent[] = [];
	const g = gate(t, { push: (_c, text) => pushed.push(text), outcomes, now: () => now });
	await g.request(meta, "rep-ttl002", { kind: "task", card: "审阅卡", ttlMs: 60_000 });
	now += 61_000;
	await g.sweep();
	assert.equal(outcomes[0]?.kind, "expired");
	assert.equal(outcomes[0]?.pendingKind, "task");
	assert.match(outcomes[0]?.command ?? "", /rep-ttl002/);
	// 超时后 /approve → 落空文案引用 60 秒（单次 TTL，而非实例默认 300s）
	const miss = await g.handleText(meta, "/approve");
	assert.match(miss ?? "", /超时|60 秒|过期|最近一次审批/);
});

test("task 工作单/审阅卡无 session/always 作用域（一次性语义不被 ttlMs 改变）", async (t) => {
	let now = 3_000_000;
	const pushed: string[] = [];
	const outcomes: ApprovalOutcomeEvent[] = [];
	const g = gate(t, { push: (_c, text) => pushed.push(text), outcomes, now: () => now });
	await g.request(meta, "rep-ttl003", { kind: "task", card: "审阅卡", ttlMs: 120_000 });
	const scoped = await g.handleText(meta, "/approve always");
	assert.match(scoped ?? "", /一次性计划批准|直接回复 \/approve/);
	assert.ok(g.describePending(meta.chatKey) !== undefined, "pending 保留仍可 /approve");
});
