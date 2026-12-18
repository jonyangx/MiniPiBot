/**
 * BRD-017 R1：会话保留期清理（pruneSessions + createSessionPruner）。
 * 真实临时文件系统：过期删除/新鲜保留、活跃保护、格式护栏、dry-run、
 * index.json 不算活动时间、每日门控（hour + 当日去重）。
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pruneSessions, createSessionPruner } from "../../src/ops/session-retention.ts";
import { sanitizeId } from "../../src/config/config.ts";
import { fakeConfig } from "../helpers.ts";

function tmpStateDir(): string {
	return fs.mkdtempSync(path.join(os.tmpdir(), "mpb-prune-"));
}

function makeSessionDir(stateDir: string, chatKey: string, transcriptMtimeMs: number): string {
	const dir = path.join(stateDir, "sessions", sanitizeId(chatKey));
	fs.mkdirSync(dir, { recursive: true });
	const file = path.join(dir, "2026-12-01T00-00-00-000Z-abcdef12.jsonl");
	fs.writeFileSync(file, '{"role":"user"}\n');
	fs.utimesSync(file, new Date(transcriptMtimeMs), new Date(transcriptMtimeMs));
	return dir;
}

const NOW = 1_770_000_000_000; // 固定"当前"时间（真实量级，2026-02）
const DAY = 24 * 60 * 60 * 1000;

test("过期删除、新鲜保留；结果计数与释放量正确", () => {
	const stateDir = tmpStateDir();
	try {
		makeSessionDir(stateDir, "bot:u:old", NOW - 100 * DAY); // 超 90 天
		makeSessionDir(stateDir, "bot:u:fresh", NOW - 1 * DAY);
		const result = pruneSessions({ stateDir, retentionDays: 90, now: () => NOW });
		assert.equal(result.scanned, 2);
		assert.equal(result.candidates.length, 1);
		assert.equal(result.pruned, 1);
		assert.ok(!fs.existsSync(path.join(stateDir, "sessions", sanitizeId("bot:u:old"))));
		assert.ok(fs.existsSync(path.join(stateDir, "sessions", sanitizeId("bot:u:fresh"))));
		assert.ok(result.freedBytes > 0);
	} finally {
		fs.rmSync(stateDir, { recursive: true, force: true });
	}
});

test("活跃保护：activeKeys 命中的目录即使过期也保留", () => {
	const stateDir = tmpStateDir();
	try {
		const oldKey = "bot:u:old-but-active";
		makeSessionDir(stateDir, oldKey, NOW - 400 * DAY);
		const result = pruneSessions({ stateDir, retentionDays: 90, activeKeys: [oldKey], now: () => NOW });
		assert.equal(result.candidates.length, 0);
		assert.equal(result.pruned, 0);
		assert.ok(fs.existsSync(path.join(stateDir, "sessions", sanitizeId(oldKey))));
	} finally {
		fs.rmSync(stateDir, { recursive: true, force: true });
	}
});

test("格式护栏：不匹配 sanitizeId 格式的目录跳过且绝不删除", () => {
	const stateDir = tmpStateDir();
	try {
		const root = path.join(stateDir, "sessions");
		// 42 字符前缀 + 64 hex：文件系统可创建（<255），但不匹配 sanitizeId 格式（前缀上限 41）
		for (const name of ["random-dir", "bot_u_alice", `${"a".repeat(42)}-${"0".repeat(64)}`]) {
			fs.mkdirSync(path.join(root, name), { recursive: true });
			fs.writeFileSync(path.join(root, name, "x.jsonl"), "x");
		}
		const result = pruneSessions({ stateDir, retentionDays: 1, now: () => NOW });
		assert.equal(result.scanned, 0);
		assert.equal(result.skipped, 3);
		assert.equal(result.pruned, 0);
		for (const name of ["random-dir", "bot_u_alice", `${"a".repeat(42)}-${"0".repeat(64)}`]) {
			assert.ok(fs.existsSync(path.join(root, name)));
		}
	} finally {
		fs.rmSync(stateDir, { recursive: true, force: true });
	}
});

test("retentionDays ≤ 0 = 关闭（不做任何删除）", () => {
	const stateDir = tmpStateDir();
	try {
		makeSessionDir(stateDir, "bot:u:ancient", 0);
		const result = pruneSessions({ stateDir, retentionDays: 0, now: () => NOW });
		assert.equal(result.scanned, 0);
		assert.equal(result.candidates.length, 0);
		assert.ok(fs.existsSync(path.join(stateDir, "sessions", sanitizeId("bot:u:ancient"))));
	} finally {
		fs.rmSync(stateDir, { recursive: true, force: true });
	}
});

test("dry-run：列出候选但不动盘", () => {
	const stateDir = tmpStateDir();
	try {
		makeSessionDir(stateDir, "bot:u:old", NOW - 100 * DAY);
		const result = pruneSessions({ stateDir, retentionDays: 90, dryRun: true, now: () => NOW });
		assert.equal(result.candidates.length, 1);
		assert.equal(result.pruned, 0);
		assert.ok(fs.existsSync(path.join(stateDir, "sessions", sanitizeId("bot:u:old"))));
	} finally {
		fs.rmSync(stateDir, { recursive: true, force: true });
	}
});

test("retention keeps the exact cutoff and uses the newest transcript", (t) => {
	const stateDir = tmpStateDir();
	t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));
	const cutoff = NOW - 90 * DAY;
	const expired = makeSessionDir(stateDir, "bot:u:past-cutoff", cutoff - 1000);
	const exact = makeSessionDir(stateDir, "bot:u:at-cutoff", cutoff);
	const current = makeSessionDir(stateDir, "bot:u:recently-rotated", cutoff + 1000);
	const rotated = path.join(current, "chat.old");
	fs.writeFileSync(rotated, "previous transcript\n");
	fs.utimesSync(rotated, new Date(cutoff - DAY), new Date(cutoff - DAY));

	const result = pruneSessions({ stateDir, retentionDays: 90, now: () => NOW });
	assert.deepEqual(result.candidates.map(({ dir }) => dir), [path.basename(expired)]);
	assert.equal(result.pruned, 1);
	assert.equal(fs.existsSync(expired), false);
	assert.ok(fs.existsSync(exact));
	assert.ok(fs.existsSync(current));
});

test("活动判定只看 transcript（index.json 新 mtime 不续命；chat.old 算 transcript）", () => {
	const stateDir = tmpStateDir();
	try {
		// index.json 是新 mtime，jsonl 过期 → 仍应被清理（排除 R2 flush 的续命效应）
		const dir = makeSessionDir(stateDir, "bot:u:stale-idx", NOW - 100 * DAY);
		fs.writeFileSync(path.join(dir, "index.json"), "{}");
		fs.utimesSync(path.join(dir, "index.json"), new Date(NOW), new Date(NOW));
		// 只有 chat.old（旧轮转档）→ transcript 判定成立
		const rotDir = path.join(stateDir, "sessions", sanitizeId("bot:u:rotated"));
		fs.mkdirSync(rotDir, { recursive: true });
		fs.writeFileSync(path.join(rotDir, "chat.old"), "x");
		fs.utimesSync(path.join(rotDir, "chat.old"), new Date(NOW - 100 * DAY), new Date(NOW - 100 * DAY));

		const result = pruneSessions({ stateDir, retentionDays: 90, now: () => NOW });
		assert.equal(result.candidates.length, 2);
		assert.equal(result.pruned, 2);
	} finally {
		fs.rmSync(stateDir, { recursive: true, force: true });
	}
});

test("无 transcript 文件的目录回退目录 mtime 判定", () => {
	const stateDir = tmpStateDir();
	try {
		const dir = path.join(stateDir, "sessions", sanitizeId("bot:u:empty"));
		fs.mkdirSync(dir, { recursive: true });
		fs.utimesSync(dir, new Date(NOW - 200 * DAY), new Date(NOW - 200 * DAY));
		const result = pruneSessions({ stateDir, retentionDays: 90, now: () => NOW });
		assert.equal(result.pruned, 1);
	} finally {
		fs.rmSync(stateDir, { recursive: true, force: true });
	}
});

test("createSessionPruner：每日门控（未到 hour 不跑；activeKeys 透传；到期删除）", async () => {
	const stateDir = tmpStateDir();
	try {
		const config = fakeConfig(stateDir);
		config.tmpCleanup = { enabled: true, olderThanDays: 3, hour: 4, maxTotalMiB: 0 };
		const activeKey = "bot:u:old";
		makeSessionDir(stateDir, activeKey, NOW - 100 * DAY);
		// 显式本地日期构造（getHours() 是本地时区——不能用 UTC 时间戳假设小时）
		const base = new Date(2026, 11, 1); // 本地 12-01 00:00
		const at = (h: number, dayOffset = 0): Date => new Date(base.getFullYear(), base.getMonth(), base.getDate() + dayOffset, h, 20);

		// hour 3 < 4：不跑
		await createSessionPruner(config, { activeKeys: () => [] } as never, () => at(3)).maybeRun();
		assert.ok(fs.existsSync(path.join(stateDir, "sessions", sanitizeId(activeKey))));

		// hour 5：跑，但 activeKeys 保护 → 不删
		await createSessionPruner(config, { activeKeys: () => [activeKey] } as never, () => at(5)).maybeRun();
		assert.ok(fs.existsSync(path.join(stateDir, "sessions", sanitizeId(activeKey))), "活跃 key 受保护");

		// 次日 + 无活跃保护 → 删除
		await createSessionPruner(config, { activeKeys: () => [] } as never, () => at(6, 2)).maybeRun();
		assert.ok(!fs.existsSync(path.join(stateDir, "sessions", sanitizeId(activeKey))), "次日到期删除");
	} finally {
		fs.rmSync(stateDir, { recursive: true, force: true });
	}
});
