import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { AttachmentInbox, parseSaveRequest, saveToKnowledge, type AttachmentMessage, type WeComAttachment } from "../../src/channel/attachments.ts";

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
		save: async (markdown: string, name: string, request: string) => `saved:${name}:${request}:${markdown}`,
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

test("保存意图：触发 save 回调（含目录名/附加要求）；保存后附件保留可继续交互", async (t) => {
	const dir = await mkdtemp(path.join(tmpdir(), "mpb-inbox-"));
	const saved: Array<{ name: string; request: string }> = [];
	const { box } = inbox(t, {
		tmpDir: dir,
		save: async (markdown, name, request) => { saved.push({ name, request }); return `已保存（${markdown.length} 字符）`; },
	});
	await box.receive(message, file);
	// 保存到目录（带附加整理要求）
	assert.equal(await box.handleText(message, "保存到 架构 去掉标记"), "已保存（10 字符）");
	assert.deepEqual(saved, [{ name: "报告.txt", request: "保存到 架构 去掉标记" }]);
	// 保存后 pending 保留：还能继续总结
	assert.equal(await box.handleText(message, "总结全文"), "总结全文: # 报告\n\n文档正文");
	// 纯「保存」也命中
	assert.equal(await box.handleText(message, "保存"), "已保存（10 字符）");
	assert.equal(saved.length, 2);
	assert.deepEqual(parseSaveRequest("保存到 架构 去掉标记"), { dir: "架构", extra: "去掉标记" });
	assert.deepEqual(parseSaveRequest("保存"), { dir: null, extra: "" });
	assert.equal(parseSaveRequest("总结一下").dir, null, "非保存请求不误判目录");
});

test("saveToKnowledge：目录净化/冲突序号/权限/敏感拒；parseSaveRequest 边界", async (t) => {
	const dir = await mkdtemp(path.join(tmpdir(), "mpb-inbox-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	// 1) 基本落盘 + 目录创建
	const relative = await saveToKnowledge({ stateDir: dir, markdown: "# 笔记", name: "架构最佳实践.md", dir: "架构" });
	assert.equal(relative, path.join("obsidian", "架构", "架构最佳实践.md"));
	assert.equal((await readFile(path.join(dir, relative), "utf8")), "# 笔记");
	// 2) 同名冲突 → 序号
	const second = await saveToKnowledge({ stateDir: dir, markdown: "# 笔记", name: "架构最佳实践.md", dir: "架构" });
	assert.match(second, /架构最佳实践-2\.md$/);
	// 3) 目录名穿越/分隔符拒绝
	await assert.rejects(saveToKnowledge({ stateDir: dir, markdown: "x", name: "a.md", dir: "../evil" }), /分隔符|不合法/);
	await assert.rejects(saveToKnowledge({ stateDir: dir, markdown: "x", name: "a.md", dir: "a/b" }), /分隔符/);
	// 空目录名 falsy → 与 parseSaveRequest 一致落 obsidian 根
	const emptyDir = await saveToKnowledge({ stateDir: dir, markdown: "x", name: "空目录.md", dir: "" as unknown as string });
	assert.equal(emptyDir, path.join("obsidian", "空目录.md"));
	// 4) 敏感路径拒绝（不命中才可保存——obsidian 树默认不敏感）
	await assert.rejects(saveToKnowledge({ stateDir: dir, sensitivePatterns: ["架构"], markdown: "x", name: "a.md", dir: "架构" }), /敏感目标/);
	// 5) 空 dir = obsidian 根
	const rootSave = await saveToKnowledge({ stateDir: dir, markdown: "x", name: "根笔记.md", dir: null });
	assert.equal(rootSave, path.join("obsidian", "根笔记.md"));
	// 6) 目录名不合法字符净化为 _
	const cleaned = await saveToKnowledge({ stateDir: dir, markdown: "x", name: "a.md", dir: "架构?目录" });
	assert.ok(cleaned === path.join("obsidian", "架构_目录", "a.md"), `实际: ${cleaned}`);
});
