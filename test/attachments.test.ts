import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { AttachmentInbox, type AttachmentMessage, type WeComAttachment } from "../src/attachments.ts";

const message: AttachmentMessage = { chatKey: "bot:u:admin", fromUserid: "admin", isGroup: false };
const file: WeComAttachment = { url: "https://example.com/file", aesKey: "example" };

test("attachment intake is private, saves the file, and parses only on explicit consent", async (t) => {
	const dir = await mkdtemp(path.join(tmpdir(), "mpb-inbox-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	let downloads = 0;
	let parses = 0;
	let analyses = 0;
	const inbox = new AttachmentInbox({
		tmpDir: dir,
		isAllowed: ({ fromUserid, isGroup }) => !isGroup && fromUserid === "admin",
		download: async (attachment) => {
			assert.deepEqual(attachment, file);
			downloads++;
			return { filename: "../../报告.txt", buffer: Buffer.from("文档正文") };
		},
		parse: async (target, filename) => {
			parses++;
			assert.equal(filename, "报告.txt");
			assert.equal(await readFile(target, "utf8"), "文档正文");
			return "# 报告\n\n文档正文";
		},
		analyse: async (markdown, request) => { analyses++; return `${request}: ${markdown}`; },
	});
	t.after(() => inbox.close());
	assert.match(await inbox.receive({ ...message, isGroup: true }, file), /管理员/);
	assert.equal(downloads, 0);
	const reply = await inbox.receive(message, file);
	const id = /\/attachment ([a-f0-9]+)/.exec(reply)?.[1];
	assert.ok(id);
	assert.equal(downloads, 1);
	assert.equal(parses, 0);
	assert.equal(await inbox.handleText(message, "确认"), null);
	assert.match(await inbox.handleText({ ...message, chatKey: "other:u:admin" }, `/attachment ${id}`) ?? "", /找不到/);
	assert.equal(await inbox.handleText(message, `/attachment ${id}`), "# 报告\n\n文档正文");
	assert.equal(parses, 1);
	assert.equal(analyses, 0);
	assert.match(await inbox.handleText(message, `/attachment ${id}`) ?? "", /找不到/);
	const secondId = /\/attachment ([a-f0-9]+)/.exec(await inbox.receive(message, file))?.[1];
	assert.match(await inbox.handleText(message, `/attachment ${secondId} 总结`) ?? "", /总结.*报告/s);
	assert.equal(analyses, 1);
	const cancelId = /\/attachment ([a-f0-9]+)/.exec(await inbox.receive(message, file))?.[1];
	assert.match(await inbox.handleText(message, `/attachment ${cancelId} 取消`) ?? "", /取消/);
	assert.equal(parses, 2);
	assert.deepEqual(await readdir(path.join(dir, "wecom-attachments")), []);
});

test("expired attachment is removed and cannot be processed", async (t) => {
	const dir = await mkdtemp(path.join(tmpdir(), "mpb-inbox-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	let now = 0;
	const inbox = new AttachmentInbox({
		tmpDir: dir, now: () => now, isAllowed: () => true,
		download: async () => ({ filename: "report.txt", buffer: Buffer.from("test") }),
		parse: async () => assert.fail("expired files must not be parsed"),
		analyse: async () => assert.fail("expired files must not be analysed"),
	});
	const id = /\/attachment ([a-f0-9]+)/.exec(await inbox.receive(message, file))?.[1];
	assert.ok(id);
	now += 15 * 60_000;
	assert.match(await inbox.handleText(message, `/attachment ${id}`) ?? "", /找不到/);
	assert.deepEqual(await readdir(path.join(dir, "wecom-attachments")), []);
});
