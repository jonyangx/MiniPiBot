/**
 * BRD-049 R1：/tasks 统一在途任务视图——解析、五域聚合渲染与空态/未启用明示。
 * 纯函数层（parseTasksCommand / renderTasksOverview / renderTasksDomain），
 * 各域数据源窄接口注入 fake——零副作用、零网络。
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fakeConfig } from "../helpers.ts";
import fs from "node:fs";
import { panelBoardSummary, parseTasksCommand, renderTasksDomain, renderTasksOverview, type TasksStatusDeps } from "../../src/ops/tasks-status.ts";
import { sanitizeId } from "../../src/config/config.ts";
import { ActiveCodingTracker } from "../../src/chat/coding-tracker.ts";
import type { CodingTaskRecord } from "../../src/chat/coding-task-store.ts";
import type { ShellTaskRecord } from "../../src/chat/shell-task.ts";

const NOW = Date.parse("2026-12-24T14:32:05+08:00");

function emptyDeps(stateDir: string): TasksStatusDeps {
	return { config: fakeConfig(stateDir) };
}

/** 注入带数据的五域 fake（除 orca 外全部有在途项）。 */
function populatedDeps(stateDir: string): TasksStatusDeps {
	const config = fakeConfig(stateDir);
	config.orca.bridgeEnabled = true;
	const tracker = new ActiveCodingTracker({ now: () => NOW });
	const task = tracker.register({ taskId: "ct-abc123-def0", chatKey: "bot:u:admin", owner: "admin", workspaceRoot: stateDir, engine: "pi" });
	task.startedAt = NOW - 5 * 60_000;
	task.lastEventAt = NOW - 10_000;
	task.phase = "running";
	const shellRecord: ShellTaskRecord = {
		schema: 1, id: "st-abc123-def000", chatKey: "bot:u:admin", goal: "检查磁盘空间", kind: "diagnosis",
		createdAt: NOW - 3 * 60_000, updatedAt: NOW - 60_000,
		steps: [
			{ id: "s1", kind: "command", content: "df -h", dependsOn: [], status: "done", attempts: [] },
			{ id: "s2", kind: "command", content: "free -m", dependsOn: [], status: "awaiting_approval", attempts: [] },
		],
	};
	const codingRecord: CodingTaskRecord = {
		schemaVersion: 1, id: "ct-paused-0001", chatKey: "bot:u:admin", owner: "admin", title: "重构审批模块",
		goal: "重构审批模块", workspaceRoot: stateDir, baseline: { capturedAt: NOW - 60_000 }, status: "paused",
		steps: [], changes: [], checkpoints: [], createdAt: NOW - 60_000, updatedAt: NOW - 30_000,
	};
	const configOrca = fakeConfig(stateDir);
	configOrca.orca.bridgeEnabled = true;
	writeFileSync(path.join(stateDir, "orca-bridge.json"), JSON.stringify({
		// readBridgeState 校验 require seen 数组（桥状态文件最小形态）。
		seen: [],
		tracked: [{ dispatchId: "dispatch-0001", taskId: "task-1", title: "后台重构", registeredAt: new Date(NOW - 20 * 60_000).toISOString(), lastEventAt: new Date(NOW - 5 * 60_000).toISOString() }],
		diag: { lastPollOkAt: new Date(NOW - 5 * 60_000).toISOString() },
	}));
	return {
		config: configOrca,
		coding: tracker,
		codingRecords: { listInFlight: () => [codingRecord] },
		shell: { listInFlight: () => [shellRecord] },
		workflow: {
			overview: () => ({
				activeCount: 3,
				inflightRuns: [{ jobId: "a1b2c3d4", runId: "run-1", execution: "running", startedAt: NOW - 2 * 60_000 }],
				nextRuns: [{ jobId: "a1b2c3d4", nextAt: NOW + 30 * 60_000 }, { jobId: "e5f6a7b8", nextAt: NOW + 60 * 60_000 }],
			}),
		},
		jobs: {
			status: () => [
				{ name: "天气查询", intervalMs: 60 * 60_000, lastRunAt: NOW - 60 * 60_000, lastOk: true, inFlight: false },
				{ name: "磁盘检查", intervalMs: 24 * 60 * 60_000, lastRunAt: NOW - 60 * 60_000, lastOk: false, inFlight: true },
			],
		},
	};
}

test("parseTasksCommand：/tasks 三形态 + 非任务文本穿透", () => {
	assert.deepEqual(parseTasksCommand("/tasks"), { kind: "overview" });
	assert.deepEqual(parseTasksCommand("  /TASKS "), { kind: "overview" });
	assert.deepEqual(parseTasksCommand("/tasks coding"), { kind: "domain", domain: "coding" });
	assert.deepEqual(parseTasksCommand("/tasks orca"), { kind: "domain", domain: "orca" });
	assert.deepEqual(parseTasksCommand("/tasks help"), { kind: "help" });
	assert.deepEqual(parseTasksCommand("/tasks 其他"), null);
	assert.deepEqual(parseTasksCommand("任务进度如何"), null);
	assert.deepEqual(parseTasksCommand("/task"), null);
});

test("renderTasksOverview：五域徽章 + 每行「目标标签 · 阶段 · 已耗时 · 数据截至」", () => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-tasks-"));
	try {
		const deps = populatedDeps(dir);
		const out = renderTasksOverview(deps, NOW);
		for (const badge of ["编码", "shell", "定时工作流", "定时任务"]) {
			assert.ok(out.includes(`── ${badge} ──`), `应含 ${badge} 域区块: ${out}`);
		}
		assert.ok(out.includes("[orca] 桥未启用") === false, "桥启用时不应显示未启用");
		assert.ok(out.includes("ct-abc123-def0"), "编码 tracker 行");
		assert.ok(out.includes("执行中"), "编码阶段标签");
		assert.ok(out.includes("ct-paused-0001"), "编码记录在途项（与 tracker 去重后仍显示 paused）");
		assert.ok(out.includes("已暂停"), "paused 记录标注续跑入口");
		assert.ok(out.includes("st-abc123-def000"), "shell 行");
		assert.ok(out.includes("1 步等审批"), "shell 等审批步计数");
		assert.ok(out.includes("后台重构"), "orca 跟踪行（title 标签）");
		assert.ok(out.includes("天气查询"), "定时任务行");
		assert.ok(out.includes("上次"), "定时任务最近结果");
		assert.ok(out.includes("数据截至"), "时效标注纪律");
		assert.ok(out.includes("用法：/tasks"), "用法提示");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("renderTasksOverview：空态 = 各域「无在途」明示；orca 未启用明示「未启用」", () => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-tasks-empty-"));
	try {
		// 提供方在位但无在途 → 各域空态文案（真实 serve 恒注入全部提供方）。
		const deps = emptyDeps(dir);
		deps.coding = { listAll: () => [] };
		deps.codingRecords = { listInFlight: () => [] };
		deps.shell = { listInFlight: () => [] };
		deps.workflow = { overview: () => ({ activeCount: 0, inflightRuns: [], nextRuns: [] }) };
		deps.jobs = { status: () => [] };
		const out = renderTasksOverview(deps, NOW);
		assert.ok(out.includes("桥未启用"), `orca 未启用应明示: ${out}`);
		assert.ok(out.includes("无在途"), `空态明示: ${out}`);
		assert.ok(out.includes("未配置定时任务"), "jobs 空态");
		assert.ok(out.includes("无在途运行"), "workflow 空态");
		// 提供方缺位 → 未接入明示（不静默留白）。
		const bare = emptyDeps(dir);
		const out2 = renderTasksOverview(bare, NOW);
		assert.ok(out2.includes("未接入"), `缺依赖应明示未接入: ${out2}`);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("renderTasksDomain：/tasks orca 下钻含桥启用/未启用两态", () => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-tasks-domain-"));
	try {
		const enabled = populatedDeps(dir);
		const out = renderTasksDomain(enabled, "orca", NOW);
		assert.ok(out.includes("后台重构"), `orca 下钻应含跟踪行: ${out}`);
		const disabled = emptyDeps(dir);
		const out2 = renderTasksDomain(disabled, "orca", NOW);
		assert.ok(out2.includes("桥未启用"), `未启用应明示: ${out2}`);
		const shell = renderTasksDomain(enabled, "shell", NOW);
		assert.ok(shell.includes("检查磁盘空间"), "shell 下钻含目标");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("renderTasksOverview：标签脱敏（凭据形态擦除）不贴命令原文", () => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-tasks-redact-"));
	try {
		const deps = populatedDeps(dir);
		const shellRecord: ShellTaskRecord = {
			schema: 1, id: "st-leak-000001", chatKey: "bot:u:admin",
			goal: "读取 sk-abc1234567890 并写入 /tmp/leak.txt", kind: "diagnosis",
			createdAt: NOW - 60_000, updatedAt: NOW - 30_000, steps: [],
		};
		deps.shell = { listInFlight: () => [shellRecord] };
		const out = renderTasksDomain(deps, "shell", NOW);
		assert.ok(!out.includes("sk-abc1234567890"), "凭据形态应被脱敏");
		assert.ok(!out.includes("/tmp/leak.txt"), "临时路径不应出现在渲染");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

/* ---------------- BRD-051 R4：看板摘要行（/tasks 总览底部） ---------------- */

test("panelBoardSummary：活跃计数行 / 空看板 undefined 零噪音 / 24h 内到期 / renderTasksOverview 接线", () => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-tasks-panel-"));
	try {
		const chatKey = "bot:u:admin";
		// 无文件 → undefined
		assert.equal(panelBoardSummary(dir, chatKey, NOW), undefined);
		// 只有终态卡 → undefined（零噪音）
		const doc = { ownerScope: "scope", updatedAt: NOW, tasks: [
			{ id: "task_done1", title: "已归档", status: "done", revision: 1, createdAt: NOW - 1000, updatedAt: NOW - 1000, timeline: [], comments: [], attachments: [] },
		] };
		const file = path.join(dir, "panel", `${sanitizeId(chatKey)}.json`);
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, JSON.stringify(doc));
		assert.equal(panelBoardSummary(dir, chatKey, NOW), undefined);
		// 活跃 + 临期 → 摘要行
		fs.writeFileSync(file, JSON.stringify({ ...doc, tasks: [
			{ id: "task_r1", title: "进行中卡", status: "in_progress", revision: 1, createdAt: NOW, updatedAt: NOW, timeline: [], comments: [], attachments: [] },
			{ id: "task_r2", title: "阻塞卡", status: "blocked", revision: 1, createdAt: NOW, updatedAt: NOW, timeline: [], comments: [], attachments: [] },
			{ id: "task_r3", title: "临期卡", status: "todo", revision: 1, createdAt: NOW, updatedAt: NOW, timeline: [], comments: [], attachments: [],
				due: { dueAt: NOW + 2 * 60 * 60_000, action: "remind" } },
			{ id: "task_r4", title: "过期不计数", status: "todo", revision: 1, createdAt: NOW, updatedAt: NOW, timeline: [], comments: [], attachments: [],
				due: { dueAt: NOW - 1000, action: "remind", firedAt: NOW } },
			{ id: "task_r5", title: "界外不计数", status: "todo", revision: 1, createdAt: NOW, updatedAt: NOW, timeline: [], comments: [], attachments: [],
				due: { dueAt: NOW + 48 * 60 * 60_000, action: "remind" } },
		] }));
		const line = panelBoardSummary(dir, chatKey, NOW);
		assert.ok(line, "活跃看板返回摘要行");
		assert.match(line!, /任务看板/);
		assert.match(line!, /进行中 1 · 阻塞 1 · 待办 3 · 24h 内到期 1/);
		assert.match(line!, /\/todo 查看/);
		// renderTasksOverview 接线：panelLine 展示在总览底部
		const out = renderTasksOverview(emptyDeps(dir), NOW, undefined, line!);
		assert.ok(out.includes("任务看板"), "总览含看板摘要行");
		const out2 = renderTasksOverview(emptyDeps(dir), NOW);
		assert.ok(!out2.includes("任务看板 ──"), "空看板总览零噪音");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

/* ---------------- ease 域（BRD-052 R8） ---------------- */

test("parseTasksCommand：/tasks ease 单域形态", () => {
	assert.deepEqual(parseTasksCommand("/tasks ease"), { kind: "domain", domain: "ease" });
});

test("renderTasksDomain ease：桥未启用明示；启用后通道行 + 跟踪会话行（停滞 flag/时效标注）", () => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-tasks-ease-"));
	try {
		const off = emptyDeps(dir);
		const offOut = renderTasksDomain(off, "ease", NOW);
		assert.ok(offOut.includes("桥未启用"), `off 明示: ${offOut}`);

		const config = fakeConfig(dir);
		config.ease.bridgeEnabled = true;
		// ease-bridge.json 最小形态：一条跟踪会话（停滞中）+ 事件档 diag。
		writeFileSync(path.join(dir, "ease-bridge.json"), JSON.stringify({
			sessions: [{ sessionId: "sess-ease-0001", chatKey: "bot:u:admin", registeredAt: new Date(NOW - 42 * 60_000).toISOString(), lastEventAt: new Date(NOW - 7 * 3600_000).toISOString(), zombieNotified: true }],
			pendingDiscoveries: [{ chatKey: "bot:u:admin", at: new Date(NOW - 60_000).toISOString() }],
			capability: { schemaVersion: 2, cursorMode: true, checkedAt: new Date(NOW - 30_000).toISOString() },
			diag: { eventsMode: "cursor", easeState: "healthy", lastPollOkAt: new Date(NOW - 20_000).toISOString() },
		}));
		const deps: TasksStatusDeps = { config };
		const out = renderTasksDomain(deps, "ease", NOW);
		assert.ok(out.includes("事件档"), `通道行 mode: ${out}`);
		assert.ok(out.includes("healthy"), `服务态: ${out}`);
		assert.ok(out.includes("发现窗口 1 个在途"), `发现窗口在途: ${out}`);
		assert.ok(out.includes("sess-ease-0001".slice(0, 16)), `跟踪行 sessionId 标签: ${out}`);
		assert.ok(out.includes("已跟踪 42 分钟"), `跟踪时长: ${out}`);
		assert.ok(out.includes("停滞提醒中"), `僵尸 flag: ${out}`);
		assert.ok(out.includes("数据截至"), `时效标注纪律: ${out}`);

		// 空盯守：明示注册入口，绝不静默留白。
		writeFileSync(path.join(dir, "ease-bridge.json"), JSON.stringify({ sessions: [], diag: { eventsMode: "legacy", easeState: "healthy" } }));
		const empty = renderTasksDomain(deps, "ease", NOW);
		assert.ok(empty.includes("无盯守会话"), `空态明示: ${empty}`);
		assert.ok(empty.includes("monitor 档"), `legacy 档明示: ${empty}`);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("renderTasksOverview：ease 域区块恒在（启用=盯守行，未启用=明示）", () => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-tasks-ease-ov-"));
	try {
		// 未启用：明示
		const off = renderTasksOverview(emptyDeps(dir), NOW);
		assert.ok(off.includes("── [ease] ──"), `overview 恒含 ease 区块: ${off}`);
		assert.ok(off.includes("桥未启用"), "ease 未启用在 overview 明示");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
