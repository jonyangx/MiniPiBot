import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
	ORCA_CARD_MAX_BYTES,
	parseMailPayload,
	renderOrcaCardChunks,
	renderOrcaCards,
	startOrcaBridge,
	type OrcaCliRunner,
	type OrcaMailRow,
} from "../../src/ops/orca-bridge.ts";
import { fakeConfig } from "../helpers.ts";

const inboxCalls: string[][] = [];

interface Mailbox {
	messages: OrcaMailRow[];
}

/** 可编程 fake runner：按命令名返回预置结果（mailbox 支持对象或 getter）。 */
function fakeRunner(behavior: {
	mailbox: Mailbox | (() => Mailbox);
	createHandle?: string;
	failInbox?: string;
}): OrcaCliRunner {
	const read = (): Mailbox => (typeof behavior.mailbox === "function" ? behavior.mailbox() : behavior.mailbox);
	return async (args) => {
		if (args[0] === "terminal" && args[1] === "create") {
			return { ok: true, json: { result: { terminal: { handle: behavior.createHandle ?? "term_fake" } } } };
		}
		if (args[0] === "orchestration" && args[1] === "inbox") {
			inboxCalls.push(args);
			if (behavior.failInbox) return { ok: false, error: behavior.failInbox };
			return { ok: true, json: { result: { messages: read().messages } } };
		}
		return { ok: false, error: `unexpected args: ${args.join(" ")}` };
	};
}

function escalation(id: string, overrides: Partial<OrcaMailRow> = {}): OrcaMailRow {
	return {
		id,
		type: "escalation",
		from: "ctx_dispatch",
		to: "run:run_test",
		subject: "Worker couldn't start",
		priority: "high",
		body: "claude exited",
		payload: { dispatchId: "ctx_x", approvalId: "appr_1" },
		...overrides,
	};
}

async function withBridge(
	opts: { runner: OrcaCliRunner },
	fn: (bridge: NonNullable<ReturnType<typeof startOrcaBridge>>, pushed: string[]) => Promise<void>,
): Promise<void> {
	const stateDir = await mkdtemp(path.join(tmpdir(), "mpb-orca-bridge-"));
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
			await fn(bridge, pushed);
		} finally {
			bridge.stop();
		}
	} finally {
		await rm(stateDir, { recursive: true, force: true });
	}
}

test("bridge disabled returns null", () => {
	const bridge = startOrcaBridge({ config: fakeConfig("/tmp/mpb-orca-disabled"), push: async () => {} });
	assert.equal(bridge, null);
});

test("first tick baselines without per-mail storm; unhandled action mail sends one summary reminder; new mail pushes once", async () => {
	const mailbox: Mailbox = { messages: [escalation("msg_a")] };
	await withBridge({ runner: fakeRunner({ mailbox }) }, async (bridge, pushed) => {
		await bridge.tickNow();
		assert.equal(pushed.length, 1, "baseline with unhandled escalation sends one summary reminder");
		assert.match(pushed[0]!, /发现 1 条存量待答澄清\/升级/);
		pushed.length = 0;
		mailbox.messages.push({ id: "msg_b", type: "ask", to: "run:run_test", subject: "下一步?", body: "选 A 还是 B?" });
		await bridge.tickNow();
		assert.equal(pushed.length, 1);
		assert.match(pushed[0]!, /\[orca\] 澄清/);
		// 反思缺陷 B：两卡同 tick → 逐卡独立推送（各占一条消息，不合并超字节限）。
		mailbox.messages.push({ id: "msg_c", type: "escalation", to: "run:run_test", subject: "升", body: "y".repeat(880) + "尾部" });
		await bridge.tickNow();
		assert.equal(pushed.length, 2);
		assert.match(pushed[1]!, /尾部/);
		assert.match(pushed[0]!, /msg_b/);
		assert.match(pushed[0]!, /reply --id msg_b/);
		await bridge.tickNow();
		assert.equal(pushed.length, 2, "seen ids must not re-push");
	});
});

test("escalation card carries deny command with dispatch/prompt ids", async () => {
	const mailbox: Mailbox = { messages: [] };
	await withBridge({ runner: fakeRunner({ mailbox }) }, async (bridge, pushed) => {
		await bridge.tickNow(); // 基线
		mailbox.messages.push(escalation("msg_e1"));
		await bridge.tickNow();
		assert.equal(pushed.length, 1);
		assert.match(pushed[0]!, /\[orca\] 升级/);
		assert.match(pushed[0]!, /deny --dispatch ctx_x --prompt appr_1/);
	});
});

test("push failure does not mark seen; retried on next tick", async () => {
	const mailbox: Mailbox = { messages: [] };
	const stateDir = await mkdtemp(path.join(tmpdir(), "mpb-orca-bridge-retry-"));
	try {
		const config = fakeConfig(stateDir);
		let failFirst = true;
		const pushes: string[] = [];
		const bridge = startOrcaBridge({
			config: { ...config, orca: { ...config.orca, bridgeEnabled: true } },
			push: async (text) => {
				if (failFirst) { failFirst = false; throw new Error("wecom down"); }
				pushes.push(text);
			},
			runner: fakeRunner({ mailbox }),
			pollMsOverride: 3_600_000,
		});
		assert.ok(bridge);
		try {
			await bridge.tickNow(); // 基线
			mailbox.messages.push(escalation("msg_r1"));
			await bridge.tickNow();
			assert.equal(pushes.length, 0, "failed push must not be recorded as delivered");
			await bridge.tickNow();
			assert.equal(pushes.length, 1, "next tick retries the same message");
		} finally {
			bridge.stop();
		}
	} finally {
		await rm(stateDir, { recursive: true, force: true });
	}
});

test("worker-to-worker mail (to: dispatch:*) is never pushed", async () => {
	const mailbox: Mailbox = { messages: [] };
	await withBridge({ runner: fakeRunner({ mailbox }) }, async (bridge, pushed) => {
		await bridge.tickNow(); // 基线
		mailbox.messages.push({ id: "msg_w1", type: "mail", to: "dispatch:ctx_w", subject: "peer", body: "内部协同" });
		await bridge.tickNow();
		assert.equal(pushed.length, 0);
	});
});

test("runtime unavailable is quiet: no push, no throw; recovery resumes and pushes mail arrived meanwhile", async () => {
	const mailbox: Mailbox = { messages: [] };
	const behavior = { mailbox, failInbox: undefined as string | undefined };
	await withBridge({ runner: fakeRunner(behavior) }, async (bridge, pushed) => {
		await bridge.tickNow(); // 正常基线
		assert.equal(pushed.length, 0);
		behavior.failInbox = "error: runtime_unavailable: Could not read Orca runtime metadata";
		await bridge.tickNow(); // 断连期：静默
		assert.equal(pushed.length, 0);
		mailbox.messages.push(escalation("msg_q1"));
		await bridge.tickNow(); // 仍断连：静默
		assert.equal(pushed.length, 0);
		behavior.failInbox = undefined;
		await bridge.tickNow(); // 恢复：断连期间到达的邮件照常推送
		assert.equal(pushed.length, 1);
	});
});

test("terminal handle created once and persisted; operator pin skips creation", async () => {
	const mailbox: Mailbox = { messages: [] };
	let creates = 0;
	const runner: OrcaCliRunner = async (args) => {
		if (args[0] === "terminal" && args[1] === "create") {
			creates += 1;
			return { ok: true, json: { result: { terminal: { handle: "term_persist" } } } };
		}
		if (args[0] === "orchestration") return { ok: true, json: { result: { messages: mailbox.messages } } };
		return { ok: false, error: "unexpected" };
	};
	const stateDir = await mkdtemp(path.join(tmpdir(), "mpb-orca-handle-"));
	try {
		const config = fakeConfig(stateDir);
		const bridge = startOrcaBridge({ config: { ...config, orca: { ...config.orca, bridgeEnabled: true } }, push: async () => {}, runner, pollMsOverride: 3_600_000 });
		assert.ok(bridge);
		try {
			await bridge.tickNow();
			await bridge.tickNow();
			assert.equal(creates, 1, "handle must be created exactly once");
			const state = JSON.parse(readFileSync(path.join(stateDir, "orca-bridge.json"), "utf8")) as { terminalHandle?: string };
			assert.equal(state.terminalHandle, "term_persist");
		} finally {
			bridge.stop();
		}
		// 运营者固定句柄：不再创建。
		let pinnedCreates = 0;
		const pinnedRunner: OrcaCliRunner = async (args) => {
			if (args[0] === "terminal") { pinnedCreates += 1; return { ok: false, error: "should not create" }; }
			if (args[0] === "orchestration") return { ok: true, json: { result: { messages: [] } } };
			return { ok: false, error: "unexpected" };
		};
		const bridge2 = startOrcaBridge({
			config: { ...config, orca: { ...config.orca, bridgeEnabled: true, bridgeTerminalHandle: "term_pin" } },
			push: async () => {}, runner: pinnedRunner, pollMsOverride: 3_600_000,
		});
		assert.ok(bridge2);
		try {
			await bridge2.tickNow();
			assert.equal(pinnedCreates, 0);
		} finally {
			bridge2.stop();
		}
	} finally {
		await rm(stateDir, { recursive: true, force: true });
	}
});

test("轮询带 --full 取全文；to_handle 归一过滤 worker 间邮件", async () => {
	const mailbox: Mailbox = { messages: [] };
	await withBridge({ runner: fakeRunner({ mailbox }) }, async (bridge, pushed) => {
		await bridge.tickNow(); // 基线
		assert.ok(inboxCalls.some((a) => a.includes("--full")), "inbox 轮询必须带 --full（200 字符预览截断事故）");
		mailbox.messages.push({ id: "msg_full_ask", type: "ask", to_handle: "run:run_x", subject: "选择", body: "x".repeat(800) + "尾部关键句" });
		mailbox.messages.push({ id: "msg_full_w", type: "mail", to_handle: "dispatch:ctx_w", subject: "peer", body: "内部" });
		await bridge.tickNow();
		assert.equal(pushed.length, 1);
		assert.match(pushed[0]!, /尾部关键句/, "长正文尾部可见（全文轮询+行动类配额）");
		assert.doesNotMatch(pushed[0]!, /msg_full_w/, "to_handle 形态的 worker 间邮件不推");
	});
});

test("stale handle self-heals via terminal list liveness check", async () => {
	const mailbox: Mailbox = { messages: [] };
	// terminals 列表由 runner 控制：前几轮句柄存活，之后消亡（模拟 serve 重启恢复空壳/回收）。
	let aliveHandles = new Set(["term_aaa"]);
	let createCount = 0;
	const runner: OrcaCliRunner = async (args) => {
		if (args[0] === "terminal" && args[1] === "create") {
			createCount += 1;
			return { ok: true, json: { result: { terminal: { handle: `term_new_${createCount}` } } } };
		}
		if (args[0] === "terminal" && args[1] === "list") {
			return { ok: true, json: { result: { terminals: [...aliveHandles].map((h) => ({ handle: h, writable: true, verdict: "live" })) } } };
		}
		if (args[0] === "orchestration") return { ok: true, json: { result: { messages: mailbox.messages } } };
		return { ok: false, error: "unexpected" };
	};
	const stateDir = await mkdtemp(path.join(tmpdir(), "mpb-orca-heal-"));
	try {
		const config = fakeConfig(stateDir);
		const bridge = startOrcaBridge({ config: { ...config, orca: { ...config.orca, bridgeEnabled: true, bridgeTerminalHandle: "term_aaa" } }, push: async () => {}, runner, pollMsOverride: 3_600_000 });
		// 运营者固定句柄不自动重建——先验证只告警不换。
		assert.ok(bridge);
		aliveHandles = new Set(["term_other"]);
		await bridge.tickNow();
		await bridge.tickNow();
		await bridge.tickNow();
		await bridge.tickNow();
		await bridge.tickNow(); // 第 5 轮触发验活：固定句柄路径不重建
		bridge.stop();
		const pinned = JSON.parse(readFileSync(path.join(stateDir, "orca-bridge.json"), "utf8")) as { terminalHandle?: string };
		assert.equal(pinned.terminalHandle, undefined, "运营者固定句柄不写入状态文件");
		// 非固定句柄：第 1 轮创建 term_new_1，第 5 轮验活发现消亡 → 重建为 term_new_2。
		const bridge2 = startOrcaBridge({ config: { ...config, orca: { ...config.orca, bridgeEnabled: true } }, push: async () => {}, runner, pollMsOverride: 3_600_000 });
		assert.ok(bridge2);
		try {
			await bridge2.tickNow();
			const first = JSON.parse(readFileSync(path.join(stateDir, "orca-bridge.json"), "utf8")) as { terminalHandle?: string };
			assert.equal(first.terminalHandle, "term_new_1");
			for (let i = 0; i < 4; i++) await bridge2.tickNow();
			const healed = JSON.parse(readFileSync(path.join(stateDir, "orca-bridge.json"), "utf8")) as { terminalHandle?: string };
			assert.equal(healed.terminalHandle, "term_new_2", "消亡句柄应重建为新终端");
		} finally {
			bridge2.stop();
		}
	} finally {
		await rm(stateDir, { recursive: true, force: true });
	}
});

test("renderOrcaCards redacts secrets and formats unknown types generically", () => {
	const card = renderOrcaCards([
		{ id: "m1", type: "weird_type", subject: "note", body: "token sk-abcdefghijklmnop1234567890 in body" },
	]);
	assert.match(card, /\[orca\] 通知（weird_type）/);
	assert.doesNotMatch(card, /sk-abcdefghijklmnop1234567890/);
});

test("BRD-041 R1: string payload parsed consistently; options and question rendered when body empty", () => {
	const row: OrcaMailRow = {
		id: "msg_str_p",
		type: "ask",
		subject: "架构选型",
		payload: JSON.stringify({
			dispatchId: "ctx_abc",
			runId: "run_99",
			question: "请选择存储后端：",
			options: [{ label: "SQLite", description: "单机零运维" }, "Redis"],
			context: "用于会话缓存",
		}),
	};
	assert.equal(parseMailPayload(row.payload)?.dispatchId, "ctx_abc");
	const card = renderOrcaCards([row]);
	assert.match(card, /请选择存储后端/);
	assert.match(card, /1\. SQLite — 单机零运维/);
	assert.match(card, /2\. Redis/);
	assert.match(card, /run：run_99/);
	assert.match(card, /dispatch：ctx_abc/);

	// escalation with string payload preserves deny command ids
	const escCard = renderOrcaCards([{
		id: "msg_esc_str",
		type: "escalation",
		payload: JSON.stringify({ dispatchId: "ctx_d1", approvalId: "appr_s1", reason: "需要执行写操作" }),
	}]);
	assert.match(escCard, /需要执行写操作/);
	assert.match(escCard, /deny --dispatch ctx_d1 --prompt appr_s1/);

	// empty body & empty payload never produces a blank shell card
	const emptyCard = renderOrcaCards([{ id: "msg_empty", type: "ask" }]);
	assert.match(emptyCard, /原邮件正文缺失/);
});

test("BRD-041 R2: long CJK ask splits into byte-safe numbered chunks preserving final option", () => {
	const longLines = Array.from({ length: 40 }, (_, i) => `说明第 ${i + 1} 行：${"中文背景信息".repeat(12)}`);
	const row: OrcaMailRow = {
		id: "msg_long",
		type: "ask",
		subject: "超长澄清",
		body: longLines.join("\n"),
		payload: { options: ["保留现状", "重构为方案 B（末项必须完整可见）"] },
	};
	const chunks = renderOrcaCardChunks(row);
	assert.ok(chunks.length >= 2, `expected multi-part chunks, got ${chunks.length}`);
	for (const chunk of chunks) {
		assert.ok(Buffer.byteLength(chunk, "utf8") <= ORCA_CARD_MAX_BYTES, `chunk exceeded ${ORCA_CARD_MAX_BYTES} bytes`);
	}
	assert.match(chunks[0]!, /\(1\/\d+\)/);
	assert.match(chunks[chunks.length - 1]!, /重构为方案 B（末项必须完整可见）/);
	assert.match(chunks[chunks.length - 1]!, /reply --id msg_long/);

	// UTF-16 代理对安全：长 emoji 行不得拆出孤立代理对（U+FFFD）
	const emojiChunks = renderOrcaCardChunks({
		id: "msg_emoji",
		type: "ask",
		subject: "emoji",
		body: "aa" + "😀".repeat(1200),
	});
	assert.ok(emojiChunks.length >= 2);
	for (const chunk of emojiChunks) {
		assert.ok(Buffer.byteLength(chunk, "utf8") <= ORCA_CARD_MAX_BYTES);
		assert.ok(!chunk.includes("\uFFFD"), "emoji surrogate pair must not be corrupted");
	}
});

test("BRD-041 R3: poison-pill row is isolated; row 1 marked seen; row 3 delivered; dead-letter after 3 failures", async () => {
	const mailbox: Mailbox = { messages: [] };
	const stateDir = await mkdtemp(path.join(tmpdir(), "mpb-orca-hol-"));
	try {
		const config = fakeConfig(stateDir);
		const delivered: string[] = [];
		let badCalls = 0;
		const bridge = startOrcaBridge({
			config: { ...config, orca: { ...config.orca, bridgeEnabled: true } },
			push: async (text) => {
				if (text.includes("BAD_ROW")) {
					badCalls += 1;
					throw new Error("wecom rejected bad row");
				}
				delivered.push(text);
			},
			runner: fakeRunner({ mailbox }),
			pollMsOverride: 3_600_000,
		});
		assert.ok(bridge);
		try {
			await bridge.tickNow(); // 基线
			mailbox.messages.push(
				{ id: "m1", type: "ask", to: "run:r", subject: "GOOD_1", body: "一" },
				{ id: "m2", type: "ask", to: "run:r", subject: "BAD_ROW", body: "二" },
				{ id: "m3", type: "ask", to: "run:r", subject: "GOOD_3", body: "三" },
			);
			await bridge.tickNow();
			assert.equal(delivered.filter((t) => t.includes("GOOD_1")).length, 1);
			assert.equal(delivered.filter((t) => t.includes("GOOD_3")).length, 1, "bad row must not block row 3");
			assert.equal(badCalls, 1);

			// 第 2、3 轮重试坏行；m1/m3 不得重复推送；第 3 次失败后发死信告警并标 seen
			await bridge.tickNow();
			await bridge.tickNow();
			assert.equal(delivered.filter((t) => t.includes("GOOD_1")).length, 1, "m1 must not re-push");
			assert.equal(delivered.filter((t) => t.includes("GOOD_3")).length, 1, "m3 must not re-push");
			assert.equal(delivered.filter((t) => t.includes("邮件推送多次失败")).length, 1);

			const persisted = JSON.parse(readFileSync(path.join(stateDir, "orca-bridge.json"), "utf8")) as { seen: string[] };
			assert.ok(persisted.seen.includes("m2"), "dead-lettered poison pill marked seen");
		} finally {
			bridge.stop();
		}
	} finally {
		await rm(stateDir, { recursive: true, force: true });
	}
});

test("BRD-041 R4 + R5: inbox polling works without handle; noteMutation sets originChatKey and fires onCardPushed", async () => {
	const mailbox: Mailbox = { messages: [] };
	const runner: OrcaCliRunner = async (args) => {
		if (args[0] === "terminal" && args[1] === "create") return { ok: false, error: "terminal create failed" };
		if (args[0] === "orchestration" && args[1] === "inbox") return { ok: true, json: { result: { messages: mailbox.messages } } };
		if (args[0] === "orchestration" && args[1] === "worker-list") return { ok: true, json: { result: { workers: [] } } };
		return { ok: false, error: `unexpected: ${args.join(" ")}` };
	};
	const stateDir = await mkdtemp(path.join(tmpdir(), "mpb-orca-origin-"));
	try {
		const config = fakeConfig(stateDir);
		const pushedTargets: Array<string | undefined> = [];
		const notes: Array<{ chatKey: string; msgId: string; summary: string }> = [];
		const bridge = startOrcaBridge({
			config: { ...config, orca: { ...config.orca, bridgeEnabled: true } },
			push: async (_text, target) => { pushedTargets.push(target); },
			onCardPushed: (evt) => { notes.push({ chatKey: evt.chatKey, msgId: evt.msgId, summary: evt.summary }); },
			runner,
			pollMsOverride: 3_600_000,
		});
		assert.ok(bridge);
		try {
			await bridge.tickNow(); // 基线（无 handle 也不阻塞）
			bridge.noteMutation("bot1:u:alice");
			mailbox.messages.push({ id: "msg_note_1", type: "ask", to: "run:r1", subject: "确认方案", body: "选 A 或 B" });
			await bridge.tickNow();
			assert.equal(pushedTargets[0], "alice", "push routes back to originating DM userid");
			assert.equal(notes.length, 1);
			assert.equal(notes[0]!.chatKey, "bot1:u:alice");
			assert.equal(notes[0]!.msgId, "msg_note_1");
			assert.match(notes[0]!.summary, /orchestration reply --id msg_note_1/);
		} finally {
			bridge.stop();
		}
	} finally {
		await rm(stateDir, { recursive: true, force: true });
	}
});

test("BRD-041 P1 R6 + R7: gate-list hydration, agentWait worker-read tail, per-dispatch originChatKey isolation, and diag", async () => {
	const mailbox: Mailbox = { messages: [] };
	const workers = [
		{ dispatchId: "ctx_alice", taskId: "t_a", runId: "run_a", workerState: "running" },
	];
	let gateCalls = 0;
	let readCalls = 0;
	const runner: OrcaCliRunner = async (args) => {
		if (args[0] === "terminal" && args[1] === "create") return { ok: true, json: { result: { terminal: { handle: "term_p1" } } } };
		if (args[0] === "orchestration" && args[1] === "inbox") return { ok: true, json: { result: { messages: mailbox.messages } } };
		if (args[0] === "orchestration" && args[1] === "worker-list") return { ok: true, json: { result: { workers } } };
		if (args[0] === "orchestration" && args[1] === "task-list") return { ok: true, json: { result: { tasks: [] } } };
		if (args[0] === "orchestration" && args[1] === "gate-list") {
			gateCalls += 1;
			return { ok: true, json: { result: { gates: [{ id: "gate_1", question: "是否合并发布？", options: ["合并", "暂缓"] }] } } };
		}
		if (args[0] === "orchestration" && args[1] === "worker-show") {
			return { ok: true, json: { result: { observation: { agentWait: { reason: "awaiting input" } } } } };
		}
		if (args[0] === "orchestration" && args[1] === "worker-read") {
			readCalls += 1;
			return { ok: true, json: { result: { output: "前面日志…\n最后问题：确认部署到生产？(y/n)" } } };
		}
		return { ok: false, error: `unexpected: ${args.join(" ")}` };
	};
	const stateDir = await mkdtemp(path.join(tmpdir(), "mpb-orca-p1-"));
	try {
		const config = fakeConfig(stateDir);
		const pushes: Array<{ text: string; target?: string }> = [];
		const bridge = startOrcaBridge({
			config: { ...config, orca: { ...config.orca, bridgeEnabled: true } },
			push: async (text, target) => { pushes.push({ text, target }); },
			runner,
			pollMsOverride: 3_600_000,
		});
		assert.ok(bridge);
		try {
			await bridge.tickNow(); // 基线
			bridge.noteMutation("bot1:u:alice");
			await bridge.tickNow(); // 注册 ctx_alice（绑定 alice）+ 探测 agentWait（含 worker-read 尾部）
			assert.equal(readCalls, 1);
			const waitPush = pushes.find((p) => p.text.includes("等待人工输入"));
			assert.ok(waitPush);
			assert.equal(waitPush.target, "alice");
			assert.match(waitPush.text, /确认部署到生产/);

			// Bob 派发第二个任务后，Alice 任务的 gate 澄清仍路由回 Alice（任务级隔离）
			bridge.noteMutation("bot1:u:bob");
			workers.push({ dispatchId: "ctx_bob", taskId: "t_b", runId: "run_b", workerState: "running" });
			mailbox.messages.push({
				id: "msg_gate_a", type: "ask", to: "run:run_a", subject: "发布确认",
				payload: { dispatchId: "ctx_alice", runId: "run_a", gateId: "gate_1" },
			});
			await bridge.tickNow();
			assert.equal(gateCalls, 1);
			const gatePush = pushes.find((p) => p.text.includes("是否合并发布"));
			assert.ok(gatePush);
			assert.equal(gatePush.target, "alice", "per-dispatch originChatKey prevents cross-user leak to bob");
			assert.match(gatePush.text, /1\. 合并/);

			const saved = JSON.parse(readFileSync(path.join(stateDir, "orca-bridge.json"), "utf8")) as { diag?: { health?: string; lastPushOkAt?: string }; tracked?: Array<{ dispatchId: string; originChatKey?: string }> };
			assert.equal(saved.diag?.health, "running");
			assert.ok(saved.diag?.lastPushOkAt);
			assert.equal(saved.tracked?.find((t) => t.dispatchId === "ctx_alice")?.originChatKey, "bot1:u:alice", "ask 邮件不得提前注销跟踪任务");
			assert.equal(saved.tracked?.find((t) => t.dispatchId === "ctx_bob")?.originChatKey, "bot1:u:bob");
		} finally {
			bridge.stop();
		}
	} finally {
		await rm(stateDir, { recursive: true, force: true });
	}
});

test("BRD-041 R7: diag health quiet 与推送失败立即落盘，供 /orca status 与 doctor 读取", async () => {
	const stateDir = await mkdtemp(path.join(tmpdir(), "mpb-orca-diag-"));
	try {
		const config = fakeConfig(stateDir);
		const bridge = startOrcaBridge({
			config: { ...config, orca: { ...config.orca, bridgeEnabled: true } },
			push: async () => {},
			runner: async () => ({ ok: false, error: "runtime_unavailable: down" }),
			pollMsOverride: 3_600_000,
		});
		assert.ok(bridge);
		try {
			await bridge.tickNow();
			const saved = JSON.parse(readFileSync(path.join(stateDir, "orca-bridge.json"), "utf8")) as { diag?: { health?: string } };
			assert.equal(saved.diag?.health, "quiet", "quiet 翻转必须立即落盘");
		} finally {
			bridge.stop();
		}
	} finally {
		await rm(stateDir, { recursive: true, force: true });
	}
});
