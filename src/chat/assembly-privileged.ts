/**
 * privileged 管理面工具族装配（自 src/chat/assembly.ts 切出，2026-12 >800 行重构）。
 *
 * 职责：privileged（admin/operator）会话的工具注入块——orca_exec、审批模式 bash 替换与
 * run_shell_script/run_adopted_skill/shell_task、doc 工具、编码门禁链与编码委派工具族
 * （pi_code_agent/code_review/coding_resume/propose_plan/delegate_task）、任务面板、
 * 六族适配器（browser/desktop/media/connectors/message_agent）、受管工具集与 MCP 守卫，
 * 并产出 createChatResource 后续装配所需的句柄（discovery/codingDeps/codingTaskStore 等）。
 * createProposePlanTool/createCodingBashGate 为 TaskWorkOrders/serve 复用的共享工厂，
 * 经 assembly.ts 转口 re-export。依赖单向：assembly → 本文件；信任档位判断
 * （trustFor/chatToolsFor）单点仍在 assembly.ts，本文件只消费档位结果，不复制判断逻辑。
 */
import { readableError } from "../infra/error-message.ts";
import fs from "node:fs";
import path from "node:path";
import type { ModelRuntime, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { createOneShotAsk, suspendTurnTimeouts, type BotModel } from "../agent/session.ts";
import type { AppConfig } from "../config/config.ts";
import { codingShedReason } from "../ops/memory-guard.ts";
import type { ApprovalGate } from "./approval.ts";
import { managedApprovalReply, scriptApprovalUpgradeHint } from "./approval-cards.ts";
import { hasInstalledScriptEntry, listSolidifiedSkills, resolveExecutableSkillScriptEntry, skillAuthorizationIssue } from "./skill-reflection.ts";
import type { SkillEvolution } from "./skill-evolution.ts";
import type { SkillVersion } from "./skill-versions.ts";
import { log } from "../infra/logger.ts";
import { sendA2aMessage } from "../../tools/agent-calls.ts";
import { createOrcaExecTool } from "../../tools/orca-cli.ts";
import { createEaseExecTool } from "../../tools/ease-cli.ts";
import { createBashTool } from "../../tools/bash.ts";
import { createCachedExecReviewer, createExecReviewer } from "../../tools/exec-reviewer.ts";
import { createRunAdoptedSkillTool, createScriptShellTool, executeAdoptedSkill, solidifiedWrapperHint, type AdoptedSkillOptions } from "../../tools/script-shell.ts";
import { createShellTaskTool, ShellTaskRunner, type ShellTaskStore } from "./shell-task.ts";
import { type CodingBashGate, type PiCodingInvocation } from "../../tools/pi-coding.ts";
import { type ExecutionSnapshot, codingEntryGate } from "../../tools/coding-backend.ts";
import { assessRisk, parseCommandSegments, requiresIndividualApproval } from "../../tools/risk.ts";
import { createRequestWorkspaceMountTool, resolveCodingSandbox } from "../../tools/coding-sandbox.ts";
import type { ApprovalEnvelopes, WorkspaceTaskPlan } from "./approval-envelope.ts";
import type { ApprovalRules } from "./approval-rules.ts";
import { createCodingResumeTool, createPiCodeAgentTool, type CodingSessionFactory } from "./coding-agent.ts";
import { CodingTaskStore } from "./coding-task-store.ts";
import { type ActiveCodingTracker } from "./coding-tracker.ts";
import { CodingExperienceCoordinator, CodingExperienceStore } from "./coding-experience.ts";
import { createCodeReviewTool, runCodeReview, withPostCodingReview } from "./code-review.ts";
import { runPiCodingDelivery } from "./coding-delivery.ts";
import { approvedVerifyChecks } from "./project-verify.ts";
import { buildManagedTools, managedScopeRef, toolAssemblyFor } from "./tool-assembly.ts";
import { createMcpGuard, readMcpSection } from "./mcp-assembly.ts";
import { ManagedInvocation } from "../agent/tool-invocation.ts";
import { wrapWithExecutionGuard } from "../agent/tool-discovery.ts";
import { createDelegateTaskTool, DelegateRegistry } from "./delegate-tasks.ts";
import { createTaskPanelTool, TaskPanelStore } from "./task-panel.ts";
import { createBrowserTools } from "../../tools/browser.ts";
import { createDesktopTool, createMediaTool, createConnectorsTool, type BatchToolDeps } from "../../tools/batch-tools.ts";
import { browserReadiness, readBrowserConfig } from "../../tools/browser-adapter.ts";
import { desktopReadiness, readDesktopConfig } from "../../tools/desktop-adapter.ts";
import { mediaReadiness, effectiveMediaConfig, resolveImagesMediaProvider, defaultMediaProviders, type MediaProvider } from "../../tools/media.ts";
import { connectorsReadiness, readConnectorsSection } from "../../tools/connectors.ts";
import { MessageAgentRegistry, createMessageAgentTool, readPlatformConfig } from "./platform.ts";
import { createReadDocumentTool, createPackArchiveTool, type DocToolOptions } from "../../tools/doc-read.ts";
import { workspaceRoots, type CodingWorkspace } from "../infra/workspaces.ts";

function safeWorkspaceRoots(stateDir: string): string[] {
	try { return workspaceRoots(stateDir); }
	catch { return []; }
}

/**
 * privileged 注入块实际引用的 opts 字段结构子集（createChatResource 完整 opts 结构兼容传入；
 * 类型层面窄化，运行期零开销）。trust 联合与 assembly.ts ChatTrust 同构——档位判定不在本文件。
 */
export interface PrivilegedAssemblyOpts {
	key: string;
	trust: "admin" | "operator" | "all-users" | "none";
	meta: { isGroup: boolean; fromUserid: string };
	toolset: { bashTool: ToolDefinition };
	authorize?: () => boolean;
	/** BRD-038/041：orca 变更派发注记（serve 注入桥 noteMutation）。 */
	orcaMutationNote?: (sub: string, chatKey: string) => void;
	/** BRD-052 R6：ease 变更注记（serve 注入桥 noteMutation——task create 发现窗口 / session 登记）。 */
	easeMutationNote?: (mutation: string, chatKey: string) => void;
	/** BRD-043 R4：orca 派发预评估（一次性无工具 LLM；未注入 = 不预评估，行为与现状一致）。 */
	orcaPreflightAsk?: (spec: string, agent: string | undefined) => Promise<import("./orca-preflight.ts").OrcaPreflightVerdict | undefined>;
	evolution?: SkillEvolution;
	shellTaskStore?: ShellTaskStore;
	envelopes?: ApprovalEnvelopes;
	rules?: ApprovalRules;
	codingTracker?: ActiveCodingTracker;
	codingSessionFactory?: CodingSessionFactory;
	experienceNotify?: (chatKey: string, text: string) => Promise<void> | void;
	panelPush?: (chatKey: string, text: string) => Promise<void> | void;
	mediaTransport?: BatchToolDeps["mediaTransport"];
	deliveryGuard?: () => boolean;
	resolveAttachmentImage?: BatchToolDeps["resolveAttachmentImage"];
	workflowManager?: { manage: (scope: { owner: string; botId: string; chatKey: string; isTerminal?: boolean }, input: unknown) => Promise<string> };
	/** BRD-049 R2：编码终态离线推送事件（serve 接线 TaskNotify；缺省不注入零推送）。 */
	codingNotify?: (evt: import("./coding-agent.ts").CodingTaskNotifyEvent) => void;
	/** BRD-051 R2②：交互澄清服务（显式交互模式注入 ask_user；缺省不注入零变化）。 */
	clarify?: Pick<import("./clarify.ts").ClarifyService, "ask" | "isAvailable">;
	/** BRD-051 R3：/steer 转向指令缓冲（serve 注入单实例；缺省不注入零转向面）。 */
	steerBuffer?: import("./steer-buffer.ts").SteerBuffer;
	/** BRD-051 R4：任务工作单编排器（serve 注入；propose_plan mode=workorder 出整单卡。缺省不注入 = 动态工作单不可用）。 */
	workOrders?: import("./task-workorder.ts").TaskWorkOrders;
}

/** BRD-027：进程级编码经验协调器注册表（按 stateDir 隔离——会话 15min TTL 回收或 /new 不丢失 24h 待确认候选与冷却账本）。 */
const experienceCoordinators = new Map<string, CodingExperienceCoordinator>();

function sharedExperienceCoordinator(
	config: AppConfig,
	runtime: { modelRuntime: ModelRuntime; model: BotModel },
	store: CodingExperienceStore,
	notify?: (chatKey: string, text: string) => Promise<void> | void,
): CodingExperienceCoordinator {
	let coord = experienceCoordinators.get(config.stateDir);
	if (!coord) {
		coord = new CodingExperienceCoordinator({
			config,
			ask: createOneShotAsk(config, runtime),
			persist: (projectRoot, chatKey, entry) => store.add(projectRoot, chatKey, entry),
			notify,
		});
		if (experienceCoordinators.size >= 16) {
			const oldest = experienceCoordinators.keys().next().value;
			if (oldest !== undefined) experienceCoordinators.delete(oldest);
		}
		experienceCoordinators.set(config.stateDir, coord);
	}
	return coord;
}

/** assemblePrivilegedTools 的窄依赖接口：调用点在 createChatResource 原注入块位置。 */
export interface PrivilegedAssemblyDeps {
	config: AppConfig;
	runtime: { modelRuntime: ModelRuntime; model: BotModel };
	opts: PrivilegedAssemblyOpts;
	privileged: boolean;
	approvalGate: ApprovalGate | undefined;
	/** createChatResource 内的注入目标数组（按引用原地 push/替换，工具顺序不变）。 */
	tools: ToolDefinition[];
	workspace: CodingWorkspace | undefined;
}

/**
 * 编码 bash 门禁链（BRD-005 抽出共享：assembly 会话装配与 TaskWorkOrders 宿主编排器同款）。
 * privileged + 审批模式 → reviewer 缓存 + 审批通道；无审批通道 → reviewer ask fail-closed（终端 operator 语义）。
 * BRD-014：smart 注入信封/规则自动放行（envelopes/rules）与同步等待（requestApprovalAndWait——
 * 挂起上限内的子会话原地等待审批，批准后 gate 按快照执行）。
 */
export function createCodingBashGate(
	config: AppConfig,
	runtime: { modelRuntime: ModelRuntime; model: BotModel },
	approvalGate: ApprovalGate | undefined,
	meta: { chatKey: string; fromUserid: string; isGroup: boolean },
	smart?: { envelopes?: ApprovalEnvelopes; rules?: ApprovalRules; onApprovalWait?: (waiting: boolean, reason?: string) => void },
): CodingBashGate | undefined {
	const adminApproval = approvalGate && config.approvalMode === "admin";
	return {
		review: config.execReviewer ? createCachedExecReviewer(createExecReviewer(config, runtime)) : undefined,
		requestApproval: adminApproval
			? (command: string, why?: string, snapshot?: ExecutionSnapshot) => approvalGate!.request(meta, command, { why, snapshot })
			: undefined,
		// BRD-014 R2：同步等待（挂起上限由 gate 内部裁决，超出返回 fallback——调用方回退异步）。
		requestApprovalAndWait: adminApproval
			? (command: string, why?: string, snapshot?: ExecutionSnapshot, signal?: AbortSignal) => {
				let resumeTimeouts: (() => void) | undefined;
				return approvalGate!.requestAndWait(meta, command, {
					why, snapshot, signal,
					suspend: () => {
						resumeTimeouts = suspendTurnTimeouts();
						smart?.onApprovalWait?.(true, why || command.slice(0, 80));
					},
					resume: () => {
						smart?.onApprovalWait?.(false);
						resumeTimeouts?.();
					},
				});
			}
			: undefined,
		// BRD-014 R4/R7：信封/规则自动放行（reviewer 之前；删除类/网络外发类双重排除——
		// 此处与 coding-exec 各判一次，删除类命令即使匹配规则也不放行）。
		autoAllow: smart?.envelopes || smart?.rules
			? (command: string, cwd: string) => {
				const risk = assessRisk(parseCommandSegments(command));
				if (requiresIndividualApproval(risk)) return undefined;
				const envelope = smart!.envelopes?.allows(meta.chatKey, command, cwd, risk);
				if (envelope) return { allowed: true, source: "envelope" as const };
				const rule = smart!.rules?.match(meta.chatKey, command, cwd);
				if (rule) return { allowed: true, source: "rule" as const };
				return undefined;
			}
			: undefined,
	};
}

/**
 * BRD-043 R6：propose_orca_plan 工具——模型在多次 orca 派发前提出计划（目标 + 派发序列），
 * 一张计划卡批准后注册 orca 信封（worker-start/reply/gate-resolve 族窗口内免逐条出卡）。
 * 校验（fail-closed）：可入族清单固定（worker-start/reply/gate-resolve），高危族
 * （deny/computer/send/terminal send/worker-stop 等）在 ORCA_ENVELOPE_FAMILIES 结构性排除。
 */
export function createProposeOrcaPlanTool(opts: {
	registerApproval: (plan: { goal: string; families: string[]; steps: string[] }) => Promise<string | null>;
}): ToolDefinition {
	const ALLOWED = ["worker-start", "reply", "gate-resolve"];
	const parameters = {
		type: "object",
		properties: {
			goal: { type: "string", description: "The plan goal, in one or two sentences." },
			steps: { type: "array", items: { type: "string" }, description: "Ordered dispatch steps (max 10), e.g. 'worker-start claude ×3 then reply answers'." },
			expectedCommands: { type: "array", items: { type: "string" }, description: `Orchestration subcommands expected (allowed families: ${ALLOWED.join(" / ")}). High-risk subcommands (deny/computer/send/terminal send) are never envelope-approved.` },
		},
		required: ["goal", "steps", "expectedCommands"],
		// SAFETY: 纯 JSON Schema 对象，SDK 工具适配器按原样校验参数。
	} as never;
	const textResult = (text: string) => ({ content: [{ type: "text" as const, text }], details: undefined });
	return {
		name: "propose_orca_plan",
		label: "Propose an orca dispatch plan for approval",
		description: `Propose a multi-dispatch orca plan (goal, steps, expected orchestration subcommand families) for one-approval coverage. On approval, matching orca_exec mutation commands (worker-start/reply/gate-resolve) run without per-command approval cards; other subcommands still require per-command approval. Use before plans that will dispatch several workers or exchange several replies.`,
		promptGuidelines: [
			"预计要多次 orca 派发（如跑 N 个 worker + 汇总答复）时，先调用 propose_orca_plan 提出计划：goal 一句话、steps 有序步骤、expectedCommands 列 orchestration 子命令族（worker-start/reply/gate-resolve）。",
			"计划获批后窗口内（默认 30 分钟）命中族的 orca_exec 变更命令自动放行；deny/computer/terminal send 等高危族与信封外命令仍逐条出卡。/stop 立即作废信封。",
		],
		parameters,
		async execute(_toolCallId: string, params: unknown) {
			const p = (params && typeof params === "object" ? params : {}) as { goal?: unknown; steps?: unknown; expectedCommands?: unknown };
			const goal = typeof p.goal === "string" ? p.goal.trim() : "";
			const steps = Array.isArray(p.steps) ? p.steps.filter((s): s is string => typeof s === "string" && s.trim().length > 0).slice(0, 10) : [];
			const expected = Array.isArray(p.expectedCommands) ? p.expectedCommands.filter((c): c is string => typeof c === "string" && c.trim().length > 0).slice(0, 10) : [];
			if (!goal || !expected.length) {
				return textResult("REJECTED: 计划需要 goal（目标）与 expectedCommands（预计 orchestration 子命令族）。",
				);
			}
			const families = [...new Set(expected.map((c) => c.trim().toLowerCase()).filter((c) => ALLOWED.includes(c)))];
			const rejected = expected.filter((c) => !ALLOWED.includes(c.trim().toLowerCase()));
			if (!families.length) {
				return textResult(`REJECTED: 计划无可入信封的族（可入：${ALLOWED.join("、")}）——高危族（deny/computer/terminal send 等）永不自动放行，届时它们仍会逐条请求审批。`,
				);
			}
			try {
				const receipt = await opts.registerApproval({ goal, steps, families });
				if (receipt === null) return textResult("计划已在作用域内放行（无需审批），直接开始执行。");
				return textResult(`Orca 派发计划卡已发送给用户等待批准。批准后窗口内命中族（${families.join("、")}）的变更命令自动放行；等待期间不要重复提交计划，也不要开始执行计划内的派发。${rejected.length ? `\n注意：${rejected.join("、")} 不在可入族清单内——届时逐条请求审批。` : ""}`);
			} catch (error) {
				return textResult(`计划提交失败：${readableError(error).slice(0, 160)}`);
			}
		},
		// SAFETY: 工具对象为字面量（name/label/description/parameters/execute），结构与 SDK ToolDefinition 契约一致。
	} satisfies ToolDefinition;
}

/**
 * BRD-052 R7：propose_ease_answer 工具——模型预计对同一 ease 会话多次答复（问题卡连续
 * 精修）时先提计划，一张卡批准后注册 ease 答复信封（task answer/session answer 族窗口内
 * 免逐条出卡；钉单一 sessionId）。校验（fail-closed）：可入族清单固定，高危族
 * （task create/pause/cancel/retry、issue create、/login）在 EASE_ENVELOPE_FAMILIES
 * 结构性排除；sessionId 必填（无会话钉面的信封不注册）。
 */
export function createProposeEaseAnswerTool(opts: {
	registerApproval: (plan: { goal: string; sessionId: string; steps: string[] }) => Promise<string | null>;
}): ToolDefinition {
	const parameters = {
		type: "object",
		properties: {
			goal: { type: "string", description: "The answer plan goal, in one or two sentences (e.g. '回答 OmniSight 会话的场景澄清并跟进精修')." },
			sessionId: { type: "string", description: "Ease 会话 id（session-list --json 的 sessionId，完整 UUID）——信封钉面，仅该会话的答复族免逐条审批。" },
			steps: { type: "array", items: { type: "string" }, description: "Planned answer steps (max 10), e.g. '回答场景选择 → 视进展补充需求'." },
		},
		required: ["goal", "sessionId"],
		// SAFETY: 纯 JSON Schema 对象，SDK 工具适配器按原样校验参数。
	} as never;
	const textResult = (text: string) => ({ content: [{ type: "text" as const, text }], details: undefined });
	return {
		name: "propose_ease_answer",
		label: "Propose an ease answer plan for approval",
		description: "Propose an ease answer plan (goal + sessionId) for one-approval coverage. On approval, ease_exec mutation commands of the answer family (task answer / session answer) targeting this sessionId run without per-command approval cards for a 30-minute window; other ease commands still require per-command approval. Use when answering an OmniSight question card that will need several rounds of answers. /stop voids the envelope.",
		promptGuidelines: [
			"预计要对同一 ease 会话多次答复（问题卡澄清/连续精修）时，先调用 propose_ease_answer：goal 一句话、sessionId 取 session-list --json 的完整 UUID。",
			"计划获批后窗口内（默认 30 分钟）命中答复族（task answer/session answer）且 --session-id 匹配的 ease_exec 变更自动放行；task create/pause/cancel 等其它变更仍逐条出卡。/stop 立即作废信封。绝不自动代答——每条答复内容仍由用户可见的执行完成。",
		],
		parameters,
		async execute(_toolCallId: string, params: unknown) {
			const p = (params && typeof params === "object" ? params : {}) as { goal?: unknown; sessionId?: unknown; steps?: unknown };
			const goal = typeof p.goal === "string" ? p.goal.trim() : "";
			const sessionId = typeof p.sessionId === "string" ? p.sessionId.trim() : "";
			const steps = Array.isArray(p.steps) ? p.steps.filter((s): s is string => typeof s === "string" && s.trim().length > 0).slice(0, 10) : [];
			if (!goal || !sessionId || sessionId.length > 128) {
				return textResult("REJECTED: 计划需要 goal（目标）与 sessionId（ease 会话完整 UUID——session-list --json 查询）。");
			}
			try {
				const receipt = await opts.registerApproval({ goal, sessionId, steps });
				if (receipt === null) return textResult("计划已在作用域内放行（无需审批），直接开始执行。");
				return textResult(`Ease 答复计划卡已发送给用户等待批准。批准后窗口内该会话（${sessionId.slice(0, 12)}）的答复族（task answer/session answer）自动放行；等待期间不要重复提交计划。`);
			} catch (error) {
				return textResult(`计划提交失败：${readableError(error).slice(0, 160)}`);
			}
		},
		// SAFETY: 工具对象为字面量（name/label/description/parameters/execute），结构与 SDK ToolDefinition 契约一致。
	} satisfies ToolDefinition;
}

/**
 * BRD-014 R4：propose_plan 工具——模型在多步任务开始前提出计划（目标/步骤/预计命令/路径范围），
 * 宿主确定性校验后转计划卡；批准后注册任务信封（executePlan 由 serve 接线 ApprovalEnvelopes.register）。
 * 校验（fail-closed，不信任模型自述）：expectedCommands 逐条结构化风险判定——删除类/网络外发类
 * 命令整体拒绝出卡（永不进入信封自动放行）；steps/paths 数量封顶防提示膨胀。
 */
export function createProposePlanTool(opts: {
	workspaceRoot: () => string;
	requestApproval: (plan: WorkspaceTaskPlan) => Promise<string | null>;
	/** BRD-051 R4：动态检查点工作单入口（mode=workorder）——宿主 TaskWorkOrders 生成整单审批卡；
	 *  未注入（未启用工作单/审批模式）时 workorder 请求诚实回执不可用。 */
	requestWorkOrder?: (plan: { goal: string; stages: Array<{ instruction: string; humanCheckpoint?: boolean }> }) => Promise<string>;
}): ToolDefinition {
	const parameters = {
		type: "object",
		properties: {
			goal: { type: "string", description: "The task goal, in one or two sentences." },
			steps: { type: "array", items: { type: "string" }, description: "Ordered concrete steps (max 10)." },
			expectedCommands: { type: "array", items: { type: "string" }, description: "Command families expected to run (e.g. 'npm test', 'npm run build', 'git commit'). Delete/network commands are rejected." },
			verificationCommands: { type: "array", maxItems: 8, items: { type: "string", maxLength: 240 }, description: "Exact checks the host will run for delivery after approval. Omit to keep configured checks." },
			paths: { type: "array", items: { type: "string" }, description: "Path prefixes the task will write to (workspace-relative, e.g. 'src/', 'tests/')." },
			mode: { type: "string", enum: ["plan", "workorder"], description: "'plan' (default): command-family envelope. 'workorder': staged work order — each step becomes a host-orchestrated phase (no SKILL.md install needed); use when the user wants step-by-step execution with pauses for confirmation." },
			humanCheckpoints: { type: "array", items: { type: "integer", minimum: 1 }, description: "workorder mode only: 1-based step numbers that pause after completion for user confirmation (e.g. [1] pauses after step 1)." },
		},
		required: ["goal", "steps"],
		// SAFETY: 纯 JSON Schema 对象，SDK 工具适配器按原样校验参数。
	} as never;
	const textResult = (text: string) => ({ content: [{ type: "text" as const, text }], details: undefined });
	return {
		name: "propose_plan",
		label: "Propose a task plan or staged work order for approval",
		description: "Two modes. mode='plan' (default): propose a multi-step task plan (goal, steps, expected command families, path scope) for user approval; commands inside the plan envelope run without per-command approval cards; delete/network commands are never auto-approved. mode='workorder': propose a staged work order (goal + steps, optional humanCheckpoints) — the host orchestrates phase-by-phase without any installed SKILL.md; phases marked as human checkpoints pause after completion for user confirmation. Use workorder mode when the user wants step-by-step execution with pauses, or for ad-hoc multi-phase tasks.",
		promptGuidelines: [
			"多步编码任务开始前（预计会执行多条有副作用的命令）先调用 propose_plan 提出计划：goal 一句话、steps 有序步骤、expectedCommands 列命令族（如 npm test / npm run build / git commit）、paths 列写入路径范围。",
			"用户要求「分步执行、每步停下让我确认」或即兴多阶段任务（无已装 skill）时用 mode=\"workorder\"：steps 即阶段清单（≤10），humanCheckpoints 列需要人工确认的阶段序号（1-based）；批准后宿主逐阶段编排，检查点阶段完成后自动暂停推送结论。",
			"计划获批后，信封内的命令自动放行；信封外或删除/网络类命令仍会逐条出审批卡。工作单获批后宿主自主逐阶段执行。计划被拒时直接询问用户意见，不要重复提交相同计划。",
		],
		parameters,
		async execute(_toolCallId: string, params: unknown) {
			const p = (params && typeof params === "object" ? params : {}) as {
				goal?: unknown; steps?: unknown; expectedCommands?: unknown; verificationCommands?: unknown; paths?: unknown;
				mode?: unknown; humanCheckpoints?: unknown;
			};
			const goal = typeof p.goal === "string" ? p.goal.trim() : "";
			const steps = Array.isArray(p.steps) ? p.steps.filter((s): s is string => typeof s === "string" && s.trim().length > 0).slice(0, 10) : [];
			const mode = p.mode === "workorder" ? "workorder" : "plan";
			// BRD-051 R4：workorder 模式——宿主校验 fail-closed（阶段 ≤10、检查点序号界内），出整单审批卡。
			if (mode === "workorder") {
				if (!goal) return textResult("REJECTED: 动态工作单需要 goal（目标）。");
				if (!steps.length) return textResult("REJECTED: 动态工作单需要 steps（阶段清单，1-10 个）。");
				const rawCheckpoints = Array.isArray(p.humanCheckpoints) ? p.humanCheckpoints : [];
				const checkpoints = new Set<number>();
				for (const item of rawCheckpoints) {
					const n = typeof item === "number" ? Math.trunc(item) : Number.NaN;
					if (!Number.isInteger(n) || n < 1 || n > steps.length) {
						return textResult(`REJECTED: humanCheckpoints 必须是 1 到 ${steps.length} 的阶段序号（收到 ${JSON.stringify(item)}）。`);
					}
					checkpoints.add(n);
				}
				if (!opts.requestWorkOrder) {
					return textResult("动态工作单当前不可用（未接入工作单编排）——请改用普通逐步执行，或让用户 /task run --skill。");
				}
				try {
					const reply = await opts.requestWorkOrder({
						goal,
						stages: steps.map((instruction, i) => ({ instruction, ...(checkpoints.has(i + 1) ? { humanCheckpoint: true } : {}) })),
					});
					if (!reply.includes("/approve") && !reply.includes("审批")) {
						return textResult(reply);
					}
					return textResult(`动态工作单卡已直接发送给用户等待批准。批准后宿主逐阶段执行（检查点阶段完成后自动暂停推送结论）；等待期间不要重复提交，也不要开始执行有副作用的命令。`);
				} catch (error) {
					return textResult(`工作单提交失败：${readableError(error).slice(0, 160)}`);
				}
			}
			const expectedCommands = Array.isArray(p.expectedCommands) ? p.expectedCommands.filter((c): c is string => typeof c === "string" && c.trim().length > 0).slice(0, 10) : [];
			const checks = p.verificationCommands;
			if (checks !== undefined && (!Array.isArray(checks) || !checks.length || checks.length > 8
				|| checks.some((cmd) => typeof cmd !== "string" || !cmd.trim() || cmd.length > 240 || /[\p{Cc}\p{Cf}]/u.test(cmd)))) {
				return textResult("验证命令应为 1 到 8 条可完整显示的单行命令，每条最多 240 字。");
			}
			const verificationCommands = Array.isArray(checks) ? checks as string[] : undefined;
			const paths = Array.isArray(p.paths) ? p.paths.filter((s): s is string => typeof s === "string" && s.trim().length > 0).slice(0, 8) : [];
			if (!goal || !expectedCommands.length) {
				return textResult("REJECTED: 计划需要 goal（目标）与 expectedCommands（预计命令族）。");
			}
			// 宿主确定性校验：删除类/网络外发类命令永不入计划信封。
			const rejected: string[] = [];
			for (const command of [...expectedCommands, ...(verificationCommands ?? [])]) {
				const risk = assessRisk(parseCommandSegments(command));
				if (requiresIndividualApproval(risk)) rejected.push(command);
			}
			if (rejected.length) {
				return textResult(`REJECTED: 计划包含删除类/网络外发类命令（${rejected.map((c) => `\`${c.slice(0, 60)}\``).join("、")}）——这类命令永不进入自动放行，请从计划中移除（届时它们仍会逐条请求审批）。`);
			}
			try {
				const card = await opts.requestApproval({ goal, steps, expectedCommands, verificationCommands, paths, workspaceRoot: fs.realpathSync(opts.workspaceRoot()) });
				if (card === null) return textResult("计划已在作用域内放行（无需审批），直接开始执行。");
				return textResult(`任务计划卡已直接发送给用户等待批准。批准后信封内命令自动放行；等待期间不要重复提交计划，也不要开始执行计划内的有副作用命令。`);
			} catch (error) {
				return textResult(`计划提交失败：${readableError(error).slice(0, 160)}`);
			}
		},
		// SAFETY: 工具对象为字面量（name/label/description/parameters/execute），结构与 SDK ToolDefinition 契约一致。
	} satisfies ToolDefinition;
}

/**
 * privileged 管理面工具族装配入口（自 createChatResource 切出；调用点 = 原注入块位置）。
 * tools 数组按引用原地变更，注入顺序与切出前逐字节一致；裸块保留原 2-tab 缩进层级。
 * 返回 createChatResource 后续装配所需句柄（返回类型由实现推断）。
 */
export function assemblePrivilegedTools(deps: PrivilegedAssemblyDeps) {
	const { config, runtime, opts, privileged, approvalGate, tools, workspace } = deps;
	{
		const gateMeta = { chatKey: opts.key, fromUserid: opts.meta.fromUserid, isGroup: opts.meta.isGroup };
		// BRD-037 根治层：orca_exec 会话级注入——privileged 恒得只读版（变更类 fail-closed）；
		// 审批模式管理员升级为审批版（变更类提交审批卡，宿主生成完整命令行，批准后由既有
		// 审批执行链执行、结局回注续跑——不是工具直跑，passthrough 旁路已封死）。
		if (privileged) tools.push(createOrcaExecTool({ config }));
		// BRD-052 R6：ease_exec 会话级注入——privileged 恒得只读版（变更类 fail-closed）；
		// 审批模式管理员升级为审批版（变更类提交审批卡 + R6 变更注记 + R7 答复信封命中）。
		if (privileged) tools.push(createEaseExecTool({ config }));
		if (privileged && approvalGate && config.approvalMode === "admin") {
			const roIdx = tools.findIndex((t) => t.name === "orca_exec");
			const gated = createOrcaExecTool({
				config,
				// 变更类经 script 通道执行（bash 脚本文件、真 shell 引号语义）——command 通道的
				// 审批执行闭包是 launchValidatedCommand（argv 直跑、空格切分不解析引号），
				// 多词/引号参数会被碎裂（2026-12-20 #282 事故根因）。
				approval: (commandLine, why) => approvalGate.request(gateMeta, `#!/bin/bash\n${commandLine}\n`, { kind: "script", goal: why }),
				// BRD-038/041：任务型派发注记（serve 注入桥 noteMutation；开启发现窗口并记录发起单聊）。
				onMutation: opts.orcaMutationNote ? (sub) => opts.orcaMutationNote?.(sub, opts.key) : undefined,
				// BRD-043 R4：worker-start 派发前轻量可行性预评估（config.orca.preflight 热键 getter 现读；
				// 装配闭包经 orcaPreflightAsk 注入一次性无工具 LLM，未注入 = 不预评估——行为与现状一致）。
				preflight: opts.orcaPreflightAsk,
				// BRD-043 R6：orca 派发信封命中查询（approve-orca-plan 批准后注册；命中族直接执行并审计）。
				envelopeHit: opts.envelopes ? (sub) => {
					const hit = opts.envelopes!.allowsOrca(opts.key, sub);
					return hit ? { goal: hit.goal, hits: hit.hits } : undefined;
				} : undefined,
			});
			if (roIdx >= 0) tools[roIdx] = gated;
			else tools.push(gated);
			// BRD-052 R6/R7：ease_exec 审批版替换只读版（变更注记 + 答复信封命中同缝）。
			const easeIdx = tools.findIndex((t) => t.name === "ease_exec");
			const easeGated = createEaseExecTool({
				config,
				approval: (commandLine, why) => approvalGate.request(gateMeta, `#!/bin/bash\n${commandLine}\n`, { kind: "script", goal: why }),
				onMutation: opts.easeMutationNote ? (mutation) => opts.easeMutationNote?.(mutation, opts.key) : undefined,
				envelopeHit: opts.envelopes ? (family, sessionId) => {
					const hit = opts.envelopes!.allowsEase(opts.key, family, sessionId);
					return hit ? { goal: hit.goal, hits: hit.hits } : undefined;
				} : undefined,
			});
			if (easeIdx >= 0) tools[easeIdx] = easeGated;
			else tools.push(easeGated);
			const shared = opts.toolset.bashTool;
			const index = tools.indexOf(shared);
			const skillWrapperHint = (script: string) => solidifiedWrapperHint(
				script,
				(name) => {
					const resolved = resolveExecutableSkillScriptEntry(config, name);
					if (resolved?.authorization === "solidified") return { state: "solidified", entry: resolved.entry, skillRoot: resolved.skillRoot };
					const issue = skillAuthorizationIssue(config, name);
					if (issue === "package-drift" || issue === "entry-drift") return { state: "drift", issue };
					return hasInstalledScriptEntry(config, name) ? "installed" : null;
				},
				(bin) => {
					const target = listSolidifiedSkills(config).find(
						(s) => s.entry.kind === "python" && (s.cliBins?.includes(bin) || s.name === bin),
					);
					return target ? target.name : null;
				},
			);
			// 固定入口及三个 shell 工具共用授权复查、参数校验、执行和验收。
			const skillOptions: AdoptedSkillOptions<SkillVersion> = {
				tmpDir: config.tmpDir,
				cwd: config.stateDir,
				timeoutMs: config.turnTimeoutMs,
				sensitivePatterns: config.sensitivePatterns,
				hardDeny: config.shellHardDeny,
				authorize: opts.authorize,
				// 记录形态解析（含入口信息）：python 固定脚本入口（scripts/cli.py）按真实文件执行；
				// shell 入口行为不变（字符串/对象形态同走 executeShellScript）。
				resolveScript: (name) => resolveExecutableSkillScriptEntry(config, name),
				// 解析失败的原因分类（失败文案用——整包指纹漂移时引导 --refresh 恢复）。
				diagnose: (name) => skillAuthorizationIssue(config, name),
				resolveVersion: opts.evolution ? (name) => opts.evolution!.script(opts.key, name) : undefined,
				onOutcome: opts.evolution ? (name, script, result, started, version) =>
					opts.evolution!.scriptOutcome(opts.key, name, script, result, started, version) : undefined,
			};
			const runSkill = (skillName: string, args: readonly string[], signal?: AbortSignal) =>
				executeAdoptedSkill(skillOptions, { skillName, args }, signal, true);
			const executeRedirect = async (skill: string, args: readonly string[], signal?: AbortSignal) =>
				(await runSkill(skill, args, signal)).text;
			if (index >= 0) tools[index] = createBashTool({
				get allowlist() { return config.bashAllowlist; },
				cwd: config.stateDir,
				sensitivePatterns: config.sensitivePatterns,
				hardDeny: config.shellHardDeny,
				stateDir: config.stateDir,
				resultMaxChars: config.toolResultMaxChars,
				readonlyRoots: () => [config.stateDir, config.tmpDir, ...safeWorkspaceRoots(config.stateDir)],
				needsApprovalVerdict: true,
				authorize: opts.authorize,
				wrapperHint: skillWrapperHint,
				executeRedirect,
				onNeedsApproval: (command, why) => approvalGate.request(gateMeta, command, { why }),
				// auto-reviewer：白名单未命中先经轻量 LLM 风险判决（allow 一次放行/deny 带理由/ask 转审批卡），
				// 审查失败钩子自身回 ask（fail-closed）；只是降噪层，不改安全边界。
				onMissReview: config.execReviewer ? createCachedExecReviewer(createExecReviewer(config, runtime)) : undefined,
			});
			// 脚本审批执行（run_shell_script）：模型提交完整脚本 → 用户 /approve 后自动创建并执行，
			// 替代“把脚本源码贴给用户手动执行”；仅审批模式的管理员会话注入（无门禁不注入）。
			tools.push(createScriptShellTool({
				tmpDir: config.tmpDir,
				cwd: config.stateDir,
				timeoutMs: config.turnTimeoutMs,
				sensitivePatterns: config.sensitivePatterns,
				hardDeny: config.shellHardDeny,
				// #568 改道（2026-12-22）：固化纯包装 → 透明委派 run_adopted_skill 免审批；
				// 复合/漂移/未固化 → hint 经 why 落卡「标记原因」（scriptApprovalCard 渲染，goal 不受污染）。
				wrapperHint: skillWrapperHint,
				executeRedirect,
				// BRD-043 R5：只读脚本确定性自动放行（config.approvalReadonlyAuto 热键 getter 现读；
				// 缺省关——开关关闭时行为与现状逐字节一致）；越界路径经 readonlyRoots 回落审批链。
				readonlyAuto: () => config.approvalReadonlyAuto,
				readonlyRoots: () => [config.stateDir, config.tmpDir, ...safeWorkspaceRoots(config.stateDir)],
				// BRD-042 R4：同款脚本（同哈希）此前已批准 ≥1 次（本次为第 2+ 次）→ why 追加卡尾
				// 升格建议（solidify / propose_plan）；计数 0 → 零新增文案（回归安全，缺省标记原因不变）。
				onNeedsApproval: (script, goal, why) => approvalGate.request(
					gateMeta,
					script,
					{ kind: "script", goal, why: [why, scriptApprovalUpgradeHint(config.stateDir, script)].filter(Boolean).join("\n") || undefined },
				),
			}));
			tools.push(createRunAdoptedSkillTool(skillOptions));
			// BRD-028：Shell 任务执行与验收（结构化多步提交 + 任务 ID 关联事实 + 检查验收）。
			// 注入面与 run_shell_script 相同（审批模式管理员单聊）；审批对账全局单点在 serve-approval。
			if (opts.shellTaskStore) {
				const runner = new ShellTaskRunner({
					wrapperHint: skillWrapperHint,
					runSkill,
					gate: {
						requestAndWaitCommand: (command, why, signal) => {
							let resumeTimeouts: (() => void) | undefined;
							return approvalGate.requestAndWait(gateMeta, command, {
								why, signal,
								suspend: () => { resumeTimeouts = suspendTurnTimeouts(); },
								resume: () => { resumeTimeouts?.(); },
							});
						},
						requestScriptTrial: (script, test) => approvalGate.requestScriptTrial(gateMeta, script, test, { push: true, title: "Shell 任务 · 脚本单次执行" }),
					},
					guards: { allowlist: config.bashAllowlist, sensitivePatterns: config.sensitivePatterns, hardDeny: config.shellHardDeny },
					cwd: config.stateDir,
					timeoutMs: config.turnTimeoutMs,
				}, opts.shellTaskStore);
				tools.push(createShellTaskTool({ runner, chatKey: opts.key }));
			}
		}
		const docOptions: DocToolOptions | undefined = workspace && { ...config, workspaceRoot: () => workspace.root() };
		if (docOptions) tools.push(createReadDocumentTool(docOptions), createPackArchiveTool(docOptions));
		// 编码 bash 门禁（去沙箱后的统一信任模型）：privileged 会话接 auto-reviewer + 审批；
		// 终端 operator/无审批模式无 requestApproval——reviewer ask fail-closed 拒（见 coding-exec）。
		// 供 pi_code_agent 子会话与 /code pi 直委派（resource.coding.runPi）共用。
		// BRD-014：smart 注入信封/规则自动放行与同步等待。
		const codingBashGate: CodingBashGate | undefined = privileged
			? createCodingBashGate(config, runtime, approvalGate, gateMeta, {
				envelopes: opts.envelopes,
				rules: opts.rules,
				onApprovalWait: opts.codingTracker ? (waiting, reason) => {
					for (const active of opts.codingTracker!.listByChat(opts.key)) {
						if (waiting) opts.codingTracker!.setPhase(active.taskId, "waiting_approval", { waitReason: reason });
						else if (active.phase === "waiting_approval") opts.codingTracker!.setPhase(active.taskId, "running", { action: "审批已恢复" });
					}
				} : undefined,
			})
			: undefined;
		// BRD-013 R5：Windows 原生编码执行面闸门（Tier 3 兜底）——无沙箱兜底默认关闭，
		// MINIPIBOT_CODING_BACKEND=wsl 或 MINIPIBOT_CODING_NATIVE_CONFIRM=1 显式开放；
		// 关闭时撤 pi_code_agent 与 resource.coding（/code 全引擎）、系统提示退回边界应答。
		const codingFace = codingEntryGate(config);
		const codingAllowed = codingFace.allowed;
		const approvedChecksFor = (root: string) => approvedVerifyChecks(config, root, opts.envelopes?.active(opts.key));
		let codingInvocation: PiCodingInvocation | undefined;
		// BRD-025：编码任务持久化存储（chatKey 绑定授权；装配即建，磁盘惰性）。
		const codingTaskStore = workspace && codingAllowed && opts.key ? new CodingTaskStore({ config }) : undefined;
		// BRD-027：编码经验学习（默认关）。协调器持有候选确认状态与提取节奏；store 承接已接受条目。
		const experienceStore = workspace && codingAllowed && opts.key ? new CodingExperienceStore(config) : undefined;
		const experienceCoordinator = workspace && codingAllowed && opts.key && config.codingExperience.enabled
			? sharedExperienceCoordinator(config, runtime, experienceStore!, opts.experienceNotify)
			: undefined;
		const codingDeps = workspace && {
			config, runtime, workspace, bashGate: codingBashGate, chatKey: opts.key, approvedChecksFor,
			owner: opts.meta.fromUserid,
			authorize: opts.authorize, coding: () => codingInvocation,
			...(codingTaskStore ? { taskStore: codingTaskStore } : {}),
			...(experienceCoordinator ? { experience: experienceCoordinator } : {}),
			...(opts.codingTracker ? { tracker: opts.codingTracker } : {}),
			// BRD-049 R2：编码终态离线推送（serve 注入 TaskNotify 桥；缺省不注入零推送）。
			...(opts.codingNotify ? { notify: opts.codingNotify } : {}),
			// BRD-051 R2②：显式交互模式（--clarify/allowClarify）注入 ask_user 的服务缝（缺省不注入零变化）。
			...(opts.clarify ? { clarify: opts.clarify } : {}),
			// BRD-051 R3：/steer 转向指令消费缝（chatKey 绑定；缺省不注入零注入）。
			...(opts.steerBuffer ? { steer: { consume: () => opts.steerBuffer!.consume(opts.key), drain: () => opts.steerBuffer!.drain(opts.key) } } : {}),
		};
		if (workspace && !codingAllowed) log.warn("[assembly] coding face disabled:", codingFace.reason ?? "");
		// BRD-004 R3：沙箱动态授权工具——沙箱激活 + 审批模式管理员/终端 workspace 会话注入
		// （黑名单/嵌套校验在宿主，授权卡复用 approvalGate 三级作用域；敏感遮蔽不因授权失效）。
		const codingSandbox = resolveCodingSandbox(config);
		if (workspace && codingAllowed && codingSandbox.active && approvalGate && config.approvalMode === "admin") {
			tools.push(createRequestWorkspaceMountTool({
				authority: codingSandbox.authority,
				stateDir: config.stateDir,
				repoDir: config.repoDir,
				access: () => ({ chatKey: opts.key, workspaceRoot: workspace.root() }),
				requestApproval: (host, mode, why, access) => approvalGate.request(gateMeta, host, { kind: "mount", mode, why, mountWorkspaceRoot: access.workspaceRoot }),
			}));
		}
		if (workspace && codingDeps && codingAllowed) {
			// BRD-003 R2 方案A（2026-12）：主会话不再直接持有编码工具，收敛为 pi_code_agent
			// 委派（inMemory 子会话、workspace 锁内即用即弃）——编码过程不进主 transcript。
			// BRD-014 R4：委派结束即信封失效（任务结束或 30 分钟取先到——避免信封滞留误放行）。
			// BRD-026 R4：委派验证成功后按 review.afterCoding 自动追加评审（缺省关，与编码串行）。
			// BRD-054 L3：内存临界限流缝（memory-guard 进程内单例；守卫关闭/未临界恒 undefined = 现状一致）。
			tools.push(createPiCodeAgentTool(async (task, signal) => {
				const tracker = opts.codingTracker;
				const controller = new AbortController();
				const onOuterAbort = () => controller.abort(signal?.reason);
				if (signal?.aborted) controller.abort(signal.reason);
				else signal?.addEventListener("abort", onOuterAbort, { once: true });
				const piRecord = tracker && codingTaskStore && !controller.signal.aborted && opts.authorize?.() !== false && codingEntryGate(config).allowed
					? await codingTaskStore.create({ chatKey: opts.key, owner: opts.meta.fromUserid, goal: task, workspaceRoot: workspace.root(), engine: "pi", trackMode: "full" })
					: undefined;
				const trackedId = tracker ? (piRecord?.id ?? `pi-${Date.now().toString(36)}`) : undefined;
				if (tracker && trackedId) {
					tracker.register({
						taskId: trackedId, chatKey: opts.key, owner: opts.meta.fromUserid, workspaceRoot: workspace.root(),
						engine: "pi", maxFixAttempts: config.verify.fixAttempts, abort: () => controller.abort(),
					});
					tracker.setPhase(trackedId, "running", { action: "pi_code_agent 委派执行" });
				}
				try {
					const result = await runPiCodingDelivery(codingDeps, task, {
						signal: controller.signal, record: piRecord, trackedId, approvedChecksFor, createSession: opts.codingSessionFactory,
					});
					if (tracker && trackedId && result.status === "ok" && config.reviewAfterCoding) {
						tracker.setPhase(trackedId, "reviewing", { action: "独立代码评审中" });
					}
					const text = await withPostCodingReview(codingDeps, { ...result, status: result.acceptance === "verified" || result.verify?.source === "none" ? result.status : result.acceptance }, {
						signal: controller.signal, createSession: opts.codingSessionFactory,
					});
					return { ...result, text };
				} finally {
					signal?.removeEventListener("abort", onOuterAbort);
					if (tracker && trackedId) tracker.end(trackedId);
					opts.envelopes?.end(opts.key);
				}
			}, { orcaEnabled: config.orca.bridgeEnabled, guard: codingShedReason }));
			// BRD-026 R1：code_review 受管工具（只读子会话；无文件副作用，与 pi_code_agent 同注入面免审批）。
			tools.push(createCodeReviewTool((target, signal) =>
				runCodeReview(codingDeps, target, { signal, createSession: opts.codingSessionFactory })));
			// BRD-025 R2：coding_resume 续跑入口（模型侧；核账/受阻原因宿主承担）。
			tools.push(createCodingResumeTool(codingDeps));
			// BRD-014 R4：意图级/计划级批准入口——模型多步任务开始前提出计划，
			// 批准后注册任务信封（命令族+路径范围+工作区；删除类/网络外发类永不入信封）。
			// BRD-051 R4：mode=workorder 动态检查点工作单（免预装 SKILL.md）经同一工具入口。
			if (approvalGate && config.approvalMode === "admin" && (opts.envelopes || opts.rules || opts.workOrders)) {
				tools.push(createProposePlanTool({
					workspaceRoot: () => workspace.root(),
					requestApproval: (plan) => approvalGate.request(gateMeta, plan.goal, { kind: "plan", plan }),
					requestWorkOrder: opts.workOrders
						? (plan) => opts.workOrders!.startPlanRequest(opts.key, opts.meta.fromUserid, plan)
						: undefined,
				}));
				// BRD-043 R6：orca 派发计划信封入口（worker-start/reply/gate-resolve 族一张卡覆盖计划内派发）。
				if (opts.envelopes) {
					tools.push(createProposeOrcaPlanTool({
						registerApproval: async (plan) => {
							// 计划卡（kind "plan" + plan 携带 envelopeKind:"orca"——批准走 executePlan，
							// serve-approval 按 envelopeKind 分支注册 registerOrca）。
							const receipt = await approvalGate.request(gateMeta, plan.goal, {
								kind: "plan",
								goal: "orca 派发计划信封（BRD-043 R6）",
								plan: {
									goal: plan.goal,
									steps: plan.steps,
									expectedCommands: plan.families,
									paths: [],
									workspaceRoot: workspace.root(),
									envelopeKind: "orca",
								},
							});
							return receipt;
						},
					}));
					// BRD-052 R7：ease 答复计划信封入口（task answer/session answer 族钉单一 sessionId）。
					tools.push(createProposeEaseAnswerTool({
						registerApproval: async (plan) => {
							const receipt = await approvalGate.request(gateMeta, plan.goal, {
								kind: "plan",
								goal: "ease 答复计划信封（BRD-052 R7）",
								plan: {
									goal: plan.goal,
									steps: plan.steps,
									expectedCommands: ["task answer", "session answer"],
									paths: [],
									workspaceRoot: workspace.root(),
									envelopeKind: "ease",
									easeSessionId: plan.sessionId,
								},
							});
							return receipt;
						},
					}));
				}
			}
		}
		// BRD-008 B（R07）：有界委派 + 私有任务面板（管理员单聊/终端操作员；冻结矩阵——
		// 普通单聊/群聊/定时/子会话不注入：越权 0 执行的结构性保证）。
		let delegateRegistry: DelegateRegistry | undefined;
		if (privileged && codingDeps && codingAllowed) {
			delegateRegistry = new DelegateRegistry({
				config,
				agent: codingDeps,
			});
			tools.push(createDelegateTaskTool({ registry: delegateRegistry, chatKey: opts.key, subject: opts.meta.fromUserid }));
		}
		const botId = opts.key.includes(":") ? opts.key.slice(0, opts.key.indexOf(":")) : "minipibot";
		// P2：六族 deferred 能力名单（函数层声明——discoveryOptions.deferredNames 消费）。
		const deferredCapabilityNames: string[] = [];
		const cScope: import("../agent/tool-invocation.ts").InvocationScope = {
			botId,
			subject: opts.meta.fromUserid,
			entry: opts.trust === "operator" ? "terminal" : "wecom",
			chatKey: opts.key,
		};
		if (privileged) {
			const panelStore = new TaskPanelStore({
				config,
				chatKey: opts.key,
				ownerScope: managedScopeRef(config.stateDir, cScope),
				push: opts.panelPush ? (text) => opts.panelPush!(opts.key, text) : undefined,
				fileExists: workspace ? (relativePath) => {
					try { return fs.existsSync(path.join(workspace.root(), relativePath)); } catch { return false; }
				} : undefined,
				artifactExists: (artifactId) => {
					const page = toolAssemblyFor(config).results.readPage(artifactId, { scopeRef: managedScopeRef(config.stateDir, cScope) });
					return page.ok ? "ok" : page.reason === "expired" ? "expired" : "missing";
				},
			});
			tools.push(createTaskPanelTool({ store: panelStore }));
		}
		// BRD-008 C：六族适配器工具面装配接线（GATE3 REWORK QA-1）——privileged + readiness 门
		// 缺省 disabled 三 0（BR-001：未启用零声明零连接零进程）；全部经受管管道 begin/settle。
		if (privileged) {
			const cApproval = Boolean(approvalGate) && config.approvalMode === "admin";
			const cInvocation = new ManagedInvocation({
				config: { stateDir: config.stateDir },
				audit: toolAssemblyFor(config).audit,
				results: toolAssemblyFor(config).results,
				authorize: () => opts.authorize?.() === false ? { ok: false, reasonCode: "authorization_revoked" } : { ok: true },
				execute: async () => ({ text: "" }),
				requestApproval: approvalGate && config.approvalMode === "admin"
					? (req) => approvalGate.request(gateMeta, req.display, {
						kind: "managed",
						why: req.why,
						approvalId: req.binding.approvalId,
						allowedScopes: req.binding.allowedScopes,
						executeManaged: async (approvedScope) => managedApprovalReply(await req.approve(approvedScope)),
						denyManaged: () => req.deny(),
					})
					: undefined,
			});
			codingInvocation = { invocation: cInvocation, scope: cScope, results: toolAssemblyFor(config).results };
			const cDeps: BatchToolDeps = {
				stateDir: config.stateDir,
				scope: cScope,
				invocation: cInvocation,
				results: toolAssemblyFor(config).results,
				requestApproval: cApproval
					? (req) => approvalGate!.request(gateMeta, req.display, {
						kind: "managed",
						why: req.why,
						approvalId: req.binding.approvalId,
						allowedScopes: req.binding.allowedScopes,
						executeManaged: async (approvedScope) => managedApprovalReply(await req.approve(approvedScope)),
						denyManaged: () => req.deny(),
					})
					: undefined,
				pushMarkdown: opts.panelPush,
				mediaTransport: opts.mediaTransport,
				deliveryGuard: opts.deliveryGuard,
				resolveAttachmentImage: opts.resolveAttachmentImage,
			};
			// P2（2026-12，token 效率）：六族低频重 schema 工具转 deferred——注册但默认不声明，
			// tool_search 检索激活后同会话可用（激活一次整会话有效；activeNames 按 exposure 过滤，
			// 名单经 deferredCapabilityNames 进 discovery 的激活白名单）；同时包实时执行守卫，
			// 配置/组开关/授权变更后即便经旧引用或 ctx.executeTool 到达也 0 后端执行。
			const cCatalogScope = {
				entry: opts.trust === "operator" ? "terminal" as const : "wecom" as const,
				subject: opts.meta.fromUserid,
				botId,
				trust: opts.trust,
			};
			const capabilityGuard = (name: string): boolean => {
				if (opts.authorize?.() === false) return false;
				const catalog = toolAssemblyFor(config).catalog;
				const entry = catalog.get(`minipibot/${name}`);
				if (!entry) return true;
				return catalog.visible(cCatalogScope).some((candidate) => candidate.name === name);
			};
			const deferCapability = (tool: ToolDefinition): ToolDefinition => {
				deferredCapabilityNames.push(tool.name);
				return { ...wrapWithExecutionGuard(tool, capabilityGuard), exposure: "deferred" as const };
			};
			// browser 组（readiness 门：enabled + endpoint + tokenEnv）。
			if (browserReadiness(readBrowserConfig(config.stateDir)).ready) {
				const browserTools = createBrowserTools({
					...cDeps,
					adapter: undefined, // ControlledBrowserAdapter 缺省（真实端点适配待环境签收）
					sensitivePatterns: config.sensitivePatterns,
				}).map((tool) => deferCapability(tool));
				tools.push(...browserTools);
			}
			// desktop（readiness 门：enabled + endpoint）。
			if (desktopReadiness(readDesktopConfig(config.stateDir)).ready) {
				tools.push(deferCapability(createDesktopTool(cDeps)));
			}
			// media（readiness 门：enabled + provider）。openai-images provider 按 models.imageGen
			// 角色键解析注册（多模型自适应切换）；provider 缺省经 effectiveMediaConfig 指向它。
			// minimax provider（MiniMax-H3-Image）由 defaultMediaProviders(stateDir) 注册——
			// artifactDir 落 <stateDir>/tmp/media（运营者显式 provider=minimax 时 effectiveMediaConfig 尊重之）。
			const mediaProviders: Record<string, MediaProvider> = { ...defaultMediaProviders(config.stateDir) };
			const imagesProvider = resolveImagesMediaProvider(config);
			if (imagesProvider) mediaProviders[imagesProvider.id] = imagesProvider;
			const mediaConfig = effectiveMediaConfig(config);
			if (mediaReadiness(mediaConfig, mediaProviders).ready) {
				tools.push(deferCapability(createMediaTool({ ...cDeps, mediaProviders, readMediaSettings: () => effectiveMediaConfig(config) })));
			}
			// connectors（readiness 门：servers 非空）。
			if (connectorsReadiness(readConnectorsSection(config.stateDir)).ready) {
				tools.push(deferCapability(createConnectorsTool(cDeps)));
			}
			// message_agent（能力门：a2aAgents 白名单非空——a2a_call 同源边界；P2 归入六族 deferred）。
			const platformConfig = readPlatformConfig(config.stateDir);
			if (config.a2aAgents.length > 0) {
				const msgRegistry = new MessageAgentRegistry();
				tools.push(deferCapability(createMessageAgentTool({
					stateDir: config.stateDir,
					scope: cScope,
					invocation: cInvocation,
					a2aAgents: config.a2aAgents,
					registry: msgRegistry,
					timeoutMs: platformConfig.messageAgentTimeoutMs,
					a2aSend: async (target, message, signal) => {
						// 传输复用 sendA2aMessage 同一原语（agent card 探测 + 同源校验 + AbortSignal.any 超时 + rpc.id/result 校验）。
						const agent = config.a2aAgents.find((a) => a.name === target);
						if (!agent) throw new Error(`agent「${target}」不在 A2A 白名单`);
						return await sendA2aMessage(agent, message, signal, platformConfig.messageAgentTimeoutMs);
					},
				})));
			}
		}
		// BRD-008 A：受管工具集（privileged 会话；tool_result_read/session_search/skills_list/
		// skill_view/skill_manage/clarify/todo_list[/cronjob_manage]）+ 发现工厂（deferred 候选）。
		const managed = privileged
			? buildManagedTools({
				config,
				scope: {
					entry: opts.trust === "operator" ? "terminal" : "wecom",
					subject: opts.meta.fromUserid,
					botId,
					trust: opts.trust,
				},
				chatKey: opts.key,
				fromUserid: opts.meta.fromUserid,
				hasApprovalChannel: Boolean(approvalGate) && config.approvalMode === "admin",
				authorize: opts.authorize,
				requestManagedApproval: approvalGate && config.approvalMode === "admin"
					? (req) => approvalGate.request(gateMeta, req.display, {
						kind: "managed",
						why: req.why,
						approvalId: req.binding.approvalId,
						allowedScopes: req.binding.allowedScopes,
						executeManaged: async (scope) => managedApprovalReply(await req.approve(scope)),
						denyManaged: () => req.deny(),
					})
					: undefined,
				projectVerify: codingAllowed && codingDeps && codingInvocation ? { ...codingDeps, coding: codingInvocation, approvedChecksFor } : undefined,
				cronjob: opts.workflowManager ? { manage: opts.workflowManager.manage } : undefined,
				isTerminal: opts.trust === "operator",
			})
			: null;
		if (managed) {
			// direct 工具直接注入；deferred 工具注册为 exposure:"deferred"（默认不声明，搜索后同会话可用）。
			tools.push(...managed.direct, ...managed.deferred);
		}
		// BRD-008 B（FR-5）：MCP 受控装配——privileged 且 mcp.enabled && servers 非空时挂载守卫工厂
		//（普通单聊/群聊/定时/工作流/内部分析/A2A 不挂载：矩阵恒 0，未启用零连接零子进程——NFR-1）。
		const mcpSection = privileged ? readMcpSection(config.stateDir) : undefined;
		const mcpEnabled = Boolean(mcpSection?.enabled) && Object.keys(mcpSection?.servers ?? {}).length > 0;
		const mcpApprovalChannel = Boolean(approvalGate) && config.approvalMode === "admin";
		let mcpHandle: ReturnType<typeof createMcpGuard> | undefined;
		if (privileged && mcpEnabled) {
			const mcpInvocation = new ManagedInvocation({
				config: { stateDir: config.stateDir },
				audit: toolAssemblyFor(config).audit,
				results: toolAssemblyFor(config).results,
				authorize: () => opts.authorize?.() === false ? { ok: false, reasonCode: "authorization_revoked" } : { ok: true },
				// 守卫走分段原语（begin/record/mark/settle）——invoke 的审批分支不触发；
				// 出卡单点在守卫 deps.requestApproval（managed 卡宿主直推/覆盖/结局同 A，BRD-001）。
				execute: async () => ({ text: "" }),
			});
			mcpHandle = createMcpGuard({
				stateDir: config.stateDir,
				scope: { botId, subject: opts.meta.fromUserid, entry: opts.trust === "operator" ? "terminal" : "wecom", chatKey: opts.key },
				invocation: mcpInvocation,
				catalog: toolAssemblyFor(config).catalog,
				requestApproval: mcpApprovalChannel
					? (req) => approvalGate!.request(gateMeta, req.display, {
						kind: "managed",
						why: req.why,
						approvalId: req.binding.approvalId,
						allowedScopes: req.binding.allowedScopes,
						executeManaged: async (approvedScope) => managedApprovalReply(await req.approve(approvedScope)),
						denyManaged: () => req.deny(),
					})
					: undefined,
				maxInFlight: config.mcpMaxInFlight,
			});
		}
		// 发现工厂的活动集合收窄基线：全部声明工具（既有 direct + 受管 direct + MCP direct 观察）——
		// setActiveToolsByName 是整集替换，活动名单必须覆盖会话实际持有的全部声明工具。
		// deferredNames 扩展六族 deferred（按实时目录资格过滤）与 MCP deferred 观察名；激活请求里的 mcp__ 名经守卫谓词实时判定（R5）。
		const discoveryScope = {
			entry: opts.trust === "operator" ? "terminal" as const : "wecom" as const,
			subject: opts.meta.fromUserid,
			botId,
			trust: opts.trust,
		};
		const capabilityVisible = (name: string): boolean => {
			if (opts.authorize?.() === false) return false;
			const catalog = toolAssemblyFor(config).catalog;
			const entry = catalog.get(`minipibot/${name}`);
			if (!entry) return true;
			return catalog.visible(discoveryScope).some((candidate) => candidate.name === name);
		};
		const discoveryOptions = managed?.discovery
			? {
				...managed.discovery,
				activeNames: () => [...tools.filter((tool) => tool.exposure !== "deferred").map((tool) => tool.name), ...(mcpHandle?.activeToolNames() ?? [])],
				// P2：六族 deferred 名单按实时资格并入激活白名单（browser/desktop/media/connectors/message_agent 检索激活放行）。
				deferredNames: () => [
					...managed.discovery!.deferredNames(),
					...deferredCapabilityNames.filter((name) => capabilityVisible(name)),
					...(mcpHandle?.deferredToolNames() ?? []),
				],
				...(mcpHandle ? { activationAllowed: (name: string) => mcpHandle.canActivate(name) } : {}),
			}
			: undefined;
		return { docOptions, codingAllowed, approvedChecksFor, codingDeps, codingTaskStore, delegateRegistry, experienceCoordinator, experienceStore, mcpHandle, discoveryOptions };
	}
}
