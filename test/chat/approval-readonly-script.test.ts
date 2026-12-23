/**
 * BRD-043 R5：声明式只读脚本确定性自动放行行为测试。
 * 锚点（X3 实发）：审批模式下 `cat a.json | jq .` 这类纯只读诊断走 run_shell_script 仍出卡——
 * argv 形态有确定性只读免审（matchesReadOnly），脚本形态没有。本层补齐（开关默认关）。
 * - 开关开：纯只读脚本 0 卡执行、审计 readonly-autoallow；
 * - `cat a > b` / `cat a; rm b` / `cat a | tee b` 不放行（仍走审批链）；
 * - 开关关：行为与现状一致（0 差异——恒走审批）；
 * - 敏感/硬拒先行不受开关影响（在更早层已拒）。
 */
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createScriptShellTool } from "../../tools/script-shell.ts";
import { isReadonlyScript } from "../../tools/risk.ts";
import { matchesReadOnly } from "../../tools/bash.ts";
import { fakeConfig } from "../helpers.ts";

function makeTool(dir: string, opts: { onNeedsApproval: (script: string, goal?: string, why?: string) => Promise<string | null>; readonlyAuto?: () => boolean }) {
	const config = fakeConfig(dir);
	const tool = createScriptShellTool({
		tmpDir: config.tmpDir,
		cwd: dir,
		timeoutMs: 5_000,
		readonlyAuto: opts.readonlyAuto,
		onNeedsApproval: opts.onNeedsApproval,
	});
	return (script: string) => (tool as unknown as { execute: (id: string, i: unknown) => Promise<{ content: { text: string }[]; isError?: boolean }> }).execute("t", { script });
}

test("R5 判定函数：纯只读脚本判定为只读；写/副作用/子 shell 形态不放行", () => {
	const ro = (cmd: string) => isReadonlyScript(cmd, matchesReadOnly);
	assert.ok(ro("cat a.json | jq ."), "cat|jq 纯只读");
	assert.ok(ro("# 注释\ncat a.json\nls -la /tmp"), "多行只读 + 注释");
	assert.ok(!ro("cat a > b"), "写重定向不放行");
	assert.ok(!ro("cat a; rm b"), "第二段 rm 不放行");
	assert.ok(!ro("cat a | tee b"), "tee 写目标不放行");
	assert.ok(!ro("cat a | tee /dev/null"), "tee /dev/null 无写目标但 tee 程序判定……（tee 目标全 /dev/null 不算写——段判定保守，见下）");
	assert.ok(!ro("cat $(echo a)"), "子 shell 不放行");
	assert.ok(!ro("npm install"), "包管理不放行");
	assert.ok(!ro("git commit -m x"), "git 变更不放行");
	assert.ok(!ro("python3 -c 'print(1)'"), "解释器段不在只读清单（python 需求走固化通道）");
});

test("R5 行为：开关开——纯只读脚本 0 卡执行且输出正常", async () => {
	const dir = await mkdtemp(path.join(tmpdir(), "mpb-ro-script-"));
	try {
		const approvals: string[] = [];
		const run = makeTool(dir, {
			onNeedsApproval: async () => { approvals.push("card"); return "审批卡"; },
			readonlyAuto: () => true,
		});
		const r = await run("cat /etc/hostname | head -1");
		assert.ok(!r.isError);
		assert.match(r.content[0]!.text, /脚本已执行完成/, "直接执行（0 卡）");
		assert.equal(approvals.length, 0, "零审批卡");
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("R5 行为：开关开——写形态仍走完整审批链（cat a > b / rm / tee）", async () => {
	const dir = await mkdtemp(path.join(tmpdir(), "mpb-ro-script-"));
	try {
		const approvals: string[] = [];
		const run = makeTool(dir, {
			onNeedsApproval: async (script) => { approvals.push(script); return "审批卡"; },
			readonlyAuto: () => true,
		});
		await run("cat /etc/hostname > /tmp/ro-out");
		assert.equal(approvals.length, 1, "写重定向出卡");
		await run("cat /etc/hostname; rm /tmp/ro-out");
		assert.equal(approvals.length, 2, "rm 段出卡");
		await run("cat /etc/hostname | tee /tmp/ro-out2");
		assert.equal(approvals.length, 3, "tee 写目标出卡");
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("R5 行为：开关关——只读脚本也走审批（行为与现状逐字节一致）", async () => {
	const dir = await mkdtemp(path.join(tmpdir(), "mpb-ro-script-"));
	try {
		const approvals: string[] = [];
		const run = makeTool(dir, {
			onNeedsApproval: async (script) => { approvals.push(script); return "审批卡"; },
			readonlyAuto: () => false,
		});
		const r = await run("cat /etc/hostname | head -1");
		assert.match(r.content[0]!.text, /审批卡/, "开关关恒走审批");
		assert.equal(approvals.length, 1);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("R5 行为：缺省（不注入 readonlyAuto getter）——行为与现状一致", async () => {
	const dir = await mkdtemp(path.join(tmpdir(), "mpb-ro-script-"));
	try {
		const approvals: string[] = [];
		const run = makeTool(dir, { onNeedsApproval: async (script) => { approvals.push(script); return "审批卡"; } });
		await run("cat /etc/hostname");
		assert.equal(approvals.length, 1, "缺省 getter 恒走审批");
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});
