import assert from "node:assert/strict";
import fs from "node:fs";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fakeConfig } from "../helpers.ts";
import { runSetupCommand } from "../../src/cli/commands/setup-compat.ts";
import {
	completePairing,
	createPendingPairing,
	pairedAdmins,
	PAIRING_CODE_LENGTH,
	pairingsPath,
	readPairings,
} from "../../src/config/pairing.ts";

const CODE_RE = /^[A-HJ-NP-Z2-9]{6}$/;

test("createPendingPairing: 6 位安全字母表配对码；同 userid 复用；过期不复用", () => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-pair-"));
	try {
		const first = createPendingPairing(dir, "zhangsan", { now: 1_000, ttlMs: 5_000 });
		assert.match(first.code, CODE_RE);
		assert.equal(first.code.length, PAIRING_CODE_LENGTH);
		// 同 userid 未过期 → 复用同一配对码（重复发「配对」不换码）
		const again = createPendingPairing(dir, "zhangsan", { now: 2_000 });
		assert.equal(again.code, first.code);
		// 过期后重新生成新码
		const stale = createPendingPairing(dir, "zhangsan", { now: 10_000 });
		assert.notEqual(stale.code, first.code);
		// 过期项在读取时被过滤
		assert.equal(readPairings(dir, 100_000).pending.length, 1);
		assert.equal(readPairings(dir, 100_000).pending[0]?.code, stale.code);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("completePairing: 命中即绑定 userid；码一次性；大小写归一；无效码拒绝", () => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-pair-"));
	try {
		const { code } = createPendingPairing(dir, "zhangsan", { now: 1_000, ttlMs: 60_000 });
		// 小写输入也命中（大小写归一）
		const done = completePairing(dir, code.toLowerCase(), { now: 2_000 });
		assert.deepEqual(done, { userid: "zhangsan" });
		assert.deepEqual(pairedAdmins(dir), ["zhangsan"]);
		// 配对码一次性：完成（或过期）后不可重复使用
		assert.equal(completePairing(dir, code, { now: 3_000 }), null);
		// 无效码
		assert.equal(completePairing(dir, "ZZZZZZ", { now: 3_000 }), null);
		// 过期码拒绝
		const { code: stale } = createPendingPairing(dir, "lisi", { now: 10_000, ttlMs: 100 });
		assert.equal(completePairing(dir, stale, { now: 60_000 }), null);
		assert.deepEqual(pairedAdmins(dir), ["zhangsan"]); // lisi 未配对成功
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("pairing 段（BRD-006 R6 config.json）：0600 权限原子写入（POSIX）；损坏 config.json 按空处理", () => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-pair-"));
	try {
		createPendingPairing(dir, "a");
		if (process.platform !== "win32") {
			// Windows 不遵循 writeFileSync mode 参数（0600 语义仅 POSIX 有效，目标平台为 Pi/Linux）
			const st = statSync(path.join(dir, "config.json"));
			assert.equal(st.mode & 0o777, 0o600);
		}
		writeFileSync(path.join(dir, "config.json"), "{broken");
		assert.deepEqual(readPairings(dir), { pending: [], admins: [] });
		assert.deepEqual(pairedAdmins(dir), []);
		assert.equal(fs.existsSync(path.join(dir, "config.json")), true); // 读取失败不删文件
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("pending 上限：超出丢最旧（防陌生人刷状态文件）", () => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-pair-"));
	try {
		const codes: string[] = [];
		for (let i = 0; i < 20; i++) codes.push(createPendingPairing(dir, `user${i}`, { now: i }).code);
		const data = readPairings(dir, 100);
		assert.equal(data.pending.length, 16);
		// 最旧的被丢弃，最新的保留
		assert.equal(completePairing(dir, codes[0], { now: 100 }), null);
		assert.deepEqual(completePairing(dir, codes[19], { now: 100 }), { userid: "user19" });
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("runSetupCommand: setup channel wecom pair <code> 完成配对并打印 userid；无效码退出 1", () => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-pair-"));
	try {
		const config = fakeConfig(dir);
		// CLI 路径用真实 Date.now()，pending 必须用真实时间创建（默认 TTL 10 分钟内有效）
		const { code } = createPendingPairing(dir, "zhangsan");
		const out = { log: "", err: "" };
		const log = console.log;
		const error = console.error;
		console.log = (s: string) => { out.log += s; };
		console.error = (s: string) => { out.err += s; };
		try {
			assert.equal(runSetupCommand(config, ["channel", "wecom", "pair", code]), 0);
			assert.match(out.log, /配对成功/);
			assert.match(out.log, /zhangsan/);
			// 重复执行同一码：无效（一次性），退出 1
			assert.equal(runSetupCommand(config, ["channel", "wecom", "pair", code]), 1);
			assert.match(out.err, /无效或已过期/);
			// 缺参
			assert.equal(runSetupCommand(config, ["channel", "wecom", "pair"]), 1);
			assert.match(out.err, /用法/);
		} finally {
			console.log = log;
			console.error = error;
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
