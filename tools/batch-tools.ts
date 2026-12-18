import { readableError } from "../src/infra/error-message.ts";
import fs from "node:fs";
import path from "node:path";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { readDesktopConfig, desktopReadiness, ControlledDesktopAdapter, type DesktopAdapter } from "./desktop-adapter.ts";
import { readMediaConfig, mediaReadiness, readDailyUsage, incrementDailyUsage, defaultMediaProviders, deliverMedia, confineMediaArtifact, confineAttachmentImage, mimeFromArtifactPath, type MediaConfig, type MediaProvider, type MediaActionKind } from "./media.ts";
import { readConnectorsSection, grantSubject, revokeSubject, subjectHasGrant } from "./connectors.ts";
import { ManagedInvocation, type InvocationScope } from "../src/agent/tool-invocation.ts";
import { ToolResultStore } from "../src/infra/tool-results.ts";
import { scopeRefOf } from "../src/infra/redact.ts";

/**
 * BRD-008 C：C 批适配器工具面集合——desktop/media/connectors 三个 op 联合工具
 * （browser/browser_vault 独立文件 tools/browser.ts）。全部经受管管道（begin/settle + 审计
 * 三事件——OBSP-1 驳回项延续）；readiness 门缺省 disabled → 不声明（BR-001）。
 */

export interface BatchToolDeps {
	stateDir: string;
	scope: InvocationScope;
	invocation: ManagedInvocation;
	results: ToolResultStore;
	requestApproval?: (req: { binding: import("../src/agent/tool-invocation.ts").ApprovalBinding; display: string; why?: string; approve: (scope: "once" | "session" | "always") => Promise<import("../src/agent/tool-invocation.ts").InvocationReceipt>; deny: () => void }) => Promise<string | null> | string | null;
	/** 注入（测试 fake；缺省受控实现/真实待环境签收）。 */
	mediaProviders?: Record<string, MediaProvider>;
	/** 解析生效 media 配置（assembly 注入 effectiveMediaConfig，使 imageGen 角色键生效；缺省退回 readMediaConfig）。 */
	readMediaSettings?: () => MediaConfig;
	pushMarkdown?: (chatKey: string, text: string) => Promise<void> | void;
	/**
	 * 企微媒体投递通道（serve 注入 WSClient 真实 uploadMedia/sendMediaMessage）。
	 * 缺省（终端形态/fake transport）= 不投递：deliver 明确拒绝、generate_image 报产物本地路径。
	 */
	mediaTransport?: {
		/** 上传媒体 → media_id（企微 3 天有效）。 */
		uploadMedia: (buffer: Buffer, mediaType: string, filename?: string) => Promise<string>;
		/** 主动推送媒体消息到 chatid。 */
		sendMedia: (chatid: string, mediaType: "file" | "image" | "voice" | "video", mediaId: string) => Promise<void>;
		/** chatKey → 企微投递目标（:u: → userid / :g: → chatid）；不可映射返回 undefined。 */
		resolveTarget: (chatKey: string) => string | undefined;
	};
	/** 投递前撤权复查（serve 注入 trustFor 复查；缺省放行——终端形态无通道本就不投递）。 */
	deliveryGuard?: () => boolean;
	/**
	 * 宿主受控图片附件解析（serve 注入 inbox.resolveImage；仅允许解析当前 chatKey 未过期图片附件）。
	 * edit_image 通过 att:<id> 或 latest 引用上传原图时走此回调，绝不放开任意文件系统路径。
	 */
	resolveAttachmentImage?: (chatKey: string, id?: string) => { id: string; file: string; mime: string; updatedAt?: number } | undefined;
}

/** 受管包装公共函数（OBSP-1：无 invocation 包装的 execute 即驳回）。 */
function managed(deps: BatchToolDeps, input: {
	toolName: string; verb: string; effect: "read" | "write"; args: Record<string, unknown>; target?: string;
	signal?: AbortSignal; needsApproval?: boolean; actual: () => Promise<string>;
}): Promise<{ content: Array<{ type: "text"; text: string }>; details: unknown; isError?: boolean }> {
	return deps.invocation.invoke(
		{ toolId: `minipibot/${input.toolName}`, verb: input.verb, effectiveArgs: input.args, target: input.target, backend: `host:${input.toolName}`, effect: input.effect },
		deps.scope,
		{
			needsApproval: input.needsApproval ?? false,
			signal: input.signal,
			execute: async () => {
				try {
					const text = await input.actual();
					return { text };
				} catch (err) {
					return { text: "", error: readableError(err) };
				}
			},
		},
	).then((receipt) => {
		if (receipt.status === "succeeded") {
			return { content: [{ type: "text", text: receipt.summary || "完成。" }], details: { callId: receipt.callId } };
		}
		return { content: [{ type: "text", text: `${receipt.reasonCode ?? receipt.status}：${receipt.summary}` }], details: { callId: receipt.callId }, isError: true };
	});
}

/** desktop 工具（op 联合：status|screenshot|input|preview_open|preview_close|dispose）。 */
export function createDesktopTool(deps: BatchToolDeps): ToolDefinition {
	const settings = () => readDesktopConfig(deps.stateDir);
	return {
		name: "desktop",
		label: "Remote desktop",
		description: "Operate a remote desktop session (screenshot/input/preview). Input actions require approval. All sessions isolated per subject. Zero GUI processes on the Pi (adapter is remote).",
		promptGuidelines: ["远程桌面操作；输入动作需审批；桌面服务运行在远端——Pi 零 GUI 进程。"],
		parameters: {
			type: "object",
			properties: {
				op: { type: "string", description: "status | screenshot | input | preview_open | preview_close | dispose" },
				windowId: { type: "string" },
				action: { type: "string", description: "input: click | type | key | scroll" },
				payload: { type: "string", description: "input 参数" },
				target: { type: "string", description: "preview_open 目标" },
				previewId: { type: "string" },
			},
			required: ["op"],
			additionalProperties: false,
		},
		async execute(_id, rawInput, signal) {
			const input = (rawInput ?? {}) as Record<string, unknown>;
			const op = typeof input.op === "string" ? input.op : "";
			const config = settings();
			const readiness = desktopReadiness(config);
			if (!readiness.ready) return { content: [{ type: "text", text: `桌面不可用：${readiness.reason}` }], details: undefined };
			// adapter 在 execute 内构造（allowedWindows 从 config 传入——fail-closed 清单）。
			const adapter: DesktopAdapter = new ControlledDesktopAdapter({ allowedWindows: config.allowedWindows });
			const effect = op === "input" ? "write" as const : "read" as const;
			return await managed(deps, {
				toolName: "desktop", verb: op || "unknown", effect,
				args: { op, ...(typeof input.windowId === "string" ? { windowId: input.windowId } : {}) },
				signal, needsApproval: op === "input",
				actual: async () => {
					const session = await adapter.connect("desktop-session");
					switch (op) {
						case "status": {
							const probe = await adapter.probe();
							const windows = await session.listAuthorizedWindows();
							return `桌面连接：${probe.available ? "正常" : "断开"}；授权窗口 ${windows.length} 个：${windows.map((w) => w.title).join("、") || "（无）"}`;
						}
						case "screenshot": {
							const windowId = typeof input.windowId === "string" ? input.windowId : "win-0";
							const shot = await session.screenshot(windowId);
							const stored = deps.results.store({ callId: `desktop-${Date.now()}`, scopeRef: scopeRefOf(deps.stateDir, [deps.scope.botId, deps.scope.subject, deps.scope.entry, deps.scope.chatKey, deps.scope.taskId]), content: shot.bytes });
							return stored.ok && stored.artifactId ? `截图已保存为产物 ${stored.artifactId.slice(0, 24)}…（${shot.bytes.byteLength}B）。` : `截图完成（${shot.bytes.byteLength}B）。`;
						}
						case "input": {
							const windowId = typeof input.windowId === "string" ? input.windowId : "";
							const action = typeof input.action === "string" ? input.action as "click" | "type" | "key" | "scroll" : "click";
							const payload = typeof input.payload === "string" ? input.payload : undefined;
							await session.input(windowId, action, payload);
							return `已执行输入 ${action} 到 ${windowId}。`;
						}
						case "preview_open": {
							const target = typeof input.target === "string" ? input.target : "";
							const preview = await session.openPreview(target);
							return `预览已打开：${preview.previewId}。`;
						}
						case "preview_close": {
							const previewId = typeof input.previewId === "string" ? input.previewId : "";
							await session.closePreview(previewId);
							return `预览 ${previewId} 已关闭。`;
						}
						case "dispose": {
							await session.dispose();
							return "桌面会话已停止（dispose）。";
						}
						default:
							return "参数无效：op 需要 status | screenshot | input | preview_open | preview_close | dispose。";
					}
				},
			});
		},
	};
}

/** 进程级 per-provider 媒体并发计数（强制 maxConcurrentPerProvider）。 */
const mediaInFlightByProvider = new Map<string, number>();

/** 进程级 per-chat 最近媒体产物表（供 edit_image `media:<文件名>` 与 `latest` 连续精修校验归属；有界防泄漏）。 */
const MAX_RECENT_MEDIA_CHATS = 256;
const MAX_RECENT_MEDIA_PER_CHAT = 16;
const recentMediaByChat = new Map<string, Array<{ filename: string; path: string; mime: string; createdAt: number }>>();

function recentMediaKey(stateDir: string, chatKey: string): string {
	return `${stateDir}\0${chatKey}`;
}

function recordRecentMedia(stateDir: string, chatKey: string, artifactPath: string): string {
	const filename = path.basename(artifactPath);
	const mime = mimeFromArtifactPath(artifactPath);
	const key = recentMediaKey(stateDir, chatKey);
	let list = recentMediaByChat.get(key);
	if (!list) {
		while (recentMediaByChat.size >= MAX_RECENT_MEDIA_CHATS) {
			const oldest = recentMediaByChat.keys().next().value;
			if (!oldest) break;
			recentMediaByChat.delete(oldest);
		}
		list = [];
		recentMediaByChat.set(key, list);
	}
	const filtered = list.filter((item) => item.filename !== filename);
	filtered.push({ filename, path: artifactPath, mime, createdAt: Date.now() });
	if (filtered.length > MAX_RECENT_MEDIA_PER_CHAT) filtered.splice(0, filtered.length - MAX_RECENT_MEDIA_PER_CHAT);
	recentMediaByChat.set(key, filtered);
	return filename;
}

/**
 * 宿主受控原图解析（edit_image）：仅接受 latest / att:<uuid> / media:<文件名>，
 * 严禁模型传入任意本地路径或 URL，防止提示词注入越权读盘外泄与跨会话串图。
 */
function resolveEditSourceImage(
	deps: BatchToolDeps,
	rawSource: string,
): { ok: true; filePath: string; mime: string; ref: string } | { ok: false; reason: string } {
	const ref = rawSource.trim() || "latest";
	const chatList = recentMediaByChat.get(recentMediaKey(deps.stateDir, deps.scope.chatKey)) ?? [];
	const resolveAtt = (id?: string): { ok: true; filePath: string; mime: string; ref: string; ts: number } | { ok: false; reason: string } => {
		const att = deps.resolveAttachmentImage?.(deps.scope.chatKey, id);
		if (!att) {
			return { ok: false, reason: id ? `未找到原图 att:${id}（可能已过期被清理或不属于当前会话，请重新发送图片）。` : "未找到当前会话的上传图片。" };
		}
		const confined = confineAttachmentImage(deps.stateDir, att.id, att.file);
		if (!confined.ok) return { ok: false, reason: `REJECTED: ${confined.reason}` };
		let ts = att.updatedAt ?? 0;
		if (!ts) {
			try { ts = fs.statSync(confined.realPath).mtimeMs; } catch { ts = 0; }
		}
		return { ok: true, filePath: confined.realPath, mime: att.mime, ref: `att:${att.id}`, ts };
	};
	const resolveMediaItem = (filename: string): { ok: true; filePath: string; mime: string; ref: string; ts: number } | { ok: false; reason: string } => {
		if (!filename || filename !== path.basename(filename) || filename.includes("/") || filename.includes("\\") || filename.includes("..")) {
			return { ok: false, reason: "REJECTED: media 引用文件名非法。" };
		}
		const owned = chatList.find((item) => item.filename === filename);
		if (!owned) return { ok: false, reason: `REJECTED: media:${filename} 不属于当前会话或已失效。` };
		const confined = confineMediaArtifact(deps.stateDir, owned.path);
		if (!confined.ok) return { ok: false, reason: `REJECTED: ${confined.reason}` };
		return { ok: true, filePath: confined.realPath, mime: owned.mime, ref: `media:${filename}`, ts: owned.createdAt };
	};

	if (ref === "latest") {
		const attRes = resolveAtt();
		const lastMedia = chatList.at(-1);
		const mediaRes = lastMedia ? resolveMediaItem(lastMedia.filename) : undefined;
		if (attRes.ok && mediaRes?.ok) {
			return mediaRes.ts > attRes.ts
				? { ok: true, filePath: mediaRes.filePath, mime: mediaRes.mime, ref: mediaRes.ref }
				: { ok: true, filePath: attRes.filePath, mime: attRes.mime, ref: attRes.ref };
		}
		if (attRes.ok) return { ok: true, filePath: attRes.filePath, mime: attRes.mime, ref: attRes.ref };
		if (mediaRes?.ok) return { ok: true, filePath: mediaRes.filePath, mime: mediaRes.mime, ref: mediaRes.ref };
		return { ok: false, reason: "未找到可编辑的图片（请先发送一张图片，或先生成一张图片；上传图片保留 15 分钟）。" };
	}
	if (ref.startsWith("att:")) {
		const id = ref.slice(4);
		if (!/^[a-f\d-]{36}$/.test(id)) return { ok: false, reason: "REJECTED: att 引用 ID 格式非法。" };
		const res = resolveAtt(id);
		return res.ok ? { ok: true, filePath: res.filePath, mime: res.mime, ref: res.ref } : res;
	}
	if (ref.startsWith("media:")) {
		const res = resolveMediaItem(ref.slice(6));
		return res.ok ? { ok: true, filePath: res.filePath, mime: res.mime, ref: res.ref } : res;
	}
	return { ok: false, reason: "REJECTED: sourceImage 仅支持 \"latest\"、\"att:<id>\" 或 \"media:<文件名>\"（禁止传入任意文件路径或 URL）。" };
}

/** media 工具（op 联合：analyze_image|analyze_video|transcribe|speak|generate_image|edit_image|generate_video|deliver）。 */
export function createMediaTool(deps: BatchToolDeps): ToolDefinition {
	const providers = deps.mediaProviders ?? defaultMediaProviders(deps.stateDir);
	const settings = () => deps.readMediaSettings?.() ?? readMediaConfig(deps.stateDir);
	return {
		name: "media",
		label: "Media (vision/voice/generation/edit)",
		description: "Generate or edit images (replace background / 换背景 / 修图 / 图片编辑), analyze images/videos, transcribe, TTS, generate videos via configured provider. Generation and editing run within daily/cost quotas and automatically deliver the resulting image back to the current chat when the channel supports media. Deliver re-sends a previous artifact to the authorized chat.",
		promptGuidelines: [
			"生成与编辑类动作受额度管控（日次数+单次费用上限）；投递走企微 sendMedia，目标由宿主映射、模型不可指定任意目标。",
			"图片换背景/修图务必使用 op=\"edit_image\"（禁止用 generate_image 重画冒充原图）；prompt 需明确要求严格保持原图前景主体（人物五官/姿势/服装或商品外观/文字/比例）不变，仅替换背景并自然匹配光线、透视、景深与阴影。",
			"sourceImage 仅接受 latest、att:<id>（用户上传原图）或 media:<文件名>（本会话刚生成/编辑的图）；多轮精修时基于原图重换用 att:<id>，基于上一张成图微调用 media:<文件名>。",
		],
		parameters: {
			type: "object",
			properties: {
				op: { type: "string", description: "analyze_image | analyze_video | transcribe | speak | generate_image | edit_image | generate_video | deliver" },
				prompt: { type: "string", description: "生成/编辑/换背景/分析指令" },
				sourceImage: { type: "string", description: "edit_image: 原图引用（缺省 latest；或 att:<id> / media:<文件名>；禁止任意路径）" },
				size: { type: "string", description: "generate_image/edit_image: 可选输出尺寸（如 auto、1024x1024）" },
				background: { type: "string", description: "edit_image: 可选背景模式（auto | transparent | opaque）" },
				artifactPath: { type: "string", description: "deliver/analyze: 产物文件路径" },
				targetChatid: { type: "string", description: "deliver: 授权目标 chatid（宿主映射——模型不可指定任意目标）" },
			},
			required: ["op"],
			additionalProperties: false,
		},
		async execute(_id, rawInput, signal) {
			const input = (rawInput ?? {}) as Record<string, unknown>;
			const op = typeof input.op === "string" ? input.op : "";
			const config = settings();
			const readiness = mediaReadiness(config, providers);
			if (!readiness.ready) return { content: [{ type: "text", text: `媒体不可用：${readiness.reason}` }], details: undefined };
			// 审批策略（多模型自适应切换 2026-12）：generate_image / edit_image 额度内免审批（media.generateApproval
			// = true 时改回逐次审批卡）；speak/generate_video 维持逐次审批（不可逆费用动作）。
			const approvalOps = new Set(["speak", "generate_video", ...(config.generateApproval ? ["generate_image", "edit_image"] : [])]);
			const isGen = op === "speak" || op === "generate_image" || op === "edit_image" || op === "generate_video";
			const effect = isGen || op === "deliver" ? "write" as const : "read" as const;
			const sourceImageRaw = typeof input.sourceImage === "string" ? input.sourceImage.trim() : "";
			return await managed(deps, {
				toolName: "media", verb: op || "unknown", effect,
				args: {
					op,
					...(typeof input.prompt === "string" ? { promptBytes: Buffer.byteLength(input.prompt) } : {}),
					...(sourceImageRaw ? { sourceImage: sourceImageRaw.slice(0, 80) } : {}),
				},
				signal, needsApproval: approvalOps.has(op), // armed-retry（费用动作；generate_image/edit_image 缺省额度内免审批）
				actual: async () => {
					const provider = providers[config.provider];
					if (!provider) return `provider「${config.provider}」不存在。`;
					// deliver 不消耗生成额度、不调用 provider.run；目标由宿主强制映射且产物严格收口到 <stateDir>/tmp/media。
					if (op === "deliver") {
						const artifactPath = typeof input.artifactPath === "string" ? input.artifactPath : "";
						if (!artifactPath) return "参数无效：deliver 需要 artifactPath（位于媒体产物目录内）。";
						if (!deps.mediaTransport) return `REJECTED: 投递通道未接入（终端形态无企微通道）——产物在本地 ${artifactPath}。`;
						const resolvedTarget = deps.mediaTransport.resolveTarget(deps.scope.chatKey);
						if (!resolvedTarget) return "REJECTED: 无法映射当前会话投递目标（模型不可指定任意目标）。";
						const requestedTarget = typeof input.targetChatid === "string" ? input.targetChatid.trim() : "";
						if (requestedTarget && requestedTarget !== resolvedTarget) {
							return "REJECTED: targetChatid 与当前会话宿主映射目标不匹配——模型不可指定任意目标。";
						}
						const confined = confineMediaArtifact(deps.stateDir, artifactPath);
						if (!confined.ok) return `REJECTED: ${confined.reason}`;
						const delivery = await deliverMedia({
							stateDir: deps.stateDir,
							artifactPath: confined.realPath,
							targetChatid: resolvedTarget,
							providerId: provider.id,
							maxUploadBytes: config.maxUploadBytes,
							guard: deps.deliveryGuard ?? (() => true),
							sendMedia: deps.mediaTransport.sendMedia,
							uploadMedia: (buffer, mediaType, filename) => deps.mediaTransport!.uploadMedia(buffer, mediaType, filename),
						});
						return delivery.text;
					}
					const actionKind: MediaActionKind | undefined = op === "speak" ? "tts"
						: op === "analyze_image" ? "analyze_image"
							: op === "analyze_video" ? "analyze_video"
								: op === "transcribe" ? "transcribe"
									: op === "generate_image" ? "generate_image"
										: op === "edit_image" ? "edit_image"
											: op === "generate_video" ? "generate_video"
												: undefined;
					if (!actionKind) return `参数无效：不支持的 op「${op}」。`;
					if (!provider.capabilities.includes(actionKind)) {
						return `REJECTED: 当前媒体 provider「${provider.id}」不支持 ${actionKind}（支持：${provider.capabilities.join("、")}）。`;
					}
					const sizeRaw = typeof input.size === "string" ? input.size.trim() : "";
					if (sizeRaw && sizeRaw !== "auto" && !/^\d{2,4}x\d{2,4}$/.test(sizeRaw)) {
						return "参数无效：size 应为 \"auto\" 或 \"<宽>x<高>\"（如 1024x1024）。";
					}
					const bgRaw = typeof input.background === "string" ? input.background.trim() : "";
					if (bgRaw && bgRaw !== "auto" && bgRaw !== "transparent" && bgRaw !== "opaque") {
						return "参数无效：background 仅支持 auto | transparent | opaque。";
					}
					let editSource: { filePath: string; mime: string; ref: string } | undefined;
					if (actionKind === "edit_image") {
						if (typeof input.prompt !== "string" || !input.prompt.trim()) {
							return "参数无效：edit_image 需要 prompt 描述编辑或换背景要求。";
						}
						const resolved = resolveEditSourceImage(deps, sourceImageRaw);
						if (!resolved.ok) return resolved.reason;
						editSource = resolved;
					}
					// 额度检查（日计数 + 费用上限）。
					const dateKey = new Date().toISOString().slice(0, 10);
					const todayCount = readDailyUsage(deps.stateDir, dateKey);
					if (todayCount >= config.maxActionsPerDay) return `REJECTED: quota_exceeded——当日动作数 ${todayCount} 已达上限 ${config.maxActionsPerDay}。`;
					const action = {
						kind: actionKind,
						prompt: typeof input.prompt === "string" ? input.prompt : undefined,
						inputArtifactId: typeof input.artifactPath === "string" ? input.artifactPath : undefined,
						...(editSource ? { inputPath: editSource.filePath, inputMime: editSource.mime } : {}),
						...(sizeRaw ? { size: sizeRaw } : {}),
						...(bgRaw ? { background: bgRaw as "auto" | "transparent" | "opaque" } : {}),
					};
					const cost = provider.estimatedCostUsd(action);
					if (cost > config.maxCostPerActionUsd) return `REJECTED: cost_cap_exceeded——预估费用 $${cost.toFixed(2)} 超过单次上限 $${config.maxCostPerActionUsd.toFixed(2)}（不降级其他 provider）。`;
					// 并发限流（maxConcurrentPerProvider）。
					const active = mediaInFlightByProvider.get(provider.id) ?? 0;
					if (active >= config.maxConcurrentPerProvider) {
						return `REJECTED: busy——provider「${provider.id}」并发已达上限 ${config.maxConcurrentPerProvider}，请稍后重试。`;
					}
					mediaInFlightByProvider.set(provider.id, active + 1);
					let outcome;
					try {
						const runSignal = signal
							? AbortSignal.any([signal, AbortSignal.timeout(config.timeoutMs)])
							: AbortSignal.timeout(config.timeoutMs);
						outcome = await provider.run(action, { signal: runSignal, timeoutMs: config.timeoutMs });
					} finally {
						const left = (mediaInFlightByProvider.get(provider.id) ?? 1) - 1;
						if (left <= 0) mediaInFlightByProvider.delete(provider.id);
						else mediaInFlightByProvider.set(provider.id, left);
					}
					if (outcome.ok || outcome.costUsd > 0) incrementDailyUsage(deps.stateDir, dateKey);
					if (!outcome.ok) throw new Error(outcome.text);
					// 记录本会话生成/编辑产物（供多轮连续 edit_image `media:<文件名>` 引用）。
					let resultText = outcome.text;
					if ((actionKind === "generate_image" || actionKind === "edit_image") && outcome.artifactPath) {
						const mediaFile = recordRecentMedia(deps.stateDir, deps.scope.chatKey, outcome.artifactPath);
						resultText = `${outcome.text}（ref=media:${mediaFile}）`;
					}
					// generate_image / edit_image 成功后自动投递当前聊天（目标宿主映射，模型不可指定任意目标）；
					// 投递失败不否定生成（执行终态与投递终态独立）。
					if (isGen && outcome.artifactPath && deps.mediaTransport) {
						const target = deps.mediaTransport.resolveTarget(deps.scope.chatKey);
						if (target) {
							const delivery = await deliverMedia({
								stateDir: deps.stateDir,
								artifactPath: outcome.artifactPath,
								targetChatid: target,
								providerId: provider.id,
								maxUploadBytes: config.maxUploadBytes,
								guard: deps.deliveryGuard ?? (() => true),
								sendMedia: deps.mediaTransport.sendMedia,
								uploadMedia: (buffer, mediaType, filename) => deps.mediaTransport!.uploadMedia(buffer, mediaType, filename),
							});
							// delivery.text 自带结论前缀（已投递/投递失败/投递被拒/REJECTED）——不再叠「投递失败：」。
							return `${resultText}\n${delivery.text}`;
						}
					}
					return resultText;
				},
			});
		},
	};
}

/** connectors 工具（op 联合：list_catalog|list_connections|connect|set_account|revoke|status）。 */
export function createConnectorsTool(deps: BatchToolDeps): ToolDefinition {
	const settings = () => readConnectorsSection(deps.stateDir);
	const scopeRef = scopeRefOf(deps.stateDir, [deps.scope.botId, deps.scope.subject, deps.scope.entry, deps.scope.chatKey, deps.scope.taskId]);
	return {
		name: "connectors",
		label: "Connectors (service catalog + subject grants)",
		description: "Manage connector connections (list catalog, connect, set account, revoke). Each connector is an MCP server with per-subject grants — user A revoke means A's calls are blocked while B is unaffected.",
		promptGuidelines: ["连接器主体授权管理；grantPolicy=user 时需 connect 发起授权；撤销后旧 schema 即失效。"],
		parameters: {
			type: "object",
			properties: {
				op: { type: "string", description: "list_catalog | list_connections | connect | set_account | revoke | status" },
				name: { type: "string", description: "连接器名" },
				accountRef: { type: "string", description: "账户引用（set_account/connect）" },
			},
			required: ["op"],
			additionalProperties: false,
		},
		async execute(_id, rawInput) {
			const input = (rawInput ?? {}) as Record<string, unknown>;
			const op = typeof input.op === "string" ? input.op : "";
			const connectorName = typeof input.name === "string" ? input.name : "";
			const accountRef = typeof input.accountRef === "string" ? input.accountRef : "";
			return await managed(deps, {
				toolName: "connectors", verb: op || "unknown", effect: op === "revoke" || op === "set_account" ? "write" : "read",
				args: { op, ...(connectorName ? { connector: connectorName } : {}) },
				actual: async () => {
					const section = settings();
					switch (op) {
						case "list_catalog": {
							const names = Object.keys(section.servers);
							if (!names.length) return "连接器清单为空（connectors.servers 未配置）。";
							return names.map((name) => `- connectors_${name} · ${section.servers[name]!.auth} · grantPolicy=${section.servers[name]!.grantPolicy}`).join("\n");
						}
						case "connect": {
							if (!connectorName || !section.servers[connectorName]) return `连接器 ${connectorName || "?"} 不在清单中。`;
							if (section.servers[connectorName]!.grantPolicy !== "user") return `连接器 ${connectorName} 的授权策略为 operator——主体不自行发起 connect。`;
							grantSubject(deps.stateDir, connectorName, deps.scope.subject, accountRef || `default:${deps.scope.subject}`, "approval");
							return `已发起连接器 ${connectorName} 授权（subject ${deps.scope.subject.slice(0, 8)}…）。`;
						}
						case "set_account": {
							if (!connectorName || !accountRef) return "参数无效：set_account 需要 name 与 accountRef。";
							grantSubject(deps.stateDir, connectorName, deps.scope.subject, accountRef, "terminal");
							return `已绑定账户 ${accountRef.slice(0, 12)}… → 连接器 ${connectorName}（subject ${deps.scope.subject.slice(0, 8)}…）。`;
						}
						case "revoke": {
							if (!connectorName) return "参数无效：revoke 需要 name。";
							revokeSubject(deps.stateDir, connectorName, deps.scope.subject);
							return `已撤销连接器 ${connectorName} 的主体授权（旧 schema 下一次调用 0 执行——BR-002）。`;
						}
						case "status": {
							if (!connectorName) return "参数无效：status 需要 name。";
							const { granted, accountRef: ref } = subjectHasGrant(deps.stateDir, connectorName, deps.scope.subject);
							return granted ? `连接器 ${connectorName}：已授权（accountRef=${ref?.slice(0, 12)}…）。` : `连接器 ${connectorName}：未授权（scopeRef=${scopeRef.slice(0, 12)}…）。`;
						}
						case "list_connections": {
							const names = Object.keys(section.servers);
							const lines = names.map((name) => {
								const { granted } = subjectHasGrant(deps.stateDir, name, deps.scope.subject);
								return `- connectors_${name} · ${granted ? "已授权" : "未授权"}`;
							});
							return lines.join("\n") || "（无连接器）";
						}
						default:
							return "参数无效：op 需要 list_catalog | list_connections | connect | set_account | revoke | status。";
					}
				},
			});
		},
	};
}
