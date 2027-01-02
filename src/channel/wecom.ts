import AiBot, { generateReqId as sdkGenerateReqId, type BaseMessage, type FileContent, type ImageContent, type MixedContent } from "@wecom/aibot-node-sdk";
import type { AttachmentMessage, WeComAttachment } from "./attachments.ts";
import { log } from "../infra/logger.ts";
import { ICON } from "../chat/ui.ts";

/**
 * 企业微信智能机器人通道 —— 复用腾讯官方 SDK @wecom/aibot-node-sdk
 * （AGENTS.md 复用原则；verdict: 生态无 pi 原生实现，官方 SDK 为权威实现）。
 *
 * - WebSocket 长连接（无需公网 IP），SDK 内置认证/心跳/指数退避重连；
 *   SDK debug 日志会打印完整消息帧，故注入静音 logger，业务日志走本模块。
 * - 收信：message.text 事件 → frame.body（TextMessage：单聊 key=from.userid，
 *   群聊 key=chatid）→ 会话 key 统一加 botId 前缀（`<botId>:u:<userid>` /
 *   `<botId>:g:<chatid>`），多 bot/多维度互不串。
 * - 附件：message.file、message.image、单图 message.mixed，图文消息的文字作为图片说明。
 * - 回信：replyStream（Markdown，单帧 ≤20480 字节，超限分多条流式消息）。
 * - 主动推送（定时任务）：sendMessage(chatid, markdown)。
 * - msgid 去重（进程内有界 LRU，防断线重连后的重复投递）。
 * - 生命周期：普通 disconnected 由 SDK 重连；认证/重连耗尽 error 或
 *   event.disconnected_event（新连接替换）→ 退出进程，交 systemd Restart 拉起。
 */

export const STREAM_CHUNK_BYTES = 20480;
/** 主动推送 sendMessage markdown 保守上限（实测硬限约 4096B，留安全余量防静默拒发/截断）。 */
export const PUSH_MARKDOWN_CHUNK_BYTES = 3500;
/** BRD-040 R3：企微流式气泡硬限 10 分钟；按 8 分钟留 2 分钟安全余量主动切 pushMarkdown 兜底。 */
export const STREAM_SAFE_WINDOW_MS = 8 * 60_000;
const STREAM_EXPIRED_RE = /stream message update expired/i;
const DEDUP_CAP = 512;

export interface IncomingTextMessage {
	msgid: string;
	/** 全局会话 key：`<botId>:u:<userid>` 单聊 / `<botId>:g:<chatid>` 群聊 */
	chatKey: string;
	chatid?: string;
	isGroup: boolean;
	fromUserid: string;
	text: string;
	/**
	 * 轮次进度提示回调（思考中 / 检索中…）。
	 * 宿主（router）调用它 → 本模块以同一条流式消息覆写内容（用户只看到一条气泡）。
	 */
	onProgress?: (hint: string) => void;
}

type TextHandler = (message: IncomingTextMessage & {
	/** Schedule a host action after the final reply has settled. */
	afterReply: (action: () => void | Promise<void>) => void;
}, frame: unknown) => Promise<string>;

/** SDK WSClient 的最小结构（测试可注入 fake） */
export interface TransportLike {
	on(event: string, handler: (...args: unknown[]) => void): void;
	connect(): void;
	disconnect(): void;
	replyStream(
		frame: unknown,
		streamId: string,
		content: string,
		finish?: boolean,
	): Promise<unknown>;
	sendMessage(chatid: string, body: Record<string, unknown>): Promise<unknown>;
	replyWelcome(frame: unknown, body: Record<string, unknown>): Promise<unknown>;
	/** 媒体上传（分片 ≤512KB×100，media_id 3 天有效）；缺省 = fake transport / 旧 SDK 不支持（媒体投递链路明确报错，不静默）。 */
	uploadMedia?(fileBuffer: Buffer, options: { type: string; filename?: string }): Promise<{ media_id: string }>;
	/** 主动推送媒体消息（image/file/voice/video）。 */
	sendMediaMessage?(chatid: string, mediaType: string, mediaId: string): Promise<unknown>;
}

export class WeComBotClient {
	private readonly transport: TransportLike;
	private readonly newReqId: (prefix?: string) => string;
	private readonly botId: string;
	private readonly onFatal: () => void;
	private readonly onAuthenticated?: () => void;
	private running = false;
	private registered = false;
	private connectedState: "connecting" | "connected" | "reconnecting" = "connecting";
	private onMessage?: TextHandler;
	private onAttachment?: (meta: AttachmentMessage, attachment: WeComAttachment) => Promise<string>;
	private readonly seenMsgIds = new Set<string>();
	private readonly msgIdOrder: string[] = [];

	constructor(opts: {
		botId: string;
		secret: string;
		transport?: TransportLike;
		generateReqId?: (prefix?: string) => string;
		onFatal?: () => void;
		onAuthenticated?: () => void;
	}) {
		this.botId = opts.botId;
		this.onFatal = opts.onFatal ?? (() => process.exit(1));
		this.onAuthenticated = opts.onAuthenticated;
		this.newReqId = opts.generateReqId ?? ((prefix = "stream") => sdkGenerateReqId(prefix));
		if (opts.transport) {
			this.transport = opts.transport;
		} else {
			const wsClient = new AiBot.WSClient({
				botId: opts.botId,
				secret: opts.secret,
				// SDK debug 日志含完整消息体——静音，业务日志统一走 log
				logger: {
					debug: () => {},
					info: () => {},
					warn: (...args: unknown[]) => log.warn("[wecom-sdk]", ...args),
					error: (...args: unknown[]) => log.error("[wecom-sdk]", ...args),
				},
			});
			// SAFETY: WSClient 与 TransportLike 的方法面一致（on/connect/disconnect/回复与推送），仅收窄类型供测试注入 fake。
			this.transport = wsClient as unknown as TransportLike;
		}
	}

	/** 连接并注册消息处理；幂等（运行中重复调用不重复注册）。 */
	start(onMessage: TextHandler,
		onAttachment?: (meta: AttachmentMessage, attachment: WeComAttachment) => Promise<string>): void {
		if (this.running) return;
		this.running = true;
		this.onMessage = onMessage;
		this.onAttachment = onAttachment;
		if (this.registered) { this.transport.connect(); return; }
		this.registered = true;

		this.transport.on("connected", () => { this.connectedState = "connected"; log.info("[wecom] connected"); });
		this.transport.on("authenticated", () => {
			log.info("[wecom] authenticated");
			this.onAuthenticated?.();
		});
		this.transport.on("reconnecting", (attempt: unknown) => {
			this.connectedState = "reconnecting";
			log.warn("[wecom] reconnecting, attempt:", String(attempt));
		});
		this.transport.on("error", (err: unknown) => {
			log.error("[wecom] transport error:", err);
			const code = (err as { code?: string } | null)?.code;
			if (this.running && (code === "WS_AUTH_FAILURE_EXHAUSTED" || code === "WS_RECONNECT_EXHAUSTED")) this.onFatal();
		});
		// 普通 close 也会发 disconnected，重连交 SDK；只有踢下线/重试耗尽退出。
		this.transport.on("disconnected", (reason: unknown) => {
			this.connectedState = "reconnecting";
			log.warn("[wecom] disconnected:", String(reason));
		});
		this.transport.on("event.disconnected_event", () => {
			log.error("[wecom] replaced by another connection");
			if (this.running) this.onFatal();
		});

		this.transport.on("message.text", (frame: unknown) => {
			void (async () => {
				if (!this.running) return;
				const msg = extractTextMessage(frame);
				if (!msg) return;
				if (this.isDuplicate(msg.msgid)) {
					log.warn("[wecom] duplicate msgid skipped:", msg.msgid);
					return;
				}
				await this.runTextFlow(frame, msg);
			})();
		});
		for (const event of ["message.file", "message.image", "message.mixed"]) {
			this.transport.on(event, (frame: unknown) => { void this.handleAttachmentEvent(frame); });
		}
		this.transport.on("event.enter_chat", (frame: unknown) => {
			void this.transport
				.replyWelcome(frame, {
					msgtype: "text",
					text: { content: `${ICON.hello} MiniPiBot 已上线，直接输入即可对话。` },
				})
				.catch((err: unknown) => log.error("[wecom] welcome failed:", err));
		});
		this.transport.connect();
	}

	/** 文本流（message.text 与纯文本 mixed 共用）：一条消息一条流式气泡——进度提示与最终答复共用 streamId（内容覆写）。 */
	private async runTextFlow(frame: unknown, msg: { msgid: string; chatKey: string; chatid?: string; isGroup: boolean; fromUserid: string; text: string }): Promise<void> {
		const chatKey = this.fullKey(msg);
		// 每条消息记录 chatKey：运营者配置 MINIPIBOT_ADMIN_USERIDS 时从这里抄 userid。
		// chattype/chatid 留痕：主动推送（sendMessage）单聊寻址=userid 的口径核对依据。
		log.info("[wecom] message", { chatKey, msgid: msg.msgid, chattype: msg.isGroup ? "group" : "single", chatid: msg.chatid ?? "" });
		const streamId = this.newReqId("stream");
		const streamState = { createdAt: Date.now(), fallback: false, fallbackNoticeSent: false };
		const canPushFallback = !msg.isGroup && Boolean(msg.fromUserid);
		const checkExpired = (): boolean => {
			if (!streamState.fallback && canPushFallback && Date.now() - streamState.createdAt >= STREAM_SAFE_WINDOW_MS) {
				streamState.fallback = true;
				log.info("[wecom] stream approaching 10m limit, switching to pushMarkdown fallback", { chatKey, streamId });
			}
			return streamState.fallback;
		};
		let afterReply: (() => void | Promise<void>) | undefined;
		let answer: string;
		try {
			answer = await this.onMessage!({
				...msg, chatKey,
				onProgress: (hint) => {
					if (checkExpired()) {
						if (!streamState.fallbackNoticeSent && canPushFallback) {
							streamState.fallbackNoticeSent = true;
							void this.pushMarkdown(msg.fromUserid, `${ICON.info} 长任务流式气泡接近企微 10 分钟限制，后续进度与结果改为新消息推送。\n${hint}`)
								.catch((err: unknown) => log.warn("[wecom] fallback progress push failed:", err));
							return;
						}
						if (canPushFallback && /\[(验证|修复|评审)\]|已启动/.test(hint)) {
							void this.pushMarkdown(msg.fromUserid, hint)
								.catch((err: unknown) => log.warn("[wecom] fallback phase push failed:", err));
						}
						return;
					}
					this.streamHint(frame, streamId, hint, () => {
						if (canPushFallback) streamState.fallback = true;
					});
				},
				afterReply: (action) => { afterReply = action; },
			}, frame);
		} catch (err) {
			log.error("[wecom] onMessage failed:", err);
			answer = `${ICON.error} 处理消息时出错，请稍后重试。`;
		}
		try {
			if (checkExpired()) {
				log.info("[wecom] stream expired, delivering final answer via pushMarkdown", { chatKey, streamId });
				await this.pushMarkdown(msg.fromUserid, answer);
			} else {
				const sent = await this.replyTextPartial(frame, answer, streamId);
				if (sent.failedChunk !== undefined && canPushFallback && STREAM_EXPIRED_RE.test(String(sent.error))) {
					log.info("[wecom] replyStream expired on finish, delivering remaining chunks via pushMarkdown", { chatKey, streamId, fromChunk: sent.failedChunk });
					await this.pushMarkdown(msg.fromUserid, sent.remainingText!);
				} else if (sent.failedChunk !== undefined && msg.chatid && STREAM_EXPIRED_RE.test(String(sent.error))) {
					// F40（BRD-047）：群聊流式气泡到期（企微 10 分钟硬限）此前无任何兜底——
					// canPushFallback=false 使 checkExpired 恒 false，expired 错误直接 throw 仅记
					// 日志，超窗轮次的最终答复静默丢失。降级 sendMessage(chatid)（pushMarkdown
					// 已支持群寻址），仅补发未送达分片（已成功分片不重复投递）；单聊寻址与非
					// 到期错误的「送达失败不重跑本轮」语义均不变。
					log.info("[wecom] group stream expired on finish, delivering final answer via pushMarkdown", { chatKey, streamId, chatid: msg.chatid, fromChunk: sent.failedChunk });
					await this.pushMarkdown(msg.chatid, sent.remainingText!);
				} else if (sent.error) {
					throw sent.error;
				}
			}
		} catch (err) {
			log.error("[wecom] reply failed:", err); // 送达失败不重跑本轮
		}
		try { await afterReply?.(); }
		catch (err) { log.error("[wecom] post-reply action failed:", err); }
	}

	private async handleAttachmentEvent(frame: unknown): Promise<void> {
		if (!this.running) return;
		const message = extractAttachmentMessage(frame);
		if (!message || this.isDuplicate(message.msgid)) return;
		if ("textOnly" in message) {
			// 纯文本 mixed（无图片项）：回退文本处理链路（去重在上方已完成，即使未注册 onAttachment 也不丢失纯文本）。
			if (this.onMessage) {
				await this.runTextFlow(frame, {
					msgid: message.msgid,
					chatKey: message.chatKey,
					chatid: message.isGroup ? message.chatKey : undefined,
					isGroup: message.isGroup,
					fromUserid: message.fromUserid,
					text: message.textOnly,
				});
			}
			return;
		}
		const handle = this.onAttachment;
		if (!handle) return;
		let answer: string;
		if ("error" in message) {
			answer = message.error;
		} else {
			const { attachment, ...meta } = message;
			try {
				answer = await handle({ ...meta, chatKey: this.fullKey(meta) }, attachment);
			} catch (err) {
				// F42（BRD-047）：附件链路故障（下载/解析/视觉交接）必须留日志痕迹——
				// 此前零日志吞掉只回固定文案，故障无法定位。用户侧固定文案语义不变。
				log.warn("[wecom] attachment handle failed:", err);
				answer = `${ICON.warn} 附件处理失败，请重新发送。`;
			}
		}
		try {
			await this.replyText(frame, answer);
		} catch {
			log.warn("[wecom] attachment reply failed");
		}
	}

	stop(): void {
		if (!this.running) return;
		this.running = false;
		this.connectedState = "reconnecting";
		this.transport.disconnect();
	}

	/** 连接状态文案（/status 的 Connected Platforms 行）。 */
	statusLabel(): string {
		const label = { connecting: "连接中", connected: "已连接", reconnecting: "重连中" }[this.connectedState];
		return `企业微信智能机器人（WebSocket，${label}）`;
	}

	/**
	 * 被动回复（Markdown）。超过单帧上限时分多条流式消息。
	 * streamId 传入时复用该流（进度提示已用过），首帧覆写提示内容；超限的后续分片另起新流。
	 */
	async replyText(frame: unknown, text: string, streamId?: string): Promise<void> {
		const chunks = chunkUtf8(text, STREAM_CHUNK_BYTES);
		for (const [i, chunk] of chunks.entries()) {
			const id = i === 0 && streamId ? streamId : this.newReqId("stream");
			await this.transport.replyStream(frame, id, chunk, true);
		}
	}

	/** 供过期降级使用：仅重发尚未送达的分片，避免已成功的 chunk 0 重复投递。 */
	private async replyTextPartial(frame: unknown, text: string, streamId?: string): Promise<{ failedChunk?: number; remainingText?: string; error?: unknown }> {
		const chunks = chunkUtf8(text, STREAM_CHUNK_BYTES);
		for (const [i, chunk] of chunks.entries()) {
			const id = i === 0 && streamId ? streamId : this.newReqId("stream");
			try {
				await this.transport.replyStream(frame, id, chunk, true);
			} catch (error) {
				return { failedChunk: i, remainingText: chunks.slice(i).join(""), error };
			}
		}
		return {};
	}

	/** 进度提示：同一流式气泡内覆写内容（finish=false，答复到达时再收尾）；捕获过期则触发熔断回调。 */
	private streamHint(frame: unknown, streamId: string, hint: string, onExpired?: () => void): void {
		void this.transport
			.replyStream(frame, streamId, hint, false)
			.catch((err: unknown) => {
				if (STREAM_EXPIRED_RE.test(String(err))) onExpired?.();
				log.warn("[wecom] progress hint failed:", err);
			});
	}

	/**
	 * 主动推送（定时任务报告 / `--bg` 结果 / 8min 流降级 / 澄清卡）。
	 * 注意：replyStream 被动流单帧上限 20480B，但主动 sendMessage markdown 实测上限约 4096B，
	 * 因此主动推送统一按 PUSH_MARKDOWN_CHUNK_BYTES（3500B）保守切分。
	 */
	async pushMarkdown(chatid: string, markdown: string): Promise<void> {
		for (const chunk of chunkUtf8(markdown, PUSH_MARKDOWN_CHUNK_BYTES)) {
			const receipt = await this.transport.sendMessage(chatid, {
				msgtype: "markdown",
				markdown: { content: chunk },
			}) as { errcode?: number; errmsg?: string } | undefined;
			log.info("[wecom] push ack", { chatid, errcode: receipt?.errcode, errmsg: receipt?.errmsg });
		}
	}

	/** 媒体上传 → media_id（图片生成投递链路；SDK/transport 不支持时明确报错，不静默）。
	 * filename 为 SDK upload_media_init 必需字段（服务端 errcode=40058 拒绝缺失请求），
	 * 缺失时本地 fail-fast，不做注定失败的服务端往返。 */
	async uploadMedia(fileBuffer: Buffer, mediaType: string, filename?: string): Promise<string> {
		if (!this.transport.uploadMedia) throw new Error("当前企微通道不支持媒体上传（uploadMedia 缺失）。");
		if (!filename) throw new Error("企微媒体上传缺少 filename（upload_media_init 必需字段——调用方须传产物文件名）。");
		const result = await this.transport.uploadMedia(fileBuffer, { type: mediaType, filename });
		const mediaId = (result as { media_id?: unknown } | undefined)?.media_id;
		if (typeof mediaId !== "string" || !mediaId) {
			throw new Error(`企微媒体上传响应缺少 media_id：${JSON.stringify(result)?.slice(0, 200) ?? "undefined"}`);
		}
		return mediaId;
	}

	/** 主动推送媒体消息（chatid + mediaType + media_id）。 */
	async sendMediaMessage(chatid: string, mediaType: "file" | "image" | "voice" | "video", mediaId: string): Promise<void> {
		if (!this.transport.sendMediaMessage) throw new Error("当前企微通道不支持媒体消息（sendMediaMessage 缺失）。");
		await this.transport.sendMediaMessage(chatid, mediaType, mediaId);
	}

	/** chatKey → 企微投递目标（单聊 userid / 群聊 chatid）；非本 bot chatKey 形态返回 undefined。 */
	resolveDeliveryTarget(chatKey: string): string | undefined {
		const prefix = `${this.botId}:`;
		if (!chatKey.startsWith(prefix)) return undefined;
		const rest = chatKey.slice(prefix.length);
		if (rest.startsWith("u:")) return rest.slice(2) || undefined;
		if (rest.startsWith("g:")) return rest.slice(2) || undefined;
		return undefined;
	}

	/** `<botId>:u:<userid>` / `<botId>:g:<chatid>` */
	private fullKey(msg: Pick<IncomingTextMessage, "isGroup" | "chatKey">): string {
		return msg.isGroup ? `${this.botId}:g:${msg.chatKey}` : `${this.botId}:u:${msg.chatKey}`;
	}

	private isDuplicate(msgid: string): boolean {
		if (!msgid) return false;
		if (this.seenMsgIds.has(msgid)) return true;
		this.seenMsgIds.add(msgid);
		this.msgIdOrder.push(msgid);
		if (this.msgIdOrder.length > DEDUP_CAP) {
			const oldest = this.msgIdOrder.shift();
			if (oldest) this.seenMsgIds.delete(oldest);
		}
		return false;
	}
}

/** TextMessage → 归一化消息（chatKey 为原始 userid/chatid）；非文本返回 null。 */
export function extractTextMessage(frame: unknown): Omit<IncomingTextMessage, "chatKey"> & {
	chatKey: string;
} | null {
	const f = frame as {
		body?: {
			msgid?: string;
			msgtype?: string;
			chatid?: string;
			chattype?: string;
			from?: { userid?: string };
			text?: { content?: string };
		};
	};
	const body = f?.body;
	if (!body || body.msgtype !== "text" || !body.text?.content) return null;
	if (body.chattype === "group" && !body.chatid) return null;
	const isGroup = body.chattype === "group";
	const fromUserid = body.from?.userid ?? "";
	const chatKey = isGroup ? body.chatid! : fromUserid;
	if (!chatKey) return null;
	return {
		msgid: body.msgid ?? "",
		chatKey,
		chatid: body.chatid,
		isGroup,
		fromUserid,
		text: body.text.content,
	};
}

type AttachmentBody = Pick<BaseMessage, "msgtype" | "msgid" | "chattype" | "chatid" | "from"> & {
	file?: FileContent;
	image?: ImageContent;
	mixed?: MixedContent;
};

type AttachmentEvent = AttachmentMessage & { msgid: string } & (
	{ attachment: WeComAttachment } | { error: string } | { textOnly: string }
);

function readMedia(media: ImageContent | FileContent | undefined): WeComAttachment | undefined {
	if (typeof media?.url !== "string" || !media.url.trim()) return undefined;
	if (media.aeskey !== undefined && typeof media.aeskey !== "string") return undefined;
	return { url: media.url, aesKey: media.aeskey };
}

function extractAttachmentMessage(frame: unknown): AttachmentEvent | null {
	const body = (frame as { body?: AttachmentBody } | null)?.body;
	if (!body) return null;
	if (body.chattype !== "single" && body.chattype !== "group") return null;
	const isGroup = body.chattype === "group";
	const fromUserid = body.from?.userid;
	const chatKey = isGroup ? body.chatid : fromUserid;
	if (typeof fromUserid !== "string" || !fromUserid || typeof chatKey !== "string" || !chatKey) return null;
	const meta = { msgid: typeof body.msgid === "string" ? body.msgid : "", chatKey, fromUserid, isGroup };
	if (body.msgtype === "file") {
		const attachment = readMedia(body.file);
		// 文件信息无效同样回错误提示——与图片路径一致，不静默丢弃（评审修复 2026-12）
		return attachment ? { ...meta, attachment } : { ...meta, error: `${ICON.warn} 未能读取文件信息，请重新发送文件。` };
	}

	const invalidImage = `${ICON.warn} 未能读取图片信息，请重新发送图片。`;
	if (body.msgtype === "image") {
		const attachment = readMedia(body.image);
		return attachment ? { ...meta, attachment: { ...attachment, kind: "image" } } : { ...meta, error: invalidImage };
	}
	if (body.msgtype !== "mixed") return null;
	const items = body.mixed?.msg_item;
	if (!Array.isArray(items)) return { ...meta, error: invalidImage };
	const images = items.filter((item) => item?.msgtype === "image");
	if (images.length === 0) {
		// 纯文本 mixed（无图片项）：提取文本回退文本处理链路——不再静默丢弃（评审修复 2026-12）
		const texts: string[] = [];
		for (const item of items) {
			if (item?.msgtype !== "text" || typeof item.text?.content !== "string") continue;
			const content = item.text.content.trim();
			if (content) texts.push(content);
		}
		if (texts.length) return { ...meta, textOnly: texts.join("\n") };
		return { ...meta, error: `${ICON.info} 未能识别消息中的图片或文本，请重新发送。` };
	}
	if (images.length > 1) return { ...meta, error: `${ICON.info} 请每条消息只发送一张图片，再附上你的问题。` };
	const media = images[0];
	// 防御守卫：上方已拦截 length === 0 与 length > 1，此处 images 恰含一项，media 不可能 undefined；错误形态与图片无效路径一致。
	if (media === undefined) return { ...meta, error: invalidImage };
	const attachment = readMedia(media.image);
	if (!attachment) return { ...meta, error: invalidImage };
	const captions: string[] = [];
	for (const item of items) {
		if (item?.msgtype !== "text" || typeof item.text?.content !== "string") continue;
		const caption = item.text.content.trim();
		if (caption) captions.push(caption);
	}
	const caption = captions.join("\n");
	return { ...meta, attachment: { ...attachment, kind: "image", ...(caption ? { caption } : {}) } };
}

/** 按 UTF-8 code point 边界切分，保证不劈开多字节字符。 */
export function chunkUtf8(text: string, maxBytes: number): string[] {
	if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) throw new Error("maxBytes must be a positive integer");
	// 常见情形（回复未超限）只需知道字节长度：byteLength 只扫描不分配，省掉整串 Buffer 拷贝
	//（实测单次 1.28µs → 0.35µs）。超限时才建 Buffer 走原切分路径（逐字节不变）。
	if (Buffer.byteLength(text, "utf8") <= maxBytes) return [text];
	const buf = Buffer.from(text, "utf8");
	const chunks: string[] = [];
	const dec = new TextDecoder("utf8");
	let offset = 0;
	while (offset < buf.length) {
		let end = Math.min(offset + maxBytes, buf.length);
		// 不变量：end 恒 < buf.length（由循环条件保证），buf[end] 不可能 undefined；?? 0 与原位运算对 undefined 的 JS 求值（undefined→NaN→0）逐位一致。
		while (end < buf.length && ((buf[end] ?? 0) & 0xc0) === 0x80) end--;
		if (end === offset) throw new Error("maxBytes cannot fit a UTF-8 code point");
		chunks.push(dec.decode(buf.subarray(offset, end)));
		offset = end;
	}
	return chunks;
}
