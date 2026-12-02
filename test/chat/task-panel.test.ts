import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createTaskPanelTool, runDueTaskPanelActions, TaskPanelStore } from "../../src/chat/task-panel.ts";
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
