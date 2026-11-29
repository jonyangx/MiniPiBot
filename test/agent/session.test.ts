import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createBotRuntime, createBotSession, openChatSessionManager } from "../../src/agent/session.ts";
import { sanitizeId } from "../../src/config/config.ts";
import { createBashTool } from "../../tools/bash.ts";
import { fakeConfig } from "../helpers.ts";

test("SDK session resumes real timestamp transcripts and rotates on reopening", async (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-session-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const config = fakeConfig(dir);
	const first = await openChatSessionManager(config, "bot:u:a");
	first.appendMessage({ role: "user", content: "persisted-context", timestamp: Date.now() });
	// SDK defers file writes until an assistant message exists.
	first.appendMessage({ role: "assistant", content: [{ type: "text", text: "ok" }],
		api: "anthropic-messages", provider: "anthropic", model: "test", stopReason: "stop",
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, timestamp: Date.now() });
	const file = first.getSessionFile()!;
	assert.ok(statSync(file).size > 0);
	const reopened = await openChatSessionManager(config, "bot:u:a");
	assert.equal(reopened.getSessionFile(), file);
	assert.ok(JSON.stringify(reopened.buildSessionContext()).includes("persisted-context"));
	config.sessionMaxBytes = 1;
	const rotated = await openChatSessionManager(config, "bot:u:a");
	assert.notEqual(rotated.getSessionFile(), file);
	assert.deepEqual(readdirSync(path.dirname(file)), ["chat.old"]);
	assert.notEqual(sanitizeId("bot:u:a"), sanitizeId("bot_u_a"));
	assert.notEqual(sanitizeId("x".repeat(100) + "a"), sanitizeId("x".repeat(100) + "b"));
});

test("native external model example loads and invalid JSON fails startup", async (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-models-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const config = fakeConfig(dir);
	config.modelProvider = "ollama";
	config.modelId = "qwen2.5-coder:7b";
	copyFileSync(new URL("../../deploy/models.example.json", import.meta.url), config.modelsJsonPath);
	const runtime = await createBotRuntime(config);
	assert.equal(runtime.model.provider, "ollama");
	assert.equal(runtime.model.id, config.modelId);
	assert.equal(runtime.model.baseUrl, "http://localhost:11434/v1");
	writeFileSync(config.modelsJsonPath, "{broken");
	await assert.rejects(createBotRuntime(config), /model catalog error/);
});

test("SDK assembly keeps custom tool and excludes builtins; default session stays in memory", async (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-sdk-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const config = fakeConfig(dir);
	// 缺省 modelsPath 会读全局配置；用独立假全局目录，绝不触碰真实 ~/.pi。
	const globalDir = path.join(dir, "fake-global");
	mkdirSync(globalDir);
	writeFileSync(path.join(globalDir, "models.json"), "{invalid-global-config");
	const previousGlobal = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = globalDir;
	t.after(() => {
		if (previousGlobal === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previousGlobal;
	});
	const runtime = await createBotRuntime(config, "test-key-no-network");
	const session = await createBotSession({ config, ...runtime, customTools: [createBashTool({ allowlist: ["uptime"] })] });
	try {
		assert.deepEqual(session.getActiveToolNames(), ["run_whitelisted_command"]);
		assert.equal(session.sessionManager.getSessionFile(), undefined);
	} finally { await session.dispose(); }
});
