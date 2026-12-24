/**
 * BRD-043 行为级测试（tools/orca-cli.ts 增量）：
 * - R2 僵死 worker 一键清理（检测拒绝在途态 / 宏卡序列 / 步骤执行与复验回执）；
 * - R3 派发前置校验（错误别名出卡前拦截 + 合法清单 / 正确别名零额外卡 / fail-open / 缓存 / 错误增强）；
 * - R4 预评估拦截（not-viable 0 卡 0 执行；fail-open 走现状）；
 * - R6 orca 信封（命中族放行执行 / 高危族不命中）。
 */
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createOrcaExecTool, resetOrcaAgentCache, runOrcaCleanup, runOrcaCleanupSteps } from "../../tools/orca-cli.ts";
import { ApprovalEnvelopes } from "../../src/chat/approval-envelope.ts";
import { fakeConfig } from "../helpers.ts";

type Exec = (input: unknown) => Promise<{ content: { text: string }[]; isError?: boolean }>;

async function withStateDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
	const dir = await mkdtemp(path.join(tmpdir(), "mpb-orca-brd043-"));
	await writeFile(path.join(dir, "orca-bridge.json"), JSON.stringify({ terminalHandle: "term_bridge_live", seen: [], baselined: true }));
	try {
		return await fn(dir);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}

type Runner = (args: string[]) => Promise<{ ok: boolean; exitCode: number | null; stdout: string; stderr: string; error?: string }>;
type ApprovalFn = (commandLine: string, why: string) => Promise<string | null>;

function toolIn(dir: string, calls: string[][], behavior?: Runner, extra?: { approval?: ApprovalFn; preflight?: (spec: string, agent: string | undefined) => Promise<{ verdict: string; reason: string } | undefined>; envelopeHit?: (sub: string) => { goal: string; hits: number } | undefined }): Exec {
	const config = fakeConfig(dir);
	const runner: Runner = behavior ?? ((args) => {
		calls.push(args);
		return Promise.resolve({ ok: true, exitCode: 0, stdout: "{\"ok\":true}", stderr: "" });
	});
	const tool = createOrcaExecTool({ config, runner, ...(extra as Record<string, unknown>) });
	return (input) => (tool as unknown as { execute: (id: string, i: unknown) => Promise<{ content: { text: string }[]; isError?: boolean }> }).execute("t", input);
}

/* ---------------- R3：派发前置校验 ---------------- */

function agentListRunner(agents: string[], calls: string[][]): (args: string[]) => Promise<{ ok: boolean; exitCode: number | null; stdout: string; stderr: string }> {
	return (args) => {
		calls.push(args);
		if (args[0] === "agent" && args[1] === "list") {
			return Promise.resolve({ ok: true, exitCode: 0, stdout: JSON.stringify({ result: { agents: agents.map((n) => ({ name: n })) } }), stderr: "" });
		}
		return Promise.resolve({ ok: true, exitCode: 0, stdout: "{}", stderr: "" });
	};
}

test("R3: 错误 agent 别名在出卡前拦截（零卡零副作用）并附合法清单", async () => {
	await withStateDir(async (dir) => {
		resetOrcaAgentCache();
		const approvals: string[] = [];
		const calls: string[][] = [];
		const exec = toolIn(dir, calls, agentListRunner(["claude", "codex", "agy"], calls), { approval: (c) => { approvals.push(c); return Promise.resolve("已出卡"); } });
		const r = await exec({ args: ["orchestration", "worker-start", "--agent", "bad-agent", "--spec", "任务"] });
		assert.ok(r.isError, "错误别名应拦截");
		assert.match(r.content[0]!.text, /bad-agent.*不在可用 agent 清单/);
		assert.match(r.content[0]!.text, /claude、codex、agy/);
		assert.equal(approvals.length, 0, "零审批卡（出卡前拦截）");
	});
});

test("R3: 正确 agent 别名正常进审批（预校验不阻塞；探测恰一次后缓存）", async () => {
	await withStateDir(async (dir) => {
		resetOrcaAgentCache();
		const approvals: string[] = [];
		const calls: string[][] = [];
		const exec = toolIn(dir, calls, agentListRunner(["claude"], calls), { approval: (c) => { approvals.push(c); return Promise.resolve("已出卡 #1"); } });
		const r = await exec({ args: ["orchestration", "worker-start", "--agent", "claude", "--spec", "任务"] });
		assert.ok(!r.isError, "正确别名应放行至审批");
		assert.equal(approvals.length, 1);
		const agentCalls = calls.filter((c) => c[0] === "agent" && c[1] === "list");
		assert.equal(agentCalls.length, 1, "agent list 探测一次");
		// 同进程第二次派发：缓存生效不再探测。
		const r2 = await exec({ args: ["orchestration", "worker-start", "--agent", "claude", "--spec", "任务2"] });
		assert.ok(!r2.isError);
		assert.equal(calls.filter((c) => c[0] === "agent" && c[1] === "list").length, 1, "缓存生效（60s 内不重复探测）");
	});
});

test("R3: agent list 查询失败 fail-open（不阻塞派发，走现状报错链）", async () => {
	await withStateDir(async (dir) => {
		resetOrcaAgentCache();
		const approvals: string[] = [];
		const exec = toolIn(dir, [], (args) => {
			if (args[0] === "agent" && args[1] === "list") return Promise.resolve({ ok: false, exitCode: 1, stdout: "", stderr: "connect ECONNREFUSED" });
			return Promise.resolve({ ok: true, exitCode: 0, stdout: "{}", stderr: "" });
		}, { approval: (c) => { approvals.push(c); return Promise.resolve("已出卡"); } });
		const r = await exec({ args: ["orchestration", "worker-start", "--agent", "whatever", "--spec", "任务"] });
		assert.ok(!r.isError, "查询失败 fail-open 放行至审批");
		assert.equal(approvals.length, 1);
	});
});

test("R3: 变更执行错误增强——stderr 命中 agent 类错误自动补清单", async () => {
	await withStateDir(async (dir) => {
		resetOrcaAgentCache();
		const calls: string[][] = [];
		const runner: (args: string[]) => Promise<{ ok: boolean; exitCode: number | null; stdout: string; stderr: string }> = (args) => {
			calls.push(args);
			if (args[0] === "agent" && args[1] === "list") {
				return Promise.resolve({ ok: true, exitCode: 0, stdout: JSON.stringify({ result: { agents: [{ name: "claude" }] } }), stderr: "" });
			}
			// agent models 是只读直跑命令：模拟 Orca 侧配置刚变后的 unknown agent 报错。
			return Promise.resolve({ ok: false, exitCode: 2, stdout: "", stderr: "unknown agent: bad-agent" });
		};
		const exec = toolIn(dir, calls, runner);
		const r = await exec({ args: ["agent", "models"] });
		assert.ok(r.isError);
		assert.match(r.content[0]!.text, /unknown agent/);
		assert.match(r.content[0]!.text, /可用别名.*claude/, "错误增强应附合法清单");
	});
});

/* ---------------- R4：预评估拦截 ---------------- */

test("R4: not-viable 预评估拦截派发（0 卡 0 worker 执行）", async () => {
	await withStateDir(async (dir) => {
		const approvals: string[] = [];
		const calls: string[][] = [];
		const exec = toolIn(dir, calls, undefined, {
			approval: (c) => { approvals.push(c); return Promise.resolve("已出卡"); },
			preflight: async () => ({ verdict: "not-viable", reason: "任务描述无文件路径也无获取方式，结论必然是不可行" }),
		});
		const r = await exec({ args: ["orchestration", "worker-start", "--spec", "解析这个 jsonl 文件"] });
		assert.ok(!r.isError, "拦截是结论回执不是错误");
		assert.match(r.content[0]!.text, /不建议派发 worker/);
		// 理由文本断言（理由来自预评估回执，含判定依据）
	assert.match(r.content[0]!.text, /无文件路径/);
		assert.equal(approvals.length, 0, "0 审批卡");
		assert.equal(calls.filter((c) => c[1] === "worker-start").length, 0, "0 worker 执行");
	});
});

test("R4: viable 放行走现状审批链", async () => {
	await withStateDir(async (dir) => {
		const approvals: string[] = [];
		const exec = toolIn(dir, [], undefined, {
			approval: (c) => { approvals.push(c); return Promise.resolve("已出卡"); },
			preflight: async () => ({ verdict: "viable", reason: "任务可行" }),
		});
		const r = await exec({ args: ["orchestration", "worker-start", "--spec", "解析 /tmp/a.jsonl"] });
		assert.ok(!r.isError, "放行（非错误）");
		assert.equal(approvals.length, 1, "viable 走现状审批");
	});
});

test("R4: 预评估抛错 fail-open（走现状派发）", async () => {
	await withStateDir(async (dir) => {
		const approvals: string[] = [];
		const exec = toolIn(dir, [], undefined, {
			approval: (c) => { approvals.push(c); return Promise.resolve("已出卡"); },
			preflight: async () => { throw new Error("LLM 不可用"); },
		});
		const r = await exec({ args: ["orchestration", "worker-start", "--spec", "任务"] });
		assert.ok(!r.isError, "fail-open 放行");
		assert.equal(approvals.length, 1);
	});
});

/* ---------------- R2：僵死 worker 一键清理 ---------------- */

function cleanupRunner(failMail: boolean, calls: string[][]): (args: string[], timeoutMs: number) => Promise<{ ok: boolean; exitCode: number | null; stdout: string; stderr: string; error?: string }> {
	return (args) => {
		calls.push(args);
		const sub = args[1] ?? "";
		if (sub === "worker-show") {
			return Promise.resolve({ ok: true, exitCode: 0, stdout: JSON.stringify({ result: { worker: { workerState: failMail ? "failed" : "running" } } }), stderr: "" });
		}
		if (sub === "worker-list") {
			// 清理后行消失（复验通过）。
			return Promise.resolve({ ok: true, exitCode: 0, stdout: JSON.stringify({ result: { workers: [] } }), stderr: "" });
		}
		return Promise.resolve({ ok: true, exitCode: 0, stdout: "{}", stderr: "" });
	};
}

test("R2: 在途（running）态拒绝清理——防误杀", async () => {
	const calls: string[][] = [];
	const out = await runOrcaCleanup({ config: fakeConfig("/tmp/mpb-cl"), runner: cleanupRunner(false, calls), approval: async () => null }, "ctx_abc123");
	assert.match(out, /拒绝清理.*running/);
	assert.ok(!calls.some((c) => c[1] === "worker-abandon"), "在途态不执行任何清理命令");
});

test("R2: failed 态走宏卡审批；批准后按序执行 abandon/stop + 复验回执", async () => {
	const calls: string[][] = [];
	const approvals: string[] = [];
	const config = fakeConfig("/tmp/mpb-cl2");
	const out = await runOrcaCleanup({
		config,
		runner: cleanupRunner(true, calls),
		approval: async (cardText) => { approvals.push(cardText); return null; },
	}, "ctx_abc123");
	assert.equal(approvals.length, 1, "一张宏卡");
	assert.match(approvals[0]!, /worker-abandon --dispatch ctx_abc123/, "卡文案含完整序列");
	assert.match(approvals[0]!, /worker-stop --dispatch ctx_abc123/);
	assert.match(out, /已提交审批|清理宏已提交/, "入口在宏卡提交后返回等待文案");
});

test("R2: 批准后步骤执行（runOrcaCleanupSteps）——abandon/stop 执行 + 复验通过回执", async () => {
	const calls: string[][] = [];
	const out = await runOrcaCleanupSteps({ config: fakeConfig("/tmp/mpb-cl3"), runner: cleanupRunner(true, calls) }, "ctx_abc123");
	assert.match(out, /复验通过/);
	assert.ok(calls.some((c) => c[1] === "worker-abandon" && c.includes("ctx_abc123")), "abandon 已执行");
	assert.ok(calls.some((c) => c[1] === "worker-stop" && c.includes("ctx_abc123")), "stop 已执行");
});

test("R2: dispatchId 形态校验（防注入任意 flag）", async () => {
	const out = await runOrcaCleanup({ config: fakeConfig("/tmp/mpb-cl4"), approval: async () => null }, "--rm-rf /");
	assert.match(out, /dispatchId 形态非法/);
});

test("R2: 无审批通道 fail-closed", async () => {
	const calls: string[][] = [];
	const out = await runOrcaCleanup({ config: fakeConfig("/tmp/mpb-cl5"), runner: cleanupRunner(true, calls) }, "ctx_abc123");
	assert.match(out, /需审批通道/);
});

/* ---------------- R6：orca 派发计划信封 ---------------- */

test("R6: orca 信封命中族放行执行（worker-start 免逐条卡）；高危族不命中", async () => {
	await withStateDir(async (dir) => {
		const envelopes = new ApprovalEnvelopes();
		envelopes.registerOrca("bot:u:admin", { goal: "跑三个诊断 worker", families: ["worker-start", "reply"] });
		const approvals: string[] = [];
		const calls: string[][] = [];
		const exec = toolIn(dir, calls, undefined, {
			approval: (c) => { approvals.push(c); return Promise.resolve("已出卡"); },
			envelopeHit: (sub) => {
				const hit = envelopes.allowsOrca("bot:u:admin", sub);
				return hit ? { goal: hit.goal, hits: hit.hits } : undefined;
			},
		});
		// worker-start 命中信封：直接执行（不出卡）。
		const r = await exec({ args: ["orchestration", "worker-start", "--spec", "诊断任务"] });
		assert.ok(!r.isError);
		assert.equal(approvals.length, 0, "信封命中族免逐条卡");
		assert.ok(calls.some((c) => c[1] === "worker-start"), "命令已执行");
		// 高危族（send）不命中：仍出卡。
		const r2 = await exec({ args: ["orchestration", "send", "--body", "hi"] });
		assert.ok(!r2.isError);
		assert.equal(approvals.length, 1, "信封外/高危族仍逐条出卡");
		// 信封计数。
		const env = envelopes.activeOrca("bot:u:admin");
		assert.equal(env?.hits, 1, "envelopeHits 计数");
	});
});

test("R6: /stop（void）同时作废 orca 信封；未注册族不命中", async () => {
	const envelopes = new ApprovalEnvelopes();
	envelopes.registerOrca("bot:u:admin", { goal: "计划", families: ["worker-start"] });
	envelopes.void("bot:u:admin");
	assert.equal(envelopes.activeOrca("bot:u:admin"), undefined, "void 作废 orca 信封");
	assert.equal(envelopes.allowsOrca("bot:u:admin", "worker-start"), undefined, "作废后不命中");
	// 未注册族（gate-resolve 不在 families）不命中。
	const envelopes2 = new ApprovalEnvelopes();
	envelopes2.registerOrca("bot:u:admin", { goal: "计划", families: ["worker-start"] });
	assert.equal(envelopes2.allowsOrca("bot:u:admin", "gate-resolve"), undefined, "未注册族不命中");
	// describe 含 orca 信封行。
	const text = envelopes2.describe("bot:u:admin");
	assert.match(text ?? "", /Orca 派发信封/);
});

/* ---------------- R6：propose_orca_plan 工具（工具层行为） ---------------- */

test("R6: propose_orca_plan 工具校验（无 goal / 无可入族拒绝；合法计划提交注册回调）", async () => {
	const { createProposeOrcaPlanTool } = await import("../../src/chat/assembly-privileged.ts");
	const stateDir = await withStateDir(async (dir) => dir);
	try {
		const plans: Array<{ goal: string; families: string[]; steps: string[] }> = [];
		const tool = createProposeOrcaPlanTool({
			registerApproval: async (plan) => { plans.push(plan); return "计划卡已发送"; },
		});
		const call = (i: unknown) => (tool as unknown as { execute: (id: string, i2: unknown) => Promise<{ content: { text: string }[]; isError?: boolean }> }).execute("t", i);
		// 无 goal 拒绝（引导性回执，非 isError）。
		const r1 = await call({ steps: ["跑 worker"], expectedCommands: ["worker-start"] });
		assert.match(r1.content[0]!.text, /REJECTED/);
		// 全高危族拒绝。
		const r2 = await call({ goal: "计划", steps: ["a"], expectedCommands: ["deny", "computer"] });
		assert.match(r2.content[0]!.text, /无可入信封的族/);
		// 合法计划：提交注册回调。
		const r3 = await call({ goal: "跑三个诊断 worker", steps: ["派发 3 个 worker", "汇总"], expectedCommands: ["worker-start", "reply"] });
		assert.ok(!r3.isError);
		assert.equal(plans.length, 1);
		assert.deepEqual(plans[0]!.families, ["worker-start", "reply"]);
		assert.match(r3.content[0]!.text, /等待批准/);
	} finally {
		await rm(stateDir, { recursive: true, force: true });
	}
});
