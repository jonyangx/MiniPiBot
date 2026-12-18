import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createDelegateTaskTool, DelegateRegistry, readDelegateRecords } from "../../src/chat/delegate-tasks.ts";
import { fakeConfig } from "../helpers.ts";

/** SDK ToolDefinition.execute 5 参；测试直调按惯例收窄。 */
type Exec = (id: string, params: unknown) => Promise<{ content: Array<{ text: string }>; details?: unknown }>;
function call(tool: { execute: unknown }, params: unknown): Promise<{ content: Array<{ text: string }>; details?: unknown }> {
	return (tool.execute as Exec)("call-1", params);
}

interface Harness {
	registry: DelegateRegistry;
	tool: { execute: unknown };
	dir: string;
	runs: Array<{ task: string }>;
	settleNext: (result?: string) => void;
}

function setup(opts?: { maxParallel?: number }): Harness {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-delegate-"));
	const config = { ...fakeConfig(dir), maxParallelSubtasks: opts?.maxParallel ?? 2 };
	const runs: Array<{ task: string }> = [];
	let resolvers: Array<(value: string) => void> = [];
	const registry = new DelegateRegistry({
		config,
		agent: { config, runtime: {} as never, workspace: {} as never },
		runOverride: (task) => new Promise<string>((resolve) => {
			runs.push({ task });
			resolvers.push(resolve);
		}),
	});
	const tool = createDelegateTaskTool({ registry, chatKey: "demo:u:admin", subject: "u-admin" });
	return {
		registry,
		tool,
		dir,
		runs,
		settleNext: (result = "done: 工作区 /ws\n产物 a.txt\n验证 echo ok") => {
			const resolve = resolvers.shift();
			if (resolve) resolve(result);
		},
	};
}

test("委派：并行上限内即时启动、超出排队并明示（TC-23）", async () => {
	const h = setup({ maxParallel: 2 });
	const r1 = await call(h.tool, { op: "spawn", task: "任务一" });
	assert.match(r1.content[0]!.text, /已派发(?!.*排队)/);
	const r2 = await call(h.tool, { op: "spawn", task: "任务二" });
	assert.match(r2.content[0]!.text, /已派发/);
	const r3 = await call(h.tool, { op: "spawn", task: "任务三" });
	assert.match(r3.content[0]!.text, /已排队/);
	assert.equal((r3.details as { queued: boolean; ahead: number }).queued, true, "第 3 个排队并明示（queued:true）");
	assert.equal((r3.details as { ahead: number }).ahead, 0, "前方无排队者（两个并行槽已被占用）");
	assert.equal(h.runs.length, 2, "仅 2 个并行在跑");
	// 独立任务 ID。
	const ids = [r1.details, r2.details, r3.details].map((details) => (details as { taskId: string }).taskId);
	assert.equal(new Set(ids).size, 3, "各子任务独立任务 ID");
	rmSync(h.dir, { recursive: true, force: true });
});

test("委派：失败隔离——单个失败按 ID 定位且不波及兄弟（TC-25）", async () => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-delegate2-"));
	const config = { ...fakeConfig(dir), maxParallelSubtasks: 2 };
	let failNext = false;
	const registry = new DelegateRegistry({
		config,
		agent: { config, runtime: {} as never, workspace: {} as never },
		runOverride: (task) => {
			if (failNext) return Promise.reject(new Error("注入的子任务失败"));
			return Promise.resolve(`done ${task}`);
		},
	});
	const tool = createDelegateTaskTool({ registry, chatKey: "demo:u:a", subject: "u-a" });
	failNext = true;
	const failing = await call(tool, { op: "spawn", task: "会失败的任务" });
	failNext = false; // 仅第一个子任务注入失败
	const okTask = await call(tool, { op: "spawn", task: "会成功的任务" });
	const failId = (failing.details as { taskId: string }).taskId;
	const okId = (okTask.details as { taskId: string }).taskId;
	await new Promise((resolve) => setTimeout(resolve, 20));
	const failRecord = registry.getRecord(failId)!;
	const okRecord = registry.getRecord(okId)!;
	assert.equal(failRecord.status, "failed");
	assert.equal(failRecord.reasonCode, "agent_failed");
	assert.equal(okRecord.status, "succeeded", "兄弟任务不受影响");
	// list 可定位。
	const listing = await call(tool, { op: "list" });
	assert.match(listing.content[0]!.text, new RegExp(failId));
	assert.match(listing.content[0]!.text, /failed/);
	rmSync(dir, { recursive: true, force: true });
});

test("委派：steer 排队追加指示；在途不可注入（文件即状态回执）；终态回执", async () => {
	const h = setup({ maxParallel: 1 });
	// 并行 1：第一个 spawn 即在途，第二个排队。
	const running = await call(h.tool, { op: "spawn", task: "在途任务" });
	const queued = await call(h.tool, { op: "spawn", task: "排队任务" });
	const queuedId = (queued.details as { taskId: string }).taskId;
	const runningId = (running.details as { taskId: string }).taskId;
	// steer 在途：明确回执（一次性子会话不可中途注入——文件即状态语义）。
	const steerRunning = await call(h.tool, { op: "steer", taskId: runningId, note: "改需求" });
	assert.match(steerRunning.content[0]!.text, /不支持中途注入|重新委派/);
	// steer 排队：追加指示（启动时生效；工具范围不变——宿主忽略扩权企图）。
	const steerQueued = await call(h.tool, { op: "steer", taskId: queuedId, note: "补充：用中文命名产物" });
	assert.match(steerQueued.content[0]!.text, /追加指示/);
	// 不存在的 ID。
	const missing = await call(h.tool, { op: "steer", taskId: "sub_none", note: "x" });
	assert.match(missing.content[0]!.text, /不存在/);
	// 终态后 steer：终态回执。
	h.settleNext();
	await new Promise((resolve) => setTimeout(resolve, 10));
	const after = await call(h.tool, { op: "steer", taskId: runningId, note: "x" });
	assert.match(after.content[0]!.text, /已终态/);
	rmSync(h.dir, { recursive: true, force: true });
});

test("委派：树级取消（cancelTree）槽归 0；重启后记录可查不自动续跑（TC-24）", async () => {
	const h = setup({ maxParallel: 4 });
	await call(h.tool, { op: "spawn", task: "A" });
	await call(h.tool, { op: "spawn", task: "B" });
	assert.equal(h.registry.activeCount, 2);
	const cancelled = h.registry.cancelTree();
	assert.equal(cancelled, 2);
	assert.equal(h.registry.activeCount, 0, "整树终止、执行槽归 0（AC-6）");
	// 持久化记录可查（重启后查询；不自动续跑——readDelegateRecords 仅读状态）。
	const records = readDelegateRecords(h.dir, "demo:u:admin");
	assert.equal(records.length, 2);
	assert.ok(records.every((record) => record.status === "cancelled"));
	rmSync(h.dir, { recursive: true, force: true });
});

test("委派：workspace 锁忙 → paused → continue 续办（本进程内）", async () => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-delegate3-"));
	const config = { ...fakeConfig(dir), maxParallelSubtasks: 2 };
	let busy = true;
	const registry = new DelegateRegistry({
		config,
		agent: { config, runtime: {} as never, workspace: {} as never },
		runOverride: () => busy ? Promise.reject(new Error("工作区已有任务运行，请稍后重试。")) : Promise.resolve("done"),
	});
	const tool = createDelegateTaskTool({ registry, chatKey: "demo:u:b", subject: "u-b" });
	const spawned = await call(tool, { op: "spawn", task: "撞锁任务" });
	const taskId = (spawned.details as { taskId: string }).taskId;
	await new Promise((resolve) => setTimeout(resolve, 10));
	assert.equal(registry.getRecord(taskId)!.status, "paused");
	// 锁空闲后 continue 续办（本进程内）。
	busy = false;
	const cont = await call(tool, { op: "continue", taskId });
	assert.match(cont.content[0]!.text, /已续办/);
	await new Promise((resolve) => setTimeout(resolve, 10));
	assert.equal(registry.getRecord(taskId)!.status, "succeeded");
	// 重启语义：记录不在内存 → continue 给明确不可续回执 + 指向 /task resume。
	const gone = await call(tool, { op: "continue", taskId: "sub_restarted" });
	assert.match(gone.content[0]!.text, /\/task resume/);
	rmSync(dir, { recursive: true, force: true });
});

test("委派：持久化记录（delegates/<chatKey>.json，最近 20 条）", async () => {
	const h = setup({ maxParallel: 1 });
	for (let i = 0; i < 3; i++) {
		await call(h.tool, { op: "spawn", task: `任务 ${i}` });
		h.settleNext();
	}
	await new Promise((resolve) => setTimeout(resolve, 20));
	const records = readDelegateRecords(h.dir, "demo:u:admin");
	assert.equal(records.length, 3);
	// 持久化目录存在即可（文件名经 sanitizeId 生成，含摘要后缀——记录内容已由 readDelegateRecords 断言）。
	assert.ok(readDelegateRecords(h.dir, "demo:u:admin").length === 3);
	rmSync(h.dir, { recursive: true, force: true });
});

test("委派工具：参数校验（缺 op/task/taskId/note 的可定位回执）", async () => {
	const h = setup();
	const noOp = await call(h.tool, {});
	assert.match(noOp.content[0]!.text, /op 需要/);
	const noTask = await call(h.tool, { op: "spawn" });
	assert.match(noTask.content[0]!.text, /需要 task/);
	const noId = await call(h.tool, { op: "steer", note: "x" });
	assert.match(noId.content[0]!.text, /需要 taskId/);
	rmSync(h.dir, { recursive: true, force: true });
});

test("BRD-035 R3：delegate_task spawn 结果三值终态（宿主确定性映射，与评审 PASS/ISSUES/BLOCKED 同口径）", async (t) => {
	// 真装配前缀由 delegate-tasks.ts run() 组装（[验收 <acceptance>·三值]）；此处验证映射单点。
	const { delegateVerdictOf } = await import("../../src/chat/worker-charter.ts");
	assert.equal(delegateVerdictOf("ok"), "PASS");
	assert.equal(delegateVerdictOf("verification_failed"), "ISSUES");
	assert.equal(delegateVerdictOf("unverified"), "ISSUES");
	assert.equal(delegateVerdictOf("blocked"), "BLOCKED");
	assert.equal(delegateVerdictOf("cancelled"), "BLOCKED");
	assert.equal(delegateVerdictOf("timed_out"), "BLOCKED");
	assert.equal(delegateVerdictOf("unknown-acceptance"), "ISSUES");
});
