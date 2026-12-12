import { readableError, readableHttpError } from "../src/infra/error-message.ts";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { DEFAULT_IMAGE_DOWNLOAD_BYTES, SUPPORTED_EDIT_IMAGE_MIMES, downloadBoundedMedia, mimeFromArtifactPath, validateUploadSize, type MediaProvider } from "./media.ts";

/**
 * MiniMax 图片生成与编辑 provider（BRD-008 FR-5 首个真实云 provider——MiniMax-H3-Image）。
 * - 文生图：POST {baseUrl}/images/generations，Bearer 鉴权；
 * - 图片编辑/换背景：POST {baseUrl}/images/edits，JSON body `images: [{ image_url: "data:<mime>;base64,..." }]`。
 * 端点实测（2026-12-07，密钥复用聊天 provider 的 MINIMAX_CN_API_KEY）：
 * api.minimax.cn 与 api.minimaxi.com 同后端均可；模型另有 Highspeed 变体（参数相同）。
 * 产物落 <stateDir>/tmp/media/（tmp-cleanup 3 天过期即产物 TTL），供 media deliver 投递企微。
 */

export const MINIMAX_IMAGE_BASE_URL = "https://api.minimax.cn/v1";
export const MINIMAX_IMAGE_MODEL = "MiniMax-H3-Image";
export const MINIMAX_IMAGE_API_KEY_ENV = "MINIMAX_CN_API_KEY";
/** 默认 2K 面积档（API 默认 4K——聊天/企微投递场景 2K 更快且远低于 10MiB 上传护栏）。 */
const MINIMAX_IMAGE_AREA = "2K";
/** 官方价目估算（约 $0.015–0.03/张，取上限计费预估——readiness 费用闸用）。 */
const MINIMAX_IMAGE_COST_USD = 0.03;

export interface MinimaxImageProviderOptions {
	/** 凭据环境变量名（默认 MINIMAX_CN_API_KEY，与聊天 provider 同一把 key）。 */
	apiKeyEnv?: string;
	/** API 根（默认 https://api.minimax.cn/v1）。 */
	baseUrl?: string;
	/** 模型 id（默认 MiniMax-H3-Image）。 */
	model?: string;
	/** 产物落盘目录（缺省 os.tmpdir() 一次性目录——生产装配传 <stateDir>/tmp/media）。 */
	artifactDir?: string;
	/** edit_image 输入原图读取上限（字节）；缺省 10 MiB。 */
	maxUploadBytes?: number;
	/** fetch 注入缝（测试 fake transport；生产缺省 globalThis.fetch）。 */
	fetchFn?: typeof fetch;
}

export function createMinimaxImageProvider(opts?: MinimaxImageProviderOptions): MediaProvider {
	const apiKeyEnv = opts?.apiKeyEnv ?? MINIMAX_IMAGE_API_KEY_ENV;
	const baseUrl = (opts?.baseUrl ?? MINIMAX_IMAGE_BASE_URL).replace(/\/+$/, "");
	const model = opts?.model ?? MINIMAX_IMAGE_MODEL;
	const maxUploadBytes = opts?.maxUploadBytes ?? DEFAULT_IMAGE_DOWNLOAD_BYTES;
	const fetchFn = opts?.fetchFn ?? globalThis.fetch;
	return {
		id: "minimax",
		capabilities: ["generate_image", "edit_image"],
		estimatedCostUsd: (action) => (action.kind === "generate_image" || action.kind === "edit_image" ? MINIMAX_IMAGE_COST_USD : 0),
		async run(action, runOpts) {
			runOpts.signal.throwIfAborted();
			const key = process.env[apiKeyEnv];
			if (!key) return { ok: false, text: `凭据缺失（${apiKeyEnv} 未设置）。`, costUsd: 0 };
			const isEdit = action.kind === "edit_image";
			if (action.kind !== "generate_image" && !isEdit) {
				return { ok: false, text: `minimax provider 仅支持 generate_image / edit_image（收到 ${action.kind}）。`, costUsd: 0 };
			}
			const prompt = (action.prompt ?? "").trim();
			if (!prompt) return { ok: false, text: isEdit ? "缺少 prompt——请描述要如何编辑或替换背景。" : "缺少 prompt——请描述要生成的图片内容。", costUsd: 0 };
			const signal = runOpts.timeoutMs > 0
				? AbortSignal.any([runOpts.signal, AbortSignal.timeout(runOpts.timeoutMs)])
				: runOpts.signal;
			const verbLabel = isEdit ? "MiniMax 图片编辑" : "MiniMax 图片生成";
			let payload: { data?: Array<{ b64_json?: string; url?: string; size?: string; error?: { message?: string } }>; output_format?: string };
			try {
				let endpoint = `${baseUrl}/images/generations`;
				let reqBody: Record<string, unknown>;
				if (isEdit) {
					if (!action.inputPath) return { ok: false, text: "缺少原图输入（inputPath）。", costUsd: 0 };
					const mime = action.inputMime || mimeFromArtifactPath(action.inputPath);
					if (!SUPPORTED_EDIT_IMAGE_MIMES.has(mime)) {
						return { ok: false, text: `MiniMax 图片编辑仅支持 JPEG、PNG 或 WebP 格式（当前 ${mime}），请转换后重试。`, costUsd: 0 };
					}
					const oversize = validateUploadSize(action.inputPath, maxUploadBytes);
					if (oversize) return { ok: false, text: `原图不可用：${oversize}`, costUsd: 0 };
					const buf = await fs.promises.readFile(action.inputPath, { signal });
					endpoint = `${baseUrl}/images/edits`;
					reqBody = {
						model,
						prompt,
						images: [{ image_url: `data:${mime};base64,${buf.toString("base64")}` }],
						response_format: "b64_json",
					};
					if (action.size && action.size !== "auto") reqBody.size = action.size;
					else reqBody.area = MINIMAX_IMAGE_AREA;
				} else {
					reqBody = { model, prompt, n: 1, area: MINIMAX_IMAGE_AREA, response_format: "b64_json" };
				}
				const res = await fetchFn(endpoint, {
					method: "POST",
					headers: { "Authorization": `Bearer ${key}`, "Content-Type": "application/json" },
					body: JSON.stringify(reqBody),
					signal,
				});
				const bodyText = await res.text();
				if (!res.ok) {
					return { ok: false, text: `${verbLabel}失败：${readableHttpError(res.status, bodyText.slice(0, 200))}`, costUsd: 0 };
				}
				payload = JSON.parse(bodyText) as typeof payload;
			} catch (err) {
				if (runOpts.signal.aborted) throw err;
				if (signal.aborted) return { ok: false, text: `${verbLabel}超时。`, costUsd: 0 };
				return { ok: false, text: `${verbLabel}请求异常：${readableError(err).slice(0, 200)}`, costUsd: 0 };
			}
			const item = payload.data?.[0];
			if (!item || item.error) {
				return { ok: false, text: `${verbLabel}失败：${item?.error?.message?.slice(0, 200) ?? "响应缺少 data[0]"}`, costUsd: 0 };
			}
			const ext = payload.output_format === "png" ? "png" : payload.output_format === "webp" ? "webp" : "jpg";
			const bytes = await imageBytes(item, fetchFn, signal, !opts?.fetchFn);
			if (!bytes.ok) return { ok: false, text: bytes.error, costUsd: 0 };
			const dir = opts?.artifactDir ?? fs.mkdtempSync(path.join(os.tmpdir(), "minipibot-media-"));
			fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
			const prefix = isEdit ? "h3edit" : "h3img";
			const file = path.join(dir, `${prefix}-${new Date().toISOString().replace(/[-:.TZ]/g, "").slice(0, 14)}-${randomBytes(3).toString("hex")}.${ext}`);
			fs.writeFileSync(file, bytes.buffer, { mode: 0o600 });
			const sizeNote = item.size ? `尺寸 ${item.size}` : `面积档 ${MINIMAX_IMAGE_AREA}`;
			const actionNote = isEdit ? "已编辑" : "已生成";
			return {
				ok: true,
				text: `🖼 MiniMax ${model} ${actionNote}（${sizeNote}，${(bytes.buffer.length / 1024).toFixed(0)}KB）：${file}`,
				artifactPath: file,
				costUsd: MINIMAX_IMAGE_COST_USD,
			};
		},
	};
}

/** 图片字节：优先 b64_json（单请求原子），缺失时回退受限流式下载 url（SSRF + 字节上限）。 */
async function imageBytes(
	item: { b64_json?: string; url?: string },
	fetchFn: typeof fetch,
	signal: AbortSignal,
	validatePublic: boolean,
): Promise<{ ok: true; buffer: Buffer } | { ok: false; error: string }> {
	if (item.b64_json) {
		const maxB64 = Math.ceil((DEFAULT_IMAGE_DOWNLOAD_BYTES * 4) / 3) + 64;
		if (item.b64_json.length > maxB64) {
			return { ok: false, error: `MiniMax 图片数据超过下载上限 ${DEFAULT_IMAGE_DOWNLOAD_BYTES}B。` };
		}
		const buf = Buffer.from(item.b64_json, "base64");
		if (buf.byteLength > DEFAULT_IMAGE_DOWNLOAD_BYTES) {
			return { ok: false, error: `MiniMax 图片 ${buf.byteLength}B 超过下载上限 ${DEFAULT_IMAGE_DOWNLOAD_BYTES}B。` };
		}
		return { ok: true, buffer: buf };
	}
	if (item.url) {
		return await downloadBoundedMedia({
			url: item.url,
			maxBytes: DEFAULT_IMAGE_DOWNLOAD_BYTES,
			signal,
			fetchFn,
			validatePublic,
		});
	}
	return { ok: false, error: "MiniMax 响应缺少 b64_json/url 图片数据。" };
}
