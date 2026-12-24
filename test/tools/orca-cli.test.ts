import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createOrcaExecTool } from "../../tools/orca-cli.ts";
import { fakeConfig } from "../helpers.ts";

type Exec = (input: unknown) => Promise<{ content: { type: string; text: string }[]; isError?: boolean }>;

function toolWith(calls: string[][], behavior?: (args: string[]) => Promise<{ ok: boolean; exitCode: number | null; stdout: string; stderr: string; error?: string }>): { exec: Exec } {
	const config = fakeConfig("/tmp/mpb-orca-exec");
	const runner = behavior ?? ((args) => {
		calls.push(args);
		return Promise.resolve({ ok: true, exitCode: 0, stdout: "{\"ok\":true}", stderr: "" });
	});
	const tool = createOrcaExecTool({ config, runner });
	return { exec: (input) => (tool as unknown as { execute: (id: string, i: unknown) => Promise<{ content: { type: string; text: string }[]; isError?: boolean }> }).execute("t", input) };
}

async function withHandle<T>(handle: string | undefined, fn: () => Promise<T>): Promise<T> {
	const dir = await mkdtemp(path.join(tmpdir(), "mpb-orca-tool-"));
	if (handle !== undefined) {
		await writeFile(path.join(dir, "orca-bridge.json"), JSON.stringify({ terminalHandle: handle, seen: [], baselined: true }));
	}
	try {
		return await fn();
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}
test("非 orchestration 查询不注入 --from（桥未初始化也不阻塞）", async () => {
	const calls: string[][] = [];
	const { exec } = toolWith(calls);
	const r = await exec({ args: ["status", "--json"] });
	assert.ok(!r.isError);
	assert.deepEqual(calls[0], ["status", "--json"], "非 orchestration 命令不注入 --from");
});

test("@bridge 解析：句柄存在注入、缺失给可行动错误、显式句柄校验形态", async () => {
	const dir = await mkdtemp(path.join(tmpdir(), "mpb-orca-tool-bridge-"));
	try {
		await writeFile(path.join(dir, "orca-bridge.json"), JSON.stringify({ terminalHandle: "term_bridge_live", seen: [], baselined: true }));
		const config = fakeConfig(dir);
		const calls: string[][] = [];
		const tool = createOrcaExecTool({ config, runner: (args) => { calls.push(args); return Promise.resolve({ ok: true, exitCode: 0, stdout: "{}", stderr: "" }); } });
		const call = (input: unknown) => (tool as unknown as { execute: (id: string, i: unknown) => Promise<{ content: { text: string }[]; isError?: boolean }> }).execute("t", input);
		const r1 = await call({ args: ["orchestration", "task-list", "--json"] });
		assert.ok(!r1.isError);
		assert.deepEqual(calls[0], ["orchestration", "task-list", "--json", "--from", "term_bridge_live"], "@bridge 现读注入");
		const r2 = await call({ args: ["orchestration", "task-list", "--from", "term_explicit_ok"] });
		assert.ok(!(r2 as { isError?: boolean }).isError);
		assert.deepEqual(calls[1]![calls[1]!.length - 2], "--from", "显式 --from 不被覆盖");
		// 空壳/截断句柄拒绝（根治点：省略号句柄进不来）。
		const r3 = await call({ args: ["orchestration", "task-list"], from: "term_29cadae2… 省略" });
		assert.ok(r3.isError, "截断/含空格句柄应拒绝");
		assert.match(r3.content[0]!.text, /勿手填/);
		await rm(path.join(dir, "orca-bridge.json"));
		const r4 = await call({ args: ["orchestration", "task-list"] });
		assert.ok(r4.isError, "桥句柄未初始化应报错");
		assert.match(r4.content[0]!.text, /桥句柄未初始化/);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("args 校验与 --wait 拒收", async () => {
	const calls: string[][] = [];
	const { exec } = toolWith(calls);
	const bad = await exec({ args: [] });
	assert.ok(bad.isError);
	const wait = await exec({ args: ["orchestration", "check", "--wait"] });
	assert.ok(wait.isError);
	assert.match(wait.content[0]!.text, /--wait/);
});

test("只读命令非零退出码结构化回传 stderr 尾部", async () => {
	const calls: string[][] = [];
	const dir = await mkdtemp(path.join(tmpdir(), "mpb-orca-ro-"));
	try {
		await writeFile(path.join(dir, "orca-bridge.json"), JSON.stringify({ terminalHandle: "term_bridge_live", seen: [], baselined: true }));
		const config = fakeConfig(dir);
		const tool = createOrcaExecTool({
			config,
			runner: (args) => {
				calls.push(args);
				if (args.includes("run-show")) return Promise.resolve({ ok: false, exitCode: 1, stdout: "", stderr: "line1\nerror: invalid_argument: boom" });
				return Promise.resolve({ ok: true, exitCode: 0, stdout: "plain text", stderr: "" });
			},
		});
		const call = (input: unknown) => (tool as unknown as { execute: (id: string, i: unknown) => Promise<{ content: { text: string }[]; isError?: boolean }> }).execute("t", input);
		const r2 = await call({ args: ["orchestration", "run-show", "--run", "run_x"] });
		assert.ok(r2.isError);
		assert.match(r2.content[0]!.text, /invalid_argument: boom/);
		assert.match(r2.content[0]!.text, /exit 1/);
		const r3 = await call({ args: ["status"] });
		assert.match(r3.content[0]!.text, /plain text/, "非 JSON 输出原样返回");
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
});

test("变更类命令：无审批通道 fail-closed；有审批通道提交宿主引号化的完整命令行", async () => {
	const dir = await mkdtemp(path.join(tmpdir(), "mpb-orca-mut-"));
	try {
		await writeFile(path.join(dir, "orca-bridge.json"), JSON.stringify({ terminalHandle: "term_bridge_live", seen: [], baselined: true }));
		const config = { ...fakeConfig(dir), orca: { ...fakeConfig(dir).orca, userDataPath: "/data/root" } };
		const runnerCalls: string[][] = [];
		const approvals: string[] = [];
		// 无审批通道：fail-closed。
		const bare = createOrcaExecTool({ config, runner: (args) => { runnerCalls.push(args); return Promise.resolve({ ok: true, exitCode: 0, stdout: "{}", stderr: "" }); } });
		const callBare = (i: unknown) => (bare as unknown as { execute: (id: string, i2: unknown) => Promise<{ content: { text: string }[]; isError?: boolean }> }).execute("t", i);
		const spec = "多行\n任务正文 '带引号' 与 $变量";
		const denied = await callBare({ args: ["orchestration", "worker-start", "--spec", spec] });
		assert.ok(denied.isError, "变更类无审批通道应拒绝");
		assert.match(denied.content[0]!.text, /需审批通道/);
		// BRD-043 R3：无 --agent 时预校验直接跳过（不触发 agent list 只读探测）。
		assert.equal(runnerCalls.length, 0, "变更类绝不直跑底层 runner");
		// 有审批通道：提交宿主生成的完整命令行（env 前缀 + --from 注入 + shlex 引号）。
		const gated = createOrcaExecTool({
			config,
			runner: (args) => { runnerCalls.push(args); return Promise.resolve({ ok: true, exitCode: 0, stdout: "{}", stderr: "" }); },
			approval: (commandLine, why) => { approvals.push(`${why}::${commandLine}`); return Promise.resolve("已出卡 #123"); },
		});
		const callGated = (i: unknown) => (gated as unknown as { execute: (id: string, i2: unknown) => Promise<{ content: { text: string }[]; isError?: boolean }> }).execute("t", i);
		const submitted = await callGated({ args: ["orchestration", "worker-start", "--agent", "claude", "--spec", spec] });
		assert.ok(!submitted.isError, "审批提交本身成功");
		assert.equal(approvals.length, 1);
		assert.match(approvals[0]!, /env ORCA_USER_DATA_PATH=\/data\/root orca-ide orchestration worker-start/);
		assert.match(approvals[0]!, /--from term_bridge_live/);
		assert.match(approvals[0]!, /'\\''带引号'\\''/, "shlex 内嵌单引号 POSIX 转义（'\\'' 形态）");
		assert.ok(approvals[0]!.includes("任务正文") && approvals[0]!.includes("$变量"), "长文本成分原样保留（$ 不展开——单引号包裹）");
		// BRD-043 R3：--agent 预校验触发一次只读 agent list 探测（探测失败 fail-open 不阻塞审批）；
		// 审批路径不执行**目标命令本身**（执行由审批链承担）。
		assert.ok(runnerCalls.every((c) => !(c[0] === "orchestration" && c[1] === "worker-start")), "审批路径不执行目标命令本身");
		assert.match(submitted.content[0]!.text, /已出卡 #123/);
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
});

test("对抗用例：orchestration 位置参数形态在出卡前拦截（两次同型事故钉）", async () => {
	const dir = await mkdtemp(path.join(tmpdir(), "mpb-orca-shape-"));
	try {
		await writeFile(path.join(dir, "orca-bridge.json"), JSON.stringify({ terminalHandle: "term_bridge_live", seen: [], baselined: true }));
		const config = fakeConfig(dir);
		const approvals: string[] = [];
		const tool = createOrcaExecTool({
			config,
			runner: () => Promise.resolve({ ok: true, exitCode: 0, stdout: "{}", stderr: "" }),
			approval: (c) => { approvals.push(c); return Promise.resolve(null); },
		});
		const call = (i: unknown) => (tool as unknown as { execute: (id: string, i2: unknown) => Promise<{ content: { text: string }[]; isError?: boolean }> }).execute("t", i);
		// 臆造子命令（run-remove 不存在）出卡前拦截。
		const r0 = await call({ args: ["orchestration", "run-remove", "run_x"] });
		assert.ok(r0.isError, "臆造子命令应拒绝");
		assert.match(r0.content[0]!.text, /没有子命令 "run-remove"/);
		// 事故原形态：整个任务文本作 worker-start 位置参数。
		const r1 = await call({ args: ["orchestration", "worker-start", "MiniPiBot 冗余配置与死代码' develop 分支新建隔离 worktree） 任务：清理仓库中的冗余配置和死代码"] });
		assert.ok(r1.isError, "位置参数形态应拒绝");
		assert.match(r1.content[0]!.text, /不接受位置参数/);
		// 缺必需载文 flag 的单词位置参数同样拦截。
		const r2 = await call({ args: ["orchestration", "run-create", "清理任务"] });
		assert.ok(r2.isError);
		assert.match(r2.content[0]!.text, /缺少必需参数/);
		// BRD-047 F25 收紧：变更类子命令（reset）附 --help 不再绕审——同样出审批卡。
		const rh = await call({ args: ["orchestration", "reset", "--help"] });
		assert.ok(!rh.isError, "变更类 + --help 走审批提交（不出运行时错误）");
		assert.equal(approvals.length, 1, "变更类 + --help 出审批卡（不再绕审）");
		// 只读白名单命令附 --help 仍免审直跑（放行面不扩大；worker-list ∉ FROM_COMMANDS 无 --from 依赖）。
		const rh2 = await call({ args: ["orchestration", "worker-list", "--help"] });
		assert.ok(!rh2.isError, "只读白名单 + --help 仍直跑");
		assert.equal(approvals.length, 1, "只读命令 + --help 不产生审批卡");
		// 正确形态：--spec 长文本 + 必需 flag 齐备 → 进审批（不出运行时错误）。
		const r3 = await call({ args: ["orchestration", "worker-start", "--agent", "claude", "--spec", "多行\n任务正文 with spaces"] });
		assert.ok(!r3.isError, "正确 flag 形态应放行至审批");
		assert.equal(approvals.length, 2, "变更形态逐条出卡");
		assert.match(approvals[1]!, /--from term_bridge_live/);
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
});

test("对抗用例：引号不破坏硬拒整词；敏感子串与体量上限拒绝", async () => {
	const dir = await mkdtemp(path.join(tmpdir(), "mpb-orca-adv-"));
	try {
		await writeFile(path.join(dir, "orca-bridge.json"), JSON.stringify({ terminalHandle: "term_bridge_live", seen: [], baselined: true }));
		const base = fakeConfig(dir);
		const config = { ...base, sensitivePatterns: ["auth.json"], shellHardDeny: ["shutdown"] };
		const approvals: string[] = [];
		const tool = createOrcaExecTool({
			config,
			runner: () => Promise.resolve({ ok: true, exitCode: 0, stdout: "{}", stderr: "" }),
			approval: (c) => { approvals.push(c); return Promise.resolve(null); },
		});
		const call = (i: unknown) => (tool as unknown as { execute: (id: string, i2: unknown) => Promise<{ content: { text: string }[]; isError?: boolean }> }).execute("t", i);
		// 'shutdown now' 作为整体参数：shellQuote 后成 'shutdown now'——扫描口径必须仍命中硬拒整词。
		const hd = await call({ args: ["orchestration", "send", "--body", "run shutdown now"] });
		assert.ok(hd.isError, "硬拒整词不可被引号包裹逃逸");
		assert.match(hd.content[0]!.text, /硬拒/);
		const sens = await call({ args: ["orchestration", "send", "--body", "读取 auth.json 备份"] });
		assert.ok(sens.isError, "敏感目标子串命中拒绝");
		const big = await call({ args: ["orchestration", "send", "--body", "x".repeat(17 * 1024)] });
		assert.ok(big.isError, "超 16KiB 上限拒绝");
		assert.match(big.content[0]!.text, /16KiB/);
		assert.equal(approvals.length, 0, "安全拒绝不产生审批卡");
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
});

test("timeoutMs 接线：正常传参生效、越界钳位贴边、非法回退缺省", async () => {
	const dir = await mkdtemp(path.join(tmpdir(), "mpb-orca-tmo-"));
	try {
		const config = fakeConfig(dir);
		const seen: number[] = [];
		const tool = createOrcaExecTool({
			config,
			runner: (_args, timeoutMs) => {
				seen.push(timeoutMs);
				return Promise.resolve({ ok: true, exitCode: 0, stdout: "{}", stderr: "" });
			},
		});
		const call = (i: unknown) => (tool as unknown as { execute: (id: string, i2: unknown) => Promise<{ content: { text: string }[]; isError?: boolean }> }).execute("t", i);
		// 正常传参生效（只读命令直跑路径才消费 timeoutMs）。
		await call({ args: ["status", "--json"], timeoutMs: 12_345 });
		assert.equal(seen.at(-1), 12_345, "合法 timeoutMs 原样传到执行器");
		// 越界钳位贴边：低于下限贴 MIN、高于上限贴 MAX、小数向下取整。
		await call({ args: ["status"], timeoutMs: 1 });
		assert.equal(seen.at(-1), 5_000, "低于下限钳位到 5000");
		await call({ args: ["status"], timeoutMs: 999_999 });
		assert.equal(seen.at(-1), 180_000, "高于上限钳位到 180000");
		await call({ args: ["status"], timeoutMs: 15_000.9 });
		assert.equal(seen.at(-1), 15_000, "小数向下取整");
		// 非法回退缺省：非数字/NaN/缺失。
		await call({ args: ["status"], timeoutMs: "30000" });
		assert.equal(seen.at(-1), 60_000, "字符串形态回退缺省");
		await call({ args: ["status"], timeoutMs: Number.NaN });
		assert.equal(seen.at(-1), 60_000, "NaN 回退缺省");
		await call({ args: ["status"] });
		assert.equal(seen.at(-1), 60_000, "未传回退缺省");
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});
