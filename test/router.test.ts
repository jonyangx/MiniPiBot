import assert from "node:assert/strict";
import { setImmediate as flush } from "node:timers/promises";
import { test } from "node:test";
import type { TurnSession } from "../src/agent/session.ts";
import { ChatRouter } from "../src/router.ts";

class FakeSession {
	listeners = new Set<Parameters<TurnSession["subscribe"]>[0]>();
	calls: string[] = [];
	disposed = false;
	aborted = false;
	private release?: () => void;
	subscribe: TurnSession["subscribe"] = (handler) => { this.listeners.add(handler); return () => { this.listeners.delete(handler); }; };
	async prompt(text: string) {
		this.calls.push(text);
		await new Promise<void>((resolve) => { this.release = resolve; });
		if (!this.aborted) for (const handler of this.listeners) handler({ type: "message_end", message: {
			role: "assistant", content: [{ type: "text", text: `answer:${text}` }],
		} } as Parameters<typeof handler>[0]);
	}
	finish() { this.release?.(); }
	async abort() { this.aborted = true; this.finish(); }
	async waitForIdle() {}
	dispose() { this.disposed = true; }
}
const meta = { isGroup: false, fromUserid: "u1" };

test("same-key creation and turns serialize while other keys run concurrently", async () => {
	const sessions = new Map<string, FakeSession>();
	let creations = 0;
	const router = new ChatRouter({ ttlMs: 100, maxActiveSessions: 3, timeoutMs: 1000,
		create: async (key) => { creations++; const session = new FakeSession(); sessions.set(key, session); return { session }; } });
	const a1 = router.handle("a", "first", meta);
	const a2 = router.handle("a", "second", meta);
	const b = router.handle("b", "other", meta);
	await flush();
	assert.equal(creations, 2);
	assert.deepEqual(sessions.get("a")!.calls, ["first"]);
	assert.deepEqual(sessions.get("b")!.calls, ["other"]);
	sessions.get("b")!.finish(); assert.equal(await b, "answer:other");
	sessions.get("a")!.finish(); assert.equal(await a1, "answer:first");
	await flush(); assert.deepEqual(sessions.get("a")!.calls, ["first", "second"]);
	sessions.get("a")!.finish(); assert.equal(await a2, "answer:second");
	await router.disposeAll();
	assert.ok([...sessions.values()].every((s) => s.disposed && s.listeners.size === 0));
});

test("TTL skips in-flight turns, then releases subscription/session/scope", async () => {
	let now = 0; let detached = 0; let stopped = 0;
	const session = new FakeSession();
	const router = new ChatRouter({ ttlMs: 10, maxActiveSessions: 1, timeoutMs: 1000, now: () => now,
		create: async () => ({ session, detach: () => { detached++; }, shutdown: () => { stopped++; } }) });
	const turn = router.handle("a", "hello", meta);
	await flush(); now = 20; router.sweep();
	assert.equal(session.disposed, false);
	assert.match(await router.handle("b", "busy", meta), /繁忙/);
	session.finish(); await turn; await flush();
	now = 40; router.sweep(); await flush();
	assert.equal(session.disposed, true); assert.equal(detached, 1); assert.equal(stopped, 1);
	await router.disposeAll();
});

test("LRU evicts idle session; factory failure does not poison next turn", async () => {
	const sessions: FakeSession[] = []; let fail = true;
	const router = new ChatRouter({ ttlMs: 100, maxActiveSessions: 1, timeoutMs: 1000,
		create: async (key) => {
			if (key === "fail" && fail) { fail = false; throw new Error("create failed"); }
			const session = new FakeSession(); sessions.push(session); return { session };
		} });
	await assert.rejects(router.handle("fail", "x", meta), /create failed/);
	const one = router.handle("a", "one", meta); await flush(); sessions[0].finish(); await one; await flush();
	const two = router.handle("fail", "retry", meta); await flush();
	assert.equal(sessions[0].disposed, true);
	sessions[1].finish(); assert.equal(await two, "answer:retry"); await router.disposeAll();
});

test("timeout aborts current turn without reusing previous answer", async () => {
	const session = new FakeSession();
	const router = new ChatRouter({ ttlMs: 100, maxActiveSessions: 1, timeoutMs: 25, create: async () => ({ session }) });
	const first = router.handle("a", "first", meta); await flush(); session.finish();
	assert.equal(await first, "answer:first");
	assert.match(await router.handle("a", "stuck", meta), /超时/);
	assert.equal(session.aborted, true); assert.equal(session.listeners.size, 0);
	await router.disposeAll();
});
