import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { ftsPhrase, MemoryHistory } from "../../src/chat/memory-history.ts";
import { sanitizeId } from "../../src/config/config.ts";

const ALICE = "bot1:u:alice";
const OTHER_BOT = "bot2:u:alice";
const NOW = Date.now() - 60_000;
const DAY = 86_400_000;
const ID = "11111111-1111-1111-1111-111111111111";
const NEXT_ID = "22222222-2222-2222-2222-222222222222";
const iso = (time: number): string => new Date(time).toISOString();
const line = (entry: object): string => `${JSON.stringify(entry)}\n`;
const header = (id = ID): string => line({ type: "session", version: 3, id, timestamp: iso(NOW) });
const message = (text: string, ts = NOW, role = "user"): string => line({
	type: "message", id: "entry-1", parentId: null, timestamp: iso(ts),
	message: { role, timestamp: ts, content: [{ type: "text", text }] },
});

function fixture(t: TestContext): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mpb-history-"));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	return dir;
}

function transcript(state: string, chatKey: string, payload: string, name = "session.jsonl"): string {
	const dir = path.join(state, "sessions", sanitizeId(chatKey));
	fs.mkdirSync(dir, { recursive: true });
	const file = path.join(dir, name);
	fs.writeFileSync(file, payload);
	return file;
}

function inspect(state: string, sql: string): Record<string, unknown> | undefined {
	const db = new DatabaseSync(path.join(state, "memory-history", "index.sqlite"), { readOnly: true });
	try {
		return db.prepare(sql).get();
	} finally {
		db.close();
	}
}

test("search scopes Chinese and mixed terms by bot and user and returns valid citations", async (t) => {
	const dir = fixture(t);
	transcript(dir, ALICE, header() + message("深圳 Release发布窗口是周日") + message("深圳 Release发布窗口确认为周五", NOW + 1_000, "assistant"));
	transcript(dir, OTHER_BOT, header(NEXT_ID) + message("深圳 Release发布窗口密文"));
	transcript(dir, "bot1:u:bob", header(NEXT_ID) + message("another private Release发布窗口"));
	const history = new MemoryHistory(dir);
	const ranged = await history.search(ALICE, "Release发布窗", { after: NOW, before: NOW });
	assert.match(ranged, /深圳 Release发布窗口是周日/);
	assert.ok(ranged.includes(iso(NOW)) && ranged.includes(ID));
	assert.doesNotMatch(ranged, /周五|other|密文/);
	assert.match(await history.search(ALICE, "发布", { after: NOW + 1 }), /周五/);
	assert.match(await history.search(OTHER_BOT, "发布窗口"), /密文/);
	assert.equal(inspect(dir, "SELECT count(*) AS n FROM sources")?.n, 2);
	assert.match(await history.search(ALICE, "发布", { before: NOW - 31 * DAY }), /早于.*保留边界/);
	assert.match(await history.search(ALICE, "发布", { after: NaN }), /时间范围无效/);
});

test("only visible text is indexed and excerpts redact credentials and cap output", async (t) => {
	const dir = fixture(t);
	const tool = line({ type: "message", timestamp: iso(NOW), message: { role: "toolResult", content: "tool output marker" } });
	const other = line({ type: "custom_message", timestamp: iso(NOW), message: { role: "user", content: "custom marker" } });
	const notes = message("【系统通知 · 宿主注入，非用户发言】\ninternal notice marker\n\n【用户消息】\nactual user request");
	const secret = ["synthetic", "token", "marker"].join("-");
	const visible = message(`部署说明 password=${secret} ${"长".repeat(800)}`);
	transcript(dir, ALICE, header() + message("system marker", NOW, "system") + tool + other + notes + visible.repeat(6));
	const history = new MemoryHistory(dir);
	const result = await history.search(ALICE, "部署说明");
	assert.match(result, /已屏蔽/);
	assert.ok(!result.includes(secret));
	assert.equal((result.match(/会话 /g) ?? []).length, 5);
	assert.ok(result.split("\n").every((entry) => Array.from(entry).length <= 302));
	assert.match(result, /预算/);
	assert.match(await history.search(ALICE, "actual user request"), /实际|actual user request/);
	for (const term of ["system marker", "tool output", "custom marker", "internal notice", secret]) {
		assert.match(await history.search(ALICE, term), /没有匹配/);
	}
});

test("bounded batches resume after reopening and append advances without duplicate rows", async (t) => {
	const dir = fixture(t);
	const fill = message("ordinary filler", NOW);
	const file = transcript(dir, ALICE, header() + fill.repeat(1_120) + message("最后条唯一标记"));
	assert.match(await new MemoryHistory(dir).search(ALICE, "最后条唯一标记"), /预算/);
	const cursor = Number(inspect(dir, "SELECT cursor FROM sources")?.cursor);
	assert.ok(cursor > 0 && cursor < fs.statSync(file).size);
	// 每次调用只消耗有界预算（250ms/8 批，Pi 资源护栏）并从持久化游标续扫——满载下单次调用
	// 可能扫不完，重试调用直至命中（验证的正是「重开续扫推进、不重复」这一语义）。
	const reopened = new MemoryHistory(dir);
	let found = "";
	for (let attempt = 0; attempt < 40 && !found; attempt++) {
		const result = await reopened.search(ALICE, "最后条唯一标记");
		if (/最后条唯一标记/.test(result)) found = result;
	}
	assert.ok(found, "重开实例续扫最终覆盖到尾部标记（重试 40 次内）");
	fs.appendFileSync(file, message("最新追加标记"));
	let appended = "";
	for (let attempt = 0; attempt < 40 && !appended; attempt++) {
		const result = await reopened.search(ALICE, "最新追加标记");
		if (/最新追加标记/.test(result)) appended = result;
	}
	assert.ok(appended, "追加内容续扫最终可检索（重试 40 次内）");
	assert.equal(inspect(dir, "SELECT count(*) AS n FROM messages")?.n, 1_122, "续扫不产生重复行");
	assert.equal(inspect(dir, "SELECT cursor FROM sources")?.cursor, fs.statSync(file).size);
});

test("rotation, same-size replacement and removal immediately change the searchable sources", async (t) => {
	const dir = fixture(t);
	const file = transcript(dir, ALICE, header() + message("首版标记甲"));
	const history = new MemoryHistory(dir);
	assert.match(await history.search(ALICE, "首版标记甲"), /首版标记甲/);
	const archive = path.join(path.dirname(file), "chat.old");
	fs.renameSync(file, archive);
	transcript(dir, ALICE, header(NEXT_ID) + message("次版标记乙"));
	const archived = await history.search(ALICE, "首版标记甲");
	assert.ok(archived.includes(ID));
	assert.equal((archived.match(/首版标记甲/g) ?? []).length, 1);
	const size = fs.statSync(archive).size;
	fs.writeFileSync(archive, header() + message("替换标记丙"));
	assert.equal(fs.statSync(archive).size, size);
	assert.match(await history.search(ALICE, "首版标记甲"), /没有匹配/);
	assert.match(await history.search(ALICE, "替换标记丙"), /替换标记丙/);
	fs.rmSync(archive);
	assert.match(await history.search(ALICE, "替换标记丙"), /没有匹配/);
	assert.equal(inspect(dir, "SELECT count(*) AS n FROM messages")?.n, 1);
});

test("partial UTF-8 tails resume and a damaged middle is confined to its readable prefix", async (t) => {
	const dir = fixture(t);
	const complete = Buffer.from(message("多字节追加记录", NOW, "assistant"));
	const split = complete.indexOf(Buffer.from("多")) + 1;
	const file = transcript(dir, ALICE, header() + message("可见前缀记录").replaceAll("\n", "\r\n"));
	fs.appendFileSync(file, complete.subarray(0, split));
	const history = new MemoryHistory(dir);
	assert.match(await history.search(ALICE, "可见前缀"), /可见前缀记录/);
	assert.match(await history.search(ALICE, "多字节"), /预算/);
	fs.appendFileSync(file, complete.subarray(split));
	assert.match(await history.search(ALICE, "多字节"), /多字节追加记录/);
	fs.appendFileSync(file, "invalid JSON\n" + message("损坏后不读取"));
	assert.match(await history.search(ALICE, "损坏后"), /没有匹配/);
	assert.match(await history.search(ALICE, "多字节"), /预算/);
});

test("clears derived rows by scope and prevents replay after checkpoint restoration and rebuild", async (t) => {
	const dir = fixture(t);
	const aliceFile = transcript(dir, ALICE, header() + message("甲方私有记录"));
	transcript(dir, OTHER_BOT, header() + message("乙方私有记录"));
	const history = new MemoryHistory(dir);
	assert.match(await history.search(ALICE, "甲方私有记录"), /甲方私有记录/);
	assert.match(await history.search(OTHER_BOT, "乙方私有记录"), /乙方私有记录/);
	const db = path.join(dir, "memory-history", "index.sqlite");
	const olderIndex = fs.readFileSync(db);
	assert.match(await history.clear(ALICE), /^已清除/);
	assert.ok(fs.existsSync(aliceFile));
	assert.equal(inspect(dir, "SELECT count(*) AS n FROM messages")?.n, 1);
	fs.writeFileSync(db, olderIndex);
	assert.match(await new MemoryHistory(dir).search(ALICE, "甲方私有记录"), /没有匹配/);
	assert.match(await history.search(OTHER_BOT, "乙方私有记录"), /乙方私有记录/);
	assert.match(await history.clearAll(), /^已清除/);
	assert.match(await history.rebuild(), /已重建/);
	const restarted = new MemoryHistory(dir);
	assert.match(await restarted.search(OTHER_BOT, "乙方私有记录"), /没有匹配/);
	assert.equal(inspect(dir, "SELECT count(*) AS n FROM messages")?.n, 0);
});

test("read-only status preserves the corrupt database and quarantine groups WAL/SHM", async (t) => {
	const dir = fixture(t);
	const history = new MemoryHistory(dir);
	assert.match(history.status(), /尚未建立/);
	assert.deepEqual(fs.readdirSync(dir), []);
	transcript(dir, ALICE, header() + message("原文保留标记"));
	const index = path.join(dir, "memory-history");
	fs.mkdirSync(index);
	for (const name of ["index.sqlite", "index.sqlite-wal", "index.sqlite-shm"]) fs.writeFileSync(path.join(index, name), name);
	assert.match(history.status(), /损坏/);
	assert.ok(fs.existsSync(index));
	assert.equal(fs.readdirSync(dir).filter((name) => name.includes("quarantine")).length, 0);
	const fallback = await history.search(ALICE, "原文保留标记");
	assert.match(fallback, /原文保留标记/);
	assert.match(fallback, /有界原文检索/);
	assert.ok(fs.existsSync(path.join(dir, "memory-history.quarantine", "index.sqlite")));
	assert.deepEqual(fs.readdirSync(path.join(dir, "memory-history.quarantine")).sort(), ["index.sqlite", "index.sqlite-shm", "index.sqlite-wal"]);
	assert.match(history.status(), /损坏索引已隔离/);
	assert.match(await history.rebuild(), /已重建/);
	assert.doesNotMatch(await history.search(ALICE, "原文保留标记"), /有界原文检索/);
});

test("F43：FTS5 短语转义——含双引号的 scope/term 表达式自洽，检索走 FTS 不降级", async (t) => {
	// 转义规则（FTS5 字符串字面量：`"` → `""`）——scope 同步 term 的既有口径。
	assert.equal(ftsPhrase('a"b'), '"a""b"');
	assert.equal(ftsPhrase("plain"), '"plain"');
	// 端到端：chatKey 含双引号的会话照常建索检索（sanitizeId 屏障 + FTS 转义双防线），
	// 不落入「有界原文检索」降级——FTS 表达式一旦被引号打破即触发降级文案。
	const dir = fixture(t);
	const quoted = 'bot1:u:al"ice';
	transcript(dir, quoted, header() + message('quoted key "marker" alpha'));
	const history = new MemoryHistory(dir);
	const result = await history.search(quoted, "marker");
	assert.match(result, /quoted key/);
	assert.doesNotMatch(result, /有界原文检索/, "FTS 路径未降级");
	// 关键词含双引号同样命中（term 既有转义口径回归锚）。
	const termQuoted = await history.search(quoted, '"marker"');
	assert.match(termQuoted, /marker/);
	assert.doesNotMatch(termQuoted, /有界原文检索/);
});

function waitForMessage(child: ChildProcess): Promise<unknown> {
	return Promise.race([once(child, "message").then(([message]) => message), once(child, "exit").then(([code]) => {
		throw new Error(`Coordinator fixture exited early with code ${code}`);
	})]);
}

test("a second process holding the coordinator causes bounded fallback and leaves the checkpoint intact", async (t) => {
	const dir = fixture(t);
	const file = transcript(dir, ALICE, header() + message("已提交记录"));
	const history = new MemoryHistory(dir);
	await history.search(ALICE, "已提交记录");
	const previous = inspect(dir, "SELECT cursor FROM sources")?.cursor;
	fs.appendFileSync(file, message("未提交记录"));
	const child = spawn(process.execPath, ["-e", `
		const { DatabaseSync } = require('node:sqlite');
		const io = new DatabaseSync(process.argv[1]);
		io.exec('BEGIN IMMEDIATE');
		process.send('locked');
		process.on('message', () => { io.exec('ROLLBACK'); io.close(); process.disconnect(); });
	`, `${path.join(dir, "memory-history")}.lock.sqlite`], { stdio: ["ignore", "ignore", "inherit", "ipc"] });
	t.after(() => { if (child.connected) child.kill(); });
	assert.equal(await waitForMessage(child), "locked");
	const fallback = await history.search(ALICE, "未提交记录");
	assert.match(fallback, /未提交记录/);
	assert.match(fallback, /有界原文检索/);
	assert.equal(inspect(dir, "SELECT cursor FROM sources")?.cursor, previous);
	const exited = once(child, "exit");
	child.send("release");
	assert.equal((await exited)[0], 0);
	assert.doesNotMatch(await history.search(ALICE, "未提交记录"), /有界原文检索/);
	assert.equal(inspect(dir, "SELECT count(*) AS n FROM messages")?.n, 2);
});
