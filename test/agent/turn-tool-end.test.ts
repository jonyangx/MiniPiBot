import assert from "node:assert/strict";
import { test } from "node:test";
import { createTimeoutPause, runTurn, type TurnSession } from "../../src/agent/session.ts";

/**
 * BRD-019 R5：runTurn 转发 tool_execution_end → opts.onToolEnd。
 * fake TurnSession：subscribe 缓存 handler，prompt() 期间回放事件序列。
 */

function fakeSession(events: unknown[]): TurnSession {
	const handlers = new Set<(event: unknown) => void>();
	return {
		subscribe: (h: (event: unknown) => void) => {
			handlers.add(h);
			return () => handlers.delete(h);
		},
		prompt: async () => {
			for (const e of events) for (const h of handlers) h(e);
		},
		abort: async () => {},
		waitForIdle: async () => {},
		dispose: () => {},
		messages: () => [],
		getContextUsage: () => ({ tokens: 0, contextWindow: 0 }),
		sessionManager: {} as TurnSession["sessionManager"],
	} as unknown as TurnSession;
}

test("runTurn 转发 tool_execution_end（isError 双分支），并照常回放 start 事件给进度层", async () => {
	const ends: Array<[string, boolean]> = [];
	const starts: string[] = [];
	const session = fakeSession([
		{ type: "tool_execution_start", toolName: "bash" },
		{ type: "tool_execution_end", toolName: "bash", isError: false, durationMs: 12 },
		{ type: "tool_execution_end", toolName: "memory_write", isError: true },
		{ type: "message_end", message: { role: "assistant", content: "done" } },
	]);
	const result = await runTurn(session, "hi", {
		onToolEnd: (name, isErr) => ends.push([name, isErr]),
		onProgress: (hint) => starts.push(hint),
	});
	assert.deepEqual(ends, [["bash", false], ["memory_write", true]]);
	assert.ok(starts.length >= 1, "start 事件仍进进度层");
	assert.equal(result.text, "done");
});

test("runTurn 未注入 onToolEnd 时 end 事件不产生副作用（IM 气泡路径零变化，D5）", async () => {
	const session = fakeSession([
		{ type: "tool_execution_end", toolName: "bash", isError: false },
		{ type: "message_end", message: { role: "assistant", content: "ok" } },
	]);
	const result = await runTurn(session, "hi");
	assert.equal(result.text, "ok");
});

test("第二次审批暂停后按剩余运行时间恢复超时", async (t) => {
	t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 0 });
	t.mock.method(performance, "now", () => Date.now());
	const pause = createTimeoutPause();
	const session = fakeSession([]);
	let aborted = false;
	session.abort = async () => { aborted = true; };
	session.prompt = async () => {
		pause.pause();
		t.mock.timers.tick(100);
		pause.resume();
		t.mock.timers.tick(20);
		pause.pause();
		t.mock.timers.tick(100);
		pause.resume();
		t.mock.timers.tick(39);
		assert.equal(aborted, false);
		t.mock.timers.tick(1);
	};
	const result = await runTurn(session, "审批测试", { timeoutMs: 60, timeoutPause: pause });
	assert.equal(result.timedOut, true);
	assert.equal(aborted, true);
});
