/**
 * BRD-034 ClarifyService 单测：ask 四态矩阵（answered/unconfirmed/aborted/fallback）/
 * handleText 答复路由矩阵（D2 审批并存不猜裸数字）/ expireAbandoned 重启作废 / R7 无 waiter 续投 /
 * D6 timeoutPause 挂起联动。store 层行为（CAS/TTL/重启恢复）由 task-interaction.test.ts 覆盖。
 * 纪律：每个 ask 的 waiter 定时器必须显式结算（答复/取消/超时），否则拖住测试进程。
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { ClarifyService } from "../../src/chat/clarify.ts";
import { TaskInteractionStore, type Clarification } from "../../src/chat/task-interaction.ts";

const CHAT = "bot1:u:alice";
const META = { chatKey: CHAT, isGroup: false, fromUserid: "alice" } as const;

interface Fixture {
	service: ClarifyService;
	store: TaskInteractionStore;
	pushed: Array<{ chatKey: string; text: string }>;
	cleanup: () => void;
}

function newService(over: {
	waitMs?: number;
	waitSlots?: number;
	maxPerRun?: number;
	hasApprovalPending?: (key: string) => boolean;
	onUnwaitedAnswer?: (chatKey: string, c: Clarification) => void;
	noPush?: boolean;
} = {}): Fixture {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-clarify-"));
	const store = new TaskInteractionStore({ stateDir: dir });
	const pushed: Array<{ chatKey: string; text: string }> = [];
	const service = new ClarifyService({
		store,
		push: over.noPush ? undefined : (chatKey, text) => pushed.push({ chatKey, text }),
		hasApprovalPending: over.hasApprovalPending ?? (() => false),
		onUnwaitedAnswer: over.onUnwaitedAnswer,
		waitMs: over.waitMs,
		waitSlots: over.waitSlots,
		maxPerRun: over.maxPerRun,
	});
	return { service, store, pushed, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

/** 从已推卡片提取问题短 ID（答复寻址用）。 */
function cardId(f: Fixture, index: number): string {
	const id = f.pushed[index]!.text.match(/问题 · ([0-9a-f]{8})/)?.[1];
	assert.ok(id, `卡 ${index} 含短 ID`);
	return id;
}

test("BRD-034 R1/R2：ask 同步等待——裸数字答复 → answered（choice+label）；卡先推、暂停句柄挂起/恢复各恰一次", async () => {
	const f = newService({ waitMs: 30_000 });
	try {
		assert.equal(f.service.isAvailable(), true, "有 push 通道 → 可用");
		let suspends = 0;
		let resumes = 0;
		const pending = f.service.ask(
			{ chatKey: CHAT, runId: "run-1", timeoutPause: { suspend: () => suspends++, resume: () => resumes++ } },
			{ question: "选哪个目录？", choices: ["/srv/a", "/srv/b"] },
		);
		// ask 同步前缀：建记录 → 推卡 → 登记 waiter → 挂起计时，全部在首个 await 前完成。
		assert.equal(f.pushed.length, 1, "问题卡已推送");
		assert.match(f.pushed[0]!.text, /选哪个目录/);
		assert.match(f.pushed[0]!.text, /1\. \/srv\/a/);
		assert.match(f.pushed[0]!.text, /0\. 取消/, "宿主渲染统一追加 0 取消（R1）");
		assert.equal(suspends, 1, "同步等待挂起引擎计时（D6）");
		const reply = f.service.handleText(META, "2");
		assert.match(reply!, /方案 2\/2/);
		const outcome = await pending;
		assert.deepEqual(outcome, { status: "answered", choice: 2, label: "/srv/b", isFreeText: false, text: "/srv/b" });
		assert.equal(resumes, 1, "结算恢复引擎计时（D6）");
		assert.equal(f.store.listPendingClarifications(CHAT).length, 0, "已答复不再挂起");
	} finally {
		f.cleanup();
	}
});

test("BRD-034 R2：自由答复 → answered isFreeText；答复回执为入站简短回执", async () => {
	const f = newService({ waitMs: 30_000 });
	try {
		const pending = f.service.ask({ chatKey: CHAT, runId: "run-1" }, { question: "域名用什么？", choices: ["a.example"] });
		const reply = f.service.handleText(META, `/clarify ${cardId(f, 0)} 其他：b.example`);
		assert.match(reply!, /自由答复/);
		const outcome = await pending;
		assert.deepEqual(outcome, { status: "answered", isFreeText: true, text: "b.example" });
	} finally {
		f.cleanup();
	}
});

test("BRD-034 R4：等待超时 → unconfirmed(timeout)；取消（0）→ unconfirmed(cancelled)", async () => {
	{
		const f = newService({ waitMs: 30 });
		try {
			const outcome = await f.service.ask({ chatKey: CHAT, runId: "run-1" }, { question: "会超时吗？" });
			assert.deepEqual(outcome, { status: "unconfirmed", reason: "timeout" });
			assert.equal(f.pushed.length, 2, "问题卡 + 超时回执");
			assert.match(f.pushed[1]!.text, /超时未答复/);
		} finally {
			f.cleanup();
		}
	}
	{
		const f = newService({ waitMs: 30_000 });
		try {
			const pending = f.service.ask({ chatKey: CHAT, runId: "run-1" }, { question: "取消我" });
			const reply = f.service.handleText(META, "0");
			assert.match(reply!, /已取消问题/);
			assert.deepEqual(await pending, { status: "unconfirmed", reason: "cancelled" });
		} finally {
			f.cleanup();
		}
	}
});

test("BRD-034 R2：外部中止（/stop signal）→ aborted；预先中止的 signal 直接结算不悬挂", async () => {
	{
		const f = newService({ waitMs: 30_000 });
		try {
			const controller = new AbortController();
			const pending = f.service.ask({ chatKey: CHAT, runId: "run-1", signal: controller.signal }, { question: "会被中止吗？" });
			controller.abort();
			assert.deepEqual(await pending, { status: "aborted" });
		} finally {
			f.cleanup();
		}
	}
	{
		const f = newService({ waitMs: 30_000 });
		try {
			const controller = new AbortController();
			controller.abort();
			const outcome = await f.service.ask({ chatKey: CHAT, runId: "run-1", signal: controller.signal }, { question: "先中止后问" });
			assert.deepEqual(outcome, { status: "aborted" }, "已中止的 signal 立即结算（登记先于检查）");
		} finally {
			f.cleanup();
		}
	}
});

test("BRD-034 R2：槽满回退 fallback(slots)（卡已推）；额度用尽 fallback(limit)（不出卡）", async () => {
	const f = newService({ waitMs: 30_000, waitSlots: 1, maxPerRun: 2 });
	try {
		const first = f.service.ask({ chatKey: CHAT, runId: "run-1" }, { question: "占槽问题" });
		const second = await f.service.ask({ chatKey: CHAT, runId: "run-1" }, { question: "第二个问题" });
		assert.deepEqual(second, { status: "fallback", reason: "slots" }, "槽满转异步");
		assert.equal(f.pushed.length, 2, "fallback 卡已推送（异步等待答复）");
		const third = await f.service.ask({ chatKey: CHAT, runId: "run-1" }, { question: "第三个问题" });
		assert.deepEqual(third, { status: "fallback", reason: "limit" }, "单次运行额度用尽");
		assert.equal(f.pushed.length, 2, "limit 不出卡");
		// 收尾：显式寻址取消占槽者（裸数字会命中最新的异步卡），清掉 waiter 定时器。
		f.service.handleText(META, `/clarify ${cardId(f, 0)} 0`);
		assert.deepEqual(await first, { status: "unconfirmed", reason: "cancelled" });
	} finally {
		f.cleanup();
	}
});

test("BRD-034 handleText 路由矩阵：群聊/无通道/无挂起 → null；审批并存不猜裸数字（D2）；裸数字答最新挂起", async () => {
	{
		const f = newService();
		try {
			assert.equal(f.service.handleText({ chatKey: "b:g:c1", isGroup: true, fromUserid: "x" }, "1"), null, "群聊永不路由");
			assert.equal(f.service.handleText(META, "随便说句话"), null, "自由文本不拦截");
		} finally {
			f.cleanup();
		}
	}
	{
		const f = newService({ noPush: true });
		try {
			assert.equal(f.service.isAvailable(), false, "无 push 通道不可用");
			assert.equal(f.service.handleText(META, "/clarify"), null);
		} finally {
			f.cleanup();
		}
	}
	{
		const f = newService();
		try {
			assert.equal(f.service.handleText(META, "1"), null, "无挂起问题裸数字不拦截");
		} finally {
			f.cleanup();
		}
	}
	{
		const f = newService({ waitMs: 30_000, hasApprovalPending: () => true });
		try {
			const pending = f.service.ask({ chatKey: CHAT, runId: "run-1" }, { question: "与审批并存", choices: ["A"] });
			const reply = f.service.handleText(META, "1");
			assert.match(reply!, /\/approve/);
			assert.match(reply!, /\/clarify/, "并存时不猜数字，要求显式寻址（D2）");
			// 显式寻址取消（裸数字被并存门禁拦住）——清 waiter 定时器。
			f.service.handleText(META, `/clarify ${cardId(f, 0)} 0`);
			assert.deepEqual(await pending, { status: "unconfirmed", reason: "cancelled" });
		} finally {
			f.cleanup();
		}
	}
	{
		// 裸数字 = 答最新挂起（聊天窗口最下方最新卡）；有 waiter 的旧问题不受影响。
		const seen: Clarification[] = [];
		const f = newService({ waitMs: 30_000, onUnwaitedAnswer: (_k, c) => seen.push(c) });
		try {
			const older = f.service.ask({ chatKey: CHAT, runId: "run-1" }, { question: "旧问题", choices: ["旧A", "旧B"] });
			f.service.ask({ chatKey: CHAT, runId: "run-1" }, { question: "新问题", choices: ["新A"] }); // 槽满 → 异步卡，无 waiter
			const reply = f.service.handleText(META, "1");
			assert.match(reply!, /新A/, "裸数字命中最新的挂起");
			assert.equal(seen.length, 1, "异步卡无 waiter → 走 R7 宿主续投");
			assert.equal(seen[0]!.answer, "新A");
			f.service.handleText(META, "0"); // 此时最新挂起只剩旧问题 → 取消，清定时器
			assert.deepEqual(await older, { status: "unconfirmed", reason: "cancelled" });
		} finally {
			f.cleanup();
		}
	}
});

test("BRD-034 R3：/clarify 直答族——列表/详情/序号/重复答复只查状态/越界/未知与过短前缀", async () => {
	const f = newService({ waitMs: 30_000, waitSlots: 2 });
	try {
		assert.match(f.service.handleText(META, "/clarify")!, /没有挂起的问题/);
		const p1 = f.service.ask({ chatKey: CHAT, runId: "run-1" }, { question: "问题甲", choices: ["甲A", "甲B"] });
		const p2 = f.service.ask({ chatKey: CHAT, runId: "run-1" }, { question: "问题乙", choices: ["乙A"] });
		assert.match(f.service.handleText(META, "/clarify")!, /挂起的问题/);
		const id8 = cardId(f, 0);
		assert.match(f.service.handleText(META, `/clarify ${id8}`)!, /问题甲/, "裸 ID 前缀 → 详情卡");
		assert.match(f.service.handleText(META, `/clarify ${id8} 2`)!, /方案 2\/2/);
		assert.deepEqual(await p1, { status: "answered", choice: 2, label: "甲B", isFreeText: false, text: "甲B" });
		assert.match(f.service.handleText(META, `/clarify ${id8} 1`)!, /此前已答复/, "重复答复只查状态不重复派发");
		const pending = f.service.ask({ chatKey: CHAT, runId: "run-1" }, { question: "越界问题", choices: ["唯一项"] });
		assert.match(f.service.handleText(META, `/clarify ${cardId(f, 2)} 5`)!, /序号超出范围/);
		assert.match(f.service.handleText(META, "/clarify deadbeef 1")!, /未找到匹配/);
		assert.match(f.service.handleText(META, "/clarify ab 1")!, /用法/, "过短 token 不做 ID 解析");
		// 收尾：清剩余 waiter 定时器。
		f.service.handleText(META, `/clarify ${cardId(f, 1)} 0`);
		assert.deepEqual(await p2, { status: "unconfirmed", reason: "cancelled" });
		f.service.handleText(META, `/clarify ${cardId(f, 2)} 0`);
		assert.deepEqual(await pending, { status: "unconfirmed", reason: "cancelled" });
	} finally {
		f.cleanup();
	}
});

test("BRD-034 重启语义：expireAbandoned 只作废 engine: 前缀 pending；已接受与非引擎记录不动", () => {
	const f = newService();
	try {
		const enginePending = f.store.createClarification(CHAT, { question: "引擎问题", taskId: "engine:run-9", taskContext: "c" });
		assert.ok(enginePending.ok && enginePending.clarification);
		const plainPending = f.store.createClarification(CHAT, { question: "宿主问题", taskId: "task-x" });
		assert.ok(plainPending.ok && plainPending.clarification);
		const engineAccepted = f.store.createClarification(CHAT, { question: "已答引擎问题", taskId: "engine:run-8" });
		assert.ok(f.store.replyClarification(CHAT, engineAccepted.clarification!.id, "答案").ok);
		assert.equal(f.service.expireAbandoned(), 1, "只作废 engine pending");
		// 作废后的 cancelled 记录在下一次 store 锁操作时按既有语义清理（不可再答）。
		assert.equal(f.store.getClarification(CHAT, enginePending.clarification!.id), undefined);
		assert.equal(f.store.listPendingClarifications(CHAT).some((c) => c.id === enginePending.clarification!.id), false);
		assert.equal(f.store.getClarification(CHAT, plainPending.clarification!.id)?.phase, "pending", "宿主问题不在作废范围");
		assert.equal(f.store.getClarification(CHAT, engineAccepted.clarification!.id)?.phase, "accepted", "已接受不动");
		assert.equal(f.service.expireAbandoned(), 0, "幂等");
	} finally {
		f.cleanup();
	}
});

test("BRD-034 R7：无 waiter 答复（pi 路径历史形态）→ onUnwaitedAnswer 恰一次携带已接受条目", async () => {
	const seen: Array<{ chatKey: string; c: Clarification }> = [];
	const f = newService({ onUnwaitedAnswer: (chatKey, c) => seen.push({ chatKey, c }) });
	try {
		const created = f.store.createClarification(CHAT, { question: "宿主直答问题", choices: ["方案一", "方案二"], taskId: "pi-task-1" });
		assert.ok(created.ok && created.clarification);
		const reply = f.service.handleText(META, "1");
		assert.match(reply!, /已收到：方案 1/);
		assert.equal(seen.length, 1, "无 waiter → 宿主续投回调");
		assert.equal(seen[0]!.chatKey, CHAT);
		assert.equal(seen[0]!.c.answer, "方案一");
		// 有 waiter 的路径不触发续投回调
		const f2 = newService({ onUnwaitedAnswer: (chatKey, c) => seen.push({ chatKey, c }), waitMs: 30_000 });
		try {
			const pending = f2.service.ask({ chatKey: CHAT, runId: "run-1" }, { question: "有 waiter", choices: ["A"] });
			f2.service.handleText({ chatKey: CHAT, isGroup: false, fromUserid: "alice" }, "1");
			assert.deepEqual(await pending, { status: "answered", choice: 1, label: "A", isFreeText: false, text: "A" });
		} finally {
			f2.cleanup();
		}
		assert.equal(seen.length, 1, "有 waiter 不触发续投");
	} finally {
		f.cleanup();
	}
});

test("澄清延期：同步更新持久化期限与等待定时器；上限与超 2h 拒绝；原期限过后仍可答复；到期提醒仅一次（可控时钟）", async (t) => {
	// 2026-12-26 时序修复：真实时钟 100ms TTL 版在负载下，同步 fs 重路径（pendingActions+extend 两次
	// withLock）越线后被惰性 prune 删除 → 首次延期误报「未延期」。改 mock.timers 冻结 Date+setTimeout。
	t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
	const f = newService({ waitMs: 10 * 60_000 }); // 10min：>2min 提醒窗，定时器全部由 tick 驱动
	try {
		const pending = f.service.ask({ chatKey: CHAT, runId: "r" }, { question: "目标", choices: ["A"] });
		const id = cardId(f, 0); // 卡面短 ID（handleText 寻址口径）；store 按 UUID 键存，读取走前缀匹配
		const readExpires = (): number | undefined =>
			f.store.listPendingClarifications(CHAT).find((c) => c.id.startsWith(id))?.expiresAt;
		const base = readExpires();
		assert.ok(base, "挂起问题已持久化");
		// 可控时钟下首次显式延期成功
		assert.match(f.service.handleText(META, `/clarify later ${id} 1m`)!, /已延期/);
		const extended = readExpires();
		assert.ok(extended !== undefined && base !== undefined && extended - base === 60_000, "持久化期限恰 +1min");
		// 超 2h 总寿命（自创建 ≤2h：10min+120min 越限）拒绝，且不消耗延期次数
		assert.match(f.service.handleText(META, `/clarify later ${id} 120m`)!, /未延期/);
		// 第二次延期（无 ID 作用于全部挂起）成功；第三次达 2 次上限拒绝
		assert.match(f.service.handleText(META, "/clarify later 1m")!, /已延期/);
		assert.match(f.service.handleText(META, "/clarify later")!, /未延期/);
		// tick 到提醒点（12min−2min）：到期提醒恰一次；reschedule 后旧提醒定时器已被清除不重发
		t.mock.timers.tick(10 * 60_000);
		assert.equal(f.pushed.filter((p) => /2 分钟后到期/.test(p.text)).length, 1, "到期提醒只发一次");
		// 原始期限（10min）已过、新期限未到：等待器已随延期重置，答复仍成功
		assert.match(f.service.handleText(META, "1")!, /已收到：方案 1/);
		assert.deepEqual(await pending, { status: "answered", choice: 1, label: "A", isFreeText: false, text: "A" });
	} finally { f.cleanup(); }
});

test("澄清延期后等待定时器按新期限结算超时——原期限不误触、新期限恰触发一次（可控时钟）", async (t) => {
	t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
	const f = newService({ waitMs: 60_000 }); // <2min 提醒窗：无提醒噪音
	try {
		const pending = f.service.ask({ chatKey: CHAT, runId: "r2" }, { question: "二期", choices: ["A"] });
		const id = cardId(f, 0);
		assert.match(f.service.handleText(META, `/clarify later ${id} 2m`)!, /已延期/);
		t.mock.timers.tick(179_000); // 原期限（60s）与新期限（180s）之间：不误触
		assert.equal(f.pushed.filter((p) => /超时未答复/.test(p.text)).length, 0, "原期限已过但已延期，不触发超时");
		t.mock.timers.tick(2_000); // 越过新期限 180s → 恰触发一次
		assert.deepEqual(await pending, { status: "unconfirmed", reason: "timeout" });
		assert.equal(f.pushed.filter((p) => /超时未答复/.test(p.text)).length, 1, "超时回执恰一次");
	} finally { f.cleanup(); }
});
