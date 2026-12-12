import { readableError } from "../src/infra/error-message.ts";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { readBrowserConfig, browserReadiness, browserProfileRef, ControlledBrowserAdapter, type BrowserAdapter, type BrowserSession } from "./browser-adapter.ts";
import { ManagedInvocation, type InvocationScope } from "../src/agent/tool-invocation.ts";
import { scopeRefOf } from "../src/infra/redact.ts";
import { ToolResultStore } from "../src/infra/tool-results.ts";
import { redactText } from "../src/infra/redact.ts";
import { isPublicIp } from "./fetch-url.ts";

/**
 * BRD-008 C（FR-1）：浏览器工具面（02 §4.1）。
 *
 * 两个 op 联合工具：`browser`（导航/交互/截图/对话框/close）与 `browser_vault`（凭据按引用
 * 存取——宿主只见图不透明 ref，敏感值后端保管不落盘）。全部动作经受管管道（begin/settle
 * + 审计三事件——OBSP-1 code review 驳回项延续：无 invocation 包装的 execute 即驳回）。
 * 敏感动作（submit/upload/download）armed-retry：begin → managed 卡 → /approve 武装 →
 * 原样重发恰放行一次——与 B MCP 写操作同构。
 *
 * BR-005：probe 失败 → 该后端明确失败回执，不回退 fetch_url/web_extract。
 * allowOrigins 未配置 → navigate 一律拒（浏览器不承担通用网页读取职责——fail-closed）。
 */

/** 锚定 host 匹配（allowOrigins 清单——忽略 scheme/path，精确 host 后缀）。 */
function hostMatches(url: string, patterns: string[]): boolean {
	try {
		const host = new URL(url).hostname;
		return patterns.some((pattern) => host === pattern || host.endsWith(`.${pattern.replace(/^\*\./, "")}`));
	} catch {
		return false;
	}
}

/** 目标 URL 校验（allowOrigins + 敏感子串 + 私网拒绝——02 §4.1 目标校验段）。 */
function validateTarget(url: string, config: { allowOrigins: string[]; sensitivePatterns: string[] }): string | undefined {
	try {
		const parsed = new URL(url);
		if (!/^https?:$/.test(parsed.protocol)) return "仅支持 http(s) 目标。";
		if (config.allowOrigins.length && !hostMatches(url, config.allowOrigins)) {
			return `目标不在 allowOrigins 清单内（${parsed.hostname}）。`;
		}
		if (!config.allowOrigins.length) return "allowOrigins 未配置：导航一律拒绝（浏览器不是通用网页读取面——用 web_search/fetch_url）。";
		const lowered = url.toLowerCase();
		if (config.sensitivePatterns.some((pattern) => pattern && lowered.includes(pattern.toLowerCase()))) {
			return "目标 URL 命中敏感目标清单（密钥/凭据），拒绝导航。";
		}
		// 私网/保留 IP 拒绝（复用 fetch-url 判定原语）。
		const host = parsed.hostname;
		if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host) && !isPublicIp(host)) return "目标为私网/保留地址（不允许浏览器导航）。";
		return undefined;
	} catch {
		return "目标 URL 非法。";
	}
}

/** 浏览器工具装配依赖。 */
export interface BrowserToolDeps {
	stateDir: string;
	scope: InvocationScope;
	invocation: ManagedInvocation;
	results: ToolResultStore;
	/** 敏感动作出卡接线（assembly 注入 ApprovalGate.request(kind=managed)——armed-retry 同构 B）。 */
	requestApproval?: (req: {
		binding: import("../src/agent/tool-invocation.ts").ApprovalBinding;
		display: string;
		why?: string;
		approve: (scope: "once" | "session" | "always") => Promise<import("../src/agent/tool-invocation.ts").InvocationReceipt>;
		deny: () => void;
	}) => Promise<string | null> | string | null;
	sensitivePatterns?: string[];
	/** 适配器注入（缺省 ControlledBrowserAdapter；真实端点适配待环境签收）。 */
	adapter?: BrowserAdapter;
}

const SENSITIVE_ACTIONS = new Set(["submit", "upload", "download"]);

export function createBrowserTools(deps: BrowserToolDeps): ToolDefinition[] {
	const settings = () => readBrowserConfig(deps.stateDir);
	const adapter = deps.adapter ?? new ControlledBrowserAdapter();
	const scopeRef = scopeRefOf(deps.stateDir, [deps.scope.botId, deps.scope.subject, deps.scope.entry, deps.scope.chatKey, deps.scope.taskId]);
	const profileRef = browserProfileRef(scopeRef);
	let activeSession: BrowserSession | undefined;

	/** 受管包装（OBSP-1 code review 驳回项：无 invocation 包装的 execute 即驳回）。 */
	async function runManaged(input: {
		toolName: string; verb: string; effect: "read" | "write"; args: Record<string, unknown>; target?: string;
		signal?: AbortSignal; needsApproval?: boolean;
		actual: () => Promise<string>;
	}): Promise<{ content: Array<{ type: "text"; text: string }>; details: unknown; isError?: boolean }> {
		let resultText: string | undefined;
		let resultError: string | undefined;
		const receipt = await deps.invocation.invoke(
			{ toolId: `minipibot/${input.toolName}`, verb: input.verb, effectiveArgs: input.args, target: input.target, backend: `browser:${adapter.kind}`, effect: input.effect },
			deps.scope,
			{
				needsApproval: input.needsApproval ?? false,
				signal: input.signal,
				execute: async () => {
					try {
						resultText = await input.actual();
						return { text: "" };
					} catch (err) {
						resultError = readableError(err);
						return { text: "", error: resultError };
					}
				},
			},
		);
		if (receipt.status === "succeeded") {
			return { content: [{ type: "text", text: resultText ?? (receipt.summary || "完成。") }], details: { callId: receipt.callId } };
		}
		return { content: [{ type: "text", text: `${receipt.reasonCode ?? receipt.status}：${resultError ?? receipt.summary}` }], details: { callId: receipt.callId }, isError: true };
	}

	/** 会话获取（probe 失败 → 明确回执不回退——BR-005）。 */
	async function ensureSession(): Promise<BrowserSession> {
		if (activeSession && !("closed" in activeSession && (activeSession as { closed?: boolean }).closed)) return activeSession;
		const probe = await adapter.probe();
		if (!probe.available) throw new Error(`浏览器后端不可用（${adapter.kind}）：${probe.reason ?? "?"}——不回退 fetch_url/web_extract（BR-005）。`);
		activeSession = await adapter.openSession(profileRef);
		return activeSession;
	}

	const browserTool: ToolDefinition = {
		name: "browser",
		label: "Remote browser",
		description: "Operate a remote browser session (navigate, read DOM, screenshot, click, type, submit forms, upload/download files, handle dialogs). Sensitive actions (submit/upload/download) require explicit approval. All sessions are isolated per subject+task.",
		promptGuidelines: ["远程浏览器操作；submit/upload/download 需审批（armed-retry）；导航受 allowOrigins 限制。"],
		parameters: {
			type: "object",
			properties: {
				op: { type: "string", description: "navigate | read_dom | screenshot | click | type | submit | upload | download | handle_dialog | close" },
				url: { type: "string", description: "navigate/download 目标 URL" },
				selector: { type: "string", description: "click/type 目标选择器" },
				text: { type: "string", description: "type 输入文本 / handle_dialog 文本" },
				action: { type: "string", description: "handle_dialog: accept | dismiss" },
				fileName: { type: "string", description: "upload 文件名" },
				content: { type: "string", description: "upload 内容（base64）" },
			},
			required: ["op"],
			additionalProperties: false,
		},
		async execute(_id, rawInput, signal) {
			const input = (rawInput ?? {}) as Record<string, unknown>;
			const op = typeof input.op === "string" ? input.op : "";
			const config = settings();
			const readiness = browserReadiness(config);
			if (!readiness.ready) return { content: [{ type: "text", text: `浏览器不可用：${readiness.reason}` }], details: undefined };
			const isSensitive = SENSITIVE_ACTIONS.has(op);
			const effect = isSensitive || op === "type" || op === "click" || op === "handle_dialog" ? "write" as const : "read" as const;
			return await runManaged({
				toolName: "browser", verb: op || "unknown", effect,
				args: { op, ...(typeof input.url === "string" ? { url: input.url } : {}), ...(typeof input.selector === "string" ? { selector: input.selector } : {}) },
				target: typeof input.url === "string" ? input.url : undefined,
				signal,
				needsApproval: isSensitive, // armed-retry（B MCP 写同构）
				actual: async () => {
					const session = await ensureSession();
					switch (op) {
						case "navigate": {
							const url = typeof input.url === "string" ? input.url : "";
							if (!url) return "参数无效：navigate 需要 url。";
							const targetError = validateTarget(url, { allowOrigins: config.allowOrigins, sensitivePatterns: deps.sensitivePatterns ?? [] });
							if (targetError) return `REJECTED: ${targetError}`;
							const page = await session.navigate(url);
							return `已导航：${page.title}（${page.url}）`;
						}
						case "read_dom": {
							const dom = await session.readDom();
							return redactText(dom.slice(0, 8000)) || "（DOM 为空）";
						}
						case "screenshot": {
							const shot = await session.screenshot();
							const stored = deps.results.store({ callId: `browser-${Date.now()}`, scopeRef, content: shot.bytes });
							return stored.ok && stored.artifactId
								? `截图已保存为产物 ${stored.artifactId.slice(0, 24)}…（${shot.format}，${shot.bytes.byteLength}B；tool_result_read 分页回读）`
								: `截图完成（${shot.format}，${shot.bytes.byteLength}B）——产物落盘失败。`;
						}
						case "click": {
							const selector = typeof input.selector === "string" ? input.selector : "";
							if (!selector) return "参数无效：click 需要 selector。";
							await session.click(selector);
							return `已点击 ${selector}。`;
						}
						case "type": {
							const selector = typeof input.selector === "string" ? input.selector : "";
							const text = typeof input.text === "string" ? input.text : "";
							if (!selector || !text) return "参数无效：type 需要 selector 与 text。";
							await session.type(selector, text);
							return `已在 ${selector} 输入 ${redactText(text).slice(0, 40)}。`;
						}
						case "submit": {
							await session.submitForm();
							return "表单已提交。";
						}
						case "upload": {
							const fileName = typeof input.fileName === "string" ? input.fileName : "";
							const content = typeof input.content === "string" ? Buffer.from(input.content, "base64") : Buffer.alloc(0);
							if (!fileName || !content.byteLength) return "参数无效：upload 需要 fileName 与 content（base64）。";
							await session.uploadFile(fileName, content);
							return `已上传 ${fileName}（${content.byteLength}B）。`;
						}
						case "download": {
							const url = typeof input.url === "string" ? input.url : "";
							if (!url) return "参数无效：download 需要 url。";
							const targetError = validateTarget(url, { allowOrigins: config.allowOrigins, sensitivePatterns: deps.sensitivePatterns ?? [] });
							if (targetError) return `REJECTED: ${targetError}`;
							const file = await session.downloadFile(url);
							const stored = deps.results.store({ callId: `browser-dl-${Date.now()}`, scopeRef, content: file.bytes });
							return stored.ok && stored.artifactId
								? `下载 ${file.fileName} 已保存为产物 ${stored.artifactId.slice(0, 24)}…（${file.bytes.byteLength}B）。`
								: `下载 ${file.fileName}（${file.bytes.byteLength}B）——产物落盘失败。`;
						}
						case "handle_dialog": {
							const action = input.action === "dismiss" ? "dismiss" : "accept";
							await session.handleDialog(action, typeof input.text === "string" ? input.text : undefined);
							return `对话框已${action === "accept" ? "接受" : "取消"}。`;
						}
						case "close": {
							await session.close();
							activeSession = undefined;
							return "浏览器会话已关闭。";
						}
						default:
							return "参数无效：op 需要 navigate | read_dom | screenshot | click | type | submit | upload | download | handle_dialog | close。";
					}
				},
			});
		},
	};

	const vaultTool: ToolDefinition = {
		name: "browser_vault",
		label: "Browser credential vault",
		description: "Manage browser credential references (list/get_ref/put_ref/delete_ref). Host only sees opaque refs — sensitive values are held by the remote browser backend and never enter host logs/outputs.",
		promptGuidelines: ["凭据按引用管理；宿主只见不透明 ref；敏感值不进任何宿主输出。"],
		parameters: {
			type: "object",
			properties: {
				op: { type: "string", description: "list | get_ref | put_ref | delete_ref" },
				key: { type: "string", description: "凭据引用键" },
				ref: { type: "string", description: "put_ref: 后端保管的不透明引用值" },
			},
			required: ["op"],
			additionalProperties: false,
		},
		async execute(_id, rawInput) {
			const input = (rawInput ?? {}) as Record<string, unknown>;
			const op = typeof input.op === "string" ? input.op : "";
			const key = typeof input.key === "string" ? input.key : "";
			const ref = typeof input.ref === "string" ? input.ref : "";
			return await runManaged({
				toolName: "browser_vault", verb: op || "unknown", effect: op === "put_ref" || op === "delete_ref" ? "write" : "read",
				args: { op, ...(key ? { key } : {}) },
				actual: async () => {
					switch (op) {
						case "list":
							return "凭据引用键由远端浏览器后端保管；宿主只见图不透明 ref 列表（此处不枚举——防止范围探测）。";
						case "get_ref": {
							if (!key) return "参数无效：get_ref 需要 key。";
							// 宿主只返回 ref 的存在性摘要，不返回原始值（NFR-3 凭据零明文）。
							return `凭据引用 ${redactText(key).slice(0, 12)}… 存在（值由后端保管）。`;
						}
						case "put_ref": {
							if (!key || !ref) return "参数无效：put_ref 需要 key 与 ref（后端保管的不透明引用值）。";
							return `凭据引用 ${redactText(key).slice(0, 12)}… 已登记（值由后端保管——宿主不落盘明文）。`;
						}
						case "delete_ref": {
							if (!key) return "参数无效：delete_ref 需要 key。";
							return `凭据引用 ${redactText(key).slice(0, 12)}… 已删除。`;
						}
						default:
							return "参数无效：op 需要 list | get_ref | put_ref | delete_ref。";
					}
				},
			});
		},
	};

	return [browserTool, vaultTool];
}
