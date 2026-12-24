import { readableError } from "../infra/error-message.ts";
import { randomUUID } from "node:crypto";
import { link, lstat, mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { log } from "../infra/logger.ts";
import { ICON, NUM } from "../chat/ui.ts";
import { writeJsonAtomic } from "../config/config-files.ts";

export const MAX_ATTACHMENT_BYTES = 100 * 1024 * 1024;
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const ATTACHMENT_TTL_MS = 15 * 60_000;
const SUMMARY_TTL_MS = 24 * 60 * 60_000;
const MAX_PENDING = 8;
const MAX_DOWNLOADS = 2;
const ATTACHMENT_ID = /^[a-f\d-]{36}$/;

export interface AttachmentMessage {
	chatKey: string;
	fromUserid: string;
	isGroup: boolean;
}

export interface WeComAttachment {
	url: string;
	aesKey?: string;
	kind?: "image";
	caption?: string;
}

export type AttachmentImageMime = "image/jpeg" | "image/png" | "image/webp" | "image/gif";

export function isAttachmentImageMime(value: unknown): value is AttachmentImageMime {
	return value === "image/jpeg" || value === "image/png" || value === "image/webp" || value === "image/gif";
}

/** Download failures with a fixed, user-facing description. */
export class AttachmentInputError extends Error {}

export interface ReceivedAttachment {
	id: string;
	dir: string;
	file: string;
	name: string;
	bytes: number;
	sha256: string;
	imageMime?: AttachmentImageMime;
}

interface InboxOptions {
	tmpDir: string;
	maxBytes?: number;
	isAllowed: (message: AttachmentMessage) => boolean;
	download: (attachment: WeComAttachment, destination: string, signal: AbortSignal) => Promise<{
		bytes: number; sha256: string; filename?: string; imageMime?: AttachmentImageMime;
	}>;
	notify: (message: AttachmentMessage, text: string) => Promise<void>;
	parse: (file: string, filename: string) => Promise<string>;
	analyse: (markdown: string, request: string, signal: AbortSignal) => Promise<string>;
	save: (markdown: string, name: string, request: string, signal: AbortSignal) => Promise<string>;
	reader?: {
		supports: (name: string) => boolean;
		answer: (file: ReceivedAttachment, request: string, signal: AbortSignal) => Promise<string>;
		summarize: (file: ReceivedAttachment, signal: AbortSignal) => Promise<string>;
		preview?: (file: ReceivedAttachment, signal: AbortSignal) => Promise<string>;
		save?: (file: ReceivedAttachment, request: string, signal: AbortSignal) => Promise<string>;
	};
	image?: {
		unavailable: (message: AttachmentMessage) => string | undefined;
		answer: (file: ReceivedAttachment, request: string, message: AttachmentMessage, signal: AbortSignal) => Promise<string>;
		save: (file: ReceivedAttachment, request: string, message: AttachmentMessage, signal: AbortSignal) => Promise<string>;
		/** 图片编辑/换背景是否就绪（true 时纯图菜单展示编辑项，且无视觉模型时也能交接主会话编辑）。 */
		canEdit?: (message: AttachmentMessage) => boolean;
	};
	/**
	 * mixed 图文消息主会话带图轮交接（多模型自适应切换 2026-12）：
	 * 视觉模型已配置时，caption 消息由宿主路由进主会话（视觉模型整轮处理，保留聊天上下文）。
	 * 返回 null 或抛错 → 回退 processImage 原流程（caption 永远有出口）；纯图（无 caption）不走此钩子。
	 */
	onVisionHandoff?: (job: { message: AttachmentMessage; file: ReceivedAttachment; caption: string; signal: AbortSignal }) => Promise<string | null>;
	now?: () => number;
}

interface AttachmentJob {
	id: string;
	dir: string;
	message: AttachmentMessage;
	controller: AbortController;
	work?: Promise<unknown>;
	ready?: ReceivedAttachment;
	summarizing?: boolean;
	/** 已交接至主会话（onVisionHandoff 成功）：后续普通文本交回主会话，仅 /attachment / 取消 / 保存走附件流。 */
	handedOffToMain?: boolean;
	markdown?: string;
	expires: number;
	/** 附件最近就绪/活跃时间戳（用于与会话近期生成图比较最新原图）。 */
	updatedAt: number;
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
	markdown: string | AsyncIterable<string | Uint8Array>;
	name: string;
	dir: string | null;
	signal?: AbortSignal;
}): Promise<string> {
	const root = path.join(opts.stateDir, "obsidian");
	const dirName = opts.dir ? safeDirName(opts.dir) : null;
	const target = path.join(root, ...(dirName ? [dirName] : []));
	const lower = target.toLowerCase();
	for (const pattern of opts.sensitivePatterns ?? []) {
		if (pattern && lower.includes(pattern.toLowerCase())) throw new Error(`保存路径命中敏感目标（${pattern}）。`);
	}
	await mkdir(opts.stateDir, { recursive: true, mode: 0o700 });
	await ensureArchiveDirectory(root);
	if (dirName) await ensureArchiveDirectory(target);
	const base = path.basename(opts.name, path.extname(opts.name)) || "附件";
	const temporary = path.join(target, `.${randomUUID()}.part`);
	try {
		await writeFile(temporary, opts.markdown, { flag: "wx", mode: 0o600, signal: opts.signal });
		for (let index = 1; ; index++) {
			opts.signal?.throwIfAborted();
			const name = index === 1 ? `${safeName(base)}.md` : `${safeName(base)}-${index}.md`;
			const file = path.join(target, name);
			const fileLower = file.toLowerCase();
			for (const pattern of opts.sensitivePatterns ?? []) {
				if (pattern && fileLower.includes(pattern.toLowerCase())) throw new Error(`保存路径命中敏感目标（${pattern}）。`);
			}
			try {
				await link(temporary, file);
				return path.relative(opts.stateDir, file);
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
			}
		}
	} finally {
		await rm(temporary, { force: true }).catch(() => log.warn("[attachment] knowledge temporary file cleanup failed"));
	}
}

async function ensureArchiveDirectory(dir: string): Promise<void> {
	try { await mkdir(dir, { mode: 0o700 }); }
	catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
	}
	if (!(await lstat(dir)).isDirectory()) throw new Error("知识库目录须为实际目录，不能使用符号链接。");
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
	private readonly jobs = new Map<string, AttachmentJob>();
	private readonly active = new Set<Promise<unknown>>();
	private readonly removing = new Set<Promise<unknown>>();
	private closed = false;
	private downloading = 0;
	private summarizing = false;
	private readingImage = false;

	constructor(options: InboxOptions) { this.options = options; }

	private now(): number { return this.options.now?.() ?? Date.now(); }
	private root(): string { return path.join(this.options.tmpDir, "wecom-attachments"); }
	private maxBytes(): number { return this.options.maxBytes ?? MAX_ATTACHMENT_BYTES; }

	private async clean(dir: string): Promise<void> {
		await rm(dir, { recursive: true, force: true }).catch(() => log.warn("[attachment] temporary file cleanup failed"));
	}

	private track<T>(job: AttachmentJob, work: Promise<T>): Promise<T> {
		job.work = work;
		this.active.add(work);
		const settled = () => {
			this.active.delete(work);
			job.work = undefined;
		};
		void work.then(settled, settled);
		return work;
	}

	private retire(job: AttachmentJob): Promise<void> {
		this.jobs.delete(job.message.chatKey);
		job.controller.abort();
		const removal = Promise.allSettled([job.work]).then(() => this.clean(job.dir));
		this.removing.add(removal);
		void removal.then(() => this.removing.delete(removal));
		return removal;
	}

	async sweep(): Promise<void> {
		const expired: Promise<void>[] = [];
		for (const job of this.jobs.values()) {
			if (!job.work && job.expires <= this.now()) expired.push(this.retire(job));
		}
		await Promise.all(expired);
	}

	async waitForIdle(): Promise<void> {
		await Promise.allSettled([...this.active, ...this.removing]);
	}

	async close(): Promise<void> {
		this.closed = true;
		for (const job of this.jobs.values()) job.controller.abort();
		await this.waitForIdle();
		this.jobs.clear();
	}

	/**
	 * 受控查找当前会话未过期的图片附件（供 media edit_image 宿主解析使用）。
	 * id 省略时返回该 chatKey 当前有效图片附件；传 id 时须严格匹配当前 job.id。
	 * 命中时顺延 15 分钟 TTL，确保连续多轮换背景/精修期间原图不过期。
	 */
	resolveImage(chatKey: string, id?: string): { id: string; file: string; mime: AttachmentImageMime; name: string; bytes: number; updatedAt: number } | undefined {
		if (this.closed) return undefined;
		const job = this.jobs.get(chatKey);
		if (!job || !job.ready?.imageMime || job.controller.signal.aborted) return undefined;
		if (!job.work && job.expires <= this.now()) return undefined;
		if (id && job.id !== id) return undefined;
		try {
			this.setExpiry(job, Math.max(job.expires, this.now() + ATTACHMENT_TTL_MS));
		} catch {
			/* 续期失败不阻塞读取 */
		}
		return {
			id: job.id,
			file: job.ready.file,
			mime: job.ready.imageMime,
			name: job.ready.name,
			bytes: job.ready.bytes,
			updatedAt: job.updatedAt,
		};
	}

	/** 只恢复已提交的文件，未完成的下载和过期任务在启动时清理。 */
	async restore(): Promise<void> {
		const folders = await readdir(this.root(), { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
			if (error.code === "ENOENT") return [];
			throw error;
		});
		for (const folder of folders) {
			if (!folder.isDirectory() || !ATTACHMENT_ID.test(folder.name)) continue;
			const dir = path.join(this.root(), folder.name);
			const job = await this.restoreJob(folder.name, dir).catch(() => undefined);
			const prior = job && this.jobs.get(job.message.chatKey);
			if (!job || (prior && prior.expires >= job.expires) || (!prior && this.jobs.size >= MAX_PENDING)) {
				await this.clean(dir);
				continue;
			}
			if (prior) await this.retire(prior);
			this.jobs.set(job.message.chatKey, job);
		}
	}

	private async restoreJob(id: string, dir: string): Promise<AttachmentJob | undefined> {
		const metadata = path.join(dir, "attachment.json");
		if ((await stat(metadata)).size > 8_192) return;
		const record = JSON.parse(await readFile(metadata, "utf8")) as {
			name?: unknown; bytes?: unknown; sha256?: unknown; expires?: unknown; chatKey?: unknown; fromUserid?: unknown;
			imageMime?: unknown;
		};
		const { name, bytes, sha256, expires, chatKey, fromUserid, imageMime } = record;
		if (typeof chatKey !== "string" || typeof fromUserid !== "string" || typeof name !== "string" || safeName(name) !== name) return;
		if (typeof expires !== "number" || expires <= this.now() || typeof bytes !== "number" || bytes <= 0 || bytes > this.maxBytes()) return;
		if (typeof sha256 !== "string" || !/^[a-f\d]{64}$/.test(sha256)) return;
		if (imageMime !== undefined && (!isAttachmentImageMime(imageMime) || bytes > MAX_IMAGE_BYTES)) return;
		const message = { chatKey, fromUserid, isGroup: false };
		if (!this.options.isAllowed(message)) return;
		const file = payloadPath(dir, name);
		const info = await stat(file);
		if (!info.isFile() || info.size !== bytes) return;
		return { id, dir, message, controller: new AbortController(), expires, updatedAt: info.mtimeMs || this.now(), ready: { id, dir, file, name, bytes, sha256, imageMime } };
	}

	private setExpiry(job: AttachmentJob, expires: number): void {
		const { name, bytes, sha256, imageMime } = job.ready!;
		const { chatKey, fromUserid } = job.message;
		writeJsonAtomic(path.join(job.dir, "attachment.json"), { name, bytes, sha256, expires, chatKey, fromUserid, imageMime });
		job.expires = expires;
	}

	private async notify(job: AttachmentJob, text: string): Promise<void> {
		if (job.controller.signal.aborted || !this.options.isAllowed(job.message)) return;
		try { await this.options.notify(job.message, text); }
		catch { log.warn("[attachment] notification failed", { attachmentId: job.id }); }
	}

	async receive(message: AttachmentMessage, attachment: WeComAttachment): Promise<string> {
		if (!this.options.isAllowed(message)) return `${ICON.deny} 附件处理仅在管理员单聊中可用。`;
		await this.sweep();
		const prior = this.jobs.get(message.chatKey);
		if (this.closed || this.jobs.size + this.removing.size >= MAX_PENDING || this.downloading >= MAX_DOWNLOADS) {
			return `${ICON.queue} 附件处理繁忙，请稍后重新发送。`;
		}
		if (prior) void this.retire(prior);
		const id = randomUUID();
		const job: AttachmentJob = { id, dir: path.join(this.root(), id), message, controller: new AbortController(), expires: this.now() + ATTACHMENT_TTL_MS, updatedAt: this.now() };
		this.jobs.set(message.chatKey, job);
		this.downloading++;
		void this.track(job, nextTurn().then(async () => {
			const file = await this.download(job, attachment);
			if (!file || job.controller.signal.aborted || !this.options.isAllowed(job.message)) return;
			const caption = file.imageMime && attachment.caption?.trim();
			if (!caption) {
				await this.notify(job, this.menu(job, file));
				return;
			}
			// 主会话带图轮交接：视觉模型已配置时 caption 消息路由进主会话（视觉模型整轮处理，
			// 保留聊天上下文）；交接失败/未注入回退附件流程（caption 永远有出口；若已 abort 则不再二次触发）。
			let result: string | undefined;
			let handedOff = false;
			if (this.options.onVisionHandoff) {
				try {
					const handoffReply = await this.options.onVisionHandoff({ message: job.message, file, caption, signal: job.controller.signal });
					if (handoffReply !== null && handoffReply !== undefined) {
						result = handoffReply;
						handedOff = true;
					}
				} catch (error) {
					if (job.controller.signal.aborted) return;
					log.warn("[attachment] vision handoff failed; falling back to attachment flow:", (error as Error).message);
				}
			}
			if (job.controller.signal.aborted) return;
			if (result === undefined) result = await this.processImage(job, file, caption);
			if (handedOff) job.handedOffToMain = true;
			await this.notify(job, `${ICON.note} 图片任务 ${jobLabel(job)}\n\n${result}\n\n可继续就这张图提问，或发 /attachment 查看选项。`);
		}));
		const label = attachment.kind === "image" ? "图片" : "附件";
		return `${ICON.note} 正在后台下载${label}。任务 ${jobLabel(job)}，完成后会通知你。回复「取消」可中止。`;
	}

	private async download(job: AttachmentJob, attachment: WeComAttachment): Promise<ReceivedAttachment | undefined> {
		const { dir, controller: { signal } } = job;
		try {
			signal.throwIfAborted();
			await mkdir(this.root(), { recursive: true, mode: 0o700 });
			await mkdir(dir, { mode: 0o700 });
			const temporary = path.join(dir, "download.part");
			const { bytes, filename, sha256, imageMime } = await this.options.download(attachment, temporary, signal);
			signal.throwIfAborted();
			if (bytes <= 0 || bytes > this.maxBytes()) throw new Error("invalid attachment size");
			const name = safeName(filename);
			const file = payloadPath(dir, name);
			await rename(temporary, file);
			signal.throwIfAborted();
			job.ready = { id: job.id, dir, file, name, bytes, sha256, imageMime };
			job.updatedAt = this.now();
			this.setExpiry(job, this.now() + ATTACHMENT_TTL_MS);
			return job.ready;
		} catch (error) {
			job.ready = undefined;
			await this.clean(dir);
			if (this.jobs.get(job.message.chatKey) === job) this.jobs.delete(job.message.chatKey);
			const detail = error instanceof AttachmentInputError ? error.message : attachment.kind === "image"
				? `图片下载或解密失败。请重新发送图片，大小不超过 ${formatBytes(Math.min(this.maxBytes(), MAX_IMAGE_BYTES))}。`
				: `下载或保存失败。单文件上限 ${formatBytes(this.maxBytes())}，请检查文件或链接后重试。`;
			await this.notify(job, `${ICON.warn} 任务 ${jobLabel(job)} ${detail}`);
		} finally {
			this.downloading--;
		}
	}

	private menu(job: AttachmentJob, file: ReceivedAttachment): string {
		const { name, bytes } = file;
		if (file.imageMime) {
			const received = `${ICON.note} 已收到图片「${name}」（${formatBytes(bytes)}）。`;
			const canEdit = this.options.image?.canEdit?.(job.message) === true;
			const unavailable = this.options.image?.unavailable(job.message);
			if (unavailable && !canEdit) return `${received}\n\n${unavailable} 回复「取消」可删除图片。`;
			if (unavailable && canEdit) {
				return `${received}\n\n`
					+ `${ICON.warn} ${unavailable}\n\n`
					+ `${NUM["5"]} ${ICON.image} 编辑/换背景（直接回复要求，如「把背景换成海边日落」）\n`
					+ `${NUM["0"]} ${ICON.trash} 取消并删除\n\n`
					+ "回复编辑/换背景要求即可直接处理，15 分钟内有效。";
			}
			return `${received}\n\n`
				+ `${NUM["1"]} ${ICON.write} 提取文字为 Markdown\n`
				+ `${NUM["2"]} ${ICON.steps} 总结图片\n`
				+ `${NUM["3"]} ${ICON.question} 直接提问（回复你的问题）\n`
				+ `${NUM["4"]} ${ICON.save} 将识别结果保存到知识库（回复「保存」或「保存到 目录名」）\n`
				+ (canEdit ? `${NUM["5"]} ${ICON.image} 编辑/换背景（直接回复要求，如「把背景换成海边日落」）\n` : "")
				+ `${NUM["0"]} ${ICON.trash} 取消并删除\n\n`
				+ "回复编号或直接描述需求，15 分钟内有效。";
		}
		const ext = path.extname(name).toLowerCase();
		return `${ICON.note} 已收到附件「${name}」（${formatBytes(bytes)}），请选择处理方式：\n\n`
			+ (ext === ".md" || ext === ".markdown" ? "" : `${NUM["1"]} ${ICON.write} 转为 Markdown\n`)
			+ `${NUM["2"]} ${ICON.steps} 总结全文\n`
			+ `${NUM["3"]} ${ICON.question} 直接提问（回复你的问题）\n`
			+ `${NUM["4"]} ${ICON.save} 保存到知识库（回复「保存」或「保存到 目录名」）\n`
			+ `${NUM["0"]} ${ICON.trash} 取消并删除\n\n`
			+ "回复编号或直接描述需求，15 分钟内有效。";
	}

	async handleText(message: AttachmentMessage, text: string): Promise<string | null> {
		const input = text.trim();
		const command = /^\/attachment(?:\s+(.*))?$/i.exec(input);
		if (command?.[1]) {
			const link = command[1];
			if (!/^https:\/\/\S+$/i.test(link)) return `${ICON.info} 请使用 /attachment <HTTPS 下载链接>。`;
			return this.receive(message, { url: link });
		}
		const status = command !== null;
		if (!input || (input.startsWith("/") && !status) || this.closed || !this.options.isAllowed(message)) return null;
		const job = this.jobs.get(message.chatKey);
		if (!job || job.message.fromUserid !== message.fromUserid) return status ? `${ICON.info} 当前没有附件。可直接发送图片或文件，也可用 /attachment <HTTPS 下载链接>。` : null;
		if (!job.work && job.expires <= this.now()) {
			await this.retire(job);
			return status ? `${ICON.info} 附件已过期，请重新发送。` : null;
		}
		const intent = normalizeIntent(input);
		if (CANCEL_WORDS.has(intent)) {
			await this.retire(job);
			return `${ICON.ok} 已取消并删除临时附件。`;
		}
		const file = job.ready;
		if (!file) return `${ICON.info} 任务 ${jobLabel(job)} 正在后台下载。`;
		if (job.work) return `${ICON.info} 任务 ${jobLabel(job)} 正在后台${job.summarizing ? "总结" : "处理"}附件。`;
		if (status) return this.menu(job, file);
		if (file.imageMime) {
			// 已交接给主会话的带图轮：普通后续文本放回主会话（主会话已持有图片上下文与全部工具），
			// 仅明确保存请求（SAVE_RE）或 /attachment 菜单由附件模块接管。
			if (job.handedOffToMain && !SAVE_RE.test(input)) return null;
			if (intent === "3") return `${ICON.info} ${this.options.image?.unavailable(message) ?? "请直接输入你的问题，我会根据当前图片回答。"}`;
			if (intent === "5") {
				return this.options.image?.canEdit?.(message)
					? `${ICON.info} 请直接回复你的编辑或换背景要求（例如「把背景换成海边日落」「换成纯白证件照底色」）。`
					: `${ICON.info} 当前未开启图片编辑（需配置 models.imageGen 并在 config.json 开启 media.enabled=true）。`;
			}
			// 选项 A：纯图后的固定快捷指令（1 OCR / 2 总结 / 4 保存）维持确定性附件流；
			// 其余自由文本统一尝试交接主会话（主会话具备视觉切模与 media edit_image 工具，可自动判断问答或换背景），
			// 交接不可用/返回 null/异常时无缝回退附件问答流程。
			const isFixedImageAction = intent === "4" || SAVE_RE.test(input) || SUMMARY_WORDS.has(intent) || MARKDOWN_WORDS.has(intent);
			if (!isFixedImageAction && this.options.onVisionHandoff) {
				return this.track(job, this.handoffOrProcessImage(job, file, input, intent));
			}
			return this.track(job, this.processImage(job, file, input, intent));
		}
		if (intent === "3") return `${ICON.info} 请直接输入你的问题，我会基于当前附件回答。`;
		const reader = this.options.reader;
		const indexed = reader?.supports(file.name) ? reader : undefined;
		if (indexed && SUMMARY_WORDS.has(intent)) return this.startSummary(job, file, indexed.summarize);
		return this.track(job, this.process(job, file, input, intent, indexed));
	}

	private async handoffOrProcessImage(job: AttachmentJob, file: ReceivedAttachment, input: string, intent: string): Promise<string> {
		const signal = job.controller.signal;
		try {
			this.setExpiry(job, Math.max(job.expires, this.now() + ATTACHMENT_TTL_MS));
		} catch (error) {
			// F41（BRD-047）：续期落盘失败（磁盘满/权限错误）降级为仅内存续期，追问流程
			// 继续——此前 setExpiry 在 try 之外，一次写盘异常即让整次图片追问变成笼统报错；
			// 对齐 resolveImage「续期失败不阻塞读取」口径，落盘滞后仅在重启后少续一轮 TTL。
			job.expires = Math.max(job.expires, this.now() + ATTACHMENT_TTL_MS);
			log.warn("[attachment] expiry persistence failed; renewed in memory only:", (error as Error).message);
		}
		try {
			const handoffReply = await this.options.onVisionHandoff!({ message: job.message, file, caption: input, signal });
			if (handoffReply !== null && handoffReply !== undefined) {
				job.handedOffToMain = true;
				return handoffReply;
			}
		} catch (error) {
			if (signal.aborted) return `${ICON.warn} 图片处理已取消。`;
			log.warn("[attachment] image follow-up handoff failed; falling back to attachment flow:", (error as Error).message);
		}
		if (signal.aborted) return `${ICON.warn} 图片处理已取消。`;
		return await this.processImage(job, file, input, intent);
	}

	private async processImage(job: AttachmentJob, file: ReceivedAttachment, input: string, intent?: string): Promise<string> {
		const image = this.options.image;
		if (!image) return `${ICON.warn} 当前服务无法分析图片。`;
		const unavailable = image.unavailable(job.message);
		if (unavailable) return `${ICON.warn} ${unavailable}`;
		if (this.readingImage) return `${ICON.queue} 正在处理另一张图片，请稍后重新发送你的问题。`;
		const signal = job.controller.signal;
		this.readingImage = true;
		try {
			this.setExpiry(job, Math.max(job.expires, this.now() + ATTACHMENT_TTL_MS));
			let request = input;
			// A caption can ask about the image. Saving requires a separate reply after receipt.
			if (intent !== undefined) {
				const saveInput = intent === "4" ? "保存" : input;
				if (SAVE_RE.test(saveInput)) return await image.save(file, saveInput, job.message, signal);
				if (SUMMARY_WORDS.has(intent)) request = "总结图片的主要内容和可辨认的文字。";
				if (MARKDOWN_WORDS.has(intent)) request = "按阅读顺序提取图片中的可见文字，以 Markdown 输出，保持原文语言。";
			}
			return await image.answer(file, request, job.message, signal);
		} catch (error) {
			if (signal.aborted) return `${ICON.warn} 图片处理已取消。`;
			return `${ICON.warn} 图片处理失败：${failureText(job, error)}\n可重试或回复「取消」放弃。`;
		} finally {
			this.readingImage = false;
		}
	}

	private startSummary(job: AttachmentJob, file: ReceivedAttachment, summarize: NonNullable<InboxOptions["reader"]>["summarize"]): string {
		if (this.summarizing) return `${ICON.queue} 有一份附件正在总结，请稍后重试。`;
		try { this.setExpiry(job, this.now() + SUMMARY_TTL_MS); }
		catch (error) { return `${ICON.warn} 无法保存总结任务状态：${failureText(job, error)}`; }
		this.summarizing = true;
		job.summarizing = true;
		void this.track(job, nextTurn().then(async () => {
			try {
				const result = await summarize(file, job.controller.signal);
				await this.notify(job, `${ICON.ok} 「${file.name}」总结结果（任务 ${jobLabel(job)}）\n\n${result}`);
			} catch (error) {
				await this.notify(job, `${ICON.warn} 全文总结中断：${failureText(job, error)}\n回复「2」可从已完成的分块继续。`);
			} finally {
				this.summarizing = false;
				job.summarizing = false;
			}
		}));
		return `${ICON.note} 正在后台总结「${file.name}」。任务 ${jobLabel(job)}，完成后会通知你。`;
	}

	private async process(job: AttachmentJob, file: ReceivedAttachment, input: string, intent: string, reader?: InboxOptions["reader"]): Promise<string> {
		const signal = job.controller.signal;
		try {
			this.setExpiry(job, Math.max(job.expires, this.now() + ATTACHMENT_TTL_MS));
			const saveInput = intent === "4" ? "保存" : input;
			const saveRequest = SAVE_RE.test(saveInput) ? saveInput : undefined;
			if (saveRequest && reader?.save) return await reader.save(file, saveRequest, signal);
			if (MARKDOWN_WORDS.has(intent) && reader?.preview) return await reader.preview(file, signal);
			if (reader && !saveRequest && !MARKDOWN_WORDS.has(intent)) return await reader.answer(file, input, signal);
			job.markdown ??= await this.options.parse(file.file, file.name);
			signal.throwIfAborted();
			if (saveRequest) return await this.options.save(job.markdown, file.name, saveRequest, signal);
			if (MARKDOWN_WORDS.has(intent)) return job.markdown;
			return await this.options.analyse(job.markdown, intent === "2" ? "总结全文" : input, signal);
		} catch (error) {
			if (signal.aborted) return `${ICON.warn} 附件处理已取消。`;
			return `${ICON.warn} 附件处理失败：${failureText(job, error)}\n可重试或回复「取消」放弃。`;
		}
	}
}

const SUMMARY_WORDS = new Set(["2", "总结", "总结全文", "全文总结"]);
const jobLabel = (job: AttachmentJob): string => job.id.slice(0, 8);
const payloadPath = (dir: string, name: string): string => path.join(dir, `payload${path.extname(name).toLowerCase()}`);
const failureText = (job: AttachmentJob, error: unknown): string =>
	readableError(error).replaceAll(job.dir, "临时目录").slice(0, 240);
