import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { readDesktopConfig, desktopReadiness, ControlledDesktopAdapter, type DesktopAdapter } from "./desktop-adapter.ts";
import { readMediaConfig, mediaReadiness, readDailyUsage, incrementDailyUsage, defaultMediaProviders, deliverMedia, confineMediaArtifact, type MediaConfig, type MediaProvider, type MediaActionKind } from "./media.ts";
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
					return { text: "", error: (err as Error).message };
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

/** media 工具（op 联合：analyze_image|analyze_video|transcribe|speak|generate_image|generate_video|deliver）。 */
export function createMediaTool(deps: BatchToolDeps): ToolDefinition {
	const providers = deps.mediaProviders ?? defaultMediaProviders(deps.stateDir);
	const settings = () => deps.readMediaSettings?.() ?? readMediaConfig(deps.stateDir);
	return {
		name: "media",
		label: "Media (vision/voice/generation)",
		description: "Analyze images/videos, transcribe, TTS, generate images/videos (via configured provider). Generation runs within daily/cost quotas; generated images are delivered back to the current chat automatically when the channel supports media. Deliver re-sends a previous artifact to the authorized chat.",
		promptGuidelines: ["生成类动作受额度管控（日次数+单次费用上限）；投递走企微 sendMedia，目标由宿主映射、模型不可指定任意目标。"],
		parameters: {
			type: "object",
			properties: {
				op: { type: "string", description: "analyze_image | analyze_video | transcribe | speak | generate_image | generate_video | deliver" },
				prompt: { type: "string", description: "生成/分析指令" },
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
			// 审批策略（多模型自适应切换 2026-12）：generate_image 额度内免审批（media.generateApproval
			// = true 时改回逐次审批卡）；speak/generate_video 维持逐次审批（不可逆费用动作）。
			const approvalOps = new Set(["speak", "generate_video", ...(config.generateApproval ? ["generate_image"] : [])]);
			const isGen = op === "speak" || op === "generate_image" || op === "generate_video";
			const effect = isGen || op === "deliver" ? "write" as const : "read" as const;
			return await managed(deps, {
				toolName: "media", verb: op || "unknown", effect,
				args: { op, ...(typeof input.prompt === "string" ? { promptBytes: Buffer.byteLength(input.prompt) } : {}) },
				signal, needsApproval: approvalOps.has(op), // armed-retry（费用动作；generate_image 缺省额度内免审批）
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
					const actionKind = op === "speak" ? "tts" : op === "analyze_image" ? "analyze_image" : op === "analyze_video" ? "analyze_video" : op === "transcribe" ? "transcribe" : op === "generate_image" ? "generate_image" : op === "generate_video" ? "generate_video" : undefined;
					if (!actionKind) return `参数无效：不支持的 op「${op}」。`;
					// 额度检查（日计数 + 费用上限）。
					const dateKey = new Date().toISOString().slice(0, 10);
					const todayCount = readDailyUsage(deps.stateDir, dateKey);
					if (todayCount >= config.maxActionsPerDay) return `REJECTED: quota_exceeded——当日动作数 ${todayCount} 已达上限 ${config.maxActionsPerDay}。`;
					const action = { kind: actionKind as MediaActionKind, prompt: typeof input.prompt === "string" ? input.prompt : undefined, inputArtifactId: typeof input.artifactPath === "string" ? input.artifactPath : undefined };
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
					// generate_image 成功后自动投递当前聊天（目标宿主映射，模型不可指定任意目标）；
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
							return `${outcome.text}\n${delivery.text}`;
						}
					}
					return outcome.text;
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
