import type { PiCodingAgentDeps } from "./coding-agent.ts";
import { runManagedVerification } from "./coding-delivery.ts";
import { refreshVerification, resolveVerifyChecks, type VerifyCheckSpec, type VerifyReport } from "./project-verify.ts";
import { renderDeliveryReport } from "./delivery-report.ts";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { ToolResultStore } from "../infra/tool-results.ts";
import { sessionHistorySearch } from "./session-history.ts";
import type { SkillCatalog, SkillCatalogScope } from "./skill-catalog.ts";
import type { TaskInteractionStore } from "./task-interaction.ts";
import type { ManagedInvocation, InvocationScope, ActionPlan } from "../agent/tool-invocation.ts";

/**
 * BRD-008 A：宿主受管工具集合（§4.5/4.6/4.7 模型侧入口）。
 *
 * - 全部工具只在有权会话注入（chatToolsFor 单点；群聊/普通单聊零工具不变）。
 * - session_search / skill_view / tool_result_read / cronjob_manage 缺省 deferred（P2 低频宽化：
 *   发现后同会话可用）；其余缺省 direct。
 * - skill_manage 走受管调用收口（invoke）：申请/决定/开始三处审计持久确认后才出卡，
 *   显式 ID 批准后执行；无人审通道回 approval_unavailable 且 0 写入。
 * - 参数 schema 为纯 JSON Schema（TypeBox 兼容投影，与既有工具同款结构 cast）。
 */

const JSON_SCHEMA = { type: "object", properties: {}, additionalProperties: true } as never;

function paramSchema(properties: Record<string, unknown>, required: string[]): never {
	// SAFETY: 纯 JSON Schema 对象（TypeBox 兼容投影），SDK 工具适配器按原样校验。
	return { type: "object", properties, required, additionalProperties: false } as never;
}

/** 受管调用依赖（skill_manage 等需审工具共用）。 */
export interface ManagedToolDeps {
	invocation: ManagedInvocation;
	scope: InvocationScope;
	/** 当前主体作用域摘要（产物回读授权比对）。 */
	scopeRef: string;
}

/** 执行宿主预配置检查。工具参数只能控制回读和显示范围。 */
export function createProjectVerifyTool(deps: Pick<PiCodingAgentDeps, "config" | "workspace" | "bashGate" | "authorize"> & {
	coding: NonNullable<ReturnType<NonNullable<PiCodingAgentDeps["coding"]>>>;
	approvedChecksFor?: (root: string) => readonly VerifyCheckSpec[] | undefined;
}): ToolDefinition {
	let last: VerifyReport | undefined;
	return {
		name: "project_verify",
		label: "Run configured project verification",
		description: "Run configured checks in the current workspace or re-read matching evidence. Cannot supply commands; scope only filters displayed results.",
		parameters: paramSchema({
			scope: { type: "string", description: "Optional label to filter displayed evidence" },
			rerun: { type: "boolean", description: "Run configured checks (default true); false re-reads previous evidence" },
		}, []),
		async execute(_callId, params, signal) {
			const input = params as { scope?: string; rerun?: boolean };
			return deps.workspace.run(async (root) => {
				if (deps.authorize?.() === false || signal?.aborted) {
					return { content: [{ type: "text" as const, text: "验证已取消或会话权限已变化。" }], details: undefined, isError: true };
				}
				const resolved = resolveVerifyChecks({ config: deps.config, workspaceRoot: root, approvedChecks: deps.approvedChecksFor?.(root) });
				if (input.rerun !== false) {
					last = await runManagedVerification(deps.config, deps.coding, {
						workspaceRoot: root, checks: resolved.checks, source: resolved.source,
						gate: deps.bashGate, authorize: deps.authorize, chatKey: deps.coding.scope.chatKey, signal,
					}, resolved);
				}
				if (!last || last.workspaceRoot !== root || last.setDigest !== resolved.setDigest) {
					return { content: [{ type: "text" as const, text: "当前工作区和配置没有可回读的验证结果，请重新验证。" }], details: undefined };
				}
				const report = await refreshVerification(last);
				const visible = input.scope ? { ...report, checks: report.checks.filter((check) => check.scope === input.scope) } : report;
				const text = renderDeliveryReport({
					sessionStatus: "ok", acceptance: report.acceptance, workspaceRoot: root, verify: visible,
				});
				const filter = input.scope ? `
范围筛选：显示 ${visible.checks.length} / ${report.checks.length} 项，验收依据为全部检查` : "";
				return {
					content: [{ type: "text" as const, text: text + filter }],
					details: { callId: report.callId, acceptance: report.acceptance },
					isError: ["verification_failed", "blocked", "cancelled", "timed_out"].includes(report.acceptance),
				};
			});
		},
	};
}

/** session_search（FR-6/AC-6）：本入口、本 Bot、本主体的历史检索（deferred）。 */
export function createSessionSearchTool(deps: { stateDir: string; chatKey: string }): ToolDefinition {
	return {
		name: "session_search",
		label: "Search chat history",
		description: "Search this chat's own persisted history (this entry, this bot, this subject only). Returns matched snippets with a continuation cursor; other users/bots are never readable.",
		promptGuidelines: ["仅在需要回忆本会话历史时使用；查询词要具体；命中为空时如实告知。"],
		parameters: paramSchema({
			query: { type: "string", description: "1~200 chars" },
			sessionId: { type: "string", description: "optional transcript file id" },
			cursor: { type: "string", description: "continuation cursor" },
			limit: { type: "number", description: "1..20 (default 10)" },
		}, ["query"]),
		execute: async (_callId, params) => {
			const input = params as { query?: unknown; sessionId?: unknown; cursor?: unknown; limit?: unknown };
			const page = sessionHistorySearch({
				stateDir: deps.stateDir,
				chatKey: deps.chatKey,
				query: typeof input.query === "string" ? input.query : "",
				sessionId: typeof input.sessionId === "string" ? input.sessionId : undefined,
				cursor: typeof input.cursor === "string" ? input.cursor : null,
				limit: typeof input.limit === "number" ? input.limit : undefined,
			});
			if (!page.ok) {
				const reasonText = page.reason === "invalid_input" ? "查询词为空（需 1~200 字符）" : page.reason === "cursor_expired" ? "分页游标已失效（会话轮转或已变化），请重新搜索" : page.reason === "invalid_session" ? "sessionId 不属于本会话目录" : "读取失败";
				return { content: [{ type: "text" as const, text: `查询失败：${reasonText}` }], details: undefined };
			}
			const hits = page.hits ?? [];
			const body = hits.length
				? hits.map((hit) => `- [${hit.sessionId}] ${hit.role}: ${hit.snippet.replaceAll("\n", " ")}`).join("\n")
				: "没有命中。";
			const next = page.nextCursor ? "\n（继续翻页：带上返回的 cursor 再次调用）" : "";
			return { content: [{ type: "text" as const, text: `${body}${next}` }], details: { hits: hits.length, skippedLines: page.skippedLines } };
		},
	};
}

import type { SkillAuthorizationIssue } from "./skill-script-trust.ts";

/** skills_list / skill_view（FR-5/AC-5）：本地技能来源发现与预览。 */
export function createSkillViewTools(deps: { catalog: SkillCatalog; scope: SkillCatalogScope; deferredView?: boolean; solidified?: (name: string) => boolean; solidifiedIssue?: (name: string) => SkillAuthorizationIssue | undefined }): ToolDefinition[] {
	const listTool: ToolDefinition = {
		name: "skills_list",
		label: "List skills",
		description: "List operator-configured local skill sources, installed skills and verified versions (with fingerprints). Query narrows by name; results are paged.",
		promptGuidelines: ["需要了解可用技能时使用；安装/修改类操作用 skill_manage 并等待用户确认。"],
		parameters: paramSchema({
			query: { type: "string" },
			sourceId: { type: "string" },
			cursor: { type: "string" },
		}, []),
		execute: async (_callId, params) => {
			const input = params as { query?: unknown; sourceId?: unknown; cursor?: unknown };
			const page = await deps.catalog.list(deps.scope, {
				query: typeof input.query === "string" ? input.query : undefined,
				sourceId: typeof input.sourceId === "string" ? input.sourceId : undefined,
				cursor: typeof input.cursor === "string" ? Number(input.cursor) : undefined,
			});
			if (!page.ok) return { content: [{ type: "text" as const, text: "列举失败。" }], details: undefined };
			const entries = page.entries ?? [];
			// 授权状态如实呈现（2026-12-22 实发：middleware-a2a 已固化却显示「未有获准版本」，
			// 模型据此误判免审批通道不可用而绕路）：版本库启用 > 固化免审批 > 均无。
			const body = entries.length
				? entries.map((entry) => {
					const issue = entry.activeVersion || deps.solidified?.(entry.name) ? null : deps.solidifiedIssue?.(entry.name);
					const auth = entry.activeVersion ? ` · 版本 ${entry.activeVersion.slice(0, 8)}`
						: deps.solidified?.(entry.name) ? " · 已固化（免审批执行）"
							: issue === "package-drift" ? " · 已固化但整包指纹漂移（需 /skill solidify --refresh）"
								: issue === "entry-drift" ? " · 已固化但入口哈希漂移（需 /skill solidify 重新确认）"
									: " · 未有获准版本";
					return `- ${entry.name}（来源 ${entry.sourceId}${auth}${entry.fingerprint ? ` · 指纹 ${entry.fingerprint.slice(0, 8)}` : ""}）`;
				}).join("\n")
				: "没有可见技能。";
			const next = page.nextCursor ? `\n（下一页 cursor=${page.nextCursor}）` : "";
			return { content: [{ type: "text" as const, text: `${body}${next}` }], details: undefined };
		},
	};
	const viewTool: ToolDefinition = {
		name: "skill_view",
		label: "View skill",
		description: "Preview a skill's authorized body and companion files (8 KiB pages). Archived versions stay readable without execution rights.",
		// skill_view 只注入 createChatResource 的会话（tools 非空 → SHELL_OUTPUT_REPORT_RULE 恒在场），
		// 「回复只给摘要、不粘贴 Markdown 原文」由宿主该段统一承载，此处不重复声明。
		promptGuidelines: ["读取技能正文/配套文件用本工具；归档版本只读、不可执行。"],
		parameters: paramSchema({
			sourceId: { type: "string" },
			name: { type: "string", description: "skill name" },
			version: { type: "string", description: "authorized historical version" },
			file: { type: "string", description: "companion file relative path" },
			cursor: { type: "string" },
		}, ["name"]),
		execute: async (_callId, params) => {
			const input = params as { sourceId?: unknown; name?: unknown; version?: unknown; file?: unknown; cursor?: unknown };
			const result = await deps.catalog.view(deps.scope, {
				sourceId: typeof input.sourceId === "string" ? input.sourceId : undefined,
				name: typeof input.name === "string" ? input.name : "",
				version: typeof input.version === "string" ? input.version : undefined,
				file: typeof input.file === "string" ? input.file : undefined,
				cursor: typeof input.cursor === "string" ? Number(input.cursor) : undefined,
			});
			if (!result.ok) {
				return { content: [{ type: "text" as const, text: `无法读取：${result.reason === "not_found" ? "技能或来源不存在/不可见" : result.reason === "invalid_input" ? "名称非法" : "读取失败"}` }], details: undefined };
			}
			const header = `${result.archived ? "（已归档版本——只读，不可运行）\n" : ""}${result.fingerprint ? `SHA-256 ${result.fingerprint}${result.version ? ` · 版本 ${result.version}` : ""}\n` : ""}`;
			const next = result.nextCursor ? `\n…（下一页 cursor=${result.nextCursor}）` : "";
			return {
				content: [{ type: "text" as const, text: `${header}${result.content}${next}` }],
				details: { fingerprint: result.fingerprint, version: result.version },
			};
		},
	};
	return [listTool, viewTool];
}

/** skill_manage（FR-5/AC-5）：install/update/archive/rollback —— 受管调用收口（审批后执行）。 */
export function createSkillManageTool(deps: ManagedToolDeps & {
	catalog: SkillCatalog;
	skillScope: SkillCatalogScope;
	/** 无人审通道（终端模型）时返回拒绝。 */
	hasApprovalChannel: boolean;
}): ToolDefinition {
	return {
		name: "skill_manage",
		label: "Manage skill",
		description: "Request a skill change (install/update/archive/rollback). Requires explicit user approval with the approval ID; without an approval channel the request is refused with zero writes.",
		promptGuidelines: ["变更类操作必须等待用户确认；无人审通道时不要重试，把宿主续办入口告诉用户。"],
		parameters: paramSchema({
			op: { type: "string", description: "install | update | archive | rollback" },
			sourceId: { type: "string" },
			name: { type: "string" },
			expectedVersion: { type: "string" },
			candidate: { type: "object", description: "update: {title, summary, draft}" },
			fingerprint: { type: "string" },
		}, ["op", "name"]),
		execute: async (_callId, params) => {
			const input = params as Record<string, unknown>;
			const op = input.op === "install" || input.op === "update" || input.op === "archive" || input.op === "rollback" ? input.op : undefined;
			const name = typeof input.name === "string" ? input.name : "";
			if (!op || !name) return { content: [{ type: "text" as const, text: "参数无效：需要 op（install/update/archive/rollback）与 name。" }], details: undefined };
			// 终端模型无人审通道：可辨识拒绝 + 宿主续办入口（0 写入）。
			if (!deps.hasApprovalChannel) {
				return {
					content: [{ type: "text" as const, text: "当前会话没有可用的审批通道，技能变更已被拒绝（未产生任何写入）。" +
						(op === "install" ? "请由运营者在终端显式执行 /skill install <本地来源>。" : "请由运营者显式使用 /skill（stage/enable/archive/rollback）续办。") }],
					details: undefined,
				};
			}
			if (op === "install" && (typeof input.sourceId !== "string" || typeof input.fingerprint !== "string" || !/^[a-f0-9]{64}$/.test(input.fingerprint))) {
				return { content: [{ type: "text" as const, text: "安装需要 skill_view 返回的来源 ID 与完整包 SHA-256。" }], details: undefined };
			}
			const plan: ActionPlan = {
				toolId: "minipibot/skill_manage",
				verb: op,
				// candidate 进 effectiveArgs（HMAC 绑定覆盖全文；OBSP-1：真实执行段需 candidate 才能落地 update）。
				effectiveArgs: { name, sourceId: input.sourceId ?? null, expectedVersion: input.expectedVersion ?? null, fingerprint: input.fingerprint ?? null, candidate: input.candidate ?? null },
				target: name,
				backend: "host:skill-catalog",
				effect: "write",
			};
			const receipt = await deps.invocation.invoke(plan, deps.scope, {
				needsApproval: true,
				why: op === "install"
					? `安装技能 ${name}，来源 ${input.sourceId}，包 SHA-256 ${input.fingerprint}`
					: `技能${op === "update" ? "版本调整" : op === "archive" ? "归档" : "回退"}：${name}`,
				allowedScopes: ["once"],
			});
			if (receipt.status === "rejected" && receipt.reasonCode === "pending_approval") {
				return { content: [{ type: "text" as const, text: `${receipt.summary}\n审批 ID：${receipt.approvalId}（用户显式 /approve ${receipt.approvalId} 后执行；裸 /approve 不结算）。` }], details: { callId: receipt.callId } };
			}
			return { content: [{ type: "text" as const, text: receipt.summary }], details: { callId: receipt.callId, status: receipt.status } };
		},
	};
}

/** clarify + todo_list（FR-7/AC-7）。 */
export function createInteractionTools(deps: { interactions: TaskInteractionStore; chatKey: string; taskContext?: string }): ToolDefinition[] {
	const clarify: ToolDefinition = {
		name: "clarify",
		label: "Ask clarifying question",
		description: "Ask the user a clarifying question with optional choices. Returns a clarification ID; the answer arrives in a bound follow-up turn (/clarify reply). Do not guess when key input is missing.",
		promptGuidelines: ["缺少必要输入时先澄清（最多 8 个候选项）；等待答复期间不要重复提问。"],
		parameters: paramSchema({
			question: { type: "string", description: "max 2000 chars" },
			choices: { type: "array", items: { type: "string" }, description: "up to 8 options" },
			taskId: { type: "string" },
		}, ["question"]),
		execute: async (_callId, params) => {
			const input = params as { question?: unknown; choices?: unknown; taskId?: unknown };
			const reply = deps.interactions.createClarification(deps.chatKey, {
				question: typeof input.question === "string" ? input.question : "",
				choices: Array.isArray(input.choices) ? input.choices.map(String) : undefined,
				taskId: typeof input.taskId === "string" ? input.taskId : undefined,
				taskContext: deps.taskContext,
			});
			if (!reply.ok || !reply.clarification) {
				const reason = reply.reason === "capacity" ? "待处理澄清已达上限" : reply.reason === "store_failed" ? "存储失败" : "参数无效";
				return { content: [{ type: "text" as const, text: `澄清未创建：${reason}。请直接用文字提问。` }], details: undefined };
			}
			const choices = reply.clarification.choices.length ? `\n选项：${reply.clarification.choices.join(" / ")}` : "";
			return { content: [{ type: "text" as const, text: `已向用户发出澄清（ID ${reply.clarification.id.slice(0, 8)}，15 分钟内有效）。${choices}\n用户回复 /clarify reply <ID> <答案> 后，答复会在绑定的续轮送达本轮任务。` }], details: { clarificationId: reply.clarification.id } };
		},
	};
	const todo: ToolDefinition = {
		name: "todo_list",
		label: "Manage task todo list",
		description: "Persistent per-task todo list (max 32 items, 24h retention). op=get|replace|complete; replace/complete need expectedRevision (conflicts return the current revision).",
		promptGuidelines: ["多步任务用它跨轮跟踪进度；并发修订冲突时以返回的当前修订为准重试。"],
		parameters: paramSchema({
			op: { type: "string", description: "get | replace | complete" },
			taskId: { type: "string" },
			expectedRevision: { type: "number" },
			items: { type: "array", items: { type: "object", properties: { id: { type: "string" }, text: { type: "string" }, status: { type: "string" } } } },
		}, ["op", "taskId"]),
		execute: async (_callId, params) => {
			const input = params as { op?: unknown; taskId?: unknown; expectedRevision?: unknown; items?: unknown };
			const taskId = typeof input.taskId === "string" ? input.taskId : "";
			if (!taskId) return { content: [{ type: "text" as const, text: "参数无效：需要 taskId。" }], details: undefined };
			if (input.op === "get") {
				const reply = deps.interactions.getTodo(deps.chatKey, taskId, true);
				if (!reply.ok || !reply.todo) return { content: [{ type: "text" as const, text: "该任务没有 Todo（或已到期）。" }], details: undefined };
				return { content: [{ type: "text" as const, text: `Todo（任务 ${taskId.slice(0, 8)}，修订 ${reply.todo.revision}）：\n${reply.todo.items.map((item) => `- [${item.status === "done" ? "x" : " "}] ${item.id}: ${item.text}`).join("\n")}` }], details: undefined };
			}
			if (input.op === "replace") {
				const items = Array.isArray(input.items) ? (input.items as Array<{ id?: unknown; text?: unknown; status?: unknown }>).map((item) => ({ id: typeof item.id === "string" ? item.id : undefined, text: typeof item.text === "string" ? item.text : "", status: item.status === "done" ? "done" as const : "pending" as const })) : [];
				const reply = deps.interactions.replaceTodo(deps.chatKey, taskId, typeof input.expectedRevision === "number" ? input.expectedRevision : 0, items);
				if (!reply.ok) {
					const reason = reply.reason === "revision_conflict" ? `修订冲突（当前 ${reply.todo?.revision ?? "?"}），请以当前修订重试` : reply.reason === "invalid_input" ? "条目无效（≤32 项、文本 ≤2000 字）" : "存储失败";
					return { content: [{ type: "text" as const, text: `更新失败：${reason}` }], details: undefined };
				}
				return { content: [{ type: "text" as const, text: `Todo 已更新（修订 ${reply.todo!.revision}，${reply.todo!.items.length} 项）。` }], details: undefined };
			}
			if (input.op === "complete") {
				const reply = deps.interactions.completeTodo(deps.chatKey, taskId, typeof input.expectedRevision === "number" ? input.expectedRevision : -1);
				if (!reply.ok) {
					const reason = reply.reason === "revision_conflict" ? `修订冲突（当前 ${reply.todo?.revision ?? "?"}）` : reply.reason === "not_found" ? "任务不存在" : "存储失败";
					return { content: [{ type: "text" as const, text: `结清失败：${reason}` }], details: undefined };
				}
				return { content: [{ type: "text" as const, text: "任务已结清（完成快照在首次确认读取后清理）。" }], details: undefined };
			}
			return { content: [{ type: "text" as const, text: "参数无效：op 需要 get | replace | complete。" }], details: undefined };
		},
	};
	return [clarify, todo];
}

/** tool_result_read（FR-3/AC-3）：授权产物分页回读（只读、零执行）。 */
export function createToolResultReadTool(deps: {
	results: ToolResultStore;
	scopeRef: string;
	workOrderScope?: (id: string) => string | undefined;
}): ToolDefinition {
	return {
		name: "tool_result_read",
		label: "Read stored tool result",
		description: "Read pages of an authorized stored tool result (8 KiB pages, signed cursors). Only the original subject/bot/entry can read; reading never re-executes.",
		promptGuidelines: ["长结果按 cursor 翻页读取；他人/他 Bot 的产物不可读。"],
		parameters: paramSchema({
			artifactId: { type: "string" },
			cursor: { type: "string" },
			...(deps.workOrderScope ? { workOrderId: { type: "string", description: "Use the owning work-order ID for a work-order artifact." } } : {}),
		}, ["artifactId"]),
		execute: async (_callId, params) => {
			const input = params as { artifactId?: unknown; cursor?: unknown; workOrderId?: unknown };
			const artifactId = typeof input.artifactId === "string" ? input.artifactId.replace(/^artifact:/, "") : "";
			if (!artifactId) return { content: [{ type: "text" as const, text: "参数无效：需要 artifactId。" }], details: undefined };
			const scopeRef = typeof input.workOrderId === "string" ? deps.workOrderScope?.(input.workOrderId) : deps.scopeRef;
			const page = scopeRef ? deps.results.readPage(artifactId, { scopeRef, cursor: typeof input.cursor === "string" ? input.cursor : null })
				: { ok: false as const, reason: "unauthorized" as const };
			if (!page.ok) {
				const reason = page.reason === "unauthorized" ? "该产物不属于当前主体（越权读取返回零数据）" : page.reason === "expired" ? "产物已过期" : page.reason === "not_found" ? "产物不存在或已清理" : page.reason === "invalid_cursor" ? "引用或游标无效" : "读取失败";
				return { content: [{ type: "text" as const, text: `读取失败：${reason}` }], details: undefined };
			}
			const next = page.nextCursor ? `\n…（下一页 cursor=${page.nextCursor}）` : "\n（已到末页）";
			return { content: [{ type: "text" as const, text: `${page.page}${next}` }], details: { bytes: page.artifact?.bytes, truncated: page.artifact?.truncated } };
		},
	};
}

/** cronjob_manage（FR-8/AC-8）：模型侧定时工作流管理（宿主注入 manager）。 */
export function createCronjobManageTool(deps: {
	manage: (scope: { owner: string; botId: string; chatKey: string; isTerminal?: boolean }, input: unknown) => Promise<string>;
	owner: string;
	botId: string;
	chatKey: string;
	isTerminal?: boolean;
}): ToolDefinition {
	return {
		name: "cronjob_manage",
		label: "Manage scheduled workflows",
		description: "Model-side management of scheduled workflows: create/list/get/update drafts, trial runs, request enable (needs explicit approval), pause/resume/remove, cancel draft/run, view history, request retry of a confirmed-safe failure.",
		promptGuidelines: ["创建/试跑/历史查询可直接调用；启用需要用户在原单聊显式确认；不能指定任意收件目标。"],
		parameters: JSON_SCHEMA,
		execute: async (_callId, params) => {
			const input = params && typeof params === "object" ? params as Record<string, unknown> : {};
			if (!input.op) return { content: [{ type: "text" as const, text: "参数无效：需要 op（create/list/get/update/trial/request_enable/pause/resume/remove/cancel_draft/cancel_run/history/request_retry）。" }], details: undefined };
			const reply = await deps.manage({ owner: deps.owner, botId: deps.botId, chatKey: deps.chatKey, isTerminal: deps.isTerminal }, input);
			// 防线：manage 隐式 undefined（如 switch 落空）不得产出 {type:"text"} 无 text 键的
			// 损坏 toolResult——那种 part 落会话 JSONL 后，SDK 恢复历史会抛 undefined.length，
			// 之后该会话每一轮都在调用前崩掉（2026-12-21 实发）。fail-closed 兜底文本。
			const text = typeof reply === "string" ? reply : `内部错误：工作流管理器返回了 ${reply === undefined ? "undefined" : `非字符串（${typeof reply}）`}。`;
			return { content: [{ type: "text" as const, text }], details: undefined };
		},
	};
}
