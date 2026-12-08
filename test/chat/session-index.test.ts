/**
 * BRD-017 R2：会话元数据派生索引（SessionIndexStore）。
 * 纯文件级测试（无 SDK 装配）：record/flush 增量、血缘上限、fail-open、/clear 联动、
 * flush 失败保留 dirty、原子写无残留。
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
	readSessionIndex,
	readSessionIndexByDirName,
	sessionIndexPath,
	SessionIndexStore,
} from "../../src/chat/session-index.ts";
import { sanitizeId } from "../../src/config/config.ts";

function tmpStateDir(): string {
	return fs.mkdtempSync(path.join(os.tmpdir(), "mpb-idx-"));
}

test("recordUsage → flush：落盘 index.json，字段齐全且 atomic 写无 tmp 残留", async () => {
	const stateDir = tmpStateDir();
	const store = new SessionIndexStore({ stateDir });
	store.recordUsage("bot:u:alice", { tokens: 1200, cost: 0.01 }, "anthropic/claude-haiku-4-5");
	assert.equal(store.pending(), 1);
	const written = await store.flush();
	assert.equal(written, 1);
	assert.equal(store.pending(), 0);

	const file = sessionIndexPath(stateDir, "bot:u:alice");
	assert.ok(fs.existsSync(file));
	const dir = path.dirname(file);
	const leftovers = fs.readdirSync(dir).filter((f) => f.endsWith(".tmp"));
	assert.deepEqual(leftovers, [], "flush 后不留 .tmp 残留");

	const data = readSessionIndex(stateDir, "bot:u:alice");
	assert.ok(data);
	assert.equal(data.version, 1);
	assert.equal(data.turns, 1);
	assert.equal(data.tokens, 1200);
	assert.ok(Math.abs(data.costUsd - 0.01) < 1e-9);
	assert.equal(data.model, "anthropic/claude-haiku-4-5");
	assert.ok(data.createdAt > 0 && data.lastActiveAt >= data.createdAt);
});

test("增量累计：跨 store 实例（重启语义）从盘上恢复并累加；usage 负值防御", async () => {
	const stateDir = tmpStateDir();
	try {
		const first = new SessionIndexStore({ stateDir });
		first.recordUsage("bot:u:alice", { tokens: 100, cost: 0.002 });
		await first.flush();

		const second = new SessionIndexStore({ stateDir });
		second.recordUsage("bot:u:alice", { tokens: -50, cost: -1 }); // 负值钳到 0
		second.recordUsage("bot:u:alice", { tokens: 250, cost: 0.004 });
		await second.flush();

		const data = readSessionIndex(stateDir, "bot:u:alice");
		assert.ok(data);
		assert.equal(data.turns, 3);
		assert.equal(data.tokens, 350);
		assert.ok(Math.abs(data.costUsd - 0.006) < 1e-9);
	} finally {
		fs.rmSync(stateDir, { recursive: true, force: true });
	}
});

test("recordLineage：时间序追加且封顶 20 条", async () => {
	const stateDir = tmpStateDir();
	try {
		const store = new SessionIndexStore({ stateDir, now: () => 1_770_000_000_000 });
		store.recordLineage("bot:g:team", "rotate");
		store.recordLineage("bot:g:team", "rotate");
		await store.flush();
		let data = readSessionIndex(stateDir, "bot:g:team");
		assert.ok(data);
		assert.equal(data.lineage?.length, 2);
		assert.equal(data.lineage?.[0]?.reason, "rotate");

		// 超过 20 条：丢弃最旧（与内存一致，flush 后一致）
		const heavy = new SessionIndexStore({ stateDir, now: () => 1_770_000_000_000 + 1 });
		for (let i = 0; i < 25; i++) heavy.recordLineage("bot:g:team", "rotate");
		await heavy.flush();
		data = readSessionIndex(stateDir, "bot:g:team");
		assert.ok(data);
		assert.equal(data.lineage?.length, 20);
	} finally {
		fs.rmSync(stateDir, { recursive: true, force: true });
	}
});

test("peek：进程内累计（未记录未知 key 返回 undefined）", () => {
	const stateDir = tmpStateDir();
	try {
		const store = new SessionIndexStore({ stateDir });
		assert.equal(store.peek("bot:u:x"), undefined);
		store.recordUsage("bot:u:x", { tokens: 10, cost: 0 });
		assert.deepEqual(store.peek("bot:u:x"), { tokens: 10, cost: 0 });
	} finally {
		fs.rmSync(stateDir, { recursive: true, force: true });
	}
});

test("/clear 联动 clear()：内存与 dirty 一并作废，flush 不复活", async () => {
	const stateDir = tmpStateDir();
	try {
		const store = new SessionIndexStore({ stateDir });
		store.recordUsage("bot:u:x", { tokens: 10, cost: 0 });
		store.clear();
		assert.equal(store.pending(), 0);
		assert.equal(store.peek("bot:u:x"), undefined);
		assert.equal(await store.flush(), 0);
		assert.ok(!fs.existsSync(sessionIndexPath(stateDir, "bot:u:x")));
	} finally {
		fs.rmSync(stateDir, { recursive: true, force: true });
	}
});

test("flush 失败保留 dirty（目录位被文件占住）；恢复后可重试成功", async () => {
	const stateDir = tmpStateDir();
	try {
		// 把应成为会话目录的路径占成普通文件 → flush 的 mkdirSync EEXIST 失败
		const blockedDir = path.join(stateDir, "sessions", sanitizeId("bot:u:blocked"));
		fs.mkdirSync(path.join(stateDir, "sessions"), { recursive: true });
		fs.writeFileSync(blockedDir, "not a dir");
		const store = new SessionIndexStore({ stateDir });
		store.recordUsage("bot:u:blocked", { tokens: 5, cost: 0 });
		const written = await store.flush();
		assert.equal(written, 0);
		assert.equal(store.pending(), 1, "失败条目保留 dirty");

		// 解除阻塞后重试成功
		fs.rmSync(blockedDir, { force: true });
		assert.equal(await store.flush(), 1);
		assert.equal(store.pending(), 0);
	} finally {
		fs.rmSync(stateDir, { recursive: true, force: true });
	}
});

test("readSessionIndex fail-open：缺失/损坏 JSON/version 不符 → undefined", () => {
	const stateDir = tmpStateDir();
	try {
		assert.equal(readSessionIndex(stateDir, "bot:u:missing"), undefined);
		const dir = path.join(stateDir, "sessions", sanitizeId("bot:u:corrupt"));
		fs.mkdirSync(dir, { recursive: true });
		fs.writeFileSync(path.join(dir, "index.json"), "{not json");
		assert.equal(readSessionIndex(stateDir, "bot:u:corrupt"), undefined);
		fs.writeFileSync(path.join(dir, "index.json"), JSON.stringify({ version: 2, turns: 1, tokens: 1 }));
		assert.equal(readSessionIndex(stateDir, "bot:u:corrupt"), undefined);
	} finally {
		fs.rmSync(stateDir, { recursive: true, force: true });
	}
});

test("readSessionIndexByDirName：按净化目录名直读（不再 sanitize 一次）", async () => {
	const stateDir = tmpStateDir();
	try {
		const store = new SessionIndexStore({ stateDir });
		store.recordUsage("bot:u:dave", { tokens: 7, cost: 0 });
		await store.flush();
		const dirName = sanitizeId("bot:u:dave");
		const data = readSessionIndexByDirName(stateDir, dirName);
		assert.ok(data);
		assert.equal(data.tokens, 7);
		assert.equal(readSessionIndexByDirName(stateDir, "no-such-dir"), undefined);
	} finally {
		fs.rmSync(stateDir, { recursive: true, force: true });
	}
});
