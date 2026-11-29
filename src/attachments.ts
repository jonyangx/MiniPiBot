import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { log } from "./logger.ts";
import { ICON } from "./ui.ts";

export const MAX_ATTACHMENT_BYTES = 8 * 1024 * 1024;
const ATTACHMENT_TTL_MS = 15 * 60_000;
const MAX_PENDING = 8;
const MAX_DOWNLOADS = 2;
const COMMAND = /^\/attachment(?:\s|$)/;

export interface AttachmentMessage {
	chatKey: string;
	fromUserid: string;
	isGroup: boolean;
}

export interface WeComAttachment {
	url: string;
	aesKey?: string;
}

interface InboxOptions {
	tmpDir: string;
	isAllowed: (message: AttachmentMessage) => boolean;
	download: (file: WeComAttachment, signal: AbortSignal) => Promise<{ buffer: Buffer; filename?: string }>;
	parse: (file: string, filename: string) => Promise<string>;
	analyse: (markdown: string, request: string) => Promise<string>;
	now?: () => number;
}

interface PendingAttachment {
	id: string;
	owner: string;
	dir: string;
	file: string;
	name: string;
	expires: number;
}

function safeName(original?: string): string {
	const basename = path.posix.basename((original ?? "").replaceAll("\\", "/"));
	const cleaned = basename.normalize("NFC").replace(/[^\p{L}\p{N} ._-]/gu, "_").trim();
	return cleaned && cleaned !== "." && cleaned !== ".." && Buffer.byteLength(cleaned) <= 220 ? cleaned : "附件";
}

function ownerOf(meta: AttachmentMessage): string {
	return JSON.stringify([meta.chatKey, meta.fromUserid]);
}

export class AttachmentInbox {
	private readonly options: InboxOptions;
	private readonly pending = new Map<string, PendingAttachment>();
	private readonly active = new Set<Promise<string>>();
	private readonly shutdown = new AbortController();
	private downloading = 0;

	constructor(options: InboxOptions) { this.options = options; }

	private now(): number { return this.options.now?.() ?? Date.now(); }

	private async clean(dir: string): Promise<void> {
		await rm(dir, { recursive: true, force: true }).catch(() => log.warn("[attachment] temporary file cleanup failed"));
	}

	private track(work: Promise<string>): Promise<string> {
		this.active.add(work);
		void work.then(() => this.active.delete(work), () => this.active.delete(work));
		return work;
	}

	async sweep(): Promise<void> {
		const expired: Promise<void>[] = [];
		for (const [id, entry] of this.pending) {
			if (entry.expires > this.now()) continue;
			this.pending.delete(id);
			expired.push(this.clean(entry.dir));
		}
		await Promise.all(expired);
	}

	async close(): Promise<void> {
		this.shutdown.abort();
		await Promise.allSettled(this.active);
		const remaining = [...this.pending.values()];
		this.pending.clear();
		await Promise.all(remaining.map(({ dir }) => this.clean(dir)));
	}

	async receive(message: AttachmentMessage, attachment: WeComAttachment): Promise<string> {
		if (!this.options.isAllowed(message)) return `${ICON.deny} 附件处理仅在管理员单聊中可用。`;
		await this.sweep();
		if (this.shutdown.signal.aborted || this.pending.size + this.active.size >= MAX_PENDING || this.downloading >= MAX_DOWNLOADS) {
			return `${ICON.queue} 附件处理繁忙，请稍后重新发送。`;
		}
		return this.track(this.save(ownerOf(message), attachment));
	}

	private async save(owner: string, attachment: WeComAttachment): Promise<string> {
		this.downloading++;
		let dir: string | undefined;
		try {
			const { buffer, filename } = await this.options.download(attachment, this.shutdown.signal);
			this.shutdown.signal.throwIfAborted();
			if (!buffer.length || buffer.length > MAX_ATTACHMENT_BYTES) return `${ICON.warn} 附件为空或超过 8 MiB。`;
			const id = randomBytes(6).toString("hex");
			const name = safeName(filename);
			const root = path.join(this.options.tmpDir, "wecom-attachments");
			await mkdir(root, { recursive: true, mode: 0o700 });
			dir = await mkdtemp(path.join(root, "attachment-"));
			const file = path.join(dir, name);
			await writeFile(file, buffer, { flag: "wx", mode: 0o600 });
			this.pending.set(id, { id, owner, dir, file, name, expires: this.now() + ATTACHMENT_TTL_MS });
			dir = undefined;
			return `${ICON.note} 已暂存附件「${name}」。请在 15 分钟内选择：\n`
				+ `\n/attachment ${id}  转为 Markdown`
				+ `\n/attachment ${id} 总结`
				+ `\n/attachment ${id} 提问 <问题>`
				+ `\n/attachment ${id} 取消`;
		} catch {
			return `${ICON.warn} 附件下载或保存失败，请重新发送。单个文件上限为 8 MiB。`;
		} finally {
			this.downloading--;
			if (dir) await this.clean(dir);
		}
	}

	async handleText(message: AttachmentMessage, text: string): Promise<string | null> {
		const input = text.trim();
		if (!COMMAND.test(input)) return null;
		if (!this.options.isAllowed(message)) return `${ICON.deny} 附件处理仅在管理员单聊中可用。`;
		const match = /^(?<id>[a-f0-9]{12})(?:\s+(?<action>取消|总结|转为 Markdown|提问\s+[^\n]{1,500}))?$/.exec(input.replace(COMMAND, "").trim());
		if (!match?.groups) return `${ICON.info} 请使用收到附件时提供的 /attachment 指令。`;
		await this.sweep();
		const { id, action } = match.groups;
		const entry = this.pending.get(id);
		if (this.shutdown.signal.aborted || !entry || entry.owner !== ownerOf(message)) return `${ICON.warn} 找不到待处理附件，可能已超时或处理完成。`;
		this.pending.delete(id);
		return this.track(this.process(entry, action));
	}

	private async process(entry: PendingAttachment, action?: string): Promise<string> {
		try {
			if (action === "取消") return `${ICON.ok} 已取消并删除临时附件。`;
			const markdown = await this.options.parse(entry.file, entry.name);
			if (!action || action === "转为 Markdown") return markdown;
			return await this.options.analyse(markdown, action.replace(/^提问\s+/, ""));
		} catch (error) {
			const reason = error instanceof Error ? error.message.replaceAll(entry.dir, "临时目录").slice(0, 240) : "未知错误";
			return `${ICON.warn} 附件处理失败：${reason}`;
		} finally { await this.clean(entry.dir); }
	}
}
