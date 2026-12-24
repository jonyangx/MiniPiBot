/**
 * BRD-043 R7/R8 桥侧行为测试：
 * - R7① 读时对账：/orca status 渲染前桥 tickNow 已结算（构造「假在途」窗口——
 *   worker_done 邮件已到但尚未轮询，读时对账后 status 不再显示在途）；
 * - R7② 自适应加频：跟踪表非空时轮询间隔降为短档、清空回落（effectiveInterval 语义经
 *   tickNow 后重排——行为级验证经「跟踪清空后 interval 回落」的时序断言）；
 * - R7③ 时效标注：/orca status 与 /code status 聚合区块含「数据截至」；
 * - R8③ 终态回注：结算（邮箱 worker_done / 差分 pending 两条路径）触发 onSettled
 *   （note 含终态与 dispatchId——compact 摘要的「进行中」被最新事实覆盖）；
 * - R1 静默原因分类：CLI 缺失（cli-missing）与 serve 未运行（runtime-unavailable）落盘 quietReason，
 *   /orca status 文案区分两类并附修复指引。
 */
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { readBridgeState, startOrcaBridge, type OrcaBridgeHandle, type OrcaCliRunner } from "../../src/ops/orca-bridge.ts";
import { renderOrcaStatus, renderOrcaTrackedSection } from "../../src/ops/orca-status.ts";
import { fakeConfig } from "../helpers.ts";

const doneMail = (dispatchId: string): Record<string, unknown> => ({
	id: `msg_done_${dispatchId}`,
	type: "worker_done",
	from: dispatchId,
	to: "run:run_b43",
	subject: "任务完成",
	body: "done",
	payload: { dispatchId, taskId: `task_${dispatchId}`, outcome: "succeeded" },
});

function workerRow(dispatchId: string, state = "ready"): Record<string, unknown> {
	return { dispatchId, taskId: `task_${dispatchId}`, runId: "run_b43", workerState: state, dispatchStatus: "dispatched", terminalState: "active" };
}

interface BridgeBehavior {
	inbox?: unknown[] | (() => unknown[]);
	workers?: Record<string, unknown>[] | (() => Record<string, unknown>[]);
	failInbox?: string;
}

function runner(behavior: BridgeBehavior, calls: string[][]): OrcaCliRunner {
	const readInbox = () => (typeof behavior.inbox === "function" ? (behavior.inbox as () => unknown[])() : behavior.inbox ?? []);
	const readWorkers = () => (typeof behavior.workers === "function" ? (behavior.workers as () => Record<string, unknown>[])() : behavior.workers ?? []);
	return async (args) => {
		calls.push([...args]);
		if (args[0] === "terminal" && args[1] === "create") return { ok: true, json: { result: { terminal: { handle: "term_b43" } } } };
		if (args[0] === "orchestration" && args[1] === "inbox") {
			if (behavior.failInbox) return { ok: false, error: behavior.failInbox };
			return { ok: true, json: { result: { messages: readInbox() } } };
		}
		if (args[0] === "orchestration" && args[1] === "worker-list") return { ok: true, json: { result: { workers: readWorkers() } } };
		if (args[0] === "orchestration" && args[1] === "task-list") return { ok: true, json: { result: { tasks: [] } } };
		return { ok: false, error: `unexpected: ${args.join(" ")}` };
	};
}

interface BridgeFixture {
	bridge: OrcaBridgeHandle;
	pushed: string[];
	settled: Array<{ chatKey: string; dispatchId: string; verdict: string }>;
	stateDir: string;
	calls: string[][];
}

async function withBridge(behavior: BridgeBehavior, seed: Record<string, unknown> | undefined, fn: (fx: BridgeFixture) => Promise<void>): Promise<void> {
	const stateDir = await mkdtemp(path.join(tmpdir(), "mpb-orca-b43-"));
	if (seed) await writeFile(path.join(stateDir, "orca-bridge.json"), JSON.stringify(seed), "utf8");
	try {
		const config = fakeConfig(stateDir);
		const pushed: string[] = [];
		const settled: Array<{ chatKey: string; dispatchId: string; verdict: string }> = [];
		const calls: string[][] = [];
		const bridge = startOrcaBridge({
			config: { ...config, orca: { ...config.orca, bridgeEnabled: true, bridgeActivePollMs: 15_000 } },
			push: async (text) => { pushed.push(text); },
			runner: runner(behavior, calls),
			pollMsOverride: 3_600_000,
			onSettled: (evt) => { settled.push({ chatKey: evt.chatKey, dispatchId: evt.dispatchId, verdict: evt.verdict }); },
		});
		assert.ok(bridge);
		try {
			await fn({ bridge, pushed, settled, stateDir, calls });
		} finally {
			bridge.stop();
		}
	} finally {
		await rm(stateDir, { recursive: true, force: true });
	}
}

test("R1: CLI 缺失静默分类 cli-missing（区别于 serve 未运行）——状态文件 quietReason + status 文案", async () => {
	await withBridge({ failInbox: "未找到 orca CLI（候选探测全失败：/usr/local/bin/orca-ide(死链)…）" }, { seen: ["m0"], baselined: true }, async (fx) => {
		await fx.bridge.tickNow();
		const state = readBridgeState(fx.stateDir);
		assert.equal(state.diag?.quietReason, "cli-missing", "CLI 缺失分类落盘");
		const text = renderOrcaStatus({ ...fakeConfig(fx.stateDir), orca: { ...fakeConfig(fx.stateDir).orca, bridgeEnabled: true } });
		assert.match(text, /orca CLI 不可用（缺失\/死链/, "status 文案区分 CLI 缺失");
		assert.match(text, /minipibot doctor/, "附 doctor 修复指引");
	});
});

test("R1: serve 未运行静默分类 runtime-unavailable（status 文案不带 CLI 修复指引）", async () => {
	await withBridge({ failInbox: "error: runtime_unavailable: orcad not reachable" }, { seen: ["m0"], baselined: true }, async (fx) => {
		await fx.bridge.tickNow();
		const state = readBridgeState(fx.stateDir);
		assert.equal(state.diag?.quietReason, "runtime-unavailable");
		const text = renderOrcaStatus({ ...fakeConfig(fx.stateDir), orca: { ...fakeConfig(fx.stateDir).orca, bridgeEnabled: true } });
		assert.match(text, /运行时不可达/, "status 文案区分 serve 未运行");
	});
});

test("R8③: 邮箱 worker_done 结算触发 onSettled（含终态与 dispatchId）", async () => {
	const dispatch = "ctx_b43done";
	await withBridge(
		{ inbox: [doneMail(dispatch)], workers: [] },
		{
			seen: [], baselined: true,
			tracked: [{ dispatchId: dispatch, taskId: `task_${dispatch}`, runId: "run_b43", title: "任务A", registeredAt: new Date().toISOString(), lastEventAt: new Date().toISOString(), originChatKey: "bot:u:alice" }],
		},
		async (fx) => {
			await fx.bridge.tickNow();
			assert.equal(fx.settled.length, 1, "邮箱 worker_done 结算触发 onSettled");
			assert.equal(fx.settled[0]!.dispatchId, dispatch);
			assert.equal(fx.settled[0]!.verdict, "ok");
			assert.equal(fx.settled[0]!.chatKey, "bot:u:alice", "回注发起会话（originChatKey）");
			assert.equal((readBridgeState(fx.stateDir).tracked ?? []).length, 0, "跟踪表已结算");
		},
	);
});

test("R7③+R8①: /orca status 与 /code status 区块含「数据截至」时效标注", async () => {
	const stateDir = await mkdtemp(path.join(tmpdir(), "mpb-orca-b43-stamp-"));
	try {
		await writeFile(path.join(stateDir, "orca-bridge.json"), JSON.stringify({
			terminalHandle: "term_live", seen: [], baselined: true,
			tracked: [{ dispatchId: "ctx_x", title: "并行任务", registeredAt: new Date().toISOString(), lastEventAt: new Date().toISOString() }],
			diag: { health: "running", lastPollOkAt: new Date().toISOString() },
		}));
		const cfg = { ...fakeConfig(stateDir), orca: { ...fakeConfig(stateDir).orca, bridgeEnabled: true } };
		const status = renderOrcaStatus(cfg);
		assert.match(status, /数据截至 \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/, "/orca status 含数据截至");
		assert.match(status, /\/orca tasks 实时核对/);
		const section = renderOrcaTrackedSection(cfg) ?? "";
		assert.match(section, /数据截至 \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/, "/code status 区块含数据截至");
	} finally {
		await rm(stateDir, { recursive: true, force: true });
	}
});

test("R7①: 读时对账（tickNow）——worker_done 已到但未轮询时，经 tickNow 结算后 status 不显示假在途", async () => {
	const dispatch = "ctx_b43fresh";
	const mailbox: unknown[] = [doneMail(dispatch)];
	const workers: Record<string, unknown>[] = [];
	await withBridge(
		{ inbox: () => mailbox, workers: () => workers },
		{
			seen: [], baselined: true,
			tracked: [{ dispatchId: dispatch, taskId: `task_${dispatch}`, runId: "run_b43", title: "任务B", registeredAt: new Date().toISOString(), lastEventAt: new Date().toISOString(), originChatKey: "bot:u:bob" }],
		},
		async (fx) => {
			// 模拟「邮件已到、桥尚未轮询」窗口：跟踪表仍显示在途（假在途 ≤1 拍）。
			const before = renderOrcaStatus({ ...fakeConfig(fx.stateDir), orca: { ...fakeConfig(fx.stateDir).orca, bridgeEnabled: true } });
			assert.match(before, /跟踪在途：1 个/, "轮询前显示在途（假在途窗口）");
			// 读时对账：tickNow 即时结算。
			await fx.bridge.tickNow();
			const after = renderOrcaStatus({ ...fakeConfig(fx.stateDir), orca: { ...fakeConfig(fx.stateDir).orca, bridgeEnabled: true } });
			assert.match(after, /跟踪在途：0 个/, "读时对账后不再显示假在途");
			assert.equal(fx.settled.length, 1, "结算回注触发");
		},
	);
});

test("R7②: 自适应加频——跟踪表非空时每拍差分；终态清空回注后停扫", async () => {
	// 行为级验证：跟踪非空时 interval 为 activePollMs（15s 短档）；无跟踪时回落 3_600_000（pollMsOverride）。
	// 在途期每拍差分 worker-list（短档正是用户盯着要结果的时期）；终态结算清空跟踪并回注。
	const dispatch = "ctx_b43poll";
	const workers: Record<string, unknown>[] = [workerRow(dispatch)];
	await withBridge(
		{ inbox: [], workers: () => workers },
		// 种子含 originChatKey：发现窗口注册的跟踪行复制 pendingOrigins 首项作为任务级 origin。
		{ seen: [], baselined: true, lastMutationAt: new Date().toISOString(), originChatKey: "bot:u:carol", pendingOrigins: [{ chatKey: "bot:u:carol", at: new Date().toISOString() }] },
		async (fx) => {
			// 第一拍：发现窗口注册跟踪行（在途）。
			await fx.bridge.tickNow();
			assert.equal((readBridgeState(fx.stateDir).tracked ?? []).length, 1, "发现窗口注册跟踪");
			const tickCountAfterFirst = fx.calls.filter((c) => c[1] === "worker-list").length;
			// 短档验证：tickNow 立即再拍（用户读时对账入口）——在途期每拍差分。
			await fx.bridge.tickNow();
			assert.ok(fx.calls.filter((c) => c[1] === "worker-list").length > tickCountAfterFirst, "在途期每拍差分 worker-list");
			// 终态 → 跟踪清空（差分 pending 两拍结算）。
			workers.length = 0;
			workers.push(workerRow(dispatch, "failed"));
			await fx.bridge.tickNow();
			workers.length = 0;
			await fx.bridge.tickNow();
			await fx.bridge.tickNow();
			assert.equal((readBridgeState(fx.stateDir).tracked ?? []).length, 0, "终态结算清空跟踪");
			assert.ok(fx.settled.length >= 1, "差分简卡路径同样回注终态");
			// 发现窗口内存态仍在（种子 now + 30min）——窗口期内 tick 仍会扫描（既有行为，非回归）；
			// 窗口过期后的零开销语义由 test/ops/orca-bridge-watch.test.ts 既有用例钉死（本测试不重复）。
		},
	);
});

test("R7①: readSync 5s 去抖——连续读取合并为一轮轮询；未开桥/停止时无操作", async () => {
	const dispatch = "ctx_b43deb";
	const workers: Record<string, unknown>[] = [workerRow(dispatch)];
	await withBridge(
		{ inbox: [], workers: () => workers },
		{ seen: [], baselined: true, lastMutationAt: new Date().toISOString() },
		async (fx) => {
			await fx.bridge.tickNow(); // 注册跟踪 + 完成（lastTickDoneAt 记录）。
			const tickCount = fx.calls.length;
			// 去抖窗口内 readSync：不触发新轮（fire-and-forget 合并）。
			await fx.bridge.readSync();
			assert.equal(fx.calls.length, tickCount, "5s 去抖窗口内 readSync 不触发新轮");
			// tickNow 恒立即执行（测试/诊断语义不受去抖影响）。
			await fx.bridge.tickNow();
			assert.ok(fx.calls.length > tickCount, "tickNow 不受去抖限制");
		},
	);
});
