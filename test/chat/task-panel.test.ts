import assert from "node:assert/strict";
import fs from "node:fs";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createTaskPanelTool, parseTodoCommand, renderTodoReply, runDueTaskPanelActions, settleLinkedExecTasks, TaskPanelStore } from "../../src/chat/task-panel.ts";
import { fakeConfig } from "../helpers.ts";

type Exec = (id: string, params: unknown) => Promise<{ content: Array<{ text: string }>; details?: unknown; isError?: boolean }>;
function call(tool: { execute: unknown }, params: unknown): Promise<{ content: Array<{ text: string }>; details?: unknown; isError?: boolean }> {
	return (tool.execute as Exec)("call-1", params);
}

interface Harness {
	store: TaskPanelStore;
	tool: { execute: unknown };
	dir: string;
	now: () => number;
	advance: (ms: number) => void;
	pushes: string[];
}

function setup(): Harness {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-panel-"));
	let clock = 1_750_000_000_000;
	const pushes: string[] = [];
	const store = new TaskPanelStore({
		config: { ...fakeConfig(dir), panelMaxActiveTasks: 3, panelRetentionDays: 30, panelDueActions: true },
		chatKey: "demo:u:admin",
		ownerScope: "scope-admin",
		push: (text) => {
			pushes.push(text);
		},
		artifactExists: (artifactId) => artifactId === "art-live" ? "ok" : artifactId === "art-dead" ? "expired" : "missing",
		fileExists: (relativePath) => relativePath === "exists.txt",
		now: () => clock,
	});
	return {
		store,
		tool: createTaskPanelTool({ store }),
		dir,
		now: () => clock,
		advance: (ms) => {
			clock += ms;
		},
		pushes,
	};
}

test("面板：全生命周期十二步（创建→开始→依赖→阻塞→解除→进度→评审→退回→评论→附件→完成→取消路径）", async () => {
	const h = setup();
	const created = await call(h.tool, { op: "create", title: "落地检查报告" });
	assert.match(created.content[0]!.text, /已创建任务 .*（todo）/);
	const taskId = /task_[a-z0-9]+/.exec(created.content[0]!.text)![0];
	// 开始（CAS 锚点只在并发修订专测钉住；heartbeat 等操作也推进修订）。
	assert.match((await call(h.tool, { op: "start", taskId })).content[0]!.text, /in_progress/);
	// 依赖关联。
	const dep = await call(h.tool, { op: "create", title: "前置数据" });
	const depId = /task_[a-z0-9]+/.exec(dep.content[0]!.text)![0];
	assert.match((await call(h.tool, { op: "link", taskId, dependsOn: depId })).content[0]!.text, /已关联依赖/);
	// 阻塞 → 解除。
	assert.match((await call(h.tool, { op: "block", taskId, note: "等数据" })).content[0]!.text, /blocked/);
	assert.match((await call(h.tool, { op: "unblock", taskId })).content[0]!.text, /in_progress/);
	// 进度记录（heartbeat）。
	assert.match((await call(h.tool, { op: "heartbeat", taskId, note: "50% 完成" })).content[0]!.text, /进度已记录/);
	// 提交评审 → 退回修改。
	assert.match((await call(h.tool, { op: "request_review", taskId })).content[0]!.text, /review/);
	assert.match((await call(h.tool, { op: "request_changes", taskId, note: "补图表" })).content[0]!.text, /in_progress/);
	// 评论。
	assert.match((await call(h.tool, { op: "comment", taskId, note: "口径按 12 月版" })).content[0]!.text, /评论已添加/);
	// 附件（产物/文件/URL）。
	assert.match((await call(h.tool, { op: "attach", taskId, artifactId: "art-live", refKind: "artifact" })).content[0]!.text, /附件已登记/);
	assert.match((await call(h.tool, { op: "attach", taskId, filePath: "exists.txt", refKind: "file" })).content[0]!.text, /附件已登记/);
	assert.match((await call(h.tool, { op: "attach_url", taskId, url: "https://example.com/x" })).content[0]!.text, /附件已登记/);
	// 附件清单 + 过期产物明确回执。
	const listing = await call(h.tool, { op: "attachments", taskId });
	assert.match(listing.content[0]!.text, /\[artifact\] art-live/);
	const expired = await call(h.tool, { op: "attach", taskId, artifactId: "art-dead", refKind: "artifact" });
	assert.match(expired.content[0]!.text, /expired.*已过期/);
	const missing = await call(h.tool, { op: "attach", taskId, artifactId: "art-none", refKind: "artifact" });
	assert.match(missing.content[0]!.text, /产物不存在/);
	const badFile = await call(h.tool, { op: "attach", taskId, filePath: "nope.txt", refKind: "file" });
	assert.match(badFile.content[0]!.text, /工作区文件不存在/);
	// 完成结算。
	assert.match((await call(h.tool, { op: "complete", taskId })).content[0]!.text, /done/);
	// 时间线可核对（get 全文）。
	const detail = await call(h.tool, { op: "get", taskId });
	assert.match(detail.content[0]!.text, /created/);
	assert.match(detail.content[0]!.text, /heartbeat/);
	rmSync(h.dir, { recursive: true, force: true });
});

test("面板：并发修订 CAS 恰接受 1（TC-28）；非法流转拒绝", async () => {
	const h = setup();
	const created = await call(h.tool, { op: "create", title: "CAS 任务" });
	const taskId = /task_[a-z0-9]+/.exec(created.content[0]!.text)![0];
	// 两个并发修订基于同一 expectedRevision=1：恰一个接受。
	const first = await call(h.tool, { op: "start", taskId, expectedRevision: 1 });
	const second = await call(h.tool, { op: "start", taskId, expectedRevision: 1 });
	const outcomes = [first, second].map((result) => result.content[0]!.text);
	assert.equal(outcomes.filter((text) => text.includes("in_progress")).length, 1, "并发修订最多接受 1");
	assert.ok(outcomes.some((text) => text.includes("revision_conflict")), "另一方拿修订冲突回执");
	// 非法流转：done → in_progress。
	await call(h.tool, { op: "complete", taskId, expectedRevision: 2 });
	const illegal = await call(h.tool, { op: "unblock", taskId, expectedRevision: 3 });
	assert.match(illegal.content[0]!.text, /illegal_transition/);
	rmSync(h.dir, { recursive: true, force: true });
});

test("面板：活跃上限（第 N 个拒建）与持久化失败变更不生效（TC-28/46）", async () => {
	const h = setup(); // panelMaxActiveTasks=3
	for (let i = 0; i < 3; i++) {
		const created = await call(h.tool, { op: "create", title: `任务 ${i}` });
		assert.match(created.content[0]!.text, /已创建任务/);
	}
	const fourth = await call(h.tool, { op: "create", title: "第 4 个" });
	assert.match(fourth.content[0]!.text, /limit.*已达上限/);
	// 持久化失败注入：全新 stateDir 的 panel 路径预置为文件 → mkdir 失败 → 变更不生效。
	const brokenDir = mkdtempSync(path.join(tmpdir(), "mpb-panel-broken-"));
	writeFileSync(path.join(brokenDir, "panel"), "not-a-dir", { mode: 0o600 });
	const store = new TaskPanelStore({
		config: { ...fakeConfig(brokenDir), panelMaxActiveTasks: 100, panelRetentionDays: 30, panelDueActions: true },
		chatKey: "demo:u:broken",
		ownerScope: "scope-broken",
		now: h.now,
	});
	const outcome = store.create("写不进去的任务");
	assert.ok(!outcome.ok && outcome.reasonCode === "persist_failed", `应 fail-closed：${JSON.stringify(outcome)}`);
	rmSync(h.dir, { recursive: true, force: true });
});

test("面板：跨主体 0 数据 0 生效（ownerScope 隔离）", async () => {
	const h = setup();
	await call(h.tool, { op: "create", title: "A 的私有任务" });
	// 另一主体（不同 chatKey → 不同文件；ownerScope 防线纵深验证：同文件不同 scope 不可见）。
	const other = new TaskPanelStore({
		config: { ...fakeConfig(h.dir), panelMaxActiveTasks: 100, panelRetentionDays: 30, panelDueActions: true },
		chatKey: "demo:u:admin",
		ownerScope: "scope-other",
		now: h.now,
	});
	const view = other.get();
	assert.ok(!view.ok, "他主体查询 0 数据（显式跨主体回执）");
	assert.match(view.ok ? "" : view.reason, /跨主体访问.*0 数据/);
	assert.equal(other.create("越权写入").ok, false, "他主体更新 0 生效（不接管他人面板文件）");
	rmSync(h.dir, { recursive: true, force: true });
});

test("面板：到期动作恰触发 1 次、重复到期 0 重放（先写 firedAt 后推）；流转与提醒", async () => {
	const h = setup();
	const created = await call(h.tool, { op: "create", title: "到期任务" });
	const taskId = /task_[a-z0-9]+/.exec(created.content[0]!.text)![0];
	// 登记到期提醒（+10min）。
	h.advance(60_000);
	const scheduled = await call(h.tool, { op: "schedule_due", taskId, dueAt: h.now() + 600_000, action: "remind" });
	assert.match(scheduled.content[0]!.text, /到期动作已登记/);
	// 第二个未决动作拒（每任务至多 1 个）。
	const second = await call(h.tool, { op: "schedule_due", taskId, dueAt: h.now() + 700_000, action: "remind" });
	assert.match(second.content[0]!.text, /至多 1 个/);
	// 未到期：扫描 0 触发。
	let result = await runDueTaskPanelActions({ stateDir: h.dir, push: (chatKey, text) => {
		h.pushes.push(`${chatKey}|${text}`);
	}, now: h.now });
	assert.equal(result.fired, 0);
	// 到期：扫描恰触发 1 次并推送原单聊。
	h.advance(700_000);
	result = await runDueTaskPanelActions({ stateDir: h.dir, push: (chatKey, text) => {
		h.pushes.push(`${chatKey}|${text}`);
	}, now: h.now });
	assert.equal(result.fired, 1);
	const duePushes = h.pushes.filter((text) => text.includes("任务面板到期"));
	assert.equal(duePushes.length, 1);
	assert.match(duePushes[0]!, /^demo:u:admin\|/, "推送按所有权到原单聊（chatKey 内嵌于面板文件）");
	// 重复到期：0 重放。
	result = await runDueTaskPanelActions({ stateDir: h.dir, push: (chatKey, text) => {
		h.pushes.push(`${chatKey}|${text}`);
	}, now: h.now });
	assert.equal(result.fired, 0);
	assert.equal(h.pushes.filter((text) => text.includes("任务面板到期")).length, 1, "重复到期 0 重放（firedAt 原子标记）");
	// 重启后再扫：仍 0 重放（盘上记录）。
	const again = await runDueTaskPanelActions({ stateDir: h.dir, now: h.now });
	assert.equal(again.fired, 0);
	rmSync(h.dir, { recursive: true, force: true });
});

test("面板：transition 到期动作 + panel 目录受 tmp 清理范围约束的存储布局", async () => {
	const h = setup();
	const created = await call(h.tool, { op: "create", title: "流转任务" });
	const taskId = /task_[a-z0-9]+/.exec(created.content[0]!.text)![0];
	h.advance(1000);
	await call(h.tool, { op: "schedule_due", taskId, dueAt: h.now() + 1000, action: "transition:in_progress" });
	h.advance(2000);
	const result = await runDueTaskPanelActions({ stateDir: h.dir, push: (chatKey, text) => {
		h.pushes.push(`${chatKey}|${text}`);
	}, now: h.now });
	assert.equal(result.fired, 1);
	const detail = JSON.stringify(await call(h.tool, { op: "get", taskId }));
	assert.match(detail, /in_progress/);
	assert.match(detail, /due_transition/);
	// 存储布局：<stateDir>/panel/<sanitizeId(chatKey)>.json。
	assert.ok(existsSync(path.join(h.dir, "panel")));
	assert.equal(readdirSync(path.join(h.dir, "panel")).length, 1);
	rmSync(h.dir, { recursive: true, force: true });
});

/* ---------------- BRD-051 R4：/todo 宿主直答 + linkedExec 终态联动 ---------------- */

test("BRD-051 R4：task_panel linkedExec 登记（create 参数 + link_exec）与非法参数拒收", async () => {
	const h = setup();
	const a = await call(h.tool, { op: "create", title: "编码交付卡", linkedDomain: "coding", linkedRefId: "ct-abc-001" });
	const idA = /task_[a-z0-9]+/.exec(a.content[0]!.text)![0];
	const b = await call(h.tool, { op: "create", title: "运维卡" });
	const idB = /task_[a-z0-9]+/.exec(b.content[0]!.text)![0];
	assert.match((await call(h.tool, { op: "link_exec", taskId: idB, domain: "shell", refId: "st-x-9" })).content[0]!.text, /已关联执行任务 st-x-9/);
	// 非法 domain / 空 refId / 未知任务 → 拒收
	assert.match((await call(h.tool, { op: "link_exec", taskId: idB, domain: "job", refId: "x" })).content[0]!.text, /参数无效/);
	assert.match((await call(h.tool, { op: "link_exec", taskId: idB, domain: "orca", refId: "" })).content[0]!.text, /参数无效/);
	assert.match((await call(h.tool, { op: "link_exec", taskId: "task_none", domain: "orca", refId: "d-1" })).content[0]!.text, /不存在/);
	// create 时 linkedDomain/linkedRefId 不成对 → 拒收
	assert.match((await call(h.tool, { op: "create", title: "x", linkedDomain: "coding" })).content[0]!.text, /参数无效/);
	// 详情可见关联；/todo 列表带 ↳ 标注
	const detail = await call(h.tool, { op: "get", taskId: idA });
	assert.match(detail.content[0]!.text, /ct-abc-001/);
	const todo = h.store.renderTodoList();
	assert.match(todo, /↳coding:ct-abc-001/);
	assert.match(todo, /↳shell:st-x-9/);
	assert.match(todo, /销项：\/todo done/);
	rmSync(h.dir, { recursive: true, force: true });
});

test("BRD-051 R4：parseTodoCommand 五形态与 renderTodoReply（done/cancel 走 store 状态机）", () => {
	assert.deepEqual(parseTodoCommand("/todo"), { kind: "list" });
	assert.deepEqual(parseTodoCommand("/todo list"), { kind: "list" });
	assert.deepEqual(parseTodoCommand("/todo help"), { kind: "help" });
	assert.deepEqual(parseTodoCommand("/todo done task_abc123"), { kind: "done", taskId: "task_abc123" });
	assert.deepEqual(parseTodoCommand("/todo cancel task_abc123"), { kind: "cancel", taskId: "task_abc123" });
	assert.deepEqual(parseTodoCommand("/todo task_abc123"), { kind: "show", taskId: "task_abc123" });
	assert.deepEqual(parseTodoCommand("/todo xx"), { kind: "help" }, "过短裸词不当 ID");
	assert.deepEqual(parseTodoCommand("/todo done"), { kind: "help" }, "done 无参按 help");
	assert.deepEqual(parseTodoCommand("/todo 查看全部"), { kind: "help" });
	// 非 /todo 文本 → undefined（stage-0 放行后续阶段；2026-12-26 e2e 实发：help 形态 truthy
	// 截胡全部普通消息——/tasks 非管理员断言收到 /todo 文案）。
	assert.equal(parseTodoCommand("/tasks"), undefined);
	assert.equal(parseTodoCommand("帮我看看今天的安排"), undefined);
	assert.equal(parseTodoCommand(""), undefined);
	// renderTodoReply：done 走 store.complete（todo 直达 done 属非法流转 → 诚实回执）
	const h = setup();
	const todoCmd = (text: string) => {
		const cmd = parseTodoCommand(text);
		assert.ok(cmd, `解析失败：${text}`);
		return cmd;
	};
	const created = h.store.create("直答卡");
	assert.ok(created.ok);
	const id = /task_[a-z0-9]+/.exec(created.message)![0];
	assert.match(renderTodoReply(h.store, todoCmd(`/todo ${id}`)), /"status": "todo"/);
	assert.match(renderTodoReply(h.store, todoCmd(`/todo done ${id}`)), /非法流转/);
	h.store.start(id);
	assert.match(renderTodoReply(h.store, todoCmd(`/todo done ${id}`)), /→ done/);
	assert.match(renderTodoReply(h.store, todoCmd("/todo")), /任务看板/);
	assert.match(renderTodoReply(h.store, todoCmd("/todo 意外输入")), /\/todo 用法/);
	rmSync(h.dir, { recursive: true, force: true });
});

test("BRD-051 R4：settleLinkedExecTasks——成功→review、失败→blocked、todo 前置流转、重复事件只结算一次、终态卡跳过", () => {
	const h = setup();
	const createId = (title: string, linked: { domain: "coding" | "shell" | "orca"; refId: string }): string => {
		const outcome = h.store.create(title, undefined, linked);
		assert.ok(outcome.ok);
		return /task_[a-z0-9]+/.exec(outcome.message)![0];
	};
	const idA = createId("编码卡（todo 直达）", { domain: "coding", refId: "ct-r4-1" });
	const idB = createId("运维卡（已阻塞）", { domain: "shell", refId: "st-r4-2" });
	h.store.start(idB);
	h.store.block(idB, undefined, "等窗口");
	const idC = createId("已完成卡不推进", { domain: "orca", refId: "orc-r4-3" });
	h.store.start(idC);
	h.store.complete(idC);
	const t0 = h.now();
	// 详情 JSON 读取（get 结果收窄 + 断言存在）
	const taskJson = (taskId: string): { status: string; linkedExec?: { settledAt?: number; settledOutcome?: string }; blockReason?: string; timeline: Array<{ event: string }> } => {
		const got = h.store.get(taskId);
		assert.ok(got.ok);
		return JSON.parse(got.message);
	};
	// ① coding 成功（todo 前置流转 in_progress → review）
	assert.equal(settleLinkedExecTasks(h.dir, "demo:u:admin", { refId: "ct-r4-1", domain: "coding", ok: true, note: "编码任务完成" }, t0), 1);
	const gotA = taskJson(idA);
	assert.equal(gotA.status, "review");
	assert.equal(gotA.linkedExec?.settledAt, t0);
	assert.equal(gotA.linkedExec?.settledOutcome, "review");
	assert.ok(gotA.timeline.some((e) => e.event === "linked_exec_stage"), "前置流转事件");
	// ② shell 失败（blocked + blockReason）
	assert.equal(settleLinkedExecTasks(h.dir, "demo:u:admin", { refId: "st-r4-2", domain: "shell", ok: false, note: "运维任务失败：exit 1" }, t0 + 1), 1);
	const gotB = taskJson(idB);
	assert.equal(gotB.status, "blocked");
	assert.match(gotB.blockReason ?? "", /exit 1/);
	// ③ 终态卡跳过（done 不推进）
	assert.equal(settleLinkedExecTasks(h.dir, "demo:u:admin", { refId: "orc-r4-3", domain: "orca", ok: true }, t0 + 2), 0);
	assert.equal(taskJson(idC).status, "done");
	// ④ 重复事件只结算一次（settledAt 先查后写）
	assert.equal(settleLinkedExecTasks(h.dir, "demo:u:admin", { refId: "ct-r4-1", domain: "coding", ok: true }, t0 + 3), 0);
	assert.equal(taskJson(idA).linkedExec?.settledAt, t0, "settledAt 未被重放覆盖");
	// ⑤ 无关联/无文件 → 0
	assert.equal(settleLinkedExecTasks(h.dir, "demo:u:admin", { refId: "ct-none", domain: "coding", ok: true }, t0 + 4), 0);
	assert.equal(settleLinkedExecTasks(h.dir, "demo:u:other", { refId: "ct-r4-1", domain: "coding", ok: true }, t0 + 5), 0);
	rmSync(h.dir, { recursive: true, force: true });
});

test("BRD-051 R4：settleLinkedExecTasks 持久化失败 fail-closed（返回 0、结算不生效可重试）", async (t) => {
	const h = setup();
	const a = h.store.create("持久化卡", undefined, { domain: "coding", refId: "ct-r4-io" });
	assert.ok(a.ok);
	const id = /task_[a-z0-9]+/.exec(a.message)![0];
	// 锁死 panel 目录（rename 落盘 EACCES）
	const panelDir = path.join(h.dir, "panel");
	fs.chmodSync(panelDir, 0o500);
	t.after(() => { try { fs.chmodSync(panelDir, 0o700); } catch { /* fixture 清理 */ } });
	assert.equal(settleLinkedExecTasks(h.dir, "demo:u:admin", { refId: "ct-r4-io", domain: "coding", ok: true }, h.now()), 0, "失败返回 0");
	fs.chmodSync(panelDir, 0o700);
	// 结算未生效 → 下轮事件可重结算
	const got = h.store.get(id);
	assert.ok(got.ok);
	const doc = JSON.parse(got.message) as { status: string; linkedExec?: { settledAt?: number } };
	assert.notEqual(doc.status, "review", "状态未推进（fail-closed）");
	assert.equal(doc.linkedExec?.settledAt, undefined);
	assert.equal(settleLinkedExecTasks(h.dir, "demo:u:admin", { refId: "ct-r4-io", domain: "coding", ok: true }, h.now() + 1), 1, "重结算生效");
	const got2 = h.store.get(id);
	assert.ok(got2.ok);
	assert.equal((JSON.parse(got2.message) as { status: string }).status, "review");
	rmSync(h.dir, { recursive: true, force: true });
});
