import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { PAGE_BYTES, ToolResultStore } from "../../src/infra/tool-results.ts";

function newStore(dir: string, over: { quotaBytes?: number; ttlMs?: number; now?: () => number } = {}): ToolResultStore {
	return new ToolResultStore({ stateDir: dir, quotaBytes: over.quotaBytes, ttlMs: over.ttlMs, now: over.now, secret: "test-secret" });
}

test("store/readPage：8 KiB 分页、码点边界、重组等于原文（TC-12）", () => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-results-"));
	try {
		const store = newStore(dir);
		// 多字节中文（每字符 3 字节）+ ASCII：验证 UTF-8 码点边界
		const text = "结果".repeat(5000) + "end";
		const stored = store.store({ callId: "call-1", scopeRef: "scope-a", content: Buffer.from(text, "utf8") });
		assert.ok(stored.ok && stored.artifactId);
		const pages: string[] = [];
		let cursor: string | null = null;
		let pageCount = 0;
		do {
			const page = store.readPage(stored.artifactId!, { scopeRef: "scope-a", cursor });
			assert.ok(page.ok);
			pages.push(page.page!);
			pageCount++;
			assert.ok(Buffer.byteLength(page.page!, "utf8") <= PAGE_BYTES, `page ${pageCount} ≤ ${PAGE_BYTES} bytes`);
			cursor = page.nextCursor ?? null;
		} while (cursor);
		assert.equal(pages.join(""), text, "重组等于原文");
		assert.equal(pageCount, Math.ceil(Buffer.byteLength(text, "utf8") / PAGE_BYTES), "页数符合 8KiB 直切");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("readPage：他主体/他 Bot 越权零数据（unauthorized，不泄漏路径）（TC-12）", () => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-results-authz-"));
	try {
		const store = newStore(dir);
		const stored = store.store({ callId: "call-2", scopeRef: "bot1|user1|wecom", content: Buffer.from("secret-content", "utf8") });
		assert.ok(stored.ok);
		const stranger = store.readPage(stored.artifactId!, { scopeRef: "bot2|user1|wecom" });
		assert.equal(stranger.ok, false);
		assert.equal(stranger.reason, "unauthorized");
		assert.equal(stranger.page, undefined, "越权零数据");
		// 同 scope 读取正常
		const owner = store.readPage(stored.artifactId!, { scopeRef: "bot1|user1|wecom" });
		assert.ok(owner.ok);
		assert.equal(owner.page, "secret-content");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("readPage：过期产物明确回执（expired），与空页可区分（TC-12/AC-3）", () => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-results-exp-"));
	try {
		let now = 1000;
		const store = newStore(dir, { ttlMs: 5_000, now: () => now });
		const stored = store.store({ callId: "call-3", scopeRef: "s", content: Buffer.from("data", "utf8") });
		assert.ok(stored.ok);
		now += 5_001;
		const page = store.readPage(stored.artifactId!, { scopeRef: "s" });
		assert.equal(page.ok, false);
		assert.equal(page.reason, "expired");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("store：总额度耗尽 → 部分保存标 truncated；额度归零拒绝；到期清理恢复（NFR-3）", () => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-results-quota-"));
	try {
		let now = 1000;
		const store = newStore(dir, { quotaBytes: 1000, ttlMs: 60_000, now: () => now });
		const first = store.store({ callId: "call-4", scopeRef: "s", content: Buffer.alloc(800, "a") });
		assert.ok(first.ok);
		const second = store.store({ callId: "call-5", scopeRef: "s", content: Buffer.alloc(500, "b") });
		// 剩余额度 200：部分保存并标 truncated（§5.1 配额满时标注截断）。
		assert.ok(second.ok);
		assert.equal(second.artifact?.truncated, true);
		assert.equal(second.artifact?.bytes, 200);
		const third = store.store({ callId: "call-6", scopeRef: "s", content: Buffer.alloc(100, "c") });
		assert.equal(third.ok, false);
		assert.equal(third.reason, "quota", "额度归零拒绝");
		// 到期后惰性淘汰腾出额度
		now += 61_000;
		const fourth = store.store({ callId: "call-7", scopeRef: "s", content: Buffer.alloc(500, "d") });
		assert.ok(fourth.ok, "过期清理后额度恢复");
		assert.equal(fourth.artifact?.truncated, undefined, "额度充足时完整保存");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("store：总额不足的部分保存标记 truncated（写盘失败/超限可辨认，TC-12）", () => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-results-trunc-"));
	try {
		const store = newStore(dir, { quotaBytes: 1000, ttlMs: 60_000 });
		const stored = store.store({ callId: "call-7", scopeRef: "s", content: Buffer.alloc(3000, "x") });
		assert.ok(stored.ok);
		assert.equal(stored.artifact?.truncated, true);
		assert.equal(stored.artifact?.bytes, 1000);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("artifactId：伪造令牌 invalid_cursor；purge 按授权删除（TC-12）", () => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-results-token-"));
	try {
		const store = newStore(dir);
		const stored = store.store({ callId: "call-8", scopeRef: "s", content: Buffer.from("x", "utf8") });
		assert.ok(stored.ok);
		const forged = `${stored.artifactId!.slice(0, -2)}xx`;
		assert.equal(store.readPage(forged, { scopeRef: "s" }).reason, "invalid_cursor");
		assert.equal(store.purge(stored.artifactId!, "other"), false, "他主体不能删");
		assert.equal(store.purge(stored.artifactId!, "s"), true);
		assert.equal(store.readPage(stored.artifactId!, { scopeRef: "s" }).reason, "not_found");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
