import assert from "node:assert/strict";
import { setImmediate as nextTurn } from "node:timers/promises";
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { canSymlink, skipUnless } from "../helpers.ts";
import { AttachmentInbox, parseSaveRequest, saveToKnowledge, type AttachmentImageMime, type AttachmentMessage, type WeComAttachment } from "../../src/channel/attachments.ts";

const message: AttachmentMessage = { chatKey: "bot:u:admin", fromUserid: "admin", isGroup: false };
const file: WeComAttachment = { url: "https://example.com/file", aesKey: "example" };
const imageFile: WeComAttachment = { url: "https://example.com/pic.png", aesKey: "example", kind: "image", caption: "图里是什么？" };

function deferred<T>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((done) => { resolve = done; });
	return { promise, resolve };
}

type TestInboxOptions = Partial<Omit<ConstructorParameters<typeof AttachmentInbox>[0], "download" | "notify">> & {
	download?: (file: WeComAttachment, signal: AbortSignal) => Promise<{ buffer: Buffer; filename?: string; imageMime?: AttachmentImageMime }>;
};

function inbox(t: TestContext, { download, ...over }: TestInboxOptions) {
	const dir = over.tmpDir!;
	const notices: string[] = [];
	t.after(() => rm(dir, { recursive: true, force: true }));
	const host: ConstructorParameters<typeof AttachmentInbox>[0] = {
		tmpDir: dir,
		isAllowed: ({ fromUserid, isGroup }) => !isGroup && fromUserid === "admin",
		download: async (attachment, destination, signal) => {
			const { buffer, filename, imageMime } = download
				? await download(attachment, signal)
				: { filename: "报告.txt", buffer: Buffer.from("文档正文"), imageMime: undefined };
			await writeFile(destination, buffer, { flag: "wx" });
			return { filename, bytes: buffer.length, sha256: "a".repeat(64), imageMime };
		},
		notify: async (_message, text) => { notices.push(text); },
		parse: async (_file, filename) => `# ${filename.replace(/\.txt$/, "")}\n\n文档正文`,
		analyse: async (markdown, request) => `${request}: ${markdown}`,
		save: async (markdown, name, request) => `saved:${name}:${request}:${markdown}`,
		...over,
	};
	const box = new AttachmentInbox(host);
	return {
		host, box, notices,
		ready: async (attachment = file) => {
			const prior = notices.length;
			await box.receive(message, attachment);
			await box.waitForIdle();
			assert.equal(notices.length, prior + 1);
			return notices.at(-1)!;
		},
	};
}

test("附件暂存后用自然语言驱动：无斜杠命令、Markdown 固定流程、模型意图延续", async (t) => {
	const dir = await mkdtemp(path.join(tmpdir(), "mpb-inbox-"));
	let downloads = 0;
	let parses = 0;
	let analyses = 0;
	const { box, ready } = inbox(t, {
		tmpDir: dir,
		download: async () => { downloads++; return { filename: "报告.txt", buffer: Buffer.from("文档正文") }; },
		parse: async (_file, filename) => { parses++; return `# ${filename.replace(/\.txt$/, "")}\n\n文档正文`; },
		analyse: async (markdown, request) => { analyses++; return `${request}: ${markdown}`; },
	});
	const reply = await ready();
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

test("Markdown 附件菜单省略转换选项，保留总结、提问和保存入口", async (t) => {
	for (const filename of ["说明.md", "说明.MD"]) {
		const { box, ready } = inbox(t, {
			tmpDir: await mkdtemp(path.join(tmpdir(), "mpb-inbox-")),
			download: async () => ({ filename, buffer: Buffer.from("# 说明\n\n文档正文") }),
			parse: async () => "# 说明\n\n文档正文",
		});
		const reply = await ready();
		assert.ok(reply.includes(filename));
		assert.doesNotMatch(reply, /1️⃣|转为 Markdown/);
		assert.match(reply, /2️⃣ 📋 总结全文/);
		assert.match(reply, /3️⃣ ❓ 直接提问/);
		assert.match(reply, /4️⃣ 💾 保存到知识库/);
		assert.equal(await box.handleText(message, "2"), "总结全文: # 说明\n\n文档正文");
	}
});

test("接收和全文总结立即回执，完成后通知，重启可恢复附件", async (t) => {
	const dir = await mkdtemp(path.join(tmpdir(), "mpb-inbox-"));
	const download = deferred<void>();
	const summary = deferred<string>();
	const { box, host, notices } = inbox(t, {
		tmpDir: dir,
		download: async () => { await download.promise; return { buffer: Buffer.from("正文"), filename: "说明.md" }; },
		reader: {
			supports: (name: string) => name.endsWith(".md"),
			answer: async () => "分块答复",
			summarize: async () => summary.promise,
		},
	});
	assert.match(await box.receive(message, file), /正在后台下载.*任务/s);
	assert.deepEqual(notices, []);
	assert.match(await box.handleText(message, "2") ?? "", /正在后台下载/);
	download.resolve();
	await box.waitForIdle();
	assert.match(notices[0]!, /已收到附件.*说明.md/);
	assert.match(await box.handleText(message, "2") ?? "", /正在后台总结/);
	assert.match(await box.handleText(message, "2") ?? "", /正在后台总结/);
	summary.resolve("全文总结：覆盖最后一块");
	await box.waitForIdle();
	assert.match(notices[1]!, /覆盖最后一块/);
	await box.close();
	const restarted = new AttachmentInbox(host);
	await restarted.restore();
	assert.equal(await restarted.handleText(message, "正文说了什么？"), "分块答复");
	await restarted.close();
});

test("取消进行中的下载会中止写入并删除临时文件", async (t) => {
	const dir = await mkdtemp(path.join(tmpdir(), "mpb-inbox-"));
	const started = deferred<void>();
	const { box, notices } = inbox(t, {
		tmpDir: dir,
		download: async (_file, signal) => {
			started.resolve();
			while (!signal.aborted) await nextTurn();
			signal.throwIfAborted();
			throw new Error("unreachable");
		},
	});
	assert.match(await box.receive(message, file), /正在后台下载/);
	await started.promise;
	assert.match(await box.handleText(message, "取消") ?? "", /已取消/);
	await box.waitForIdle();
	assert.deepEqual(await readdir(path.join(dir, "wecom-attachments")), []);
	assert.deepEqual(notices, []);
});

test("无待处理附件时不劫持普通聊天；取消后恢复普通会话", async (t) => {
	const dir = await mkdtemp(path.join(tmpdir(), "mpb-inbox-"));
	const { box, ready } = inbox(t, { tmpDir: dir });
	assert.equal(await box.handleText(message, "你好"), null, "无暂存不拦截");
	await ready();
	const cancelReply = await box.handleText(message, "取消");
	assert.ok(cancelReply);
	const after = await box.handleText(message, "总结");
	assert.equal(after, null, "取消后不再拦截");
});

test("新附件替换当前上下文；过期后清理并放行普通聊天", async (t) => {
	const dir = await mkdtemp(path.join(tmpdir(), "mpb-inbox-"));
	let now = 0;
	let parsedName = "";
	const { box, ready } = inbox(t, {
		tmpDir: dir, now: () => now,
		parse: async (_file, filename) => { parsedName = filename; return `# ${filename}`; },
	});
	await ready({ url: "https://example.com/1" });
	const root = path.join(dir, "wecom-attachments");
	assert.equal((await readdir(root)).length, 1);
	await ready({ url: "https://example.com/2" });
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
	const { box, ready } = inbox(t, {
		tmpDir: dir,
		save: async (markdown, name, request) => { saved.push({ name, request }); return `已保存（${markdown.length} 字符）`; },
	});
	await ready();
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

test("知识库目录拒绝符号链接，避免把流式归档写到目录外", { ...skipUnless(canSymlink, "需要 symlink 能力（Windows 无开发者模式时 EPERM）") }, async (t) => {
	const stateDir = await mkdtemp(path.join(tmpdir(), "mpb-archive-"));
	t.after(() => rm(stateDir, { recursive: true, force: true }));
	const outside = path.join(stateDir, "outside");
	await mkdir(outside);
	await mkdir(path.join(stateDir, "obsidian"));
	await symlink(outside, path.join(stateDir, "obsidian", "linked"));
	await assert.rejects(saveToKnowledge({ stateDir, markdown: "private content", name: "a.md", dir: "linked" }), /符号链接/);
	assert.deepEqual(await readdir(outside), []);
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

// ---- 多模型自适应切换：mixed 图文消息主会话带图轮交接（onVisionHandoff）----

const pngDownload = { filename: "pic.png", buffer: Buffer.from("fake-png"), imageMime: "image/png" as const };

const imageInboxOptions = (over: TestInboxOptions): TestInboxOptions => ({
	tmpDir: over.tmpDir!,
	download: async () => pngDownload,
	image: {
		unavailable: () => undefined,
		answer: async (_file, request) => `图片回答:${request}`,
		save: async () => "图片已保存",
	},
	...over,
});

test("带图 caption 消息经 onVisionHandoff 交接主会话，结果经 notify 包装送达", async (t) => {
	const dir = await mkdtemp(path.join(tmpdir(), "mpb-inbox-"));
	const handoffs: Array<{ caption: string; imageMime?: string; fromUserid: string }> = [];
	const { ready } = inbox(t, imageInboxOptions({
		tmpDir: dir,
		onVisionHandoff: async (job) => {
			handoffs.push({ caption: job.caption, imageMime: job.file.imageMime, fromUserid: job.message.fromUserid });
			return "视觉模型回答：一只橘猫。";
		},
	}));
	const reply = await ready(imageFile);
	assert.deepEqual(handoffs, [{ caption: "图里是什么？", imageMime: "image/png", fromUserid: "admin" }]);
	assert.match(reply, /图片任务/, "notify 包装头");
	assert.match(reply, /视觉模型回答：一只橘猫。/, "handoff 结果原文");
	assert.match(reply, /可继续就这张图提问/, "notify 包装尾");
});

test("handoff 返回 null 或抛错 → 回退附件图片流程（caption 永远有出口）", async (t) => {
	const dir = await mkdtemp(path.join(tmpdir(), "mpb-inbox-"));
	const answered: string[] = [];
	const { ready } = inbox(t, imageInboxOptions({
		tmpDir: dir,
		onVisionHandoff: async () => null,
		image: {
			unavailable: () => undefined,
			answer: async (_file, request) => { answered.push(request); return `图片回答:${request}`; },
			save: async () => "图片已保存",
		},
	}));
	const fallback = await ready(imageFile);
	assert.deepEqual(answered, ["图里是什么？"], "caption 作为图片问题走 processImage");
	assert.match(fallback, /图片回答:图里是什么？/);

	const dir2 = await mkdtemp(path.join(tmpdir(), "mpb-inbox-"));
	const answered2: string[] = [];
	const { ready: ready2 } = inbox(t, imageInboxOptions({
		tmpDir: dir2,
		onVisionHandoff: async () => { throw new Error("handoff crashed"); },
		image: {
			unavailable: () => undefined,
			answer: async (_file, request) => { answered2.push(request); return `图片回答:${request}`; },
			save: async () => "图片已保存",
		},
	}));
	const fallback2 = await ready2(imageFile);
	assert.deepEqual(answered2, ["图里是什么？"], "抛错同样回退");
	assert.match(fallback2, /图片回答:图里是什么？/);
});

test("纯图（无 caption）与文档附件不走 handoff", async (t) => {
	const dir = await mkdtemp(path.join(tmpdir(), "mpb-inbox-"));
	let handoffs = 0;
	const { ready } = inbox(t, imageInboxOptions({
		tmpDir: dir,
		download: async (attachment) => attachment.kind === "image"
			? pngDownload
			: { filename: "报告.txt", buffer: Buffer.from("文档正文") },
		onVisionHandoff: async () => { handoffs++; return "不该出现"; },
	}));
	const pureImage: WeComAttachment = { url: "https://example.com/pic.png", aesKey: "example", kind: "image" };
	const menu = await ready(pureImage);
	assert.equal(handoffs, 0, "无 caption 不交接");
	assert.match(menu, /已收到图片「pic.png」/);
	assert.match(menu, /提取文字为 Markdown/, "回菜单流");

	const doc = await ready();
	assert.equal(handoffs, 0, "非图片附件不交接");
	assert.match(doc, /已收到附件「报告.txt」/);
});

test("纯图选项 A：canEdit 展示菜单 5；固定指令 1/2/4 留附件流；自由文本交接主会话且后续追问不劫持", async (t) => {
	const dir = await mkdtemp(path.join(tmpdir(), "mpb-inbox-edit-"));
	const handoffs: string[] = [];
	const answered: string[] = [];
	const saved: string[] = [];
	const { box, ready } = inbox(t, imageInboxOptions({
		tmpDir: dir,
		image: {
			unavailable: () => undefined,
			canEdit: () => true,
			answer: async (_file, request) => { answered.push(request); return `图片回答:${request}`; },
			save: async (_file, request) => { saved.push(request); return "图片已保存"; },
		},
		onVisionHandoff: async (job) => {
			handoffs.push(job.caption);
			return `主会话已处理:${job.caption}`;
		},
	}));
	const pureImage: WeComAttachment = { url: "https://example.com/pic.png", aesKey: "example", kind: "image" };
	const menu = await ready(pureImage);
	assert.match(menu, /5️⃣ 🎨 编辑\/换背景/, "canEdit=true 时菜单展示第 5 项");

	// resolveImage 按 chatKey 隔离返回当前附件
	const resolved = box.resolveImage(message.chatKey);
	assert.ok(resolved);
	assert.equal(resolved!.mime, "image/png");
	assert.equal(box.resolveImage("bot:u:other"), undefined, "跨会话隔离");
	assert.equal(box.resolveImage(message.chatKey, "00000000-0000-0000-0000-000000000000"), undefined, "不匹配 ID 返回 undefined");

	// 5 仅提示用户输入编辑要求
	const prompt5 = await box.handleText(message, "5");
	assert.match(prompt5 ?? "", /请直接回复你的编辑或换背景要求/);
	assert.equal(handoffs.length, 0);

	// 固定指令 1/2 留附件流，不走 handoff
	await box.handleText(message, "1");
	await box.handleText(message, "2");
	assert.equal(handoffs.length, 0);
	assert.equal(answered.length, 2);

	// 自由文本（换背景）走主会话交接，并标记 handedOffToMain
	const editReply = await box.handleText(message, "把背景换成海边日落");
	assert.equal(editReply, "主会话已处理:把背景换成海边日落");
	assert.deepEqual(handoffs, ["把背景换成海边日落"]);

	// 交接后普通追问返回 null（放回主会话 router.handle），不再被附件流劫持
	const followup = await box.handleText(message, "背景再虚化一点");
	assert.equal(followup, null, "handedOffToMain 后普通文本放回主会话");

	// 但显式「保存」仍由附件流接管
	const saveReply = await box.handleText(message, "保存");
	assert.equal(saveReply, "图片已保存");
	assert.deepEqual(saved, ["保存"]);
});

test("纯图自由文本 handoff 返回 null 或抛错 → 回退附件问答流", async (t) => {
	const dir = await mkdtemp(path.join(tmpdir(), "mpb-inbox-fb-"));
	const answered: string[] = [];
	const { box, ready } = inbox(t, imageInboxOptions({
		tmpDir: dir,
		image: {
			unavailable: () => undefined,
			canEdit: () => true,
			answer: async (_file, request) => { answered.push(request); return `回退回答:${request}`; },
			save: async () => "图片已保存",
		},
		onVisionHandoff: async () => null,
	}));
	await ready({ url: "https://example.com/pic.png", aesKey: "example", kind: "image" });
	const reply = await box.handleText(message, "图里有什么？");
	assert.equal(reply, "回退回答:图里有什么？");
	assert.deepEqual(answered, ["图里有什么？"]);
});
