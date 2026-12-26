import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { ActiveCodingTracker, startCodingWatcher } from "../../src/chat/coding-tracker.ts";
import { TurnProgress } from "../../src/chat/progress.ts";
import { CodingTaskStore } from "../../src/chat/coding-task-store.ts";
import { renderCodingTaskList, renderCodingTaskStatus } from "../../src/chat/coding-agent.ts";
import { defaultCommands, type CommandContext } from "../../src/chat/commands.ts";
import { PUSH_MARKDOWN_CHUNK_BYTES, STREAM_SAFE_WINDOW_MS, WeComBotClient } from "../../src/channel/wecom.ts";
import { fakeConfig } from "../helpers.ts";

test("BRD-040 R1: ActiveCodingTracker 生命周期、跨主体隔离、脱敏与 abort 归属", () => {
	let clock = 1_000_000;
	const tracker = new ActiveCodingTracker({ now: () => clock });
	assert.equal(tracker.statusLine(), undefined, "空载 /status 不占行");

	let aborted = false;
	tracker.register({
		taskId: "ct-1", chatKey: "bot:u:alice", owner: "alice",
		workspaceRoot: "/ws", engine: "claude", maxFixAttempts: 2,
		abort: () => { aborted = true; },
	});
	clock += 10_000;
	tracker.setPhase("ct-1", "fixing", { fixRound: 1, action: "token sk-abcdefghijklmnop1234567890" });
	tracker.recordEvent("ct-1", "npm test", "tool");

	assert.equal(tracker.listByChat("bot:u:bob").length, 0, "跨主体零泄漏");
	assert.equal(tracker.get("ct-1", "bot:u:bob"), undefined);
	assert.equal(tracker.abort("ct-1", "bot:u:bob"), false, "跨主体不可中止");
	assert.equal(aborted, false);

	const snap = tracker.renderSnapshot(tracker.get("ct-1", "bot:u:alice")!);
	assert.match(snap, /\[local:claude\] 进行中 · ct-1/);
	assert.match(snap, /定向修复中（第 1\/2 轮）/);
	assert.match(snap, /工具调用 1 次/);
	assert.doesNotMatch(snap, /sk-abcdefghijklmnop1234567890/);
	assert.match(tracker.statusLine("bot:u:alice") ?? "", /1 进行中.*ct-1.*\[local:claude\]/);
	assert.equal(tracker.statusLine("bot:u:bob"), undefined, "跨主体 statusLine 返回 undefined");

	assert.equal(tracker.abort("ct-1", "bot:u:alice"), true);
	assert.equal(aborted, true);
	tracker.end("ct-1");
	assert.equal(tracker.activeCount(), 0);
	assert.equal(tracker.statusLine(), undefined);
});

test("BRD-040 R6: Watcher 零任务零 timer、心跳、静默告警与等待态免告警", async () => {
	let clock = 10_000_000;
	const tracker = new ActiveCodingTracker({ now: () => clock });
	const pushes: string[] = [];
	const watcher = startCodingWatcher({
		tracker,
		push: async (chatKey, text) => { pushes.push(`${chatKey}|${text}`); },
		pollMs: 3_600_000,
		heartbeatMs: 3 * 60_000,
		stallMs: 3 * 60_000,
		now: () => clock,
	});
	try {
		assert.equal(watcher.isTimerActive(), false, "空载零 timer");

		tracker.register({ taskId: "ct-w1", chatKey: "bot:u:alice", workspaceRoot: "/ws", engine: "pi" });
		assert.equal(watcher.isTimerActive(), true, "0→1 启动 timer");
		tracker.setPhase("ct-w1", "running", { action: "edit a.ts" });

		// 未达 3min 不推送
		clock += 2 * 60_000;
		await watcher.tickNow();
		assert.equal(pushes.length, 0);

		// 达 3min 无新事件 → 推一次静默告警
		clock += 2 * 60_000;
		await watcher.tickNow();
		assert.equal(pushes.length, 1);
		assert.match(pushes[0]!, /任务静默告警/);

		// 同一静默期不重复告警
		clock += 60_000;
		await watcher.tickNow();
		assert.equal(pushes.length, 1);

		// 等待审批/澄清期间免卡死告警，仅推心跳并注明暂停
		tracker.setPhase("ct-w1", "waiting_clarify", { waitReason: "等待选型确认" });
		clock += 4 * 60_000;
		await watcher.tickNow();
		assert.equal(pushes.length, 2);
		assert.match(pushes[1]!, /等待澄清/);
		assert.doesNotMatch(pushes[1]!, /任务静默告警/);

		// 归零立即停表
		tracker.end("ct-w1");
		assert.equal(watcher.isTimerActive(), false, "1→0 停止 timer");
	} finally {
		watcher.stop();
	}
});

test("BRD-040 R4: TurnProgress 节流、force 绕过与 includeCount 破除同文去重", () => {
	let clock = 1_000;
	const hints: string[] = [];
	const p = new TurnProgress((h) => hints.push(h), {
		delayMs: 0, minIntervalMs: 3_000, includeCount: true, now: () => clock,
	});
	p.fromEvent({ type: "tool_execution_start", toolName: "bash" });
	assert.equal(hints.length, 1);
	assert.match(hints[0]!, /^\[#1\] /);

	// 节流窗口内忽略
	clock += 1_000;
	p.fromEvent({ type: "tool_execution_start", toolName: "bash" });
	assert.equal(hints.length, 1);

	// force 绕过节流
	p.hint("phase: verifying", { force: true });
	assert.equal(hints.length, 2);
	assert.equal(hints[1], "phase: verifying");

	// 过节流窗口后显示递增计数 #3（即使工具同族）
	clock += 4_000;
	p.fromEvent({ type: "tool_execution_start", toolName: "bash" });
	assert.equal(hints.length, 3);
	assert.match(hints[2]!, /^\[#3\] /);
});

test("BRD-040 R5 + R7 + R8: lite 记录、/code --bg 与 /status Coding 行", async () => {
	const stateDir = await mkdtemp(path.join(tmpdir(), "mpb-brd040-lite-"));
	try {
		const store = new CodingTaskStore({ config: fakeConfig(stateDir) });
		const rec = await store.create({
			chatKey: "bot:u:alice", owner: "alice", goal: "fix lint",
			workspaceRoot: stateDir, engine: "claude", trackMode: "lite",
		});
		store.finish(rec, { status: "completed", lastPhase: "settling" });
		const rendered = renderCodingTaskStatus(store.load(rec.id, "bot:u:alice")!);
		assert.match(rendered, /\[local:claude\]/);
		assert.match(rendered, /跟踪模式：lite/);

		const cmds = defaultCommands();
		const codeCmd = cmds.find((c) => c.matches("/code --bg fix"));
		const statusCmd = cmds.find((c) => c.matches("/status"));
		assert.ok(codeCmd && statusCmd);

		let bgCall: { engine: string; task: string; spec?: boolean } | undefined;
		const ctx: CommandContext = {
			key: "bot:u:alice", isGroup: false,
			session: { sessionManager: { getSessionId: () => "s1" }, messages: [] } as never,
			getSelectedModel: () => undefined, setSelectedModel: () => {},
			currentModel: () => undefined, switchModel: async () => {},
			codingStatus: (key) => key === "bot:u:alice" ? "1 进行中（ct-bg [local:pi] 执行中 1分）" : undefined,
			orcaStatus: () => "[orca] 桥已启用（句柄就绪 · 跟踪 1）",
			coding: {
				workspace: {} as never,
				executeExternal: async () => "sync",
				runBackground: async (engine, task, opts) => {
					bgCall = { engine, task, spec: opts?.spec };
					return "started-bg";
				},
			},
		};
		assert.equal(await codeCmd.execute(ctx, "/code --bg --engine claude refactor api"), "started-bg");
		assert.deepEqual(bgCall, { engine: "claude", task: "refactor api", spec: false });

		const statusOut = await statusCmd.execute(ctx, "/status");
		assert.match(statusOut, /Coding:\s+1 进行中/);
		assert.doesNotMatch(statusOut, /Orca:/, "无 ctx.orca 时 /status 不泄漏 Orca 状态");
		const bobOut = await statusCmd.execute({ ...ctx, key: "bot:u:bob", coding: undefined }, "/status");
		assert.doesNotMatch(bobOut, /Coding:/, "跨主体/无编码面不泄漏 Coding 行");
	} finally {
		await rm(stateDir, { recursive: true, force: true });
	}
});

test("BRD-040 R3: WeCom 流气泡过期错误自动降级为 pushMarkdown 投递最终答复", async () => {
	let handler: ((frame: unknown) => void) | undefined;
	const sentMessages: Array<{ chatid: string; body: unknown }> = [];
	const transport = {
		on: (event: string, fn: (frame: unknown) => void) => {
			if (event === "message.text") handler = fn;
		},
		connect: () => {},
		disconnect: () => {},
		replyWelcome: async () => {},
		replyStream: async (_frame: unknown, _id: string, _chunk: string, finish: boolean) => {
			if (finish) throw new Error("stream message update expired (>10 minutes), cannot update");
		},
		sendMessage: async (chatid: string, body: unknown) => {
			sentMessages.push({ chatid, body });
			return { errcode: 0, errmsg: "ok" };
		},
	};
	assert.equal(STREAM_SAFE_WINDOW_MS, 8 * 60_000);
	const client = new WeComBotClient({ botId: "b1", secret: "s", transport: transport as never });
	client.start(async () => "最终交付结果");
	assert.ok(handler);
	handler({ body: { msgid: "m1", msgtype: "text", chattype: "single", from: { userid: "alice" }, text: { content: "/code test" } } });
	// 等待异步 runTextFlow 完成
	await new Promise((r) => setTimeout(r, 30));
	assert.equal(sentMessages.length, 1);
	assert.equal(sentMessages[0]!.chatid, "alice");
	assert.match(JSON.stringify(sentMessages[0]!.body), /最终交付结果/);

	// 主动推送 pushMarkdown 按 3500B 保守分片（保护 --bg / 8min 降级长报告）
	sentMessages.length = 0;
	await client.pushMarkdown("alice", "中".repeat(2000));
	assert.ok(sentMessages.length >= 2);
	for (const m of sentMessages) {
		const content = (m.body as { markdown: { content: string } }).markdown.content;
		assert.ok(Buffer.byteLength(content, "utf8") <= PUSH_MARKDOWN_CHUNK_BYTES);
	}
});

test("BRD-051 任务定位: /code list 行渲染、下一步命令映射与待批编号", async () => {
	const stateDir = await mkdtemp(path.join(tmpdir(), "mpb-task-locate-"));
	try {
		const store = new CodingTaskStore({ config: fakeConfig(stateDir) });
		// 空态明示（049 纪律：绝不静默留白）。
		assert.match(renderCodingTaskList(store, "bot:u:alice"), /暂无编码任务记录/);

		const lite = await store.create({
			chatKey: "bot:u:alice", owner: "alice", goal: "fix lint",
			workspaceRoot: stateDir, engine: "claude", trackMode: "lite",
		});
		store.finish(lite, { status: "completed", lastPhase: "settling" });
		const full = await store.create({
			chatKey: "bot:u:alice", owner: "alice", goal: "重构模块",
			workspaceRoot: stateDir, engine: "pi", trackMode: "full",
		});
		store.finish(full, { status: "paused", remaining: "步骤 2 未完成", unverifiedRuntime: true });
		// 跨主体零数据。
		assert.match(renderCodingTaskList(store, "bot:u:bob"), /暂无编码任务记录/);

		const list = renderCodingTaskList(store, "bot:u:alice", { pending: [{ seq: 3, kind: "command" }, { seq: 5, kind: "script" }] });
		assert.ok(list.includes(lite.id) && list.includes(full.id), "两条任务都在列（新→旧）");
		assert.ok(list.indexOf(full.id) < list.indexOf(lite.id), "最新任务在前");
		assert.match(list, /已完成 · \[local:claude\]/, "lite 完成行带引擎徽章");
		assert.match(list, /已暂停 · \[local:pi\]/);
		assert.match(list, /验证：未验证/, "无验收记录标未验证");
		assert.match(list, /下一步：\/code verify/, "未验证完成任务指向宿主验证");
		assert.match(list, /下一步：\/code resume .*--confirm/, "未确认副作用续跑带 --confirm");
		assert.match(list, /待批审批（本会话）：#3、#5 —— \/approve <编号> 处理/);
		assert.match(list, /数据截至/, "时效标注纪律");

		// 验证入档后下一步切到 diff；lite 暂停任务不支持续跑 → 指向重新发起。
		const liteRec = store.load(lite.id, "bot:u:alice")!;
		const liteStatus = renderCodingTaskStatus(liteRec);
		assert.match(liteStatus, /跟踪模式：lite/);
		assert.match(liteStatus, /下一步：\/code verify/, "lite 完成任务下一步为宿主验证");
		store.finish(store.load(full.id, "bot:u:alice")!, { status: "completed", verification: "交付验收：已验证", acceptance: { status: "verified", setDigest: "d", checksRequired: true } });
		const doneStatus = renderCodingTaskStatus(store.load(full.id, "bot:u:alice")!);
		assert.match(doneStatus, /下一步：\/code diff/, "已验证完成任务下一步为变更对账");
		assert.doesNotMatch(doneStatus, /待批审批/, "无待批时不渲染该行");
		const pendStatus = renderCodingTaskStatus(store.load(full.id, "bot:u:alice")!, undefined, [{ seq: 7, kind: "command" }]);
		assert.match(pendStatus, /待批审批（本会话）：#7/);

		// BRD-051 续跑与回退：lite 暂停任务下一步 = 现场核对指引（git status + diff vs 基线）。
		const litePaused = await store.create({
			chatKey: "bot:u:alice", owner: "alice", goal: "外部暂停任务",
			workspaceRoot: stateDir, engine: "claude", trackMode: "lite",
		});
		litePaused.baseline.gitHead = "abc1234567890abcdef1234567890abcdef1234";
		store.finish(litePaused, { status: "paused" });
		const locateList = renderCodingTaskList(store, "bot:u:alice");
		assert.match(locateList, /现场核对（git status \+ git diff --stat abc12345）后重新发起 \/code --engine claude/, "lite 暂停下一步为现场核对指引");
	} finally {
		await rm(stateDir, { recursive: true, force: true });
	}
});
