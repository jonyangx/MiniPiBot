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
		const r2 = await call({ args: ["orchestration", "reply", "--id", "m1", "--body", "答案", "--from", "term_explicit_ok"] });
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

test("非零退出码结构化回传 stderr 尾部；长文本参数原样成 argv 元素", async () => {
	const calls: string[][] = [];
	const dir = await mkdtemp(path.join(tmpdir(), "mpb-orca-spec-"));
	try {
		await writeFile(path.join(dir, "orca-bridge.json"), JSON.stringify({ terminalHandle: "term_bridge_live", seen: [], baselined: true }));
		const config = fakeConfig(dir);
		const tool = createOrcaExecTool({
			config,
			runner: (args) => {
				calls.push(args);
				if (args.includes("--spec")) return Promise.resolve({ ok: false, exitCode: 1, stdout: "", stderr: "line1\nerror: invalid_argument: boom" });
				return Promise.resolve({ ok: true, exitCode: 0, stdout: "plain text", stderr: "" });
			},
		});
	const spec = "多行\n任务正文 '带引号' 与 $变量";
	// SDK execute 第 5 参为 ExtensionToolContext（可选）；测试直调绕过 SDK 适配层。
	const call = (input: unknown) => (tool as unknown as { execute: (id: string, i: unknown) => Promise<{ content: { text: string }[]; isError?: boolean }> }).execute("t", input);
	const r1 = await call({ args: ["orchestration", "worker-start", "--spec", spec] });
	const sent = calls[0]!;
	assert.equal(sent[sent.indexOf("--spec") + 1], spec, "长文本单元素直传，不经 shell 拆解");
	const r2 = await call({ args: ["orchestration", "worker-start", "--spec", spec] });
	assert.ok(r2.isError);
	assert.match(r2.content[0]!.text, /invalid_argument: boom/);
	assert.match(r2.content[0]!.text, /exit 1/);
	const r3 = await call({ args: ["status"] });
	assert.match(r3.content[0]!.text, /plain text/, "非 JSON 输出原样返回");
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});
