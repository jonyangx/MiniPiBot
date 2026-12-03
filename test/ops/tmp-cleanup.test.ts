import assert from "node:assert/strict";
import { mkdir, lutimes, mkdtemp, readdir, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { cleanTempDir, createTempCleaner } from "../../src/ops/tmp-cleanup.ts";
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
	assert.deepEqual(config.tmpCleanup, { enabled: true, olderThanDays: 3, hour: 4 });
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
