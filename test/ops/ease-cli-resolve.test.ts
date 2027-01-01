/**
 * ease-cli 二进制解析回退（src/ops/ease-cli-resolve.ts，orca R1 同款语义）单测：
 * env 显式 → config bin（PATH 名/绝对路径）→ 安装位置回退；死链/无权限逐个跳过；
 * 全失败保留探测详情；进程缓存（命中缓存、失败不缓存——修复后免重启恢复）。
 */
import assert from "node:assert/strict";
import { mkdtemp, rm, chmod } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { EASE_FALLBACK_BINS, resetEaseBinCache, resolveEaseBin } from "../../src/ops/ease-cli-resolve.ts";

const bin = async (name: string): Promise<string> => {
	const dir = await mkdtemp(path.join(tmpdir(), "mpb-ease-bin-"));
	const file = path.join(dir, name);
	await import("node:fs").then((fs) => fs.writeFileSync(file, "#!/bin/sh\n", { mode: 0o755 }));
	return file;
};

test("resolveEaseBin：env 显式 → config 绝对路径 → PATH 名 → 回退链；死链跳过保留详情", async () => {
	resetEaseBinCache();
	const good = await bin("ease-cli-good");
	const dead = path.join(path.dirname(good), "ease-cli-dead");
	// ① env 显式命中。
	const r1 = resolveEaseBin({ env: { MINIPIBOT_EASE_BIN: good }, noCache: true, fallbackBins: [] });
	assert.equal(r1.bin, good);
	assert.equal(r1.source, "env-bin");
	// ① env 显式死链 → 跳过落回退（bin 用宿主 PATH 不存在的名字，隔离真实 ease-cli）。
	const missing = "mpb-ease-host-missing";
	const r2 = resolveEaseBin({ bin: missing, env: { EASE_CLI_BIN: dead }, noCache: true, fallbackBins: [good] });
	assert.equal(r2.bin, good, "死链 env 跳过落 fallback");
	assert.equal(r2.source, "fallback");
	assert.ok(r2.probed.some((p) => p.candidate === dead), "失败详情保留（修复指引）");
	// ② config 绝对路径。
	const r3 = resolveEaseBin({ bin: good, noCache: true, env: {}, fallbackBins: [] });
	assert.equal(r3.bin, good);
	assert.equal(r3.source, "config");
	// ② PATH 名：注入 PATH 目录。
	resetEaseBinCache();
	const dir = path.dirname(good);
	const prevPath = process.env.PATH;
	try {
		process.env.PATH = `${dir}`;
		const r4 = resolveEaseBin({ bin: "ease-cli-good", noCache: true, env: {}, fallbackBins: [] });
		assert.equal(r4.bin, good);
	} finally {
		process.env.PATH = prevPath;
	}
	// 全失败：无 bin＋探测详情。
	const r5 = resolveEaseBin({ bin: "ease-cli-nope", noCache: true, env: {}, fallbackBins: [dead] });
	assert.equal(r5.bin, undefined);
	assert.ok(r5.probed.length >= 1);
});

test("resolveEaseBin：进程缓存——命中缓存 source=cache；失败不缓存（修复后免重启恢复）", async () => {
	resetEaseBinCache();
	const good = await bin("ease-cli-cache");
	const missing = "mpb-ease-host-missing";
	const fake = ["/nonexistent/definitely/ease-cli"];
	assert.equal(resolveEaseBin({ bin: missing, env: {}, noCache: true, fallbackBins: fake }).bin, undefined, "前置：无缓存失败");
	const r1 = resolveEaseBin({ bin: missing, env: {}, fallbackBins: [good] });
	assert.equal(r1.bin, good);
	const r2 = resolveEaseBin({ bin: missing, env: {}, fallbackBins: ["/nonexistent/x"] });
	assert.equal(r2.source, "cache", "命中进程缓存（后续 fallback 不再探测）");
	assert.deepEqual(r2.probed, []);
	resetEaseBinCache();
	assert.equal(resolveEaseBin({ bin: missing, env: {}, fallbackBins: ["/nonexistent/x"] }).bin, undefined, "缓存清空后按新参数重探");
});

test("EASE_FALLBACK_BINS：缺省清单＝deb ease-lynes 安装布局（软链+资源二进制）", () => {
	assert.deepEqual([...EASE_FALLBACK_BINS], ["/usr/local/bin/ease-cli", "/opt/ease-lynes/resources/ease-cli/ease-linux-arm64"]);
});

test("resolveEaseBin：无执行权限跳过（EACCES 落探测详情）", async () => {
	const file = await bin("ease-cli-nox");
	await chmod(file, 0o644);
	const r = resolveEaseBin({ bin: "mpb-ease-host-missing", env: {}, noCache: true, fallbackBins: [file] });
	assert.equal(r.bin, undefined);
	assert.ok(r.probed.some((p) => p.error === "无执行权限"));
});
