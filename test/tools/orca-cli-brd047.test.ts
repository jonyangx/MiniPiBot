/**
 * BRD-047 F25 回归：tools/orca-cli.ts isReadOnly 审批门禁 fail-open 收紧。
 *
 * 缺陷：`if (args.includes("--help")) return true;` 对任何含 --help 的 argv 无条件判只读——
 * 变更类命令携带 --help 字样即绕过审批卡直跑（门禁正确性外包给「外部 orca-ide 会先短路
 * --help」这一不可验证假设，fail-open）。
 *
 * 修法（随后提交）：删除 --help 无条件放行，只读性唯一判据收敛到 READONLY 白名单前缀匹配
 * （按子命令 schema 校验只读性）——只读命令附 --help 仍直跑（前缀命中，放行面不扩大），
 * 变更命令附 --help 一律走审批（拒绝面生效）。
 */
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createOrcaExecTool } from "../../tools/orca-cli.ts";
import { fakeConfig } from "../helpers.ts";

type Exec = (input: unknown) => Promise<{ content: { type: string; text: string }[]; isError?: boolean }>;

function toolWith(config: ReturnType<typeof fakeConfig>, calls: string[][], approvals: string[]): Exec {
	const tool = createOrcaExecTool({
		config,
		runner: (args) => {
			calls.push(args);
			return Promise.resolve({ ok: true, exitCode: 0, stdout: "{\"ok\":true}", stderr: "" });
		},
		approval: (commandLine) => {
			approvals.push(commandLine);
			return Promise.resolve("已出卡 #F25");
		},
	});
	return (input) => (tool as unknown as { execute: (id: string, i: unknown) => Promise<{ content: { type: string; text: string }[]; isError?: boolean }> }).execute("t", input);
}

test("F25 RED：变更类子命令附 --help 不再绕过审批直跑（reset 形态，评审缺陷锁定）", async () => {
	const calls: string[][] = [];
	const approvals: string[] = [];
	const exec = toolWith(fakeConfig("/tmp/mpb-orca-f25-reset"), calls, approvals);
	// 缺陷形态：变更类子命令（reset）尾部附 --help——旧判定 args.includes("--help") 即只读直跑零卡。
	const r = await exec({ args: ["orchestration", "reset", "--help"] });
	assert.ok(!r.isError, "有审批通道时不出运行时错误");
	assert.equal(approvals.length, 1, `变更命令 + --help 必须出审批卡（旧判定零卡绕审）: ${r.content[0]!.text.slice(0, 120)}`);
	assert.equal(calls.length, 0, "审批前不得直跑底层 runner（旧判定把变更命令直接执行）");
});

test("F25 RED：派发命令正文携带 --help 不再直跑（worker-start 形态，最高危绕审锁定）", async () => {
	const dir = await mkdtemp(path.join(tmpdir(), "mpb-orca-f25-"));
	try {
		await writeFile(path.join(dir, "orca-bridge.json"), JSON.stringify({ terminalHandle: "term_f25_live", seen: [], baselined: true }));
		const calls: string[][] = [];
		const approvals: string[] = [];
		const exec = toolWith(fakeConfig(dir), calls, approvals);
		// 真实派发 argv 尾部走私 --help——旧判定把整条 worker-start 直接执行（审批完全旁路）。
		const r = await exec({ args: ["orchestration", "worker-start", "--spec", "短任务文本", "--help"] });
		assert.ok(!r.isError, "有审批通道时不出运行时错误");
		assert.equal(approvals.length, 1, `派发命令 + --help 必须出审批卡: ${r.content[0]!.text.slice(0, 120)}`);
		assert.ok(
			calls.every((c) => !(c[0] === "orchestration" && c[1] === "worker-start")),
			`审批前不得直跑派发命令本身: ${JSON.stringify(calls).slice(0, 200)}`,
		);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("F25 正反两路：只读白名单命令附 --help 仍免审直跑（放行面不扩大）", async () => {
	const calls: string[][] = [];
	const approvals: string[] = [];
	const exec = toolWith(fakeConfig("/tmp/mpb-orca-f25-ro"), calls, approvals);
	// worker-list ∈ READONLY 且 ∉ FROM_COMMANDS（无 --from 注入依赖）；status 同。
	const r1 = await exec({ args: ["orchestration", "worker-list", "--help"] });
	assert.ok(!r1.isError, `只读白名单 + --help 仍直跑: ${r1.content[0]!.text.slice(0, 120)}`);
	const r2 = await exec({ args: ["status", "--help"] });
	assert.ok(!r2.isError);
	assert.equal(approvals.length, 0, "只读命令 + --help 不产生审批卡");
	assert.deepEqual(calls, [["orchestration", "worker-list", "--help"], ["status", "--help"]], "只读命令真实直跑底层 runner");
});
