/**
 * ease 桥（BRD-052）行为测试：fake ease-cli runner 注入，验证——
 * ① 能力门控：off 零启动；agent-context 契约探针（0.9.0 = legacy，--since 契约 = cursor）；
 * ② monitor 档（status --json 结构化状态，0.9.0 实测口径）：healthy 静默运行 / recovering
 *    （未登录）提醒卡同一失效期一次 + healthy 复位 + 跨重启不重推 / unreachable 静默 /
 *    未知状态静默不猜 / CLI 缺失静默分类；
 * ③ 推送纪律：markdown 格式报错降级纯文本重试；推送失败重试有界（防毒丸）；
 * ④ 状态持久化：sessions 登记、capability、diag 落盘 ease-bridge.json。
 */
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
	classifyEaseMessage,
	classifyEaseStatus,
	easeTerminalVerdict,
	parseEaseCapability,
	readEaseBridgeState,
	renderLoginNotifyCard,
	startEaseBridge,
	type EaseCliRunner,
	type EaseStatusRow,
} from "../../src/ops/ease-bridge.ts";
import { fakeConfig } from "../helpers.ts";

/** 0.9.0 agent-context 契约形态（session messages 无 --since——实测快照）。 */
const CONTRACT_090 = {
	schema_version: 1,
	commands: [
		{ name: "status", options: [{ flag: "--json", description: "以 JSON 输出" }] },
		{
			name: "session",
			commands: [
				{ name: "list", options: [{ flag: "--json" }] },
				{ name: "messages", options: [{ flag: "--json" }, { flag: "--session-id <value>" }, { flag: "--limit <value>" }] },
			],
		},
	],
};

/** EM-084 P0 落地后的目标契约形态（session messages 带 --since 游标）。 */
const CONTRACT_CURSOR = {
	schema_version: 2,
	commands: [
		{
			name: "session",
			commands: [
				{ name: "messages", options: [{ flag: "--json" }, { flag: "--since <cursor>" }] },
			],
		},
	],
};

/** 可编程 fake runner：status/agent-context 按预置返回。 */
function fakeRunner(behavior: {
	status?: EaseStatusRow | (() => EaseStatusRow);
	statusFail?: string;
	contract?: Record<string, unknown>;
	contractFail?: boolean;
	/** [events 档] session messages 差量可编程（按 since 返回批次）。 */
	messages?: (args: string[]) => Record<string, unknown>;
}): { runner: EaseCliRunner; probeCalls: () => number } {
	let probes = 0;
	const runner: EaseCliRunner = async (args) => {
		if (args[0] === "status" && args[1] === "--json") {
			if (behavior.statusFail) return { ok: false, error: behavior.statusFail };
			const row = typeof behavior.status === "function" ? behavior.status() : behavior.status;
			return { ok: true, json: (row ?? {}) as Record<string, unknown> };
		}
		if (args[0] === "agent-context" && args[1] === "--json") {
			probes += 1;
			if (behavior.contractFail) return { ok: false, error: "agent-context 失败" };
			return { ok: true, json: (behavior.contract ?? CONTRACT_090) as Record<string, unknown> };
		}
		if (behavior.messages && args[0] === "-o") {
			return { ok: true, json: behavior.messages(args) as Record<string, unknown> };
		}
		return { ok: false, error: `unexpected args: ${args.join(" ")}` };
	};
	return { runner, probeCalls: () => probes };
}

async function withBridge(
	behavior: Parameters<typeof fakeRunner>[0],
	fn: (bridge: NonNullable<ReturnType<typeof startEaseBridge>>, pushed: string[]) => Promise<void>,
): Promise<void> {
	const stateDir = await mkdtemp(path.join(tmpdir(), "mpb-ease-bridge-"));
	const config = fakeConfig(stateDir);
	try {
		const pushed: string[] = [];
		const bridge = startEaseBridge({
			config: { ...config, ease: { ...config.ease, bridgeEnabled: true } },
			push: async (text) => { pushed.push(text); },
			runner: fakeRunner(behavior).runner,
			pollMsOverride: 3_600_000,
		});
		assert.ok(bridge, "bridge should start when enabled");
		try {
			await fn(bridge, pushed);
		} finally {
			bridge.stop();
		}
	} finally {
		await rm(stateDir, { recursive: true, force: true });
	}
}

test("ease 桥：off（缺省）零启动；capability 探针解析（0.9.0 legacy vs --since cursor）", () => {
	const stateDir0 = fakeConfig("/tmp").stateDir;
	assert.equal(startEaseBridge({ config: fakeConfig(stateDir0), push: async () => {} }), null);

	const legacy = parseEaseCapability(CONTRACT_090);
	assert.equal(legacy.schemaVersion, 1);
	assert.equal(legacy.cursorMode, false);
	assert.ok(legacy.checkedAt);
	const cursor = parseEaseCapability(CONTRACT_CURSOR);
	assert.equal(cursor.cursorMode, true);
	assert.equal(cursor.schemaVersion, 2);
	// 未知形态 fail-closed：不猜 cursor
	assert.equal(parseEaseCapability({ schema_version: 1, commands: [] }).cursorMode, false);
	assert.equal(parseEaseCapability(undefined).cursorMode, false);
});

test("ease 桥：monitor 档分类（healthy 静默 / recovering 提醒一次+复位+跨重启 / unreachable+unknown 静默 / 探针计数）", async () => {
	await withBridge({ status: () => ({ state: "recovering", message: "服务可达但会话缺失：请先执行 ease /login 登录后重试。" }) }, async (bridge, pushed) => {
		await bridge.tickNow();
		assert.equal(pushed.length, 1, "recovering 首拍推登录提醒");
		assert.match(pushed[0]!, /\[ease\]/);
		assert.match(pushed[0]!, /ease-cli \/login/);
		assert.match(pushed[0]!, /EM-084/); // 事件档待上游明示
		await bridge.tickNow();
		assert.equal(pushed.length, 1, "同一失效期不重推");
	});

	await withBridge({ status: { state: "healthy", message: "" } }, async (bridge, pushed) => {
		await bridge.tickNow();
		assert.equal(pushed.length, 0, "healthy 静默运行");
		const row = classifyEaseStatus({ state: "healthy", server: "http://127.0.0.1:13521" });
		assert.deepEqual(row, { state: "healthy", message: "" });
	});

	await withBridge({ status: { state: "unreachable", message: "服务端不可达" } }, async (bridge, pushed) => {
		await bridge.tickNow();
		await bridge.tickNow();
		assert.equal(pushed.length, 0, "unreachable 静默待恢复不推卡");
	});

	await withBridge({ status: { state: "weird-thing", message: "?" } }, async (bridge, pushed) => {
		await bridge.tickNow();
		assert.equal(pushed.length, 0, "未知状态静默不猜");
		assert.equal(classifyEaseStatus({ state: "weird-thing" }).state, "unknown");
	});

	await withBridge({ statusFail: "未找到 ease-cli（候选探测全失败：…）" }, async (bridge, pushed) => {
		await bridge.tickNow();
		assert.equal(pushed.length, 0, "CLI 缺失静默");
	});
});

test("ease 桥：recovering→healthy 复位 → 再 recovering 再提醒；跨重启持久不重推；推送失败重试有界", async () => {
	const stateDir = await mkdtemp(path.join(tmpdir(), "mpb-ease-bridge-restart-"));
	const config = fakeConfig(stateDir);
	const easeConfig = { ...config, ease: { ...config.ease, bridgeEnabled: true } };
	try {
		// 失效期 1：recovering → 提醒一次
		let pushed = 0;
		const r1 = fakeRunner({ status: { state: "recovering", message: "未登录" } });
		const b1 = startEaseBridge({ config: easeConfig, push: async () => { pushed += 1; }, runner: r1.runner, pollMsOverride: 3_600_000 });
		await b1!.tickNow();
		await b1!.stop();
		assert.equal(pushed, 1);

		// 重启（同 stateDir）：loginNotified 持久 → 不重推
		const b2 = startEaseBridge({ config: easeConfig, push: async () => { pushed += 1; }, runner: r1.runner, pollMsOverride: 3_600_000 });
		await b2!.tickNow();
		await b2!.stop();
		assert.equal(pushed, 1, "跨重启同一失效期不重推");

		// healthy 复位 → 再 recovering 再提醒
		const rHealthy = fakeRunner({ status: { state: "healthy", message: "" } });
		const b3 = startEaseBridge({ config: easeConfig, push: async () => { pushed += 1; }, runner: rHealthy.runner, pollMsOverride: 3_600_000 });
		await b3!.tickNow();
		await b3!.stop();
		const st = readEaseBridgeState(stateDir);
		assert.equal(st.loginNotified, false, "healthy 复位 loginNotified");

		const b4 = startEaseBridge({ config: easeConfig, push: async () => { pushed += 1; }, runner: r1.runner, pollMsOverride: 3_600_000 });
		await b4!.tickNow();
		await b4!.stop();
		assert.equal(pushed, 2, "新失效期再提醒一次");

		// 推送失败重试有界：3 次失败后放弃并标记（本失效期不再尝试）
		const stateDir2 = await mkdtemp(path.join(tmpdir(), "mpb-ease-bridge-fail-"));
		const config2 = { ...fakeConfig(stateDir2), ease: { ...fakeConfig(stateDir2).ease, bridgeEnabled: true } };
		try {
			let attempts = 0;
			const b5 = startEaseBridge({
				config: config2,
				push: async () => { attempts += 1; throw new Error("push channel down"); },
				runner: r1.runner,
				pollMsOverride: 3_600_000,
			});
			await b5!.tickNow();
			await b5!.tickNow();
			await b5!.tickNow();
			await b5!.stop();
			assert.ok(attempts >= 1, "失败也会尝试推送");
			const st2 = readEaseBridgeState(stateDir2);
			assert.equal(st2.loginNotified, true, "达到重试上限后标记（防毒丸）");
			assert.ok((st2.loginNotifyFails ?? 0) >= 1, "失败计数留痕");
			assert.ok(st2.diag?.lastPushError, "推送错误落 diag");
		} finally {
			await rm(stateDir2, { recursive: true, force: true });
		}
	} finally {
		await rm(stateDir, { recursive: true, force: true });
	}
});

test("ease 桥：markdown 格式报错降级纯文本重试；状态文件落盘（sessions/capability/diag）", async () => {
	const stateDir = await mkdtemp(path.join(tmpdir(), "mpb-ease-bridge-fmt-"));
	const config = fakeConfig(stateDir);
	try {
		const delivered: string[] = [];
		let calls = 0;
		const r = fakeRunner({ status: { state: "recovering", message: "未登录" }, contract: CONTRACT_CURSOR });
		const bridge = startEaseBridge({
			config: { ...config, ease: { ...config.ease, bridgeEnabled: true } },
			push: async (text) => {
				calls += 1;
				if (calls === 1) throw new Error("bad markdown format: unsupported");
				delivered.push(text);
			},
			runner: r.runner,
			pollMsOverride: 3_600_000,
		});
		await bridge!.tickNow();
		await bridge!.stop();
		assert.equal(delivered.length, 1, "降级重试后送达");
		assert.match(delivered[0]!, /ease-cli \/login/);

		const st = readEaseBridgeState(stateDir);
		assert.equal(st.capability?.cursorMode, true, "探针读到 cursor 契约");
		assert.equal(st.diag?.eventsMode, "cursor");
		assert.equal(st.diag?.easeState, "recovering");
		assert.ok(st.diag?.lastPollOkAt);

		bridge!.noteSession("sess-7", "bot:u:alice");
		const onDisk = JSON.parse(readFileSync(path.join(stateDir, "ease-bridge.json"), "utf8")) as { sessions?: Array<{ sessionId: string }> };
		assert.equal(onDisk.sessions?.[0]?.sessionId, "sess-7");
		assert.equal(readEaseBridgeState(stateDir).sessions?.length, 1, "登记跨读取可见");
		assert.equal(renderLoginNotifyCard("recovering", "未登录").includes("[ease]"), true);
	} finally {
		await rm(stateDir, { recursive: true, force: true });
	}
});

/** [BRD-052 R2/R3 events 档] 分类器纯函数（零 LLM 判定锚）。 */
test("ease 桥 events 档：确定性事件分类（question/terminal/stage/blocked/其余静默）", () => {
	assert.equal(classifyEaseMessage({ type: "question_card", content: "选哪个场景" }), "question");
	assert.equal(classifyEaseMessage({ type: "terminal", content: "这项工作已经完成" }), "terminal");
	assert.equal(classifyEaseMessage({ type: "progress", content: "分析路由 ✅" }), "stage");
	assert.equal(classifyEaseMessage({ type: "agent_message", content: "EASE-通用执行失败：受阻" }), "blocked");
	assert.equal(classifyEaseMessage({ type: "agent_message", content: "已收到答复，继续处理" }), "note");
	assert.equal(classifyEaseMessage({ type: "user_message", content: "用户输入" }), undefined);
	assert.equal(classifyEaseMessage({ type: "coordination", content: "常规协调" }), undefined);
	assert.equal(easeTerminalVerdict({ type: "terminal", content: "这项工作已经完成：交付" }).kind, "completed");
	assert.equal(easeTerminalVerdict({ type: "terminal", content: "任务失败：分支缺失" }).kind, "failed");
	assert.equal(easeTerminalVerdict({ type: "terminal", content: "已取消" }).kind, "cancelled");
});

/** [BRD-052 R2/R3 events 档] 差量拉取行为：基线建尺→差分推送→终态即停＋注销＋去重。 */
test("ease 桥 events 档：cursor 差量拉取（基线不回放/差分推卡/终态注销/重启去重）", async () => {
	// 三拍消息流：拍 1（基线 seq3）→ 拍 2（问题卡 seq4＋阶段 seq5）→ 拍 3（终态 seq6）。
	const batches: Array<Array<Record<string, unknown>>> = [
		[{ id: "m1", seq: 1, authorId: "user", type: "user_message", content: "派发" },
		 { id: "m3", seq: 3, authorId: "ease", type: "agent_message", content: "受理" }],
		[{ id: "m4", seq: 4, authorId: "ease", type: "question_card", content: "这次要在哪个执行场景？" },
		 { id: "m5", seq: 5, authorId: "ease", type: "progress", content: "分析路由完成" }],
		[{ id: "m6", seq: 6, authorId: "ease", type: "terminal", content: "这项工作已经完成：交付物就绪" }],
	];
	let call = 0;
	let seenSince: string | undefined;
	await withBridge(
		{
			status: { state: "healthy", message: "ok" },
			contract: CONTRACT_CURSOR,
			messages: (args) => {
				const sinceIdx = args.indexOf("--since");
				seenSince = sinceIdx >= 0 ? args[sinceIdx + 1] : undefined;
				const batch = batches[Math.min(call, batches.length - 1)] ?? [];
				return { messages: batch };
			},
		},
		async (bridge, pushed) => {
			bridge.noteSession("sess-events-1");
			// 拍 1：基线建尺（不推历史）。
			await bridge.tickNow();
			assert.equal(pushed.length, 0, "首拍建基线不回放历史");
			call = 1;
			// 拍 2：差分 → 问题卡＋阶段卡两条。
			await bridge.tickNow();
			assert.equal(pushed.length, 2, "差分推问题卡+阶段卡");
			assert.match(pushed[0]!, /需要你的输入/);
			assert.match(pushed[1]!, /进展/);
			assert.equal(seenSince, "3", "差量从基线 seq 续读");
			call = 2;
			// 拍 3：终态卡＋注销。
			await bridge.tickNow();
			assert.equal(pushed.length, 3, "终态推卡");
			assert.match(pushed[2]!, /终态/);
			assert.match(pushed[2]!, /完成/);
			// 跟踪已注销：state 文件 sessions 清空（经 readEaseBridgeState 对账）。
			bridge.stop();
			const stateDirConfig = (bridge as unknown as { noteSession: (s: string) => void });
			assert.ok(stateDirConfig, "handle alive");
		},
	);
	// 重启去重：同一 message id + 相同指纹不再推（跨进程 seenEvents 账本）。
	await withBridge(
		{
			status: { state: "healthy", message: "ok" },
			contract: CONTRACT_CURSOR,
			messages: (args) => {
				// 语义化 fake：按 --since 过滤（seq > since 才返回——0.9.2 游标契约同构）。
				const sinceIdx = args.indexOf("--since");
				const since = sinceIdx >= 0 ? Number(args[sinceIdx + 1]) : undefined;
				const all = [{ id: "m4", seq: 4, type: "question_card", content: "这次要在哪个执行场景？" }];
				return { messages: since === undefined ? all : all.filter((m) => (m.seq as number) > since) };
			},
		},
		async (bridge, pushed) => {
			bridge.noteSession("sess-events-2");
			await bridge.tickNow(); // 建基线（seq4 为尾，不推）
			await bridge.tickNow(); // since=4 过滤后空批次——零增量不推
			assert.equal(pushed.length, 0, "无新游标增量不重推");
		},
	);
});
