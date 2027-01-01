/**
 * ease 桥（BRD-052，2027-01-01 流面重构）行为测试：fake runner＋fake stream 注入——
 * ① 能力门控：off 零启动；agent-context 契约探针（schema ≥5＝streamMode 武装流面；
 *    schema 4 只有消息差量契约、schema 2 命令树——一律不武装〔反推断锚〕）；
 * ② monitor 面（status --json 0.9.2 口径）：healthy 静默 / recovering（未登录）提醒卡
 *    同一失效期一次＋healthy 复位＋跨重启不重推 / unreachable 与未知状态静默不猜 /
 *    CLI 缺失分类 / markdown 降级 / 推送失败重试有界（防毒丸）/ quietReason 恢复即清；
 * ③ stream 面：spawn 契约（watch-stream --json --card --timeout 96、游标续订）；帧行→
 *    预渲染卡直达＋游标持久化；重放去重；推送失败＝窗口冻结＋首帧行回填（下窗重放
 *    重试不丢帧，少量重复可容忍）；正常退窗秒级重订；错误退窗退避不轰炸；stop 杀子进程；
 * ④ watchdog：执行中平安卡（10min 锚＋在途任务非空才推；无人态/legacy 档不推）；
 * ⑤ 状态持久化：cursor/capability/diag 落盘；旧版（消息差量桥）字段读取即退役。
 */
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { readFileSync, writeFileSync } from "node:fs";
import { test } from "node:test";
import {
	classifyEaseStatus,
	parseEaseCapability,
	readEaseBridgeState,
	renderLoginNotifyCard,
	startEaseBridge,
	type EaseCliRunner,
	type EaseBridgeHandle,
	type EaseStatusRow,
	type EaseStreamSpawner,
} from "../../src/ops/ease-bridge.ts";
import type { CliRunResult, CliStreamHandle } from "../../src/ops/bridge-runtime.ts";
import { fakeConfig } from "../helpers.ts";

/** schema 5 真实契约形态（2027-01-01 装机 CLI 实测快照：compatibility.schemaVersion=5）。 */
const CONTRACT_SCHEMA5 = {
	schema_version: 5,
	commands: [{ name: "task", commands: [{ name: "watch-stream", options: [{ flag: "--card" }, { flag: "--cursor <n>" }] }] }],
	contract: {
		readOnlyCommitment: "…",
		cursor: "…",
		messagesCommand: "task",
		eventTyping: { subtypes: ["stage", "heartbeat"], terminalVerdict: ["completed", "failed"] },
		watchQuestionFields: { options: true, digest: true },
	},
	compatibility: { schemaVersion: 5, minSupportedSchemaVersion: 1, upgradeHint: "…" },
};

/** schema 4 契约（消息差量契约在位、无 watch-stream --card 面）——不武装流面。 */
const CONTRACT_SCHEMA4 = {
	schema_version: 4,
	commands: [{ name: "task", commands: [{ name: "messages", options: [{ flag: "--since <value>" }] }] }],
	contract: { messagesCommand: "task", eventTyping: { subtypes: ["stage", "heartbeat"] } },
	compatibility: { schemaVersion: 4, minSupportedSchemaVersion: 1, upgradeHint: "…" },
};

/** schema 2（命令树带 --since、无 contract 块）——反推断锚：命令树永不武装。 */
const CONTRACT_SCHEMA2 = {
	schema_version: 2,
	commands: [{ name: "session", commands: [{ name: "messages", options: [{ flag: "--json" }, { flag: "--since <cursor>" }] }] }],
};

/** 可编程 fake runner：status/agent-context/task list（watchdog）按预置返回。 */
function fakeRunner(behavior: {
	status?: EaseStatusRow | (() => EaseStatusRow);
	statusFail?: string;
	/** 动态失败注入（静默→恢复翻转测试用；返回非空即本拍失败）。 */
	statusFailFn?: () => string | undefined;
	contract?: Record<string, unknown>;
	contractFail?: boolean;
	taskList?: Record<string, unknown> | Array<Record<string, unknown>>;
}): { runner: EaseCliRunner; probeCalls: () => number } {
	let probes = 0;
	const runner: EaseCliRunner = async (args) => {
		if (args[0] === "status" && args[1] === "--json") {
			const dynFail = behavior.statusFailFn?.();
			if (dynFail || behavior.statusFail) return { ok: false, error: dynFail ?? behavior.statusFail };
			const row = typeof behavior.status === "function" ? behavior.status() : behavior.status;
			return { ok: true, json: (row ?? {}) as Record<string, unknown> };
		}
		if (args[0] === "agent-context" && args[1] === "--json") {
			probes += 1;
			if (behavior.contractFail) return { ok: false, error: "agent-context 失败" };
			return { ok: true, json: (behavior.contract ?? CONTRACT_SCHEMA2) as Record<string, unknown> };
		}
		if (behavior.taskList !== undefined && args[0] === "task" && args[1] === "list") {
			return { ok: true, json: (Array.isArray(behavior.taskList) ? { tasks: behavior.taskList } : behavior.taskList) as Record<string, unknown> };
		}
		return { ok: false, error: `unexpected args: ${args.join(" ")}` };
	};
	return { runner, probeCalls: () => probes };
}

/** 可编程 fake stream：每次 spawn 消费一份脚本（帧行/退出码/错误/持窗时长）。 */
interface StreamScript {
	lines?: string[];
	exitCode?: number;
	error?: string;
	holdMs?: number;
}

function fakeStream(scripts: StreamScript[]): { spawn: EaseStreamSpawner; calls: () => string[][]; killed: () => number } {
	const calls: string[][] = [];
	let killedCount = 0;
	const spawn: EaseStreamSpawner = (args, onLine): CliStreamHandle => {
		const script = scripts[Math.min(calls.length, scripts.length - 1)] ?? {};
		calls.push(args);
		let resolveDone!: (r: CliRunResult) => void;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const done = new Promise<CliRunResult>((resolve) => { resolveDone = resolve; });
		const finish = (): void => {
			if (timer) clearTimeout(timer);
			resolveDone(script.error
				? { ok: false, exitCode: null, stdout: "", stderr: "", error: script.error }
				: { ok: (script.exitCode ?? 0) === 0, exitCode: script.exitCode ?? 0, stdout: "", stderr: "" });
		};
		timer = setTimeout(() => {
			for (const line of script.lines ?? []) onLine(line);
			finish();
		}, script.holdMs ?? 5);
		return { done, kill(): void { killedCount += 1; finish(); } };
	};
	return { spawn, calls: () => calls, killed: () => killedCount };
}

const until = async (pred: () => boolean, ms = 1_500): Promise<boolean> => {
	const deadline = Date.now() + ms;
	while (Date.now() < deadline) {
		if (pred()) return true;
		await new Promise((r) => setTimeout(r, 5));
	}
	return pred();
};

interface BridgeOpts {
	pollMsOverride?: number;
	respawnMsOverride?: number;
	push?: (text: string) => Promise<void>;
}

async function withBridge(
	behavior: Parameters<typeof fakeRunner>[0],
	scripts: StreamScript[],
	fn: (bridge: EaseBridgeHandle, pushed: string[], stream: ReturnType<typeof fakeStream>) => Promise<void>,
	opts: BridgeOpts = {},
): Promise<void> {
	const stateDir = await mkdtemp(path.join(tmpdir(), "mpb-ease-bridge-"));
	const config = fakeConfig(stateDir);
	try {
		const pushed: string[] = [];
		const stream = fakeStream(scripts);
		const bridge = startEaseBridge({
			config: { ...config, ease: { ...config.ease, bridgeEnabled: true } },
			push: opts.push ?? (async (text: string) => { pushed.push(text); }),
			runner: fakeRunner(behavior).runner,
			stream: stream.spawn,
			respawnMsOverride: opts.respawnMsOverride ?? 5,
			pollMsOverride: opts.pollMsOverride ?? 3_600_000,
		});
		assert.ok(bridge, "bridge should start when enabled");
		try {
			await fn(bridge, pushed, stream);
		} finally {
			bridge.stop();
		}
	} finally {
		await rm(stateDir, { recursive: true, force: true });
	}
}

/** 流面用小步长驱动（tickNow 播种能力+healthy，流循环 gate 复查 ≤min(pollMs,3s)）。 */
async function armStream(bridge: EaseBridgeHandle, stream: ReturnType<typeof fakeStream>, firstSpawnMs = 2_000): Promise<void> {
	await bridge.tickNow();
	await until(() => stream.calls().length >= 1, firstSpawnMs);
}

const FRAME = (card: string, cursor: number): string => JSON.stringify({ type: "question", card, cursor });
const SUMMARY = (cursor: number): string => JSON.stringify({ timeout: true, frames: 0, cursor, silentSeconds: 96 });

test("ease 桥：off（缺省）零启动", () => {
	const bridge = startEaseBridge({ config: fakeConfig("/tmp/mpb-ease-off-x"), push: async () => {} });
	assert.equal(bridge, null);
});

test("能力探针：schema ≥5 武装流面；schema 4/2 与命令树形态一律不武装（反推断锚）", () => {
	const cap5 = parseEaseCapability(CONTRACT_SCHEMA5 as unknown as Record<string, unknown>);
	assert.equal(cap5.schemaVersion, 5);
	assert.equal(cap5.streamMode, true, "schema 5＝watch-stream --card 契约在位");
	assert.equal(parseEaseCapability(CONTRACT_SCHEMA4 as unknown as Record<string, unknown>).streamMode, false, "schema 4 只有消息差量契约");
	assert.equal(parseEaseCapability(CONTRACT_SCHEMA2 as unknown as Record<string, unknown>).streamMode, false, "命令树推断废弃");
	assert.equal(parseEaseCapability(undefined).streamMode, false, "探针失败 fail-open 按 legacy");
});

test("monitor 面：healthy 静默运行；legacy 档零流调用（流面门控）", async () => {
	await withBridge({ status: { state: "healthy", message: "ok" }, contract: CONTRACT_SCHEMA4 }, [], async (bridge, pushed, stream) => {
		await bridge.tickNow();
		assert.equal(pushed.length, 0, "healthy 不推卡");
		assert.equal(stream.calls().length, 0, "legacy 档不 spawn 流子进程");
		assert.equal(bridge.snapshot().diag?.eventsMode, "legacy");
	});
});

test("monitor 面：recovering 提醒一次＋healthy 复位＋跨重启不重推；unreachable/未知静默不猜", async () => {
	const stateDir = await mkdtemp(path.join(tmpdir(), "mpb-ease-recover-"));
	try {
		const config = fakeConfig(stateDir);
		const mk = (push: (t: string) => Promise<void>) => startEaseBridge({
			config: { ...config, ease: { ...config.ease, bridgeEnabled: true } },
			push,
			runner: fakeRunner({ status: { state: "recovering", message: "尚未登录" }, contract: CONTRACT_SCHEMA2 }).runner,
			stream: fakeStream([]).spawn,
			pollMsOverride: 3_600_000,
		})!;
		let cards = 0;
		const b1 = mk(async () => { cards += 1; });
		await b1.tickNow();
		assert.equal(cards, 1, "同一失效期一次");
		await b1.tickNow();
		assert.equal(cards, 1, "重复 tick 不重推");
		b1.stop();
		// 跨重启：loginNotified 持久化。
		const b2 = mk(async () => { cards += 1; });
		await b2.tickNow();
		assert.equal(cards, 1, "跨重启不重推");
		b2.stop();
		// healthy 复位。
		const b3 = startEaseBridge({
			config: { ...config, ease: { ...config.ease, bridgeEnabled: true } },
			push: async () => { cards += 1; },
			runner: fakeRunner({ status: { state: "healthy", message: "ok" }, contract: CONTRACT_SCHEMA2 }).runner,
			stream: fakeStream([]).spawn,
			pollMsOverride: 3_600_000,
		})!;
		await b3.tickNow();
		assert.equal(readEaseBridgeState(stateDir).loginNotified, false, "healthy 复位");
		b3.stop();
		// 再失效 → 再提醒一次。
		const b4 = mk(async () => { cards += 1; });
		await b4.tickNow();
		assert.equal(cards, 2);
		b4.stop();
	} finally {
		await rm(stateDir, { recursive: true, force: true });
	}
	await withBridge({ status: { state: "unreachable", message: "refused" }, contract: CONTRACT_SCHEMA5 }, [], async (bridge, pushed, stream) => {
		await bridge.tickNow();
		assert.equal(pushed.length, 0, "unreachable 静默");
		assert.equal(bridge.snapshot().diag?.easeState, "unreachable");
	});
	await withBridge({ status: { state: "weird-state", message: "?" }, contract: CONTRACT_SCHEMA5 }, [], async (bridge, pushed) => {
		await bridge.tickNow();
		assert.equal(pushed.length, 0, "未知状态按 quiet 处理不猜");
		assert.equal(bridge.snapshot().diag?.easeState, "unknown");
	});
});

test("monitor 面：CLI 缺失分类（cli-missing）与状态恢复即清 quietReason（回归锚）", async () => {
	await withBridge({ statusFail: "未找到 ease-cli（候选探测全失败）" }, [], async (bridge) => {
		await bridge.tickNow();
		const diag = bridge.snapshot().diag;
		assert.equal(diag?.health, "quiet");
		assert.equal(diag?.quietReason, "cli-missing");
	});
	const phase = { fail: true };
	await withBridge({ statusFailFn: () => (phase.fail ? "connect ECONNREFUSED 127.0.0.1:13521" : undefined), contract: CONTRACT_SCHEMA2 }, [], async (bridge) => {
		await bridge.tickNow();
		assert.equal(bridge.snapshot().diag?.quietReason, "runtime-unavailable");
		phase.fail = false;
		await bridge.tickNow();
		assert.equal(bridge.snapshot().diag?.quietReason, undefined, "恢复即清陈旧静默因");
	});
});

test("monitor 面：markdown 格式报错降级纯文本重试；推送失败重试有界（防毒丸）", async () => {
	const delivered: string[] = [];
	await withBridge({ status: { state: "recovering", message: "x" }, contract: CONTRACT_SCHEMA2 }, [], async (bridge) => {
		await bridge.tickNow();
		assert.equal(delivered.length, 1);
		assert.ok(!delivered[0]!.includes("**"), "markdown 报错降级后纯文本送达");
		assert.match(delivered[0]!, /服务可达但未登录/);
	}, { push: async (text: string) => {
		if (text.includes("**")) throw new Error("WeCom markdown bad format");
		delivered.push(text);
	} });
	let fails = 0;
	await withBridge({ status: { state: "recovering", message: "x" }, contract: CONTRACT_SCHEMA2 }, [], async (bridge) => {
		await bridge.tickNow();
		await bridge.tickNow();
		await bridge.tickNow();
		await bridge.tickNow();
		assert.equal(fails, 3, "3 次封顶后不再尝试");
		assert.equal(bridge.snapshot().loginNotifyFails, 3, "失败计数留存（healthy 复位才清——旧桥同语义）");
		assert.equal(bridge.snapshot().loginNotified, true, "放弃标记持久");
	}, { push: async () => { fails += 1; throw new Error("限流"); } });
});

test("stream 面：spawn 契约与帧行直达（预渲染卡零呈现逻辑）；游标持久化；退窗/摘要行不消费游标", async () => {
	const stateDir = await mkdtemp(path.join(tmpdir(), "mpb-ease-stream-"));
	try {
		const config = fakeConfig(stateDir);
		const stream = fakeStream([
			{ lines: ["not json line", FRAME("⚡ 任务需要你的输入（A:7b9efc）", 2103), SUMMARY(2107)], exitCode: 3 },
			{ exitCode: 3 },
		]);
		const pushed: string[] = [];
		const bridge = startEaseBridge({
			config: { ...config, ease: { ...config.ease, bridgeEnabled: true } },
			push: async (text) => { pushed.push(text); },
			runner: fakeRunner({ status: { state: "healthy", message: "ok" }, contract: CONTRACT_SCHEMA5 }).runner,
			stream: stream.spawn,
			respawnMsOverride: 5,
			pollMsOverride: 25,
		})!;
		try {
			await armStream(bridge, stream);
			const first = stream.calls()[0]!;
			assert.deepEqual(first.slice(0, 6), ["task", "watch-stream", "--json", "--card", "--timeout", "96"]);
			assert.ok(!first.includes("--cursor"), "首订无游标＝高水位起订不回放");
			await until(() => pushed.length >= 1);
			assert.equal(pushed[0], "⚡ 任务需要你的输入（A:7b9efc）", "CLI 预渲染卡原样直达（零呈现逻辑）");
			await until(() => stream.calls().length >= 2);
			const second = stream.calls()[1]!;
			assert.ok(second.includes("--cursor"), "退窗后带游标续订");
			assert.equal(second[second.indexOf("--cursor") + 1], "2103", "游标＝最近推送成功帧（摘要行 2107 不消费）");
			const state = readEaseBridgeState(stateDir);
			assert.equal(state.cursor, 2103);
			assert.equal(state.diag?.stream?.frames, 1);
			assert.equal(bridge.snapshot().diag?.eventsMode, "stream");
		} finally {
			bridge.stop();
		}
	} finally {
		await rm(stateDir, { recursive: true, force: true });
	}
});

test("stream 面：重启续订带持久游标＋去重（磁盘游标 100 → 帧 90 不推、帧 101 推）", async () => {
	const stateDir = await mkdtemp(path.join(tmpdir(), "mpb-ease-resume-"));
	try {
		const config = fakeConfig(stateDir);
		writeFileSync(path.join(stateDir, "ease-bridge.json"), JSON.stringify({
			cursor: 100,
			loginNotified: false,
			sessions: [{ sessionId: "legacy", registeredAt: "2026-12-31T00:00:00.000Z" }],
			cursors: { legacy: 5 },
			seenEvents: { x: "y" },
		}));
		const stream = fakeStream([{ lines: [FRAME("旧帧卡", 90), FRAME("新帧卡", 101)], exitCode: 3 }, { exitCode: 3 }]);
		const pushed: string[] = [];
		const bridge = startEaseBridge({
			config: { ...config, ease: { ...config.ease, bridgeEnabled: true } },
			push: async (text) => { pushed.push(text); },
			runner: fakeRunner({ status: { state: "healthy", message: "ok" }, contract: CONTRACT_SCHEMA5 }).runner,
			stream: stream.spawn,
			respawnMsOverride: 5,
			pollMsOverride: 25,
		})!;
		try {
			await armStream(bridge, stream);
			assert.ok(stream.calls()[0]!.includes("--cursor"), "持久游标续订");
			assert.equal(stream.calls()[0]![stream.calls()[0]!.indexOf("--cursor") + 1], "100");
			await until(() => stream.calls().length >= 2 || pushed.length >= 1);
			assert.ok(!pushed.includes("旧帧卡"), "≤ 持久游标的帧不推（去重）");
			await until(() => pushed.includes("新帧卡"));
			assert.equal(pushed.length, 1);
		} finally {
			bridge.stop();
		}
	} finally {
		await rm(stateDir, { recursive: true, force: true });
	}
});

test("stream 面：推送失败＝首帧行回填＋窗口冻结（后帧照推不推进游标）→ 下窗重放重试不丢帧", async () => {
	const stateDir = await mkdtemp(path.join(tmpdir(), "mpb-ease-retry-"));
	try {
		const config = fakeConfig(stateDir);
		// 窗1：首帧推送失败、次帧成功（冻结）；窗2：重放，两帧都成功（次帧一次可容忍重复）。
		const stream = fakeStream([
			{ lines: [FRAME("首帧卡", 100), FRAME("次帧卡", 101)], exitCode: 3 },
			{ lines: [FRAME("首帧卡", 100), FRAME("次帧卡", 101)], exitCode: 3 },
			{ exitCode: 3 },
		]);
		const pushed: string[] = [];
		let failOnce = true;
		const bridge = startEaseBridge({
			config: { ...config, ease: { ...config.ease, bridgeEnabled: true } },
			push: async (text) => {
				if (failOnce && text.includes("首帧卡")) { failOnce = false; throw new Error("WeCom 限流"); }
				pushed.push(text);
			},
			runner: fakeRunner({ status: { state: "healthy", message: "ok" }, contract: CONTRACT_SCHEMA5 }).runner,
			stream: stream.spawn,
			respawnMsOverride: 5,
			pollMsOverride: 25,
		})!;
		try {
			await armStream(bridge, stream);
			await until(() => stream.calls().length >= 2, 2_000);
			// 窗1 收尾：回填 99（失败帧游标−1）+ 冻结（次帧推送成功但游标不推进）。
			assert.ok(pushed.includes("次帧卡"), "失败窗内后续帧照推（信息优先）");
			assert.ok(!pushed.includes("首帧卡"), "失败帧本窗未送达");
			assert.equal(readEaseBridgeState(stateDir).cursor, 99, "首帧行回填＝失败帧游标−1");
			// 窗2：从 99 重放 → 首帧补投 + 游标推进。
			assert.ok(stream.calls()[1]!.includes("--cursor"));
			assert.equal(stream.calls()[1]![stream.calls()[1]!.indexOf("--cursor") + 1], "99");
			await until(() => pushed.includes("首帧卡"), 2_000);
			assert.equal(readEaseBridgeState(stateDir).cursor, 101, "重放补投后游标追平");
			assert.equal(pushed.filter((p) => p === "次帧卡").length, 2, "冻结重放的少量重复可容忍");
		} finally {
			bridge.stop();
		}
	} finally {
		await rm(stateDir, { recursive: true, force: true });
	}
});

test("stream 面：错误退窗（auth 401 等）退避不轰炸；stop 杀在途子进程", async () => {
	await withBridge({ status: { state: "healthy", message: "ok" }, contract: CONTRACT_SCHEMA5 },
		[{ error: '{"status":401,"layer":"auth","message":"订阅被拒"}' }],
		async (bridge, _pushed, stream) => {
			await armStream(bridge, stream, 5_500);
			await new Promise((r) => setTimeout(r, 120));
			assert.equal(stream.calls().length, 1, "错误退窗退避 pollMs（60s 档——测试内不再重订）");
			assert.match(bridge.snapshot().diag?.stream?.lastExit ?? "", /spawn 错误/);
			// stop：新 spawn 一个长持窗子进程后停止 → 必须被杀（服务关停不挂住）。
			bridge.stop();
		}, { pollMsOverride: 3_600_000 });
	// stop-kill 独立验证。
	const stateDir = await mkdtemp(path.join(tmpdir(), "mpb-ease-kill-"));
	try {
		const config = fakeConfig(stateDir);
		const stream = fakeStream([{ holdMs: 60_000, exitCode: 3 }]);
		const bridge = startEaseBridge({
			config: { ...config, ease: { ...config.ease, bridgeEnabled: true } },
			push: async () => {},
			runner: fakeRunner({ status: { state: "healthy", message: "ok" }, contract: CONTRACT_SCHEMA5 }).runner,
			stream: stream.spawn,
			respawnMsOverride: 5,
			pollMsOverride: 25,
		})!;
		await armStream(bridge, stream);
		assert.equal(stream.calls().length, 1);
		bridge.stop();
		assert.equal(stream.killed(), 1, "stop 杀在途流子进程");
	} finally {
		await rm(stateDir, { recursive: true, force: true });
	}
});

test("watchdog：执行中平安卡（在途任务聚合播报；无人态不推；10min 节流）", async () => {
	const taskListActive = { tasks: [
		{ id: "t1", code: "T-t1", status: "running", lastActivityAt: new Date().toISOString() },
		{ id: "t2", code: "T-t2", status: "queued", lastActivityAt: new Date().toISOString() },
		{ id: "t3", code: "T-t3", status: "waiting_for_input", lastActivityAt: new Date().toISOString() },
		{ id: "t4", code: "T-t4", status: "completed", lastActivityAt: new Date().toISOString() },
	] };
	await withBridge({ status: { state: "healthy", message: "ok" }, contract: CONTRACT_SCHEMA5, taskList: taskListActive }, [], async (bridge, pushed) => {
		await bridge.tickNow();
		await until(() => pushed.length >= 1);
		const card = pushed[0]!;
		assert.match(card, /执行中/);
		assert.match(card, /2 个在途任务/, "running+queued 计入；waiting_for_input/终态不计");
		assert.match(card, /T-t1/);
		// 节流：紧邻第二拍不再推。
		await bridge.tickNow();
		assert.equal(pushed.length, 1, "10min 锚内不重推");
	});
	await withBridge({ status: { state: "healthy", message: "ok" }, contract: CONTRACT_SCHEMA5, taskList: { tasks: [{ id: "t4", code: "T-t4", status: "completed" }] } }, [], async (bridge, pushed) => {
		await bridge.tickNow();
		assert.equal(pushed.length, 0, "无在途任务＝静默正确，不推平安卡");
	});
	await withBridge({ status: { state: "healthy", message: "ok" }, contract: CONTRACT_SCHEMA4, taskList: taskListActive }, [], async (bridge, pushed) => {
		await bridge.tickNow();
		assert.equal(pushed.length, 0, "legacy 档（无流面）不推平安卡");
	});
});

test("状态持久化：cursor/capability/diag 落盘；旧版字段（sessions/cursors/seenEvents）读取即退役", async () => {
	const stateDir = await mkdtemp(path.join(tmpdir(), "mpb-ease-state-"));
	try {
		const config = fakeConfig(stateDir);
		writeFileSync(path.join(stateDir, "ease-bridge.json"), JSON.stringify({
			baselined: true,
			sessions: [{ sessionId: "legacy", registeredAt: "2026-12-31T00:00:00.000Z", auto: true }],
			cursors: { legacy: 5 },
			seenEvents: { m1: "fp" },
			loginNotified: true,
			capability: { cursorMode: true, messagesCommand: "task", schemaVersion: 4, checkedAt: "2026-12-31T00:00:00.000Z" },
			diag: { health: "running", eventsMode: "cursor" },
		}));
		const state = readEaseBridgeState(stateDir);
		assert.equal(state.loginNotified, true);
		assert.equal(state.cursor, undefined, "旧版字段不读取");
		assert.equal((state as { sessions?: unknown }).sessions, undefined, "sessions 退役");
		assert.equal((state as { seenEvents?: unknown }).seenEvents, undefined, "seenEvents 退役");
		assert.equal(state.capability?.streamMode, false, "旧 capability 归一（cursorMode 不映射）");
		assert.equal(state.diag?.eventsMode, undefined, "旧 eventsMode 值（cursor）不映射");
		// 新形态写回后文件不再含旧键。
		const stream = fakeStream([{ lines: [FRAME("卡", 50)], exitCode: 3 }, { exitCode: 3 }]);
		const bridge = startEaseBridge({
			config: { ...config, ease: { ...config.ease, bridgeEnabled: true } },
			push: async () => {},
			runner: fakeRunner({ status: { state: "healthy", message: "ok" }, contract: CONTRACT_SCHEMA5 }).runner,
			stream: stream.spawn,
			respawnMsOverride: 5,
			pollMsOverride: 25,
		})!;
		try {
			await armStream(bridge, stream);
			await until(() => stream.calls().length >= 2, 2_000);
			const raw = JSON.parse(readFileSync(path.join(stateDir, "ease-bridge.json"), "utf8")) as Record<string, unknown>;
			assert.equal(raw.cursor, 50);
			assert.equal(raw.sessions, undefined, "首写即以新形态覆写，旧字段自然退役");
		} finally {
			bridge.stop();
		}
	} finally {
		await rm(stateDir, { recursive: true, force: true });
	}
});

test("纯函数：classifyEaseStatus 与登录卡渲染", () => {
	assert.deepEqual(classifyEaseStatus({ state: "HEALTHY", message: " x " }), { state: "healthy", message: "x" });
	assert.equal(classifyEaseStatus({ state: "weird" }).state, "unknown");
	const card = renderLoginNotifyCard("recovering", "尚未登录", 5);
	assert.match(card, /服务可达但未登录/);
	assert.match(card, /schema v5/);
	assert.match(card, /「ease-cli \/login」/);
});
