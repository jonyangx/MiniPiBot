import assert from "node:assert/strict";
import { test } from "node:test";
import { resetOrcaBinCache } from "../../src/ops/orca-cli-resolve.ts";
import { runOrcaCli } from "../../src/ops/orca-bridge.ts";

/**
 * BRD-047 F14：runOrcaCli 子进程 stdout/stderr 无上限累积（`out += d.toString()`）——
 * 与全库其它 exec 点口径不一致（update-worker 4MiB、coding-exec 128KiB、orca-status
 * 256KiB）；30s 超时窗口内 CLI 刷屏可耗尽 Pi 内存（评审 F14）。修复方向：复用
 * coding-exec runProcess 的截断 capture 模式（超限截断 + 显式标记），不另造截断逻辑。
 */

const OVER = 2 * 1024 * 1024; // 明确大于既定 256KiB 口径的体量（2MiB）

test("F14：runOrcaCli stdout/stderr 超限截断——不再无界累积（评审 F14）", async () => {
	resetOrcaBinCache();
	const res = await runOrcaCli(
		{ bin: process.execPath },
		["-e", `process.stdout.write("o".repeat(${OVER})); process.stderr.write("e".repeat(${OVER}));`],
	);
	assert.equal(res.exitCode, 0, `注入程序正常退出（实际 exit=${res.exitCode} error=${res.error}）`);
	assert.ok(
		Buffer.byteLength(res.stdout) <= 300 * 1024,
		`stdout 应截断在 256KiB 口径上限附近（实际 ${Buffer.byteLength(res.stdout)} 字节——无界累积即本缺陷）`,
	);
	assert.match(res.stdout, /truncated/, "stdout 截断须带显式标记（JSON 损坏时可诊断）");
	assert.ok(
		Buffer.byteLength(res.stderr) <= 300 * 1024,
		`stderr 应截断在口径上限附近（实际 ${Buffer.byteLength(res.stderr)} 字节）`,
	);
	assert.match(res.stderr, /truncated/, "stderr 截断须带显式标记");
});

test("F14：上限内输出原样保留——不误伤正常 JSON 轮询", async () => {
	resetOrcaBinCache();
	const res = await runOrcaCli(
		{ bin: process.execPath },
		["-e", `process.stdout.write(JSON.stringify({ ok: true })); process.stderr.write("warn line\\n");`],
	);
	assert.equal(res.exitCode, 0);
	assert.equal(res.stdout, '{"ok":true}', "上限内 stdout 逐字节保留");
	assert.equal(res.stderr, "warn line\n", "上限内 stderr 原样保留");
	assert.doesNotMatch(res.stdout + res.stderr, /truncated/, "未超限不得带截断标记");
});
