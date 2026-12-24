import assert from "node:assert/strict";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { AttachmentInbox, type AttachmentMessage, type ReceivedAttachment, type WeComAttachment } from "../../src/channel/attachments.ts";

/**
 * BRD-047 F41：图片追问交接（handoffOrProcessImage）的 setExpiry（同步 writeJsonAtomic
 * 落盘）位于 try 之外——磁盘满/权限错误使整次图片追问变成笼统报错（评审 F41）。同文件
 * resolveImage 已有「续期失败不阻塞读取」口径（空 catch）。修复方向：降级为仅内存续期，
 * 追问流程继续（对齐口径），并有 warn 日志可查。
 */

const message: AttachmentMessage = { chatKey: "bot:u:admin", fromUserid: "admin", isGroup: false };

const pngDownload = { filename: "pic.png", buffer: Buffer.from("fake-png"), imageMime: "image/png" as const };

async function inboxWithHandoff(t: TestContext, handoff: () => Promise<string>) {
	const dir = await mkdtemp(path.join(tmpdir(), "mpb-att-f41-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const box = new AttachmentInbox({
		tmpDir: dir,
		isAllowed: ({ fromUserid, isGroup }) => !isGroup && fromUserid === "admin",
		download: async (_attachment, destination) => {
			await writeFile(destination, pngDownload.buffer, { flag: "wx" });
			return { bytes: pngDownload.buffer.length, sha256: "a".repeat(64), filename: pngDownload.filename, imageMime: pngDownload.imageMime };
		},
		notify: async () => {},
		parse: async (_file, filename) => `# ${filename}`,
		analyse: async (markdown, request) => `${request}: ${markdown}`,
		save: async (_markdown, name, request) => `saved:${name}:${request}`,
		image: {
			unavailable: () => undefined,
			answer: async (_file, request) => `图片回答:${request}`,
			save: async () => "图片已保存",
		},
		onVisionHandoff: handoff,
	});
	const ready = async (attachment: WeComAttachment) => {
		await box.receive(message, attachment);
		await box.waitForIdle();
	};
	return { box, ready, dir };
}

test("F41：setExpiry 落盘失败不阻塞图片追问——降级仅内存续期后交接照常", async (t) => {
	let handoffCalls = 0;
	const { box, ready, dir } = await inboxWithHandoff(t, async () => {
		handoffCalls++;
		return "主会话回答:追问已处理";
	});
	// 纯图（无 caption）进站 → 菜单；job ready。
	await ready({ url: "https://example.com/pic.png", aesKey: "example", kind: "image" });
	// 把 job 目录替换为普通文件：setExpiry 的 writeJsonAtomic（mkdirSync 目录位）必然失败，
	// 模拟磁盘满/权限错误的不可写面（image.answer 为注入桩，不触磁盘，不影响后续断言）。
	const root = path.join(dir, "wecom-attachments");
	const [jobId] = await readdir(root);
	assert.ok(jobId, "附件任务目录已创建");
	await rm(path.join(root, jobId!), { recursive: true, force: true });
	await writeFile(path.join(root, jobId!), "not a directory");
	// 图片追问自由文本 → handoffOrProcessImage：续期失败不得让整次追问失败。
	const reply = await box.handleText(message, "把背景换成海边日落");
	assert.match(
		reply ?? "",
		/主会话回答:追问已处理/,
		`setExpiry 落盘失败使整次图片追问失败（评审 F41 缺陷）；实际 reply：${reply}`,
	);
	assert.equal(handoffCalls, 1, "交接照常发生（降级续期，不阻塞）");
});
