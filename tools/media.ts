import fs from "node:fs";
import path from "node:path";
import { readRuntimeSection } from "../src/config/runtime-config.ts";
import { guardDelivery, settleDelivery } from "../src/ops/delivery-receipt.ts";

/**
 * BRD-008 C（FR-5/C7）：媒体 provider 抽象 + 额度 + 企微投递（02 §4.5）。
 * 计费缺省 disabled（enabled=false → 声明 0/调用 0/连接 0——readiness 门三 0）。
 * fake provider 完成参数校验/预算/取消/产物隔离验收；真实 provider 按账户逐家签收（待环境）。
 */

export type MediaActionKind = "analyze_image" | "analyze_video" | "transcribe" | "tts" | "generate_image" | "generate_video";

export interface MediaAction {
	kind: MediaActionKind;
	inputArtifactId?: string;
	inputPath?: string;
	prompt?: string;
}

export interface MediaOutcome {
	ok: boolean;
	text: string;
	artifactId?: string;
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
	};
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
	const current = readDailyUsage(stateDir, dateKey);
	fs.writeFileSync(path.join(dir, `usage-${dateKey}.json`), JSON.stringify({ count: current + 1, date: dateKey }), { mode: 0o600 });
}

/** fake provider（测试装配注册面——真实云 provider 按接口逐家签收待环境）。 */
export function createFakeMediaProvider(): MediaProvider {
	return {
		id: "fake",
		capabilities: ["analyze_image", "analyze_video", "transcribe", "tts", "generate_image", "generate_video"],
		estimatedCostUsd: (action) => (action.kind.startsWith("generate") ? 0.04 : 0.01),
		async run(action, opts) {
			opts.signal.throwIfAborted();
			const text = `fake-${action.kind}：${action.prompt ?? action.inputArtifactId ?? "media"}`;
			return { ok: true, text, costUsd: this.estimatedCostUsd(action) };
		},
	};
}

export function defaultMediaProviders(): Record<string, MediaProvider> {
	return { fake: createFakeMediaProvider() };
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

/** 投递执行（uploadMedia + sendMediaMessage——guardDelivery 撤权前置 + DeliveryReceipt 回执）。 */
export async function deliverMedia(opts: {
	stateDir: string;
	artifactPath: string;
	targetChatid: string;
	providerId: string;
	maxUploadBytes: number;
	guard: () => boolean;
	sendMedia: (chatid: string, mediaType: "file" | "image" | "voice" | "video", mediaId: string) => Promise<void>;
	uploadMedia: (fileBuffer: Buffer, mediaType: string) => Promise<string>;
}): Promise<{ ok: boolean; text: string }> {
	const oversize = validateUploadSize(opts.artifactPath, opts.maxUploadBytes);
	if (oversize) return { ok: false, text: `REJECTED: ${oversize}` };
	const buffer = fs.readFileSync(opts.artifactPath);
	const mime = opts.artifactPath.endsWith(".png") ? "image/png" : opts.artifactPath.endsWith(".mp4") ? "video/mp4" : opts.artifactPath.endsWith(".mp3") ? "audio/mpeg" : "application/octet-stream";
	const mediaType = mediaTypeFromMime(mime);
	const { allowed, sendKey } = guardDelivery(opts.stateDir, "media/deliveries.json", {
		kind: "media_deliver",
		targetRef: opts.targetChatid,
		authorizationRef: opts.providerId,
	}, opts.guard);
	if (!allowed) return { ok: false, text: "投递被拒：目标撤权复查不通过（not_sent，0 发送）。" };
	try {
		const mediaId = await opts.uploadMedia(buffer, mediaType);
		await opts.sendMedia(opts.targetChatid, mediaType, mediaId);
		settleDelivery(opts.stateDir, "media/deliveries.json", sendKey, "delivered");
		return { ok: true, text: `已投递 ${mediaType} 到 ${opts.targetChatid}（mediaId=${mediaId.slice(0, 12)}…）。` };
	} catch (err) {
		settleDelivery(opts.stateDir, "media/deliveries.json", sendKey, "failed", (err as Error).message);
		return { ok: false, text: `投递失败：${(err as Error).message.slice(0, 200)}（执行终态与投递终态独立——可经 deliver 重投恰 1 次）。` };
	}
}
