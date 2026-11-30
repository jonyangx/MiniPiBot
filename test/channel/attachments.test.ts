import assert from "node:assert/strict";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { AttachmentInbox, type AttachmentMessage, type WeComAttachment } from "../../src/channel/attachments.ts";

const message: AttachmentMessage = { chatKey: "bot:u:admin", fromUserid: "admin", isGroup: false };
const file: WeComAttachment = { url: "https://example.com/file", aesKey: "example" };

function inbox(t: TestContext, over: Partial<ConstructorParameters<typeof AttachmentInbox>[0]> = {}) {
	const dir = over.tmpDir;
	t.after(() => rm(dir!, { recursive: true, force: true }));
	const host = {
		tmpDir: dir!,
		isAllowed: ({ fromUserid, isGroup }: AttachmentMessage) => !isGroup && fromUserid === "admin",
		download: async () => ({ filename: "报告.txt", buffer: Buffer.from("文档正文") }),
		parse: async (_file: string, filename: string) => `# ${filename.replace(/\.txt$/, "")}\n\n文档正文`,
		analyse: async (markdown: string, request: string) => `${request}: ${markdown}`,
		...over,
	};
	return { host: host as ConstructorParameters<typeof AttachmentInbox>[0], box: new AttachmentInbox(host as ConstructorParameters<typeof AttachmentInbox>[0]) };
}

test("附件暂存后用自然语言驱动：无斜杠命令、Markdown 固定流程、模型意图延续", async (t) => {
	const dir = await mkdtemp(path.join(tmpdir(), "mpb-inbox-"));
	let downloads = 0;
	let parses = 0;
	let analyses = 0;
	const { box } = inbox(t, {
		tmpDir: dir,
		download: async () => { downloads++; return { filename: "报告.txt", buffer: Buffer.from("文档正文") }; },
		parse: async (_file, filename) => { parses++; return `# ${filename.replace(/\.txt$/, "")}\n\n文档正文`; },
		analyse: async (markdown, request) => { analyses++; return `${request}: ${markdown}`; },
	});
	const reply = await box.receive(message, file);
	assert.equal(downloads, 1);
	assert.ok(reply.includes("报告.txt"), "回复应包含文件名");
	assert.ok(reply.includes("1️⃣") && reply.includes("转为 Markdown"), "应提供编号选项卡");
	assert.ok(reply.includes("🗑️") && reply.includes("取消"), "应提供取消选项");
	assert.ok(!reply.includes("/attachment"), "不应出现斜杠命令");
	assert.equal(parses, 0, "确认前不解析");
	assert.equal(await box.handleText(message, "/doc /tmp/其他"), null, "斜杠命令不劫持");
	assert.equal(await box.handleText(message, "1"), "# 报告\n\n文档正文");
	assert.equal(parses, 1);
	assert.equal(analyses, 0, "Markdown 转换不调用模型");
	assert.equal(await box.handleText(message, "2"), "总结全文: # 报告\n\n文档正文");
	assert.equal(analyses, 1);
	assert.equal(await box.handleText(message, "3"), "ℹ️ 请直接输入你的问题，我会基于当前附件回答。");
	assert.equal(analyses, 1, "选项 3 仅提示输入问题");
	assert.equal(await box.handleText(message, "文中预算是多少？"), "文中预算是多少？: # 报告\n\n文档正文");
	assert.equal(analyses, 2);
	assert.equal(parses, 1, "解析结果应缓存复用");
});

test("无待处理附件时不劫持普通聊天；取消后恢复普通会话", async (t) => {
	const dir = await mkdtemp(path.join(tmpdir(), "mpb-inbox-"));
	const { box } = inbox(t, { tmpDir: dir });
	assert.equal(await box.handleText(message, "你好"), null, "无暂存不拦截");
	await box.receive(message, file);
	const cancelReply = await box.handleText(message, "取消");
	assert.ok(cancelReply);
	const after = await box.handleText(message, "总结");
	assert.equal(after, null, "取消后不再拦截");
});

test("新附件替换当前上下文；过期后清理并放行普通聊天", async (t) => {
	const dir = await mkdtemp(path.join(tmpdir(), "mpb-inbox-"));
	let now = 0;
	let parsedName = "";
	const { box } = inbox(t, {
		tmpDir: dir, now: () => now,
		parse: async (_file, filename) => { parsedName = filename; return `# ${filename}`; },
	});
	await box.receive(message, { url: "https://example.com/1" });
	const root = path.join(dir, "wecom-attachments");
	assert.equal((await readdir(root)).length, 1);
	await box.receive(message, { url: "https://example.com/2", });
	assert.equal((await readdir(root)).length, 1, "新附件替换旧上下文");
	await box.handleText(message, "转 markdown");
	assert.equal(parsedName, "报告.txt", "解析的是最新附件");
	now += 15 * 60_000;
	assert.equal(await box.handleText(message, "总结"), null, "过期后不再拦截");
	assert.equal((await readdir(root)).length, 0, "过期附件已清理");
});
