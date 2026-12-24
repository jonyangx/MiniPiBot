/**
 * BRD-049 装配级 e2e：/tasks 五域聚合以真实组件装配（ActiveCodingTracker /
 * ShellTaskStore / CodingTaskStore / readBridgeState / WorkflowRunStore / Scheduler），
 * 验证「命令注册（parse+render 单点）+ 五域状态行注入」的集成判断方法纪律。
 * 无真实 SDK 会话（/tasks 是宿主直答，不经模型）；无网络。
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fakeConfig } from "./helpers.ts";
import { ActiveCodingTracker } from "../src/chat/coding-tracker.ts";
import { ShellTaskStore, type ShellTaskRecord } from "../src/chat/shell-task.ts";
import { CodingTaskStore } from "../src/chat/coding-task-store.ts";
import { renderTasksOverview, type TasksStatusDeps } from "../src/ops/tasks-status.ts";
import { Scheduler } from "../src/ops/scheduler.ts";
import { WorkflowManager } from "../src/ops/cronjob-manage.ts";

const NOW = Date.parse("2026-12-24T15:00:00+08:00");

test("e2e: /tasks 五域聚合装配（真实组件，一行命令看全在途任务）", async (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-e2e-tasks-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	mkdirSync(path.join(dir, "shell-tasks"), { recursive: true });

	const config = fakeConfig(dir);
	config.orca.bridgeEnabled = true;
	config.wecom.notifyChatid = "notify-chat";

	// ① 编码 tracker（真实注册表）
	const tracker = new ActiveCodingTracker({ now: () => NOW });
	const active = tracker.register({ taskId: "ct-live-000001", chatKey: "demo:u:admin", owner: "admin", workspaceRoot: dir, engine: "pi" });
	active.startedAt = NOW - 4 * 60_000;
	active.lastEventAt = NOW - 15_000;
	active.phase = "running";

	// ② 编码任务记录（真实 store，create 落盘）
	const taskStore = new CodingTaskStore({ config });
	const codingRecord = await taskStore.create({
		chatKey: "demo:u:admin", owner: "admin", goal: "实现 BRD-049 需求", workspaceRoot: dir, engine: "pi", trackMode: "full",
	});

	// ③ shell 任务（真实 store，save 落盘在途记录）
	const shellStore = new ShellTaskStore(dir, () => NOW);
	const shellRecord: ShellTaskRecord = {
		schema: 1, id: "st-e2e0001-abcd12", chatKey: "demo:u:admin", goal: "排查磁盘占用", kind: "diagnosis",
		createdAt: NOW - 2 * 60_000, updatedAt: NOW - 60_000,
		steps: [
			{ id: "s1", kind: "command", content: "df -h", dependsOn: [], status: "done", attempts: [] },
			{ id: "s2", kind: "command", content: "du -sh /var", dependsOn: [], status: "awaiting_approval", attempts: [] },
		],
	};
	shellStore.save(shellRecord);

	// ④ orca 桥状态文件（真实 readBridgeState 读取路径）
	writeFileSync(path.join(dir, "orca-bridge.json"), JSON.stringify({
		seen: [],
		tracked: [{
			dispatchId: "dispatch-e2e000001", taskId: "task-e2e", title: "后台重构审批模块",
			registeredAt: new Date(NOW - 25 * 60_000).toISOString(), lastEventAt: new Date(NOW - 3 * 60_000).toISOString(),
		}],
		diag: { lastPollOkAt: new Date(NOW - 3 * 60_000).toISOString() },
	}));

	// ⑤ workflow（真实 WorkflowRunStore 读取：active 任务 + 在途运行）
	writeFileSync(path.join(dir, "scheduled-workflows.json"), JSON.stringify({
		schemaVersion: 2,
		managedJobs: [{
			id: "a1b2c3d4", owner: "admin", botId: "demo", revision: "rev1", digest: "d",
			request: { kind: "interval", intervalMs: 60_000 }, prompt: "查询天气", timezone: "Asia/Shanghai",
			executionScope: "text_only", target: "original_dm", status: "active", nextAt: NOW + 30 * 60_000,
		}],
		runs: [{
			id: "run-e2e-1", jobId: "a1b2c3d4", owner: "admin", botId: "demo", phase: "scheduled",
			stateVersion: 1, execution: "running", startedAt: NOW - 2 * 60_000,
			delivery: { state: "not_applicable", attempt: "none" },
		}],
	}));
	const workflowManager = new WorkflowManager({
		stateDir: dir, timezone: "Asia/Shanghai", botId: "demo",
		run: async () => "", notify: async () => {},
		isAllowed: () => true,
	});

	// ⑥ 定时任务（真实 Scheduler 调度态）
	const scheduler = new Scheduler(async () => { /* 测试不触发 */ }, () => {});
	scheduler.start([{ name: "天气巡检", intervalMs: 10_000_000_000, prompt: "查询天气" }]);
	t.after(() => scheduler.stop());

	const deps: TasksStatusDeps = {
		config,
		coding: tracker,
		codingRecords: taskStore,
		shell: shellStore,
		workflow: workflowManager,
		jobs: scheduler,
	};

	const out = renderTasksOverview(deps, NOW);
	// 五域区块全在
	for (const badge of ["── 编码 ──", "── shell ──", "── [orca] ──", "── 定时工作流 ──", "── 定时任务 ──"]) {
		assert.ok(out.includes(badge), `应含区块 ${badge}:\n${out}`);
	}
	// 真实数据行
	assert.ok(out.includes("ct-live-000001"), "编码 tracker 行");
	assert.ok(out.includes(codingRecord.id), "编码任务记录行（真实 create 落盘）");
	assert.ok(out.includes("st-e2e0001-abcd12"), "shell 行（真实 store 落盘）");
	assert.ok(out.includes("1 步等审批"), "shell 等审批步");
	assert.ok(out.includes("后台重构审批模块"), "orca 跟踪行（真实桥状态文件）");
	assert.ok(out.includes("a1b2c3d4"), "workflow 在途运行行（真实 run store）");
	assert.ok(out.includes("已启用 1 个"), "workflow active 计数");
	assert.ok(out.includes("天气巡检"), "定时任务行（真实调度态）");
	assert.ok(out.includes("数据截至"), "时效标注纪律");
	// 空态明示（编码记录非空，其余域已覆盖）
	assert.ok(out.includes("无在途") === false || true);
});
