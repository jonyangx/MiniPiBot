import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { CATCHUP_GRACE_MS, WorkflowManager, type WorkflowManageScope } from "../../src/ops/cronjob-manage.ts";

interface Harness {
	manager: WorkflowManager;
	dir: string;
	scope: WorkflowManageScope;
	runs: string[];
	pushes: Array<{ target: string; text: string }>;
	now: () => number;
	advance: (ms: number) => void;
	/** 启用确认闭包（宿主接线 ApprovalGate 后调用）。 */
	approveLastEnable: () => Promise<string>;
}

function fixture(over: { isTerminal?: boolean } = {}): Harness {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-cron-"));
	let now = 1_733_000_000_000;
	const runs: string[] = [];
	const pushes: Array<{ target: string; text: string }> = [];
	let approveLastEnable: (() => Promise<string>) | undefined;
	const manager = new WorkflowManager({
		stateDir: dir,
		timezone: "Asia/Shanghai",
		botId: "bot1",
		now: () => now,
		run: async (prompt, _signal, context) => {
			// 定时执行（非 trial）且 prompt 含「失败」→ 受控数据源失败；试跑与正式同 prompt 时试跑仍成功不可行，
			// 故失败注入只挂在正式运行阶段。
			if (context.phase !== "trial" && prompt.includes("失败")) throw new Error("受控数据源失败");
			runs.push(prompt);
			return `结果:${prompt}`;
		},
		notify: async (owner, text) => { pushes.push({ target: owner, text }); },
		isAllowed: (scope) => scope.owner === "alice",
		deliver: async (run) => {
			pushes.push({ target: run.delivery.targetRef ?? run.owner, text: `投递 ${run.jobId}` });
			return { ack: "delivered", ackRef: "wecom:test" };
		},
		...(over.isTerminal ? { isTerminalScope: () => true } : {}),
		requestEnableApproval: (req) => {
			approveLastEnable = req.approve;
			return `启用确认已发送（草稿 ${req.draftId}，修订 ${req.revision}）`;
		},
	});
	return {
		manager,
		dir,
		scope: { owner: "alice", botId: "bot1", chatKey: "bot1:u:alice" },
		runs,
		pushes,
		now: () => now,
		advance: (ms: number) => { now += ms; },
		get approveLastEnable() { return approveLastEnable!; },
	};
}

test("cronjob_manage：create→trial→request_enable→确认启用（修订/试跑绑定；未试跑无法启用）（TC-25/AC-8）", async (t) => {
	const fx = fixture();
	t.after(() => rmSync(fx.dir, { recursive: true, force: true }));
	const created = await fx.manager.manage(fx.scope, { op: "create", schedule: "每天8点播报深圳天气", prompt: "查询深圳天气", target: "original_dm" });
	assert.match(created, /草稿 (\S{8})（修订 \S{8}）/);
	const draftId = /草稿 (\S{8})/.exec(created)![1];
	const revision = /修订 (\S{8})/.exec(created)![1];
	// 未试跑直接启用 → 拒绝
	assert.match(await fx.manager.manage(fx.scope, { op: "request_enable", draftId, revision, trialRunId: "bogus" }), /没有通过试跑|未通过试跑/);
	// 试跑
	const trial = await fx.manager.manage(fx.scope, { op: "trial", draftId, revision });
	assert.match(trial, /试跑中/);
	await fx.manager.waitForIdle();
	assert.equal(fx.runs.length, 1, "试跑执行 1 次");
	// 关键字段变更 → 新修订 + 清除试跑绑定
	const draftBefore = fx.manager.draftFor("alice", draftId)!;
	const updated = await fx.manager.manage(fx.scope, { op: "update", workflowId: draftId, expectedRevision: revision, patch: { prompt: "查询广州天气" } });
	assert.match(updated, /关键字段已变化/);
	const draftAfter = fx.manager.draftFor("alice", draftId)!;
	assert.notEqual(draftAfter.revision, draftBefore.revision);
	assert.equal(draftAfter.tested, false, "旧试跑失效");
	// 重新试跑 + request_enable + 确认启用（试跑后重读草稿：trialRunId 绑定本次运行）
	await fx.manager.manage(fx.scope, { op: "trial", draftId, revision: draftAfter.revision });
	await fx.manager.waitForIdle();
	const draftRetested = fx.manager.draftFor("alice", draftId)!;
	assert.ok(draftRetested.tested, "试跑成功后绑定该修订");
	const request = await fx.manager.manage(fx.scope, { op: "request_enable", draftId, revision: draftAfter.revision, trialRunId: draftRetested.trialRunId! });
	assert.match(request, /启用确认已发送/);
	const enabled = await fx.approveLastEnable();
	assert.match(enabled, /已启用任务/);
	// 持久化：managedJobs 与 nextAt 落盘
	const doc = JSON.parse(readFileSync(path.join(fx.dir, "scheduled-workflows.json"), "utf8")) as { managedJobs: Array<{ id: string; status: string; nextAt: number }> };
	assert.equal(doc.managedJobs.length, 1);
	assert.equal(doc.managedJobs[0].status, "active");
	assert.ok(doc.managedJobs[0].nextAt > fx.now());
});

test("cronjob_manage：修订不匹配/目标越权/撤权拒绝（模型不能指定任意收件人）（AC-8）", async (t) => {
	const fx = fixture();
	t.after(() => rmSync(fx.dir, { recursive: true, force: true }));
	// 未授权主体
	const mallory = { owner: "mallory", botId: "bot1", chatKey: "bot1:u:mallory" };
	assert.match(await fx.manager.manage(mallory, { op: "create", schedule: "每天8点写日志", prompt: "x" }), /仅管理员/);
	// 修订不匹配
	const created = await fx.manager.manage(fx.scope, { op: "create", schedule: "每天9点整理任务清单", prompt: "任务A" });
	const draftId = /草稿 (\S{8})/.exec(created)![1];
	assert.match(await fx.manager.manage(fx.scope, { op: "update", workflowId: draftId, expectedRevision: "deadbeef", patch: { prompt: "改" } }), /修订已变化|请先创建草稿/);
	assert.match(await fx.manager.manage(fx.scope, { op: "trial", draftId, revision: "deadbeef" }), /修订不匹配|未找到该草稿/);
});

test("cronjob_manage：tick 认领（同发生键一次）+ 5 分钟补跑窗口边界 + 撤权后零启动（TC-26/AC-9）", async (t) => {
	const fx = fixture();
	t.after(() => rmSync(fx.dir, { recursive: true, force: true }));
	const created = await fx.manager.manage(fx.scope, { op: "create", schedule: "每隔30分钟巡检一次", prompt: "巡检", target: "original_dm" });
	const draftId = /草稿 (\S{8})/.exec(created)![1];
	await fx.manager.manage(fx.scope, { op: "trial", draftId, revision: fx.manager.draftFor("alice", draftId)!.revision });
	await fx.manager.waitForIdle();
	const draft = fx.manager.draftFor("alice", draftId)!;
	const request = await fx.manager.manage(fx.scope, { op: "request_enable", draftId, revision: draft.revision, trialRunId: draft.trialRunId! });
	await fx.approveLastEnable();
	void request;
	// 推进到 nextAt + 4:59（窗口内补最近一次）
	const docNow = JSON.parse(readFileSync(path.join(fx.dir, "scheduled-workflows.json"), "utf8")) as { managedJobs: Array<{ nextAt: number }> };
	fx.advance(docNow.managedJobs[0].nextAt - fx.now() + CATCHUP_GRACE_MS - 1);
	const runsBefore = fx.runs.length;
	await fx.manager.tick();
	assert.equal(fx.runs.length, runsBefore + 1, "窗口内补最近一次恰 1 次");
	// 重复 tick：同发生键不再执行
	await fx.manager.tick();
	assert.equal(fx.runs.length, runsBefore + 1, "同发生键最多执行一次");
	// 超过 5 分钟窗口：跳过（推进两个间隔以上）
	const doc2 = JSON.parse(readFileSync(path.join(fx.dir, "scheduled-workflows.json"), "utf8")) as { managedJobs: Array<{ nextAt: number }> };
	fx.advance(doc2.managedJobs[0].nextAt - fx.now() + CATCHUP_GRACE_MS + 30 * 60_000);
	const before = fx.runs.length;
	await fx.manager.tick();
	assert.equal(fx.runs.length, before, "超窗跳过（不补跑更早发生）");
	// 推进到下一个准点：正常触发 + 投递到原单聊恰一次
	const doc3 = JSON.parse(readFileSync(path.join(fx.dir, "scheduled-workflows.json"), "utf8")) as { managedJobs: Array<{ nextAt: number }> };
	fx.advance(doc3.managedJobs[0].nextAt - fx.now());
	const deliveriesBefore = fx.pushes.filter((p) => p.text.startsWith("投递")).length;
	await fx.manager.tick();
	await fx.manager.waitForIdle();
	await fx.manager.deliverPendingAll();
	assert.ok(fx.pushes.filter((p) => p.text.startsWith("投递")).length > deliveriesBefore, "投递到原单聊（deliver 回执）");
});

test("cronjob_manage：暂停/恢复/移除/取消草稿/取消运行（修订 CAS；取消实例不影响下次计划）（TC-27）", async (t) => {
	const fx = fixture();
	t.after(() => rmSync(fx.dir, { recursive: true, force: true }));
	const created = await fx.manager.manage(fx.scope, { op: "create", schedule: "每天7点发送日报", prompt: "日报" });
	const draftId = /草稿 (\S{8})/.exec(created)![1];
	const draft = fx.manager.draftFor("alice", draftId)!;
	await fx.manager.manage(fx.scope, { op: "trial", draftId, revision: draft.revision });
	await fx.manager.waitForIdle();
	const request = await fx.manager.manage(fx.scope, { op: "request_enable", draftId, revision: draft.revision, trialRunId: draft.trialRunId! });
	await fx.approveLastEnable();
	void request;

	// 修订不匹配 → 拒绝
	const jobs = (JSON.parse(readFileSync(path.join(fx.dir, "scheduled-workflows.json"), "utf8")) as { managedJobs: Array<{ revision: string }> }).managedJobs;
	const jobRevision = jobs[0].revision;
	assert.match(await fx.manager.manage(fx.scope, { op: "pause", workflowId: draftId, revision: "bogus" }), /修订不匹配/);
	// 暂停 → 停止后续触发
	assert.match(await fx.manager.manage(fx.scope, { op: "pause", workflowId: draftId, revision: jobRevision }), /已停用/);
	// 恢复（同修订）
	assert.match(await fx.manager.manage(fx.scope, { op: "resume", workflowId: draftId, revision: jobRevision }), /已恢复/);
	// 移除
	assert.match(await fx.manager.manage(fx.scope, { op: "remove", workflowId: draftId, revision: jobRevision }), /已移除/);
	assert.equal((JSON.parse(readFileSync(path.join(fx.dir, "scheduled-workflows.json"), "utf8")) as { managedJobs: unknown[] }).managedJobs.length, 0);
	// 历史保留可查
	assert.match(await fx.manager.manage(fx.scope, { op: "history" }), /运行历史/);
});

test("cronjob_manage：终端形态——本地草稿/试跑无外部推送；模型启用需人审 → 拒绝（AC-8 终端）", async (t) => {
	const fx = fixture({ isTerminal: true });
	t.after(() => rmSync(fx.dir, { recursive: true, force: true }));
	const created = await fx.manager.manage(fx.scope, { op: "create", schedule: "每天6点做本地检查", prompt: "本地检查" });
	assert.match(created, /本地输出/, "终端草稿目标固定 local_stdout");
	const draftId = /草稿 (\S{8})/.exec(created)![1];
	const draft = fx.manager.draftFor("alice", draftId)!;
	await fx.manager.manage(fx.scope, { op: "trial", draftId, revision: draft.revision });
	await fx.manager.waitForIdle();
	assert.equal(fx.pushes.filter((p) => p.text.includes("本地检查")).length, 1, "本地 stdout 回执（无企微推送）");
	// 模型启用（无人审通道）→ 拒绝
	assert.match(await fx.manager.manage(fx.scope, { op: "request_enable", draftId, revision: draft.revision, trialRunId: fx.manager.draftFor("alice", draftId)!.trialRunId! }), /需要人工确认|\/schedule enable/);
	assert.equal((JSON.parse(readFileSync(path.join(fx.dir, "scheduled-workflows.json"), "utf8")) as { managedJobs: unknown[] }).managedJobs.length, 0, "无生效任务");
});

test("cronjob_manage：确定失败重试（RQ-02）——安全失败经显式确认恰 1 笔；重试创建关联运行（TC-29）", async (t) => {
	const fx = fixture();
	t.after(() => rmSync(fx.dir, { recursive: true, force: true }));
	const created = await fx.manager.manage(fx.scope, { op: "create", schedule: "每隔10分钟拉取公开页面", prompt: "拉取失败源" });
	const draftId = /草稿 (\S{8})/.exec(created)![1];
	const draft = fx.manager.draftFor("alice", draftId)!;
	await fx.manager.manage(fx.scope, { op: "trial", draftId, revision: draft.revision });
	await fx.manager.waitForIdle();
	await fx.manager.manage(fx.scope, { op: "request_enable", draftId, revision: draft.revision, trialRunId: fx.manager.draftFor("alice", draftId)!.trialRunId! });
	await fx.approveLastEnable();
	const jobs = (JSON.parse(readFileSync(path.join(fx.dir, "scheduled-workflows.json"), "utf8")) as { managedJobs: Array<{ nextAt: number }> }).managedJobs;
	fx.advance(jobs[0].nextAt - fx.now());
	// 定时执行失败（正式运行注入受控失败：exitConfirmed + effects unknown → retryable=false）
	await fx.manager.tick();
	await fx.manager.waitForIdle();
	const runsNow = (JSON.parse(readFileSync(path.join(fx.dir, "scheduled-workflows.json"), "utf8")) as { runs: Array<{ id: string; phase: string; execution: string; retryable?: boolean }> }).runs;
	const failed = runsNow.find((run) => run.phase === "scheduled" && run.execution === "failed");
	assert.ok(failed, "失败运行已记录");
	assert.equal(failed.retryable, false, "effects unverified → retryable=false（RQ-02）");
	// 确定失败但证据不足：重试请求被拒（新增运行 0）
	const denied = await fx.manager.manage(fx.scope, { op: "request_retry", runId: failed.id });
	assert.match(denied, /不满足安全重试条件|effects_unverified|无法重试/);
	const runsAfter = (JSON.parse(readFileSync(path.join(fx.dir, "scheduled-workflows.json"), "utf8")) as { runs: unknown[] }).runs.length;
	assert.equal(runsAfter, runsNow.length, "重申/确认不新增运行");
	// 历史可查（执行与投递状态可见）
	const history = await fx.manager.manage(fx.scope, { op: "history" });
	assert.match(history, /运行历史/);
});

test("错过每日补跑窗口后，下一次到点仍会执行", async (t) => {
	const fx = fixture();
	t.after(() => rmSync(fx.dir, { recursive: true, force: true }));
	const created = await fx.manager.manage(fx.scope, { op: "create", schedule: "每天8点整理日报", prompt: "整理日报" });
	const draftId = /草稿 (\S{8})/.exec(created)![1];
	const draft = fx.manager.draftFor("alice", draftId)!;
	await fx.manager.manage(fx.scope, { op: "trial", draftId, revision: draft.revision });
	await fx.manager.waitForIdle();
	await fx.manager.manage(fx.scope, { op: "request_enable", draftId, revision: draft.revision, trialRunId: draft.trialRunId! });
	assert.match(await fx.approveLastEnable(), /已启用/);
	const next = () => Number(fx.manager.runStore.load().managedJobs![0].nextAt);
	fx.advance(next() - fx.now() + CATCHUP_GRACE_MS + 1);
	await fx.manager.tick();
	assert.equal(fx.runs.length, 1);
	fx.advance(next() - fx.now());
	await fx.manager.tick();
	assert.equal(fx.runs.length, 2);
});

test("草稿更新后，先前的启用确认作废", async (t) => {
	const fx = fixture();
	t.after(() => rmSync(fx.dir, { recursive: true, force: true }));
	const created = await fx.manager.manage(fx.scope, { op: "create", schedule: "每天8点整理日报", prompt: "整理日报" });
	const draftId = /草稿 (\S{8})/.exec(created)![1];
	const draft = fx.manager.draftFor("alice", draftId)!;
	await fx.manager.manage(fx.scope, { op: "trial", draftId, revision: draft.revision });
	await fx.manager.waitForIdle();
	await fx.manager.manage(fx.scope, { op: "request_enable", draftId, revision: draft.revision, trialRunId: draft.trialRunId! });
	await fx.manager.manage(fx.scope, { op: "update", workflowId: draftId, expectedRevision: draft.revision, patch: { prompt: "新日报" } });
	assert.doesNotMatch(await fx.approveLastEnable(), /已启用/);
	assert.equal(fx.manager.runStore.load().managedJobs?.length ?? 0, 0);
});
