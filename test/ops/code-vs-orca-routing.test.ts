import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { channelTag } from "../../src/chat/ui.ts";
import { appendOrcaLockHint, buildCodingRoutingRules, CODING_ROUTING_RULES } from "../../src/chat/coding-agent.ts";
import { renderClarifyCard } from "../../src/chat/clarify-cards.ts";
import { defaultCommands, type CommandContext } from "../../src/chat/commands.ts";
import {
	describeDualClaudeEnv,
	orcaStatusLine,
	parseOrcaTasksArgs,
	renderOrcaHelp,
	renderOrcaStatus,
	renderOrcaTrackedSection,
	runOrcaTasksQuery,
} from "../../src/ops/orca-status.ts";
import { claudeSdkDoctorChecks } from "../../src/ops/doctor-claude.ts";
import { createOrcaExecTool } from "../../tools/orca-cli.ts";
import { fakeConfig } from "../helpers.ts";

function fakeCmdCtx(overrides: Partial<CommandContext> = {}): CommandContext {
	return {
		key: "bot:u:admin",
		isGroup: false,
		session: { sessionManager: { getSessionId: () => "s1" } } as never,
		getSelectedModel: () => undefined,
		setSelectedModel: () => {},
		currentModel: () => undefined,
		switchModel: async () => {},
		...overrides,
	};
}

test("BRD-039 R2: channelTag 生成英文紧凑徽章", () => {
	assert.equal(channelTag("pi"), "[local:pi]");
	assert.equal(channelTag("claude"), "[local:claude]");
	assert.equal(channelTag("claude", "spec"), "[local:claude:spec]");
	assert.equal(channelTag("local:agy"), "[local:agy]");
	assert.equal(channelTag("orca"), "[orca]");
	assert.equal(channelTag("orca", "ctx_1234567890abcdef"), "[orca:ctx_12345678]");
	assert.equal(channelTag("orca:ctx_abcdef123456"), "[orca:ctx_abcdef12]");
	assert.equal(channelTag("orca", "ctx]bad\nline"), "[orca:ctxbadline]");
});

test("BRD-039 R1: buildCodingRoutingRules 随 Orca 可用性动态切换", () => {
	assert.equal(buildCodingRoutingRules({ orcaAvailable: false }), CODING_ROUTING_RULES);
	assert.doesNotMatch(buildCodingRoutingRules({ orcaAvailable: false }), /orca_exec/);

	const both = buildCodingRoutingRules({ orcaAvailable: true });
	assert.match(both, /\[local:pi\]/);
	assert.match(both, /\[local:claude\]/);
	assert.match(both, /\[orca\]/);
	assert.match(both, /2 选 1/);
	assert.match(both, /不得静默二选一/);
});

test("BRD-039 R2: renderClarifyCard 携带 [local:claude] 通道徽章", () => {
	const card = renderClarifyCard({
		id: "abcdef12-3456-7890",
		question: "选哪种方案？",
		choices: ["方案 A", "方案 B"],
		expiresAt: Date.now() + 5 * 60_000,
	});
	assert.match(card, /\[local:claude\] 编码任务问题 · abcdef12/);
});

test("BRD-039 R2: orca_exec 审批卡理由带 [orca] 前缀且 promptGuidelines 互指边界", async () => {
	let capturedWhy = "";
	const stateDir = await mkdtemp(path.join(tmpdir(), "mpb-brd039-orca-"));
	try {
		const config = fakeConfig(stateDir);
		const tool = createOrcaExecTool({
			config: { ...config, orca: { ...config.orca, bridgeTerminalHandle: "term_test1234" } },
			approval: async (_cmd, why) => { capturedWhy = why; return "pending #1"; },
		});
		assert.ok(tool.promptGuidelines?.some((g) => g.includes("[orca]") && g.includes("[local:pi]") && g.includes("2 选 1")));
		await tool.execute("c1", { args: ["orchestration", "run-create", "--objective", "test"] }, undefined, undefined, undefined as never);
		assert.match(capturedWhy, /^\[orca\] /);
	} finally {
		await rm(stateDir, { recursive: true, force: true });
	}
});

test("BRD-039 R3 + R4: /orca 命令权限门禁、help/status/tasks 与 /code 帮助分流行", async () => {
	const cmds = defaultCommands();
	const orcaCmd = cmds.find((c) => c.matches("/orca status"));
	const codeCmd = cmds.find((c) => c.matches("/code"));
	assert.ok(orcaCmd && codeCmd);

	// 群聊与无权限会话拒绝
	assert.match(await orcaCmd.execute(fakeCmdCtx({ isGroup: true }), "/orca status"), /仅在管理员单聊/);
	assert.match(await orcaCmd.execute(fakeCmdCtx({ orca: undefined }), "/orca status"), /仅在管理员单聊/);

	// 管理员单聊直答
	const orcaAccess = {
		bridgeEnabled: true,
		help: () => renderOrcaHelp(),
		status: () => "ok-status",
		tasks: async (arg: string) => `tasks:${arg}`,
	};
	assert.match(await orcaCmd.execute(fakeCmdCtx({ orca: orcaAccess }), "/orca"), /\[orca\]/);
	assert.equal(await orcaCmd.execute(fakeCmdCtx({ orca: orcaAccess }), "/orca status"), "ok-status");
	assert.equal(await orcaCmd.execute(fakeCmdCtx({ orca: orcaAccess }), "/orca tasks running"), "tasks:running");
	assert.match(await orcaCmd.execute(fakeCmdCtx({ orca: orcaAccess }), "/orca start foo"), /未知子命令/);

	const fakeWorkspace = { root: () => "/tmp", run: async <T>(fn: (r: string) => Promise<T>) => fn("/tmp"), select: () => "", status: () => "" } as never;

	// /code 无参帮助含 /orca 分流与英文徽章
	const codeHelp = await codeCmd.execute(fakeCmdCtx({
		coding: {
			workspace: fakeWorkspace,
			executeExternal: async () => "ext-out",
		},
	}), "/code");
	assert.match(codeHelp, /\[local:pi\]/);
	assert.match(codeHelp, /\[local:claude:spec\]/);
	assert.match(codeHelp, /\/orca/);

	// /code 外部引擎结果带 [local:claude] 徽章
	const extOut = await codeCmd.execute(fakeCmdCtx({
		coding: {
			workspace: fakeWorkspace,
			executeExternal: async () => "done",
		},
	}), "/code --engine claude fix bug");
	assert.match(extOut, /\[local:claude\]/);

	// /code 锁忙报错保留核心子串并附加 Orca 并行引导
	const busyOut = await codeCmd.execute(fakeCmdCtx({
		orca: orcaAccess,
		coding: {
			workspace: fakeWorkspace,
			executeExternal: async () => { throw new Error("工作区已有任务运行，请稍后重试。"); },
		},
	}), "/code --engine claude fix bug");
	assert.match(busyOut, /工作区已有任务运行/);
	assert.match(busyOut, /\[orca\] 隔离 worktree 并行/);
});

test("BRD-039 R5: appendOrcaLockHint 保留核心子串且仅启用态附加提示", () => {
	const raw = "工作区已有任务运行，请稍后重试。";
	assert.equal(appendOrcaLockHint(raw, false), raw);
	const hinted = appendOrcaLockHint(raw, true);
	assert.ok(hinted.includes("工作区已有任务运行"));
	assert.match(hinted, /\[orca\]/);
	assert.equal(appendOrcaLockHint("其他错误", true), "其他错误");
});

test("BRD-039 R4 + R6: orcaStatusLine / renderOrcaTrackedSection / renderOrcaStatus / doctor", async () => {
	const stateDir = await mkdtemp(path.join(tmpdir(), "mpb-brd039-status-"));
	try {
		const base = fakeConfig(stateDir);
		assert.equal(orcaStatusLine(base), undefined, "bridge 关闭时 /status 不占行");
		assert.equal(renderOrcaTrackedSection(base), undefined);

		await writeFile(path.join(stateDir, "orca-bridge.json"), JSON.stringify({
			terminalHandle: "term_live",
			seen: [],
			baselined: true,
			lastMutationAt: "2026-12-21T05:00:00.000Z",
			tracked: [{
				dispatchId: "ctx_abcdef123456",
				title: "并行实现导出功能",
				registeredAt: new Date(Date.now() - 5 * 60_000).toISOString(),
				lastEventAt: new Date().toISOString(),
			}],
		}));
		const enabled = { ...base, orca: { ...base.orca, bridgeEnabled: true } };
		assert.match(orcaStatusLine(enabled) ?? "", /\[orca\] 桥已启用.*跟踪 1/);
		const section = renderOrcaTrackedSection(enabled) ?? "";
		assert.match(section, /\[orca\] 后台在途任务（1 个/);
		assert.match(section, /并行实现导出功能/);

		const statusText = renderOrcaStatus(enabled);
		assert.match(statusText, /双 Claude 环境差异/);
		assert.match(statusText, /\[local:claude\]/);
		assert.match(statusText, /\[orca\]/);

		const envLines = describeDualClaudeEnv(stateDir, () => false);
		assert.equal(envLines.length, 2);
		assert.match(envLines[0]!, /acceptEdits/);
		assert.match(envLines[1]!, /bypassPermissions/);

		// doctor 检查项：未开桥不报，开桥报 dual-claude-env
		const ctx = {
			env: {}, platform: "darwin" as const, nodeVersion: "24.0.0", now: new Date(),
			pidAlive: () => false, exists: () => false, statfs: () => ({ bsize: 1, bavail: 1 }),
			readText: () => "", systemdActive: () => null, modelProbe: async () => ({ provider: "anthropic", id: "claude" }),
		};
		assert.ok(!claudeSdkDoctorChecks(base, ctx).some((c) => c.id === "dual-claude-env"));
		assert.ok(claudeSdkDoctorChecks(enabled, ctx).some((c) => c.id === "dual-claude-env"));
	} finally {
		await rm(stateDir, { recursive: true, force: true });
	}
});

test("BRD-039 R3: parseOrcaTasksArgs 严格白名单校验与 runOrcaTasksQuery 注入 ORCA_USER_DATA_PATH", async () => {
	assert.deepEqual(parseOrcaTasksArgs("running --date TODAY --full --full"), {
		ok: true,
		args: ["--status", "running", "--date", "today", "--full"],
	});
	assert.equal(parseOrcaTasksArgs("running --status done").ok, false);
	assert.equal(parseOrcaTasksArgs("--status -h").ok, false);
	assert.equal(parseOrcaTasksArgs("--rm-rf").ok, false);
	assert.equal(parseOrcaTasksArgs("--date not-a-date").ok, false);
	assert.equal(parseOrcaTasksArgs("--run bad_id").ok, false);

	const stateDir = await mkdtemp(path.join(tmpdir(), "mpb-brd039-tasks-"));
	try {
		const scriptDir = path.join(stateDir, "skills", "orca", "scripts");
		await mkdir(scriptDir, { recursive: true });
		await writeFile(path.join(scriptDir, "orca-tasks"), "#!/usr/bin/env python3\n");
		const config = { ...fakeConfig(stateDir), orca: { ...fakeConfig(stateDir).orca, userDataPath: "/tmp/orca-profile" } };
		let seenEnv = "";
		let seenArgs: string[] = [];
		const out = await runOrcaTasksQuery(config, "done --full", async (_script, args, env) => {
			seenEnv = env.ORCA_USER_DATA_PATH ?? "";
			seenArgs = args;
			return { stdout: "1 done task", stderr: "" };
		});
		assert.equal(seenEnv, "/tmp/orca-profile");
		assert.deepEqual(seenArgs, ["--status", "done", "--full"]);
		assert.equal(out, "1 done task");
	} finally {
		await rm(stateDir, { recursive: true, force: true });
	}
});


test("BRD-043 R8②: orca_exec promptGuidelines 含「状态先查」纪律原文（提示层规则钉死）", async () => {
	const stateDir = await mkdtemp(path.join(tmpdir(), "mpb-brd043-stq-"));
	try {
		const tool = createOrcaExecTool({ config: fakeConfig(stateDir) });
		const guidelines = tool.promptGuidelines ?? [];
		assert.ok(
			guidelines.some((g) => g.includes("【状态先查纪律】") && g.includes("禁止凭会话记忆") && g.includes("worker-list")),
			`promptGuidelines 应含「状态先查」纪律原文: ${JSON.stringify(guidelines)}`,
		);
	} finally {
		await rm(stateDir, { recursive: true, force: true });
	}
});

test("BRD-043 R7①: /orca status 与 tasks 渲染前等待 readSync（读时对账接线）", async () => {
	const cmds = defaultCommands();
	const orcaCmd = cmds.find((c) => c.matches("/orca status"))!;
	const syncOrder: string[] = [];
	const orcaAccess = {
		bridgeEnabled: true,
		help: () => renderOrcaHelp(),
		status: () => { syncOrder.push("render-status"); return "ok-status"; },
		tasks: async (arg: string) => { syncOrder.push(`render-tasks:${arg}`); return `tasks:${arg}`; },
		readSync: async () => { syncOrder.push("readSync"); },
	};
	await orcaCmd.execute(fakeCmdCtx({ orca: orcaAccess }), "/orca status");
	assert.deepEqual(syncOrder, ["readSync", "render-status"], "status 渲染前先 readSync");
	syncOrder.length = 0;
	await orcaCmd.execute(fakeCmdCtx({ orca: orcaAccess }), "/orca tasks running");
	assert.deepEqual(syncOrder, ["readSync", "render-tasks:running"], "tasks 渲染前先 readSync");
	// 未注入 readSync：直接渲染（现状兼容）。
	syncOrder.length = 0;
	const bare = { ...orcaAccess, readSync: undefined };
	await orcaCmd.execute(fakeCmdCtx({ orca: bare }), "/orca status");
	assert.deepEqual(syncOrder, ["render-status"], "未注入 readSync 时直接渲染");
});
