import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { createBotRuntime, createBotSession, openChatSessionManager, toolBreakerFor } from "../../src/agent/session.ts";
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

test("SDK session: 配置思考档位默认生效；customTools 包单轮熔断（装配级）", async (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-thinking-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const config = fakeConfig(dir);
	const echo: ToolDefinition = {
		name: "echo_once",
		label: "echo",
		description: "echo",
		parameters: { type: "object", properties: {} } as never,
		execute: async () => ({ content: [{ type: "text" as const, text: "ok" }], details: undefined }),
	} satisfies ToolDefinition;
	const runtime = await createBotRuntime(config, "test-key-no-network");

	// R1: 默认思考档位 medium（配置可调：off 也生效）。
	const medium = await createBotSession({ config, ...runtime, customTools: [echo] });
	try {
		assert.equal(medium.thinkingLevel, config.thinkingLevel); // fakeConfig 默认 medium
		// /thinking 的即时切换面：SDK 同步 setThinkingLevel + 能力钳制返回。
		medium.setThinkingLevel("off");
		assert.equal(medium.thinkingLevel, "off");
		medium.setThinkingLevel("medium");
		assert.equal(medium.thinkingLevel, "medium");

		// R2: 单轮同工具 20 次透传，第 21 次返回熔断引导；reset（新轮）后恢复。
		const tool = medium.agent.state.tools.find((tool) => tool.name === "echo_once")!;
		const execute = tool.execute as unknown as () => Promise<{ content: Array<{ type: string; text: string }> }>;
		const text = (r: { content: Array<{ type: string; text: string }> }) => r.content[0]?.text ?? "";
		for (let i = 0; i < config.toolCallLimit; i++) assert.equal(text(await execute()), "ok");
		assert.match(text(await execute()), /echo_once 本轮已调用 20 次/);
		assert.match(text(await execute()), /直接用文字回复/); // 熔断后继续调用仍拒绝
		toolBreakerFor(medium)!.reset(); // 新一轮：计数归零
		assert.equal(text(await execute()), "ok");
	} finally { await medium.dispose(); }

	const off = await createBotSession({ config: { ...config, thinkingLevel: "off" }, ...runtime });
	try { assert.equal(off.thinkingLevel, "off"); } finally { await off.dispose(); }
});
