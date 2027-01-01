/**
 * BRD-043 R1：doctor orca 体检组测试。
 * - 未启用桥 → info 单行（零打扰不探测）；
 * - CLI 候选全失败 → error + 候选清单 + 可照抄修复命令（X1 锚点）；
 * - CLI 命中 + --version/serve 探测 ok/warn（fail-open 注入 cliRunner）；
 * - 数据根不可写 → error。
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { orcaDoctorChecks } from "../../src/ops/doctor-orca.ts";
import { fakeConfig } from "../helpers.ts";

type CliRunner = (opts: { bin: string; userDataPath?: string; timeoutMs?: number }, args: string[]) => Promise<{ ok: boolean; exitCode: number | null; stdout: string; stderr: string; error?: string }>;

/** 机器无关确定性：PATH 隔离 + stub 可执行注入（2026-12-28 实发——写测试的机器 /usr/local/bin/orca-ide 在场，无 orca 的机器 resolveOrcaBin 早退致 serve/数据根检查项缺失）。 */
function stubBinDir(): string {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-doc-orca-stub-"));
	mkdirSync(path.join(dir, "bin"), { recursive: true });
	const stub = path.join(dir, "bin", "orca-ide");
	writeFileSync(stub, "#!/bin/sh\nexit 0\n");
	chmodSync(stub, 0o755);
	return path.join(dir, "bin");
}

function withIsolatedPath<T>(dir: string, fn: () => Promise<T>): Promise<T> {
	const saved = process.env.PATH;
	process.env.PATH = dir;
	return fn().finally(() => { process.env.PATH = saved; });
}

test("R1: 未启用桥 → info 单行零打扰", async () => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-doc-orca-"));
	try {
		const checks = await orcaDoctorChecks(fakeConfig(dir));
		assert.equal(checks.length, 1);
		assert.equal(checks[0]!.id, "orca-bridge");
		assert.equal(checks[0]!.status, "info");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("R1: CLI 候选全失败 → error + 候选清单 + 修复指引", async () => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-doc-orca-"));
	try {
		const emptyDir = mkdtempSync(path.join(tmpdir(), "mpb-doc-orca-empty-"));
		const config = { ...fakeConfig(dir), orca: { ...fakeConfig(dir).orca, bridgeEnabled: true, bin: "/nonexistent/orca-ide", userDataPath: undefined } };
		// PATH 与 fallback 注入空目录（本机 /usr/local/bin/orca-ide 真实存在，须隔离）。
		const saved = process.env.PATH;
		process.env.PATH = emptyDir;
		try {
			const checks = await orcaDoctorChecks(config, { probeCli: false, fallbackBins: [path.join(emptyDir, "orca"), path.join(emptyDir, "orca-ide")] });
			const cli = checks.find((c) => c.id === "orca-cli");
			assert.ok(cli, "有 orca-cli 项");
			assert.equal(cli!.status, "error");
			assert.match(cli!.detail, /候选探测全失败/);
			assert.match(cli!.suggestion ?? "", /sudo ln -sf/, "附可照抄修复命令");
			// CLI 失败即全断：后续检查无意义。
			assert.equal(checks.length, 1, "早退不产生后续项");
		} finally {
			process.env.PATH = saved;
			rmSync(emptyDir, { recursive: true, force: true });
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("R1: CLI 命中（PATH 回退）+ version ok + serve ok + 数据根可写", async () => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-doc-orca-"));
	try {
		const dataRoot = path.join(dir, "orca-data");
		mkdirSync(dataRoot, { recursive: true });
		const config = { ...fakeConfig(dir), orca: { ...fakeConfig(dir).orca, bridgeEnabled: true, bin: "orca-ide", userDataPath: dataRoot } };
		const fakeRunner: CliRunner = async (opts, args) => {
			if (args[0] === "--version") return { ok: true, exitCode: 0, stdout: "orca 1.4.316\n", stderr: "" };
			if (args[0] === "status") return { ok: true, exitCode: 0, stdout: "{\"ok\":true}", stderr: "" };
			return { ok: true, exitCode: 0, stdout: "", stderr: "" };
		};
		const binDir = stubBinDir();
		try {
			await withIsolatedPath(binDir, async () => {
				const checks = await orcaDoctorChecks(config, { cliRunner: fakeRunner, fallbackBins: [path.join(binDir, "orca"), path.join(binDir, "orca-ide")] });
				assert.ok(checks.some((c) => c.id === "orca-cli" && c.status === "ok"), "CLI ok（stub 注入命中）");
				assert.ok(checks.some((c) => c.id === "orca-cli-version" && c.status === "ok" && /orca 1\.4\.316/.test(c.detail)), "version ok");
				assert.ok(checks.some((c) => c.id === "orca-serve" && c.status === "ok"), "serve ok");
				assert.ok(checks.some((c) => c.id === "orca-data-root" && c.status === "ok"), "数据根 ok");
			});
		} finally {
			rmSync(path.dirname(binDir), { recursive: true, force: true });
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("R1: serve 不可达 → warn（不 error——常态静默口径）", async () => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-doc-orca-"));
	try {
		const config = { ...fakeConfig(dir), orca: { ...fakeConfig(dir).orca, bridgeEnabled: true, bin: "orca-ide", userDataPath: undefined } };
		const fakeRunner: CliRunner = async (opts, args) => {
			if (args[0] === "--version") return { ok: true, exitCode: 0, stdout: "orca 1.4\n", stderr: "" };
			if (args[0] === "status") return { ok: false, exitCode: 0, stdout: "", stderr: "error: runtime_unavailable: orcad not reachable" };
			return { ok: true, exitCode: 0, stdout: "", stderr: "" };
		};
		const binDir = stubBinDir();
		try {
			await withIsolatedPath(binDir, async () => {
				const checks = await orcaDoctorChecks(config, { cliRunner: fakeRunner, fallbackBins: [path.join(binDir, "orca"), path.join(binDir, "orca-ide")] });
				const serve = checks.find((c) => c.id === "orca-serve");
				assert.ok(serve);
				assert.equal(serve!.status, "warn");
				assert.match(serve!.detail, /runtime_unavailable/);
			});
		} finally {
			rmSync(path.dirname(binDir), { recursive: true, force: true });
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("R1: 数据根不可写 → error", async () => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-doc-orca-"));
	try {
		const dataRoot = path.join(dir, "orca-ro");
		mkdirSync(dataRoot, { recursive: true });
		chmodSync(dataRoot, 0o500); // 只读目录（r-x）
		const config = { ...fakeConfig(dir), orca: { ...fakeConfig(dir).orca, bridgeEnabled: true, bin: "orca-ide", userDataPath: dataRoot } };
		const fakeRunner: CliRunner = async (opts, args) => ({ ok: true, exitCode: 0, stdout: "x", stderr: "" });
		const binDir = stubBinDir();
		try {
			await withIsolatedPath(binDir, async () => {
				const checks = await orcaDoctorChecks(config, { cliRunner: fakeRunner, fallbackBins: [path.join(binDir, "orca"), path.join(binDir, "orca-ide")] });
				const root = checks.find((c) => c.id === "orca-data-root");
				assert.ok(root);
				assert.equal(root!.status, "error");
			});
		} finally {
			chmodSync(path.join(dir, "orca-ro"), 0o700);
			rmSync(path.dirname(binDir), { recursive: true, force: true });
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
