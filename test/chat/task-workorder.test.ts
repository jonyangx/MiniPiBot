import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { writeJsonAtomic } from "../../src/config/config-files.ts";
import { sanitizeId } from "../../src/config/config.ts";
import { CodingWorkspace } from "../../src/infra/workspaces.ts";
import { fakeConfig } from "../helpers.ts";
import { ApprovalGate } from "../../src/chat/approval.ts";
import { ChatRouter } from "../../src/chat/router.ts";
import {
	listWorkOrders,
	parseSkillSteps,
	phaseReport,
	TaskWorkOrders,
	type PhaseRunner,
	type WorkOrderRecord,
} from "../../src/chat/task-workorder.ts";
import { MountAuthority, loadSandboxConfig, type CodingSandbox } from "../../tools/coding-sandbox.ts";
import type { CommandContext } from "../../src/chat/commands.ts";

const KEY = "bot:u:admin1";
const META = { isGroup: false, fromUserid: "admin1" };

const SKILL_MD = [
	"---",
	"name: fake-review",
	"description: 评审",
	"---",
	"# 评审流程",
	"## Steps",
	"- [ ] 解析目标与范围",
	"- [ ] 逐模块评审",
	"- [x] 汇总报告写入 docs/",
	"",
	"正文补充说明。",
].join("\n");

/** 单测装配：fake sandbox（authority 真、bwrap 关）+ fake 委派 + 捕获推送/回注。 */
function harness(t: TestContext, opts: {
	runPhase?: PhaseRunner;
	lockRetry?: { delayMs: number; max: number };
	/** 跨实例共享 stateDir（重启语义测试：内存态丢失、盘上记录保留）。 */
	sharedState?: string;
} = {}) {
	const state = opts.sharedState ?? fs.mkdtempSync(path.join(os.tmpdir(), "mpb-workorder-"));
	if (!opts.sharedState) t.after(() => fs.rmSync(state, { recursive: true, force: true }));
	const config = fakeConfig(state);
	config.adminUserids = ["admin1"];
	fs.mkdirSync(path.join(state, "skills", "fake-review"), { recursive: true });
	fs.writeFileSync(path.join(state, "skills", "fake-review", "SKILL.md"), SKILL_MD);
	const target = fs.mkdtempSync(path.join(os.tmpdir(), "mpb-target-"));
	t.after(() => fs.rmSync(target, { recursive: true, force: true }));
	const sandbox: CodingSandbox = {
		active: false,
		reason: "单测 fake",
		authority: new MountAuthority({ stateDir: state, config: loadSandboxConfig(state) }),
		net: true,
	};
	const pushed: { chatKey: string; text: string }[] = [];
	const noted: { key: string; text: string }[] = [];
	const calls: Array<{ order: WorkOrderRecord; index: number; signal: AbortSignal }> = [];
	const router = new ChatRouter({
		ttlMs: 60_000, maxActiveSessions: 4, timeoutMs: 1_000,
		create: async () => { throw new Error("单测不经会话装配"); },
	});
	const originalNote = router.note.bind(router);
	router.note = (key: string, text: string) => { noted.push({ key, text }); originalNote(key, text); };
	t.after(() => router.disposeAll());
	const gate = new ApprovalGate({
		stateDir: state,
		isAllowed: (meta) => meta.fromUserid === "admin1",
		execute: async (c) => `ran:${c}`,
		executeTask: async (id) => workOrders.start(id),
		// serve 同款接线：/deny/超时/替换 → 未批准工作单转 cancelled。
		onOutcome: (event) => workOrders.handleApprovalOutcome(event),
	});
	let workOrders!: TaskWorkOrders;
	workOrders = new TaskWorkOrders({
		config,
		runtime: { modelRuntime: {} as never, model: {} as never },
		sandbox,
		approvalGate: gate,
		getRouter: () => router,
		push: async (chatKey, text) => { pushed.push({ chatKey, text }); },
		runPhase: opts.runPhase ?? (async (order, index, signal) => {
			calls.push({ order, index, signal });
			return { text: `阶段${index + 1}产物：写 docs/report-${index + 1}.md 并验证通过` };
		}),
		lockRetry: opts.lockRetry,
	});
	const ctx = (over: Partial<CommandContext> = {}): CommandContext => ({
		key: KEY, session: {} as never, isGroup: false, trust: "admin", fromUserid: "admin1",
		getSelectedModel: () => undefined, setSelectedModel: () => {}, currentModel: () => undefined, switchModel: async () => {},
		...over,
	} as CommandContext);
	return { state, config, target, sandbox, gate, workOrders, router, pushed, noted, calls, ctx };
}

/** 等待工作单到达终态（轮询盘上记录；编排是宿主后台循环）。 */
async function settle(config: ReturnType<typeof fakeConfig>, timeoutMs = 5_000): Promise<void> {
	const terminal = ["completed", "failed", "cancelled", "budget-exhausted", "paused"];
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const orders = listWorkOrders(config, KEY);
		if (orders.length && terminal.includes(orders[0]!.status)) return;
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
}

test("parseSkillSteps：Steps 节复选框解析；无 Steps 节回退单阶段；空正文空清单", () => {
	assert.deepEqual(parseSkillSteps(SKILL_MD), ["解析目标与范围", "逐模块评审", "汇总报告写入 docs/"]);
	assert.deepEqual(parseSkillSteps("---\nname: x\n---\n自由流程正文"), ["自由流程正文"]);
	assert.deepEqual(parseSkillSteps(""), []);
	// Steps 节到下一个标题为止；非复选框行忽略
	const mixed = "## Steps\n- [ ] 甲\n说明行忽略\n## 其他\n- [ ] 乙（不属于 Steps）";
	assert.deepEqual(parseSkillSteps(mixed), ["甲"]);
	// 已勾选/大写 X 均解析
	assert.deepEqual(parseSkillSteps("## Steps\n- [x] a\n- [X] b"), ["a", "b"]);
});

test("R1：/task run 出工作单卡（阶段清单+目标目录+预算+TTL 尾注）；/deny 无编排", async (t) => {
	const h = harness(t);
	const reply = await h.workOrders.command().execute(h.ctx(), `/task run --skill fake-review --target ${h.target}`);
	assert.match(reply, /需要你的确认/, "出的是工作单卡");
	assert.match(reply, /1\. 解析目标与范围/);
	assert.match(reply, /2\. 逐模块评审/);
	assert.match(reply, /3\. 汇总报告写入 docs\//);
	assert.match(reply, new RegExp(h.target.replaceAll("\\", "\\\\")), "目标目录在卡上");
	assert.match(reply, /3 × .* = .*/, "预算展示");
	assert.match(reply, /批准整单并开始执行：\/approve/);
	assert.match(reply, /秒内未回复将自动取消/, "TTL 尾注（ApprovalGate 追加）");
	assert.equal(h.calls.length, 0, "未批准不执行");
	// /deny：取消、无编排
	const deny = await h.gate.handleText({ ...META, chatKey: KEY }, "/deny");
	assert.match(deny ?? "", /已取消/);
	assert.equal(h.calls.length, 0);
	// 落盘记录：/deny 联动转 cancelled（未批准即终态，不可 resume）
	const onDisk = listWorkOrders(h.config, KEY);
	assert.equal(onDisk.length, 1);
	assert.equal(onDisk[0]!.status, "cancelled");
	assert.match(onDisk[0]!.reason!, /\/deny 取消/);
});

test("R1：/approve 批准整单 → 目标目录进入授权表 + 编排执行到完成", async (t) => {
	const h = harness(t);
	await h.workOrders.command().execute(h.ctx(), `/task run --skill fake-review --target ${h.target}`);
	const approve = await h.gate.handleText({ ...META, chatKey: KEY }, "/approve");
	assert.match(approve ?? "", /已批准，开始逐阶段执行/);
	assert.ok(h.sandbox.authority.isGranted(h.target, { chatKey: KEY, workspaceRoot: new CodingWorkspace(h.config, KEY).root() }), "目标目录进入沙箱授权表（rw）");
	// 编排完成（异步；等 in-flight 收尾）
	await h.workOrders.close();
	assert.equal(h.calls.length, 3, "三阶段全部委派");
	// 每阶段指令 + 前序摘要贯通
	assert.equal(h.calls[0]!.index, 0);
	assert.equal(h.calls[2]!.index, 2);
	// 推送：两阶段边界汇报 + 最终汇报
	assert.ok(h.pushed.some((p) => /阶段 1\/3/.test(p.text) && /阶段2产物|下一步：阶段 2/.test(p.text)), "阶段1汇报含下一步");
	assert.ok(h.pushed.some((p) => /阶段 2\/3/.test(p.text)), "阶段2汇报");
	assert.ok(h.pushed.some((p) => /工作单 .*已完成/.test(p.text) && /阶段：3\/3/.test(p.text)), "最终汇报");
	// 回注：模型上下文收到阶段汇报
	assert.ok(h.noted.some((n) => /【任务工作单阶段汇报】阶段 1\/3/.test(n.text)), "router.note 回注");
	assert.ok(h.noted.some((n) => /【任务工作单结局】.*已完成/.test(n.text)));
	// 状态落盘
	const done = listWorkOrders(h.config, KEY)[0]!;
	assert.equal(done.status, "completed");
	assert.equal(done.currentPhase, 3);
	assert.match(done.summaries[2]!, /写 docs\/report-3\.md/);
});

test("R3：/stop 中止在途阶段——abort 信号贯通、无后续阶段、推送中止汇报", async (t) => {
	let release: (() => void) | undefined;
	let phase1Started = false;
	const runPhase: PhaseRunner = async (_order, index, signal) => {
		if (index === 0) return { text: "阶段1产物" };
		phase1Started = true;
		await new Promise<void>((resolve) => {
			release = resolve;
			signal.addEventListener("abort", () => resolve(), { once: true });
		});
		return { text: "不该到这" };
	};
	const h = harness(t, { runPhase });
	await h.workOrders.command().execute(h.ctx(), `/task run --skill fake-review`);
	await h.gate.handleText({ ...META, chatKey: KEY }, "/approve");
	await new Promise((resolve) => setTimeout(resolve, 20));
	assert.ok(phase1Started, "阶段2在途");
	assert.ok(h.workOrders.stop(KEY), "/stop 命中工作单");
	release?.();
	await h.workOrders.close();
	assert.ok(h.calls.length <= 2, "中止后无新阶段委派");
	assert.ok(h.pushed.some((p) => /已取消/.test(p.text)), "中止汇报（终态）");
	const record = listWorkOrders(h.config, KEY)[0]!;
	assert.equal(record.status, "cancelled");
	assert.equal(record.currentPhase, 1, "只完成已settled的阶段");
});

test("R2：阶段失败默认终止——失败阶段标记、已完成阶段产物在最终汇报", async (t) => {
	const runs: number[] = [];
	const h = harness(t, {
		runPhase: async (_order, index) => {
			runs.push(index);
			return index === 1
				? { text: "委派失败文本", failed: true, reason: "委派超时" }
				: { text: `阶段${index + 1}产物` };
		},
	});
	await h.workOrders.command().execute(h.ctx(), `/task run --skill fake-review`);
	await h.gate.handleText({ ...META, chatKey: KEY }, "/approve");
	await h.workOrders.close();
	assert.deepEqual(runs, [0, 1], "失败后不再继续");
	const record = listWorkOrders(h.config, KEY)[0]!;
	assert.equal(record.status, "failed");
	assert.equal(record.failedPhase, 1);
	assert.match(record.reason!, /阶段 2 失败：委派超时/);
	assert.match(record.summaries[0]!, /阶段1产物/);
	const finalPush = h.pushed.find((p) => /阶段：1\/3/.test(p.text));
	assert.ok(finalPush, "最终汇报含已完成阶段产物");
});

test("R5：总预算耗尽终止并汇报", async (t) => {
	const h = harness(t, { runPhase: async (_o, i) => ({ text: `阶段${i + 1}产物` }) });
	await h.workOrders.command().execute(h.ctx(), `/task run --skill fake-review`);
	// 直接把盘上记录改为 paused 且预算已耗尽（重启时预算耗尽语义），经 /task resume 拉起。
	const record = listWorkOrders(h.config, KEY)[0]!;
	record.status = "paused";
	record.spentMs = record.budgetMs;
	fs.mkdirSync(path.join(h.state, "tasks"), { recursive: true });
	fs.writeFileSync(path.join(h.state, "tasks", `${record.id}.json`), JSON.stringify(record));
	const reply = await h.workOrders.command().execute(h.ctx(), "/task resume");
	assert.match(reply, /继续工作单|已批准/);
	await h.workOrders.close();
	const after = listWorkOrders(h.config, KEY)[0]!;
	assert.equal(after.status, "budget-exhausted");
	assert.match(after.reason!, /预算.*已耗尽/);
	assert.equal(after.currentPhase, 0, "未执行任何阶段");
	assert.ok(h.pushed.some((p) => /预算耗尽/.test(p.text)), "预算耗尽汇报");
});

test("R5：重叠 /task run 被拒（单 chatKey 一个活动工作单）", async (t) => {
	const h = harness(t, {
		runPhase: (_o, _i, signal) => new Promise((resolve) => {
			signal.addEventListener("abort", () => resolve({ text: "已停止", failed: true, reason: "abort" }), { once: true });
		}) as never,
	});
	await h.workOrders.command().execute(h.ctx(), `/task run --skill fake-review`);
	await h.gate.handleText({ ...META, chatKey: KEY }, "/approve");
	await new Promise((resolve) => setTimeout(resolve, 20));
	const reply = await h.workOrders.command().execute(h.ctx(), `/task run --skill fake-review`);
	assert.match(reply, /已有未完成工作单/);
	assert.match(reply, /\/task status/);
	await h.workOrders.close();
});

test("R5：工作区锁忙 → 等待重试 → 仍忙转 paused（可 /task resume）", async (t) => {
	let busyTimes = 0;
	const h = harness(t, {
		runPhase: async (_order, index) => {
			if (index === 0 && busyTimes < 1) { busyTimes++; throw new Error("工作区已有任务运行，请稍后重试。"); }
			return { text: `阶段${index + 1}产物` };
		},
		lockRetry: { delayMs: 5, max: 1 },
	});
	await h.workOrders.command().execute(h.ctx(), `/task run --skill fake-review`);
	await h.gate.handleText({ ...META, chatKey: KEY }, "/approve");
	await settle(h.config);
	await h.workOrders.close();
	assert.equal(busyTimes, 1, "锁忙一次后重试成功");
	const record = listWorkOrders(h.config, KEY)[0]!;
	assert.equal(record.status, "completed");
	// 持续锁忙 → paused
	const h2 = harness(t, {
		runPhase: async () => { throw new Error("工作区已有任务运行，请稍后重试。"); },
		lockRetry: { delayMs: 1, max: 1 },
	});
	await h2.workOrders.command().execute(h2.ctx(), `/task run --skill fake-review`);
	await h2.gate.handleText({ ...META, chatKey: KEY }, "/approve");
	await settle(h2.config);
	await h2.workOrders.close();
	const paused = listWorkOrders(h2.config, KEY)[0]!;
	assert.equal(paused.status, "paused");
	assert.match(paused.reason!, /工作区被其他编码任务占用/);
});

test("R4：resume 断点续跑（已完成阶段不重跑）；/task list/status 展示状态", async (t) => {
	// 第一实例：跑到第二阶段失败
	const phaseRunnerLog: string[] = [];
	const h = harness(t, {
		runPhase: async (_order, index) => {
			phaseRunnerLog.push(`inst1:${index}`);
			return index === 1 ? { text: "失败", failed: true, reason: "断点前失败" } : { text: `阶段${index + 1}产物` };
		},
	});
	await h.workOrders.command().execute(h.ctx(), `/task run --skill fake-review --target ${h.target}`);
	await h.gate.handleText({ ...META, chatKey: KEY }, "/approve");
	await h.workOrders.close();
	assert.equal(listWorkOrders(h.config, KEY)[0]!.status, "failed");

	// 第二实例（重启语义：内存态丢失，仅盘上记录）——/task list 可见；共享 stateDir。
	const h2 = harness(t, {
		sharedState: h.state,
		runPhase: async (_order, index) => {
			phaseRunnerLog.push(`inst2:${index}`);
			return { text: `阶段${index + 1}产物` };
		},
	});
	const listReply = await h2.workOrders.command().execute(h2.ctx(), "/task list");
	assert.match(listReply, /失败/, "重启后 /task list 显示盘上状态");
	const statusReply = await h2.workOrders.command().execute(h2.ctx(), "/task status");
	assert.match(statusReply, /阶段 1\/3|Phase:.*1\/3/, "断点在阶段 2");
	// resume：从阶段 2（index 1）继续
	const resumeReply = await h2.workOrders.command().execute(h2.ctx(), "/task resume");
	assert.match(resumeReply, /继续工作单/);
	await h2.workOrders.close();
	assert.deepEqual(phaseRunnerLog.filter((entry) => entry.startsWith("inst2:")), ["inst2:1", "inst2:2"], "已完成阶段不重跑");
	const final = listWorkOrders(h2.config, KEY)[0]!;
	assert.equal(final.status, "completed");
	assert.match(final.summaries[0]!, /阶段1产物/, "盘上恢复的已完成摘要保留");
});

test("R1 边界：群聊/非管理员拒绝；未安装 skill 报错；目标目录校验 fail-closed", async (t) => {
	const h = harness(t);
	assert.match(await h.workOrders.command().execute(h.ctx({ isGroup: true, trust: "none" }), "/task run --skill fake-review"), /仅在单聊/);
	assert.match(await h.workOrders.command().execute(h.ctx({ trust: "none" }), "/task run --skill fake-review"), /仅管理员/);
	assert.match(await h.workOrders.command().execute(h.ctx(), "/task run --skill nosuch"), /未找到 skill/);
	assert.match(await h.workOrders.command().execute(h.ctx(), `/task run --skill fake-review --target ${path.join(h.state, "no-such-dir")}`), /目标目录不可用/);
	// stateDir 本身在黑名单（挂载目标 fail-closed 拒绝，不出卡）
	assert.match(await h.workOrders.command().execute(h.ctx(), `/task run --skill fake-review --target ${h.state}`), /目标目录不可用|黑名单/);
});

test("工作单批准的 session 作用域变体被拒绝且 pending 保留（一次性语义）", async (t) => {
	const h = harness(t);
	await h.workOrders.command().execute(h.ctx(), `/task run --skill fake-review`);
	const scopeReply = await h.gate.handleText({ ...META, chatKey: KEY }, "/approve session");
	assert.match(scopeReply ?? "", /一次性计划批准/);
	// pending 仍在：后续 plain /approve 可批准
	const approve = await h.gate.handleText({ ...META, chatKey: KEY }, "/approve");
	assert.match(approve ?? "", /已批准/);
	await h.workOrders.close();
	assert.equal(listWorkOrders(h.config, KEY)[0]!.status, "completed");
});

test("phaseReport 文案：完成+产物+下一步（最后阶段交代收尾）", () => {
	const order: WorkOrderRecord = {
		id: "x-001", chatKey: KEY, owner: "admin1", skill: "fake-review",
		phases: [{ instruction: "甲" }, { instruction: "乙" }],
		status: "running", currentPhase: 1, summaries: ["产物甲", ""],
		budgetMs: 1000, spentMs: 0, createdAt: 0, updatedAt: 0,
	};
	assert.match(phaseReport(order, 0), /阶段 1\/2「甲」完成/);
	assert.match(phaseReport(order, 0), /下一步：阶段 2「乙」/);
});

test("listWorkOrders：createdAt 同毫秒时按 id 序号降序，最新单稳定在首位", async (t: TestContext) => {
	const h = harness(t);
	// 直接落盘三份同 createdAt 记录验证排序（不经审批门以避开单会话活动单限制）。
	const now = 1_700_000_000_000;
	for (const seq of [1, 2, 3]) {
		const order = { id: `${sanitizeId(KEY)}-${String(seq).padStart(3, "0")}`, chatKey: KEY, owner: "admin1", skill: "fake-review",
			phases: [{ instruction: "x" }], status: "cancelled", currentPhase: 0, summaries: [""], budgetMs: 1, spentMs: 0,
			createdAt: now, updatedAt: now } as WorkOrderRecord;
		writeJsonAtomic(path.join(h.config.stateDir, "tasks", `${order.id}.json`), order);
	}
	assert.equal(listWorkOrders(h.config, KEY)[0]!.id, `${sanitizeId(KEY)}-003`);
});

test("持久化限额：每 chatKey 保留最近 10 份", async (t) => {
	const h = harness(t, {
		runPhase: async () => { throw new Error("boom"); },
		lockRetry: { delayMs: 1, max: 0 },
	});
	for (let i = 0; i < 12; i++) {
		const reply = await h.workOrders.command().execute(h.ctx(), `/task run --skill fake-review`);
		assert.match(reply, /需要你的确认|失败/, `第 ${i + 1} 单出卡或失败`);
		const record = listWorkOrders(h.config, KEY)[0]!;
		if (record.status === "pending-approval") {
			await h.gate.handleText({ ...META, chatKey: KEY }, "/deny");
		}
	}
	assert.equal(listWorkOrders(h.config, KEY).length, 10, "磁盘只留最近 10 份");
});

test("close：中止在途编排并等待收尾（终态落盘）", async (t) => {
	const h = harness(t, {
		runPhase: (_order, _index, signal) => new Promise((resolve) => {
			signal.addEventListener("abort", () => resolve({ text: "已停止", failed: true, reason: "abort" }), { once: true });
		}),
	});
	await h.workOrders.command().execute(h.ctx(), `/task run --skill fake-review`);
	await h.gate.handleText({ ...META, chatKey: KEY }, "/approve");
	await new Promise((resolve) => setTimeout(resolve, 20));
	await h.workOrders.close();
	const record = listWorkOrders(h.config, KEY)[0]!;
	assert.ok(["cancelled", "failed"].includes(record.status), "在途编排被中止收尾");
});

test("R6：/status Tasks 行与 /task status 展示进度", async (t) => {
	const h = harness(t);
	assert.match(h.workOrders.statusLine(), /无进行中工作单/);
	await h.workOrders.command().execute(h.ctx(), `/task run --skill fake-review --target ${h.target}`);
	assert.match(h.workOrders.statusLine(), /1 个进行中工作单/);
	const status = await h.workOrders.command().execute(h.ctx(), "/task status");
	assert.match(status, /待批准/);
	assert.match(status, new RegExp(h.target.replaceAll("\\", "\\\\")));
	await h.gate.handleText({ ...META, chatKey: KEY }, "/approve");
	await h.workOrders.close();
	const status2 = await h.workOrders.command().execute(h.ctx(), "/task status");
	assert.match(status2, /已完成/);
});

/* ---------------- BRD-051 R4：动态检查点工作单（Plan-to-WorkOrder） ---------------- */

test("R4 动态工作单：startPlanRequest 出卡（来源=动态计划+检查点标记）；校验 fail-closed；重叠拒", async (t) => {
	const h = harness(t);
	// fail-closed 校验：空 goal / 空 stages / 超 10 阶段 / 空指令
	assert.match(await h.workOrders.startPlanRequest(KEY, "admin1", { goal: "  ", stages: [{ instruction: "x" }] }), /需要目标/);
	assert.match(await h.workOrders.startPlanRequest(KEY, "admin1", { goal: "g", stages: [] }), /至少需要 1 个阶段/);
	const eleven = Array.from({ length: 11 }, () => ({ instruction: "步" }));
	assert.match(await h.workOrders.startPlanRequest(KEY, "admin1", { goal: "g", stages: eleven }), /阶段上限 10/);
	assert.match(await h.workOrders.startPlanRequest(KEY, "admin1", { goal: "g", stages: [{ instruction: "  " }] }), /指令不能为空/);
	assert.equal(h.calls.length, 0, "校验失败零委派");
	// 正常出卡：来源=动态计划 + 检查点标记行
	const reply = await h.workOrders.startPlanRequest(KEY, "admin1", {
		goal: "重构登录模块",
		stages: [{ instruction: "梳理现状并写方案" }, { instruction: "实施重构", humanCheckpoint: true }, { instruction: "回归验证" }],
	});
	assert.match(reply, /需要你的确认/, "整单审批卡（D4 拍板保留）");
	const onDisk = listWorkOrders(h.config, KEY)[0]!;
	assert.equal(onDisk.status, "pending-approval");
	assert.equal(onDisk.source?.kind, "plan");
	assert.match(onDisk.source?.goal ?? "", /重构登录模块/);
	assert.equal(onDisk.skill, undefined, "动态单无 skill 字段");
	assert.equal(onDisk.phases[1]!.humanCheckpoint, true);
	assert.match(reply, /来源：动态计划「重构登录模块」/, "卡头来源行");
	assert.match(reply, /完成后暂停等确认/, "卡上检查点标记");
	assert.match(reply, /1 个阶段标记了人工检查点/, "检查点提示块");
	assert.equal(h.calls.length, 0, "未批准不执行");
	// 重叠拒：已有未完成工作单时再发起 → 指引 resume/cancel
	const second = await h.workOrders.startPlanRequest(KEY, "admin1", { goal: "另一个", stages: [{ instruction: "x" }] });
	assert.match(second, /已有未完成工作单/);
	assert.match(second, /\/task resume 或 \/task cancel/);
	await h.gate.handleText({ ...META, chatKey: KEY }, "/deny");
});

test("R4 动态工作单：末阶段检查点——批准→全部阶段完成自动暂停（结算前确认）→resume 即结算不重跑", async (t) => {
	const runs: number[] = [];
	const h = harness(t, {
		runPhase: async (_order, index) => {
			runs.push(index);
			return { text: `阶段${index + 1}产物：写 report-${index + 1}.md` };
		},
	});
	const reply = await h.workOrders.startPlanRequest(KEY, "admin1", {
		goal: "末阶段检查点任务",
		stages: [{ instruction: "阶段一实施" }, { instruction: "阶段二收尾", humanCheckpoint: true }],
	});
	assert.match(reply, /需要你的确认/);
	const approve = await h.gate.handleText({ ...META, chatKey: KEY }, "/approve");
	assert.match(approve ?? "", /已批准，开始逐阶段执行/);
	await settle(h.config); // 检查点暂停（paused 在终态集合内）
	await h.workOrders.close(); // 排空在途编排 = 排空推送
	const paused = listWorkOrders(h.config, KEY)[0]!;
	assert.equal(paused.status, "paused");
	assert.equal(paused.currentPhase, 2, "末阶段已完成但未结算 completed");
	assert.match(paused.reason!, /人工检查点/);
	assert.deepEqual(runs, [0, 1], "全部阶段已执行，停在结算前");
	// 推送恰一次 checkpointReport；finally 不重复推 finalReport（无「各阶段产物」形态）
	const checkpoints = h.pushed.filter((p) => /人工检查点 · 阶段 2\/2/.test(p.text));
	assert.equal(checkpoints.length, 1, "checkpointReport 恰一推");
	assert.match(checkpoints[0]!.text, /本阶段结论：.*阶段2产物/);
	assert.match(checkpoints[0]!.text, /工作区变更：/);
	assert.match(checkpoints[0]!.text, /\/task resume 结算工作单/, "最后阶段收尾指引");
	assert.ok(!h.pushed.some((p) => /各阶段产物/.test(p.text)), "检查点暂停不重复推 finalReport");
	// 模型回注：检查点暂停通知
	assert.ok(h.noted.some((n) => /【任务工作单·人工检查点】阶段 2 完成/.test(n.text)), "router.note 检查点通知");
	// /task resume 结算（不重跑任何阶段）→ completed；结算同步完成时回执回落 start() 形态
	const resumeReply = await h.workOrders.command().execute(h.ctx(), "/task resume");
	assert.match(resumeReply, /继续工作单|已批准，开始逐阶段执行/);
	await h.workOrders.close();
	const done = listWorkOrders(h.config, KEY)[0]!;
	assert.equal(done.status, "completed");
	assert.equal(done.currentPhase, 2);
	assert.deepEqual(runs, [0, 1], "resume 结算不重跑阶段");
	assert.ok(h.pushed.some((p) => /工作单 .*已完成/.test(p.text) && /阶段：2\/2/.test(p.text)), "最终汇报 completed");
});

test("R4 动态工作单：重启后从盘上记录 resume（共享 stateDir 新实例续跑）", async (t) => {
	const phaseLog: string[] = [];
	const h = harness(t, {
		runPhase: async (_order, index) => {
			phaseLog.push(`inst1:${index}`);
			return { text: `阶段${index + 1}产物` };
		},
	});
	await h.workOrders.startPlanRequest(KEY, "admin1", {
		goal: "跨重启任务",
		stages: [{ instruction: "一", humanCheckpoint: true }, { instruction: "二" }, { instruction: "三" }],
	});
	await h.gate.handleText({ ...META, chatKey: KEY }, "/approve");
	await settle(h.config);
	await h.workOrders.close(); // 排空推送
	assert.equal(listWorkOrders(h.config, KEY)[0]!.status, "paused");
	assert.deepEqual(phaseLog, ["inst1:0"]);
	// 中间阶段检查点推送形态：结论 + 续跑指引（下一阶段）
	const checkpoint = h.pushed.find((p) => /人工检查点 · 阶段 1\/3/.test(p.text));
	assert.ok(checkpoint, "checkpointReport 恰一推");
	assert.match(checkpoint.text, /回复 \/task resume 继续下一阶段（2\/3/);
	// 重启语义：新实例（内存态丢失、盘上记录保留）
	const h2 = harness(t, {
		sharedState: h.state,
		runPhase: async (_order, index) => {
			phaseLog.push(`inst2:${index}`);
			return { text: `阶段${index + 1}产物` };
		},
	});
	const resumeReply = await h2.workOrders.command().execute(h2.ctx(), "/task resume");
	assert.match(resumeReply, /继续工作单/);
	await h2.workOrders.close();
	assert.deepEqual(phaseLog.filter((entry) => entry.startsWith("inst2:")), ["inst2:1", "inst2:2"], "检查点阶段不重跑");
	const final = listWorkOrders(h2.config, KEY)[0]!;
	assert.equal(final.status, "completed");
	assert.match(final.summaries[0]!, /阶段1产物/, "盘上恢复的摘要保留");
});
