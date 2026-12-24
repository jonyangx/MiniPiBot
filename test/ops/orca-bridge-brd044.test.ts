/**
 * BRD-044 桥侧行为测试：
 * - A2 句柄失效/重建事件记录：validateHandle 判亡写 handleLostAt（+连续失败计数）、重建成功复位
 *   handleRebuiltAt；`/orca status` 三态渲染——「自愈中（失效于 <ts>，重建窗口 ≤N 秒）」vs
 *   「未初始化（从未创建）」vs「就绪（自动保活）」；
 * - A3 /orca tasks 输出超限走 spillResult——桩含尾部预览 + 截断点标注 + 聊天续读指引，阈值内不变。
 */
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { readBridgeState, startOrcaBridge, type OrcaBridgeHandle, type OrcaCliRunner } from "../../src/ops/orca-bridge.ts";
import { renderOrcaStatus, runOrcaTasksQuery } from "../../src/ops/orca-status.ts";
import { fakeConfig } from "../helpers.ts";

function bridgeRunner(calls: string[][], terminals: () => Array<Record<string, unknown>>, onCreate: () => string): OrcaCliRunner {
	return async (args) => {
		calls.push([...args]);
		if (args[0] === "terminal" && args[1] === "list") return { ok: true, json: { result: { terminals: terminals() } } };
		if (args[0] === "terminal" && args[1] === "create") return { ok: true, json: { result: { terminal: { handle: onCreate() } } } };
		if (args[0] === "orchestration" && args[1] === "inbox") return { ok: true, json: { result: { messages: [] } } };
		if (args[0] === "orchestration" && args[1] === "worker-list") return { ok: true, json: { result: { workers: [] } } };
		if (args[0] === "orchestration" && args[1] === "task-list") return { ok: true, json: { result: { tasks: [] } } };
		return { ok: false, error: `unexpected: ${args.join(" ")}` };
	};
}

async function withBridge(seed: Record<string, unknown> | undefined, terminals: () => Array<Record<string, unknown>>, fn: (fx: { stateDir: string; bridge: OrcaBridgeHandle; calls: string[][] }) => Promise<void>): Promise<void> {
	const stateDir = await mkdtemp(path.join(tmpdir(), "mpb-orca-044-bridge-"));
	if (seed) await writeFile(path.join(stateDir, "orca-bridge.json"), JSON.stringify(seed), "utf8");
	try {
		const config = fakeConfig(stateDir);
		const calls: string[][] = [];
		let createCount = 0;
		const bridge = startOrcaBridge({
			config: { ...config, orca: { ...config.orca, bridgeEnabled: true } },
			push: async () => {},
			runner: bridgeRunner(calls, terminals, () => `term_new_${++createCount}`),
			pollMsOverride: 3_600_000,
		});
		assert.ok(bridge);
		try {
			await fn({ stateDir, bridge, calls });
		} finally {
			bridge.stop();
		}
	} finally {
		await rm(stateDir, { recursive: true, force: true });
	}
}

test("A2: 句柄失效→重建事件记录（handleLostAt/handleRebuiltAt/failStreak）；状态文件消毒与三态渲染", async () => {
	// ① 构造失效窗口：terminal list 不含活句柄 → 5 轮后 validateHandle 判亡并重建。
	await withBridge({ terminalHandle: "term_stale", seen: [], baselined: true }, () => [], async (fx) => {
		for (let i = 0; i < 5; i++) await fx.bridge.tickNow();
		const state = readBridgeState(fx.stateDir);
		assert.ok(state.handleLostAt, "句柄失效事件应落盘 handleLostAt");
		assert.equal(state.terminalHandle, "term_new_1", "判亡后立即重建（新句柄）");
		assert.ok(state.handleRebuiltAt, "重建成功应记 handleRebuiltAt");
		assert.equal(state.handleFailStreak, 0, "重建成功复位连续失败计数");
		const text = renderOrcaStatus({ ...fakeConfig(fx.stateDir), orca: { ...fakeConfig(fx.stateDir).orca, bridgeEnabled: true } });
		assert.match(text, /编排句柄：就绪（term_new_1（自动保活）/, "重建后恢复「就绪」");
		assert.doesNotMatch(text, /自愈中/, "就绪态不得显示自愈中");
	});
	// ② 自愈中渲染：handleLostAt 有、handleRebuiltAt 无 → 三态之一。
	const dir2 = await mkdtemp(path.join(tmpdir(), "mpb-orca-044-status-"));
	try {
		await writeFile(path.join(dir2, "orca-bridge.json"), JSON.stringify({
			terminalHandle: undefined, handleLostAt: "2026-12-24T06:00:00.000Z", handleFailStreak: 3, seen: [], baselined: true,
		}));
		const cfg = { ...fakeConfig(dir2), orca: { ...fakeConfig(dir2).orca, bridgeEnabled: true } };
		const text = renderOrcaStatus(cfg);
		assert.match(text, /编排句柄：自愈中（失效于 2026-12-24 06:00:00，重建窗口 ≤300 秒 · 连续失败 3/, "自愈中含失效时刻 + 预计窗口 + 连续失败计数");
		assert.match(text, /勿改配置/, "自愈中明示勿改配置");
		// ③ 未初始化（从未创建）：无句柄无失效事件。
		const dir3 = await mkdtemp(path.join(tmpdir(), "mpb-orca-044-status2-"));
		try {
			await writeFile(path.join(dir3, "orca-bridge.json"), JSON.stringify({ seen: [], baselined: true }));
			const cfg3 = { ...fakeConfig(dir3), orca: { ...fakeConfig(dir3).orca, bridgeEnabled: true } };
			assert.match(renderOrcaStatus(cfg3), /编排句柄：未初始化（从未创建/, "从未创建与自愈中区分");
			// ④ 桥未启用 → 未启用语义（健康行）；句柄行不显示自愈中。
			const cfg4 = { ...fakeConfig(dir3), orca: { ...fakeConfig(dir3).orca, bridgeEnabled: false } };
			const t4 = renderOrcaStatus(cfg4);
			assert.match(t4, /桥状态：未启动/, "未启用语义保留（不回归）");
			assert.doesNotMatch(t4, /自愈中/, "未启用不得显示自愈中");
		} finally {
			await rm(dir3, { recursive: true, force: true });
		}
	} finally {
		await rm(dir2, { recursive: true, force: true });
	}
});

test("A2: 状态文件消毒——非法 handleFailStreak 读侧归 undefined（不渲染出脏值）", async () => {
	const dir = await mkdtemp(path.join(tmpdir(), "mpb-orca-044-sanitize-"));
	try {
		await writeFile(path.join(dir, "orca-bridge.json"), JSON.stringify({
			terminalHandle: undefined, handleLostAt: "2026-12-24T06:00:00.000Z", handleRebuiltAt: 123, handleFailStreak: -5, seen: [], baselined: true,
		}));
		const state = readBridgeState(dir);
		assert.equal(state.handleFailStreak, undefined, "负数/非法计数消毒为 undefined");
		assert.equal(state.handleRebuiltAt, undefined, "非字符串类型非法值消毒为 undefined");
		assert.equal(state.handleLostAt, "2026-12-24T06:00:00.000Z", "合法值保留");
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("A3: /orca tasks 超限输出走 spillover 桩（尾部预览 + 截断标注 + 续读指引）；阈值内不变", async () => {
	const dir = await mkdtemp(path.join(tmpdir(), "mpb-orca-044-tasks-spill-"));
	try {
		// 脚本定位要求 <stateDir>/skills/orca/scripts/orca-tasks 存在（runner 注入后内容无关）。
		const scriptPath = path.join(dir, "skills", "orca", "scripts", "orca-tasks");
		await mkdir(path.dirname(scriptPath), { recursive: true });
		await writeFile(scriptPath, "#!/bin/sh\nexit 0\n");
		const config = fakeConfig(dir);
		// 超长 orca-tasks 输出（尾部行 = 关键数据）。
		const big = Array.from({ length: 300 }, (_, i) => `任务 ${i}：状态 running · spec ${"x".repeat(60)}${i}`).join("\n");
		assert.ok(big.length > 12_000);
		const r1 = await runOrcaTasksQuery(config, "running", async (_script, _args) => ({ stdout: big, stderr: "" }));
		assert.match(r1, /结果超长已落盘/, "超限明示已落盘");
		assert.match(r1, /尾部预览/, "桩含尾部预览");
		assert.ok(r1.includes("任务 299"), "尾部行在桩预览中可见（不再丢失）");
		assert.match(r1, /超内联上限 12000/, "截断点标注");
		assert.match(r1, /\/orca tasks --run <id> --full/, "聊天会话续读指引");
		// 阈值内输出原样返回（与现状一致）。
		const small = "任务 1：状态 running\n任务 2：状态 running";
		const r2 = await runOrcaTasksQuery(config, "running", async (_script, _args) => ({ stdout: small, stderr: "" }));
		assert.equal(r2, small, "阈值内逐字节一致");
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});
