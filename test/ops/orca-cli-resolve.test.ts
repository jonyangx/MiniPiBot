/**
 * BRD-043 R1：orca CLI 多路径探测回退行为测试。
 * - 显式 bin 死链 → PATH 双名/常见安装位置候选逐个跳过，命中者可用；
 * - 全部候选失败 → bin=undefined + 探测清单（供 status/doctor 修复指引）；
 * - env ORCA_BIN / ORCA_IDE_BIN 优先（与 skill 侧 orca-tasks resolve_bin 同口径）；
 * - 进程缓存：成功命中后二次解析零探测；失败不缓存（修复后自动恢复）。
 * 真实历史锚点（X1）：/usr/local/bin/orca-ide 死链 30 分钟全断，只能用户手动修。
 * 注：PATH 与 fallbackBins 均注入临时目录（本机 /usr/local/bin/orca-ide 真实存在，测试必须确定性）。
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { ORCA_FALLBACK_BINS, orcaBinRepairHint, resetOrcaBinCache, resolveOrcaBin } from "../../src/ops/orca-cli-resolve.ts";

function makeBin(dir: string, name: string, executable = true): string {
	const p = path.join(dir, name);
	writeFileSync(p, "#!/bin/sh\nexit 0\n", { mode: executable ? 0o755 : 0o644 });
	return p;
}

/** 确定性解析：PATH 与 fallbackBins 均指向空临时目录（隔离真实系统 orca）。 */
function isolatedResolve(opts: { bin?: string; env?: Record<string, string | undefined>; pathDir?: string; fallbackDir?: string; noCache?: boolean }) {
	const emptyDir = mkdtempSync(path.join(tmpdir(), "mpb-orca-empty-"));
	const saved = process.env.PATH;
	process.env.PATH = opts.pathDir ?? emptyDir;
	try {
		return resolveOrcaBin({
			bin: opts.bin,
			env: { ORCA_BIN: undefined, ORCA_IDE_BIN: undefined, ...opts.env },
			noCache: opts.noCache ?? true,
			// fallback 清单注入空目录（防真实 /usr/local/bin/orca-ide 干扰）。
			fallbackBins: [path.join(opts.fallbackDir ?? emptyDir, "orca"), path.join(opts.fallbackDir ?? emptyDir, "orca-ide")],
		});
	} finally {
		process.env.PATH = saved;
		rmSync(emptyDir, { recursive: true, force: true });
	}
}

test("R1: 显式 bin 死链（绝对路径）→ 全部候选失败返回探测清单（X1 锚点复现）", () => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-orca-res-"));
	try {
		const dead = path.join(dir, "dead-orca");
		symlinkSync(path.join(dir, "nonexistent-target"), dead);
		const r = isolatedResolve({ bin: dead });
		assert.equal(r.bin, undefined, "死链 + 无候选 → bin undefined");
		const hit = r.probed.find((p) => p.candidate === dead);
		assert.ok(hit, "死链本体应在探测清单");
		assert.match(hit!.error ?? "", /死链/, "死链候选应标死链原因");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("R1: 显式 bin 失效 → PATH 双名回退命中（候选逐个跳过）", () => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-orca-res-"));
	try {
		makeBin(dir, "orca"); // PATH 上有 orca（CLI 改名后的新名）；bin 指向同目录 bad-bin（可执行但非 orca）
		const bad = path.join(dir, "bad-bin");
		writeFileSync(bad, "x", { mode: 0o755 });
		// bin 为 PATH 名 orca-ide（PATH 上缺失）→ PATH 双名回退 orca 命中。
		const r = isolatedResolve({ bin: "orca-ide", pathDir: dir });
		assert.ok(r.bin, "PATH 双名回退应命中");
		assert.equal(r.source, "path", "命中通道 = PATH");
		assert.ok(r.bin!.endsWith("orca"));
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("R1: env ORCA_BIN / ORCA_IDE_BIN 优先于 config bin（skill 侧同口径）", () => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-orca-res-"));
	try {
		const bin = makeBin(dir, "custom-orca");
		const r = isolatedResolve({ bin: "orca-ide", env: { ORCA_BIN: bin } });
		assert.equal(r.bin, bin);
		assert.equal(r.source, "env-bin");
		const r2 = isolatedResolve({ bin: "orca-ide", env: { ORCA_IDE_BIN: bin } });
		assert.equal(r2.bin, bin);
		assert.equal(r2.source, "env-bin");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("R1: 常见安装位置回退命中（PATH 全空场景）", () => {
	const pathDir = mkdtempSync(path.join(tmpdir(), "mpb-orca-res-path-"));
	const fallbackDir = mkdtempSync(path.join(tmpdir(), "mpb-orca-res-fb-"));
	try {
		const fb = makeBin(fallbackDir, "orca");
		const saved = process.env.PATH;
		process.env.PATH = pathDir; // PATH 上无任何 orca
		try {
			const r = resolveOrcaBin({
				bin: "orca-ide",
				env: { ORCA_BIN: undefined, ORCA_IDE_BIN: undefined },
				noCache: true,
				fallbackBins: [path.join(fallbackDir, "orca"), path.join(fallbackDir, "orca-ide")],
			});
			assert.equal(r.bin, fb, "fallback 命中（PATH 全空）");
			assert.equal(r.source, "fallback");
		} finally {
			process.env.PATH = saved;
		}
	} finally {
		rmSync(pathDir, { recursive: true, force: true });
		rmSync(fallbackDir, { recursive: true, force: true });
	}
});

test("R1: 无执行权限候选跳过（EACCES）", () => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-orca-res-"));
	try {
		const noExec = path.join(dir, "orca");
		writeFileSync(noExec, "x", { mode: 0o644 });
		const r = isolatedResolve({ bin: "orca-ide", pathDir: dir });
		const hit = r.probed.find((p) => p.candidate === noExec);
		assert.ok(hit, "无执行权限候选应在清单");
		assert.match(hit!.error ?? "", /无执行权限/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("R1: 成功解析进程缓存；失败不缓存（修复后自动恢复）", () => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-orca-res-"));
	try {
		const bin = makeBin(dir, "orca");
		resetOrcaBinCache();
		const saved = process.env.PATH;
		process.env.PATH = dir;
		try {
			const r1 = resolveOrcaBin({ bin: "orca-ide", env: { ORCA_BIN: undefined, ORCA_IDE_BIN: undefined }, fallbackBins: [] });
			assert.ok(r1.bin, "首次解析命中（写缓存）");
			const r2 = resolveOrcaBin({ bin: "whatever", env: {}, fallbackBins: [] });
			assert.equal(r2.source, "cache", "二次解析走缓存（零探测）");
			assert.equal(r2.bin, r1.bin);
			// 失败不缓存：删掉可执行文件、清缓存后解析失败；补回后（无缓存态）再解析命中。
			rmSync(bin);
			resetOrcaBinCache();
			const r3 = resolveOrcaBin({ bin: "orca-ide", env: { ORCA_BIN: undefined, ORCA_IDE_BIN: undefined }, fallbackBins: [] });
			assert.equal(r3.bin, undefined, "候选消失后解析失败");
			resetOrcaBinCache();
			const r4 = resolveOrcaBin({ bin: "orca-ide", env: { ORCA_BIN: undefined, ORCA_IDE_BIN: undefined }, fallbackBins: [] });
			assert.equal(r4.bin, undefined, "失败结果未写缓存（PATH 上仍无候选）");
			makeBin(dir, "orca");
			const r5 = resolveOrcaBin({ bin: "orca-ide", env: { ORCA_BIN: undefined, ORCA_IDE_BIN: undefined }, fallbackBins: [] });
			assert.ok(r5.bin, "修复后无需重启即恢复命中");
		} finally {
			process.env.PATH = saved;
			resetOrcaBinCache();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("R1: 修复指引文案含候选清单与可照抄修复命令", () => {
	const lines = orcaBinRepairHint([
		{ candidate: "/usr/local/bin/orca-ide", error: "死链（目标不存在：ENOENT" },
		{ candidate: "/usr/bin/orca", error: "不存在" },
	]);
	assert.match(lines.join("\n"), /sandbox-setup\.md/);
	assert.match(lines.join("\n"), /\/usr\/local\/bin\/orca-ide：死链/);
	assert.match(lines.join("\n"), /sudo ln -sf/);
});
