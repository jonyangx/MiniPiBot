import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { executeCodeScript } from "../../tools/execute-code.ts";
import { localCodingBackend } from "../../tools/coding-backend.ts";
import { fakeConfig } from "../helpers.ts";

function deps(overrides?: { sensitive?: string[]; hardDeny?: string[] }): Parameters<typeof executeCodeScript>[0] {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-exec-"));
	void dir;
	return {
		config: { ...fakeConfig(process.cwd()), sensitivePatterns: overrides?.sensitive ?? [], shellHardDeny: overrides?.hardDeny ?? [] },
		backend: localCodingBackend(),
		timeoutMs: 60_000,
	};
}

test("execute_code：结构化结果固定头（exit_code/status/backend）两后端同格式", async () => {
	const output = await executeCodeScript(deps(), { script: "echo hello; exit 0" });
	assert.match(output, /^exit_code=0 status=succeeded backend=local/);
	assert.match(output, /hello/);
	const failing = await executeCodeScript(deps(), { script: "echo oops >&2; exit 3" });
	assert.match(failing, /^exit_code=3 status=succeeded backend=local/, "非零退出仍按调用成功结算（结构化结果携带退出码）");
	assert.match(failing, /oops/);
});

test("execute_code：门禁链同管——敏感/硬拒拒绝（0 执行）进结构化输出", async () => {
	const sensitive = await executeCodeScript(deps({ sensitive: ["auth.json"] }), { script: "cat auth.json" });
	assert.match(sensitive, /^exit_code=1/);
	assert.match(sensitive, /DENIED.*敏感目标/);
	const hard = await executeCodeScript(deps({ hardDeny: ["reboot"] }), { script: "reboot" });
	assert.match(hard, /FORBIDDEN.*硬拒绝/);
});

test("execute_code：参数边界（空脚本/超 64KiB/非 bash 语言）", async () => {
	await assert.rejects(executeCodeScript(deps(), { script: "   " }), /脚本为空/);
	const big = "x".repeat(64 * 1024 + 1);
	await assert.rejects(executeCodeScript(deps(), { script: big }), /65536 字节/);
	await assert.rejects(executeCodeScript(deps(), { script: "print(1)", language: "python" as never }), /仅支持 bash/);
});

test("execute_code：超预算脚本被 SIGKILL（timeoutMs 钳制生效）", async () => {
	const started = Date.now();
	await assert.rejects(
		executeCodeScript({ ...deps(), timeoutMs: 600 }, { script: "sleep 30" }),
		/超时/,
	);
	assert.ok(Date.now() - started < 10_000, "超时应快速终止而非等满 sleep");
});

test("execute_code：取消贯通（abort → SIGKILL 进程组，≤2s 内返回）", async () => {
	const controller = new AbortController();
	const started = Date.now();
	setTimeout(() => controller.abort(), 300);
	await assert.rejects(
		executeCodeScript(deps(), { script: "sleep 30" }, controller.signal),
		/已取消|abort/i,
	);
	assert.ok(Date.now() - started < 2_500, `取消应 ≤2s 内 SIGKILL（实际 ${Date.now() - started}ms）`);
});

test("execute_code 的待批请求保留实际工作区和执行后端", async () => {
	const cwd = path.join(tmpdir(), "fixture-workspace");
	const output = await executeCodeScript({
		...deps(),
		cwd,
		backend: {
			name: "ssh", approvalTarget: "fixture-target",
			run: async () => assert.fail("等待批准时不可执行"),
		},
		bashGate: {
			requestApproval: async (_command, _why, snapshot) => {
				assert.equal(snapshot?.cwd, cwd);
				assert.equal(snapshot?.workspaceRoot, cwd);
				assert.equal(snapshot?.backend, "ssh");
				assert.equal(snapshot?.backendTarget, "fixture-target");
				return "待批";
			},
		},
	}, { script: "printf fixture; true" });
	assert.match(output, /^exit_code=1/);
	assert.match(output, /待批/);
});
