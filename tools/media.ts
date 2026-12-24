import { readableError, readableHttpError } from "../src/infra/error-message.ts";
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { readRuntimeSection } from "../src/config/runtime-config.ts";
import { writeJsonAtomicDeferred } from "../src/config/config-files.ts";
import { readModelsJson } from "../src/config/setup.ts";
import type { AppConfig } from "../src/config/config.ts";
import { guardDelivery, settleDelivery } from "../src/ops/delivery-receipt.ts";
import { downloadPublicAttachment } from "./fetch-url.ts";
import { createMinimaxImageProvider } from "./media-minimax.ts";

/**
 * BRD-008 C（FR-5/C7）：媒体 provider 抽象 + 额度 + 企微投递（02 §4.5）。
 * 计费缺省 disabled（enabled=false → 声明 0/调用 0/连接 0——readiness 门三 0）。
 * fake provider 完成参数校验/预算/取消/产物隔离验收；真实 provider 按账户逐家签收（待环境）。
 */

export type MediaActionKind = "analyze_image" | "analyze_video" | "transcribe" | "tts" | "generate_image" | "edit_image" | "generate_video";

export interface MediaAction {
	kind: MediaActionKind;
	inputArtifactId?: string;
	/** 宿主收口校验后的原图真实路径（edit_image 使用——不接受模型任意路径）。 */
	inputPath?: string;
	/** 原图 MIME（image/jpeg | image/png | image/webp）。 */
	inputMime?: string;
	prompt?: string;
	/** 可选输出尺寸（如 "1024x1024" / "auto"；未指定时按 provider 缺省）。 */
	size?: string;
	/** 可选背景模式（"auto" | "transparent" | "opaque"；仅 OpenAI multipart 端点透传）。 */
	background?: "auto" | "transparent" | "opaque";
}

/** 云端图片编辑允许的输入格式（MiniMax / OpenAI 均不支持动图 GIF）。 */
export const SUPPORTED_EDIT_IMAGE_MIMES = new Set(["image/jpeg", "image/png", "image/webp"]);

export interface MediaOutcome {
	ok: boolean;
	text: string;
	/** 产物落盘路径（generate_image 真实 provider 返回；自动投递与终端「报本地路径」依赖它）。 */
	artifactPath?: string;
	costUsd: number;
}

export interface MediaProvider {
	readonly id: string;
	readonly capabilities: readonly MediaActionKind[];
	estimatedCostUsd(action: MediaAction): number;
	run(action: MediaAction, opts: { signal: AbortSignal; timeoutMs: number }): Promise<MediaOutcome>;
}

export interface MediaConfig {
	enabled: boolean;
	provider: string;
	apiKeyEnv: string;
	timeoutMs: number;
	maxConcurrentPerProvider: number;
	maxCostPerActionUsd: number;
	maxActionsPerDay: number;
	maxUploadBytes: number;
	voiceTranscribe: boolean;
	/** 图片生成审批开关（缺省 false = 额度内免审批；true = 每次出审批卡）。 */
	generateApproval: boolean;
}

export function readMediaConfig(stateDir: string): MediaConfig {
	const section = readRuntimeSection<Record<string, unknown>>(stateDir, "media", {});
	const num = (key: string, fallback: number, min: number, max: number): number => {
		const v = section[key];
		return typeof v === "number" && Number.isFinite(v) && v >= min && v <= max ? v : fallback;
	};
	return {
		enabled: section.enabled === true,
		provider: typeof section.provider === "string" && /^[a-z][a-z0-9-]{0,39}$/.test(section.provider) ? section.provider : "fake",
		apiKeyEnv: typeof section.apiKeyEnv === "string" ? section.apiKeyEnv : "",
		timeoutMs: num("timeoutMs", 600_000, 60_000, 1_800_000),
		maxConcurrentPerProvider: num("maxConcurrentPerProvider", 1, 1, 4),
		maxCostPerActionUsd: typeof section.maxCostPerActionUsd === "number" && section.maxCostPerActionUsd >= 0 && section.maxCostPerActionUsd <= 100 ? section.maxCostPerActionUsd : 1,
		maxActionsPerDay: num("maxActionsPerDay", 50, 1, 1000),
		maxUploadBytes: num("maxUploadBytes", 10 * 1024 * 1024, 1024 * 1024, 100 * 1024 * 1024),
		voiceTranscribe: section.voiceTranscribe === true,
		generateApproval: section.generateApproval === true,
	};
}

/**
 * 生效 media 配置（多模型自适应切换 2026-12）：readMediaConfig 纯读取之上做 provider 缺省决策——
 * `media.provider` 显式配置优先；未显式配置（缺省 fake）且 openai-images provider 可解析
 * （models.imageGen 角色键 + models.json provider 条目）时指向 "openai-images"。
 * `media.enabled` 仍是独立计费门（缺省 false——费用动作默认关闭不变）。
 */
export function effectiveMediaConfig(config: AppConfig): MediaConfig {
	const base = readMediaConfig(config.stateDir);
	// 显式配置优先：readMediaConfig 把缺失/非法 provider 归一为缺省 fake，无法区分「显式配置 fake」——
	// 这里回读原始段判断运营者是否显式配置过 provider（显式即尊重，不做缺省决策覆盖）。
	const raw = readRuntimeSection<Record<string, unknown>>(config.stateDir, "media", {});
	const explicitProvider = typeof raw.provider === "string" && /^[a-z][a-z0-9-]{0,39}$/u.test(raw.provider);
	if (explicitProvider) return base;
	return resolveImagesMediaProvider(config) ? { ...base, provider: OPENAI_IMAGES_PROVIDER_ID } : base;
}

export function mediaReadiness(config: MediaConfig, providers: Record<string, MediaProvider>): { ready: boolean; reason?: string } {
	if (!config.enabled) return { ready: false, reason: "未启用（media.enabled=false，缺省）——声明 0 调用 0 连接 0（计费缺省 disabled）" };
	if (!providers[config.provider]) return { ready: false, reason: `provider「${config.provider}」未注册（可用：${Object.keys(providers).join("、")}）` };
	if (config.apiKeyEnv && !process.env[config.apiKeyEnv]) return { ready: false, reason: `凭据缺失（${config.apiKeyEnv} 未设置）` };
	return { ready: true };
}

/** 日计数读取（当日用量，原子累加——超限拒绝）。 */
export function readDailyUsage(stateDir: string, dateKey: string): number {
	try {
		const raw = JSON.parse(fs.readFileSync(path.join(stateDir, "media", `usage-${dateKey}.json`), "utf8")) as { count?: number };
		return typeof raw.count === "number" ? raw.count : 0;
	} catch {
		return 0;
	}
}

export function incrementDailyUsage(stateDir: string, dateKey: string): void {
	const dir = path.join(stateDir, "media");
	fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
	// F30（BRD-048）：自增载荷在写盘点内重读求值——当日计数在写暂存前最后时刻重读再 +1，
	// 跨进程并发的丢自增窗口从「读 → rename 全程」收敛到「重读 → rename」残留。
	writeJsonAtomicDeferred(path.join(dir, `usage-${dateKey}.json`), () => ({
		count: readDailyUsage(stateDir, dateKey) + 1,
		date: dateKey,
	}));
}

/** fake provider（测试装配注册面——真实云 provider 按接口逐家签收待环境）。 */
export function createFakeMediaProvider(): MediaProvider {
	return {
		id: "fake",
		capabilities: ["analyze_image", "analyze_video", "transcribe", "tts", "generate_image", "edit_image", "generate_video"],
		estimatedCostUsd: (action) => (action.kind.startsWith("generate") || action.kind === "edit_image" ? 0.04 : 0.01),
		async run(action, opts) {
			opts.signal.throwIfAborted();
			const text = `fake-${action.kind}：${action.prompt ?? action.inputArtifactId ?? "media"}`;
			return { ok: true, text, costUsd: this.estimatedCostUsd(action) };
		},
	};
}

/** provider 注册表：fake（测试装配面）+ minimax（首个真实云 provider——MiniMax-H3-Image 图片生成，BRD-008 FR-5）。
 * 新增 provider 在此追加，不替换既有项（测试钉死 fake 与 minimax 并存）。 */
export function defaultMediaProviders(stateDir?: string): Record<string, MediaProvider> {
	const providers: Record<string, MediaProvider> = { fake: createFakeMediaProvider() };
	providers.minimax = createMinimaxImageProvider({
		artifactDir: stateDir ? path.join(stateDir, "tmp", "media") : undefined,
	});
	return providers;
}

/** 峰值内存护栏：stat 先行超限拒绝不整读。 */
export function validateUploadSize(filePath: string, maxBytes: number): string | undefined {
	try {
		const stat = fs.statSync(filePath);
		if (stat.size > maxBytes) return `文件 ${stat.size}B 超过 maxUploadBytes ${maxBytes}B 上限（峰值内存护栏——不整读）。`;
		return undefined;
	} catch {
		return `文件不存在或不可读：${filePath.slice(0, 100)}`;
	}
}

/** 企微 mediaType 由产物 mime 推导（WeComMediaType = file|image|voice|video）。 */
export function mediaTypeFromMime(mime: string): "file" | "image" | "voice" | "video" {
	if (mime.startsWith("image/")) return "image";
	if (mime.startsWith("audio/")) return "voice";
	if (mime.startsWith("video/")) return "video";
	return "file";
}

/** 产物路径收口（模型传入 deliver 的 artifactPath 必须落在 <stateDir>/tmp/media 内且无符号链接）。 */
export function confineMediaArtifact(stateDir: string, artifactPath: string): { ok: true; realPath: string } | { ok: false; reason: string } {
	if (!artifactPath || !artifactPath.trim()) return { ok: false, reason: "产物路径为空" };
	const root = path.resolve(stateDir, "tmp", "media");
	let realRoot: string;
	try {
		realRoot = fs.realpathSync(root);
	} catch {
		return { ok: false, reason: "媒体产物目录不存在（仅允许投递 <stateDir>/tmp/media 内已生成产物）" };
	}
	const resolved = path.resolve(artifactPath);
	const relFromRoot = path.relative(root, resolved);
	const relFromReal = path.relative(realRoot, resolved);
	const insideRoot = Boolean(relFromRoot && !relFromRoot.startsWith("..") && !path.isAbsolute(relFromRoot));
	const insideReal = Boolean(relFromReal && !relFromReal.startsWith("..") && !path.isAbsolute(relFromReal));
	const rel = insideReal ? relFromReal : insideRoot ? relFromRoot : "";
	if (!rel) {
		return { ok: false, reason: "产物路径超出媒体产物目录（仅允许投递 <stateDir>/tmp/media 内产物）" };
	}
	// 逐段 lstat 拒绝符号链接（防目录/叶子 symlink 逃逸）。
	let cursor = realRoot;
	for (const part of rel.split(path.sep)) {
		cursor = path.join(cursor, part);
		let st: fs.Stats;
		try {
			st = fs.lstatSync(cursor);
		} catch {
			return { ok: false, reason: `产物文件不存在：${path.basename(artifactPath)}` };
		}
		if (st.isSymbolicLink()) return { ok: false, reason: "拒绝投递符号链接路径" };
	}
	try {
		const realFile = fs.realpathSync(cursor);
		const realRel = path.relative(realRoot, realFile);
		if (!realRel || realRel.startsWith("..") || path.isAbsolute(realRel)) {
			return { ok: false, reason: "产物真实路径超出媒体产物目录" };
		}
		const st = fs.lstatSync(realFile);
		if (!st.isFile()) return { ok: false, reason: "产物路径不是常规文件" };
		return { ok: true, realPath: realFile };
	} catch {
		return { ok: false, reason: `产物文件不可读：${path.basename(artifactPath)}` };
	}
}

const ATTACHMENT_UUID_RE = /^[a-f\d-]{36}$/;

/** 附件图片路径收口（仅允许 <stateDir>/tmp/wecom-attachments/<uuid>/ 内的常规非符号链接文件）。 */
export function confineAttachmentImage(stateDir: string, id: string, filePath: string): { ok: true; realPath: string } | { ok: false; reason: string } {
	if (!ATTACHMENT_UUID_RE.test(id)) return { ok: false, reason: "附件图片 ID 非法" };
	if (!filePath || !filePath.trim()) return { ok: false, reason: "附件图片路径为空" };
	const root = path.resolve(stateDir, "tmp", "wecom-attachments", id);
	let realRoot: string;
	try {
		realRoot = fs.realpathSync(root);
	} catch {
		return { ok: false, reason: "原图片已过期或已清理，请重新发送图片" };
	}
	const resolved = path.resolve(filePath);
	const relFromRoot = path.relative(root, resolved);
	const relFromReal = path.relative(realRoot, resolved);
	const insideRoot = Boolean(relFromRoot && !relFromRoot.startsWith("..") && !path.isAbsolute(relFromRoot));
	const insideReal = Boolean(relFromReal && !relFromReal.startsWith("..") && !path.isAbsolute(relFromReal));
	const rel = insideReal ? relFromReal : insideRoot ? relFromRoot : "";
	if (!rel) return { ok: false, reason: "原图片路径超出附件目录边界" };
	let cursor = realRoot;
	for (const part of rel.split(path.sep)) {
		cursor = path.join(cursor, part);
		let st: fs.Stats;
		try { st = fs.lstatSync(cursor); }
		catch { return { ok: false, reason: "原图片文件不存在或已过期，请重新发送图片" }; }
		if (st.isSymbolicLink()) return { ok: false, reason: "拒绝读取符号链接图片路径" };
	}
	try {
		const realFile = fs.realpathSync(cursor);
		const realRel = path.relative(realRoot, realFile);
		if (!realRel || realRel.startsWith("..") || path.isAbsolute(realRel)) {
			return { ok: false, reason: "原图片真实路径超出附件目录边界" };
		}
		if (!fs.lstatSync(realFile).isFile()) return { ok: false, reason: "原图片路径不是常规文件" };
		return { ok: true, realPath: realFile };
	} catch {
		return { ok: false, reason: "原图片不可读" };
	}
}

/** 扩展名 → MIME 映射（覆盖 png/jpg/jpeg/webp/gif/mp4/mp3/wav/ogg/amr）。 */
export function mimeFromArtifactPath(filePath: string): string {
	const ext = path.extname(filePath).toLowerCase();
	switch (ext) {
		case ".png": return "image/png";
		case ".jpg":
		case ".jpeg": return "image/jpeg";
		case ".webp": return "image/webp";
		case ".gif": return "image/gif";
		case ".mp4": return "video/mp4";
		case ".mp3": return "audio/mpeg";
		case ".wav": return "audio/wav";
		case ".ogg":
		case ".amr": return "audio/ogg";
		default: return "application/octet-stream";
	}
}

/** 生产下载复用附件的 HTTPS、逐跳校验、地址绑定和流式上限。 */
export async function downloadBoundedMedia(opts: {
	url: string;
	maxBytes: number;
	signal: AbortSignal;
	fetchFn: typeof fetch;
	validatePublic: boolean;
}): Promise<{ ok: true; buffer: Buffer } | { ok: false; error: string }> {
	if (opts.validatePublic) {
		try {
			const { buffer } = await downloadPublicAttachment(opts.url, opts.maxBytes, {}, opts.signal);
			return { ok: true, buffer };
		} catch (error) {
			return { ok: false, error: `图片下载失败：${readableError(error)}` };
		}
	}
	// Injected transport is used by provider tests.
	const parsed = URL.parse(opts.url);
	if (!parsed || !["http:", "https:"].includes(parsed.protocol)) return { ok: false, error: "图片 URL 非法" };
	const response = await opts.fetchFn(parsed.href, { signal: opts.signal });
	if (!response.ok) {
		await response.body?.cancel().catch(() => {});
		return { ok: false, error: `图片下载失败：${readableHttpError(response.status, "下载服务返回错误")}` };
	}
	const contentLen = Number(response.headers.get("content-length"));
	if (Number.isFinite(contentLen) && contentLen > opts.maxBytes) {
		await response.body?.cancel().catch(() => {});
		return { ok: false, error: `图片 ${contentLen}B 超过下载上限 ${opts.maxBytes}B。` };
	}
	const reader = response.body?.getReader();
	if (!reader) {
		const buffer = Buffer.from(await response.arrayBuffer());
		if (buffer.byteLength > opts.maxBytes) {
			return { ok: false, error: `图片 ${buffer.byteLength}B 超过下载上限 ${opts.maxBytes}B。` };
		}
		return { ok: true, buffer };
	}
	const chunks: Buffer[] = [];
	let total = 0;
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			if (!value) continue;
			total += value.byteLength;
			if (total > opts.maxBytes) {
				return { ok: false, error: `图片 ${total}B 超过下载上限 ${opts.maxBytes}B。` };
			}
			chunks.push(Buffer.from(value));
		}
	} finally {
		void reader.cancel().catch(() => {});
		reader.releaseLock();
	}
	return { ok: true, buffer: Buffer.concat(chunks, total) };
}

/** 投递执行（uploadMedia + sendMediaMessage——guardDelivery 撤权前置 + DeliveryReceipt 回执）。
 * uploadMedia 回调收到 filename（产物 basename）——企微 SDK upload_media_init 必需字段，
 * 缺失会被服务端以 errcode=40058 拒绝（2026-12 生图投递实测）。 */
export async function deliverMedia(opts: {
	stateDir: string;
	artifactPath: string;
	targetChatid: string;
	providerId: string;
	maxUploadBytes: number;
	guard: () => boolean;
	sendMedia: (chatid: string, mediaType: "file" | "image" | "voice" | "video", mediaId: string) => Promise<void>;
	uploadMedia: (fileBuffer: Buffer, mediaType: string, filename: string) => Promise<string>;
}): Promise<{ ok: boolean; text: string }> {
	const oversize = validateUploadSize(opts.artifactPath, opts.maxUploadBytes);
	if (oversize) return { ok: false, text: `REJECTED: ${oversize}` };
	// F33（BRD-048）：异步读取产物——readFileSync 整读（可配至 100MB）同步阻塞事件循环；
	// guardDelivery 校验顺序不变（stat 先行超限拒绝 → 读 → 撤权复查 → 上传）。
	const buffer = await fs.promises.readFile(opts.artifactPath);
	const mime = mimeFromArtifactPath(opts.artifactPath);
	const mediaType = mediaTypeFromMime(mime);
	const { allowed, sendKey } = guardDelivery(opts.stateDir, "media/deliveries.json", {
		kind: "media_deliver",
		targetRef: opts.targetChatid,
		authorizationRef: opts.providerId,
	}, opts.guard);
	if (!allowed) return { ok: false, text: "投递被拒：目标撤权复查不通过（not_sent，0 发送）。" };
	try {
		const mediaId = await opts.uploadMedia(buffer, mediaType, path.basename(opts.artifactPath));
		await opts.sendMedia(opts.targetChatid, mediaType, mediaId);
		settleDelivery(opts.stateDir, "media/deliveries.json", sendKey, "delivered");
		return { ok: true, text: `已投递 ${mediaType} 到 ${opts.targetChatid}（mediaId=${mediaId.slice(0, 12)}…）。` };
	} catch (err) {
		const detail = mediaErrorMessage(err);
		settleDelivery(opts.stateDir, "media/deliveries.json", sendKey, "failed", detail);
		return { ok: false, text: `投递失败：${detail.slice(0, 200)}（执行终态与投递终态独立——可经 deliver 重投恰 1 次）。` };
	}
}

/** 投递链错误消息提取：企微 SDK 对 ack 错误 reject 的是原始帧对象（errcode/errmsg，非 Error 实例），
 * 直接 (err as Error).message 会得 undefined 再 .slice 抛 TypeError 掩盖真实原因（2026-12 实测）。 */
export function mediaErrorMessage(err: unknown): string {
	if (err instanceof Error && err.message) return readableError(err);
	if (typeof err === "object" && err !== null) {
		const e = err as { errmsg?: unknown; errcode?: unknown; message?: unknown };
		if (typeof e.errmsg === "string" && e.errmsg) {
			return typeof e.errcode === "number" ? `errcode=${e.errcode} ${e.errmsg}` : e.errmsg;
		}
		if (typeof e.message === "string" && e.message) return e.message;
		try {
			return JSON.stringify(err);
		} catch {
			return String(err);
		}
	}
	return String(err);
}

/* ---------------- openai-images provider（图片生成，多模型自适应切换 2026-12） ---------------- */

/** openai-images provider 的注册 id（effectiveMediaConfig 缺省指向它）。 */
export const OPENAI_IMAGES_PROVIDER_ID = "openai-images";

export interface OpenAIImagesProviderOptions {
	/** models.json provider 条目 baseUrl（如 https://api.openai.com/v1），POST {baseUrl}/images/generations。 */
	baseUrl: string;
	/** 已解析凭据（$ENV 插值后）。 */
	apiKey: string;
	/** 角色键 id 段（images API 的 body.model）。 */
	model: string;
	/** 产物目录（<stateDir>/tmp/media，0700；tmp-cleanup 3 天自动清）。 */
	tmpDir: string;
	/** 测试注入。 */
	fetchImpl?: typeof fetch;
	/** url 形态响应的下载上限（字节）；缺省 10 MiB。 */
	maxDownloadBytes?: number;
	/** edit_image 输入原图读取上限（字节）；缺省 10 MiB。 */
	maxUploadBytes?: number;
	timeoutMs?: number;
}

export const DEFAULT_IMAGE_DOWNLOAD_BYTES = 10 * 1024 * 1024;

/**
 * 识别 MiniMax 图像端点/模型：MiniMax-H3-Image 的 /v1/images/edits 采用 JSON 协议
 * （`images: [{ image_url: "data:<mime>;base64,..." }]`），而非 OpenAI multipart/form-data。
 */
export function isMinimaxImagesEndpoint(baseUrl: string, model: string): boolean {
	if (/^minimax-/iu.test(model.trim())) return true;
	const host = URL.parse(baseUrl)?.hostname.toLowerCase() ?? "";
	return host === "api.minimax.cn" || host.endsWith(".minimax.cn")
		|| host === "api.minimaxi.com" || host.endsWith(".minimaxi.com")
		|| host === "api.minimax.io" || host.endsWith(".minimax.io");
}

/**
 * 通用 OpenAI 兼容图片生成与编辑 provider：
 * - generate_image：POST {baseUrl}/images/generations（不传 response_format，兼容面最大）；
 * - edit_image：POST {baseUrl}/images/edits（MiniMax 端点走 JSON data URI 协议；
 *   其余 OpenAI 兼容端点走标准 multipart/form-data）；
 * 响应统一解析 data[0].b64_json（直落盘）或 data[0].url（受限流式下载）。
 */
export function createOpenAIImagesMediaProvider(opts: OpenAIImagesProviderOptions): MediaProvider {
	const doFetch = opts.fetchImpl ?? fetch;
	const maxDownload = opts.maxDownloadBytes ?? DEFAULT_IMAGE_DOWNLOAD_BYTES;
	const maxUpload = opts.maxUploadBytes ?? DEFAULT_IMAGE_DOWNLOAD_BYTES;
	const timeoutMs = opts.timeoutMs ?? 600_000;
	const cleanBase = opts.baseUrl.replace(/\/+$/u, "");
	const save = (data: Buffer): string => {
		fs.mkdirSync(opts.tmpDir, { recursive: true, mode: 0o700 });
		const ext = data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff
			? ".jpg"
			: data.length >= 12 && data.subarray(0, 4).toString("ascii") === "RIFF" && data.subarray(8, 12).toString("ascii") === "WEBP"
				? ".webp"
				: data.length >= 4 && data.subarray(0, 4).toString("ascii") === "GIF8"
					? ".gif"
					: ".png";
		const file = path.join(opts.tmpDir, `${randomUUID()}${ext}`);
		fs.writeFileSync(file, data, { mode: 0o600 });
		return file;
	};
	return {
		id: OPENAI_IMAGES_PROVIDER_ID,
		capabilities: ["generate_image", "edit_image"],
		estimatedCostUsd: (action) => (action.kind === "generate_image" || action.kind === "edit_image" ? 0.04 : 0),
		async run(action, runOpts) {
			runOpts.signal.throwIfAborted();
			const isEdit = action.kind === "edit_image";
			if ((action.kind !== "generate_image" && !isEdit) || !action.prompt?.trim()) {
				return { ok: false, text: "openai-images provider 仅支持 generate_image / edit_image（需要 prompt）。", costUsd: 0 };
			}
			const verbLabel = isEdit ? "图片编辑" : "图片生成";
			const signal = AbortSignal.any([runOpts.signal, AbortSignal.timeout(runOpts.timeoutMs || timeoutMs)]);
			let payload: { data?: Array<{ b64_json?: string; url?: string; error?: { message?: string } }> };
			try {
				let response: Response;
				if (isEdit) {
					if (!action.inputPath) {
						return { ok: false, text: "图片编辑缺少原图输入（inputPath）。", costUsd: 0 };
					}
					const mime = action.inputMime || mimeFromArtifactPath(action.inputPath);
					if (!SUPPORTED_EDIT_IMAGE_MIMES.has(mime)) {
						return { ok: false, text: `图片编辑仅支持 JPEG、PNG 或 WebP 格式（当前 ${mime}），请转换后重试。`, costUsd: 0 };
					}
					const oversize = validateUploadSize(action.inputPath, maxUpload);
					if (oversize) return { ok: false, text: `原图不可用：${oversize}`, costUsd: 0 };
					const imageBuf = await fs.promises.readFile(action.inputPath, { signal });
					if (isMinimaxImagesEndpoint(opts.baseUrl, opts.model)) {
						const body: Record<string, unknown> = {
							model: opts.model,
							prompt: action.prompt.trim(),
							images: [{ image_url: `data:${mime};base64,${imageBuf.toString("base64")}` }],
							response_format: "b64_json",
						};
						if (action.size && action.size !== "auto") body.size = action.size;
						else body.area = "2K";
						response = await doFetch(`${cleanBase}/images/edits`, {
							method: "POST",
							headers: { "Content-Type": "application/json", Authorization: `Bearer ${opts.apiKey}` },
							body: JSON.stringify(body),
							signal,
						});
					} else {
						const form = new FormData();
						form.append("model", opts.model);
						form.append("prompt", action.prompt.trim());
						form.append("n", "1");
						const ext = mime === "image/jpeg" ? "jpg" : mime === "image/webp" ? "webp" : "png";
						form.append("image", new Blob([imageBuf], { type: mime }), `input.${ext}`);
						if (action.size) form.append("size", action.size);
						if (action.background) form.append("background", action.background);
						response = await doFetch(`${cleanBase}/images/edits`, {
							method: "POST",
							headers: { Authorization: `Bearer ${opts.apiKey}` },
							body: form,
							signal,
						});
					}
				} else {
					const genBody: Record<string, unknown> = { model: opts.model, prompt: action.prompt, n: 1, size: action.size || "1024x1024" };
					response = await doFetch(`${cleanBase}/images/generations`, {
						method: "POST",
						headers: { "Content-Type": "application/json", Authorization: `Bearer ${opts.apiKey}` },
						body: JSON.stringify(genBody),
						signal,
					});
				}
				if (!response.ok) {
					const detail = (await response.text().catch(() => "")).slice(0, 200);
					return { ok: false, text: `${verbLabel}失败：${readableHttpError(response.status, detail)}`, costUsd: 0 };
				}
				payload = await response.json() as typeof payload;
			} catch (err) {
				if (signal.aborted) return { ok: false, text: runOpts.signal.aborted ? `${verbLabel}已中止。` : `${verbLabel}超时。`, costUsd: 0 };
				return { ok: false, text: `${verbLabel}请求失败：${readableError(err).slice(0, 200)}`, costUsd: 0 };
			}
			const item = payload.data?.[0];
			if (item?.error) {
				return { ok: false, text: `${verbLabel}失败：${item.error.message?.slice(0, 200) ?? "服务端拒绝"}`, costUsd: 0 };
			}
			const donePrefix = isEdit ? "已编辑图片" : "已生成图片";
			try {
				if (item?.b64_json) {
					const maxB64 = Math.ceil((maxDownload * 4) / 3) + 64;
					if (item.b64_json.length > maxB64) {
						return { ok: false, text: `图片 b64 数据超过下载上限 ${maxDownload}B。`, costUsd: 0 };
					}
					const buffer = Buffer.from(item.b64_json, "base64");
					if (buffer.byteLength > maxDownload) {
						return { ok: false, text: `图片 ${buffer.byteLength}B 超过下载上限 ${maxDownload}B。`, costUsd: 0 };
					}
					const file = save(buffer);
					return { ok: true, text: `${donePrefix}：${file}`, artifactPath: file, costUsd: this.estimatedCostUsd(action) };
				}
				if (item?.url) {
					const dl = await downloadBoundedMedia({
						url: item.url,
						maxBytes: maxDownload,
						signal,
						fetchFn: doFetch,
						validatePublic: !opts.fetchImpl,
					});
					if (!dl.ok) return { ok: false, text: dl.error, costUsd: 0 };
					const file = save(dl.buffer);
					return { ok: true, text: `${donePrefix}：${file}`, artifactPath: file, costUsd: this.estimatedCostUsd(action) };
				}
				return { ok: false, text: `${verbLabel}响应不含可用数据（b64_json/url 均缺失）。`, costUsd: 0 };
			} catch (err) {
				return { ok: false, text: `图片保存失败：${readableError(err).slice(0, 200)}`, costUsd: 0 };
			}
		},
	};
}

/**
 * imageGen 角色键 + models.json provider 条目 → openai-images provider（同时承担 generate_image 与 edit_image）。
 * 任一前提缺失（键未配 / models.json 不可读 / 条目缺 baseUrl / apiKey 解析为空）返回 undefined。
 * apiKey 支持 "$ENV_NAME" 插值（与 models.json 其余凭据同语义）；字面量直用。
 */
export function resolveImagesMediaProvider(config: AppConfig): MediaProvider | undefined {
	const roleKey = config.imageGenModel;
	if (!roleKey) return undefined;
	const sep = roleKey.indexOf("/");
	if (sep <= 0) return undefined;
	const provider = roleKey.slice(0, sep);
	const model = roleKey.slice(sep + 1);
	const entry = readModelsJson(config.modelsJsonPath)?.providers[provider];
	if (!entry) return undefined;
	const baseUrl = typeof entry.baseUrl === "string" && entry.baseUrl ? entry.baseUrl : undefined;
	if (!baseUrl) return undefined;
	const rawKey = typeof entry.apiKey === "string" ? entry.apiKey : "";
	const apiKey = rawKey.startsWith("$") ? process.env[rawKey.slice(1)] ?? "" : rawKey;
	if (!apiKey) return undefined;
	const mediaCfg = readMediaConfig(config.stateDir);
	return createOpenAIImagesMediaProvider({
		baseUrl,
		apiKey,
		model,
		tmpDir: path.join(config.tmpDir, "media"),
		maxUploadBytes: mediaCfg.maxUploadBytes,
		timeoutMs: mediaCfg.timeoutMs,
	});
}

/** 当前配置是否已就绪图片编辑（media.enabled=true 且生效 provider 声明支持 edit_image）。 */
export function isMediaEditReady(config: AppConfig): boolean {
	const providers: Record<string, MediaProvider> = { ...defaultMediaProviders(config.stateDir) };
	const images = resolveImagesMediaProvider(config);
	if (images) providers[images.id] = images;
	const cfg = effectiveMediaConfig(config);
	if (!mediaReadiness(cfg, providers).ready) return false;
	return providers[cfg.provider]?.capabilities.includes("edit_image") === true;
}
