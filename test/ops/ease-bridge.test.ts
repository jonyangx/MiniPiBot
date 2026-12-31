/**
 * ease 桥（BRD-052）行为测试：fake ease-cli runner 注入，验证——
 * ① 能力门控：off 零启动；agent-context 契约探针读 contract.messagesCommand 结构化字段
 *    （[EM-120-S1] schema ≥4 契约对齐；命令树推断废弃——schema 2/3 形态一律不武装）；
 * ② monitor 档（status --json 结构化状态，0.9.0 实测口径）：healthy 静默运行 / recovering
 *    （未登录）提醒卡同一失效期一次 + healthy 复位 + 跨重启不重推 / unreachable 静默 /
 *    未知状态静默不猜 / CLI 缺失静默分类；
 * ③ 推送纪律：markdown 格式报错降级纯文本重试；推送失败重试有界（防毒丸）；
 * ④ 状态持久化：sessions 登记、capability、diag 落盘 ease-bridge.json；
 * ⑤ events 档（EM-120-S1 契约面）：--events-only 差量、subtype 结构化分类、任务级终态
 *    verdict 判据（步骤级交付不推不注销）、重启续读、quietReason 恢复即清。
 */
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { readFileSync, writeFileSync } from "node:fs";
import { test } from "node:test";
import {
	classifyEaseMessage,
	classifyEaseStatus,
	easeTerminalVerdict,
	nextEaseMessagesCursor,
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

/** EM-084 P0 落地后的历史契约形态（session messages 带 --since 游标，无 contract 块）——
 * [EM-120-S1] 起命令树不再武装事件档（反推断锚；schema 2 快照）。 */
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

/**
 * [EM-120-S1] schema 4 真实契约形态（2026-12-31 develop CLI 实测快照）：contract 结构化
 * 能力字段（messagesCommand/eventTyping）＋compatibility 版本协商——探针权威源。
 */
const CONTRACT_SCHEMA4 = {
	schema_version: 4,
	commands: [
		{
			name: "task",
			commands: [
				{ name: "list", options: [{ flag: "--json" }] },
				{ name: "messages", options: [{ flag: "--session-id <value>" }, { flag: "--since <value>" }, { flag: "--limit <value>" }, { flag: "--events-only" }] },
			],
		},
	],
	contract: {
		readOnlyCommitment: "task messages 是只读旁观…",
		cursor: "…nextAfterSeq…",
		messagesCommand: "task",
		eventTyping: { subtypes: ["stage", "heartbeat"], terminalVerdict: ["completed", "failed"], eventsOnly: true },
	},
	compatibility: { schemaVersion: 4, minSupportedSchemaVersion: 1, upgradeHint: "…fail-fast…" },
};

/** 可编程 fake runner：status/agent-context 按预置返回。 */
function fakeRunner(behavior: {
	status?: EaseStatusRow | (() => EaseStatusRow);
	statusFail?: string;
	contract?: Record<string, unknown>;
	contractFail?: boolean;
	/** [events 档] session messages 差量可编程（按 since 返回批次）。 */
	messages?: (args: string[]) => Record<string, unknown>;
	/** [会话 id→任务 id] task list 反查可编程（label 刷新路径）。 */
	taskList?: Record<string, unknown> | Array<Record<string, unknown>>;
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
		if (behavior.taskList !== undefined && args[0] === "task" && args[1] === "list") {
			return { ok: true, json: (Array.isArray(behavior.taskList) ? { tasks: behavior.taskList } : behavior.taskList) as Record<string, unknown> };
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

test("ease 桥：off（缺省）零启动；探针读 contract 结构化字段（[EM-120-S1] 契约对齐——命令树推断废弃）", () => {
	const stateDir0 = fakeConfig("/tmp").stateDir;
	assert.equal(startEaseBridge({ config: fakeConfig(stateDir0), push: async () => {} }), null);

	const legacy = parseEaseCapability(CONTRACT_090);
	assert.equal(legacy.schemaVersion, 1);
	assert.equal(legacy.cursorMode, false);
	assert.ok(legacy.checkedAt);
	// [EM-120-S1] 命令树有 --since 但无 contract.messagesCommand（schema 2/3 形态）——
	// 不武装（反推断回归锚：12-29 事故形态=按命令树推断的消费侧断裂，上游已立法不支持）。
	const cursor = parseEaseCapability(CONTRACT_CURSOR);
	assert.equal(cursor.cursorMode, false);
	assert.equal(cursor.messagesCommand, undefined);
	const schema4 = parseEaseCapability(CONTRACT_SCHEMA4);
	assert.equal(schema4.cursorMode, true);
	assert.equal(schema4.messagesCommand, "task");
	assert.equal(schema4.schemaVersion, 4);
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
		const r = fakeRunner({ status: { state: "recovering", message: "未登录" }, contract: CONTRACT_SCHEMA4 });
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

/** [2026-12-31 修复] 问题卡推送完整性：需人工事件的正文放宽（1000 字符/保留换行/选项逐行）。
 * 背景（e1492 收口问题卡实发）：旧版 clipLine(text, 300) 把 content 压平单行并截 300 字符——
 * 问题全文（含三选项）被截在正文中间，用户须追加询问才能拿到全文。企微 markdown 通道按
 * 3500B/块自动分块（wecom.ts PUSH_MARKDOWN_CHUNK_BYTES），1000 字符远未触界——截断是桥侧
 * 早年防御性限额，不是通道限制。信息性事件（stage/blocked）维持窄口径不动。
 */
test("ease 桥 events 档：问题卡推送正文完整性（放宽截断＋保留换行结构）", async () => {
	const longBody = `@jonyang 需要你确认：BRD-118 已全量交付，F3 交付门 PASS。收口前发现 2 处缺口：\n① admin/package-lock.json 根依赖表仍列 9 项已删依赖；\n② 两处过期注释。问题卡给出三个选项：\n1. 补齐后收口（推荐）——派 DA 刷新 lockfile 修正注释\n2. 只补 lockfile：注释记入遗留\n3. 结束任务：缺口记入遗留\n${"细节补齐。".repeat(180)}`;
	const batches: Array<Array<Record<string, unknown>>> = [
		[{ id: "m1", seq: 1, authorId: "ease", type: "agent_message", content: "受理" }],
		[{ id: "m2", seq: 2, type: "question_card", content: longBody }],
	];
	let call = 0;
	await withBridge(
		{
			status: { state: "healthy", message: "ok" },
			contract: CONTRACT_SCHEMA4,
			messages: () => ({ messages: batches[Math.min(call, batches.length - 1)] ?? [], nextAfterSeq: 2 }),
		},
		async (bridge, pushed) => {
			bridge.noteSession("sess-qfull");
			await bridge.tickNow();
			call = 1;
			await bridge.tickNow();
			assert.equal(pushed.length, 1, "差分推问题卡一条（task list 无行→无基线卡）");
			const card = pushed[0]!;
			assert.match(card, /需要你的输入/);
			// 完整性：三个选项全部在卡内（旧版 300 截断下 1/2/3 选项与正文尾部全被切）。
			assert.match(card, /1\. 补齐后收口/);
			assert.match(card, /2\. 只补 lockfile/);
			assert.match(card, /3\. 结束任务/);
			// 结构保留：换行不压平（选项逐行可读——旧版 clipLine 把 \\s+ 压成单空格）。
			assert.ok(card.includes("\n1. 补齐后收口"), "选项行换行保留");
			// 限宽仍在（1000 字符截断标记），不是无限全文。
			assert.match(card, /…$/m);
		},
	);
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
});

test("[EM-120-S1] 任务级终态 verdict 结构化透传（步骤级交付恒无 verdict＝非任务终态）", () => {
	assert.equal(easeTerminalVerdict({ type: "terminal", verdict: "completed", content: "这项工作已经完成：交付" })?.kind, "completed");
	assert.equal(easeTerminalVerdict({ type: "terminal", verdict: "failed", content: "任务失败：分支缺失" })?.kind, "failed");
	assert.equal(easeTerminalVerdict({ type: "terminal", verdict: "cancelled", content: "已取消" })?.kind, "cancelled");
	assert.equal(easeTerminalVerdict({ type: "terminal", content: "本阶段交付已就绪，后续按已确认的分工继续。" }), undefined, "步骤级交付（无 verdict）非任务终态——不推卡不注销");
	assert.equal(easeTerminalVerdict({ type: "terminal", verdict: "unknown-value", content: "…" }), undefined, "未知 verdict 值 fail-closed 不猜");
});

/** [BRD-052 R2/R3 events 档] 差量拉取行为：基线建尺→差分推送→终态即停＋注销＋去重。 */
test("ease 桥 events 档：cursor 差量拉取（基线不回放/差分推卡/任务级终态注销/重启去重）", async () => {
	// 三拍消息流：拍 1（基线 seq3）→ 拍 2（问题卡 seq4＋阶段 seq5）→ 拍 3（任务级终态 seq6）。
	const batches: Array<Array<Record<string, unknown>>> = [
		[{ id: "m1", seq: 1, authorId: "user", type: "user_message", content: "派发" },
		 { id: "m3", seq: 3, authorId: "ease", type: "agent_message", content: "受理" }],
		[{ id: "m4", seq: 4, authorId: "ease", type: "question_card", content: "这次要在哪个执行场景？" },
		 { id: "m5", seq: 5, authorId: "ease", type: "progress", subtype: "stage", content: "分析路由完成" }],
		[{ id: "m6", seq: 6, authorId: "ease", type: "terminal", verdict: "completed", content: "这项工作已经完成：交付物就绪" }],
	];
	let call = 0;
	let seenSince: string | undefined;
	await withBridge(
		{
			status: { state: "healthy", message: "ok" },
			contract: CONTRACT_SCHEMA4,
			messages: (args) => {
				const sinceIdx = args.indexOf("--since");
				seenSince = sinceIdx >= 0 ? args[sinceIdx + 1] : undefined;
				const batch = batches[Math.min(call, batches.length - 1)] ?? [];
				return { messages: batch, nextAfterSeq: batch.at(-1)?.seq };
			},
		},
		async (bridge, pushed) => {
			bridge.noteSession("sess-events-1");
			// 拍 1：基线建尺（不推历史；task list 无行→无基线卡）。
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
			// 拍 3：任务级终态（带 verdict）→ 终态卡＋注销。
			await bridge.tickNow();
			assert.equal(pushed.length, 3, "任务级终态推卡");
			assert.match(pushed[2]!, /终态/);
			assert.match(pushed[2]!, /完成/);
			assert.equal(bridge.snapshot().sessions?.length, 0, "任务级终态注销跟踪");
		},
	);
	// 重启去重：同一 message id + 相同指纹不再推（跨进程 seenEvents 账本）。
	await withBridge(
		{
			status: { state: "healthy", message: "ok" },
			contract: CONTRACT_SCHEMA4,
			messages: (args) => {
				// 语义化 fake：按 --since 过滤（seq > since 才返回——游标契约同构；空页无 nextAfterSeq）。
				const sinceIdx = args.indexOf("--since");
				const since = sinceIdx >= 0 ? Number(args[sinceIdx + 1]) : undefined;
				const all = [{ id: "m4", seq: 4, type: "question_card", content: "这次要在哪个执行场景？" }];
				const filtered = since === undefined ? all : all.filter((m) => (m.seq as number) > since);
				return { messages: filtered, ...(filtered.length ? { nextAfterSeq: filtered.at(-1)?.seq } : {}) };
			},
		},
		async (bridge, pushed) => {
			bridge.noteSession("sess-events-2");
			await bridge.tickNow(); // 建基线（seq4 为尾，不推）＋盯守生效卡
			assert.equal(pushed.length, 0, "首拍建基线不回放历史（无行不发卡）");
			await bridge.tickNow(); // since=4 过滤后空批次——零增量不重推
			assert.equal(pushed.length, 0, "无新游标增量不重推（无行不发基线卡）");
		},
	);
});

/* ---------------- 2026-12-31 修复：1.0.81（schema 3，EM-096 会话族退役）重映射 ---------------- */

/**
 * schema 3 真实契约快照（2026-12-31 本机 agent-context --json 实测形态）：游标能力迁到
 * task 族 task messages（flags 含 --since/--session-id/--limit），session 族整族退役——
 * 但**无 contract 结构化字段**。[EM-120-S1 契约对齐] 后此形态不再武装（命令树推断废弃），
 * 保留为反推断回归锚（12-29 事故形态：命令面迁移未 bump 版本语义，按树推断的消费侧断裂）。
 */
const CONTRACT_SCHEMA3 = {
	schema_version: 3,
	commands: [
		{
			name: "task",
			commands: [
				{ name: "list", options: [{ flag: "--json" }] },
				{ name: "messages", options: [{ flag: "--project <名称>" }, { flag: "--session-id <value>" }, { flag: "--since <value>" }, { flag: "--limit <value>" }] },
				{ name: "watch", options: [{ flag: "--timeout <秒>" }] },
			],
		},
	],
};

/** schema 3 但 task messages 无 --since（游标面未上）——fail-closed 保持 legacy。 */
const CONTRACT_SCHEMA3_NO_CURSOR = {
	schema_version: 3,
	commands: [
		{ name: "task", commands: [{ name: "messages", options: [{ flag: "--session-id <value>" }, { flag: "--limit <value>" }] }] },
	],
};

test("[EM-120-S1] 探针反推断回归锚：schema 3 命令树有 task messages --since 但无 contract 字段——不武装", () => {
	// 12-29 事故形态的镜像锚：命令树推断曾被上游立法废弃（BOT.md 契约纪律——命令面迁移
	// 须 bump schema_version＋弃用窗口）。schema 3（含 12-31 修复当日的双面兼容形态）如今
	// 一律不武装；唯一武装判据＝contract.messagesCommand 结构化字段（schema ≥4）。
	const cap = parseEaseCapability(CONTRACT_SCHEMA3);
	assert.equal(cap.cursorMode, false, "命令树 --since 不再武装（推断废弃）");
	assert.equal(cap.messagesCommand, undefined);
	assert.equal(cap.schemaVersion, 3);
	const noCursor = parseEaseCapability(CONTRACT_SCHEMA3_NO_CURSOR);
	assert.equal(noCursor.cursorMode, false);
	assert.equal(noCursor.messagesCommand, undefined);
	// 即使双面并存（task＋session 族命令树都有 --since）也按契约字段判——无字段即不武装。
	const both = parseEaseCapability({ schema_version: 3, commands: [...CONTRACT_SCHEMA3.commands, { name: "session", commands: [{ name: "messages", options: [{ flag: "--since <cursor>" }] }] }] });
	assert.equal(both.cursorMode, false);
	assert.equal(parseEaseCapability(CONTRACT_CURSOR).cursorMode, false);
});

test("[EM-120-S1] events 档（契约面）：--events-only 差量＋subtype 结构化＋任务级终态注销（步骤级交付不注销）", async () => {
	// 四拍：①基线（nextAfterSeq=100）→ ②阶段(subtype)＋漏网心跳(结构化静默)＋问题卡 →
	// ③步骤级交付（terminal 无 verdict——不推不注销）→ ④任务级终态（verdict）注销。
	const batches = [
		{ messages: [{ id: "b1", seq: 100, type: "agent_message", content: "受理" }], nextAfterSeq: 100 },
		{
			messages: [
				{ id: "s1", seq: "101", type: "progress", subtype: "stage", node: { kind: "stage", detail: "SA 开始执行" }, content: "【SA 开始执行】已受理：@SA 预检段任务" },
				{ id: "h1", seq: "102", type: "progress", subtype: "heartbeat", node: { kind: "status", detail: "等待成员完成当前工作" }, content: "项目服务 08:53 核对结果：等待成员完成当前工作。最近阶段：SA 开始执行。" },
				{ id: "q1", seq: "103", type: "question_card", content: "选哪个执行场景？" },
			],
			nextAfterSeq: 103,
		},
		{ messages: [{ id: "d1", seq: 104, type: "terminal", content: "本阶段交付已就绪，后续按已确认的分工继续。" }], nextAfterSeq: 104 },
		{ messages: [{ id: "t1", seq: 105, type: "terminal", verdict: "completed", content: "这项工作已经完成：交付" }], nextAfterSeq: 105 },
	];
	let call = 0;
	let sinceArg: string | undefined;
	let sawEventsOnly = false; // 反向哨兵：桥已不带 --events-only（心跳卡需全消息面）
	let sawTaskMessages = false;
	await withBridge(
		{
			status: { state: "healthy", message: "ok" },
			contract: CONTRACT_SCHEMA4,
			messages: (args) => {
				sawEventsOnly = args.includes("--events-only");
				sawTaskMessages = args.includes("task") && args.includes("messages");
				const sinceIdx = args.indexOf("--since");
				sinceArg = sinceIdx >= 0 ? args[sinceIdx + 1] : undefined;
				return batches[Math.min(call, batches.length - 1)] as Record<string, unknown>;
			},
		},
		async (bridge, pushed) => {
			bridge.noteSession("sess-task-1");
			await bridge.tickNow(); // 基线：不推历史，游标=nextAfterSeq。
			assert.equal(pushed.length, 0, "首拍建基线不回放");
			assert.ok(sawTaskMessages, "差量走 task messages 全消息面（EM-126 心跳卡需心跳进流）");
			assert.equal(sawEventsOnly, false, "不带 --events-only（该面滤心跳＝心跳卡死代码，实发已证）");
			assert.equal(bridge.snapshot().cursors?.["sess-task-1"], 100, "基线游标取顶层 nextAfterSeq");
			call = 1;
			await bridge.tickNow();
			assert.equal(pushed.length, 2, "阶段卡＋问题卡（心跳按 subtype 结构化静默）");
			assert.match(pushed[0]!, /进展/);
			assert.match(pushed[1]!, /需要你的输入/);
			assert.equal(sinceArg, "100", "差量从 nextAfterSeq 续读");
			assert.equal(bridge.snapshot().cursors?.["sess-task-1"], 103, "游标推进到新 nextAfterSeq");
			call = 2;
			await bridge.tickNow();
			assert.equal(pushed.length, 2, "步骤级交付（terminal 无 verdict）零推送");
			assert.equal(bridge.snapshot().sessions?.length, 1, "步骤级交付不注销盯守（EM-120-S1 判据——既有隐患根治锚）");
			call = 3;
			await bridge.tickNow();
			assert.equal(pushed.length, 3, "任务级终态（带 verdict）推卡");
			assert.match(pushed[2]!, /终态/);
			assert.equal(bridge.snapshot().sessions?.length, 0, "任务级终态注销跟踪");
		},
	);
});

test("[EM-120-S1] 心跳结构化静默（subtype=heartbeat；零文案正则）", () => {
	assert.equal(classifyEaseMessage({ type: "progress", subtype: "stage", content: "【SA 开始执行】已受理" }), "stage");
	assert.equal(classifyEaseMessage({ type: "progress", subtype: "heartbeat", content: "项目服务 08:53 核对结果：等待成员完成当前工作。" }), undefined, "漏网心跳按结构化字段静默");
	assert.equal(classifyEaseMessage({ type: "progress", content: "分析路由完成" }), "stage", "非心跳 progress 照推（--events-only 上游已滤，此处为分类语义）");
});

test("ease 桥：nextEaseMessagesCursor（顶层 nextAfterSeq 直读；字符串强转）", () => {
	assert.equal(nextEaseMessagesCursor({ nextAfterSeq: 2274 }), 2274);
	assert.equal(nextEaseMessagesCursor({ nextAfterSeq: "2255" }), 2255, "字符串 nextAfterSeq 强转");
	assert.equal(nextEaseMessagesCursor({}), undefined, "契约外缺失 → undefined（不再回退消息 seq 推导）");
});

test("ease 桥：静默恢复即清 quietReason（旧版残留误导排障的回归锚）", async () => {
	const stateDir = await mkdtemp(path.join(tmpdir(), "mpb-ease-bridge-quiet-"));
	const config = fakeConfig(stateDir);
	try {
		let failStatus = true;
		const runner: EaseCliRunner = async (args) => {
			if (args[0] === "status" && args[1] === "--json") {
				return failStatus ? { ok: false, error: "ease 服务端不可达" } : { ok: true, json: { state: "healthy", message: "ok" } };
			}
			if (args[0] === "agent-context" && args[1] === "--json") return { ok: true, json: CONTRACT_090 as Record<string, unknown> };
			return { ok: false, error: `unexpected args: ${args.join(" ")}` };
		};
		const bridge = startEaseBridge({
			config: { ...config, ease: { ...config.ease, bridgeEnabled: true } },
			push: async () => {},
			runner,
			pollMsOverride: 3_600_000,
		})!;
		await bridge.tickNow();
		assert.equal(bridge.snapshot().diag?.quietReason, "runtime-unavailable", "静默期记录原因");
		assert.equal(readEaseBridgeState(stateDir).diag?.quietReason, "runtime-unavailable", "落盘可见");
		failStatus = false;
		await bridge.tickNow();
		assert.equal(bridge.snapshot().diag?.health, "running");
		assert.equal(bridge.snapshot().diag?.quietReason, undefined, "恢复即清陈旧静默因（内存）");
		assert.equal(readEaseBridgeState(stateDir).diag?.quietReason, undefined, "落盘同步清除");
		bridge.stop();
	} finally {
		await rm(stateDir, { recursive: true, force: true });
	}
});

test("ease 桥：removeSession 显式注销（游标一并清除）＋snapshot 活内存态", async () => {
	await withBridge({ status: { state: "healthy", message: "ok" }, contract: CONTRACT_SCHEMA4, messages: () => ({ messages: [] }) }, async (bridge) => {
		bridge.noteSession("sess-a");
		bridge.noteSession("sess-b");
		assert.equal(bridge.snapshot().sessions?.length, 2);
		assert.equal(bridge.removeSession("sess-a"), true);
		assert.equal(bridge.removeSession("sess-a"), false, "重复注销幂等返回 false");
		assert.deepEqual(bridge.snapshot().sessions?.map((s) => s.sessionId), ["sess-b"]);
	});
});

test("ease 桥 events 档：重启续读（游标/去重账本跨进程保留，停机期事件差量补投不重建基线）", async () => {
	const stateDir = await mkdtemp(path.join(tmpdir(), "mpb-ease-bridge-resume-"));
	const config = fakeConfig(stateDir);
	const cfg = { ...config, ease: { ...config.ease, bridgeEnabled: true } };
	try {
		let sinceArg: string | undefined;
		const messages = (args: string[]): Record<string, unknown> => {
			const i = args.indexOf("--since");
			sinceArg = i >= 0 ? args[i + 1] : undefined;
			if (sinceArg === undefined) return { messages: [{ id: "m0", seq: 10, type: "agent_message", content: "受理" }], nextAfterSeq: 10 };
			return { messages: [{ id: "m1", seq: 11, type: "progress", content: "【SA 开始执行】已受理：分析段任务" }], nextAfterSeq: 11 };
		};
		const r = fakeRunner({ status: { state: "healthy", message: "ok" }, contract: CONTRACT_SCHEMA4, messages });
		const b1 = startEaseBridge({ config: cfg, push: async () => {}, runner: r.runner, pollMsOverride: 3_600_000 })!;
		b1.noteSession("sess-resume");
		await b1.tickNow(); // 基线：游标 10，零推送。
		assert.equal(b1.snapshot().cursors?.["sess-resume"], 10);
		assert.equal(readEaseBridgeState(stateDir).cursors?.["sess-resume"], 10, "游标落盘");
		b1.stop();

		// 重启同 stateDir：加载持久游标（不重建基线），停机期消息差量补投。
		const pushed: string[] = [];
		const b2 = startEaseBridge({ config: cfg, push: async (t) => { pushed.push(t); }, runner: r.runner, pollMsOverride: 3_600_000 })!;
		assert.equal(b2.snapshot().cursors?.["sess-resume"], 10, "重启加载持久游标");
		await b2.tickNow();
		assert.equal(sinceArg, "10", "差量从持久游标续读（非基线重建）");
		assert.equal(pushed.length, 1, "停机期事件差量补投");
		assert.match(pushed[0]!, /进展/);
		b2.stop();
	} finally {
		await rm(stateDir, { recursive: true, force: true });
	}
});

/** [会话 id→任务 id] 事件卡对外标识：任务号优先（登记 label 直显＋推卡前 task list 反查刷新），
 * 反查未命中/失败沿用存量；无任务号回退会话短码＝改造前行为（旧态零破坏）。 */
test("ease 桥 events 档：事件卡身份用任务号（label 直显＋反查刷新＋回退兜底）", async () => {
	const batchesBySession: Record<string, Array<Array<Record<string, unknown>>>> = {
		"sess-rt": [[{ id: "m1", seq: 1, type: "progress", content: "受理" }], [{ id: "m2", seq: 2, type: "progress", content: "阶段推进" }]],
		"sess-fixed": [[{ id: "m3", seq: 1, type: "progress", content: "受理" }], [{ id: "m4", seq: 2, type: "progress", content: "继续执行" }]],
	};
	let round = 0;
	await withBridge(
		{
			status: { state: "healthy", message: "ok" },
			contract: CONTRACT_SCHEMA4,
			messages: (args) => {
				const sid = args[args.indexOf("--session-id") + 1] as string;
				return { messages: batchesBySession[sid]?.[Math.min(round, 1)] ?? [], nextAfterSeq: 2 };
			},
			taskList: { tasks: [{ sessionId: "sess-rt", code: "T-rt-9", id: "id-9", status: "running" }] },
		},
		async (bridge, pushed) => {
			bridge.noteSession("sess-rt");
			bridge.noteSession("sess-fixed", undefined, "T-118");
			await bridge.tickNow();
			round = 1;
			await bridge.tickNow();
			assert.equal(pushed.length, 3, "sess-rt 基线卡＋两会话各一张进展卡（sess-fixed 行未命中无基线卡）");
			assert.ok(pushed.some((t) => t.includes("（任务 T-rt-9）")), "无登记 label→task list 反查刷新：卡标题用任务号");
			assert.ok(pushed.some((t) => t.includes("（任务 T-118）")), "有登记 label 直显（反查未命中该会话时沿用存量）");
			const snapshot = bridge.snapshot();
			assert.equal(snapshot.sessions?.find((s) => s.sessionId === "sess-rt")?.label, "T-rt-9", "反查结果回写登记表（陈旧可再刷）");
			assert.equal(snapshot.sessions?.find((s) => s.sessionId === "sess-fixed")?.label, "T-118", "存量 label 不被未命中反查清空");
		},
	);
});

/** [会话 id→任务 id] 反查失败（task list 报错/无 taskList 行为）且无存量 label → 回退会话短码，
 * 与改造前渲染逐字一致（旧态零破坏＝现网存量会话不换装也拿到旧口径卡片）。 */
test("ease 桥 events 档：无任务号回退会话短码（反查失败零劣化）", async () => {
	const batches: Array<Array<Record<string, unknown>>> = [
		[{ id: "m1", seq: 1, type: "progress", content: "受理" }],
		[{ id: "m2", seq: 2, type: "progress", content: "阶段推进" }],
	];
	let call = 0;
	await withBridge(
		{
			status: { state: "healthy", message: "ok" },
			contract: CONTRACT_SCHEMA4,
			messages: () => ({ messages: batches[Math.min(call, batches.length - 1)] ?? [], nextAfterSeq: 2 }),
		},
		async (bridge, pushed) => {
			bridge.noteSession("sess-nolabel");
			await bridge.tickNow();
			call = 1;
			await bridge.tickNow();
			assert.equal(pushed.length, 1);
			assert.ok(pushed[0]!.includes("（会话 sess-nol）"), "回退会话短码＝改造前行为");
		},
	);
});

/** [受理卡] coordination「已受理」升受理里程碑（三层口径第二层）；「尚未收到…受理回执」
 * （未受理核对语）不含「已受理」连续子串不误伤；失败关键词优先级高于受理。 */
test("classifyEaseMessage：受理里程碑分类（已受理升卡/未受理核对语不误伤/失败优先）", () => {
	assert.equal(classifyEaseMessage({ type: "coordination", content: "任务已受理，暂时无法获取进度，正在核对。" }), "accepted");
	assert.equal(classifyEaseMessage({ type: "coordination", content: "尚未收到任务受理回执，正在核对，请勿重复提交。" }), undefined);
	assert.equal(classifyEaseMessage({ type: "coordination", content: "受理失败：目录基线与实际任务不一致。" }), "blocked");
	assert.equal(classifyEaseMessage({ type: "agent_message", content: "任务已受理" }), "accepted");
});

/** [受理卡] 集成：盯守后受理 coordination → 推受理卡（任务号标识）。 */
test("ease 桥 events 档：受理卡推送（coordination 已受理→里程碑卡）", async () => {
	const batches: Array<Array<Record<string, unknown>>> = [
		[{ id: "m1", seq: 1, type: "progress", content: "受理" }],
		[{ id: "m2", seq: 2, type: "coordination", content: "任务已受理，暂时无法获取进度，正在核对。" }],
	];
	let call = 0;
	await withBridge(
		{
			status: { state: "healthy", message: "ok" },
			contract: CONTRACT_SCHEMA4,
			messages: () => ({ messages: batches[Math.min(call, batches.length - 1)] ?? [], nextAfterSeq: 2 }),
			taskList: { tasks: [{ sessionId: "sess-acc", code: "T-acc-1", id: "id-acc-1", status: "running" }] },
		},
		async (bridge, pushed) => {
			bridge.noteSession("sess-acc");
			await bridge.tickNow(); // 基线＋盯守生效卡
			assert.equal(pushed.length, 1);
			assert.match(pushed[0]!, /盯守生效/);
			assert.match(pushed[0]!, /状态：running/);
			assert.match(pushed[0]!, /任务 T-acc-1/);
			call = 1;
			await bridge.tickNow(); // 受理 coordination → 受理卡
			assert.equal(pushed.length, 2);
			assert.match(pushed[1]!, /任务已受理/);
			assert.match(pushed[1]!, /（任务 T-acc-1）/);
		},
	);
});

/** [注册状态卡·重登记] unwatch 后重 watch（游标已在）同样发基线卡——首版只挂基线分支
 * 漏重登记场景（实发 22:13 重盯守无卡）；登记新鲜度触发修复后重登记必达。 */
test("ease 桥 events 档：重登记基线卡必达（游标已在也发——登记新鲜度触发）", async () => {
	await withBridge(
		{
			status: { state: "healthy", message: "ok" },
			contract: CONTRACT_SCHEMA4,
			messages: () => ({ messages: [], nextAfterSeq: undefined }),
			taskList: { tasks: [{ sessionId: "sess-rewatch", code: "T-rw-1", id: "id-rw-1", status: "running" }] },
		},
		async (bridge, pushed) => {
			bridge.noteSession("sess-rewatch");
			await bridge.tickNow();
			assert.equal(pushed.length, 1, "首登记：基线卡");
			assert.match(pushed[0]!, /盯守生效/);
			bridge.removeSession("sess-rewatch");
			bridge.noteSession("sess-rewatch"); // 重登记（游标随 removeSession 清除重建）
			await bridge.tickNow();
			assert.equal(pushed.length, 2, "重登记：基线卡再发（registeredAt 刷新＞cardedAt）");
			assert.match(pushed[1]!, /盯守生效/);
			// 同登记重复 tick 不重发（cardedAt 防重）。
			await bridge.tickNow();
			assert.equal(pushed.length, 2, "cardedAt 防重：同登记不重复发");
		},
	);
});

/** [执行中心跳卡] 长执行阶段心跳节流转推：新鲜登记窗内（10 分钟锚定 registeredAt）心跳静默
 * （基线卡已报现态，不近重复）；超窗后心跳推「执行中」平安卡＋hbCardAt 记账防重。 */
test("ease 桥 events 档：执行中心跳卡（新鲜窗静默＋超窗平安卡＋节流防重）", async () => {
	const stateDir = await mkdtemp(path.join(tmpdir(), "mpb-ease-hbcard-"));
	try {
		// 预置登记于 31 分钟前（超 10 分钟窗）——首拍心跳即应推平安卡。
		const staleRegistered = new Date(Date.now() - 31 * 60 * 1000).toISOString();
		writeFileSync(path.join(stateDir, "ease-bridge.json"), JSON.stringify({
			sessions: [{ sessionId: "sess-hb", registeredAt: staleRegistered, label: "T-hb-1" }],
			cursors: { "sess-hb": 10 },
			capability: { schemaVersion: 4, cursorMode: true, messagesCommand: "task", checkedAt: new Date().toISOString() },
		}));
		const batches: Array<Array<Record<string, unknown>>> = [
			[{ id: "h1", seq: 11, type: "progress", subtype: "heartbeat", content: "项目服务 22:26 核对结果：执行中。" }],
			[{ id: "h2", seq: 12, type: "progress", subtype: "heartbeat", content: "项目服务 22:31 核对结果：执行中。" }],
		];
		let call = 0;
		const config = { ...fakeConfig(stateDir), ease: { ...fakeConfig(stateDir).ease, bridgeEnabled: true } };
		const pushed: string[] = [];
		const bridge = startEaseBridge({
			config,
			push: async (text) => { pushed.push(text); },
			runner: fakeRunner({
				status: { state: "healthy", message: "ok" },
				contract: CONTRACT_SCHEMA4,
				messages: () => ({ messages: batches[Math.min(call, batches.length - 1)] ?? [], nextAfterSeq: 12 }),
			}).runner,
			pollMsOverride: 3_600_000,
		})!;
		try {
			await bridge.tickNow(); // 超窗心跳 → 平安卡
			assert.equal(pushed.length, 1, "超窗心跳推执行中平安卡");
			assert.match(pushed[0]!, /执行中/);
			assert.match(pushed[0]!, /（任务 T-hb-1）/);
			assert.match(pushed[0]!, /22:26 核对结果：执行中/);
			const st = readEaseBridgeState(stateDir);
			assert.ok(st.sessions?.[0]?.hbCardAt, "hbCardAt 记账（防重启重发）");
			call = 1;
			await bridge.tickNow(); // 窗内第二拍心跳 → 节流静默
			assert.equal(pushed.length, 1, "节流窗内心跳不重推");
		} finally {
			bridge.stop();
		}
	} finally {
		await rm(stateDir, { recursive: true, force: true });
	}
});

/** [自动登记] 桥自发现活跃任务：task list 活跃行未登记即自动登记（auto=true 静默——无基线
 * 卡），事件卡带任务号——不再依赖人工 /ease watch。 */
test("ease 桥：自动登记活跃任务（静默跟踪＋事件卡任务号）", async () => {
	const batches: Array<Array<Record<string, unknown>>> = [
		[],
		[{ id: "m1", seq: 101, type: "progress", subtype: "stage", content: "【QA 开始执行】" }],
	];
	let call = 0;
	await withBridge(
		{
			status: { state: "healthy", message: "ok" },
			contract: CONTRACT_SCHEMA4,
			messages: () => ({ messages: batches[Math.min(call, batches.length - 1)] ?? [], nextAfterSeq: call === 0 ? 100 : 101 }),
			taskList: { tasks: [{ sessionId: "sess-auto", code: "T-auto-9", id: "id-auto-9", status: "running" }] },
		},
		async (bridge, pushed) => {
			// 不做任何 noteSession——纯自动发现。
			await bridge.tickNow();
			assert.equal(pushed.length, 0, "自动登记静默（无基线卡）");
			const snap = bridge.snapshot();
			const auto = snap.sessions?.find((s) => s.sessionId === "sess-auto");
			assert.ok(auto?.auto, "auto 标记在位");
			assert.equal(auto?.label, "T-auto-9", "自动登记带任务号 label");
			assert.equal(snap.cursors?.["sess-auto"], 100, "基线游标已建");
			call = 1;
			await bridge.tickNow();
			assert.equal(pushed.length, 1, "执行事件推卡");
			assert.match(pushed[0]!, /（任务 T-auto-9）/);
		},
	);
});

/** [auto-prune] auto 项任务落终态自动注销（终态事件漏网兜底）；manual 项不受影响；
 * 行缺失不 prune（task list 分页下缺失≠不存在）。 */
test("ease 桥：auto-prune（auto 项终态注销/manual 保留/行缺失保留）", async () => {
	const stateDir = await mkdtemp(path.join(tmpdir(), "mpb-ease-autoprune-"));
	try {
		const now = new Date().toISOString();
		writeFileSync(path.join(stateDir, "ease-bridge.json"), JSON.stringify({
			sessions: [
				{ sessionId: "sess-auto-done", registeredAt: now, label: "T-done", auto: true },
				{ sessionId: "sess-manual", registeredAt: now, label: "T-manual" },
			],
			cursors: { "sess-auto-done": 1, "sess-manual": 1 },
			capability: { schemaVersion: 4, cursorMode: true, messagesCommand: "task", checkedAt: now },
		}));
		const config = { ...fakeConfig(stateDir), ease: { ...fakeConfig(stateDir).ease, bridgeEnabled: true } };
		const bridge = startEaseBridge({
			config,
			push: async () => {},
			runner: fakeRunner({
				status: { state: "healthy", message: "ok" },
				contract: CONTRACT_SCHEMA4,
				messages: () => ({ messages: [], nextAfterSeq: undefined }),
				taskList: { tasks: [
					{ sessionId: "sess-auto-done", code: "T-done", id: "id-done", status: "completed" },
					{ sessionId: "sess-manual", code: "T-manual", id: "id-manual", status: "completed" },
				] },
			}).runner,
			pollMsOverride: 3_600_000,
		})!;
		try {
			await bridge.tickNow();
			const snap = bridge.snapshot();
			assert.equal(snap.sessions?.find((s) => s.sessionId === "sess-auto-done"), undefined, "auto 项终态注销");
			assert.ok(snap.sessions?.find((s) => s.sessionId === "sess-manual"), "manual 项保留（终态事件/人工注销负责）");
		} finally {
			bridge.stop();
		}
	} finally {
		await rm(stateDir, { recursive: true, force: true });
	}
});

/** [定时节流播报] 心跳聚合：同窗多心跳入账不丢，节流到点聚合播报「期间 N 次核对」。
 * 预置 cardedAt 11 分钟前（窗已开）——首拍两心跳即聚合播报。 */
test("ease 桥 events 档：心跳聚合摘要（期间 N 次核对）", async () => {
	const stateDir = await mkdtemp(path.join(tmpdir(), "mpb-ease-digest-"));
	try {
		const old = (min: number) => new Date(Date.now() - min * 60 * 1000).toISOString();
		writeFileSync(path.join(stateDir, "ease-bridge.json"), JSON.stringify({
			sessions: [{ sessionId: "sess-digest", registeredAt: old(12), label: "T-dg-1", cardedAt: old(11) }],
			cursors: { "sess-digest": 1 },
			capability: { schemaVersion: 4, cursorMode: true, messagesCommand: "task", checkedAt: new Date().toISOString() },
		}));
		const batches: Array<Array<Record<string, unknown>>> = [
			[
				{ id: "h1", seq: 2, type: "progress", subtype: "heartbeat", content: "项目服务 22:26 核对结果：执行中。" },
				{ id: "h2", seq: 3, type: "progress", subtype: "heartbeat", content: "项目服务 22:31 核对结果：执行中。" },
			],
			[
				{ id: "h3", seq: 4, type: "progress", subtype: "heartbeat", content: "项目服务 22:36 核对结果：执行中。" },
			],
		];
		let call = 0;
		const config = { ...fakeConfig(stateDir), ease: { ...fakeConfig(stateDir).ease, bridgeEnabled: true } };
		const pushed: string[] = [];
		const bridge = startEaseBridge({
			config,
			push: async (text) => { pushed.push(text); },
			runner: fakeRunner({
				status: { state: "healthy", message: "ok" },
				contract: CONTRACT_SCHEMA4,
				messages: () => ({ messages: batches[Math.min(call, batches.length - 1)] ?? [], nextAfterSeq: 3 }),
				taskList: { tasks: [{ sessionId: "sess-digest", code: "T-dg-1", id: "id-dg-1", status: "running" }] },
			}).runner,
			pollMsOverride: 3_600_000,
		})!;
		try {
			await bridge.tickNow(); // 窗已开（cardedAt 11 分钟前）→ 两心跳聚合播报
			assert.equal(pushed.length, 1);
			assert.match(pushed[0]!, /执行中/);
			assert.match(pushed[0]!, /（任务 T-dg-1）/);
			assert.match(pushed[0]!, /期间 2 次核对/, "同窗心跳聚合计数");
			const st = readEaseBridgeState(stateDir);
			assert.equal(st.sessions?.[0]?.hbSeen, 0, "播报后计数归零");
			assert.ok(st.sessions?.[0]?.hbCardAt, "hbCardAt 记账");
			call = 1;
			await bridge.tickNow(); // 窗未开（hbCardAt 刚记）→ 单心跳静默入账（hbSeen=1）
			assert.equal(pushed.length, 1, "节流窗内心跳不重推");
			assert.equal(readEaseBridgeState(stateDir).sessions?.[0]?.hbSeen, 1, "静默心跳入账不丢（下窗聚合）");
		} finally {
			bridge.stop();
		}
	} finally {
		await rm(stateDir, { recursive: true, force: true });
	}
});

/** [受理去重] 核对循环每轮重发「任务已受理」——受理卡每任务一次：重复静默；label 变更
 * （新任务轮）可再报。实发频率过高用户反馈（2026-12-31）。 */
test("ease 桥 events 档：受理卡每任务一次（重复核对语静默；新任务轮再报）", async () => {
	const batches: Array<Array<Record<string, unknown>>> = [
		[{ id: "m1", seq: 1, type: "coordination", content: "任务已受理，暂时无法获取进度，正在核对。" }],
		[{ id: "m2", seq: 2, type: "coordination", content: "任务已受理，暂时无法获取进度，正在核对。" }],
		[{ id: "m3", seq: 3, type: "coordination", content: "任务已受理，暂时无法获取进度，正在核对。" }],
	];
	let call = 0;
	await withBridge(
		{
			status: { state: "healthy", message: "ok" },
			contract: CONTRACT_SCHEMA4,
			messages: () => ({ messages: batches[Math.min(call, batches.length - 1)] ?? [], nextAfterSeq: 3 }),
			taskList: { tasks: [{ sessionId: "sess-acc-dup", code: "T-acc-9", id: "id-acc-9", status: "running" }] },
		},
		async (bridge, pushed) => {
			bridge.noteSession("sess-acc-dup", undefined, "T-acc-9");
			await bridge.tickNow(); // 基线卡
			call = 1;
			await bridge.tickNow(); // 首次受理 → 受理卡
			assert.equal(pushed.length, 2);
			assert.match(pushed[1]!, /任务已受理/);
			call = 2;
			await bridge.tickNow(); // 重复受理 → 静默
			assert.equal(pushed.length, 2, "同任务重复受理静默（频率过高修复）");
			call = 0;
			await bridge.tickNow(); // 仍同任务 → 静默
			assert.equal(pushed.length, 2, "持续重复静默");
		},
	);
});

/** [F1] auto-prune 后置：任务终态时先送终态卡再注销（prune 前置会吞终态卡——评审复现实证）；
 * 拉取失败跳过 prune（下拍自愈）。 */
test("ease 桥：终态卡先于 auto-prune 送达（prune 真兜底语义）", async () => {
	const stateDir = await mkdtemp(path.join(tmpdir(), "mpb-ease-f1-"));
	try {
		const now = new Date().toISOString();
		writeFileSync(path.join(stateDir, "ease-bridge.json"), JSON.stringify({
			sessions: [{ sessionId: "sess-f1", registeredAt: now, label: "T-f1", auto: true }],
			cursors: { "sess-f1": 1 },
			capability: { schemaVersion: 4, cursorMode: true, messagesCommand: "task", checkedAt: now },
		}));
		const config = { ...fakeConfig(stateDir), ease: { ...fakeConfig(stateDir).ease, bridgeEnabled: true } };
		const pushed: string[] = [];
		const bridge = startEaseBridge({
			config,
			push: async (text) => { pushed.push(text); },
			runner: fakeRunner({
				status: { state: "healthy", message: "ok" },
				contract: CONTRACT_SCHEMA4,
				messages: () => ({ messages: [{ id: "t1", seq: 2, type: "terminal", verdict: "completed", content: "这项工作已经完成：交付。" }], nextAfterSeq: 2 }),
				taskList: { tasks: [{ sessionId: "sess-f1", code: "T-f1", id: "id-f1", status: "completed" }] },
			}).runner,
			pollMsOverride: 3_600_000,
		})!;
		try {
			await bridge.tickNow(); // 消息面 terminal verdict → 终态卡先发；后置 prune 注销
			assert.equal(pushed.length, 1, "终态卡送达（不被 prune 抢先吞掉）");
			assert.match(pushed[0]!, /终态/);
			assert.match(pushed[0]!, /任务 T-f1/);
			assert.equal(bridge.snapshot().sessions?.length, 0, "终态后注销（事件路径或兜底）");
		} finally {
			bridge.stop();
		}
	} finally {
		await rm(stateDir, { recursive: true, force: true });
	}
});

/** [F2] 无 label 会话（UUID 直通等）首次受理必达——acceptedLabel 身份改 label ?? sessionId。 */
test("ease 桥 events 档：无 label 会话首次受理必达（F2 修正）", async () => {
	const batches: Array<Array<Record<string, unknown>>> = [
		[{ id: "m1", seq: 1, type: "coordination", content: "任务已受理，暂时无法获取进度，正在核对。" }],
		[{ id: "m2", seq: 2, type: "coordination", content: "任务已受理，暂时无法获取进度，正在核对。" }],
	];
	let call = 0;
	await withBridge(
		{
			status: { state: "healthy", message: "ok" },
			contract: CONTRACT_SCHEMA4,
			messages: () => ({ messages: batches[Math.min(call, batches.length - 1)] ?? [], nextAfterSeq: 2 }),
		},
		async (bridge, pushed) => {
			bridge.noteSession("sess-f2-nolabel"); // 无 label（UUID 直通/反查落空形态）
			await bridge.tickNow(); // 基线（无行不发卡）
			call = 1;
			await bridge.tickNow(); // 首次受理 → 必达
			assert.equal(pushed.length, 1, "无 label 首次受理卡必达（F2：不被双 undefined 归一吞掉）");
			assert.match(pushed[0]!, /任务已受理/);
			call = 0;
			await bridge.tickNow(); // 重复 → 静默（sessionId 身份记账）
			assert.equal(pushed.length, 1, "重复静默（sessionId 身份）");
		},
	);
});

/** [F3] 跨任务轮复用会话（同 sessionId 多行）：登记取活跃行 label、不翻拍；全部行终态才 prune。 */
test("ease 桥：多行会话唯一命中纪律（活跃行 label/不翻拍/全终态才 prune）", async () => {
	const stateDir = await mkdtemp(path.join(tmpdir(), "mpb-ease-f3-"));
	try {
		const now = new Date().toISOString();
		writeFileSync(path.join(stateDir, "ease-bridge.json"), JSON.stringify({
			sessions: [{ sessionId: "sess-f3", registeredAt: now, label: "T-old", auto: true }],
			cursors: { "sess-f3": 1 },
			capability: { schemaVersion: 4, cursorMode: true, messagesCommand: "task", checkedAt: now },
		}));
		const config = { ...fakeConfig(stateDir), ease: { ...fakeConfig(stateDir).ease, bridgeEnabled: true } };
		const pushed: string[] = [];
		const bridge = startEaseBridge({
			config,
			push: async (text) => { pushed.push(text); },
			runner: fakeRunner({
				status: { state: "healthy", message: "ok" },
				contract: CONTRACT_SCHEMA4,
				messages: () => ({ messages: [], nextAfterSeq: undefined }),
				taskList: { tasks: [
					{ sessionId: "sess-f3", code: "T-old", id: "id-old", status: "completed" },
					{ sessionId: "sess-f3", code: "T-new", id: "id-new", status: "running" },
				] },
			}).runner,
			pollMsOverride: 3_600_000,
		})!;
		try {
			await bridge.tickNow();
			const snap = bridge.snapshot();
			const e = snap.sessions?.find((s) => s.sessionId === "sess-f3");
			assert.ok(e, "会话仍在（活跃行在→不 prune）");
			assert.equal(e?.label, "T-new", "label 取活跃行（跨任务轮翻新）");
			await bridge.tickNow();
			assert.equal(snap.sessions?.length, bridge.snapshot().sessions?.length, "无翻拍（登记表稳定）");
		} finally {
			bridge.stop();
		}
	} finally {
		await rm(stateDir, { recursive: true, force: true });
	}
});
