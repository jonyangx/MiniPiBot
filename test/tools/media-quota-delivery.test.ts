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
import { deliverMedia, incrementDailyUsage, readDailyUsage } from "../../tools/media.ts";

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

test("F33（BRD-048）：deliverMedia 不再同步整读产物——readFileSync 禁用下投递仍成功", async (t) => {
	const dir = fixture(t);
	const artifactDir = path.join(dir, "tmp", "media");
	mkdirSync(artifactDir, { recursive: true, mode: 0o700 });
	const artifact = path.join(artifactDir, "out.png");
	writeFileSync(artifact, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
	const realRead = fs.readFileSync.bind(fs);
	// 注入同步读禁用：对产物路径的 readFileSync 一律抛错（F33 缺陷路径 = deliverMedia 同步整读）。
	t.mock.method(fs, "readFileSync", (p: fs.PathOrFileDescriptor, options?: (fs.WriteFileOptions & { flag?: string }) | BufferEncoding | null) => {
		if (String(p) === artifact) throw new Error("F33: deliverMedia 不得同步整读产物文件（阻塞事件循环）");
		return realRead(p, options as BufferEncoding);
	});
	let uploaded: Buffer | undefined;
	const result = await deliverMedia({
		stateDir: dir,
		artifactPath: artifact,
		targetChatid: "chat-f33",
		providerId: "fake",
		maxUploadBytes: 10 * 1024 * 1024,
		guard: () => true,
		sendMedia: async () => {},
		uploadMedia: async (buffer) => {
			uploaded = buffer;
			return "media-f33abcdef000000";
		},
	});
	// 业务断言：投递成功且上传收到完整产物字节（异步读取语义，不再阻塞事件循环）。
	assert.equal(result.ok, true, "禁用同步整读后投递必须仍成功");
	assert.ok(uploaded !== undefined && uploaded.length === 8, "uploadMedia 须收到完整产物字节");
	assert.match(result.text, /已投递 image 到 chat-f33/);
});
