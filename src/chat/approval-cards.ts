import type { CommandTerminal } from "../../tools/coding-exec.ts";
import { createHash } from "node:crypto";
import type { InvocationReceipt } from "../agent/invocation-types.ts";
import type { WorkspaceTaskPlan } from "./approval-envelope.ts";
import { countScriptApprovals } from "./approval-stats.ts";
import { spillResult } from "../infra/spillover.ts";
import { MAX_SCRIPT_CHARS, type ScriptRepair, type ShellScriptResult } from "../../tools/script-shell.ts";
import type { ExecutionSnapshot } from "../../tools/coding-backend.ts";
import type { TrashCtx } from "../infra/trash.ts";
import { riskBadge } from "../../tools/risk.ts";
import type { ApprovalRules } from "./approval-rules.ts";
import type { ApprovalUndoStore } from "./approval-undo.ts";
import { ICON, NUM, OPT, RISK } from "./ui.ts";
import { classifierPlatform } from "../../tools/bash.ts";

export interface ApprovalMessage {
	chatKey: string;
	fromUserid: string;
	isGroup: boolean;
}

/**
 * 审批结局事件（R1，BRD-001）：四类结局（执行/拒绝/超时/被替换）发生时回调宿主，
 * 由宿主把摘要写入对应 chatKey 的会话上下文——治「模型认知停留在等待批准」的结构性漂移。
 */
export interface ApprovalOutcomeEvent {
	denyReason?: string;
	chatKey: string;
	kind: "executed" | "approved_only" | "approved_failed" | "unknown" | "denied" | "expired" | "superseded";
	/** 待批内容形态（命令/脚本/挂载授权/任务工作单/自修发布/计划卡/受管操作）。 */
	pendingKind: PendingKind;
	/** 待批内容摘要（命令文本或脚本首段，截断）。 */
	command: string;
	/** executed 时：执行回执摘要（截断）。 */
	result?: string;
	exitCode?: number | null;
	terminal?: CommandTerminal;
}

/** BRD-014 R9 遥测缝（serve 注入 ApprovalStats 适配器；缺省零遥测）。 */
export interface ApprovalTelemetry {
	noteCardPushed(chatKey: string): boolean;
	nextCardDelay?(chatKey: string): number;
	noteApprove(chatKey: string, latencyMs: number): boolean;
	recordDecision(kind: "approved" | "denied" | "expired", durationMs: number): void;
	recordCardIssued(): void;
	recordReviewerAgreement(match: boolean): void;
	recordFamilyDecision(family: string, workspaceRoot: string, approved: boolean): void;
	familyCounts(family: string, workspaceRoot: string, windowMs: number): { approvals: number; denies: number };
	/** BRD-042 R4：kind=script 批准终态埋点（sha = scriptApprovalHash(pending.command)）；每 pending 恰一次。 */
	recordScriptApproval?(sha: string): void;
	/** 返回审批统计摘要文案（供 /approvals stats 直接展示）。 */
	summary?: (days?: number) => string;
}

/** BRD-014 R2 同步等待结局。fallback = 挂起上限已满，回退异步模式（receipt 为既有 request() 结果）。 */
export type WaitOutcome =
	| { status: "approved"; output: string; exitCode: number | null; terminal?: CommandTerminal }
	| { status: "granted" }
	| { status: "denied"; reason?: string }
	| { status: "expired" }
	| { status: "aborted" }
	| { status: "fallback"; receipt: string | null };

/** BRD-009 R3：审批执行回执双形态——用户直答与模型侧回执分离（溢出落盘时模型侧换桩）。 */
export interface ExecutedReply {
	/** 用户直答（/approve 的返回值）。成功只发简短回执；失败保留内联。 */
	reply: string;
	/** 模型侧回执（结局 note 与同步等待器用）；缺省 = reply。 */
	modelResult?: string;
	exitCode?: number | null;
	terminal?: CommandTerminal;
	approvedOnly?: boolean;
}

export function managedApprovalReply(receipt: InvocationReceipt): ExecutedReply {
	if (receipt.status === "succeeded") return { reply: receipt.summary, approvedOnly: receipt.executionStarted === false };
	return {
		reply: `${receipt.status}${receipt.reasonCode ? `（${receipt.reasonCode}）` : ""}：${receipt.summary}`,
		exitCode: 1,
		terminal: receipt.status === "cancelled" ? "cancelled" : receipt.status === "rejected" ? "rejected_security" : "tool_error",
	};
}

export interface ApprovalGateOptions {
	stateDir: string;
	isAllowed: (meta: ApprovalMessage) => boolean;
	execute: (command: string) => Promise<string | ExecutedReply>;
	executeCoding?: (command: string, snapshot: ExecutionSnapshot, signal?: AbortSignal, chatKey?: string) => Promise<string | ExecutedReply>;
	executeScript?: (script: string) => Promise<ShellScriptResult | string>;
	repairScript?: ScriptRepair;
	push?: (chatKey: string, text: string) => Promise<void> | void;
	onOutcome?: (event: ApprovalOutcomeEvent) => void;
	resumeNotify?: () => boolean;
	mountGranted?: (host: string, chatKey: string, workspaceRoot?: string, mode?: "ro" | "rw") => boolean;
	executeMount?: (mount: { command: string; chatKey: string; workspaceRoot?: string; mode: "ro" | "rw"; scope: "once" | "session" | "always" }) => Promise<string>;
	executeTask?: (taskId: string) => Promise<string>;
	executeRepair?: (repairId: string) => Promise<string>;
	executePlan?: (plan: WorkspaceTaskPlan & { chatKey: string }) => Promise<string>;
	sandboxNote?: () => string | undefined;
	telemetry?: ApprovalTelemetry;
	rules?: ApprovalRules;
	undo?: ApprovalUndoStore;
	/** 001-trash-mechanism：trash 门禁上下文（serve-approval 装配单点注入；缺省 = off 恒等现状——BR-005）。 */
	trash?: TrashCtx;
	resolveWorkspaceRoot?: (chatKey: string) => string | undefined;
	validateCodingBackend?: (snapshot: ExecutionSnapshot, signal?: AbortSignal, chatKey?: string) => string | undefined | Promise<string | undefined>;
	pendingMax?: number;
	waitLimit?: number;
	now?: () => number;
	pendingTtlMs?: number;
	sessionTtlMs?: number;
	maxAlways?: number;
}

/** 待批内容形态（command/script/mount/task/repair/plan 为基线；managed 为 BRD-008 受管卡）。 */
export type PendingKind = "command" | "script" | "mount" | "task" | "repair" | "plan" | "managed";

export interface Waiter {
	resolve: (outcome: WaitOutcome) => void;
	timer?: ReturnType<typeof setTimeout>;
	suspend?: () => void;
	resume?: () => void;
	signal?: AbortSignal;
	onAbort?: () => void;
	settled: boolean;
}

export interface PendingCommand {
	chatKey: string;
	seq: number;
	command: string;
	kind: PendingKind;
	mode?: "ro" | "rw";
	mountWorkspaceRoot?: string;
	scope?: string;
	expires: number;
	createdAt: number;
	ttlMs?: number;
	goal?: string;
	repairs?: number;
	extensions: number;
	reminded?: boolean;
	pushedAt?: number;
	risk?: { risk: "low" | "medium" | "high"; reversible: boolean };
	impact?: string;
	snapshot?: ExecutionSnapshot;
	verdict?: "allow" | "deny" | "ask";
	waiter?: Waiter;
	quiet?: boolean;
	authorizationOnly?: boolean;
	plan?: WorkspaceTaskPlan;
	test?: (result: ShellScriptResult) => Promise<string>;
	validateTrial?: () => Promise<boolean>;
	approvalId?: string;
	executeManaged?: (scope: "once" | "session" | "always") => Promise<string | ExecutedReply>;
	/** managed：拒绝/超时/替换/清空时回调宿主释放受管检查点（不可持久化）。 */
	denyManaged?: () => void;
	allowedScopes?: Array<"once" | "session" | "always">;
}

export interface OutcomeRecord {
	kind: ApprovalOutcomeEvent["kind"];
	command: string;
	at: number;
}

export const DEFAULT_PENDING_TTL_MS = 300_000;
export const DEFAULT_SESSION_TTL_MS = 30 * 60_000;
export const DEFAULT_MAX_ALWAYS = 100;
export const MAX_COMMAND_DISPLAY = 400;
export const MAX_SCRIPT_REPAIRS = 2;
export const DEFAULT_PENDING_MAX = 5;
export const DEFAULT_WAIT_LIMIT = 1;
export const LATER_MAX_TOTAL_MS = 2 * 60 * 60_000;
export const LATER_MAX_EXTENSIONS = 2;
export const REMIND_BEFORE_MS = 60_000;
export const SUMMARY_MERGE_WINDOW_MS = 3_000;
export const MAX_PERSISTED = 20;
export const MAX_HISTORY = 256;
export const MAX_SETTLED_IDS = 128;
export const APPROVAL_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const UNDO_HINT = `\n\n${ICON.undo} 如需撤销本次改动，10 分钟内回复 /undo <编号>（仅覆盖工作区文件）。`;

const MAX_SCRIPT_DISPLAY = 600;
const SCRIPT_WHY = "shell 脚本是任意执行面——可创建子进程、修改文件，不经命令级白名单审查；本次批准仅对这一份脚本一次性生效。";
const NUMERIC_HINT = "\n\n快捷回复：1 = 批准本次 · 2 = 本会话放行 · 0 = 拒绝";

/** 脚本保持换行/缩进（shell 语义），仅去首尾空白并截断到工具同款上限。 */
export function normalizeScript(script: string): string {
	return script.trim().slice(0, MAX_SCRIPT_CHARS);
}

/** BRD-042 R4：脚本审批内容身份（sha256，规范化与 pending 存储同源——normalizeScript）。
 *  批准埋点（gate finishExecution）与卡尾查询（scriptApprovalUpgradeHint）共用，
 *  防两侧规范化漂移导致计数与建议对不上同一份脚本。 */
export function scriptApprovalHash(script: string): string {
	return createHash("sha256").update(normalizeScript(script), "utf8").digest("hex");
}

/** 相对时间（落空文案用）：刚刚/N 分钟前/N 小时前/N 天前。 */
export function relativeTime(deltaMs: number): string {
	const s = Math.max(0, Math.round(deltaMs / 1000));
	if (s < 60) return "刚刚";
	if (s < 3600) return `${Math.round(s / 60)} 分钟前`;
	if (s < 86_400) return `${Math.round(s / 3600)} 小时前`;
	return `${Math.round(s / 86_400)} 天前`;
}

/** 时长解析（/approve later [30m|1h|90s|25]；纯数字按分钟）。 */
export function parseDuration(text: string): number | undefined {
	const trimmed = text.trim().toLowerCase();
	if (!trimmed) return undefined;
	const match = /^(\d+)(s|m|h|min|minutes?|秒|分|小时)?$/.exec(trimmed);
	if (!match) return undefined;
	const value = Number(match[1]);
	const unit = match[2] ?? "m";
	const factor = unit === "s" || unit === "秒" ? 1000
		: unit === "h" || unit === "小时" ? 3_600_000
		: 60_000;
	return value * factor;
}

/** 用户侧简短摘要：只从输出里挑几行关键信息，不贴原文（JSON/Markdown/log 整段不返回）。 */
function summaryLines(output: string, maxLines = 3, maxChars = 240): string {
	const flat = output.replace(/\r/g, "").trim();
	if (!flat) return "";
	if (flat.startsWith("{") || flat.startsWith("[")) {
		// JSON 输出：不展示原文，只给出大小与错误字段（若有）。
		try {
			const doc = JSON.parse(flat) as { error?: unknown; msg?: unknown; message?: unknown };
			const err = doc?.error ?? doc?.msg ?? doc?.message;
			return typeof err === "string" && err.trim() ? `异常：${err.trim().slice(0, maxChars)}` : "";
		} catch {
			return "";
		}
	}
	const lines = flat.split("\n").filter((line) => line.trim());
	if (!lines.length) return "";
	// 临时文件/中间产物路径不入用户摘要（如 /tmp/…、tmp/spillover/…）。
	const visible = lines.filter((line) => !/(^|[\s"'`(])(\/tmp\/|tmp[\\/](spillover|scripts|coding)[\\/])/.test(line));
	const picked = (visible.length ? visible : lines).slice(0, maxLines).join(" / ");
	return picked.length > maxChars ? `${picked.slice(0, maxChars)}…` : picked;
}

/** BRD-009 R3：审批执行回执格式化（execute 的成功/失败共用）。 */
export function formatExecutedReply(opts: {
	command: string;
	output: string;
	ok: boolean;
	reason?: string;
	stateDir: string;
	maxChars: number;
}): ExecutedReply {
	const statusLine = opts.ok
		? `${ICON.ok} 已执行：${opts.command}`
		: `${ICON.error} 命令执行失败（${opts.reason ?? "未知错误"}）：`;
	const inline = `${statusLine}\n\n${opts.output ? opts.output.slice(0, 20_000) : "（无输出）"}`;
	// 用户直答只给简短关键摘要（失败时补一行原因）；输出原文仅留给模型侧（modelResult）。
	const brief = summaryLines(opts.output);
	const reply = opts.ok
		? `${ICON.ok} 已执行：${opts.command}（输出已回传，结论随后发你）`
		: `${statusLine}${brief ? ` 摘要：${brief}` : ""}`;
	const spill = spillResult({
		stateDir: opts.stateDir,
		tool: "approval",
		output: opts.output,
		maxChars: opts.maxChars,
		previewChars: 400,
		hint: "可用白名单只读命令（cat / head / tail）按该路径分页查看全文",
	});
	return { reply, modelResult: spill ? `${statusLine}\n\n${spill.stub}` : inline };
}

/** R2：卡片直推后的工具结果回执——模型知情但不再转述卡片内容，也不重复提交。 */
export function approvalAck(command: string, kind: PendingKind, wakeup: boolean, seq?: number): string {
	const label = kind === "script" ? "脚本" : kind === "mount" ? "目录挂载授权" : kind === "task" ? "任务工作单" : kind === "repair" ? "自修发布" : kind === "plan" ? "任务计划" : kind === "managed" ? "受管操作" : "命令";
	const display = command.replaceAll("`", "'").slice(0, 120);
	const num = seq !== undefined ? `#${seq} ` : "";
	const sync = wakeup
		? "处理结果（授权生效/执行回执/取消/超时）会以系统通知注入你的会话，并在通知到达时自动唤醒你一轮——届时请当轮直接给出执行结论（成功/失败/关键数字），不要等待用户催促，也不要先处理无关话题。"
		: "处理结果（授权生效/执行回执/取消/超时）会以系统通知注入你的会话（随下一条用户消息生效），届时请直接给出执行结论。";
	const managedNote = kind === "managed" ? "该操作需用户显式回复 /approve <审批 ID>（卡内嵌 ID）才会执行；裸 /approve 不结算。" : "";
	return `${ICON.queue} 审批卡已直接发送给用户，等待处理：${label} ${num}\`${display}\`。` +
		`用户会回复 /approve（或 /approve <编号>）、/approve all（批量，不含高风险）、/approve session、/approve always 或 /deny；${sync}${managedNote}` +
		`在收到结果前请勿重复提交该请求，也不要在回复中重复完整审批卡内容；用户问到其他事可正常处理。`;
}

/** R1：审批结局 → 注入模型会话的摘要文本。 */
export function approvalOutcomeNote(event: ApprovalOutcomeEvent): string {
	const what = `你此前请求审批的${event.pendingKind === "script" ? "脚本" : event.pendingKind === "mount" ? "目录挂载授权" : event.pendingKind === "task" ? "任务工作单" : event.pendingKind === "repair" ? "自修发布" : event.pendingKind === "plan" ? "任务计划" : event.pendingKind === "managed" ? "受管操作" : "命令"}（\`${event.command.replaceAll("`", "'").slice(0, 120)}\`）`;
	switch (event.kind) {
		case "executed": {
			const detail = (event.result ?? "（无输出）").replaceAll("`", "'");
			const spillHint = event.result?.includes("tmp/spillover/")
				? "回执含溢出落盘路径——可用白名单只读命令（cat / head / tail）按路径分页查看全文后再下结论。" : "";
			return `${what}已被用户批准并已执行。回执摘要：${detail.slice(0, 1400)}。` +
				`${spillHint}请基于该回执当轮直接给出执行结论（成功/失败/关键数字），不要先处理无关话题，也不要等待用户催促；不要重复提交或重新执行该请求，也不要声称仍在等待批准。` +
				`回复用户只给关键摘要，不要原样返回 JSON/Markdown 原文，也不要展示临时结果或中间文件。`;
		}
		case "denied":
			if (event.denyReason) return `${what}已取消，未执行。用户修正意见：${event.denyReason}。请按意见调整方案。`;
			return `${what}已被用户取消（/deny），未执行。除非用户明确要求，否则不要再次提交同一请求。`;
		case "expired":
			return `${what}已因超时自动取消（用户未在限期内回复 /approve），未执行。请本轮直接告知用户审批已超时取消；若仍需完成该任务，待用户确认后再重新发起。`;
		case "superseded":
			return `${what}已被你的新审批请求替换，旧请求未执行，无需再关注。`;
		case "approved_failed":
			return `${what}已获批准，执行未成功结算。回执摘要：${(event.result ?? "无回执").slice(0, 1400)}。请按回执汇报结局并核对可能存在的部分副作用。`;
		case "approved_only":
			return `${what}已获批准，实际执行仍待发起。请按宿主回执继续：${(event.result ?? "无回执").slice(0, 1400)}。`;
		case "unknown":
			return `${what}已获批准，重启后执行结果待核对。请核对现场再决定是否重新发起。`;
	}
}

/** 审批卡展示围栏：win32 用 cmd 方言标签，POSIX 保持 bash（模型在对应平台编写的脚本方言）。 */
export function shellFenceLabel(): "cmd" | "bash" {
	return classifierPlatform() === "windows" ? "cmd" : "bash";
}

/** BRD-009 R2：结局分类唤醒策略。 */
export function shouldResumeOnApproval(event: ApprovalOutcomeEvent): boolean {
	return (event.kind === "denied" && !!event.denyReason) || event.kind === "expired" || ((event.kind === "executed" || event.kind === "approved_only" || event.kind === "approved_failed")
		&& event.pendingKind !== "task" && event.pendingKind !== "repair" && event.pendingKind !== "plan");
}

export function approvalIdLine(approvalId?: string): string {
	return approvalId ? `\n${ICON.id} 审批 ID：\`${approvalId}\`（也可显式回复 /approve ${approvalId} 或 /deny ${approvalId}）` : "";
}

export function formatApprovalCommand(command: string): string {
	const fence = "`".repeat(1 + (command.match(/`+/g) ?? []).reduce((max, run) => Math.max(max, run.length), 2));
	return `${fence}${shellFenceLabel()}\n${command}\n${fence}`;
}

export function formatApprovalContext(snapshot: ExecutionSnapshot): string {
	const target = snapshot.backendTargetLabel ? ` ${snapshot.backendTargetLabel}` : "";
	return `后端 ${snapshot.backend}${target}，目录 ${snapshot.cwd}`;
}

export function approvalCard(command: string, why?: string, ttlMs = DEFAULT_PENDING_TTL_MS, supersededNote?: string, sandboxNote?: string, risk?: PendingCommand["risk"], impact?: string): string {
	const display = formatApprovalCommand(command);
	const reason = why ?? "白名单未命中（命令审批模式已开启）";
	const header = supersededNote ? `${supersededNote}\n\n` : "";
	// [修改·已验证零改动] riskLine 透传渲染：trash 标注文本已由 assessPendingRisk 经
	// trashImpactAnnotation（captureVerdict 单点）拼入 impact 字符串，此处随既有
	// 「影响预览」行透传，不做二次判定（BR-007 标注与执行同源；TC-0014 卡面结构回归
	// 钉死「标注是唯一差异」）。off 态 impact 无标注 → 卡面逐字节现状（BR-005）。
	const riskLine = risk && risk.risk !== "low" ? `\n${riskBadge(risk)}${impact ? `\n${ICON.note} 影响预览：${impact}` : ""}\n` : "";
	return `${header}${ICON.warn} MiniPiBot 想执行以下命令，需要你的确认：\n\n${ICON.shell}\n${display}\n${riskLine}\n${ICON.warn} 标记原因：${reason}\n`
		+ `${sandboxNote ? `\n${ICON.warn} ${sandboxNote}\n` : ""}\n`
		+ `${NUM["1"]} ${OPT.approve} 仅本次执行：/approve\n`
		+ `${NUM["2"]} ${OPT.session} 本会话放行该命令：/approve session\n`
		+ `${NUM["3"]} ${OPT.always} 永久放行：/approve always\n`
		+ `${NUM["0"]} ${OPT.deny} 取消：/deny\n`
		+ `\n${ICON.timer} ${Math.round(ttlMs / 1000)} 秒内未回复将自动取消，不会执行。${NUMERIC_HINT}`;
}

export function summaryCard(pendings: PendingCommand[], ttlMs: number, extraNote?: string, sandboxNote?: string): string {
	const lines = pendings.map((p) => {
		const icon = p.risk?.risk === "high" ? RISK.high : p.risk?.risk === "medium" ? RISK.medium : p.risk?.risk === "low" ? RISK.low : ICON.shell;
		const display = p.kind === "command" ? `\n${formatApprovalCommand(p.command)}` : `\`${p.command.replaceAll("`", "'").slice(0, 160)}\``;
		const kindLabel = p.kind === "script" ? "脚本" : p.kind === "mount" ? "挂载" : p.kind === "task" ? "工作单" : p.kind === "repair" ? "自修" : p.kind === "plan" ? "计划" : p.kind === "managed" ? "受管" : "";
		const idSuffix = p.kind === "managed" && p.approvalId ? `（需 /approve ${p.approvalId}）` : "";
		return `#${p.seq} ${icon} ${kindLabel ? `${kindLabel} ` : ""}${display}${idSuffix}${p.snapshot ? `\n${formatApprovalContext(p.snapshot)}` : ""}${p.impact ? `\n${p.impact}` : ""}`;
	});
	const highCount = pendings.filter((p) => p.risk?.risk === "high" || p.kind === "script" || p.kind === "task" || p.kind === "repair" || p.kind === "plan" || p.kind === "managed").length;
	return `${ICON.warn} MiniPiBot 有 ${pendings.length} 项请求等待你的确认：\n\n${lines.join("\n")}\n`
		+ `${sandboxNote ? `\n${ICON.warn} ${sandboxNote}\n` : ""}\n`
		+ `${OPT.approve} 批量批准（不含高风险/计划/工作单）：/approve all\n`
		+ "逐条处理：/approve <编号> · /approve session <编号> · /approve always <编号> · /deny <编号>\n"
		+ "受管操作：/approve <编号> 或 /approve <审批 ID>\n"
		+ "稍后处理：/approve later 30m（最多延期 2 次、总窗口 2 小时）\n"
		+ `${OPT.deny} 全部取消：/deny all\n`
		+ `${highCount ? `\n${ICON.warn} ${highCount} 项为高风险/计划/受管类，需逐条确认，/approve all 不会包含它们。\n` : ""}`
		+ `${extraNote ? `\n${extraNote}\n` : ""}`
		+ `\n${ICON.timer} 各项将按各自期限自动取消（默认 ${Math.round(ttlMs / 1000)} 秒），未批准不会执行。`;
}

export function mountApprovalCard(host: string, mode: "ro" | "rw", why?: string, ttlMs = DEFAULT_PENDING_TTL_MS, supersededNote?: string): string {
	const reason = why ?? "编码沙箱外目录访问需显式授权：沙箱内可见文件系统由挂载表决定，目录内敏感文件始终遮蔽（授权不豁免遮蔽）";
	const header = `${ICON.warn} MiniPiBot 请求为编码沙箱挂载外部目录，需要你的确认：\n\n${ICON.folder} ${host}（沙箱内 ${mode === "rw" ? "读写" : "只读"}）\n\n${ICON.warn} 标记原因：${reason}`;
	return `${supersededNote ? `${supersededNote}\n\n` : ""}${header}\n\n`
		+ `${NUM["1"]} ${OPT.approve} 仅本次：/approve\n`
		+ `${NUM["2"]} ${OPT.session} 本会话放行该目录：/approve session\n`
		+ `${NUM["3"]} ${OPT.always} 永久授权（sandbox-grants.json）：/approve always\n`
		+ `${NUM["0"]} ${OPT.deny} 取消：/deny\n\n`
		+ `${ICON.timer} ${Math.round(ttlMs / 1000)} 秒内未回复将自动取消，不会挂载。`;
}

export function managedApprovalCard(action: string, why?: string, ttlMs = DEFAULT_PENDING_TTL_MS, supersededNote?: string, approvalId?: string): string {
	const display = action.replaceAll("`", "'").slice(0, MAX_COMMAND_DISPLAY);
	const reason = why ?? "受管操作需要确认（白名单/授权策略）";
	const header = supersededNote ? `${supersededNote}\n\n` : "";
	return `${header}${ICON.warn} MiniPiBot 想执行以下受管操作，需要你的确认：\n\n${ICON.gear} ${display}\n\n${ICON.warn} 标记原因：${reason}\n\n`
		+ `${NUM["1"]} ${OPT.approve} 仅本次执行：/approve ${approvalId ?? "<审批 ID>"}\n`
		+ `${NUM["0"]} ${OPT.deny} 取消：/deny ${approvalId ?? "<审批 ID>"}\n\n`
		+ `${approvalIdLine(approvalId)}\n`
		+ `${ICON.timer} ${Math.round(ttlMs / 1000)} 秒内未回复将自动取消，不会执行。`;
}

/** BRD-042 R4 卡尾升格建议：同款脚本（同哈希）此前已批准 ≥1 次（即本次为第 2+ 次同款）→
 *  追加到 why（1.1.0 hint 通道）后的建议文案；计数 0 → undefined（零新增文案，回归安全）。
 *  N 卡禁止态的统计版信号（检测器版 = 1.1.0 solidifiedWrapperHint）。 */
export function scriptApprovalUpgradeHint(stateDir: string, script: string): string | undefined {
	const count = countScriptApprovals(stateDir, scriptApprovalHash(script));
	if (count < 1) return undefined;
	return `同款脚本此前已批准 ${count} 次——若是技能包装可 /skill solidify 后经 run_adopted_skill 免审批；命令族可 propose_plan 一族一票。`;
}

export function scriptApprovalCard(script: string, isRepair = false, why?: string, ttlMs = DEFAULT_PENDING_TTL_MS, supersededNote?: string, sandboxNote?: string, risk?: PendingCommand["risk"], impact?: string): string {
	const fence = (() => { const longestRun = (script.match(/`+/g) ?? []).reduce((max, run) => Math.max(max, run.length), 2); return "`".repeat(longestRun + 1); })();
	const body = script.length > MAX_SCRIPT_DISPLAY ? script.slice(0, MAX_SCRIPT_DISPLAY) + `\n…（脚本过长，仅显示前 ${MAX_SCRIPT_DISPLAY} 字符；批准后按完整脚本执行）` : script;
	const reason = why ?? SCRIPT_WHY;
	const header = `${isRepair ? `${ICON.warn} 请审核修订后的脚本：` : `${ICON.warn} MiniPiBot 想执行以下脚本，需要你的确认：`}${supersededNote ? `\n\n${supersededNote}` : ""}`;
	// BRD-050 R3：脚本卡语义风险预览——与命令卡 approvalCard 同一 riskLine 形态
	//（impact 由 assessScriptRisk 聚合，trash 可恢复性标注与执行拦截同源单点）。
	const riskLine = risk && risk.risk !== "low" ? `\n${riskBadge(risk)}${impact ? `\n${ICON.note} 影响预览：${impact}` : ""}\n` : "";
	return `${header}\n\n${fence}${shellFenceLabel()}\n${body}\n${fence}\n${riskLine}\n${ICON.warn} 标记原因：${reason}\n`
		+ `${sandboxNote ? `\n${ICON.warn} ${sandboxNote}\n` : ""}\n`
		+ `${NUM["1"]} ${OPT.approve} 仅本次执行：/approve\n`
		+ `${NUM["2"]} ${OPT.session} 本会话放行该脚本：/approve session\n`
		+ `${NUM["3"]} ${OPT.always} 永久放行：/approve always\n`
		+ `${NUM["0"]} ${OPT.deny} 取消：/deny\n\n`
		+ `${ICON.timer} ${Math.round(ttlMs / 1000)} 秒内未回复将自动取消，不会执行。`;
}

export function planApprovalCard(plan: WorkspaceTaskPlan): string {
	const steps = plan.steps.slice(0, 10).map((s, i) => `${i + 1}. ${s.slice(0, 120)}`).join("\n");
	const cmds = plan.expectedCommands.slice(0, 10).map((c) => `\`${c.slice(0, 80)}\``).join("、") || "（无）";
	const checks = plan.verificationCommands?.map((cmd) => `    ${cmd}`).join("\n");
	const paths = plan.paths.slice(0, 8).map((p) => `\`${p.slice(0, 80)}\``).join("、") || "（未声明）";
	return `${ICON.warn} MiniPiBot 提出以下任务计划，批准后在信封范围内自动放行对应命令：\n\n`
		+ `${ICON.target} 目标：${plan.goal.slice(0, 200)}\n\n`
		+ `${ICON.steps} 步骤：\n${steps}\n\n`
		+ `${ICON.shell} 预计命令族：${cmds}\n（信封内自动放行；删除类/网络外发类永不自动放行，信封外仍逐条审批）\n\n`
		+ (checks ? `交付验收命令（在该工作区执行）：\n\n${checks}\n\n` : "")
		+ `${ICON.folder} 工作区：${plan.workspaceRoot}\n路径范围：${paths}\n\n`
		+ `${NUM["1"]} ${OPT.approve} 批准计划：/approve\n`
		+ `${NUM["0"]} ${OPT.deny} 取消：/deny\n\n`
		+ `${ICON.timer} 期内未回复将自动取消。`;
}

export function renderManagedQuery(pending: PendingCommand, now: number, isDeny = false): string {
	const remaining = Math.max(0, Math.round((pending.expires - now) / 1000));
	const display = pending.command.replaceAll("`", "'").slice(0, 200);
	const id = pending.approvalId ?? "";
	return `${ICON.queue} 当前有一条待批操作等待确认：${display}\n` +
		`${ICON.timer} 约 ${remaining} 秒后自动取消。\n` +
		`${ICON.ok} 批准请回复：/approve${id ? `（显式带上审批 ID：/approve ${id}）` : ""}\n` +
		`${NUM["0"]} 取消请回复：/deny${id ? ` ${id}` : ""}\n` +
		`（裸 ${isDeny ? "/deny" : "/approve"} 不结算该受管操作；本回复不改变待批状态与期限。）`;
}

export function describePendingCommands(list: PendingCommand[], now: () => number): string | undefined {
	if (!list.length) return undefined;
	const render = (p: PendingCommand): string => {
		const remaining = Math.max(0, Math.round((p.expires - now()) / 1000));
		const display = p.command.replaceAll("`", "'").slice(0, 100);
		const kindLabel = p.kind === "script" ? "脚本" : p.kind === "mount" ? "目录挂载授权" : p.kind === "task" ? "任务工作单" : p.kind === "repair" ? "自修发布" : p.kind === "plan" ? "任务计划" : p.kind === "managed" ? "受管操作" : "命令";
		const idSuffix = p.kind === "managed" && p.approvalId ? `；批准/取消需显式回复 /approve ${p.seq} 或 /approve ${p.approvalId}（裸 /approve 不结算）` : "";
		return `#${p.seq} ${kindLabel} \`${display}\`（约 ${remaining} 秒后自动取消）${idSuffix}`;
	};
	if (list.length === 1) {
		const p = list[0]!;
		return `${ICON.queue} 当前有一条待批审批等待用户处理：${render(p)}。` +
			`若用户本轮消息与此相关，请勿重复提交同一请求，可提醒用户回复 /approve（或 /approve ${p.seq}）；与此无关则正常回答用户的问题。`;
	}
	return `${ICON.queue} 当前有 ${list.length} 项待批审批等待用户处理：\n${list.map(render).join("\n")}。` +
		"若用户本轮消息与此相关，请勿重复提交同一请求，可提醒用户回复 /approve all（不含高风险）或逐条 /approve <编号>；与此无关则正常回答用户的问题。";
}

/** 统一拼装单张审批卡（push 与模型转述共用）。 */
export function renderPendingCard(pending: PendingCommand, opts: {
	card?: string; why?: string; ttlMs: number; supersededNote?: string; sandboxNote?: string; withPlanTtl?: boolean;
}): string {
	const idLine = approvalIdLine(pending.approvalId);
	if (opts.card) {
		return `${opts.supersededNote ? `${opts.supersededNote}\n\n` : ""}${opts.card}${idLine}\n\n${ICON.timer} ${Math.round(opts.ttlMs / 1000)} 秒内未回复将自动取消，不会执行。`;
	}
	if (pending.kind === "script") {
		return `${scriptApprovalCard(pending.command, false, opts.why, opts.ttlMs, opts.supersededNote, opts.sandboxNote, pending.risk, pending.impact)}${idLine}`;
	}
	if (pending.kind === "mount") {
		return `${mountApprovalCard(pending.command, pending.mode ?? "ro", opts.why, opts.ttlMs, opts.supersededNote)}${idLine}`;
	}
	if (pending.kind === "plan" && pending.plan) {
		const ttlSuffix = opts.withPlanTtl ? `\n\n${ICON.timer} ${Math.round(opts.ttlMs / 1000)} 秒内未回复将自动取消，不会执行。` : "";
		return `${opts.supersededNote ? `${opts.supersededNote}\n\n` : ""}${planApprovalCard(pending.plan)}${idLine}${ttlSuffix}`;
	}
	if (pending.kind === "managed") {
		return `#${pending.seq} · /approve ${pending.seq} · /deny ${pending.seq}\n` + managedApprovalCard(pending.command, opts.why, opts.ttlMs, opts.supersededNote, pending.approvalId);
	}
	if (pending.authorizationOnly) {
		return `${ICON.warn} Claude 请求本次授权 #${pending.seq} · ${opts.why}
${formatApprovalCommand(pending.command)}
/approve ${pending.seq} · /deny ${pending.seq} <意见>
单项待批时回复 1 允许、0 拒绝。有效期 ${Math.round(opts.ttlMs / 1000)} 秒。`;
	}
	const execution = pending.snapshot ? formatApprovalContext(pending.snapshot) : undefined;
	const context = [opts.sandboxNote, execution].filter(Boolean).join(" · ");
	return `${approvalCard(pending.command, opts.why, opts.ttlMs, opts.supersededNote, context, pending.risk, pending.impact)}${idLine}`;
}
