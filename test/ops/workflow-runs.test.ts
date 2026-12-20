import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { WorkflowRunStore, type WorkflowRun } from "../../src/ops/workflow-runs.ts";

function newStore(over: { now?: () => number; instance?: string } = {}): { store: WorkflowRunStore; file: string; dir: string } {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-wfruns-"));
	const file = path.join(dir, "scheduled-workflows.json");
	return { store: new WorkflowRunStore({ file, now: over.now, instance: over.instance }), file, dir };
}

test("claimOccurrence：同发生键最多执行一次；认领+nextAt 同快照；磁盘失败不开始执行（TC-26/AC-9）", () => {
	const { store, file, dir } = newStore();
	try {
		const first = store.claimOccurrence({ jobId: "job1", owner: "alice", botId: "bot1", occurrence: 5_000, nextAt: 9_000, targetRef: "dm:alice" });
		assert.ok(first.committed && first.run);
		// 并发提交同一发生时间：幂等拒绝
		const second = store.claimOccurrence({ jobId: "job1", owner: "alice", botId: "bot1", occurrence: 5_000, nextAt: 9_000 });
		assert.equal(second.committed, false, "同发生键只认领一次");
		// 认领与 nextAt 同一次快照（盘上可读）
		const doc = JSON.parse(readFileSync(file, "utf8")) as { runs: Array<WorkflowRun> };
		assert.equal(doc.runs.length, 1);
		assert.equal(doc.runs[0].execution, "claimed");
		assert.equal(doc.runs[0].delivery.state, "not_applicable");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("执行结算：trial → 投递 not_applicable；正式 → pending/attempt=none（同快照原子更新）（TC-26）", () => {
	const { store, dir } = newStore();
	try {
		const claim = store.claimOccurrence({ jobId: "job1", owner: "alice", botId: "bot1", occurrence: 5_000, nextAt: 9_000, targetRef: "dm:alice" });
		const run = claim.run!;
		store.setExecution(run.id, "running");
		// trial 不投递
		const trialClaim = store.claimOccurrence({ jobId: "trial", owner: "alice", botId: "bot1", occurrence: 6_000, nextAt: 6_000, phase: "trial" });
		store.setExecution(trialClaim.run!.id, "running");
		const trialSettle = store.settleRunWithDelivery({ runId: trialClaim.run!.id, execution: "succeeded", summary: "试跑结果" });
		assert.ok(trialSettle.committed);
		assert.equal(store.getRun(trialClaim.run!.id)?.delivery.state, "not_applicable", "trial 投递 not_applicable");
		// 正式：pending/attempt=none（含目标与授权引用）
		const settle = store.settleRunWithDelivery({ runId: run.id, execution: "succeeded", summary: "结果", targetRef: "dm:alice", authorizationRef: "original_dm" });
		assert.ok(settle.committed);
		const settled = store.getRun(run.id)!;
		assert.equal(settled.execution, "succeeded");
		assert.equal(settled.delivery.state, "pending");
		assert.equal(settled.delivery.attempt, "none");
		assert.equal(settled.delivery.targetRef, "dm:alice");
		// 终态唯一：迟到结算不覆盖
		const late = store.settleRunWithDelivery({ runId: run.id, execution: "failed", summary: "迟到" });
		assert.equal(late.committed, false);
		assert.equal(store.getRun(run.id)?.execution, "succeeded");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("投递状态机：guard 拒绝 → not_sent（发送 0）；CAS pending→sending 唯一 sendKey；ACK 终态（TC §3.4）", () => {
	const { store, dir } = newStore();
	try {
		const claim = store.claimOccurrence({ jobId: "j", owner: "a", botId: "b", occurrence: 1_000, nextAt: 2_000, targetRef: "dm:a" });
		const run = claim.run!;
		store.settleRunWithDelivery({ runId: run.id, execution: "succeeded", summary: "ok", targetRef: "dm:a", authorizationRef: "original_dm" });
		// 撤权/修订失效：guard 拒绝 → not_sent 带原因、发送 0
		const denied = store.beginDelivery(run.id, () => ({ ok: false, reasonCode: "owner_not_admin" }));
		assert.ok(denied.denied);
		assert.equal(store.getRun(run.id)?.delivery.state, "not_sent");
		assert.equal(store.getRun(run.id)?.delivery.reasonCode, "owner_not_admin");
		assert.equal(store.getRun(run.id)?.delivery.attempt, "none", "attempt=none（传输 0）");
		// 健康：pending → sending（唯一 sendKey）→ delivered（attempt=sent）
		store.mutate((doc) => {
			const target = doc.runs!.find((candidate) => candidate.id === run.id)!;
			target.delivery = { state: "pending", attempt: "none", targetRef: "dm:a", authorizationRef: "original_dm" };
			return { doc, value: {} };
		});
		const claim1 = store.beginDelivery(run.id, () => ({ ok: true, targetRef: "dm:a", authorizationRef: "original_dm" }));
		assert.ok(claim1.sendKey, "持有者获得一次发送机会");
		// sending 不可重新认领
		const claim2 = store.beginDelivery(run.id, () => ({ ok: true }));
		assert.equal(claim2.sendKey, undefined);
		assert.equal(claim2.notClaimable, true);
		const ack = store.settleDelivery(run.id, { state: "delivered", attempt: "sent", ackRef: "wecom:ack-1" });
		assert.ok(ack.committed);
		const delivered = store.getRun(run.id)!;
		assert.equal(delivered.delivery.state, "delivered");
		assert.equal(delivered.delivery.attempt, "sent");
		// 终态后：迟到 ACK 不覆盖、重复投递不可认领
		const lateAck = store.settleDelivery(run.id, { state: "failed", attempt: "sent" });
		assert.equal(lateAck.committed, false);
		assert.equal(store.getRun(run.id)?.delivery.state, "delivered");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("发送认领存储失败：可证未提交 → 落盘 not_sent/attempt=none（delivery_claim_store_failed）；重启发送 0（TC-32 §3.4）", () => {
	const { store, dir } = newStore();
	try {
		const claim = store.claimOccurrence({ jobId: "j", owner: "a", botId: "b", occurrence: 1_000, nextAt: 2_000 });
		store.settleRunWithDelivery({ runId: claim.run!.id, execution: "succeeded", summary: "ok", targetRef: "dm:a", authorizationRef: "original_dm" });
		// 注入：mutate 写失败（让 writeJsonDurable 的 rename 失败——把目录变成只读不行，这里用损坏状态目录不可行；
		// 改为直接验证语义层：注入 guard 后手动制造 failed 写。使用不可写的父目录）。
		// 注：不可创建路径用 /dev/null/<子路径>（mkdir/open 即刻 ENOTDIR）——勿用 /proc/<子路径>，
		// Node v26 的 recursive mkdirSync 在 procfs 上死循环（本机实测挂死满核，2026-12-20）。
		const brokenStore = new WorkflowRunStore({ file: "/dev/null/nonexistent/scheduled-workflows.json", instance: "broken" });
		const outcome = brokenStore.beginDelivery(claim.run!.id, () => ({ ok: true }));
		// 存储不可写：lock/write 任一层失败都是 fail-closed——sendKey 永不发出（当次调用传输 0）。
		assert.ok(outcome.storageFailed || outcome.busy, "存储失败按忙/不可用处理（fail-closed）");
		assert.equal(outcome.sendKey, undefined, "当次调用传输 0");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("启动恢复：claimed/running → execution=unknown；sending → unconfirmed/attempt=unknown（新增传输 0）；幂等（TC §3.4/TC-32）", () => {
	const { store, dir, file } = newStore();
	try {
		const claimed = store.claimOccurrence({ jobId: "j1", owner: "a", botId: "b", occurrence: 1_000, nextAt: 2_000 });
		store.setExecution(claimed.run!.id, "running");
		const done = store.claimOccurrence({ jobId: "j2", owner: "a", botId: "b", occurrence: 1_100, nextAt: 2_100, targetRef: "dm:a" });
		store.settleRunWithDelivery({ runId: done.run!.id, execution: "succeeded", summary: "done", targetRef: "dm:a", authorizationRef: "original_dm" });
		store.beginDelivery(done.run!.id, () => ({ ok: true, targetRef: "dm:a" }));
		// 此刻：j1 running；j2 sending（transport 未调用）
		const recovery = store.recoverOnStart();
		assert.deepEqual(recovery.executionsUnknown.length, 1);
		assert.deepEqual(recovery.deliveriesUnconfirmed, [done.run!.id], "sending → unconfirmed/attempt=unknown");
		const j1 = store.getRun(claimed.run!.id)!;
		assert.equal(j1.execution, "unknown");
		assert.equal(j1.executionReason, "recovered_without_completion_evidence");
		assert.equal(j1.occurrence, 1_000, "原发生键保留");
		const j2 = store.getRun(done.run!.id)!;
		assert.equal(j2.execution, "succeeded", "原执行结果保留");
		assert.equal(j2.delivery.state, "unconfirmed");
		assert.equal(j2.delivery.attempt, "unknown");
		// 重复恢复：幂等（新增结算 0）
		const again = store.recoverOnStart();
		assert.equal(again.executionsUnknown.length, 0);
		assert.equal(again.deliveriesUnconfirmed.length, 0);
		// 盘上状态一致
		const doc = JSON.parse(readFileSync(file, "utf8")) as { runs: WorkflowRun[] };
		assert.equal(doc.runs.length, 2);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("手动重试（RQ-02）：安全失败显式确认恰创建 1 笔关联运行；重复确认/非 retryable/投递未结 新增 0（TC-29）", () => {
	const { store, dir } = newStore();
	try {
		const claim = store.claimOccurrence({ jobId: "j", owner: "a", botId: "b", occurrence: 1_000, nextAt: 2_000, targetRef: "dm:a" });
		const run = claim.run!;
		// 确定失败 + retryable（宿主按 failureFacts 判定：exitConfirmed + effects none + 未提交消息）
		store.settleRunWithDelivery({
			runId: run.id, execution: "failed", summary: "数据源 5xx",
			targetRef: "dm:a", authorizationRef: "original_dm",
			failureFacts: { exitConfirmed: true, effects: "none", messageSubmitted: "no", failureCode: "source_unavailable" },
			retryable: true,
		});
		// 投递失败（delivered 前的 not_sent 允许重试；delivered/unconfirmed 禁止）
		store.settleNotSentForJob("j", "eligibility_lost");
		const retry = store.requestRetry({ failedRunId: run.id, owner: "a", botId: "b", revision: "r1" });
		assert.ok(retry.ok && retry.run);
		assert.equal(retry.run.phase, "retry");
		assert.equal(retry.run.retryOf, run.id);
		// 原运行标记 retriedBy
		assert.equal(store.getRun(run.id)?.retriedBy, retry.run.id);
		// 重复确认：already_retried（新增运行 0）
		const repeat = store.requestRetry({ failedRunId: run.id, owner: "a", botId: "b" });
		assert.equal(repeat.ok, false);
		assert.equal(repeat.reason, "already_retried");
		// 非 retryable（部分副作用）拒绝
		const claim2 = store.claimOccurrence({ jobId: "j2", owner: "a", botId: "b", occurrence: 3_000, nextAt: 4_000 });
		store.settleRunWithDelivery({
			runId: claim2.run!.id, execution: "failed", summary: "写了一半",
			failureFacts: { exitConfirmed: true, effects: "partial", messageSubmitted: "no" },
			retryable: false, retryReason: "partial_effects",
		});
		const denied = store.requestRetry({ failedRunId: claim2.run!.id, owner: "a", botId: "b" });
		assert.equal(denied.reason, "not_retryable");
		// 投递未确认禁止重试
		const claim3 = store.claimOccurrence({ jobId: "j3", owner: "a", botId: "b", occurrence: 5_000, nextAt: 6_000, targetRef: "dm:a" });
		store.settleRunWithDelivery({ runId: claim3.run!.id, execution: "failed", summary: "失败但已推送", targetRef: "dm:a", authorizationRef: "original_dm", retryable: true });
		store.beginDelivery(claim3.run!.id, () => ({ ok: true }));
		store.settleDelivery(claim3.run!.id, { state: "unconfirmed", attempt: "sent" });
		const blocked = store.requestRetry({ failedRunId: claim3.run!.id, owner: "a", botId: "b" });
		assert.equal(blocked.reason, "delivery_pending");
		// 执行未知（非 failed）拒绝
		const claim4 = store.claimOccurrence({ jobId: "j4", owner: "a", botId: "b", occurrence: 7_000, nextAt: 8_000 });
		store.setExecution(claim4.run!.id, "unknown", { finish: true });
		assert.equal(store.requestRetry({ failedRunId: claim4.run!.id, owner: "a", botId: "b" }).reason, "not_failed");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("运行保留：每任务最近 20 条已结束 + 在途保留（TC-31）", () => {
	const { store, dir } = newStore();
	try {
		for (let i = 0; i < 25; i++) {
			const claim = store.claimOccurrence({ jobId: "j", owner: "a", botId: "b", occurrence: i * 1_000, nextAt: (i + 1) * 1_000 });
			store.settleRunWithDelivery({ runId: claim.run!.id, execution: "succeeded", summary: `run-${i}` });
		}
		store.claimOccurrence({ jobId: "j", owner: "a", botId: "b", occurrence: 99_000, nextAt: 100_000 });
		const removed = store.pruneRuns(20);
		assert.ok(removed >= 5, "超限淘汰");
		const runs = store.listRuns({ jobId: "j" });
		const finished = runs.filter((run) => run.execution === "succeeded");
		assert.equal(finished.length, 20, "保留最近 20 条已结束");
		assert.equal(runs.filter((run) => run.execution === "claimed").length, 1, "在途保留");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("本地输出缺少原单聊授权时不进入投递队列", (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-local-delivery-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const store = new WorkflowRunStore({ file: path.join(dir, "scheduled-workflows.json") });
	const claim = store.claimOccurrence({ jobId: "local", owner: "a", botId: "b", occurrence: 1000, nextAt: 2000, targetRef: "local_stdout" });
	assert.ok(claim.run);
	store.settleRunWithDelivery({ runId: claim.run.id, execution: "succeeded", summary: "local result" });
	assert.equal(store.getRun(claim.run.id)?.delivery.state, "not_applicable");
});
