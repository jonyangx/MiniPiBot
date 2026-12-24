/**
 * BRD-044 宿主侧（tools/orca-cli.ts）行为测试：
 * - A1 只读白名单扩容：worktree/repo/project/tab 纯只读子命令直跑零审批；变更类仍出卡（行为不回归）；
 * - A2 桥句柄三态报错指引：自愈中（预计 N 秒、勿改配置）vs 未初始化；Unknown terminal 类 stderr 附自愈指引；
 * - A3 回执溢出落盘：超 20K 桩含首尾预览 + 截断点标注 + 续读指引；阈值内逐字节一致；大 JSON 超限先 compact；
 * - B2 命令存在性预检：orchestration 外组臆造子命令/未知组出卡前拦截（附有效清单）；fail-open；缓存有界；
 * - B3 worker-start 重复派发检测：相似在途 worker 先确认不静默双开；不同 objective 零打扰；查询失败 fail-open。
 */
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createOrcaExecTool, resetOrcaAgentCache, resetOrcaSchemaCache } from "../../tools/orca-cli.ts";
import { fakeConfig } from "../helpers.ts";

type Exec = (input: unknown) => Promise<{ content: { type: string; text: string }[]; isError?: boolean }>;
type RunFn = (args: string[], timeoutMs?: number) => Promise<{ ok: boolean; exitCode: number | null; stdout: string; stderr: string; error?: string }>;

/** 最小 agent-context schema（覆盖 B2 测试所需组）。 */
function schemaStdout(): string {
	return JSON.stringify({
		schemaVersion: 1,
		commands: [
			{ command: "status", path: ["status"], aliases: [] },
			{ command: "worktree list", path: ["worktree", "list"], aliases: [] },
			{ command: "worktree show", path: ["worktree", "show"], aliases: [] },
			{ command: "worktree rm", path: ["worktree", "rm"], aliases: [["worktree", "remove"]] },
			{ command: "repo list", path: ["repo", "list"], aliases: [] },
			{ command: "terminal send", path: ["terminal", "send"], aliases: [] },
			{ command: "agent list", path: ["agent", "list"], aliases: [] },
			{ command: "open", path: ["open"], aliases: [] },
		],
	});
}

/** 构造带 schema 感知的伪 runner：agent-context 返回最小 schema；agent list 返回可用别名；其余可配。 */
function makeRunner(behavior: (args: string[], timeoutMs: number) => Promise<{ ok: boolean; exitCode: number | null; stdout: string; stderr: string; error?: string }>): RunFn {
	return async (args, timeoutMs) => {
		if (args[0] === "agent-context" && args[1] === "--json") {
			return { ok: true, exitCode: 0, stdout: schemaStdout(), stderr: "" };
		}
		if (args[0] === "agent" && args[1] === "list") {
			return { ok: true, exitCode: 0, stdout: JSON.stringify({ result: { agents: [{ name: "claude" }] } }), stderr: "" };
		}
		return behavior(args, timeoutMs ?? 60_000);
	};
}

async function withHandle<T>(handle: string | undefined, extra: Record<string, unknown> | undefined, fn: (dir: string) => Promise<T>): Promise<T> {
	const dir = await mkdtemp(path.join(tmpdir(), "mpb-orca-044-"));
	if (handle !== undefined || extra !== undefined) {
		await writeFile(path.join(dir, "orca-bridge.json"), JSON.stringify({ terminalHandle: handle, seen: [], baselined: true, ...extra }));
	}
	try {
		return await fn(dir);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}

function callTool(config: ReturnType<typeof fakeConfig>, runner: RunFn, approvals: string[], opts: { onMutation?: (sub: string) => void } = {}): Exec {
	const tool = createOrcaExecTool({
		config,
		runner,
		approval: (commandLine) => { approvals.push(commandLine); return Promise.resolve(`已出卡 #${approvals.length}`); },
		onMutation: opts.onMutation,
	});
	return (input) => (tool as unknown as { execute: (id: string, i: unknown) => Promise<{ content: { type: string; text: string }[]; isError?: boolean }> }).execute("t", input);
}

/* ---------------- A1：只读白名单扩容 ---------------- */

test("A1: worktree/repo/project/tab 纯只读子命令直跑零审批（扩容条目不触 approval 回调）", async () => {
	const calls: string[][] = [];
	const approvals: string[] = [];
	const config = fakeConfig("/tmp/mpb-orca-044-a1");
	const runner = makeRunner((args) => { calls.push(args); return Promise.resolve({ ok: true, exitCode: 0, stdout: "{\"ok\":true}", stderr: "" }); });
	const exec = callTool(config, runner, approvals);
	for (const args of [
		["worktree", "list", "--json"],
		["worktree", "show", "--worktree", "active"],
		["worktree", "current"],
		["worktree", "ps", "--json"],
		["repo", "show", "--repo", "name:x"],
		["repo", "search-refs", "--repo", "name:x", "--query", "main"],
		["project", "list", "--json"],
		["project", "setups", "--json"],
		["tab", "list"],
		["tab", "show", "--page", "p1"],
		["tab", "current"],
		["tab", "annotations"],
	]) {
		const r = await exec({ args });
		assert.ok(!r.isError, `${args.join(" ")} 应直跑零审批: ${r.content[0]!.text}`);
	}
	assert.equal(approvals.length, 0, "扩容只读条目不得产生审批卡");
	assert.ok(calls.some((c) => c[0] === "worktree" && c[1] === "list"), "worktree list 直跑底层 runner");
	assert.ok(calls.some((c) => c[0] === "tab" && c[1] === "annotations"), "tab annotations 直跑底层 runner");
});

test("A1: 变更类命令仍出审批卡（worktree rm 行为不回归）；附 --help 一样出卡（F25 收紧）", async () => {
	const approvals: string[] = [];
	const config = fakeConfig("/tmp/mpb-orca-044-a1-mut");
	const runner = makeRunner(() => Promise.resolve({ ok: true, exitCode: 0, stdout: "{\"ok\":true}", stderr: "" }));
	const exec = callTool(config, runner, approvals);
	// 变更类（worktree rm 不在只读清单）→ 出审批卡（B2 预检通过：rm 在 schema 内）。
	const r1 = await exec({ args: ["worktree", "rm", "--worktree", "active"] });
	assert.ok(!r1.isError, "变更类放行至审批");
	assert.equal(approvals.length, 1, "变更类仍出卡");
	// BRD-047 F25 收紧：变更命令附 --help 不再绕审——同样出审批卡（B2 预检通过后进卡）。
	const r2 = await exec({ args: ["worktree", "rm", "--help"] });
	assert.ok(!r2.isError, "有审批通道时提交审批不出错");
	assert.equal(approvals.length, 2, "变更命令 + --help 出审批卡（不再绕审）");
	// 只读白名单条目附 --help 仍免审直跑（放行面不扩大）。
	const r3 = await exec({ args: ["worktree", "list", "--help"] });
	assert.ok(!r3.isError, "只读白名单 + --help 仍直跑");
	assert.equal(approvals.length, 2, "只读命令 + --help 不产生审批卡");
});

/* ---------------- A2：桥句柄三态与报错指引 ---------------- */

test("A2: 句柄缺失分辨「自愈中（预计 N 秒）vs 未初始化」——@bridge 解析与 Unknown terminal 报错指引", async () => {
	await withHandle(undefined, { handleLostAt: "2026-12-24T06:00:00.000Z" }, async (dir) => {
		const config = fakeConfig(dir);
		const exec = callTool(config, makeRunner(() => Promise.resolve({ ok: true, exitCode: 0, stdout: "{}", stderr: "" })), []);
		const r1 = await exec({ args: ["orchestration", "task-list", "--json"] });
		assert.ok(r1.isError);
		// bridgePollMs 缺省 60000 → 窗口 = 5 × 60s = 300 秒。
		assert.match(r1.content[0]!.text, /桥句柄自愈中（失效于 2026-12-24 06:00:00/, "自愈中状态一次可辨");
		assert.match(r1.content[0]!.text, /预计 ≤300 秒/, "含预计 N 秒窗口");
		assert.match(r1.content[0]!.text, /勿改配置/, "明示勿改配置（防误判为配置问题）");
	});
	await withHandle(undefined, undefined, async (dir) => {
		const config = fakeConfig(dir);
		const exec = callTool(config, makeRunner(() => Promise.resolve({ ok: true, exitCode: 0, stdout: "{}", stderr: "" })), []);
		const r = await exec({ args: ["orchestration", "task-list", "--json"] });
		assert.ok(r.isError);
		assert.match(r.content[0]!.text, /桥句柄未初始化（从未创建）/, "未创建与自愈中区分");
	});
	// Unknown terminal 类 stderr → 附自愈窗口指引（覆盖 staleHandleHint 之外的形态：只读命令路径）。
	await withHandle("term_live", undefined, async (dir) => {
		const config = fakeConfig(dir);
		const exec = callTool(config, makeRunner(() => Promise.resolve({ ok: false, exitCode: 1, stdout: "", stderr: "error: unknown terminal: term_old" })), []);
		const r = await exec({ args: ["orchestration", "worker-list", "--json"] });
		assert.ok(r.isError);
		assert.match(r.content[0]!.text, /unknown terminal/);
		assert.match(r.content[0]!.text, /预计 ≤300 秒/, "Unknown terminal 类报错附预计 N 秒");
		assert.match(r.content[0]!.text, /勿改配置/);
	});
});

/* ---------------- A3：回执溢出落盘 ---------------- */

test("A3: 超 20K 输出落盘——桩含尾部预览（尾部行可见）+ 截断点标注 + 续读指引；阈值内逐字节一致", async () => {
	const dir = await mkdtemp(path.join(tmpdir(), "mpb-orca-044-spill-"));
	try {
		const config = fakeConfig(dir);
		// 构造超长 worktree list 输出（尾部行 = 素材实发丢行的同族形态：ease-mono 在尾部）。
		const lines: string[] = [];
		for (let i = 0; i < 600; i++) lines.push(`{"worktree":"wt_${i}","name":"repo-${i % 2 === 0 ? "ease-mono" : "other"}"}`);
		const big = `{\n"result":{"worktrees":[${lines.join(",")}]}}`;
		assert.ok(big.length > 20_000, `fixture 应超 20K: ${big.length}`);
		const tailLine = `wt_599`;
		const exec = callTool(config, makeRunner(() => Promise.resolve({ ok: true, exitCode: 0, stdout: big, stderr: "" })), []);
		const r = await exec({ args: ["worktree", "list", "--json"] });
		assert.ok(!r.isError);
		const text = r.content[0]!.text;
		assert.match(text, /<persisted-output>/, "超限走 spillover 桩");
		assert.match(text, /尾部预览/, "桩含尾部预览");
		assert.ok(text.includes(tailLine), "尾部行在桩预览中可见（不再丢失）");
		assert.match(text, /超内联上限 20000/, "截断点标注（字符/行总数）");
		assert.match(text, /--limit\/--cursor/, "聊天会话续读指引（分页续查）");
		assert.match(text, /tmp\/spillover\//, "桩含完整落盘路径");
		// 阈值内输出逐字节一致。
		const small = "{\"ok\":true,\"result\":{\"worktrees\":[{\"name\":\"x\"}]}}";
		const exec2 = callTool(config, makeRunner(() => Promise.resolve({ ok: true, exitCode: 0, stdout: small, stderr: "" })), []);
		const r2 = await exec2({ args: ["worktree", "list"] });
		assert.ok(!r2.isError);
		assert.equal(r2.content[0]!.text, "{\n \"ok\": true,\n \"result\": {\n  \"worktrees\": [\n   {\n    \"name\": \"x\"\n   }\n  ]\n }\n}", "阈值内 JSON 规整缩进与现状一致（逐字节）");
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("A3: 大 JSON 超阈值先 compact——桩为紧凑形态（行数大幅下降），尾部数据仍在", async () => {
	const dir = await mkdtemp(path.join(tmpdir(), "mpb-orca-044-compact-"));
	try {
		const config = fakeConfig(dir);
		const items = Array.from({ length: 3000 }, (_, i) => ({ id: `item_${i}`, pad: `x${"y".repeat(40)}${i}` }));
		const stdout = JSON.stringify({ result: { items } });
		assert.ok(stdout.length > 20_000);
		const exec = callTool(config, makeRunner(() => Promise.resolve({ ok: true, exitCode: 0, stdout, stderr: "" })), []);
		const r = await exec({ args: ["status", "--json"] });
		assert.ok(!r.isError);
		const text = r.content[0]!.text;
		assert.match(text, /<persisted-output>/);
		assert.match(text, /\/ 1 行/, "compact JSON 为单行——缩进膨胀先被压掉（截断点标注行数=1）");
		assert.ok(text.includes("item_2999"), "compact 尾部数据仍在桩尾部预览中");
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

/* ---------------- B2：命令存在性预检 ---------------- */

test("B2: orchestration 外组臆造子命令出卡前拦截（附有效清单）；未知组拦截；fail-open 放行", async () => {
	resetOrcaSchemaCache();
	resetOrcaAgentCache();
	const dir = await mkdtemp(path.join(tmpdir(), "mpb-orca-044-b2-"));
	try {
		const config = fakeConfig(dir);
		const approvals: string[] = [];
		const exec = callTool(config, makeRunner(() => Promise.resolve({ ok: true, exitCode: 0, stdout: "{}", stderr: "" })), approvals);
		// 臆造子命令（worktree bogus 不存在）→ 零卡拦截 + 有效清单。
		const r1 = await exec({ args: ["worktree", "bogus", "--worktree", "active"] });
		assert.ok(r1.isError, "臆造子命令应拦截");
		assert.match(r1.content[0]!.text, /组 worktree 没有子命令 "bogus"/);
		assert.match(r1.content[0]!.text, /有效：list remove rm show/, "附该组有效子命令清单（含别名）");
		assert.equal(approvals.length, 0, "零卡零副作用");
		// 未知组 → 拦截。
		const r2 = await exec({ args: ["bogusgroup", "cmd"] });
		assert.ok(r2.isError);
		assert.match(r2.content[0]!.text, /未知命令\/组 "bogusgroup"/);
		assert.equal(approvals.length, 0);
		// 正确子命令 → 放行至审批（alias remove 亦放行）。
		const r3 = await exec({ args: ["worktree", "rm", "--worktree", "active"] });
		assert.ok(!r3.isError);
		const r4 = await exec({ args: ["worktree", "remove", "--worktree", "active"] });
		assert.ok(!r4.isError, "别名（remove）放行");
		assert.equal(approvals.length, 2);
		// 顶层命令（open）无子命令形态 → 放行。
		const r5 = await exec({ args: ["open"] });
		assert.ok(!r5.isError, "单段顶层命令不误拦");
		assert.equal(approvals.length, 3);
		// 组级 flag（status --json 非子命令形态）→ 不拦（--help/组级 flag 是合法形态）。
		const r6 = await exec({ args: ["status", "--json"] });
		assert.ok(!r6.isError);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("B2: schema 获取失败 fail-open 放行；缓存有界（TTL 内 agent-context 只查一次）", async () => {
	resetOrcaSchemaCache();
	resetOrcaAgentCache();
	const dir = await mkdtemp(path.join(tmpdir(), "mpb-orca-044-b2-fail-"));
	try {
		const config = fakeConfig(dir);
		const approvals: string[] = [];
		let schemaCalls = 0;
		const runner: RunFn = async (args) => {
			if (args[0] === "agent-context") { schemaCalls += 1; return { ok: false, exitCode: 1, stdout: "", stderr: "boom" }; }
			return { ok: true, exitCode: 0, stdout: "{}", stderr: "" };
		};
		const exec = callTool(config, runner, approvals);
		// schema 失败 → 预检 fail-open：臆造子命令仍走原审批链（不静默吞掉派发）。
		const r = await exec({ args: ["worktree", "bogus"] });
		assert.ok(!r.isError, "fail-open：schema 不可得不拦截");
		assert.equal(approvals.length, 1, "维持现状出卡链");
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
	// 缓存：TTL 内两次变更调用只触发一次 agent-context 探查。
	const dir2 = await mkdtemp(path.join(tmpdir(), "mpb-orca-044-b2-cache-"));
	try {
		const config = fakeConfig(dir2);
		const approvals: string[] = [];
		let schemaCalls = 0;
		const runner: RunFn = async (args) => {
			if (args[0] === "agent-context") { schemaCalls += 1; return { ok: true, exitCode: 0, stdout: schemaStdout(), stderr: "" }; }
			return { ok: true, exitCode: 0, stdout: "{}", stderr: "" };
		};
		const exec = callTool(config, runner, approvals);
		await exec({ args: ["worktree", "rm", "--worktree", "a"] });
		await exec({ args: ["worktree", "rm", "--worktree", "b"] });
		await exec({ args: ["repo", "list"] }); // 只读不触发预检
		assert.equal(schemaCalls, 1, "TTL 内 schema 只探查一次（缓存有界）");
	} finally {
		await rm(dir2, { recursive: true, force: true });
	}
});

/* ---------------- B3：worker-start 重复派发检测 ---------------- */

function workerRow(dispatchId: string, runId: string, taskId: string, state: string): Record<string, unknown> {
	return { dispatchId, runId, taskId, workerState: state, dispatchStatus: "dispatched" };
}

test("B3: 相似在途 worker 拦截（不静默双开）；不同 objective 零打扰；终态 worker 不比对", async () => {
	resetOrcaSchemaCache();
	resetOrcaAgentCache();
	const dir = await mkdtemp(path.join(tmpdir(), "mpb-orca-044-b3-"));
	await writeFile(path.join(dir, "orca-bridge.json"), JSON.stringify({ terminalHandle: "term_live", seen: [], baselined: true }));
	try {
		const config = fakeConfig(dir);
		const approvals: string[] = [];
		const spec = "用 orca 后台开发 MiniPiBot 的 BRD-044 会话链路压缩需求：实现 A1 到 C2 全部九条特性并配套测试";
		const dupSpec = "用 orca 后台开发 MiniPiBot 的 BRD-044 会话链路压缩需求：实现 A1 到 C2 全部九条特性并配套测试（重发一次）";
		const runner: RunFn = async (args) => {
			if (args[0] === "orchestration" && args[1] === "worker-list") {
				return { ok: true, exitCode: 0, stdout: JSON.stringify({ result: { workers: [workerRow("ctx_dup", "run_a", "task_dup", "ready")] } }), stderr: "" };
			}
			if (args[0] === "orchestration" && args[1] === "task-list") {
				return { ok: true, exitCode: 0, stdout: JSON.stringify({ result: { tasks: [{ id: "task_dup", task_title: dupSpec, spec: dupSpec, status: "dispatched" }] } }), stderr: "" };
			}
			return { ok: true, exitCode: 0, stdout: "{}", stderr: "" };
		};
		const exec = callTool(config, runner, approvals);
		// 相似（公共前缀 ≥60 字符）→ 拦截 + 确认提示（复用既有问句形态，模型向用户确认后重提交）。
		const r1 = await exec({ args: ["orchestration", "worker-start", "--agent", "claude", "--spec", spec] });
		assert.ok(r1.isError, "相似在途 worker 不静默双开");
		assert.match(r1.content[0]!.text, /已有相似在途 worker（ctx_dup/, "提示含目标 worker 与摘要");
		assert.match(r1.content[0]!.text, /请先向用户确认是否重复派发/, "确认提示");
		assert.equal(approvals.length, 0, "拦截时不直接出派发卡");
		// 不同 objective → 零打扰直出卡。
		const other = "修复登录页面的 CSS 样式问题：按钮对齐、字体大小与响应式布局";
		const runner2: RunFn = async (args) => {
			if (args[0] === "orchestration" && args[1] === "worker-list") {
				return { ok: true, exitCode: 0, stdout: JSON.stringify({ result: { workers: [workerRow("ctx_dup", "run_a", "task_dup", "ready")] } }), stderr: "" };
			}
			if (args[0] === "orchestration" && args[1] === "task-list") {
				return { ok: true, exitCode: 0, stdout: JSON.stringify({ result: { tasks: [{ id: "task_dup", task_title: dupSpec, spec: dupSpec, status: "dispatched" }] } }), stderr: "" };
			}
			return { ok: true, exitCode: 0, stdout: "{}", stderr: "" };
		};
		const exec2 = callTool(config, runner2, approvals);
		const r2 = await exec2({ args: ["orchestration", "worker-start", "--agent", "claude", "--spec", other] });
		assert.ok(!r2.isError, "不同 objective 零打扰");
		assert.equal(approvals.length, 1, "直出派发卡");
		// 终态 worker 不比对（failed 行跳过）。
		const runner3: RunFn = async (args) => {
			if (args[0] === "orchestration" && args[1] === "worker-list") {
				return { ok: true, exitCode: 0, stdout: JSON.stringify({ result: { workers: [workerRow("ctx_old", "run_a", "task_old", "failed")] } }), stderr: "" };
			}
			if (args[0] === "orchestration" && args[1] === "task-list") {
				return { ok: true, exitCode: 0, stdout: JSON.stringify({ result: { tasks: [{ id: "task_old", task_title: dupSpec, spec: dupSpec, status: "failed" }] } }), stderr: "" };
			}
			return { ok: true, exitCode: 0, stdout: "{}", stderr: "" };
		};
		const exec3 = callTool(config, runner3, approvals);
		const r3 = await exec3({ args: ["orchestration", "worker-start", "--agent", "claude", "--spec", spec] });
		assert.ok(!r3.isError, "终态 worker 不触发重复检测");
		assert.equal(approvals.length, 2);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("B3: 查询失败 / 短文本 fail-open 直出卡（不阻塞派发）", async () => {
	resetOrcaSchemaCache();
	resetOrcaAgentCache();
	const dir = await mkdtemp(path.join(tmpdir(), "mpb-orca-044-b3-fail-"));
	await writeFile(path.join(dir, "orca-bridge.json"), JSON.stringify({ terminalHandle: "term_live", seen: [], baselined: true }));
	try {
		const config = fakeConfig(dir);
		const approvals: string[] = [];
		// worker-list 查询失败 → fail-open 直出卡。
		const runnerFail: RunFn = async (args) => {
			if (args[0] === "orchestration" && args[1] === "worker-list") return { ok: false, exitCode: 1, stdout: "", stderr: "runtime_unavailable" };
			return { ok: true, exitCode: 0, stdout: "{}", stderr: "" };
		};
		const execFail = callTool(config, runnerFail, approvals);
		const r1 = await execFail({ args: ["orchestration", "worker-start", "--agent", "claude", "--spec", "这是一个足够长的任务描述文本用于重复检测测试，超过四十个字符以触发比对逻辑分支"] });
		assert.ok(!r1.isError, "查询失败不阻塞派发");
		assert.equal(approvals.length, 1);
		// 短文本（<40 字符）不检测直出卡。
		const execShort = callTool(config, makeRunner(() => Promise.resolve({ ok: true, exitCode: 0, stdout: "{}", stderr: "" })), approvals);
		const r2 = await execShort({ args: ["orchestration", "worker-start", "--agent", "claude", "--spec", "修个 bug"] });
		assert.ok(!r2.isError);
		assert.equal(approvals.length, 2);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("B3: --run 指定目标 run 时只比对该 run 的在途 worker", async () => {
	resetOrcaSchemaCache();
	resetOrcaAgentCache();
	const dir = await mkdtemp(path.join(tmpdir(), "mpb-orca-044-b3-run-"));
	await writeFile(path.join(dir, "orca-bridge.json"), JSON.stringify({ terminalHandle: "term_live", seen: [], baselined: true }));
	try {
		const config = fakeConfig(dir);
		const approvals: string[] = [];
		const spec = "用 orca 后台开发 MiniPiBot 的 BRD-044 会话链路压缩需求：实现 A1 到 C2 全部九条特性并配套测试";
		const runner: RunFn = async (args) => {
			if (args[0] === "orchestration" && args[1] === "worker-list") {
				return { ok: true, exitCode: 0, stdout: JSON.stringify({ result: { workers: [
					workerRow("ctx_other_run", "run_other", "task_other", "ready"),
					workerRow("ctx_same_run", "run_target", "task_same", "ready"),
				] } }), stderr: "" };
			}
			if (args[0] === "orchestration" && args[1] === "task-list") {
				// run_target 的任务与 spec 相似；run_other 的任务无关。
				return { ok: true, exitCode: 0, stdout: JSON.stringify({ result: { tasks: [{ id: "task_same", task_title: spec, status: "dispatched" }] } }), stderr: "" };
			}
			return { ok: true, exitCode: 0, stdout: "{}", stderr: "" };
		};
		const exec = callTool(config, runner, approvals);
		const r1 = await exec({ args: ["orchestration", "worker-start", "--agent", "claude", "--run", "run_target", "--spec", spec] });
		assert.ok(r1.isError, "--run 命中目标 run 的相似在途 worker 应拦截");
		assert.equal(approvals.length, 0);
		// 指定无关 run → 不比对到该 run（直出卡）。
		const approvals2: string[] = [];
		const exec2 = callTool(config, runner, approvals2);
		const r2 = await exec2({ args: ["orchestration", "worker-start", "--agent", "claude", "--run", "run_nonexistent", "--spec", spec] });
		assert.ok(!r2.isError, "目标 run 无在途 worker 不拦截");
		assert.equal(approvals2.length, 1);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});
