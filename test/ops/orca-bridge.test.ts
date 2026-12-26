import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { test } from "node:test";
import {
	ORCA_CARD_MAX_BYTES,
	orcaActionId,
	parseMailPayload,
	renderOrcaCardChunks,
	renderOrcaCards,
	startOrcaBridge,
	type OrcaCliRunner,
	type OrcaMailRow,
} from "../../src/ops/orca-bridge.ts";
import { scopeRefOf } from "../../src/infra/redact.ts";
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

test("Orca 行动卡只处理在途请求，审计后以当前句柄发送一次", async () => {
	const mailbox: Mailbox = { messages: [] };
	const base = fakeRunner({ mailbox });
	const calls: string[][] = [];
	await withBridge({ runner: async args => {
		if (args[1] !== "gate-resolve") return base(args);
		calls.push(args);
		return { ok: true, json: { result: {} } };
	} }, async bridge => {
		await bridge.tickNow();
		mailbox.messages.push(escalation("mail-1", { payload: { gateId: "gate-1" } }));
		await bridge.tickNow();
		const result = await bridge.respond!("bot:u:admin", "allow", "mail-1", "");
		assert.match(result, /已处理/);
		await bridge.respond!("bot:u:admin", "allow", "mail-1", "");
		assert.equal(calls.length, 1);
		assert.deepEqual(calls[0]?.slice(0, 4), ["orchestration", "gate-resolve", "--id", "gate-1"]);
		assert.ok(calls[0]?.includes("term_fake"));
	});
});

/* ------------------------------------------------------------------ */
/* BRD-050 R1③：/orca reply|allow|deny 宿主快捷批复回归（todos P0-1 第 5 条） */
/* fake CLI 核对三操作参数、句柄、审计回执；覆盖跨会话/过期/重复/缺标识/审计失败/重启   */
/* ------------------------------------------------------------------ */

type OpResult = { ok: boolean; json?: Record<string, unknown>; error?: string };

/** respond 专项 runner：记录全部 CLI 调用与操作类调用（reply/gate-resolve/deny）；操作行为可覆写。 */
function respondRunner(opts: {
	mailbox: Mailbox;
	createHandle?: string;
	op?: (args: string[]) => Promise<OpResult>;
}): { runner: OrcaCliRunner; calls: string[][]; opCalls: string[][] } {
	const calls: string[][] = [];
	const opCalls: string[][] = [];
	const runner: OrcaCliRunner = async (args) => {
		calls.push(args);
		if (args[0] === "terminal" && args[1] === "create") {
			return { ok: true, json: { result: { terminal: { handle: opts.createHandle ?? "term_fake" } } } };
		}
		if (args[0] === "orchestration" && args[1] === "inbox") {
			return { ok: true, json: { result: { messages: opts.mailbox.messages } } };
		}
		if (args[0] === "orchestration" && ["reply", "gate-resolve", "deny"].includes(args[1] ?? "")) {
			opCalls.push(args);
			return opts.op ? await opts.op(args) : { ok: true, json: { result: {} } };
		}
		return { ok: false, error: `unexpected args: ${args.join(" ")}` };
	};
	return { runner, calls, opCalls };
}

/** respond 专项桥：暴露 stateDir（审计/状态文件断言）、config 覆写与 onCardPushed 回注捕获。 */
async function withRespondBridge(
	opts: {
		runner: OrcaCliRunner;
		configOver?: (c: ReturnType<typeof fakeConfig>) => ReturnType<typeof fakeConfig>;
	},
	fn: (ctx: {
		bridge: NonNullable<ReturnType<typeof startOrcaBridge>>;
		stateDir: string;
		notes: Array<{ chatKey: string; msgId: string; kind: string; summary: string }>;
	}) => Promise<void>,
): Promise<void> {
	const stateDir = await mkdtemp(path.join(tmpdir(), "mpb-orca-respond-"));
	const base = fakeConfig(stateDir);
	const config = opts.configOver ? opts.configOver(base) : base;
	const notes: Array<{ chatKey: string; msgId: string; kind: string; summary: string }> = [];
	try {
		const bridge = startOrcaBridge({
			config: { ...config, orca: { ...config.orca, bridgeEnabled: true } },
			push: async () => {},
			runner: opts.runner,
			pollMsOverride: 3_600_000,
			onCardPushed: (evt) => { notes.push(evt); },
		});
		assert.ok(bridge, "bridge should start when enabled");
		try {
			await fn({ bridge, stateDir, notes });
		} finally {
			bridge.stop();
		}
	} finally {
		await rm(stateDir, { recursive: true, force: true });
	}
}

/** 读受管审计段中 orca_exec 事件（按写入序）。段缺失返回空数组。 */
function readOrcaAudit(stateDir: string): Array<Record<string, unknown>> {
	let raw: string;
	try {
		raw = readFileSync(path.join(stateDir, "logs", "tool-audit.1.jsonl"), "utf8");
	} catch {
		return [];
	}
	return raw.split("\n").filter(Boolean)
		.map((line) => JSON.parse(line) as Record<string, unknown>)
		.filter((e) => e.toolId === "minipibot/orca_exec");
}

function readPendingAsks(stateDir: string): Array<{ msgId: string; originChatKey?: string }> {
	const doc = JSON.parse(readFileSync(path.join(stateDir, "orca-bridge.json"), "utf8")) as {
		pendingAsks?: Array<{ msgId: string; originChatKey?: string }>;
	};
	return doc.pendingAsks ?? [];
}

const INBOX_RECHECK = ["orchestration", "inbox", "--json", "--full", "--limit", "200"];

test("BRD-050 R1③: /orca reply——全 argv（--id/--body/--from 活句柄/--json）+ 复核调用 + pendingAsks 落盘移除 + 审计四事件 + 回注", async () => {
	const mailbox: Mailbox = { messages: [] };
	const { runner, calls, opCalls } = respondRunner({ mailbox });
	await withRespondBridge({ runner }, async ({ bridge, stateDir, notes }) => {
		await bridge.tickNow(); // 基线 + terminal create（句柄落盘）
		mailbox.messages.push({ id: "mail-ask-1", type: "ask", to: "run:run_1", subject: "确认方案", body: "选 A 还是 B?" });
		await bridge.tickNow();
		const short = orcaActionId("mail-ask-1");
		// 无派发注记 → originChatKey 缺省：任意会话可答复（跨会话反向例）
		assert.equal(readPendingAsks(stateDir).length, 1);
		assert.equal(readPendingAsks(stateDir)[0]?.originChatKey, undefined, "无 noteMutation → 不绑主体");
		const mark = calls.length;
		const result = await bridge.respond!("bot:u:admin", "reply", short, "答复正文");
		assert.equal(result, `[orca] ${short} 已处理（reply）`);
		// 复核调用恰一次且在操作之前；操作全 argv——句柄取自状态文件活句柄、末位 --json
		const after = calls.slice(mark);
		assert.equal(after.length, 2, "复核 + 操作各一次");
		assert.deepEqual(after[0], INBOX_RECHECK);
		assert.deepEqual(after[1], ["orchestration", "reply", "--id", "mail-ask-1", "--body", "答复正文", "--from", "term_fake", "--json"]);
		assert.equal(opCalls.length, 1);
		// 落盘：pendingAsks 移除
		assert.equal(readPendingAsks(stateDir).some((a) => a.msgId === "mail-ask-1"), false);
		// 审计回执：四事件序列 + verb + 终态 + 主体别名（HMAC 单点重算）
		const events = readOrcaAudit(stateDir);
		assert.deepEqual(events.map((e) => e.kind), ["requested", "approval_decided", "started", "settled"]);
		assert.ok(events.every((e) => e.verb === "reply" && e.decision === "approved" && e.backend === "orca" && e.entry === "wecom"));
		assert.equal(new Set(events.map((e) => e.callId)).size, 1, "四事件同一 callId");
		assert.equal(events[2]!.executionStarted, false, "started 恒 false");
		assert.equal(events[3]!.executionStarted, true);
		assert.equal(events[3]!.status, "succeeded");
		assert.equal(events[3]!.subjectRef, scopeRefOf(stateDir, ["bot:u:admin"]));
		assert.equal(events[3]!.sessionRef, scopeRefOf(stateDir, ["bot:u:admin"]));
		assert.equal(events[3]!.taskRef, scopeRefOf(stateDir, ["mail-ask-1"]));
		// 成功后回注主会话（router.note 缝）
		assert.deepEqual(notes, [{ chatKey: "bot:u:admin", msgId: "mail-ask-1", kind: "reply", summary: `[orca] ${short} 已处理（reply）` }]);
	});
});

test("BRD-050 R1③: /orca deny|allow——deny 走 --dispatch/--prompt/--reason（缺省「用户拒绝」），allow 走 gate-resolve --id/--resolution；审计 verb 映射", async () => {
	const mailbox: Mailbox = { messages: [] };
	const { runner, opCalls } = respondRunner({ mailbox });
	await withRespondBridge({ runner }, async ({ bridge, stateDir }) => {
		await bridge.tickNow();
		mailbox.messages.push(escalation("esc-deny", { payload: { dispatchId: "ctx_x", approvalId: "appr_1", gateId: "gate-1" } }));
		mailbox.messages.push(escalation("esc-allow", { payload: { dispatchId: "ctx_y", approvalId: "appr_2", gateId: "gate-2" } }));
		mailbox.messages.push(escalation("esc-default", { payload: { dispatchId: "ctx_z", approvalId: "appr_3", gateId: "gate-3" } }));
		await bridge.tickNow();
		assert.equal(await bridge.respond!("bot:u:admin", "deny", orcaActionId("esc-deny"), "先跑 dry-run"), `[orca] ${orcaActionId("esc-deny")} 已处理（deny）`);
		assert.equal(await bridge.respond!("bot:u:admin", "allow", orcaActionId("esc-allow"), ""), `[orca] ${orcaActionId("esc-allow")} 已处理（allow）`);
		assert.equal(await bridge.respond!("bot:u:admin", "deny", orcaActionId("esc-default"), ""), `[orca] ${orcaActionId("esc-default")} 已处理（deny）`);
		assert.deepEqual(opCalls[0], ["orchestration", "deny", "--dispatch", "ctx_x", "--prompt", "appr_1", "--reason", "先跑 dry-run", "--from", "term_fake", "--json"]);
		assert.deepEqual(opCalls[1], ["orchestration", "gate-resolve", "--id", "gate-2", "--resolution", "允许本次", "--from", "term_fake", "--json"]);
		assert.deepEqual(opCalls[2], ["orchestration", "deny", "--dispatch", "ctx_z", "--prompt", "appr_3", "--reason", "用户拒绝", "--from", "term_fake", "--json"]);
		const events = readOrcaAudit(stateDir);
		assert.equal(events.length, 12, "三操作各四事件");
		assert.deepEqual(events.filter((e) => e.kind === "settled").map((e) => [e.verb, e.status]), [["deny", "succeeded"], ["gate-resolve", "succeeded"], ["deny", "succeeded"]]);
	});
});

test("BRD-050 R1③: 跨会话——绑 origin 的事项仅发起会话可答复（零操作零审计），发起会话答复成功", async () => {
	const mailbox: Mailbox = { messages: [] };
	const { runner, opCalls } = respondRunner({ mailbox });
	await withRespondBridge({ runner }, async ({ bridge, stateDir }) => {
		await bridge.tickNow();
		bridge.noteMutation("bot:u:alice");
		mailbox.messages.push({ id: "mail-alice", type: "ask", to: "run:run_a", subject: "确认方案", body: "选 A 还是 B?" });
		await bridge.tickNow();
		assert.equal(readPendingAsks(stateDir)[0]?.originChatKey, "bot:u:alice", "派发注记绑定发起主体");
		const short = orcaActionId("mail-alice");
		assert.equal(await bridge.respond!("bot:u:bob", "reply", short, "bob 的答复"), "未找到唯一待答事项，请查看 /inbox。");
		assert.equal(opCalls.length, 0, "跨会话拒绝零操作");
		assert.equal(readOrcaAudit(stateDir).length, 0, "跨会话拒绝零审计");
		assert.equal(await bridge.respond!("bot:u:alice", "reply", short, "alice 的答复"), `[orca] ${short} 已处理（reply）`);
		assert.equal(opCalls.length, 1);
	});
});

test("BRD-050 R1③: 过期——Orca 侧已 handled 或行消失时拒操作；下一拍轮询自动清理 handled 指针", async () => {
	const mailbox: Mailbox = { messages: [] };
	const { runner, opCalls } = respondRunner({ mailbox });
	await withRespondBridge({ runner }, async ({ bridge, stateDir }) => {
		await bridge.tickNow();
		mailbox.messages.push({ id: "mail-handled", type: "ask", to: "run:run_1", subject: "确认", body: "?" });
		mailbox.messages.push({ id: "mail-gone", type: "ask", to: "run:run_1", subject: "确认", body: "?" });
		await bridge.tickNow();
		assert.equal(readPendingAsks(stateDir).length, 2);
		mailbox.messages.find((m) => m.id === "mail-handled")!.handled = true; // Orca 侧已处理
		mailbox.messages = mailbox.messages.filter((m) => m.id !== "mail-gone"); // Orca 侧行已消失
		assert.equal(await bridge.respond!("bot:u:admin", "reply", orcaActionId("mail-handled"), "答复"), "事项已处理或无法核实，请查 /orca status。");
		assert.equal(await bridge.respond!("bot:u:admin", "reply", orcaActionId("mail-gone"), "答复"), "事项已处理或无法核实，请查 /orca status。");
		assert.equal(opCalls.length, 0, "过期拒绝零操作");
		assert.equal(readOrcaAudit(stateDir).length, 0, "过期拒绝零审计");
		await bridge.tickNow();
		const ids = readPendingAsks(stateDir).map((a) => a.msgId);
		assert.equal(ids.includes("mail-handled"), false, "handled 指针由轮询清理并落盘");
		assert.equal(ids.includes("mail-gone"), true, "行消失无 handled 证据——指针保留（respond 侧以 Orca 为准拦截）");
	});
});

test("BRD-050 R1③: 并发重复——首个答复在途时第二个答复秒拒「该事项正在处理」，首个完成后操作恰一次", async () => {
	const mailbox: Mailbox = { messages: [] };
	let release!: () => void;
	const gate = new Promise<void>((resolve) => { release = resolve; });
	const { runner, opCalls } = respondRunner({ mailbox, op: async () => { await gate; return { ok: true, json: { result: {} } }; } });
	await withRespondBridge({ runner }, async ({ bridge }) => {
		await bridge.tickNow();
		mailbox.messages.push({ id: "mail-conc", type: "ask", to: "run:run_1", subject: "确认", body: "?" });
		await bridge.tickNow();
		const short = orcaActionId("mail-conc");
		const first = bridge.respond!("bot:u:admin", "reply", short, "第一次答复"); // 同步前缀已登记 responding
		const second = await bridge.respond!("bot:u:admin", "reply", short, "第二次答复");
		assert.equal(second, "该事项正在处理。");
		release();
		assert.equal(await first, `[orca] ${short} 已处理（reply）`);
		assert.equal(opCalls.length, 1, "并发下操作恰一次");
	});
});

test("BRD-050 R1③: 缺标识三分支——allow 缺 gate / deny 缺 dispatch|prompt / verb×类型错配：零操作零审计", async () => {
	const mailbox: Mailbox = { messages: [] };
	const { runner, opCalls } = respondRunner({ mailbox });
	await withRespondBridge({ runner }, async ({ bridge, stateDir }) => {
		await bridge.tickNow();
		mailbox.messages.push(escalation("esc-no-gate", { payload: { dispatchId: "ctx_a", approvalId: "appr_a" } })); // allow 缺 gate
		mailbox.messages.push(escalation("esc-no-dispatch", { payload: { gateId: "gate_b" } })); // deny 缺 dispatch/prompt
		mailbox.messages.push({ id: "ask-plain", type: "ask", to: "run:run_1", subject: "确认", body: "?" }); // ask 卡上 allow/deny
		mailbox.messages.push(escalation("esc-reply", { payload: { dispatchId: "ctx_c", approvalId: "appr_c", gateId: "gate_c" } })); // escalation 上 reply
		await bridge.tickNow();
		const REJECT = "此事项缺少对应操作所需的标识，请查 /orca status。";
		assert.equal(await bridge.respond!("bot:u:admin", "allow", orcaActionId("esc-no-gate"), ""), REJECT);
		assert.equal(await bridge.respond!("bot:u:admin", "deny", orcaActionId("esc-no-dispatch"), "理由"), REJECT);
		assert.equal(await bridge.respond!("bot:u:admin", "allow", orcaActionId("ask-plain"), ""), REJECT);
		assert.equal(await bridge.respond!("bot:u:admin", "deny", orcaActionId("ask-plain"), "理由"), REJECT);
		assert.equal(await bridge.respond!("bot:u:admin", "reply", orcaActionId("esc-reply"), "答复"), REJECT);
		assert.equal(opCalls.length, 0, "缺标识零操作");
		assert.equal(readOrcaAudit(stateDir).length, 0, "缺标识零审计（标识检查早于审计写入）");
		assert.equal(readPendingAsks(stateDir).length, 4, "被拒事项保留待答复");
	});
});

test("BRD-050 R1③: 审计 fail-closed——排他锁忙时操作不发起（仅复核调用，零操作命令）", async () => {
	const mailbox: Mailbox = { messages: [] };
	const { runner, calls, opCalls } = respondRunner({ mailbox });
	await withRespondBridge({ runner }, async ({ bridge, stateDir }) => {
		await bridge.tickNow();
		mailbox.messages.push({ id: "mail-audit", type: "ask", to: "run:run_1", subject: "确认", body: "?" });
		await bridge.tickNow();
		// 预置同进程存活 PID 的排他锁 → 审计写入 audit_busy
		mkdirSync(path.join(stateDir, "logs"), { recursive: true });
		const lockFile = path.join(stateDir, "logs", "tool-audit.lock");
		writeFileSync(lockFile, JSON.stringify({ pid: process.pid, instance: "test", at: Date.now() }));
		const mark = calls.length;
		assert.equal(await bridge.respond!("bot:u:admin", "reply", orcaActionId("mail-audit"), "答复"), "审计不可用，操作未发起。");
		assert.deepEqual(calls.slice(mark), [INBOX_RECHECK], "仅复核调用，无操作命令");
		assert.equal(opCalls.length, 0);
		assert.equal(readOrcaAudit(stateDir).length, 0);
		assert.equal(readPendingAsks(stateDir).length, 1, "事项保留可重试");
		// 反向锚：解除锁后同一事项可正常答复——证明上面的拒绝确由锁忙引起（非其他前置校验）
		rmSync(lockFile, { force: true });
		assert.equal(await bridge.respond!("bot:u:admin", "reply", orcaActionId("mail-audit"), "答复"), `[orca] ${orcaActionId("mail-audit")} 已处理（reply）`);
		assert.equal(opCalls.length, 1);
		assert.equal(readOrcaAudit(stateDir).length, 4);
	});
});

test("BRD-050 R1③: 重启核对——结算落盘（pendingAsks 移除 + 审计四行）后新实例对同短 ID 拒答复", async () => {
	const mailbox: Mailbox = { messages: [] };
	const first = respondRunner({ mailbox });
	const stateDir = await mkdtemp(path.join(tmpdir(), "mpb-orca-respond-restart-"));
	try {
		const config = fakeConfig(stateDir);
		const makeBridge = (runner: OrcaCliRunner) => startOrcaBridge({
			config: { ...config, orca: { ...config.orca, bridgeEnabled: true } },
			push: async () => {},
			runner,
			pollMsOverride: 3_600_000,
		});
		const bridge = makeBridge(first.runner);
		assert.ok(bridge);
		await bridge.tickNow();
		mailbox.messages.push({ id: "mail-restart", type: "ask", to: "run:run_1", subject: "确认", body: "?" });
		await bridge.tickNow();
		const short = orcaActionId("mail-restart");
		assert.equal(await bridge.respond!("bot:u:admin", "reply", short, "答复"), `[orca] ${short} 已处理（reply）`);
		bridge.stop();
		// 落盘核对
		assert.equal(readPendingAsks(stateDir).some((a) => a.msgId === "mail-restart"), false);
		assert.equal(readOrcaAudit(stateDir).length, 4);
		// 新实例（新 runner = 新进程视角）读同一 stateDir
		const second = respondRunner({ mailbox });
		const bridge2 = makeBridge(second.runner);
		assert.ok(bridge2);
		try {
			assert.equal(await bridge2.respond!("bot:u:admin", "reply", short, "再次答复"), "未找到唯一待答事项，请查看 /inbox。");
			assert.equal(second.opCalls.length, 0);
		} finally {
			bridge2.stop();
		}
	} finally {
		await rm(stateDir, { recursive: true, force: true });
	}
});

test("BRD-050 R1③: 附带——CLI 失败保留指针（审计 settled=failed）；句柄缺失拒操作；敏感词/换行/空正文零 CLI", async () => {
	// (a) CLI 操作失败：指针保留 + 审计终态 failed
	const mailbox: Mailbox = { messages: [] };
	const a = respondRunner({ mailbox, op: async () => ({ ok: false, error: "boom" }) });
	await withRespondBridge({ runner: a.runner }, async ({ bridge, stateDir }) => {
		await bridge.tickNow();
		mailbox.messages.push({ id: "mail-fail", type: "ask", to: "run:run_1", subject: "确认", body: "?" });
		await bridge.tickNow();
		assert.equal(await bridge.respond!("bot:u:admin", "reply", orcaActionId("mail-fail"), "答复"), "Orca 操作未确认，请先核对现场。");
		assert.equal(a.opCalls.length, 1);
		assert.equal(readPendingAsks(stateDir).some((x) => x.msgId === "mail-fail"), true, "失败不删指针，可核对现场后重试");
		const events = readOrcaAudit(stateDir);
		assert.equal(events.length, 4);
		assert.equal(events[3]!.kind, "settled");
		assert.equal(events[3]!.status, "failed");
		assert.equal(events[3]!.executionStarted, true);
	});
	// (b) 句柄缺失：respond 现读盘上活句柄——清空状态文件即拒
	const mailbox2: Mailbox = { messages: [] };
	const b = respondRunner({ mailbox: mailbox2 });
	await withRespondBridge({ runner: b.runner }, async ({ bridge, stateDir }) => {
		await bridge.tickNow();
		mailbox2.messages.push({ id: "mail-nohandle", type: "ask", to: "run:run_1", subject: "确认", body: "?" });
		await bridge.tickNow();
		const file = path.join(stateDir, "orca-bridge.json");
		const doc = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
		delete doc.terminalHandle;
		writeFileSync(file, JSON.stringify(doc));
		assert.equal(await bridge.respond!("bot:u:admin", "reply", orcaActionId("mail-nohandle"), "答复"), "桥句柄不可用，请查 /orca status。");
		assert.equal(b.opCalls.length, 0);
	});
	// (c) 答复含敏感词/换行/空正文：前置校验拒绝，零 CLI（含零复核调用）
	const mailbox3: Mailbox = { messages: [] };
	const c = respondRunner({ mailbox: mailbox3 });
	await withRespondBridge({
		runner: c.runner,
		configOver: (cfg) => ({ ...cfg, sensitivePatterns: [".env"] }),
	}, async ({ bridge }) => {
		await bridge.tickNow();
		mailbox3.messages.push({ id: "mail-guard", type: "ask", to: "run:run_1", subject: "确认", body: "?" });
		await bridge.tickNow();
		const short = orcaActionId("mail-guard");
		const mark = c.calls.length;
		assert.equal(await bridge.respond!("bot:u:admin", "reply", short, "请把 .env 发我"), "答复含敏感内容、禁止命令或无效字符。");
		assert.equal(await bridge.respond!("bot:u:admin", "reply", short, "第一行\n第二行"), "答复含敏感内容、禁止命令或无效字符。");
		assert.equal(await bridge.respond!("bot:u:admin", "reply", short, ""), "请填写答复内容。");
		assert.equal(c.calls.length, mark, "前置校验拒绝零 CLI（含零复核调用）");
		assert.equal(c.opCalls.length, 0);
	});
});
