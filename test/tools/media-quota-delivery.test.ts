/**
 * F30/F33（BRD-048）：tools/media.ts 额度自增与产物投递的健壮性微修回归。
 *   - F30：incrementDailyUsage 无锁 read-modify-write 丢自增——自增载荷收敛到写盘点内重读；
 *   - F33：deliverMedia 的 readFileSync 同步整读阻塞事件循环——改异步读取。
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { incrementDailyUsage, readDailyUsage } from "../../tools/media.ts";

function fixture(t: TestContext): string {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-media-quota-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

test("F30（BRD-048）：incrementDailyUsage 写盘点内重读自增——并发增量不被 RMW 旧读截断", (t) => {
	const dir = fixture(t);
	const mediaDir = path.join(dir, "media");
	const usagePath = path.join(mediaDir, "usage-2026-12-24.json");
	const realMkdir = fs.mkdirSync.bind(fs);
	let outerMkdirSeen = false;
	// 注入跨进程并发自增：本进程读数已过、写盘未落（原子写内部 mkdir 到达）时，
	// 另一进程已把当日计数推进到 5。
	t.mock.method(fs, "mkdirSync", (p: fs.PathLike, options?: fs.MakeDirectoryOptions) => {
		const result = realMkdir(p, options);
		if (String(p) === mediaDir) {
			if (outerMkdirSeen) {
				const current = readDailyUsage(dir, "2026-12-24");
				writeFileSync(usagePath, `${JSON.stringify({ count: Math.max(current, 5), date: "2026-12-24" })}\n`, "utf8");
			}
			outerMkdirSeen = true;
		}
		return result;
	});
	incrementDailyUsage(dir, "2026-12-24");
	// 业务断言：本进程自增与并发进程的计数都不得丢失 → 期望 6（旧 RMW 旧读写 1）。
	assert.equal(readDailyUsage(dir, "2026-12-24"), 6, "并发自增不得被 RMW 旧读截断");
});
