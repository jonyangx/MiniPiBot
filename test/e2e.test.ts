/**
 * e2e 装配验证：真实 createBotRuntime/createBotSession（真 SDK 装配），不调用真实模型。
 * 与 memory.test.ts（库接缝）、bash.test.ts（工具单测）互补：这里验证**装配产物**——
 * 工具确实注入会话、系统提示确实带记忆快照、白名单在真会话工具上生效。
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createBotRuntime, createBotSession } from "../src/agent/session.ts";
import { createBashTool } from "../src/tools/bash.ts";
import { createMemoryScope } from "../src/memory.ts";
import { ChatRouter } from "../src/router.ts";
import { fakeConfig } from "./helpers.ts";

test("e2e: 单聊装配注入 memory_* 与白名单 bash；群聊（无 memory）只注入 bash", async (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-e2e-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const config = fakeConfig(dir);
	const runtime = await createBotRuntime(config, "test-key-no-network");

	const memory = await createMemoryScope(config, runtime.modelRuntime, "bot:u:e2e");
	t.after(() => memory.shutdown());
	const bash = createBashTool({ allowlist: config.bashAllowlist, cwd: dir });

	const single = await createBotSession({ config, ...runtime, customTools: [bash], memory });
	try {
		const names = single.getActiveToolNames();
		assert.ok(names.some((n) => n.startsWith("memory_")), `单聊应有 memory_*: ${names}`);
		assert.ok(names.includes("run_whitelisted_command"), `单聊应有白名单 bash: ${names}`);
		for (const builtin of ["read", "bash", "edit", "write"]) {
			assert.ok(!names.includes(builtin), `内建 ${builtin} 不应暴露: ${names}`);
		}
	} finally {
		await single.dispose();
	}

	const group = await createBotSession({ config, ...runtime }); // 群聊：无 memory、无 bash
	try {
		assert.deepEqual(group.getActiveToolNames(), [], "群聊应无任何工具");
	} finally {
		await group.dispose();
	}
});

test("e2e: 系统提示含记忆快照（写后刷新）；无 memory 时不注入", async (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-e2e-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const config = fakeConfig(dir);
	const runtime = await createBotRuntime(config, "test-key-no-network");
	const memory = await createMemoryScope(config, runtime.modelRuntime, "bot:u:e2e2");
	t.after(() => memory.shutdown());
	const add = memory.tools.find((tool) => tool.name === "memory_add")!;
	await (add.execute as unknown as (id: string, params: unknown) => Promise<unknown>)("id", {
		target: "memory",
		content: "e2e-memory-marker",
	});

	const withMemory = await createBotSession({ config, ...runtime, memory });
	try {
		assert.match(
			withMemory.systemPrompt ?? "",
			/e2e-memory-marker/,
			"系统提示应含记忆快照",
		);
	} finally {
		await withMemory.dispose();
	}

	const noMemory = await createBotSession({ config, ...runtime });
	try {
		assert.ok(!(noMemory.systemPrompt ?? "").includes("e2e-memory-marker"));
	} finally {
		await noMemory.dispose();
	}
});

test("e2e: 白名单 bash 在真会话工具上生效（放行 echo、拒绝任意命令）", async (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-e2e-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const config = fakeConfig(dir);
	config.bashAllowlist = ["echo *"];
	const runtime = await createBotRuntime(config, "test-key-no-network");
	const session = await createBotSession({
		config, ...runtime,
		customTools: [createBashTool({ allowlist: config.bashAllowlist, cwd: dir })],
	});
	try {
		const tool = session.agent.state.tools.find((tool) => tool.name === "run_whitelisted_command")!;
		const execute = tool.execute as unknown as (
			id: string,
			params: { command: string },
		) => Promise<{ content: Array<{ type: string; text: string }>; isError?: boolean }>;

		const ok = await execute("id", { command: "echo hello-e2e" });
		assert.match(JSON.stringify(ok), /hello-e2e/);

		const denied = await execute("id", { command: "rm -rf /tmp/x" });
		assert.match(
			JSON.stringify(denied),
			/allowlist|白名单/i,
			`任意命令应被拒: ${JSON.stringify(denied)}`,
		);
	} finally {
		await session.dispose();
	}
});

test("e2e: 命令注册表在真实装配上直答 /models（真实会话、不经 LLM）", async (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-e2e-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const config = fakeConfig(dir);
	const runtime = await createBotRuntime(config, "test-key-no-network");
	const session = await createBotSession({ config, ...runtime });
	t.after(() => session.dispose());
	// 默认注册表（modelCommands）+ 真实 SDK 会话走完整 router 路径；
	// 若误走 LLM 轮，test-key 无网络只会得到错误文案而非模型列表——本断言因此同时验证"直答"。
	const router = new ChatRouter({
		ttlMs: 100, maxActiveSessions: 1, timeoutMs: 1000,
		modelRuntime: runtime.modelRuntime,
		configuredModels: () => [{ provider: runtime.model.provider, id: runtime.model.id }],
		create: async () => ({ session }),
	});
	t.after(() => router.disposeAll());
	const list = await router.handle("bot:u:e2e", "/models", { isGroup: false, fromUserid: "e2e" });
	assert.match(list, /已配置模型/, `/models 应由注册表直答: ${list}`);
	assert.match(list, new RegExp(`${runtime.model.provider}/${runtime.model.id}`));
	assert.match(await router.handle("bot:u:e2e", "/model no-such/xx", { isGroup: false, fromUserid: "e2e" }), /不在 minipibot 配置列表/);
});
