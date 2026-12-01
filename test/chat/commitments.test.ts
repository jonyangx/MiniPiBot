import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { fakeConfig } from "../helpers.ts";
import { CommitmentTracker } from "../../src/chat/commitments.ts";

function setup(ask?: (p: string) => Promise<string>, now?: () => number) {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-commit-"));
	const config = fakeConfig(dir);
	const notified: Array<{ chatKey: string; text: string }> = [];
	const tracker = new CommitmentTracker({
		config,
		ask: ask ?? (async () => '{"commitments":[]}'),
		notify: async (chatKey, text) => { notified.push({ chatKey, text }); },
		now,
	});
	return { dir, config, tracker, notified };
}

function fakeSession(lastUser: string, lastAssistant: string) {
	const handlers: Array<(e: unknown) => void> = [];
	return {
		session: {
			messages: [
				{ role: "user", content: "hello" },
				{ role: "assistant", content: "hi" },
				{ role: "user", content: lastUser },
				{ role: "assistant", content: lastAssistant },
			],
			subscribe: (h: (e: unknown) => void) => { handlers.push(h); return () => { handlers.splice(handlers.indexOf(h), 1); }; },
		} as unknown as AgentSession,
		fire: () => { for (const h of handlers) h({ type: "agent_settled" }); },
	};
}

test("commitments: 对话托付提取（attach → agent_settled）→ 落盘 pending", async (t) => {
	const { dir, tracker } = setup(async () => '{"commitments":[{"text":"提醒我喝水","dueAt":"2099-01-01T00:00:00.000Z"}]}');
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const { session, fire } = fakeSession("明天提醒我喝水", "好的，我记下了。");
	tracker.attach(session, "bot:u:admin");
	fire();
	await new Promise((r) => setTimeout(r, 50));
	const store = JSON.parse(readFileSync(path.join(dir, "commitments.json"), "utf8")) as Array<{ chatKey: string; text: string; status: string }>;
	assert.equal(store.length, 1);
	assert.equal(store[0]!.chatKey, "bot:u:admin");
	assert.equal(store[0]!.text, "提醒我喝水");
	assert.equal(store[0]!.status, "pending");
	// list
	assert.match(tracker.list("bot:u:admin"), /提醒我喝水/);
});

test("commitments: 到期 sweep → notify + done；过期 >24h → missed 不推送", async (t) => {
	let nowMs = Date.parse("2099-01-01T01:00:00.000Z");
	const { dir, tracker, notified } = setup(undefined, () => nowMs);
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	// 直接造 store（绕过提取）
	const { writeJsonAtomic } = await import("../../src/config/config-files.ts");
	writeJsonAtomic(path.join(dir, "commitments.json"), [
		{ id: "due1", chatKey: "bot:u:admin", text: "已到期的托付", dueAt: "2099-01-01T00:00:00.000Z", createdAt: "2099-01-01T00:00:00.000Z", status: "pending" },
		{ id: "old1", chatKey: "bot:u:admin", text: "过老不推", dueAt: "2098-12-01T00:00:00.000Z", createdAt: "2098-12-01T00:00:00.000Z", status: "pending" },
	]);
	assert.equal(await tracker.sweep(), true, "到期推送");
	assert.equal(notified.length, 1);
	assert.match(notified[0]!.text, /到期提醒：已到期的托付/);
	const store = JSON.parse(readFileSync(path.join(dir, "commitments.json"), "utf8")) as Array<{ id: string; status: string }>;
	assert.equal(store.find((c) => c.id === "due1")!.status, "done");
	assert.equal(store.find((c) => c.id === "old1")!.status, "missed");
	// 再 sweep 无待推
	assert.equal(await tracker.sweep(), false);
});

test("commitments: cancel 撤销；无托付 list 提示；坏 ask 输出静默", async (t) => {
	const { dir, tracker } = setup();
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	assert.match(tracker.list("bot:u:admin"), /没有待兑现的托付/);
	const { writeJsonAtomic } = await import("../../src/config/config-files.ts");
	writeJsonAtomic(path.join(dir, "commitments.json"), [
		{ id: "c1", chatKey: "bot:u:admin", text: "取消我", dueAt: "2099-01-01T00:00:00.000Z", createdAt: "2099-01-01T00:00:00.000Z", status: "pending" },
	]);
	assert.match(tracker.cancel("bot:u:admin", 1), /已取消托付：取消我/);
	assert.match(tracker.cancel("bot:u:admin", 9), /超出范围/);
});
