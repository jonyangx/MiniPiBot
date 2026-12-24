import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { acquireDirectoryLock } from "../../src/infra/directory-lock.ts";

function tmp(): string {
	return fs.mkdtempSync(path.join(os.tmpdir(), "mpb-dirlock-"));
}

test("acquireDirectoryLock: stageDir 收敛——暂存目录建在指定 stageDir 下，锁同级无残留", () => {
	const root = tmp();
	const lock = path.join(root, ".config-json.lock");
	const stageBase = path.join(root, "tmp", "lock-stage");
	const release = acquireDirectoryLock(lock, false, { stageDir: stageBase });
	try {
		assert.ok(release, "应成功获锁");
		assert.equal(fs.existsSync(lock), true, "锁目录应已发布");
		// 锁同级不应有任何 `${lock}-XXXX` 暂存残留
		const siblings = fs.readdirSync(root).filter((n) => n.startsWith(".config-json.lock-"));
		assert.deepEqual(siblings, [], "锁同级不应有暂存残留");
	} finally {
		release?.();
	}
	// 释放后锁目录移除；stageDir 无残留（暂存已 rename 走，未被使用的不存在）
	assert.equal(fs.existsSync(lock), false);
	const stageLeftovers = fs.existsSync(stageBase) ? fs.readdirSync(stageBase) : [];
	assert.deepEqual(stageLeftovers, [], "stageDir 不应残留暂存目录");
});

test("acquireDirectoryLock: 缺省行为不变——暂存建在锁同级并随发布消失", () => {
	const root = tmp();
	const lock = path.join(root, "some.lock");
	const release = acquireDirectoryLock(lock);
	try {
		assert.ok(release, "应成功获锁");
		assert.equal(fs.existsSync(lock), true);
	} finally {
		release?.();
	}
	assert.equal(fs.existsSync(lock), false);
});

test("acquireDirectoryLock: stageDir 下 mkdir 惰性创建（tmp 目录缺失时也能获锁）", () => {
	const root = tmp();
	const lock = path.join(root, ".pi-runtime.lock");
	const stageBase = path.join(root, "tmp", "lock-stage");
	assert.equal(fs.existsSync(stageBase), false);
	const release = acquireDirectoryLock(lock, true, { stageDir: stageBase });
	try {
		assert.ok(release, "应成功获锁");
		assert.equal(fs.existsSync(lock), true);
	} finally {
		release?.();
	}
});
