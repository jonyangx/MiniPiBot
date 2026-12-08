import assert from "node:assert/strict";
import { mkdir, lutimes, mkdtemp, readdir, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { cleanTempDir, collectTmpUsage, createTempCleaner, enforceCapacity } from "../../src/ops/tmp-cleanup.ts";
import { canSymlink, fakeConfig, skipUnless } from "../helpers.ts";

const DAY = 24 * 60 * 60 * 1000;
const exists = (p: string) => stat(p).then(() => true, () => false);

/** 全路径写入：mkdir 父目录后创建文件，返回文件路径。 */
async function put(file: string, content = "x"): Promise<string> {
	await mkdir(path.dirname(file), { recursive: true });
	await writeFile(file, content);
	return file;
}

async function age(file: string, mtime: number): Promise<void> {
	await utimes(file, new Date(mtime), new Date(mtime));
}

test("cleanTempDir removes stale entries, prunes young dirs, and keeps the root", async (t: TestContext) => {
	const root = await mkdtemp(path.join(tmpdir(), "mpb-tmp-clean-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const cutoff = Date.now() - 3 * DAY;
	const oldFile = await put(path.join(root, "old.log"), "12345");
	const freshFile = await put(path.join(root, "fresh.txt"), "1234567");
	const oldDir = path.join(root, "stale-attachment");
	await put(path.join(oldDir, "nested", "deep.bin"), "123");
	const youngDir = path.join(root, "active-workspace");
	const youngOldChild = await put(path.join(youngDir, "old-cache.bin"), "123456789");
	const youngNewChild = await put(path.join(youngDir, "in-use.bin"), "123");
	const emptied = await put(path.join(root, "emptied", "old.tmp"), "1");
	await age(oldFile, cutoff - DAY);
	await age(oldDir, cutoff - DAY);
	await age(youngOldChild, cutoff - DAY);
	await age(emptied, cutoff - DAY);

	const stats = await cleanTempDir(root, cutoff);

	assert.equal(await exists(oldFile), false, "过期文件删除");
	assert.equal(await exists(freshFile), true, "新文件保留");
	assert.equal(await exists(oldDir), false, "过期目录整树删除");
	assert.equal(await exists(youngOldChild), false, "活跃目录里的过期子条目删除");
	assert.equal(await exists(youngNewChild), true, "活跃文件保留");
	assert.equal(await exists(path.dirname(emptied)), false, "清空后的年轻目录移除");
	assert.equal(await exists(youngDir), true, "非空目录保留");
	// old.log、stale-attachment 整树、活跃目录里的 old-cache.bin、old.tmp、清空后的 emptied 目录 = 5 次删除
	assert.deepEqual(stats, { removed: 5, bytes: 5 + 3 + 9 + 1 });

	// 严格早于才删除：mtime 恰好等于 cutoff 的文件保留。
	const boundary = await put(path.join(root, "boundary.txt"), "1");
	await age(boundary, cutoff);
	await cleanTempDir(root, cutoff);
	assert.equal(await exists(boundary), true);
});

test("removing an aged symlink never follows the link", { ...skipUnless(canSymlink, "需要 symlink 能力（Windows 无开发者模式时 EPERM）") }, async (t: TestContext) => {
	const root = await mkdtemp(path.join(tmpdir(), "mpb-tmp-link-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const outside = await put(path.join(path.dirname(root), "outside.txt"), "survivor");
	const link = path.join(root, "stale-link");
	await symlink(outside, link);
	await lutimes(link, new Date(Date.now() - 5 * DAY), new Date(Date.now() - 5 * DAY));

	const stats = await cleanTempDir(root, Date.now() - 3 * DAY);

	assert.deepEqual(stats, { removed: 1, bytes: 0 }, "symlink 自身计入删除，不累计目标大小");
	assert.equal(await exists(link), false);
	assert.equal(await exists(outside), true, "链接目标不受影响");
});

test("maybeRun executes once per day after the configured hour and honors the kill switch", async (t: TestContext) => {
	const stateDir = await mkdtemp(path.join(tmpdir(), "mpb-tmp-sched-"));
	t.after(() => rm(stateDir, { recursive: true, force: true }));
	const config = fakeConfig(stateDir);
	assert.deepEqual(config.tmpCleanup, { enabled: true, olderThanDays: 3, hour: 4, maxTotalMiB: 0 });
	const cleaner = createTempCleaner(config);
	const at = (day: number, hour: number, minute = 0) => new Date(2026, 0, day, hour, minute).getTime();
	const stale = await put(path.join(stateDir, "tmp", "leftover.bin"), "123");
	await age(stale, at(10, 0) - 4 * DAY);

	assert.deepEqual(await cleaner.maybeRun(at(11, 3, 59)), { ran: false, removed: 0, bytes: 0 }, "未到配置小时不执行");
	assert.deepEqual(await cleaner.maybeRun(at(11, 4)), { ran: true, removed: 1, bytes: 3 });
	assert.deepEqual(await cleaner.maybeRun(at(11, 5)), { ran: false, removed: 0, bytes: 0 }, "同日不重复");
	assert.deepEqual(await cleaner.maybeRun(at(12, 4, 30)), { ran: true, removed: 0, bytes: 0 }, "次日再次执行（幂等）");

	const off = fakeConfig(stateDir);
	off.tmpCleanup = { ...off.tmpCleanup, enabled: false };
	assert.deepEqual(await createTempCleaner(off).maybeRun(at(12, 23)), { ran: false, removed: 0, bytes: 0 }, "开关关闭不执行");
	assert.equal((await readdir(path.join(stateDir, "tmp"))).length, 0);
});

test("cleanTempDir dryRun counts what would be removed without touching the disk", async (t: TestContext) => {
	const root = await mkdtemp(path.join(tmpdir(), "mpb-tmp-dry-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const cutoff = Date.now() - 3 * DAY;
	const oldFile = await put(path.join(root, "spillover", "old.txt"), "12345");
	const freshFile = await put(path.join(root, "keep.txt"), "1");
	await age(oldFile, cutoff - DAY);

	const dry = await cleanTempDir(root, cutoff, { dryRun: true });
	assert.deepEqual(dry, { removed: 2, bytes: 5 }, "过期文件 + 清空后移除的 spillover 目录都计入 dry-run 统计");
	assert.equal(await exists(oldFile), true, "dry-run 不删除");
	assert.equal(await exists(path.dirname(oldFile)), true, "dry-run 不移除目录");
	assert.equal(await exists(freshFile), true);

	const real = await cleanTempDir(root, cutoff);
	assert.deepEqual(real, dry, "实跑统计与 dry-run 预告一致");
	assert.equal(await exists(oldFile), false);
});

test("enforceCapacity evicts oldest leaves until the budget holds and preserves structural containers", async (t: TestContext) => {
	const root = await mkdtemp(path.join(tmpdir(), "mpb-tmp-cap-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const now = Date.now();
	const old1 = await put(path.join(root, "spillover", "oldest.txt"), "12345678"); // 8B，最老 → 先驱逐
	const old2 = await put(path.join(root, "media", "artifact.bin"), "123456"); // 6B
	const fresh = await put(path.join(root, "media", "new.png"), "1234567890"); // 10B，最新 → 保留
	await age(old1, now - 3 * DAY);
	await age(old2, now - 2 * DAY);
	await age(fresh, now - DAY);

	// 预算 12B，总量 24B，超 12B → 驱逐 8B+6B 恰好回到预算内，10B 新文件保住
	const stats = await enforceCapacity(root, 12);
	assert.deepEqual(stats, { removed: 2, bytes: 14, overBytes: 12 });
	assert.equal(await exists(old1), false);
	assert.equal(await exists(old2), false);
	assert.equal(await exists(fresh), true, "新鲜文件最后被驱逐");
	assert.equal(await exists(path.join(root, "media")), true, "结构化容器 media 自身绝不删除");
	// spillover 清空后被移除（非结构化容器）；驱逐产生的空目录清理
	assert.equal(await exists(path.join(root, "spillover")), false);

	// 已在预算内：零动作
	const idle = await enforceCapacity(root, 100);
	assert.deepEqual(idle, { removed: 0, bytes: 0, overBytes: 0 });
	assert.equal(await exists(fresh), true);
});

test("enforceCapacity treats symlinks as zero-byte leaves and never follows them", { ...skipUnless(canSymlink, "需要 symlink 能力（Windows 无开发者模式时 EPERM）") }, async (t: TestContext) => {
	const root = await mkdtemp(path.join(tmpdir(), "mpb-tmp-capln-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const outside = await put(path.join(path.dirname(root), "victim.txt"), "survivor");
	const link = path.join(root, "stale-link");
	await symlink(outside, link);
	await lutimes(link, new Date(Date.now() - 5 * DAY), new Date(Date.now() - 5 * DAY));
	const big = await put(path.join(root, "big.bin"), "1234567890");

	const stats = await enforceCapacity(root, 4);
	assert.deepEqual(stats, { removed: 2, bytes: 10, overBytes: 6 }, "symlink 只 unlink 本身不计字节；无新鲜下限——零字节链接不满足预算时继续驱逐下一最老叶子");
	assert.equal(await exists(link), false, "链接已驱逐");
	assert.equal(await exists(outside), true, "链接目标绝不跟随");
	assert.equal(await exists(big), false, "预算 4B < 单文件 10B：最后手段阀门连新鲜文件也驱逐");
});

test("enforceCapacity dryRun only reports the eviction plan", async (t: TestContext) => {
	const root = await mkdtemp(path.join(tmpdir(), "mpb-tmp-capdry-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const now = Date.now();
	const old = await put(path.join(root, "a.bin"), "12345678");
	const fresh = await put(path.join(root, "b.bin"), "1234567890");
	await age(old, now - 2 * DAY);
	await age(fresh, now - DAY);

	const stats = await enforceCapacity(root, 4, { dryRun: true });
	assert.deepEqual(stats, { removed: 2, bytes: 18, overBytes: 14 }, "超限 14B：8B 老叶子不够，10B 新叶子也要驱逐才回预算");
	assert.equal(await exists(old), true, "dry-run 不驱逐");
	assert.equal(await exists(fresh), true);
});

test("maybeRun enforces the capacity guard after age cleanup (F1 wiring)", async (t: TestContext) => {
	const stateDir = await mkdtemp(path.join(tmpdir(), "mpb-tmp-schedcap-"));
	t.after(() => rm(stateDir, { recursive: true, force: true }));
	const config = fakeConfig(stateDir);
	config.tmpCleanup = { ...config.tmpCleanup, hour: 4, maxTotalMiB: 0 };
	const at = (day: number, hour: number) => new Date(2026, 5, day, hour).getTime();
	// 只造新鲜大文件（age 清理不动它），超容量护栏 → 驱逐路径生效
	const big = await put(path.join(stateDir, "tmp", "big.bin"), "x".repeat(2 * 1048576));
	const cleaner = createTempCleaner(config);

	assert.deepEqual(await cleaner.maybeRun(at(11, 4)), { ran: true, removed: 0, bytes: 0 }, "maxTotalMiB=0 关闭：不驱逐");

	config.tmpCleanup = { ...config.tmpCleanup, maxTotalMiB: 1 };
	assert.deepEqual(await cleaner.maybeRun(at(12, 4)), { ran: true, removed: 1, bytes: 2 * 1048576 }, "次日容量护栏驱逐唯一叶子（2MiB > 1MiB 预算）");
	assert.equal(await exists(big), false);

	// 同日再触发不重复（daily 门控优先于容量护栏）
	assert.deepEqual(await cleaner.maybeRun(at(12, 5)), { ran: false, removed: 0, bytes: 0 });
});

test("collectTmpUsage reports totals, top-level breakdown, and the oldest leaf age", async (t: TestContext) => {
	const root = await mkdtemp(path.join(tmpdir(), "mpb-tmp-usage-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const now = Date.now();
	await put(path.join(root, "media", "a.bin"), "12345678"); // 8B
	await put(path.join(root, "media", "nested", "b.bin"), "12345"); // 5B
	await put(path.join(root, "root-file.txt"), "1234567890"); // 10B
	await age(path.join(root, "media", "nested", "b.bin"), now - 4 * DAY);
	await age(path.join(root, "root-file.txt"), now - DAY);

	const usage = collectTmpUsage(root);
	assert.equal(usage.totalBytes, 8 + 5 + 10);
	assert.equal(usage.leafCount, 3);
	assert.equal(usage.oldestMs, now - 4 * DAY, "最老叶子条目 = 树内 mtime 最小的文件");
	assert.deepEqual(usage.top.map((e) => e.name), ["media", "root-file.txt"], "按字节降序（media 子树 13B > 根散文件 10B）");
	assert.deepEqual(usage.top.find((e) => e.name === "media")?.bytes, 13, "目录按树内文件合计");

	const empty = collectTmpUsage(path.join(root, "not-exist"));
	assert.deepEqual(empty, { totalBytes: 0, top: [], oldestMs: 0, leafCount: 0 }, "不可读目录 = 空盘点");
});
