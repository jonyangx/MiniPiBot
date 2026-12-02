import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { TaskInteractionStore } from "../../src/chat/task-interaction.ts";

function newStore(over: { now?: () => number; instance?: string } = {}): { store: TaskInteractionStore; dir: string } {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-interact-"));
	return { store: new TaskInteractionStore({ stateDir: dir, now: over.now, instance: over.instance }), dir };
}

const CHAT = "bot1:u:alice";

test("clarify：创建→答复恰一次（不可变 answer、保留原 ID 与到期）→重复答复只查状态（TC-23/RQ-01）", () => {
	const { store, dir } = newStore();
	try {
		const created = store.createClarification(CHAT, { question: "部署到哪个目录？", choices: ["/srv/a", "/srv/b"], taskContext: "用户要求部署服务" });
		assert.ok(created.ok && created.clarification);
		const clarify = created.clarification;
		// 陌生候选拒绝（pending 保留）
		assert.equal(store.replyClarification(CHAT, clarify.id, "/srv/other").reason, "invalid_choice");
		const reply = store.replyClarification(CHAT, clarify.id, "/srv/a");
		assert.ok(reply.ok && reply.continuation);
		assert.equal(reply.continuation.mode, "initial");
		assert.equal(reply.clarification?.answer, "/srv/a");
		assert.equal(reply.clarification?.phase, "accepted");
		// 重复答复：只查原接受状态，绝不再派发
		const repeat = store.replyClarification(CHAT, clarify.id, "/srv/b");
		assert.ok(repeat.ok);
		assert.equal(repeat.continuation, undefined, "重复答复不派发");
		assert.equal(repeat.clarification?.answer, "/srv/a", "已接受答复永不覆盖");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("clarify：他主体/过期/无效 ID 零内容零副作用；重启后未到期原 ID 可查可续办（TC-23/RQ-01）", () => {
	let now = 1_000_000;
	const { store, dir } = newStore({ now: () => now });
	try {
		const created = store.createClarification(CHAT, { question: "选哪个方案？" });
		assert.ok(created.clarification);
		// 异主体：读不到、答不了
		const other = store.replyClarification("bot2:u:mallory", created.clarification.id, "任意");
		assert.equal(other.reason, "not_found");
		// TTL 过期（15 分钟）
		now += 16 * 60_000;
		const expired = store.replyClarification(CHAT, created.clarification.id, "方案一");
		assert.equal(expired.reason, "expired");
		// 重启（新实例）：未到期记录按原 ID 恢复（自动派发 0）
		now = 1_000_000;
		const revived = new TaskInteractionStore({ stateDir: dir, now: () => now });
		const created2 = revived.createClarification(CHAT, { question: "重启前的提问" });
		assert.ok(created2.clarification);
		const fresh = new TaskInteractionStore({ stateDir: dir, now: () => now, instance: "restarted" });
		const status = fresh.replyClarification(CHAT, created2.clarification!.id, "重启后的答复");
		assert.ok(status.ok, "未到期原 ID 重启后可答");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("clarify：显式 resume 恰一次（mode=resume）；dispatching 状态机（begin/finish/unconfirmed 恢复）（RQ-01）", () => {
	const { store, dir } = newStore();
	try {
		const created = store.createClarification(CHAT, { question: "继续吗？" });
		const id = created.clarification!.id;
		const reply = store.replyClarification(CHAT, id, "继续");
		assert.ok(reply.ok);
		// 派发前 CAS
		const dispatch = store.beginDispatch(CHAT, id, "d1");
		assert.ok(dispatch.ok);
		// 派发中断 → unconfirmed
		const finish = store.finishDispatch(CHAT, id, false);
		assert.ok(finish.ok);
		assert.equal(finish.clarification?.phase, "unconfirmed");
		// 显式续办恰一次
		const resume1 = store.resumeClarification(CHAT, id);
		assert.ok(resume1.ok && resume1.continuation?.mode === "resume", "可显式续办");
		const resume2 = store.resumeClarification(CHAT, id);
		assert.equal(resume2.ok, false, "重复续办增量 0");
		// 取消未完成记录
		const cancel = store.cancelClarification(CHAT, id);
		assert.ok(cancel.ok);
		assert.equal(store.replyClarification(CHAT, id, "再答").reason, "not_pending");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("todo：expectedRevision CAS——同一旧修订并发更新最多提交一个，冲突返回当前修订（TC-24）", () => {
	const { store, dir } = newStore();
	try {
		const taskId = "task-1";
		const first = store.replaceTodo(CHAT, taskId, 0, [{ text: "检查磁盘" }, { text: "更新系统" }]);
		assert.ok(first.ok && first.todo?.revision === 1);
		// 并发：两个相同旧修订（revision=1）更新，最多提交一个
		const a = store.replaceTodo(CHAT, taskId, 1, [{ text: "A" }]);
		const b = store.replaceTodo(CHAT, taskId, 1, [{ text: "B" }]);
		const winners = [a, b].filter((r) => r.ok);
		assert.equal(winners.length, 1, "并发最多接受 1 个更新");
		const losers = [a, b].filter((r) => !r.ok);
		assert.equal(losers[0].reason, "revision_conflict");
		assert.equal(losers[0].todo?.revision, 2, "冲突返回当前修订");
		// 32 项上限
		const over = store.replaceTodo(CHAT, taskId, 2, Array.from({ length: 33 }, (_, i) => ({ text: `t${i}` })));
		assert.equal(over.reason, "invalid_input");
		// 异主体零内容
		assert.equal(store.getTodo("bot2:u:bob", taskId).reason, "not_found");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("todo：重启后原 ID/条目/状态/修订/到期一致；complete 保留快照、首次确认读取清理（TC-24/RQ-01）", () => {
	const { store, dir } = newStore();
	try {
		const taskId = "task-r";
		const created = store.replaceTodo(CHAT, taskId, 0, [{ text: "任务A", status: "done" }, { text: "任务B" }]);
		assert.ok(created.todo);
		const snapshot = created.todo;
		// 重启（新实例）：原样读取
		const revived = new TaskInteractionStore({ stateDir: dir });
		const read = revived.getTodo(CHAT, taskId);
		assert.ok(read.ok);
		assert.equal(read.todo?.revision, snapshot.revision);
		assert.deepEqual(read.todo?.items, snapshot.items);
		// complete：保留完成快照供第一次确认读取
		const complete = revived.completeTodo(CHAT, taskId, snapshot.revision);
		assert.ok(complete.ok);
		const confirmed = revived.getTodo(CHAT, taskId, true);
		assert.ok(confirmed.ok, "首次确认读取可见完成快照");
		const after = revived.getTodo(CHAT, taskId, true);
		assert.equal(after.ok, false, "确认后清理");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
