import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { runAskCore, type AskOutcome } from "../../src/cli/commands/chat.ts";
import { fakeConfig } from "../helpers.ts";

interface FactoryCall {
	inMemory: boolean;
	withTools: boolean;
	sessionName?: string;
}

function makeConfig(t: TestContext) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mpb-ask-"));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	return fakeConfig(dir);
}

test("runAskCore: normal turn uses inMemory=true, withTools=false when noTools=true and disposes once", async (t) => {
	const config = makeConfig(t);
	const expected: AskOutcome = { answer: "pong", model: "anthropic/claude-haiku-4-5", durationMs: 42 };
	const factoryCalls: FactoryCall[] = [];
	const runPrompts: string[] = [];
	let disposeCount = 0;

	const outcome = await runAskCore(config, {
		prompt: "ping",
		noTools: true,
		sessionFactory: async (o) => {
			factoryCalls.push(o);
			return {
				run: async (text) => {
					runPrompts.push(text);
					return expected;
				},
				dispose: async () => {
					disposeCount += 1;
				},
			};
		},
	});

	assert.deepEqual(outcome, expected);
	assert.equal(factoryCalls.length, 1);
	assert.deepEqual(factoryCalls[0], { inMemory: true, withTools: false, sessionName: undefined });
	assert.deepEqual(runPrompts, ["ping"]);
	assert.equal(disposeCount, 1);
});

test("runAskCore: noTools=false passes withTools=true", async (t) => {
	const config = makeConfig(t);
	const factoryCalls: FactoryCall[] = [];
	let disposeCount = 0;

	await runAskCore(config, {
		prompt: "check uptime",
		noTools: false,
		sessionFactory: async (o) => {
			factoryCalls.push(o);
			return {
				run: async () => ({ answer: "up", model: "anthropic/claude-haiku-4-5", durationMs: 10 }),
				dispose: async () => { disposeCount += 1; },
			};
		},
	});

	assert.equal(factoryCalls.length, 1);
	assert.equal(factoryCalls[0]!.withTools, true);
	assert.equal(factoryCalls[0]!.inMemory, true);
	assert.equal(disposeCount, 1);
});

test("runAskCore: sessionName sets inMemory=false and forwards sessionName", async (t) => {
	const config = makeConfig(t);
	const factoryCalls: FactoryCall[] = [];
	let disposeCount = 0;

	await runAskCore(config, {
		prompt: "continue",
		noTools: true,
		sessionName: "s1",
		sessionFactory: async (o) => {
			factoryCalls.push(o);
			return {
				run: async () => ({ answer: "ok", model: "anthropic/claude-haiku-4-5", durationMs: 5 }),
				dispose: async () => { disposeCount += 1; },
			};
		},
	});

	assert.equal(factoryCalls.length, 1);
	assert.equal(factoryCalls[0]!.inMemory, false);
	assert.equal(factoryCalls[0]!.sessionName, "s1");
	assert.equal(disposeCount, 1);
});

test("runAskCore: rejects empty or whitespace-only prompt without calling factory", async (t) => {
	const config = makeConfig(t);
	let factoryCalled = false;
	const sessionFactory = async () => {
		factoryCalled = true;
		return {
			run: async () => ({ answer: "", model: "m", durationMs: 0 }),
			dispose: async () => {},
		};
	};

	await assert.rejects(() => runAskCore(config, { prompt: "", noTools: true, sessionFactory }));
	await assert.rejects(() => runAskCore(config, { prompt: "   \t\n  ", noTools: true, sessionFactory }));
	assert.equal(factoryCalled, false);
});

test("runAskCore: disposes session and rethrows when run throws", async (t) => {
	const config = makeConfig(t);
	let disposeCount = 0;

	await assert.rejects(
		() => runAskCore(config, {
			prompt: "fail please",
			noTools: true,
			sessionFactory: async () => ({
				run: async () => { throw new Error("boom"); },
				dispose: async () => { disposeCount += 1; },
			}),
		}),
		/boom/,
	);

	assert.equal(disposeCount, 1);
});
