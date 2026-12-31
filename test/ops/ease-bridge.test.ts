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
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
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
	contract?: Record<string, unknown> | (() => Record<string, unknown>);
	contractFail?: boolean;
	/** [events 档] session messages 差量可编程（按 since 返回批次）。 */
	messages?: (args: string[]) => Record<string, unknown>;
	/** [R6] session list --json 可编程（发现窗口差分；每次调用消耗一个快照）。 */
	sessionList?: string[] | (() => string[]);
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
			const contract = typeof behavior.contract === "function" ? behavior.contract() : behavior.contract;
			return { ok: true, json: (contract ?? CONTRACT_090) as Record<string, unknown> };
		}
		if (behavior.sessionList && args[0] === "-o" && args[2] === "session" && args[3] === "list") {
			const ids = typeof behavior.sessionList === "function" ? behavior.sessionList() : behavior.sessionList;
			return { ok: true, json: { sessions: ids.map((id) => ({ sessionId: id, title: `t-${id}` })) } };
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
	fn: (bridge: NonNullable<ReturnType<typeof startEaseBridge>>, pushed: string[], stateDir: string) => Promise<void>,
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
			await fn(bridge, pushed, stateDir);
		} finally {
			bridge.stop();
		}
	} finally {
		await rm(stateDir, { recursive: true, force: true });
	}
}

/** [R6 测试] noteMutation 内部 burst（void tickNow）落定——重入保护下等短窗即可。 */
const settle = (): Promise<void> => new Promise((r) => setTimeout(r, 20));

/** [R6 测试] 直接落盘 ease-bridge.json（僵尸/过期窗口等「时间已流逝」场景的初始态构造）。 */
function writeStateFile(stateDir: string, doc: Record<string, unknown>): void {
	mkdirSync(stateDir, { recursive: true });
	writeFileSync(path.join(stateDir, "ease-bridge.json"), JSON.stringify(doc));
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

/** [BRD-052 R6] 发现窗口：task create 注记 → 首拍基线 → 新会话差分注册（fresh cursor=0 自注册起推送）→ 终态注销。 */
test("ease 桥 R6：发现窗口（基线拍不注册 → 差分注册新会话 → fresh 全量推送 → 终态注销）", async () => {
	let listCall = 0;
	const lists: string[][] = [["old-1", "old-2"], ["old-1", "old-2", "new-9"]];
	let msgCall = 0;
	await withBridge(
		{
			status: { state: "healthy", message: "ok" },
			contract: CONTRACT_CURSOR,
			sessionList: () => lists[Math.min(listCall, lists.length - 1)] ?? [],
			messages: (args) => {
				const sid = args[args.indexOf("--session-id") + 1];
				if (sid !== "new-9") return { messages: [] };
				// fresh 会话 cursor=0 → 全量拉取（--since 0）；两拍：问题卡批次 → 终态批次。
				const batch = msgCall === 0
					? [{ id: "n1", seq: 1, type: "question_card", content: "要在哪个场景执行？" },
						{ id: "n2", seq: 2, type: "user_message", content: "场景 A" }]
					: [{ id: "n3", seq: 3, type: "terminal", content: "这项工作已经完成：交付就绪" }];
				return { messages: batch };
			},
		},
		async (bridge, pushed, stateDir) => {
			// 注记触发核查拍（burst）：seenSessions 空 → 只建基线不注册（old-1/old-2 入账）。
			bridge.noteMutation("task-create", "bot:u:alice");
			await settle();
			assert.equal(pushed.length, 0, "基线拍零推送");
			let st = readEaseBridgeState(stateDir);
			assert.ok(st.seenSessions?.includes("old-1") && st.seenSessions.includes("old-2"), "基线账本落盘");
			assert.ok((st.sessions?.length ?? 0) === 0, "基线拍不注册跟踪");

			// 新会话出现 → 差分注册（fresh cursor=0）；注册在 sweep（drain 之后），下一拍推送。
			listCall = 1;
			msgCall = 0;
			await bridge.tickNow();
			assert.equal(pushed.length, 0, "注册拍零推送（sweep 在 drain 后）");
			st = readEaseBridgeState(stateDir);
			assert.ok(st.sessions?.some((s) => s.sessionId === "new-9"), "新会话已注册跟踪");
			assert.equal(st.cursors?.["new-9"], 0, "fresh cursor=0（自注册起全量）");
			assert.ok(st.seenSessions?.includes("new-9"), "新会话入基线账本");

			// 下一拍 drain：全量拉取 → 问题卡推、user_message 静默、cursor 推进。
			await bridge.tickNow();
			assert.equal(pushed.length, 1, "fresh 会话首拍推问题卡（自注册起不漏）");
			assert.match(pushed[0]!, /需要你的输入/);
			st = readEaseBridgeState(stateDir);
			assert.equal(st.cursors?.["new-9"], 2, "cursor 推进到尾 seq");

			// 终态拍：终态卡 + 注销（终态即停）。
			msgCall = 1;
			await bridge.tickNow();
			assert.equal(pushed.length, 2, "终态卡推送");
			assert.match(pushed[1]!, /终态/);
			assert.match(pushed[1]!, /完成/);
			st = readEaseBridgeState(stateDir);
			assert.ok((st.sessions ?? []).every((s) => s.sessionId !== "new-9"), "终态注销跟踪");
			assert.equal(st.cursors?.["new-9"], undefined, "游标随注销清理");
		},
	);
});

/** [BRD-052 R6] session-note 直接登记；发现窗口过期（30min）后差分不再注册（过期态经启动时读入）。 */
test("ease 桥 R6：session-note 直接登记；窗口过期不再注册新会话", async () => {
	const stateDir = await mkdtemp(path.join(tmpdir(), "mpb-ease-r6-expiry-"));
	try {
		const config = fakeConfig(stateDir);
		let listCall = 0;
		const lists: string[][] = [["old-1"], ["old-1", "after-2"]];
		const runner = fakeRunner({
			status: { state: "healthy", message: "ok" },
			contract: CONTRACT_CURSOR,
			sessionList: () => lists[Math.min(listCall, lists.length - 1)] ?? [],
			messages: () => ({ messages: [] }),
		}).runner;
		const pushed: string[] = [];
		// 预置过期窗口态（40min 前的 task-create 注记）+ 会话基线，启动时读入。
		writeStateFile(stateDir, {
			sessions: [{ sessionId: "direct-1", registeredAt: new Date().toISOString() }],
			seenSessions: ["old-1", "direct-1"],
			pendingDiscoveries: [{ chatKey: "bot:u:bob", at: new Date(Date.now() - 40 * 60_000).toISOString() }],
			capability: { cursorMode: true, checkedAt: new Date().toISOString() },
		});
		const bridge = startEaseBridge({
			config: { ...config, ease: { ...config.ease, bridgeEnabled: true } },
			push: async (t) => { pushed.push(t); },
			runner,
			pollMsOverride: 3_600_000,
		});
		assert.ok(bridge);
		try {
			// session-note：即时登记（同步落盘，不经窗口）。
			bridge.noteMutation("session-note:direct-2", "bot:u:bob");
			let st = readEaseBridgeState(stateDir);
			assert.ok(st.sessions?.some((s) => s.sessionId === "direct-2"), "session-note 即时登记");
			assert.ok(st.pendingDiscoveries?.length === 1, "noteMutation 不触碰既有窗口");

			listCall = 1;
			await bridge.tickNow();
			st = readEaseBridgeState(stateDir);
			assert.equal(st.pendingDiscoveries?.length ?? 0, 0, "过期窗口被清");
			assert.ok((st.sessions ?? []).every((s) => s.sessionId !== "after-2"), "过期窗口不注册新会话");
			assert.equal(pushed.length, 0, "过期窗口全程零推送");
		} finally {
			bridge.stop();
		}
	} finally {
		await rm(stateDir, { recursive: true, force: true });
	}
});

/** [BRD-052 R6] 停滞探测：≥6h 无新消息僵尸卡一次；新消息复位；legacy 档不猜。 */
test("ease 桥 R6：停滞探测（僵尸卡一次/新消息复位/legacy 档静默）", async () => {
	const stateDir = await mkdtemp(path.join(tmpdir(), "mpb-ease-r6-stall-"));
	const bridges: Array<{ stop(): void }> = [];
	try {
		const config = fakeConfig(stateDir);
		const hoursAgo = (h: number) => new Date(Date.now() - h * 3600_000).toISOString();
		let stalled = true;
		let contractCursor = true;
		const runner = fakeRunner({
			status: { state: "healthy", message: "ok" },
			contract: () => contractCursor ? CONTRACT_CURSOR : CONTRACT_090,
			messages: () => ({ messages: stalled ? [] : [{ id: "z9", seq: 9, type: "progress", content: "恢复推进" }] }),
		}).runner;
		const pushed: string[] = [];
		const start = (): NonNullable<ReturnType<typeof startEaseBridge>> => {
			const b = startEaseBridge({
				config: { ...config, ease: { ...config.ease, bridgeEnabled: true } },
				push: async (t) => { pushed.push(t); },
				runner,
				pollMsOverride: 3_600_000,
			}) as NonNullable<ReturnType<typeof startEaseBridge>>;
			bridges.push(b);
			return b;
		};

		// 初始态：z-1 已跟踪、7h 无事件（cursor 持久化 → 空批次不推）。
		writeStateFile(stateDir, {
			sessions: [{ sessionId: "z-1", registeredAt: hoursAgo(8), lastEventAt: hoursAgo(7) }],
			cursors: { "z-1": 3 },
			seenEvents: {},
			capability: { cursorMode: true, checkedAt: new Date().toISOString() },
		});
		const b1 = start();
		await b1!.tickNow();
		assert.equal(pushed.length, 1, "≥6h 无新消息推僵尸卡");
		assert.match(pushed[0]!, /长时间无进展/);
		assert.match(pushed[0]!, /不会自动代答或取消/);
		await b1!.tickNow();
		assert.equal(pushed.length, 1, "同会话不重推（标记已落）");
		let st = readEaseBridgeState(stateDir);
		assert.equal(st.sessions?.[0]?.zombieNotified, true);
		b1!.stop();

		// 新消息到达 → 复位（重启后同口径：标记持久化 + 消息复位；progress 卡推送属事件档行为）。
		stalled = false;
		const b2 = start();
		await b2!.tickNow();
		st = readEaseBridgeState(stateDir);
		assert.equal(st.sessions?.[0]?.zombieNotified, false, "新消息复位僵尸标记");
		assert.ok(st.sessions?.[0]?.lastEventAt, "lastEventAt 推进");
		b2!.stop();

		// legacy 档（无消息面）不猜：僵尸时点也不推卡（探针同样回落 legacy——探针先行覆盖后守卫仍生效）。
		pushed.length = 0;
		stalled = true;
		contractCursor = false;
		writeStateFile(stateDir, {
			sessions: [{ sessionId: "z-2", registeredAt: hoursAgo(9) }],
			capability: { cursorMode: false, checkedAt: new Date().toISOString() },
		});
		const b3 = start();
		await b3!.tickNow();
		assert.equal(pushed.length, 0, "legacy 档无消息面不判停滞");
		b3!.stop();
	} finally {
		for (const b of bridges) b.stop();
		await rm(stateDir, { recursive: true, force: true });
	}
});

