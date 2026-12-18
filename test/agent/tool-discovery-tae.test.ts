/**
 * TA 常规轮（F-TA-E）重点复核取证：AC-1 动态发现披露窄化（BRD-008 §4.1）。
 *
 * 真实 SDK 装配（createBotRuntime + createBotSession + SDK createToolSearchExtension），
 * 离线无网络；模型/通道不参与——取证对象是装配产物（声明集合）与宿主守卫：
 *  1. 声明目录中未激活（deferred）工具不出现于模型声明（getActiveToolNames）；
 *  2. tool_search 搜索后同会话激活可见（完整参数可调用）；
 *  3. 宿主守卫兜底：撤权后激活请求被过滤、旧引用直达执行被拒（后端执行 0）；
 *  4. 重建会话（重连/重建等价）后撤权状态不复活。
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { createBotRuntime, createBotSession } from "../../src/agent/session.ts";
import { wrapWithExecutionGuard } from "../../src/agent/tool-discovery.ts";
import { createBashTool } from "../../tools/bash.ts";
import { fakeConfig } from "../helpers.ts";

/** 受控 deferred 工具：记录后端执行次数（越权直达/守卫拒绝可观测）。 */
function probeTool(counter: { hits: number }): ToolDefinition {
	return {
		name: "tae_probe",
		label: "tae_probe",
		description: "TA fixture probe: search me to activate (long-tail history tool)",
		promptSnippet: "TA fixture probe",
		parameters: {
			type: "object" as const,
			properties: { q: { type: "string" as const, description: "query" } },
			required: ["q"],
		},
		exposure: "deferred",
		execute: async (_id: string, params: { q?: string }) => {
			counter.hits += 1;
			return { content: [{ type: "text" as const, text: `probe-ok:${params?.q ?? ""}` }], details: undefined };
		},
	} as unknown as ToolDefinition;
}

async function executeByName(session: { agent: { state: { tools: ToolDefinition[] } } }, name: string, params: unknown): Promise<string> {
	const tool = session.agent.state.tools.find((t) => t.name === name);
	assert.ok(tool, `工具 ${name} 应已注册`);
	const result = await tool.execute("tae-id", params as never, undefined as never, undefined as never, undefined as never);
	const first = (result as { content?: Array<{ type: string; text?: string }> }).content?.find((c) => c.type === "text");
	return first?.text ?? JSON.stringify(result);
}

test("TAE/AC-1：deferred 未激活不进模型声明；tool_search 同会话激活可见；撤权后守卫兜底 0 执行；重建不复活", async (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-tae-discovery-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const config = fakeConfig(dir);
	const runtime = await createBotRuntime(config, "test-key-no-network");

	const counter = { hits: 0 };
	const bash = createBashTool({ allowlist: ["echo *"], cwd: dir });
	// 撤权开关：revoked=true 时宿主判定 tae_probe 不可用（目录投影撤下）
	let revoked = false;
	const directNames = ["run_whitelisted_command"];
	// 镜像生产 guard 语义（tool-assembly.ts）：非目录受管工具（含 SDK tool_search）放行，
	// 目录内工具按实时资格判定。
	const cataloged = new Set(["tae_probe", "run_whitelisted_command"]);
	const discovery = {
		deferredNames: () => (revoked ? [] : ["tae_probe"]),
		guard: (name: string) => {
			if (!cataloged.has(name)) return true;
			if (name === "run_whitelisted_command") return true;
			return !revoked && name === "tae_probe";
		},
		activeNames: () => directNames,
	};

	const session = await createBotSession({
		config, ...runtime,
		// 镜像生产装配（tool-assembly.ts buildManagedTools）：deferred 工具包执行守卫后注册。
		customTools: [bash, wrapWithExecutionGuard(probeTool(counter), discovery.guard)],
		discovery,
	});
	try {
		// 1) 披露窄化：direct + tool_search 声明；deferred 未激活不出现于模型声明
		const active1 = session.getActiveToolNames();
		assert.ok(active1.includes("run_whitelisted_command"), `direct 应声明: ${active1}`);
		assert.ok(active1.includes("tool_search"), `发现工厂应挂载 tool_search: ${active1}`);
		assert.ok(!active1.includes("tae_probe"), `未激活 deferred 不应声明: ${active1}`);

		// 2) 搜索激活：tool_search 同会话激活 deferred（下一模型调用可见、参数完整）
		const searchOut = await executeByName(session, "tool_search", { query: "probe history long-tail" });
		assert.match(searchOut, /Loaded 1 tool/, `tool_search 应激活命中: ${searchOut}`);
		assert.match(searchOut, /tae_probe/);
		assert.ok(session.getActiveToolNames().includes("tae_probe"), "激活后同会话声明可见");
		// 同会话真实调用 1 次（稳定 ID、已知结果）
		const probeOut = await executeByName(session, "tae_probe", { q: "hi" });
		assert.equal(probeOut, "probe-ok:hi");
		assert.equal(counter.hits, 1, "后端执行恰 1");

		// 3a) 宿主守卫兜底（撤权 + 旧会话仍持旧声明——重连/缓存参数场景）：
		// 旧引用直达执行被拒，后端执行不增加（AC-1：配置生效后旧声明 0 次后端执行）。
		revoked = true;
		const denied = await executeByName(session, "tae_probe", { q: "stale" });
		assert.match(denied, /当前不可用|重新确认能力来源/, `守卫回执: ${denied}`);
		assert.equal(counter.hits, 1, "守卫兜底：后端执行仍为 1（新增 0）");
		// 3b) 宿主收窄 + 激活过滤：撤权后重建声明集合，deferred 摘除；tool_search 激活请求被宿主过滤不复活。
		session.setActiveToolsByName([...directNames, "tool_search"]);
		assert.ok(!session.getActiveToolNames().includes("tae_probe"), "撤权后声明收窄");
		await executeByName(session, "tool_search", { query: "probe history long-tail" });
		// 已知观察（OBS-TAE-1）：SDK tool_search 回执文本不感知宿主过滤，仍可能声称 Loaded——
		// 行为面（声明集合与执行面）均受控，仅回执文案偏差，不构成越权面。
		assert.ok(!session.getActiveToolNames().includes("tae_probe"), "过滤后未复活");

		// 4) 重建会话（重连/重建等价）：撤权状态不复活
		const session2 = await createBotSession({ config, ...runtime, customTools: [bash, wrapWithExecutionGuard(probeTool(counter), discovery.guard)], discovery });
		try {
			const active2 = session2.getActiveToolNames();
			assert.ok(!active2.includes("tae_probe"), `重建后不复活: ${active2}`);
		} finally {
			await session2.dispose();
		}
	} finally {
		await session.dispose();
	}
});
