import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { log } from "../infra/logger.ts";
import { ICON } from "../chat/ui.ts";

export const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;
const ATTACHMENT_TTL_MS = 15 * 60_000;
const MAX_PENDING = 8;
const MAX_DOWNLOADS = 2;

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
	/** 落盘知识库（宿主实现：整理会话 + obsidian 树内固定写路径，模型不自由指定路径）。 */
	save: (markdown: string, name: string, request: string) => Promise<string>;
	now?: () => number;
}

interface PendingAttachment {
	owner: string;
	dir: string;
	file: string;
	name: string;
	markdown?: string;
	expires: number;
}

function safeName(original?: string): string {
	const basename = path.posix.basename((original ?? "").replaceAll("\\", "/"));
	const cleaned = basename.normalize("NFC").replace(/[^\p{L}\p{N} ._-]/gu, "_").trim();
	return cleaned && cleaned !== "." && cleaned !== ".." && Buffer.byteLength(cleaned) <= 220 ? cleaned : "附件";
}

/**
 * 附件落盘知识库（宿主固定写路径，模型不可自由指定目标）：
 * - 目录：用户请求中的目录名经净化（无路径分隔符/..），空 = obsidian 根；
 * - 文件名：附件名去扩展名 + .md，冲突自动加序号；
 * - 0700/0600 权限、敏感目标子串检查。
 */
export async function saveToKnowledge(opts: {
	stateDir: string;
	sensitivePatterns?: string[];
	markdown: string;
	name: string;
	dir: string | null;
}): Promise<string> {
	const root = path.join(opts.stateDir, "obsidian");
	const dirName = opts.dir ? safeDirName(opts.dir) : null;
	const target = path.join(root, ...(dirName ? [dirName] : []));
	const lower = target.toLowerCase();
	for (const pattern of opts.sensitivePatterns ?? []) {
		if (pattern && lower.includes(pattern.toLowerCase())) throw new Error(`保存路径命中敏感目标（${pattern}）。`);
	}
	await mkdir(target, { recursive: true, mode: 0o700 });
	const base = path.basename(opts.name, path.extname(opts.name)) || "附件";
	let file = `${safeName(base)}.md`;
	for (let index = 2; ; index++) {
		try {
			await writeFile(path.join(target, file), opts.markdown, { flag: "wx", mode: 0o600 });
			return path.relative(opts.stateDir, path.join(target, file));
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
			file = `${safeName(base)}-${index}.md`;
		}
	}
}

/** 知识库目录名净化：拒绝路径分隔符/../超长，其余非安全字符替换 _。 */
function safeDirName(input: string): string {
	if (/[\\/]/.test(input) || input.includes("..")) throw new Error("目录名不能包含路径分隔符或「..」。");
	const cleaned = input.trim().normalize("NFC").replace(/[^\p{L}\p{N}._ -]/gu, "_").trim();
	if (!cleaned || cleaned === "." || cleaned === ".." || cleaned.length > 64) throw new Error(`目录名不合法：${input}`);
	return cleaned;
}

function formatBytes(size: number): string {
	if (size < 1024) return `${size} B`;
	if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
	return `${(size / 1024 / 1024).toFixed(1)} MB`;
}

function normalizeIntent(text: string): string {
	return text.trim().toLowerCase().replace(/[!！.。?？\s]+$/g, "").replace(/\s+/g, "");
}

const CANCEL_WORDS = new Set(["取消", "不用", "不用了", "跳过", "算了", "cancel", "0"]);
/** 保存意图：「保存」「保存到 <目录>」「存入 <目录>」…（剩余文本 = 目录名 + 可选附加整理要求）。 */
const SAVE_RE = /^(?:保存|存入|存到|存为|保存到|保存入|归档到|归档|save)(?:到|入|为)?\s*(.*)$/;

/** 解析保存请求：目录名（净化，空 = 知识库根）+ 剩余附加整理要求（可空）。 */
export function parseSaveRequest(request: string): { dir: string | null; extra: string } {
	const rest = SAVE_RE.exec(request.trim())?.[1] ?? "";
	const [dirPart = "", ...extras] = rest.split(/\s+/, 2);
	return { dir: dirPart || null, extra: extras.join(" ").trim() };
}
const MARKDOWN_WORDS = new Set([
	"1", "转成markdown", "转为markdown", "转markdown", "markdown", "markdown格式", "转md",
	"解析", "提取正文", "转文字", "转文本",
]);

/**
 * 企微附件接收与意图驱动处理：
 * 文件暂存到专用临时目录后，用户直接用自然语言描述意图（转 Markdown 固定流程；
 * 总结/提问等交给模型），无需斜杠命令。每个会话保留最近一份附件作为上下文，
 * 「取消」或 TTL 过期后恢复普通会话。
 */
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
		for (const [chatKey, entry] of this.pending) {
			if (entry.expires > this.now()) continue;
			this.pending.delete(chatKey);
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
		return this.track(this.save(message, attachment));
	}

	private async save(message: AttachmentMessage, attachment: WeComAttachment): Promise<string> {
		this.downloading++;
		let dir: string | undefined;
		try {
			const { buffer, filename } = await this.options.download(attachment, this.shutdown.signal);
			this.shutdown.signal.throwIfAborted();
			if (!buffer.length || buffer.length > MAX_ATTACHMENT_BYTES) return `${ICON.warn} 附件为空或超过 20 MiB。`;
			const name = safeName(filename);
			const root = path.join(this.options.tmpDir, "wecom-attachments");
			await mkdir(root, { recursive: true, mode: 0o700 });
			dir = await mkdtemp(path.join(root, "attachment-"));
			const file = path.join(dir, name);
			await writeFile(file, buffer, { flag: "wx", mode: 0o600 });
			const previous = this.pending.get(message.chatKey);
			this.pending.set(message.chatKey, {
				owner: message.fromUserid, dir, file, name,
				expires: this.now() + ATTACHMENT_TTL_MS,
			});
			dir = undefined;
			if (previous) await this.clean(previous.dir);
			return `${ICON.note} 已收到附件「${name}」（${formatBytes(buffer.length)}），请选择处理方式：\n\n`
				+ `1️⃣ 📝 转为 Markdown\n`
				+ `2️⃣ 📋 总结全文\n`
				+ `3️⃣ ❓ 直接提问（回复你的问题）\n`
				+ `4️⃣ 💾 保存到知识库（回复「保存」或「保存到 目录名」）\n`
				+ `0️⃣ 🗑️ 取消并删除\n\n`
				+ `回复编号或直接描述需求，15 分钟内有效。`;
		} catch {
			return `${ICON.warn} 附件下载或保存失败，请重新发送。单个文件上限为 20 MiB。`;
		} finally {
			this.downloading--;
			if (dir) await this.clean(dir);
		}
	}

	/**
	 * 待处理附件存在时拦截该会话的下一条文本作为处理意图；
	 * 斜杠命令与无暂存会话返回 null 走正常路由。
	 */
	async handleText(message: AttachmentMessage, text: string): Promise<string | null> {
		const input = text.trim();
		if (!input || input.startsWith("/")) return null;
		const entry = this.pending.get(message.chatKey);
		if (!entry || this.shutdown.signal.aborted) return null;
		const intent = normalizeIntent(input);
		if (CANCEL_WORDS.has(intent)) {
			this.pending.delete(message.chatKey);
			await this.clean(entry.dir);
			return `${ICON.ok} 已取消并删除临时附件。`;
		}
		if (this.now() >= entry.expires) {
			this.pending.delete(message.chatKey);
			await this.clean(entry.dir);
			return null;
		}
		return this.track(this.process(entry, input, intent));
	}

	private async ensureMarkdown(entry: PendingAttachment, signal: AbortSignal): Promise<string> {
		if (entry.markdown === undefined) entry.markdown = await this.options.parse(entry.file, entry.name);
		signal.throwIfAborted();
		return entry.markdown;
	}

	private async process(entry: PendingAttachment, input: string, intent: string): Promise<string> {
		try {
			if (intent === "3") return `${ICON.info} 请直接输入你的问题，我会基于当前附件回答。`;
			const markdown = await this.ensureMarkdown(entry, this.shutdown.signal);
			this.shutdown.signal.throwIfAborted();
			// 落盘知识库（保存后附件仍保留，可继续总结/提问直至 TTL 过期）。
			if (SAVE_RE.test(input.trim())) return await this.options.save(markdown, entry.name, input.trim());
			this.shutdown.signal.throwIfAborted();
			entry.expires = this.now() + ATTACHMENT_TTL_MS;
			if (MARKDOWN_WORDS.has(intent)) return markdown;
			return await this.options.analyse(markdown, intent === "2" ? "总结全文" : input);
		} catch (error) {
			if (this.shutdown.signal.aborted) return `${ICON.warn} 服务正在关闭，附件已清理。`;
			const reason = error instanceof Error ? error.message.replaceAll(entry.dir, "临时目录").slice(0, 240) : "未知错误";
			return `${ICON.warn} 附件处理失败：${reason}\n可重试或回复「取消」放弃。`;
		}
	}
}
