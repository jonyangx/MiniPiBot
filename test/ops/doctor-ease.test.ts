/**
 * doctor ease 体检组（BRD-052 R8）行为测试：fake runner 注入，验证——
 * ① 未启用桥 → info 单行零探测；
 * ② CLI 候选全失败 → error + 修复指引（后续检查短路）；
 * ③ -V 自检 ok / 非零退出 warn；
 * ④ status 分型：healthy ok / recovering warn（未登录 + /login 指引）/ unreachable warn（常态静默）/ 解析失败宽容。
 */
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { easeDoctorChecks } from "../../src/ops/doctor-ease.ts";
import { fakeConfig } from "../helpers.ts";

type Runner = (opts: { bin: string; timeoutMs?: number }, args: string[]) => Promise<{ ok: boolean; exitCode: number | null; stdout: string; stderr: string; error?: string }>;

/** 探测确定性：config.ease.bin 指向真实存在的可执行占位文件（probeExecutable 只做 lstat+access，不执行）。 */
function withFakeBin(stateDir: string, enabled: boolean) {
	const config = fakeConfig(stateDir);
	const bin = path.join(stateDir, "fake-ease-cli");
	writeFileSync(bin, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
	chmodSync(bin, 0o755);
	return { config: { ...config, ease: { ...config.ease, bridgeEnabled: enabled, bin } }, bin };
}

test("doctor ease：未启用 → info 单行（零探测）", async () => {
	const config = fakeConfig("/tmp/mpb-doctor-ease-off");
	const checks = await easeDoctorChecks({ ...config, ease: { ...config.ease, bridgeEnabled: false } }, { cliRunner: async () => { throw new Error("不应探测"); } });
	assert.equal(checks.length, 1);
	assert.equal(checks[0]!.status, "info");
	assert.match(checks[0]!.detail, /未启用/);
});

test("doctor ease：CLI 候选全失败 → error + 修复指引；后续检查短路", async () => {
	const config = fakeConfig("/tmp/mpb-doctor-ease-nocli");
	const checks = await easeDoctorChecks(
		{ ...config, ease: { ...config.ease, bridgeEnabled: true, bin: "mpb-no-such-ease-cli" } },
		{ cliRunner: async () => { throw new Error("不应执行"); }, fallbackBins: [] },
	);
	assert.equal(checks.length, 1, "CLI 缺失短路");
	assert.equal(checks[0]!.status, "error");
	assert.match(checks[0]!.detail, /候选探测全失败/);
	assert.match(checks[0]!.suggestion ?? "", /MINIPIBOT_EASE_BIN/);
});

test("doctor ease：-V 自检与 status 分型（healthy ok / recovering 未登录 warn / unreachable warn / 解析失败宽容）", async () => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-doctor-ease-probe-"));
	try {
		const { config } = withFakeBin(dir, true);
		const okRunner: Runner = async (_opts, args) => {
			if (args[0] === "-V") return { ok: true, exitCode: 0, stdout: "0.9.2\n", stderr: "" };
			if (args[0] === "status") return { ok: true, exitCode: 0, stdout: JSON.stringify({ state: "healthy", message: "" }), stderr: "" };
			throw new Error(`unexpected ${args.join(" ")}`);
		};
		const healthy = await easeDoctorChecks(config, { cliRunner: okRunner });
		assert.equal(healthy.filter((c) => c.status === "ok").length, 3, "CLI/自检/服务端全 ok");
		assert.match(healthy.find((c) => c.id === "ease-server")!.detail, /已登录/);

		const recovering = await easeDoctorChecks(config, {
			cliRunner: async (_o, args) => args[0] === "-V"
				? { ok: true, exitCode: 0, stdout: "0.9.2", stderr: "" }
				: { ok: true, exitCode: 0, stdout: JSON.stringify({ state: "recovering", message: "尚未登录" }), stderr: "" },
		});
		const rec = recovering.find((c) => c.id === "ease-server")!;
		assert.equal(rec.status, "warn");
		assert.match(rec.detail, /未登录/);
		assert.match(rec.suggestion ?? "", /\/login/);

		const unreachable = await easeDoctorChecks(config, {
			cliRunner: async (_o, args) => args[0] === "-V"
				? { ok: true, exitCode: 0, stdout: "0.9.2", stderr: "" }
				: { ok: false, exitCode: 7, stdout: "", stderr: "connect ECONNREFUSED" },
		});
		const un = unreachable.find((c) => c.id === "ease-server")!;
		assert.equal(un.status, "warn", "不可达是常态静默（warn 不 error）");
		assert.match(un.detail, /ECONNREFUSED|不可达/);

		const badShape = await easeDoctorChecks(config, {
			cliRunner: async (_o, args) => args[0] === "-V"
				? { ok: true, exitCode: 0, stdout: "0.9.2", stderr: "" }
				: { ok: true, exitCode: 0, stdout: "not-json{{", stderr: "" },
		});
		assert.equal(badShape.find((c) => c.id === "ease-server")!.status, "warn", "解析失败宽容不猜");

		const badVer = await easeDoctorChecks(config, {
			cliRunner: async (_o, args) => args[0] === "-V"
				? { ok: false, exitCode: 1, stdout: "", stderr: "cannot execute" }
				: { ok: true, exitCode: 0, stdout: JSON.stringify({ state: "healthy" }), stderr: "" },
		});
		assert.equal(badVer.find((c) => c.id === "ease-cli-version")!.status, "warn", "-V 失败 fail-open warn");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
