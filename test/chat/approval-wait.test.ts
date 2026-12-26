/**
 * BRD-014 R2/R8/R3/R9 门级测试：同步等待（requestAndWait）、挂起上限回退、/stop 中止、
 * /approve later 延期、到期前提醒、pending 持久化与重启恢复、数字快捷回复、
 * 队列溢出淘汰、出卡限流汇总卡。
 * fake clock 注入；executeCoding 快照执行路由（R1）在 e2e 与编码链单测覆盖。
 */
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { ApprovalGate, type ApprovalOutcomeEvent } from "../../src/chat/approval.ts";
import { ApprovalStats } from "../../src/chat/approval-stats.ts";

const meta = { chatKey: "bot:u:admin", fromUserid: "admin", isGroup: false };

function gate(t: TestContext, over: {
	now?: () => number;
	pendingTtlMs?: number;
	waitLimit?: number;
	push?: (chatKey: string, text: string) => Promise<void> | void;
	stateDir?: string;
} = {}) {
	const stateDir = over.stateDir ?? mkdtempSync(path.join(tmpdir(), "mpb-approve-wait-"));
	t.after(() => rmSync(stateDir, { recursive: true, force: true }));
	const calls: string[] = [];
	const outcomes: ApprovalOutcomeEvent[] = [];
	const box = new ApprovalGate({
		stateDir,
		isAllowed: ({ fromUserid, isGroup }) => !isGroup && fromUserid === "admin",
		execute: async (command) => { calls.push(command); return `out:${command}`; },
		now: over.now,
		pendingTtlMs: over.pendingTtlMs,
		push: over.push,
		waitLimit: over.waitLimit,
		onOutcome: (event) => outcomes.push(event),
	});
	// 失败中断时结算全部等待器（清 timer，防止进程被 300s TTL timer 拖住）
	t.after(() => box.close());
	return { stateDir, calls, box, outcomes };
}

/** drain：safePush 为 fire-and-forget，sweep 后清一轮微任务再断言推送。 */
const drain = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

test("R2 同步等待：批准后等待器携输出解析，原工具调用继续（approved+output）", async (t) => {
	const { box, calls } = gate(t);
	const waiting = box.requestAndWait(meta, "touch work.txt", {
		snapshot: { workspaceRoot: "/ws", cwd: "/ws", backend: "local", timeoutMs: 600_000 },
	});
	await drain(); // requestAndWait 的 pending 注册在数个微任务后完成
	// pending 已建立（卡片已请求）
	assert.equal(box.pendingCount(meta.chatKey), 1);
	const reply = await box.handleText(meta, "/approve");
	assert.match(reply ?? "", /out:touch work\.txt/, "gate 执行（无 executeCoding 时走 execute）");
	const outcome = await waiting;
	assert.deepEqual(outcome, { status: "approved", output: reply!, exitCode: 0 }, "等待器收到批准结局与输出");
	assert.deepEqual(calls, ["touch work.txt"]);
	// 等待结算后 pending 移除、后续 /approve 落空
	assert.equal(box.pendingCount(meta.chatKey), 0);
});

test("R2 作用域放行短路：session/always 命中返回 granted（调用方直接执行）", async (t) => {
	const { box, calls } = gate(t);
	assert.ok((await box.request(meta, "npm test"))!.includes("/approve"));
	await box.handleText(meta, "/approve session");
	// 同命令再进等待：作用域命中 → 无需等待
	const outcome = await box.requestAndWait(meta, "npm test");
	assert.deepEqual(outcome, { status: "granted" }, "作用域放行短路");
	assert.deepEqual(calls, ["npm test"], "gate 不重复执行——执行段留给调用方");
});

test("R2 挂起上限：超出 waitLimit 回退异步卡（fallback receipt）", async (t) => {
	const { box } = gate(t, { waitLimit: 1 });
	const first = box.requestAndWait(meta, "cmd-one");
	await drain(); // 第一笔等待器先注册（否则第二笔在上限检查前抢先，两笔都挂起）
	// 第一笔已占挂起名额；第二笔回退
	const second = await box.requestAndWait(meta, "cmd-two");
	assert.equal(second.status, "fallback", "超出挂起上限回退异步");
	assert.match(second.status === "fallback" ? second.receipt ?? "" : "", /cmd-two/, "回执含卡文本（模型转述）");
	// 第一笔照常批准收尾
	await box.handleText(meta, "/approve 1");
	assert.equal((await first).status, "approved");
});

test("R2 /stop 中止：abort 信号 → aborted 结局且 pending 撤销（不 emit 结局）", async (t) => {
	const { box, outcomes } = gate(t);
	const controller = new AbortController();
	const waiting = box.requestAndWait(meta, "long-task", { signal: controller.signal });
	await drain(); // 等待器注册完成（实现侧另有注册后复查 aborted 的竞态守卫）
	controller.abort();
	assert.equal((await waiting).status, "aborted");
	assert.equal(box.pendingCount(meta.chatKey), 0, "中止后 pending 一并撤销");
	assert.equal(outcomes.length, 0, "中止不经结局回注（子会话直接拿 aborted）");
});

test("R2 等待超时：pending TTL 到点 expired 结算等待器（fail-closed 不执行）", { timeout: 5000 }, async (t) => {
	// 真实时钟（等待器 timer 用 setTimeout；TTL 到点由 timer 触发）
	const { box, calls } = gate(t, { pendingTtlMs: 1200 });
	const waiting = box.requestAndWait(meta, "slow-user");
	await drain();
	assert.equal(box.pendingCount(meta.chatKey), 1);
	const outcome = await waiting;
	assert.equal(outcome.status, "expired", "TTL 到点等待器过期结算");
	assert.deepEqual(calls, [], "过期不执行");
	assert.equal(box.pendingCount(meta.chatKey), 0);
});

test("R3 数字快捷回复：1=批准 2=会话作用域 0=拒绝；多待批提示带编号", async (t) => {
	const { box, calls } = gate(t);
	await box.request(meta, "echo one");
	assert.match((await box.handleText(meta, "1")) ?? "", /out:echo one/, "1 = 批准");
	assert.deepEqual(calls, ["echo one"]);
	await box.request(meta, "echo two");
	assert.match((await box.handleText(meta, "2")) ?? "", /out:echo two/, "2 = 会话作用域批准");
	await box.request(meta, "echo three");
	assert.match((await box.handleText(meta, "0")) ?? "", /取消/, "0 = 拒绝");
	assert.deepEqual(calls, ["echo one", "echo two"]);
	// 多待批：数字回复要求带编号
	await box.request(meta, "echo a");
	await box.request(meta, "echo b");
	const hint = await box.handleText(meta, "1");
	assert.match(hint ?? "", /请带编号/, "多待批数字回复提示带编号");
	assert.deepEqual(calls, ["echo one", "echo two"]);
});

test("R8 /approve later：延期后 TTL 顺延、扩展次数上限、总窗口 2h 封顶", async (t) => {
	let now = 1_751_500_000_000;
	const { box } = gate(t, { now: () => now, pendingTtlMs: 300_000 });
	await box.request(meta, "deploy job");
	// 默认延期 30 分钟（无参）
	assert.match((await box.handleText(meta, "/approve later")) ?? "", /已延期/, "无参默认 30m");
	// 两次扩展上限
	assert.match((await box.handleText(meta, "/approve later 30m")) ?? "", /已延期/);
	assert.match((await box.handleText(meta, "/approve later 30m")) ?? "", /无法延期.*已延期 2 次/, "第三次扩展拒绝");
	// 总窗口 2h 封顶：首次即延期 2h → newExpires 钉在 createdAt+2h；推进过窗必失效
	let late = 1_751_500_000_000;
	const capped = gate(t, { now: () => late, pendingTtlMs: 300_000 });
	await capped.box.request(meta, "deploy job");
	assert.match((await capped.box.handleText(meta, "/approve later 2h")) ?? "", /已延期/, "延期 2h 受理");
	late += 2 * 3600_000 + 2000;
	await capped.box.sweep();
	assert.equal(capped.box.pendingCount(meta.chatKey), 0, "总窗口 2h 封顶到期失效");
});

test("R8 到期前提醒：TTL 前 1 分钟一次性提醒（sweep 路径）", async (t) => {
	let now = 1_751_500_000_000;
	const pushes: string[] = [];
	const { box } = gate(t, { now: () => now, pendingTtlMs: 300_000, push: async (_k, text) => { pushes.push(text); } });
	await box.request(meta, "risky deploy");
	// 推进到剩 60s（<= REMIND_BEFORE_MS 触发）
	now += 240_000;
	await box.sweep();
	await drain();
	const reminded = pushes.find((p) => /秒后自动取消/.test(p) && /延期/.test(p));
	assert.ok(reminded, "到期前 1 分钟推送提醒");
	// 再 sweep 不重复提醒
	await box.sweep();
	await drain();
	assert.equal(pushes.filter((p) => /秒后自动取消/.test(p)).length, 1, "提醒一次性");
	now += 61_000;
	await box.sweep();
	await drain();
	assert.equal(box.pendingCount(meta.chatKey), 0, "到期失效");
});

test("R8 持久化与重启恢复：恢复未决 pending；快照工作区消失的作废并通知（D2 恢复语义）", async (t) => {
	const stateDir = mkdtempSync(path.join(tmpdir(), "mpb-approve-persist-"));
	t.after(() => rmSync(stateDir, { recursive: true, force: true }));
	const first = gate(t, { stateDir });
	await first.box.request(meta, "deploy step one");
	await first.box.request(meta, "deploy step two");
	assert.ok(existsSync(path.join(stateDir, "approvals-pending.json")), "pending 落盘");
	// 「重启」：同 stateDir 新 gate 实例恢复
	const restored = gate(t, { stateDir });
	const result = restored.box.restorePersisted();
	assert.equal(result.restored.length, 2, "两笔未决恢复");
	assert.match(restored.box.describePending(meta.chatKey) ?? "", /deploy step two/, "恢复后 pending 感知可见");
	// 批准恢复的 pending
	assert.match((await restored.box.handleText(meta, "/approve all")) ?? "", /deploy step one/, "恢复 pending 可决策");
	assert.deepEqual(restored.calls, ["deploy step one", "deploy step two"]);
	// 快照失效判定延迟到批准时（fail-closed）：pending 恢复但批准后不执行、说明上下文失效
	const voidDir = mkdtempSync(path.join(tmpdir(), "mpb-approve-void-"));
	t.after(() => rmSync(voidDir, { recursive: true, force: true }));
	const voidCalls: string[] = [];
	const third = new ApprovalGate({
		stateDir: voidDir,
		isAllowed: () => true,
		execute: async (c) => { voidCalls.push(c); return `out:${c}`; },
		// R1 路由接线（serve 形态）：快照校验在 executeCoding 之前
		executeCoding: async (c) => { voidCalls.push(c); return `out:${c}`; },
	});
	await third.request({ ...meta, chatKey: "bot:u:x" }, "rm stale", { snapshot: { workspaceRoot: "/gone/ws", cwd: "/gone/ws", backend: "local", timeoutMs: 1000 } });
	const voided = third.restorePersisted();
	assert.equal(voided.restored.length, 1, "pending 恢复（恢复不判快照）");
	assert.equal(voided.voided.length, 0, "voided 清单只覆盖 task/plan（不持久化种类）");
	const staleReply = await third.handleText({ ...meta, chatKey: "bot:u:x" }, "/approve");
	assert.match(staleReply ?? "", /执行上下文已失效/, "批准时快照失效——不执行并说明");
	assert.deepEqual(voidCalls, [], "失效快照绝不执行");
});

test("R3 溢出淘汰：超出 pendingMax 最旧请求按 expired 结算并唤醒；重复请求合并", async (t) => {
	const { box, outcomes } = gate(t);
	for (let i = 0; i < 6; i++) await box.request({ ...meta, chatKey: "bot:u:m" }, `task ${i}`);
	assert.equal(box.pendingCount("bot:u:m"), 5, "队列上限 5");
	assert.equal(outcomes.filter((e) => e.kind === "expired").length, 1, "最旧请求按 expired 结算");
	// 第 6 笔请求的卡文本带淘汰说明（push 未配置时经模型转述渠道可见）
	const before = box.pendingCount("bot:u:m");
	const dup = await box.request({ ...meta, chatKey: "bot:u:m" }, "task 3");
	assert.equal(box.pendingCount("bot:u:m"), before, "重复请求合并（不新增）");
	assert.match(dup ?? "", /已在待批队列/, "去重合并提示");
});

test("R9 同一窗口合并推送，限流后等下一次可发送时再发汇总", async (t) => {
	t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1_751_500_000_000 });
	const pushes: string[] = [];
	const stateDir = mkdtempSync(path.join(tmpdir(), "mpb-approve-rate-"));
	t.after(() => rmSync(stateDir, { recursive: true, force: true }));
	const box = new ApprovalGate({
		stateDir,
		isAllowed: () => true,
		execute: async (c) => `out:${c}`,
		push: async (_k, text) => { pushes.push(text); },
		telemetry: new ApprovalStats({ stateDir, cardRatePerMin: 1 }),
	});
	t.after(() => box.close());
	for (let i = 0; i < 5; i++) await box.request(meta, `job ${i}`);
	assert.equal(pushes.length, 1, "同一窗口只立即推送第一张卡");
	t.mock.timers.tick(59_999);
	assert.equal(pushes.length, 1, "未超过每分钟的配置上限");
	t.mock.timers.tick(1);
	assert.equal(pushes.length, 2, "下个窗口只发送一张汇总");
	assert.match(pushes[1]!, /出卡频率过高/);
	assert.match(pushes[1]!, /job 4/);
});

test("命令审批保留引号内空格和行边界", async (t) => {
	const { box, calls } = gate(t);
	const command = "printf '%s' 'a  b'\nprintf '%s' done";
	await box.request(meta, command);
	await box.handleText(meta, "/approve 1");
	assert.deepEqual(calls, [command]);
});

test("同步审批在关闭后保留编号及请求", async (t) => {
	const first = gate(t);
	const waiting = first.box.requestAndWait(meta, "pending command");
	await drain();
	await first.box.close();
	assert.equal((await waiting).status, "aborted");
	const restored = gate(t, { stateDir: first.stateDir });
	assert.deepEqual(restored.box.restorePersisted().restored, [{ chatKey: meta.chatKey, seq: 1, command: "pending command" }]);
});

test("并发请求在发卡前原子获取同步等待名额", { timeout: 2500 }, async (t) => {
	const { box } = gate(t, { waitLimit: 1 });
	const first = box.requestAndWait(meta, "command one");
	const second = box.requestAndWait(meta, "command two");
	await drain();
	await box.handleText(meta, "/approve 1");
	assert.equal((await first).status, "approved");
	assert.equal((await second).status, "fallback");
});

test("执行上下文失效时不会留下长期放行", async (t) => {
	const stateDir = mkdtempSync(path.join(tmpdir(), "mpb-denied-snapshot-"));
	t.after(() => rmSync(stateDir, { recursive: true, force: true }));
	const box = new ApprovalGate({
		stateDir,
		isAllowed: () => true,
		execute: async () => { assert.fail("上下文失效时不能执行"); },
		validateCodingBackend: () => "后端发生变化",
	});
	const snapshot = { workspaceRoot: stateDir, cwd: stateDir, backend: "local", timeoutMs: 1000 };
	await box.request(meta, "fixture-command", { snapshot });
	assert.match(await box.handleText(meta, "/approve always 1") ?? "", /未授权/);
	assert.match(await box.request(meta, "fixture-command", { snapshot }) ?? "", /需.*确认/);
});

test("撤销在异步后端复核期间生效，未落长期授权", async (t) => {
	const stateDir = mkdtempSync(path.join(tmpdir(), "mpb-cancel-snapshot-"));
	t.after(() => rmSync(stateDir, { recursive: true, force: true }));
	let release!: () => void;
	const validating = new Promise<void>((resolve) => { release = resolve; });
	const box = new ApprovalGate({
		stateDir,
		isAllowed: () => true,
		execute: async () => assert.fail("已撤销的审批不应执行"),
		validateCodingBackend: async () => { await validating; return undefined; },
	});
	const snapshot = { workspaceRoot: stateDir, cwd: stateDir, backend: "wsl", timeoutMs: 1000 };
	await box.request(meta, "fixture command", { snapshot });
	const approving = box.handleText(meta, "/approve 1 always");
	assert.match(await box.handleText(meta, "/deny 1") ?? "", /已取消/);
	release();
	await approving;
	assert.match(await box.request(meta, "fixture command", { snapshot }) ?? "", /需.*确认/);
});

test("Claude 权限等待只授权原引擎，拒绝意见直达等待器，裸授权与批量策略隔离", async (t) => {
	const { box, calls, outcomes } = gate(t, { push: () => {} });
	const waiting = box.requestAndWait(meta, "npm test 2>&1 | tail -n 20", { authorizationOnly: true });
	await drain();
	assert.match((await box.handleText(meta, "/approve all"))!, /没有可批量/);
	assert.match((await box.handleText(meta, "2"))!, /仅支持本次/);
	assert.match((await box.handleText(meta, "1"))!, /已授权/);
	assert.deepEqual(await waiting, { status: "granted" });
	assert.equal(calls.length, 0);
	const denied = box.requestAndWait(meta, "npm test", { authorizationOnly: true });
	await drain();
	await box.handleText(meta, "0 改用 --dry-run");
	assert.deepEqual(await denied, { status: "denied", reason: "改用 --dry-run" });
	assert.equal(outcomes.length, 0);
	await box.request(meta, "demo");
	await box.handleText(meta, "/deny 3 先解释一下");
	assert.equal(outcomes[0]?.denyReason, "先解释一下");
});

test("受管操作显式短编号只执行一次", async (t) => {
	const { box } = gate(t);
	let count = 0;
	await box.request(meta, "demo", { kind: "managed", executeManaged: async () => { count++; return "done"; } });
	await box.handleText(meta, "1");
	await box.handleText(meta, "/approve all");
	assert.equal(count, 0);
	await box.handleText(meta, "/approve 1");
	await box.handleText(meta, "/approve 1");
	assert.equal(count, 1);
});
