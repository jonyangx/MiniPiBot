import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { readJsonFile, writeJsonDurable } from "../../src/config/durable-write.ts";
import { isWindows, skipUnless } from "../helpers.ts";

test("writeJsonDurable：完整写入提交为 committed 且读取一致（TC-32 持久化契约）", () => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-durable-"));
	try {
		const file = path.join(dir, "state.json");
		const result = writeJsonDurable(file, { a: 1, nested: { b: "中文" } });
		assert.equal(result.kind, "committed");
		assert.deepEqual(readJsonFile(file, null), { a: 1, nested: { b: "中文" } });
		if (!isWindows) {
			// POSIX 0600 私有权限
			const mode = 0o777 & statSync(file).mode;
			assert.equal(mode & 0o077, 0, "group/other 无权限");
			assert.ok(mode & 0o400, "owner 可读");
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("writeJsonDurable：暂存写入失败为 failed 且原目标未触碰", { ...skipUnless(!isWindows, "POSIX 目录只读位 0o500 在 Windows 无效") }, () => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-durable-fail-"));
	try {
		const file = path.join(dir, "state.json");
		writeJsonDurable(file, { v: 1 });
		// 目录变成只读 → 暂存文件创建失败
		chmodSync(dir, 0o500);
		const result = writeJsonDurable(file, { v: 2 });
		chmodSync(dir, 0o700);
		assert.equal(result.kind, "failed");
		assert.deepEqual(readJsonFile(file, null), { v: 1 }, "原目标未被触碰");
	} finally {
		try {
			chmodSync(dir, 0o700);
		} catch (err) {
			console.warn("[test] chmod restore failed:", (err as Error).message);
		}
		rmSync(dir, { recursive: true, force: true });
	}
});

test("readJsonFile：缺失回退、损坏抛错（fail-closed）", () => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-durable-read-"));
	try {
		const file = path.join(dir, "x.json");
		assert.equal(readJsonFile(file, "fallback"), "fallback");
		writeFileSync(file, "{broken", "utf8");
		assert.throws(() => readJsonFile(file, "fallback"));
		assert.equal(readFileSync(file, "utf8"), "{broken");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("writeJsonDurable：win32 目录 fsync 降级单点收口为 committed(dirSyncDegraded)，注入真实故障仍 uncertain（BRD-032 R2/D2）", () => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-durable-win-"));
	try {
		const file = path.join(dir, "state.json");
		const win = writeJsonDurable(file, { ok: true }, { platform: "win32" });
		assert.deepEqual(win, { kind: "committed", dirSyncDegraded: true });
		assert.deepEqual(readJsonFile(file, null), { ok: true });
		const fault = writeJsonDurable(file, { ok: 2 }, {
			platform: "linux",
			fsyncDir: () => { throw new Error("io error"); },
		});
		assert.equal(fault.kind, "uncertain");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
