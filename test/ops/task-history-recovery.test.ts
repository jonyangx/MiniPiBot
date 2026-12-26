/**
 * BRD-049/053 任务历史联合验证（docs/todos.md P0-3 第 3 条）：
 * 场景 A「运行中退出 → 重启 → 查询 → 人工核对或续跑」+ 场景 B「终态落盘 → 推送失败 → 主动查收」
 * 及逐条边界（分页/记录损坏/跨目录恢复/重复终态/关闭推送/撤权跨主体）。
 *
 * 装配序照抄 serve.ts:418-457（组件层手工复刻——测试不起 serveMain 先例）：
 * notify 构造器翻 sending→unconfirmed、job「执行中」→进程中断 → coding/shell startTracking →
 * workflow recoverOnStart。「运行中退出」= 直接丢弃实例（record/settle 同步落盘，无 flush 依赖）。
 *
 * 已知现状缺口（如实断言，非测试错误）：full coding 恢复→人工核对后 finish(completed) 时，
 * 历史里的旧「进程中断」行不会翻新——serve.ts onFinish 仅在 failed 分支记录历史（待办缺口）。
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { fakeConfig } from "../helpers.ts";
import { TaskNotify } from "../../src/ops/task-notify.ts";
import { CodingTaskStore } from "../../src/chat/coding-task-store.ts";
import { ShellTaskStore, type ShellTaskRecord } from "../../src/chat/shell-task.ts";
import { WorkflowRunStore } from "../../src/ops/workflow-runs.ts";
import { renderTasksDomain } from "../../src/ops/tasks-status.ts";
import { resumeCodingTask, type PiCodingAgentDeps } from "../../src/chat/coding-agent.ts";

const chatKey = "bot:u:alice";

/** 每用例独立 stateDir（绝不指真实 ~/.minipibot——helpers 守卫兜底）。 */
function fixture(t: TestContext) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mpb-thr-"));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	return fakeConfig(dir);
}

/** 非 git 工作区（gitHeadOf 返回 undefined，续跑核账不会起模型）。 */
function wsFixture(t: TestContext): string {
	const ws = fs.mkdtempSync(path.join(os.tmpdir(), "mpb-thr-ws-"));
	t.after(() => fs.rmSync(ws, { recursive: true, force: true }));
	return ws;
}

function readRows(stateDir: string): Array<{ id: string; delivery?: string; at?: number }> {
	return (JSON.parse(fs.readFileSync(path.join(stateDir, "task-history.json"), "utf8")) as { rows: Array<{ id: string; delivery?: string; at?: number }> }).rows;
}

function shellRecord(id: string, status: "running" | "awaiting_approval"): ShellTaskRecord {
	return {
		schema: 1, id, chatKey, goal: "诊断磁盘", kind: "diagnosis",
		createdAt: Date.now(), updatedAt: Date.now(),
		steps: [{ id: "one", kind: "command", content: "df -h", dependsOn: [], status, attempts: [] }],
	};
}

test("场景 A：运行中退出→重启→查询→人工核对或续跑（编码/shell/job/workflow 四形态并存一次恢复）", async t => {
	const config = fixture(t); // task.notifyEnabled 缺省 false
	const ws = wsFixture(t);
	const notify1 = new TaskNotify({ config });
	const coding1 = new CodingTaskStore({ config });
	const full = await coding1.create({ chatKey, owner: "alice", goal: "重构存储模块", workspaceRoot: ws });
	const lite = await coding1.create({ chatKey, owner: "alice", goal: "外部引擎跑基准", workspaceRoot: ws, trackMode: "lite", engine: "claude" });
	const shell1 = new ShellTaskStore(config.stateDir);
	const runningShell = shellRecord(shell1.newId(), "running");
	const waitingShell = shellRecord(shell1.newId(), "awaiting_approval");
	shell1.save(runningShell);
	shell1.save(waitingShell);
	notify1.history.record(chatKey, { id: "job_9", domain: "job", label: "作业 job_9", failed: false, result: "执行中" });
	// workflow：j1 执行中崩溃形态；j2 终态已结算、投递认领（sending）后崩溃形态
	const wfFile = path.join(config.stateDir, "scheduled-workflows.json");
	const runs1 = new WorkflowRunStore({ file: wfFile });
	const j1 = runs1.claimOccurrence({ jobId: "wf-a", owner: "alice", botId: "bot", occurrence: 1, nextAt: Date.now() + 3_600_000 });
	assert.ok(j1.committed && j1.run, "j1 认领");
	assert.ok(runs1.setExecution(j1.run!.id, "running").committed, "j1 running");
	const j2 = runs1.claimOccurrence({ jobId: "wf-b", owner: "alice", botId: "bot", occurrence: 1, nextAt: Date.now() + 3_600_000 });
	assert.ok(j2.committed && j2.run, "j2 认领");
	assert.ok(runs1.settleRunWithDelivery({ runId: j2.run!.id, execution: "succeeded", summary: "完成", targetRef: "dm:alice", authorizationRef: "pair:alice" }).committed, "j2 结算");
	assert.ok(runs1.beginDelivery(j2.run!.id, () => ({ ok: true })).sendKey, "j2 投递认领 → sending");
	// ① 运行中退出：直接丢弃全部实例（record/settle 同步落盘，无需 flush）
	// ② 重启：照 serve.ts:418-457 装配序，全部用新 fakeConfig 实例（activeByConfig 按 config 键控 = 模拟新进程）
	const config2 = fakeConfig(config.stateDir);
	const pushCalls: Array<{ chatid: string; text: string }> = [];
	const notify2 = new TaskNotify({ config: config2, push: async (chatid, text) => { pushCalls.push({ chatid, text }); } });
	const coding2 = new CodingTaskStore({ config: config2 });
	// onFinish/onHistorical 复刻 serve.ts:420-441（full coding 恢复/失败才记历史；completed 不翻新——现状）
	coding2.startTracking(record => {
		const result = record.lastPhase === "interrupted" ? "进程中断，执行结果未知，请先核对现场"
			: `${record.status} · 验收 ${record.acceptance?.status ?? "未验证"}`;
		const failed = record.status !== "completed";
		if (record.trackMode === "lite" && record.lastPhase !== "interrupted") {
			void notify2.notify({ domain: "coding", key: `coding:${record.id}:${record.status}`, failed, badge: "x", label: record.title, keyline: result, originChatKey: record.chatKey });
		} else if (failed) {
			notify2.history.record(record.chatKey, { domain: "coding", id: record.id, label: record.title, failed, result });
		}
	}, record => {
		notify2.history.record(record.chatKey, {
			id: record.id, domain: "coding", label: record.title, failed: record.status !== "completed",
			result: record.lastPhase === "interrupted" ? "进程中断，结果未知，请先核对现场" : `${record.status} · 验收 ${record.acceptance?.status ?? "未验证"}`,
			at: record.endedAt ?? record.updatedAt,
		}, "disabled", true);
	});
	const interrupted: string[] = [];
	const shell2 = new ShellTaskStore(config2.stateDir);
	shell2.startTracking(
		// 等审批步骤仍有活卡（生产为 approvalGate.hasPendingCommand(chatKey, step.content)；此处按 id 判定）
		record => record.id === waitingShell.id,
		record => {
			interrupted.push(record.id);
			notify2.history.record(record.chatKey, { id: record.id, domain: "shell", label: record.goal, failed: true, result: record.outcomeNote ?? "执行结果未知" });
		},
	);
	const runs2 = new WorkflowRunStore({ file: wfFile });
	const recovery = runs2.recoverOnStart();
	// ③ 查询断言
	assert.deepEqual(recovery.executionsUnknown.length, 1, "仅 j1（执行中）收敛 unknown");
	assert.deepEqual(recovery.deliveriesUnconfirmed.length, 1, "仅 j2（sending）翻 unconfirmed");
	assert.deepEqual(coding2.listInFlight().map(r => r.id), [full.id], "编码在途仅 full 记录");
	const fullLoaded = coding2.load(full.id, chatKey);
	assert.equal(fullLoaded?.status, "paused", "full → paused 可续跑");
	assert.equal(fullLoaded?.unverifiedRuntime, true, "恢复即标记在途结果未知");
	assert.equal(fullLoaded?.lastPhase, "interrupted");
	assert.equal(coding2.load(lite.id, chatKey)?.status, "failed", "lite（外部引擎）→ failed 结果未知");
	assert.equal(shell2.get(runningShell.id, chatKey)?.outcome, "terminated", "shell 在跑 → terminated");
	assert.equal(shell2.get(waitingShell.id, chatKey)?.outcome, undefined, "等审批步骤保留在途");
	assert.deepEqual(interrupted, [runningShell.id]);
	assert.deepEqual(shell2.listInFlight().map(r => r.id), [waitingShell.id], "仅等审批 shell 保留在途");
	// 历史四形态：failed 列表齐聚；missed 为空（恢复行 delivery 恒 disabled——恢复不推送）
	const failed = notify2.history.render(chatKey, "failed");
	assert.match(failed, new RegExp(full.id));
	assert.match(failed, new RegExp(lite.id));
	assert.match(failed, /进程中断，执行结果未知，请先核对现场/, "full/lite/shell 三行进程中断文案");
	assert.match(failed, /job_9/);
	assert.match(failed, /进程中断，结果未知，请先核对现场/, "job「执行中」恢复翻进程中断");
	assert.match(failed, new RegExp(runningShell.id));
	assert.equal(notify2.history.render(chatKey, "missed"), "本页没有匹配的任务记录。", "恢复行 delivery=disabled 不进 missed");
	// /tasks 单域：coding 域给续跑入口、shell 域标等审批步
	const tasksDeps = {
		config: config2,
		coding: { listAll: () => [] },
		codingRecords: { listInFlight: () => coding2.listInFlight() },
		shell: { listInFlight: () => shell2.listInFlight() },
	};
	assert.match(renderTasksDomain(tasksDeps, "coding"), new RegExp(`已暂停（/code resume ${full.id} --confirm，先核对现场 续跑）`));
	assert.match(renderTasksDomain(tasksDeps, "shell"), /步等审批/, "等审批 shell 标注");
	// workflow 历史：j2 送达未知进 missed；j1（执行未知、delivery disabled）只在 recent/failed
	const recentWithRuns = notify2.history.render(chatKey, "recent", undefined, runs2.listRuns());
	assert.match(recentWithRuns, /执行结果未知，请先核对现场/, "j1 执行未知行");
	assert.match(recentWithRuns, new RegExp(j2.run!.id));
	const missedWithRuns = notify2.history.render(chatKey, "missed", undefined, runs2.listRuns());
	assert.match(missedWithRuns, /送达未知/, "j2 sending 恢复为送达未知");
	assert.doesNotMatch(missedWithRuns, new RegExp(j1.run!.id), "j1 delivery=disabled 不进 missed");
	const failedWithRuns = notify2.history.render(chatKey, "failed", undefined, runs2.listRuns());
	assert.match(failedWithRuns, new RegExp(j1.run!.id), "j1 failed=true 进 failed");
	// ④ 禁止自动重放：零推送、恢复幂等、无任何记录被自动推进终态
	assert.equal(pushCalls.length, 0, "恢复全程零推送（恢复行 disabled；不重放外部副作用）");
	assert.deepEqual(runs2.recoverOnStart(), { executionsUnknown: [], deliveriesUnconfirmed: [] }, "二次恢复幂等");
	assert.equal(shell2.get(waitingShell.id, chatKey)?.outcome, undefined, "等审批 shell 未被自动结算");
	assert.equal(shell2.get(runningShell.id, chatKey)?.outcome, "terminated", "已在跑 shell 恰一次 terminated");
	// ⑤ 人工核对或续跑：无 --confirm 受阻（unverifiedRuntime → unknown_side_effect）
	const resumeDeps = {
		config: config2,
		runtime: {} as PiCodingAgentDeps["runtime"],
		workspace: { root: () => ws, run: <T,>(action: (root: string) => Promise<T>) => action(ws) },
		chatKey,
		owner: "alice",
		authorize: () => true,
		taskStore: coding2,
	} satisfies PiCodingAgentDeps;
	const blocked = await resumeCodingTask(resumeDeps, full.id, {});
	assert.match(blocked, /在途命令结果未知/, "续跑受阻：结果未知");
	assert.match(blocked, /--confirm 显式确认继续/, "指引显式确认");
	assert.equal(coding2.load(full.id, chatKey)?.resumeBlock?.code, "unknown_side_effect");
	// 核对后人工收尾：finish(completed) → 在途清空
	coding2.finish(coding2.load(full.id, chatKey)!, { status: "completed", acceptance: { status: "verified" } });
	assert.deepEqual(coding2.listInFlight(), [], "核对并收尾后在途清空");
	// 已知缺口（待办，非测试错误）：completed 不翻新历史行——旧「进程中断」行仍在
	assert.match(notify2.history.render(chatKey, "show", full.id), /进程中断/, "现状：completed 不翻新历史行（serve.ts onFinish 仅 failed 分支记录）");
});

test("场景 B：终态落盘→推送失败→主动查收（failed 行可见、零重试、重启仍可查）", async t => {
	const config = fixture(t);
	config.task.notifyEnabled = true;
	let pushCalls = 0;
	const notify = new TaskNotify({ config, push: async () => { pushCalls += 1; throw new Error("offline"); } });
	await notify.notify({
		domain: "shell", key: "shell:st-x:verified", badge: "✅ [shell] 运维任务完成",
		label: "巡检磁盘", keyline: "已验证 · 任务 st-x", originChatKey: chatKey, failed: false,
	});
	assert.equal(pushCalls, 1, "单次尝试——去重键先行 markSeen，绝不重试轰炸");
	assert.match(notify.history.render(chatKey, "recent"), /推送失败/);
	assert.match(notify.history.render(chatKey, "missed"), /推送失败/, "主动查收入口 /tasks missed");
	assert.match(notify.history.render(chatKey, "show", "st-x"), /推送失败/);
	assert.equal(readRows(config.stateDir).find(r => r.id === "st-x")?.delivery, "failed", "盘上投递状态 failed");
	// 重启（同 config 新实例）后仍可查收，且不触发任何新推送
	const notify2 = new TaskNotify({ config });
	assert.match(notify2.history.render(chatKey, "missed"), /推送失败/);
	assert.match(notify2.history.render(chatKey, "show", "st-x"), /推送失败/);
	assert.equal(pushCalls, 1, "重启零重推");
});

test("历史分页：下一页提示、末页无提示、越界空页", t => {
	const config = fixture(t);
	const history = new TaskNotify({ config }).history;
	for (let i = 0; i < 25; i++) {
		history.record(chatKey, { id: `j${i}`, domain: "job", label: `作业 ${i}`, failed: false, result: "成功", at: i + 1 });
	}
	assert.match(history.render(chatKey, "recent"), /下一页 \/tasks recent 2/, "首页有下一页提示");
	const page3 = history.render(chatKey, "recent", "3");
	assert.match(page3, /j0/, "第 3 页收尾 5 条");
	assert.doesNotMatch(page3, /下一页/, "末页无下一页提示");
	assert.equal(history.render(chatKey, "recent", "4"), "本页没有匹配的任务记录。", "越界页空态明示");
});

test("记录损坏：坏文件不抛且重建；行级坏数据丢弃；coding/shell 坏记录 startTracking 跳过", t => {
	const config = fixture(t);
	fs.writeFileSync(path.join(config.stateDir, "task-history.json"), "{ not json");
	let notify: TaskNotify | undefined;
	assert.doesNotThrow(() => { notify = new TaskNotify({ config }); }, "坏 JSON 静默放弃（后续终态重新积累）");
	notify!.history.record(chatKey, { id: "j-ok", domain: "job", label: "作业", failed: false, result: "成功" });
	assert.match(notify!.history.render(chatKey, "show", "j-ok"), /成功/, "真实写入重建文件");
	// 行级坏数据：坏行丢弃，下次真实写入 save 后只剩合法行
	fs.writeFileSync(path.join(config.stateDir, "task-history.json"), JSON.stringify({
		schema: 1,
		rows: [
			{ owner: "o1", id: "k1", domain: "job", label: "旧", result: "成功", at: 1, delivery: "delivered" },
			{ id: 2 },
		],
	}));
	const notify2 = new TaskNotify({ config });
	notify2.history.record(chatKey, { id: "j2", domain: "job", label: "作业", failed: false, result: "成功" });
	assert.deepEqual(readRows(config.stateDir).map(r => r.id).sort(), ["j2", "k1"], "坏行 {id:2} 被丢弃");
	// coding/shell 坏记录：startTracking 跳过不抛
	fs.mkdirSync(path.join(config.stateDir, "coding-tasks"), { recursive: true });
	fs.writeFileSync(path.join(config.stateDir, "coding-tasks", "ct-bad.json"), "{oops");
	fs.mkdirSync(path.join(config.stateDir, "shell-tasks"), { recursive: true });
	fs.writeFileSync(path.join(config.stateDir, "shell-tasks", "st-bad.json"), "{oops");
	assert.doesNotThrow(() => {
		new CodingTaskStore({ config }).startTracking(() => {});
		new ShellTaskStore(config.stateDir).startTracking(() => false, () => {});
	}, "坏编码/shell 记录 fail-open 跳过");
	assert.deepEqual(new CodingTaskStore({ config }).listInFlight(), []);
	assert.deepEqual(new ShellTaskStore(config.stateDir).listInFlight(), []);
});

test("跨目录恢复：stateDir 平移后历史与在途索引同结果，盘面无绝对路径泄漏", async t => {
	const dirA = fs.mkdtempSync(path.join(os.tmpdir(), "mpb-thr-a-"));
	const dirB = fs.mkdtempSync(path.join(os.tmpdir(), "mpb-thr-b-"));
	t.after(() => {
		fs.rmSync(dirA, { recursive: true, force: true });
		fs.rmSync(dirB, { recursive: true, force: true });
	});
	const ws = wsFixture(t);
	const config = fakeConfig(dirA);
	const coding = new CodingTaskStore({ config });
	const rec = await coding.create({ chatKey, owner: "alice", goal: "平移续跑", workspaceRoot: ws });
	coding.startTracking(() => {}); // running → paused 落盘
	const notify = new TaskNotify({ config });
	notify.history.record(chatKey, { id: "st-move", domain: "shell", label: "巡检", failed: true, result: "terminated" }, "not_sent");
	// 平移：历史 + 在途编码记录拷到 dir B（owner=常量 HMAC、label 记录时已 scrub → 完整可用）
	const configB = fakeConfig(dirB);
	fs.copyFileSync(path.join(dirA, "task-history.json"), path.join(dirB, "task-history.json"));
	fs.cpSync(path.join(dirA, "coding-tasks"), path.join(dirB, "coding-tasks"), { recursive: true });
	const codingB = new CodingTaskStore({ config: configB });
	codingB.startTracking(() => {});
	assert.deepEqual(codingB.listInFlight().map(r => r.id), [rec.id], "在途索引跨目录恢复");
	const notifyB = new TaskNotify({ config: configB });
	assert.match(notifyB.history.render(chatKey, "missed"), /st-move/, "历史 missed 跨目录可查");
	assert.match(notifyB.history.render(chatKey, "show", "st-move"), /巡检/);
	const content = fs.readFileSync(path.join(dirB, "task-history.json"), "utf8");
	assert.doesNotMatch(content, /var[\\/]+folders|\/Users\/|\/tmp\//, "历史行无绝对路径泄漏（owner 为 HMAC、标签已 scrub）");
});

test("重复终态：同 id 覆盖式一行；补录幂等不覆盖真实终态", async t => {
	const config = fixture(t);
	config.task.notifyEnabled = true;
	const notify = new TaskNotify({ config, push: async () => { throw new Error("offline"); } });
	await notify.notify({ domain: "shell", key: "shell:st-dup:failed", badge: "b", label: "首次判定", keyline: "未达成 · 任务 st-dup", originChatKey: chatKey, failed: true });
	// 不同去重键的第二次终态（同一任务 id）→ 覆盖式，仍只有一行
	await notify.notify({ domain: "shell", key: "shell:st-dup:verified", badge: "b", label: "改判通过", keyline: "已验证 · 任务 st-dup", originChatKey: chatKey, failed: false });
	const listed = notify.history.render(chatKey, "recent");
	assert.match(listed, /改判通过/, "后写覆盖前写");
	assert.doesNotMatch(listed, /首次判定/, "同 id 两终态仅一行（覆盖式）");
	assert.equal(listed.match(/st-dup/g)?.length, 2, "一行恰两处 id（行头 + result 行）；两行会是 4 处");
	// 补录幂等：真实终态（failed）后 onHistorical 同 id 再 record → delivery/at 不动
	const before = readRows(config.stateDir).find(r => r.id === "st-dup")!;
	notify.history.record(chatKey, { id: "st-dup", domain: "shell", label: "改判通过", failed: false, result: "已验证 · 任务 st-dup", at: 1 }, "disabled", true);
	const after = readRows(config.stateDir).find(r => r.id === "st-dup")!;
	assert.equal(after.delivery, "failed", "补录不覆盖真实投递状态");
	assert.equal(after.at, before.at, "补录不改时间戳");
});

test("关闭推送：零推送零去重记账，行为与现状一致，重启仍可查", async t => {
	const config = fixture(t); // notifyEnabled 缺省 false
	let pushCalls = 0;
	const notify = new TaskNotify({ config, push: async () => { pushCalls += 1; } });
	await notify.notify({ domain: "coding", key: "coding:ct-off:completed", badge: "b", label: "离线任务", keyline: "已完成", originChatKey: chatKey });
	assert.equal(pushCalls, 0, "off = 零推送");
	assert.equal(notify.hasSeen("coding:ct-off:completed"), false, "off 不进去重账本（现状逐字节一致）");
	assert.equal(readRows(config.stateDir).find(r => r.id === "ct-off")?.delivery, "disabled");
	assert.match(notify.history.render(chatKey, "recent"), /未启用终态推送/);
	assert.equal(notify.history.render(chatKey, "missed"), "本页没有匹配的任务记录。", "disabled 不进 missed");
	assert.match(new TaskNotify({ config }).history.render(chatKey, "recent"), /离线任务/, "重启后仍可查");
});

test("跨主体零数据：bob 不可见、workflow 不串主体、无单聊来源零记录", async t => {
	const config = fixture(t);
	const notify = new TaskNotify({ config });
	notify.history.record(chatKey, { id: "st-a1", domain: "shell", label: "巡检", failed: false, result: "成功" });
	const run = {
		id: "run-a", jobId: "wf-1", owner: "alice", botId: "bot",
		startedAt: 1, finishedAt: 2, phase: "scheduled", execution: "unknown", stateVersion: 2,
		delivery: { state: "unconfirmed", attempt: "unknown" },
	} as const;
	assert.equal(notify.history.render("bot:u:bob", "recent"), "本页没有匹配的任务记录。", "bob 查 alice 记录 = 零数据");
	assert.equal(notify.history.render("bot:u:bob", "recent", undefined, [run]), "本页没有匹配的任务记录。", "workflow run 不并入其他主体");
	// 无发起单聊（非 :u: 形态）的终态零记录
	const before = fs.readFileSync(path.join(config.stateDir, "task-history.json"), "utf8");
	await notify.notify({ domain: "shell", key: "shell:st-nochat:verified", badge: "b", label: "群聊发起", keyline: "已完成", originChatKey: "bot:g:room1" });
	assert.equal(fs.readFileSync(path.join(config.stateDir, "task-history.json"), "utf8"), before, "无 :u: 来源不落历史行");
	assert.doesNotMatch(before, /alice/, "盘面无 chatKey 明文");
});
