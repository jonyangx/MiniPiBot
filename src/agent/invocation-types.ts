import { createHmac } from "node:crypto";

/**
 * 受管调用（ManagedInvocation）公共契约与类型定义。
 */

export type InvocationStatus = "succeeded" | "rejected" | "failed" | "cancelled" | "timed_out" | "unknown" | "settlement_pending";
export type AuditStatus = "committed" | "degraded" | "unavailable";
export type OutputState = "inline" | "stored" | "truncated" | "none";
export type Effect = "read" | "write" | "admin";

export interface InvocationScope {
	botId: string;
	subject: string;
	entry: string;
	chatKey: string;
	sessionId?: string;
	taskId?: string;
	parentCallId?: string;
	turnId?: string;
}

/** 宿主 prepared 动作（参数/目标/后端由宿主解析，模型声明只是输入资料）。 */
export interface ActionPlan {
	toolId: string;
	verb: string;
	effectiveArgs: Record<string, unknown>;
	target?: string;
	accountRef?: string;
	backend: string;
	version?: string;
	effect: Effect;
}

/** 审批绑定（受管卡专用；HMAC 覆盖规范化参数/目标/主体/后端等）。 */
export interface ApprovalBinding {
	approvalId: string;
	callId: string;
	ownerScope: string;
	slotRevision: number;
	actionDigest: string;
	expiresAt: number;
	allowedScopes: Array<"once" | "session" | "always">;
}

export interface InvocationReceipt {
	callId: string;
	approvalId?: string;
	status: InvocationStatus;
	reasonCode?: string;
	summary: string;
	backend: string;
	executionStarted: boolean | null;
	auditStatus: AuditStatus;
	observedStatus?: string;
	outputState: OutputState;
	artifactId?: string;
	expiresAt?: number;
	/** 供宿主指引（如 /clarify resume、显式 ID 用法）。 */
	hint?: string;
}

export interface InvokeDeps {
	config: { stateDir: string };
	audit: import("../infra/tool-audit.ts").ToolAuditStore;
	results: import("../infra/tool-results.ts").ToolResultStore;
	/** 当前授权判定（只信当前宿主事实）。 */
	authorize: (plan: ActionPlan, scope: InvocationScope) => { ok: boolean; reasonCode?: string };
	/** 需审副作用出卡（宿主接线 ApprovalGate.request(kind=managed)）；返回模型可见回执文本（可异步）。 */
	requestApproval?: (req: {
		binding: ApprovalBinding;
		display: string;
		why?: string;
		card?: string;
		approve: (scope: "once" | "session" | "always") => Promise<InvocationReceipt>;
		deny: () => void;
	}) => Promise<string | null> | string | null;
	/** 为 true 时，若需审但未注入 requestApproval 则 fail-closed 拒绝而非直跑。 */
	requireApprovalHandler?: boolean;
	/** 实际后端执行（守卫全部通过后才调用一次；invoke 的 per-call execute 覆盖此缺省）。 */
	execute: (plan: ActionPlan, scope: InvocationScope, signal?: AbortSignal, callId?: string) => Promise<{ text: string; error?: string; rejected?: string }>;
	/** 结果溢出阈值（字符，UTF-16 计数；默认 100000）。 */
	resultMaxChars?: number;
	/** 时钟注入（测试用）。 */
	now?: () => number;
}

/** invoke 选项（OBSP-4：per-call execute 覆盖——同一实例服务多工具时按调用注入真实执行段）。 */
export interface InvokeOptions {
	input?: unknown;
	signal?: AbortSignal;
	why?: string;
	needsApproval?: boolean;
	allowedScopes?: Array<"once" | "session" | "always">;
	/** 本次调用的真实执行段（缺省 deps.execute）；需审路径批准后同样采用。 */
	execute?: InvokeDeps["execute"];
}

/** 检查点文件（ActiveAudit，§5.1）。 */
export interface ActiveAuditCheckpoint {
	schemaVersion: 1;
	callId: string;
	approvalId: string | null;
	ownerPid: number;
	ownerInstance: string;
	phase: "pre_dispatch" | "dispatch_intent" | "settled";
	/** 脱敏固定字段投影。 */
	projection: {
		botRef: string;
		subjectRef: string;
		entry: string;
		sessionRef: string;
		taskRef?: string;
		toolId: string;
		verb: string;
		backend: string;
		startedAt?: number;
		observedDurationMs?: number;
		terminal?: {
			status: InvocationStatus;
			reasonCode?: string;
			summary: string;
			outputState: OutputState;
			artifactId?: string;
			expiresAt?: number;
			durationMs?: number;
		};
	};
}

export const CHECKPOINT_DIR = "logs/tool-audit-active";
export const MAX_CHECKPOINTS = 256;
export const DEFAULT_APPROVAL_TTL_MS = 300_000;

/** 绑定/动作摘要（stateDir 私钥域 HMAC）。 */
export function digestOf(stateDir: string, parts: string[]): string {
	return createHmac("sha256", `minipibot-binding:${stateDir}`).update(parts.join("|")).digest("hex");
}
