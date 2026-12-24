/**
 * BRD-038 桥任务跟踪通道行为测试（fake runner 注入，分任务跟进、终态即停）：
 * 零任务零开销 / 窗口发现注册 / 差分终态延迟结算 / 邮箱结算免重推 / agentWait 推一次与
 * null 复位 / 僵尸卡一次 / 心跳不逐轮重推 / 行消失定性注销 / 发现窗口过期 / 状态跨重启持久。
 */
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { readBridgeState, startOrcaBridge, type OrcaBridgeHandle, type OrcaCliRunner } from "../../src/ops/orca-bridge.ts";
import { fakeConfig } from "../helpers.ts";

/** worker-list 行（实测形状：无时间戳字段）。 */
function workerRow(dispatchId: string, over: Partial<{ taskId: string; runId: string; workerState: string; dispatchStatus: string; terminalState: string }> = {}): Record<string, unknown> {
	return {
		dispatchId,
		taskId: over.taskId ?? `task_${dispatchId}`,
		runId: over.runId ?? "run_watch",
		workerState: over.workerState ?? "ready",
		dispatchStatus: over.dispatchStatus ?? "dispatched",
		terminalState: over.terminalState ?? "active",
	};
}

/** fake runner：邮箱可编程（数组或 getter）；worker-list/worker-show/task-list 可编程；记录全部调用。 */
function watchRunner(behavior: {
	inbox?: unknown[] | (() => unknown[]);
	workers?: Record<string, unknown>[] | (() => Record<string, unknown>[]);
	/** dispatchId → observation 对象（缺 key = result 无 observation 字段）。 */
	observations?: Record<string, Record<string, unknown>> | (() => Record<string, Record<string, unknown>>);
	tasks?: Array<{ id?: string; status?: string; task_title?: string }> | (() => Array<{ id?: string; status?: string; task_title?: string }>);
	/** true 时 worker-list 返回失败（模拟 Orca 不可达）。 */
	workerListFail?: boolean | (() => boolean);
	calls: string[][];
}): OrcaCliRunner {
	const readWorkers = (): Record<string, unknown>[] =>
		typeof behavior.workers === "function" ? behavior.workers() : behavior.workers ?? [];
	const readTasks = (): Array<{ id?: string; status?: string; task_title?: string }> =>
		typeof behavior.tasks === "function" ? behavior.tasks() : behavior.tasks ?? [];
	return async (args) => {
		behavior.calls.push([...args]);
		if (args[0] === "terminal" && args[1] === "create") {
			return { ok: true, json: { result: { terminal: { handle: "term_watch" } } } };
		}
		if (args[0] === "orchestration" && args[1] === "inbox") {
			const mail = typeof behavior.inbox === "function" ? (behavior.inbox as () => unknown[])() : behavior.inbox ?? [];
			return { ok: true, json: { result: { messages: mail } } };
		}
		if (args[0] === "orchestration" && args[1] === "worker-list") {
			const fail = typeof behavior.workerListFail === "function" ? behavior.workerListFail() : behavior.workerListFail;
			if (fail) return { ok: false, error: "runtime down" };
			return { ok: true, json: { result: { workers: readWorkers() } } };
		}
		if (args[0] === "orchestration" && args[1] === "worker-show") {
			const id = args[args.indexOf("--dispatch") + 1] ?? "";
			const ob = typeof behavior.observations === "function" ? behavior.observations() : behavior.observations;
			const obs = ob?.[id];
			return { ok: true, json: { result: obs === undefined ? {} : { observation: obs } } };
		}
		if (args[0] === "orchestration" && args[1] === "task-list") {
			return { ok: true, json: { result: { tasks: readTasks() } } };
		}
		return { ok: false, error: `unexpected args: ${args.join(" ")}` };
	};
}

async function withWatchBridge(
	opts: { runner: OrcaCliRunner; seed?: Record<string, unknown> },
	fn: (bridge: NonNullable<ReturnType<typeof startOrcaBridge>>, pushed: string[], stateDir: string) => Promise<void>,
): Promise<void> {
	const stateDir = await mkdtemp(path.join(tmpdir(), "mpb-orca-watch-"));
	if (opts.seed) await writeFile(path.join(stateDir, "orca-bridge.json"), JSON.stringify(opts.seed), "utf8");
	const config = fakeConfig(stateDir);
	try {
		const pushed: string[] = [];
		const bridge = startOrcaBridge({
			config: { ...config, orca: { ...config.orca, bridgeEnabled: true } },
			push: async (text) => { pushed.push(text); },
			runner: opts.runner,
			pollMsOverride: 3_600_000,
		});
		assert.ok(bridge, "bridge should start when enabled");
		try {
			await fn(bridge, pushed, stateDir);
		} finally {
			bridge.stop();
		}
	} finally {
		await rm(stateDir, { recursive: true, force: true });
	}
}

const doneMail = (dispatchId: string): Record<string, unknown> => ({
	id: `msg_done_${dispatchId}`,
	type: "worker_done",
	from: dispatchId,
	to: "run:run_watch",
	subject: "任务完成",
	body: "done body",
	payload: { dispatchId, taskId: `task_${dispatchId}`, outcome: "succeeded", filesModified: ["a.md"] },
});

test("零任务零开销：无注记无跟踪 → tick 不碰 worker-list", async () => {
	const calls: string[][] = [];
	await withWatchBridge({ runner: watchRunner({ calls }) }, async (bridge) => {
		await bridge.tickNow();
		await bridge.tickNow();
		assert.ok(calls.every((c) => !(c[1] === "worker-list")), "无跟踪不应调用 worker-list");
	});
});

test("发现窗口过期（无跟踪）→ 不扫描；注记持久化 lastMutationAt", async () => {
	const calls: string[][] = [];
	const stale = new Date(Date.now() - 31 * 60_000).toISOString();
	await withWatchBridge(
		{ runner: watchRunner({ calls }), seed: { seen: ["m1"], baselined: true, lastMutationAt: stale } },
		async (bridge, _pushed, stateDir) => {
			await bridge.tickNow();
			assert.ok(!calls.some((c) => c[1] === "worker-list"), "窗口过期不应扫描");
			bridge.noteMutation();
			const st = readBridgeState(stateDir);
			assert.ok(st.lastMutationAt && st.lastMutationAt !== stale, "注记应刷新并持久化 lastMutationAt");
		},
	);
});

test("窗口发现注册：新 dispatch 入跟踪表（含 title 补全），注册轮推「进行中」确认卡", async () => {
	const calls: string[][] = [];
	const tasks = [{ id: "task_ctx_1", status: "dispatched", task_title: "实现 slug registry 持久化" }];
	await withWatchBridge(
		{ runner: watchRunner({ calls, workers: [workerRow("ctx_1")], tasks }) },
		async (bridge, pushed, stateDir) => {
			await bridge.tickNow(); // 基线
			bridge.noteMutation();
			await bridge.tickNow(); // 发现注册 + 心跳确认
			const st = readBridgeState(stateDir);
			assert.equal(st.tracked?.length, 1);
			assert.equal(st.tracked?.[0]?.dispatchId, "ctx_1");
			assert.equal(st.tracked?.[0]?.title, "实现 slug registry 持久化", "title 应经 task-list 补全");
			assert.ok(pushed.some((p) => p.includes("任务进行中")), "注册轮应有进行中确认卡");
			assert.ok(calls.some((c) => c[1] === "task-list"), "title 补全应调 task-list");
		},
	);
});

test("差分终态：pending 延迟 2 tick 给邮箱让路，邮箱未到才推结算卡并注销", async () => {
	const calls: string[][] = [];
	let workers = [workerRow("ctx_1")];
	await withWatchBridge(
		{ runner: watchRunner({ calls, workers: () => workers }) },
		async (bridge, pushed, stateDir) => {
			await bridge.tickNow();
			bridge.noteMutation();
			await bridge.tickNow(); // 注册
			workers = [workerRow("ctx_1", { workerState: "succeeded", dispatchStatus: "completed", terminalState: "released" })];
			await bridge.tickNow(); // 终态 → pending（ticks 0→1），不推
			assert.equal(pushed.filter((p) => p.includes("任务完成")).length, 0, "pending 期不应提前推");
			await bridge.tickNow(); // ticks=2 → 结算卡 + 注销
			assert.equal(pushed.filter((p) => p.includes("任务完成")).length, 1);
			assert.ok(pushed.at(-1)?.includes("停止跟进"));
			assert.equal(readBridgeState(stateDir).tracked?.length, 0, "结算后跟踪表应清空");
		},
	);
});

test("邮箱 worker_done 结算：命中跟踪表即注销，差分不再重推终态卡", async () => {
	const calls: string[][] = [];
	let workers = [workerRow("ctx_1")];
	let inbox: unknown[] = [];
	await withWatchBridge(
		{ runner: watchRunner({ calls, workers: () => workers, inbox: () => inbox }) },
		async (bridge, pushed, stateDir) => {
			await bridge.tickNow();
			bridge.noteMutation();
			await bridge.tickNow(); // 注册
			workers = [workerRow("ctx_1", { workerState: "succeeded", dispatchStatus: "completed" })];
			await bridge.tickNow(); // 终态 → pending
			inbox = [doneMail("ctx_1")];
			await bridge.tickNow(); // 邮箱全卡结算 → pending 删除、tracked 注销
			assert.equal(pushed.filter((p) => p.includes("任务完成")).length, 1, "只有邮箱全卡，无差分重推");
			assert.equal(pushed.filter((p) => p.includes("worker 完成")).length, 1);
			assert.equal(readBridgeState(stateDir).tracked?.length, 0);
		},
	);
});

test("agentWait：非 null 推一次，同等待期不重推；null 复位后再次等待可再推", async () => {
	const calls: string[][] = [];
	let observations: Record<string, Record<string, unknown>> = {};
	await withWatchBridge(
		{ runner: watchRunner({ calls, workers: [workerRow("ctx_1")], observations: () => observations }) },
		async (bridge, pushed) => {
			await bridge.tickNow();
			bridge.noteMutation();
			await bridge.tickNow(); // 注册
			observations = { ctx_1: { agentWait: { reason: "permission prompt", hook: "PreToolUse" } } };
			await bridge.tickNow();
			assert.equal(pushed.filter((p) => p.includes("等待人工输入")).length, 1, "首次等待应推卡");
			assert.ok(pushed.some((p) => p.includes("permission prompt")), "证据应入卡");
			await bridge.tickNow();
			assert.equal(pushed.filter((p) => p.includes("等待人工输入")).length, 1, "同等待期不重推");
			observations = { ctx_1: { agentWait: null } };
			await bridge.tickNow(); // 复位（无推送）
			observations = { ctx_1: { agentWait: { reason: "again" } } };
			await bridge.tickNow();
			assert.equal(pushed.filter((p) => p.includes("等待人工输入")).length, 2, "复位后再次等待应再推");
		},
	);
});

test("僵尸兜底：注册超 6h 推一次长时间无进展卡（预置跟踪表跨重启恢复）", async () => {
	const calls: string[][] = [];
	const old = new Date(Date.now() - 7 * 3_600_000).toISOString();
	const seed = {
		seen: [], baselined: true,
		tracked: [{ dispatchId: "ctx_old", taskId: "task_old", runId: "run_watch", registeredAt: old, lastEventAt: old }],
	};
	await withWatchBridge(
		{ runner: watchRunner({ calls, workers: [workerRow("ctx_old", { taskId: "task_old" })] }), seed },
		async (bridge, pushed) => {
			await bridge.tickNow(); // 恢复跟踪 + 僵尸卡 + 心跳
			assert.equal(pushed.filter((p) => p.includes("长时间无进展")).length, 1);
			await bridge.tickNow();
			assert.equal(pushed.filter((p) => p.includes("长时间无进展")).length, 1, "僵尸卡只推一次");
		},
	);
});

test("行消失 3 tick：task-list 证实完成 → 结算卡；无法定性 → 跟踪丢失卡", async () => {
	const calls: string[][] = [];
	const old = new Date(Date.now() - 60_000).toISOString();
	let tasks: Array<{ id?: string; status?: string; task_title?: string }> = [{ id: "task_gone", status: "running", task_title: "t" }];
	await withWatchBridge(
		{
			runner: watchRunner({ calls, workers: [], tasks: () => tasks }),
			seed: { seen: [], baselined: true, tracked: [{ dispatchId: "ctx_gone", taskId: "task_gone", runId: "run_watch", registeredAt: old, lastEventAt: old }] },
		},
		async (bridge, pushed) => {
			await bridge.tickNow(); // missingTicks=1
			await bridge.tickNow(); // missingTicks=2
			assert.equal(pushed.filter((p) => p.includes("跟踪丢失")).length, 0, "未达 3 tick 不注销");
			await bridge.tickNow(); // missingTicks=3 → task-list running → 丢失卡
			assert.equal(pushed.filter((p) => p.includes("跟踪丢失")).length, 1);
			void tasks; // tasks 由闭包 mock 持有；完成定性证实用下一独立用例覆盖
		},
	);
});

test("行消失且 task-list 证实 completed → 成功结算卡（不误报丢失）", async () => {
	const calls: string[][] = [];
	const old = new Date(Date.now() - 60_000).toISOString();
	await withWatchBridge(
		{
			runner: watchRunner({ calls, workers: [], tasks: [{ id: "task_g2", status: "completed", task_title: "t" }] }),
			seed: { seen: [], baselined: true, tracked: [{ dispatchId: "ctx_g2", taskId: "task_g2", runId: "run_watch", registeredAt: old, lastEventAt: old }] },
		},
		async (bridge, pushed) => {
			await bridge.tickNow();
			await bridge.tickNow();
			await bridge.tickNow();
			await bridge.tickNow();
			assert.equal(pushed.filter((p) => p.includes("任务完成")).length, 1);
			assert.equal(pushed.filter((p) => p.includes("跟踪丢失")).length, 0);
		},
	);
});

test("心跳不逐轮重推：注册轮一张后，紧邻 tick 静默（lastPushAt 节拍）", async () => {
	const calls: string[][] = [];
	await withWatchBridge(
		{ runner: watchRunner({ calls, workers: [workerRow("ctx_h")], tasks: [] }) },
		async (bridge, pushed) => {
			await bridge.tickNow();
			bridge.noteMutation();
			await bridge.tickNow(); // 注册 + 首张进行中卡（lastPushAt=0）
			assert.equal(pushed.filter((p) => p.includes("任务进行中")).length, 1);
			await bridge.tickNow();
			await bridge.tickNow();
			assert.equal(pushed.filter((p) => p.includes("任务进行中")).length, 1, "节拍内不重推心跳");
		},
	);
});

test("失败终态：差分结算卡带 Orca 原文状态与排障指引", async () => {
	const calls: string[][] = [];
	let workers = [workerRow("ctx_f")];
	await withWatchBridge(
		{ runner: watchRunner({ calls, workers: () => workers }) },
		async (bridge, pushed) => {
			await bridge.tickNow();
			bridge.noteMutation();
			await bridge.tickNow();
			workers = [workerRow("ctx_f", { workerState: "failed", dispatchStatus: "failed" })];
			await bridge.tickNow();
			await bridge.tickNow();
			const card = pushed.find((p) => p.includes("任务失败"));
			assert.ok(card, "失败结算卡应推送");
			assert.ok(card.includes("failed"), "应带 Orca 原文状态");
			assert.ok(card.includes("worker-read"), "应带排障指引");
		},
	);
});

// ===== 切分后覆盖缺口补齐（runTrackerTick 分支对照，2026-12） =====

test("窗口关闭后清理 originChatKey/pendingOrigins（防陈旧全局目标劫持）", async () => {
	const calls: string[][] = [];
	const stale = new Date(Date.now() - 31 * 60_000).toISOString();
	await withWatchBridge(
		{
			runner: watchRunner({ calls }),
			seed: {
				seen: [], baselined: true, lastMutationAt: stale,
				originChatKey: "wecom:bot:u:alice",
				pendingOrigins: [{ chatKey: "wecom:bot:u:bob", at: stale }],
			},
		},
		async (bridge, _pushed, stateDir) => {
			await bridge.tickNow(); // 窗口已过期：先清理 origin 再走零开销出口
			const st = readBridgeState(stateDir);
			assert.equal(st.originChatKey, undefined, "窗口关闭应清 originChatKey");
			assert.equal(st.pendingOrigins?.length, 0, "窗口关闭应清 pendingOrigins");
		},
	);
});

test("pendingOrigins FIFO 认领：A/B 两次派发各归其 origin（B 不覆盖 A）", async () => {
	const calls: string[][] = [];
	await withWatchBridge(
		{ runner: watchRunner({ calls, workers: [workerRow("ctx_a"), workerRow("ctx_b")], tasks: [] }) },
		async (bridge, _pushed, stateDir) => {
			await bridge.tickNow(); // 基线
			bridge.noteMutation("wecom:bot:u:alice");
			bridge.noteMutation("wecom:bot:u:bob");
			await bridge.tickNow(); // 窗口注册：ctx_a shift 认领 alice，ctx_b shift 认领 bob
			const st = readBridgeState(stateDir);
			const a = st.tracked?.find((t) => t.dispatchId === "ctx_a");
			const b = st.tracked?.find((t) => t.dispatchId === "ctx_b");
			assert.equal(a?.originChatKey, "wecom:bot:u:alice", "先派发的 origin 归先发现的行");
			assert.equal(b?.originChatKey, "wecom:bot:u:bob", "后续派发按 FIFO 认领，不覆盖前者");
		},
	);
});

test("窗口内只注册在途行：终态行不跟踪", async () => {
	const calls: string[][] = [];
	await withWatchBridge(
		{
			runner: watchRunner({
				calls,
				workers: [workerRow("ctx_live"), workerRow("ctx_done", { workerState: "succeeded", dispatchStatus: "completed" })],
				tasks: [],
			}),
		},
		async (bridge, _pushed, stateDir) => {
			await bridge.tickNow();
			bridge.noteMutation();
			await bridge.tickNow();
			const st = readBridgeState(stateDir);
			assert.equal(st.tracked?.length, 1, "终态行不入跟踪表");
			assert.equal(st.tracked?.[0]?.dispatchId, "ctx_live");
		},
	);
});

test("未知状态 fail-open 续跟：不结算不注销（不误报）", async () => {
	const calls: string[][] = [];
	let workers = [workerRow("ctx_u")];
	await withWatchBridge(
		{ runner: watchRunner({ calls, workers: () => workers }) },
		async (bridge, pushed, stateDir) => {
			await bridge.tickNow();
			bridge.noteMutation();
			await bridge.tickNow(); // 注册
			workers = [workerRow("ctx_u", { workerState: "mystery_state", dispatchStatus: "in_a_far_galaxy" })];
			await bridge.tickNow();
			await bridge.tickNow();
			assert.equal(pushed.filter((p) => p.includes("任务完成")).length, 0, "未知状态不应误报完成");
			assert.equal(pushed.filter((p) => p.includes("任务失败")).length, 0, "未知状态不应误报失败");
			assert.equal(readBridgeState(stateDir).tracked?.length, 1, "未知状态按在途续跟");
		},
	);
});

test("worker-list 失败整 tick 静默：不误结算；恢复后差分照常", async () => {
	const calls: string[][] = [];
	let down = false;
	let workers = [workerRow("ctx_q")];
	await withWatchBridge(
		{ runner: watchRunner({ calls, workers: () => workers, workerListFail: () => down }) },
		async (bridge, pushed, stateDir) => {
			await bridge.tickNow();
			bridge.noteMutation();
			await bridge.tickNow(); // 注册
			workers = [workerRow("ctx_q", { workerState: "succeeded", dispatchStatus: "completed" })];
			down = true;
			await bridge.tickNow(); // Orca 不可达：整 tick 静默（pending 不进、不结算）
			await bridge.tickNow();
			assert.equal(pushed.filter((p) => p.includes("任务完成")).length, 0, "不可达期间不误结算");
			assert.equal(readBridgeState(stateDir).tracked?.length, 1, "跟踪不清零");
			down = false;
			await bridge.tickNow(); // 恢复：终态 → pending（ticks=1 不推）
			await bridge.tickNow(); // ticks=2 → 结算卡 + 注销
			assert.equal(pushed.filter((p) => p.includes("任务完成")).length, 1, "恢复后差分照常结算");
		},
	);
});

test("agentWait 探测预算：每 tick 最老 4 个，预算外（最新）不探测", async () => {
	const calls: string[][] = [];
	const ids = ["ctx_p1", "ctx_p2", "ctx_p3", "ctx_p4", "ctx_p5"];
	const seed = {
		seen: [], baselined: true,
		tracked: ids.map((id, i) => ({
			dispatchId: id, taskId: `task_${id}`, runId: "run_watch",
			registeredAt: new Date(Date.now() - 60_000 + i * 1000).toISOString(),
			lastEventAt: new Date(Date.now() - 60_000).toISOString(),
		})),
	};
	await withWatchBridge(
		{
			runner: watchRunner({
				calls,
				workers: ids.map((id) => workerRow(id, { taskId: `task_${id}` })),
				observations: { ctx_p5: { agentWait: { reason: "nobody home" } } },
			}),
			seed,
		},
		async (bridge, pushed) => {
			await bridge.tickNow(); // registeredAt 最老优先：p1..p4 探测，p5 在预算外
			const probes = calls.filter((c) => c[1] === "worker-show").map((c) => c[c.indexOf("--dispatch") + 1]);
			assert.equal(probes.length, 4, "探测预算上限 4 个");
			assert.ok(!probes.includes("ctx_p5"), "最新行在预算外不被探测");
			assert.equal(pushed.filter((p) => p.includes("等待人工输入")).length, 0, "预算外的等待不触发卡");
		},
	);
});
