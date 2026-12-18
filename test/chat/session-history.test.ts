import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { listHistoryFiles, sessionHistorySearch } from "../../src/chat/session-history.ts";
import { sanitizeId } from "../../src/config/config.ts";

function fixture(): { dir: string; chatKey: string; sessionDir: string } {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-history-"));
	const chatKey = "bot1:u:alice";
	const sessionDir = path.join(dir, "sessions", sanitizeId(chatKey));
	mkdirSync(sessionDir, { recursive: true });
	// 合法 JSONL：用户/助手文本 + 一条坏条目
	const lines = [
		JSON.stringify({ header: true }),
		JSON.stringify({ message: { role: "user", content: "深圳明天会下雨吗" } }),
		JSON.stringify({ message: { role: "assistant", content: "根据预报，深圳明天有阵雨。" } }),
		"{broken-json",
		JSON.stringify({ message: { role: "user", content: "谢谢" } }),
	];
	writeFileSync(path.join(sessionDir, "2026-12-01T10-00-00-aaa.jsonl"), lines.join("\n") + "\n");
	return { dir, chatKey, sessionDir };
}

test("session_search：命中本作用域、坏条跳过计数、空查询 invalid_input（TC-22/AC-6）", () => {
	const { dir, chatKey, sessionDir } = fixture();
	try {
		const page = sessionHistorySearch({ stateDir: dir, chatKey, query: "深圳" });
		assert.ok(page.ok);
		assert.equal(page.hits?.length, 2, "user+assistant 各 1 命中");
		assert.equal(page.skippedLines, 1, "坏条跳过并计数");
		assert.match(page.hits![0].snippet, /深圳/);
		// 空查询
		assert.equal(sessionHistorySearch({ stateDir: dir, chatKey, query: "  " }).reason, "invalid_input");
		assert.equal(sessionHistorySearch({ stateDir: dir, chatKey, query: "" }).reason, "invalid_input");
		// 无命中
		const none = sessionHistorySearch({ stateDir: dir, chatKey, query: "不存在的词" });
		assert.ok(none.ok);
		assert.equal(none.hits?.length, 0);
	} finally {
		rmSync(path.dirname(sessionDir), { recursive: true, force: true });
		rmSync(dir, { recursive: true, force: true });
	}
});

test("session_search：跨作用域零泄漏——他主体/他 Bot 的会话目录不可见（TC-22）", () => {
	const { dir, chatKey, sessionDir } = fixture();
	try {
		// 另一主体查询自己的 scope：无目录 → 空页（零数据、零路径）
		const other = sessionHistorySearch({ stateDir: dir, chatKey: "bot1:u:bob", query: "深圳" });
		assert.ok(other.ok);
		assert.equal(other.hits?.length, 0);
		// sessionId 直读他方文件：invalid_session（零泄漏）
		const file = listHistoryFiles(sessionDir)[0].name;
		const illegal = sessionHistorySearch({ stateDir: dir, chatKey: "bot1:u:bob", query: "深圳", sessionId: file });
		assert.equal(illegal.reason, "invalid_session");
		// 路径穿越拒绝
		const traversal = sessionHistorySearch({ stateDir: dir, chatKey, query: "深圳", sessionId: "../../etc/passwd" });
		assert.equal(traversal.reason, "invalid_session");
	} finally {
		rmSync(path.dirname(sessionDir), { recursive: true, force: true });
		rmSync(dir, { recursive: true, force: true });
	}
});

test("session_search：分页 cursor 续读、换词/轮转失效（TC-22）", () => {
	const { dir, chatKey, sessionDir } = fixture();
	try {
		const file = path.join(sessionDir, "2026-12-01T10-00-00-aaa.jsonl");
		// 追加更多命中便于翻页
		for (let i = 0; i < 15; i++) {
			appendFileSync(file, `${JSON.stringify({ message: { role: "user", content: `深圳天气追问 ${i}` } })}\n`);
		}
		const first = sessionHistorySearch({ stateDir: dir, chatKey, query: "深圳", limit: 5 });
		assert.equal(first.hits?.length, 5);
		assert.ok(first.nextCursor, "有续页");
		const second = sessionHistorySearch({ stateDir: dir, chatKey, query: "深圳", limit: 5, cursor: first.nextCursor });
		assert.ok(second.ok);
		assert.equal(second.hits?.length, 5);
		// 不重叠
		const firstOffsets = new Set(first.hits!.map((hit) => `${hit.sessionId}:${hit.offset}`));
		assert.ok(second.hits!.every((hit) => !firstOffsets.has(`${hit.sessionId}:${hit.offset}`)), "续页不重复");
		// 换词 → cursor 失效
		const wrongWord = sessionHistorySearch({ stateDir: dir, chatKey, query: "广州", cursor: first.nextCursor });
		assert.equal(wrongWord.reason, "cursor_expired");
		// 文件轮转（mtime/size 变化）→ cursor 失效
		appendFileSync(file, "extra\n");
		const rotated = sessionHistorySearch({ stateDir: dir, chatKey, query: "深圳", cursor: first.nextCursor });
		assert.equal(rotated.reason, "cursor_expired");
	} finally {
		rmSync(path.dirname(sessionDir), { recursive: true, force: true });
		rmSync(dir, { recursive: true, force: true });
	}
});

test("session_search：chat.old 快照合法、扫描预算 4 MiB 生效（NFR）", () => {
	const { dir, chatKey, sessionDir } = fixture();
	try {
		writeFileSync(path.join(sessionDir, "chat.old"), `${JSON.stringify({ message: { role: "user", content: "旧快照里的深圳记录" } })}\n`);
		const page = sessionHistorySearch({ stateDir: dir, chatKey, query: "深圳" });
		assert.ok(page.hits?.some((hit) => hit.sessionId === "chat.old"), "chat.old 参与检索");
		// 扫描预算：超大文件停在预算边界并返回续读 cursor
		const big = path.join(sessionDir, "big.jsonl");
		writeFileSync(big, `${JSON.stringify({ message: { role: "user", content: `深圳开头 ${"填充".repeat(2000)}` } })}\n`);
		appendFileSync(big, `${JSON.stringify({ message: { role: "user", content: "深圳结尾" } })}\n`.repeat(3000));
		const limited = sessionHistorySearch({ stateDir: dir, chatKey, query: "深圳", limit: 20 });
		assert.ok(limited.ok);
		assert.ok((limited.scannedBytes ?? 0) <= 4 * 1024 * 1024 + 4096, "扫描预算生效");
	} finally {
		rmSync(path.dirname(sessionDir), { recursive: true, force: true });
		rmSync(dir, { recursive: true, force: true });
	}
});
