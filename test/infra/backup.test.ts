/**
 * 记忆备份轮换（src/infra/backup.ts）+ 全局记忆变更检测（src/chat/refresh.ts）。
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { backupFileRotating, MAX_MEMORY_BACKUPS } from "../../src/infra/backup.ts";
import { createGlobalMemoryWatch } from "../../src/chat/refresh.ts";
import { fakeConfig } from "../helpers.ts";

test("backupFileRotating：写前备份轮换，最多 5 份、最旧被覆盖（顺序：先备份旧内容再写新）", (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-backup-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const file = path.join(dir, "MEMORY.md");

	// 原文件不存在：静默跳过（首次写入无可备份）
	backupFileRotating(file);
	assert.equal(fs1Exists(`${file}.bak.1`), false);

	// 语义：写前备份旧内容（memory.ts / correction-learning.ts 的调用顺序）
	for (let i = 1; i <= 7; i++) {
		backupFileRotating(file);
		writeFileSync(file, `v${i}`);
	}
	// 7 次后链：bak.1=v6（最近一次备份）… bak.5=v2；v1 已被顶掉
	assert.equal(readFileSync(`${file}.bak.1`, "utf8"), "v6");
	assert.equal(readFileSync(`${file}.bak.5`, "utf8"), "v2");
	assert.equal(fs1Exists(`${file}.bak.6`), false, "不超过 5 份上限");
	assert.equal(readFileSync(file, "utf8"), "v7", "原文件为最新写入");
});

function fs1Exists(p: string): boolean {
	try { readFileSync(p); return true; } catch { return false; }
}

test("createGlobalMemoryWatch：首次基线 false；SOUL/corrections 变更 true；无变更 false", (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-watch-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const config = fakeConfig(dir);
	const watch = createGlobalMemoryWatch(config);
	assert.equal(watch(), false, "首次建基线");
	assert.equal(watch(), false, "无变更");

	writeFileSync(path.join(dir, "SOUL.md"), "# soul v1");
	assert.equal(watch(), true, "SOUL.md 新建/变更");
	assert.equal(watch(), false, "基线已更新");

	// corrections 目录新增规则文件
	mkdirSync(path.join(dir, "corrections"), { recursive: true });
	writeFileSync(path.join(dir, "corrections", "bot_u_x.md"), "- 规则1");
	assert.equal(watch(), true, "corrections 文件新增");

	// mtime 变化（内容相同）
	utimesSync(path.join(dir, "SOUL.md"), new Date(), new Date());
	assert.equal(watch(), true, "mtime 变更即视为变更");

	// 删除 corrections 文件也触发
	rmSync(path.join(dir, "corrections", "bot_u_x.md"));
	assert.equal(watch(), true, "文件删除触发");
});

test("maxBackups 边界：<1 禁用备份", (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-backup2-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const file = path.join(dir, "USER.md");
	writeFileSync(file, "u1");
	backupFileRotating(file, 0);
	assert.equal(fs1Exists(`${file}.bak.1`), false);
	assert.equal(MAX_MEMORY_BACKUPS, 5);
});
