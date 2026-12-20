import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { renderOrcaCards, startOrcaBridge, type OrcaCliRunner, type OrcaMailRow } from "../../src/ops/orca-bridge.ts";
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

test("first tick baselines without pushing; new mail later pushes exactly once", async () => {
	const mailbox: Mailbox = { messages: [escalation("msg_a")] };
	await withBridge({ runner: fakeRunner({ mailbox }) }, async (bridge, pushed) => {
		await bridge.tickNow();
		assert.equal(pushed.length, 0, "baseline round must not push");
		mailbox.messages.push({ id: "msg_b", type: "ask", to: "run:run_test", subject: "下一步?", body: "选 A 还是 B?" });
		await bridge.tickNow();
		assert.equal(pushed.length, 1);
		assert.match(pushed[0]!, /Orca 澄清/);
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
		assert.match(pushed[0]!, /Orca 升级/);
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
	assert.match(card, /Orca 通知（weird_type）/);
	assert.doesNotMatch(card, /sk-abcdefghijklmnop1234567890/);
});
