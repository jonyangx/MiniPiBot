import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { readConfigObjectSafe, writeJsonAtomic } from "../config/config-files.ts";
import { readRuntimeSection, updateRuntimeSection } from "../config/runtime-config.ts";
import { spillResult } from "../infra/spillover.ts";
import { MAX_SCRIPT_CHARS, type ScriptRepair, type ShellScriptResult } from "../../tools/script-shell.ts";
import { commandScopeMatches } from "../../tools/bash.ts";
import { snapshotInvalidReason, type ExecutionSnapshot } from "../../tools/coding-backend.ts";
import { assessRisk, collectAffectedPaths, impactPreview, parseCommandSegments, riskBadge } from "../../tools/risk.ts";
import { familyKey } from "./approval-stats.ts";
import type { ApprovalRules } from "./approval-rules.ts";
import { listWorkspaceFilesUnder, type ApprovalUndoStore } from "./approval-undo.ts";
import { log } from "../infra/logger.ts";
import { ICON } from "./ui.ts";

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
	chatKey: string;
	kind: "executed" | "denied" | "expired" | "superseded";
	/** 待批内容形态（命令/脚本/挂载授权/任务工作单/计划卡/受管操作）。 */
	pendingKind: "command" | "script" | "mount" | "task" | "plan" | "managed";
	/** 待批内容摘要（命令文本或脚本首段，截断）。 */
	command: string;
	/** executed 时：执行回执摘要（截断）。 */
	result?: string;
}

/** BRD-014 R9 遥测缝（serve 注入 ApprovalStats 适配器；缺省零遥测）。 */
export interface ApprovalTelemetry {
	noteCardPushed(chatKey: string): boolean;
	noteApprove(chatKey: string, latencyMs: number): boolean;
	recordDecision(kind: "approved" | "denied" | "expired", durationMs: number): void;
	recordCardIssued(): void;
	recordReviewerAgreement(match: boolean): void;
	recordFamilyDecision(family: string, workspaceRoot: string, approved: boolean): void;
	familyCounts(family: string, workspaceRoot: string, windowMs: number): { approvals: number; denies: number };
}

/** BRD-014 R2 同步等待结局。fallback = 挂起上限已满，回退异步模式（receipt 为既有 request() 结果）。 */
export type WaitOutcome =
	| { status: "approved"; output: string }
	| { status: "denied" }
	| { status: "expired" }
	| { status: "aborted" }
	| { status: "fallback"; receipt: string | null };

export interface ApprovalGateOptions {
	stateDir: string;
	isAllowed: (meta: ApprovalMessage) => boolean;
	/** 执行已批准的命令并返回格式化回执（运行方注入：超时/截断/退出码语义由运行方定义）。
	 *  BRD-009 R3：可返回 ExecutedReply 双形态——用户直答与模型侧回执分离；纯 string 向后兼容。
	 *  BRD-014 R1/D1：聊天白名单 bash 维持 stateDir 执行（宿主运维语义）。 */
	execute: (command: string) => Promise<string | ExecutedReply>;
	/** BRD-014 R1：编码命令按请求时快照执行（工作区 + 编码后端 + 编码超时预算）；
	 *  未注入时编码 pending 回退 execute（重启恢复的异步模式）。 */
	executeCoding?: (command: string, snapshot: ExecutionSnapshot) => Promise<string | ExecutedReply>;
	/** 执行已批准的 shell 脚本（run_shell_script 路径：宿主创建临时脚本文件并执行）；未注入时脚本审批回退 execute。 */
	executeScript?: (script: string) => Promise<ShellScriptResult | string>;
	repairScript?: ScriptRepair;
	/** R2：宿主直推审批卡到通道（绕过模型转述）；未注入时回退模型转述（卡片作为工具结果返回）。 */
	push?: (chatKey: string, text: string) => Promise<void> | void;
	/** R1：审批结局回调——宿主据此把结局摘要注入模型会话（approvalOutcomeNote 生成注入文本）。 */
	onOutcome?: (event: ApprovalOutcomeEvent) => void;
	/** BRD-009 R4：审批卡回执文案按唤醒开关如实描述（读点每次取值——热加载切换即时反映）；未注入按开（默认）。 */
	resumeNotify?: () => boolean;
	/** BRD-004 R3：挂载授权判定——request() 短路（静态/动态/持久授权已覆盖该目录时不出卡直接放行）。 */
	mountGranted?: (host: string) => boolean;
	/** BRD-004 R3：挂载授权生效回调（审批通过后宿主记录动态/持久授权）并返回确认文案。 */
	executeMount?: (mount: { command: string; mode: "ro" | "rw"; scope: "once" | "session" | "always" }) => Promise<string>;
	/** BRD-005 R1：任务工作单批准回调（宿主编排器启动整单执行）；command = 工作单 id。 */
	executeTask?: (taskId: string) => Promise<string>;
	/** BRD-014 R4：计划卡批准回调（宿主注册任务信封并返回确认文案）。 */
	executePlan?: (plan: { chatKey: string; goal: string; steps: string[]; expectedCommands: string[]; paths: string[] }) => Promise<string>;
	/** BRD-013 R5.4：gate-only 平台审批卡加注「本机无沙箱兜底」（每次出卡取值；沙箱激活时返回 undefined）。 */
	sandboxNote?: () => string | undefined;
	/** BRD-014 R9：遥测（出卡/决策/一致率/盲批/限流）；未注入零遥测。 */
	telemetry?: ApprovalTelemetry;
	/** BRD-014 R7：规则引擎（建议推送 / /approve rule 确认 / /approvals rules|revoke）。 */
	rules?: ApprovalRules;
	/** BRD-014 R6：撤销快照（工作区文件操作 /undo）。 */
	undo?: ApprovalUndoStore;
	/** BRD-014 R1：当前会话工作区 root（快照有效性校验用——工作区被切换后批准即失效）。 */
	resolveWorkspaceRoot?: (chatKey: string) => string | undefined;
	/** BRD-014 R3：每 chatKey 并存 pending 上限（默认 5，超出最旧按 expired 结算）。 */
	pendingMax?: number;
	/** BRD-014 R2：进程级同步挂起上限（默认 1——Pi 2GB 内存约束；超出回退异步模式）。 */
	waitLimit?: number;
	now?: () => number;
	pendingTtlMs?: number;
	sessionTtlMs?: number;
	maxAlways?: number;
}

/** 待批内容形态（command/script/mount/task/plan 为 BRD-014 基线；managed 为 BRD-008 受管卡）。 */
type PendingKind = "command" | "script" | "mount" | "task" | "plan" | "managed";

interface PendingCommand {
	chatKey: string;
	/** 短编号（每 chatKey 递增，持久化保持——重启恢复后编号不变）。 */
	seq: number;
	command: string;
	kind: PendingKind;
	/** mount：请求的权限模式。 */
	mode?: "ro" | "rw";
	/** 批准时记录的作用域（run 阶段传给 executeMount：once/session/always）。 */
	scope?: string;
	expires: number;
	createdAt: number;
	/** 本次 pending 实际使用的 TTL（BRD-012：审阅卡可携带单次 TTL；超时文案与 sweep 不再猜实例默认）。 */
	ttlMs?: number;
	goal?: string;
	repairs?: number;
	/** BRD-014 R8.2：/approve later 延期次数（上限 2）。 */
	extensions: number;
	/** BRD-014 R8.1：到期前提醒已推送。 */
	reminded?: boolean;
	/** 推卡时刻（R3 合并窗口 / R9 盲批延迟计算）。 */
	pushedAt?: number;
	/** BRD-014 R6：风险分级 + 影响预览（command kind 宿主确定性计算）。 */
	risk?: { risk: "low" | "medium" | "high"; reversible: boolean };
	impact?: string;
	/** BRD-014 R1：编码执行上下文快照（批准后按快照执行）。 */
	snapshot?: ExecutionSnapshot;
	/** reviewer 判决（R9 一致率；非持久化）。 */
	verdict?: "allow" | "deny" | "ask";
	/** BRD-014 R2：同步等待器（非持久化）。 */
	waiter?: Waiter;
	/** 同步等待模式下结局不再 onOutcome 回注（工具结果直接携带输出，避免双写主会话）。 */
	quiet?: boolean;
	/** BRD-014 R4：计划卡数据（kind=plan）。 */
	plan?: { goal: string; steps: string[]; expectedCommands: string[]; paths: string[] };
	test?: (result: ShellScriptResult) => Promise<string>;
	/** BRD-008：卡内嵌宿主生成的一次性审批 ID（显式 ID 才结算受管卡）。 */
	approvalId?: string;
	/** managed：受管执行闭包（只供本进程使用；显式批准后调用，scope 为批准作用域；不可持久化）。 */
	executeManaged?: (scope: "once" | "session" | "always") => Promise<string>;
	/** managed：作用域限制（binding.allowedScopes；缺省仅 once）。 */
	allowedScopes?: Array<"once" | "session" | "always">;
}

interface Waiter {
	resolve: (outcome: WaitOutcome) => void;
	timer?: ReturnType<typeof setTimeout>;
	/** 同步等待的挂起回调（暂停轮超时计时——runTurn timeoutPause）。 */
	suspend?: () => void;
	resume?: () => void;
	signal?: AbortSignal;
	onAbort?: () => void;
	settled: boolean;
}

/** 审批历史（R6）：每 chatKey 最近一次结局，供 /approve//deny 落空时给带原因的解释文案。 */
interface OutcomeRecord {
	kind: ApprovalOutcomeEvent["kind"];
	command: string;
	at: number;
}

/** 待批准 TTL：企微对话节奏（读卡→决策→输入）下 60s 太紧（用户在 60~120s 回复时 pending 已被 60s sweeper 清掉，
 * 落入「当前没有待批准」无解释文案——2026-12 修复）；默认 5 分钟，fail-closed 方向不变（不批不执行）。 */
const DEFAULT_PENDING_TTL_MS = 300_000;
const DEFAULT_SESSION_TTL_MS = 30 * 60_000;
const DEFAULT_MAX_ALWAYS = 100;
const MAX_COMMAND_DISPLAY = 400;
const MAX_SCRIPT_REPAIRS = 2;
/** BRD-014 R3/D3：每 chatKey 并存 pending 上限。 */
const DEFAULT_PENDING_MAX = 5;
/** BRD-014 R2/D2：进程级同步挂起上限（Pi 2GB 档）。 */
const DEFAULT_WAIT_LIMIT = 1;
/** BRD-014 R8.2：延期上限（总窗口 2h、最多 2 次）。 */
const LATER_MAX_TOTAL_MS = 2 * 60 * 60_000;
const LATER_MAX_EXTENSIONS = 2;
/** BRD-014 R8.1：到期前提醒提前量。 */
const REMIND_BEFORE_MS = 60_000;
/** BRD-014 R3.3：汇总卡合并窗口（同 chatKey 相邻请求合并为一张卡）。 */
const SUMMARY_MERGE_WINDOW_MS = 3_000;
/** 持久化 pending 总量上限（有界）。 */
const MAX_PERSISTED = 20;
/** BRD-014 R6.3：撤销提示。 */
const UNDO_HINT = "\n\n↩️ 如需撤销本次改动，10 分钟内回复 /undo <编号>（仅覆盖工作区文件）。";

/** R6.3 补记（评审修复 2026-12）：mv/cp 目标的新建文件扫描上下文（执行前后差集）。 */
interface CreatedScan {
	/** 目标（workspace 相对 POSIX 路径；可为 "" = workspace 根）。 */
	destRel: string;
	/** 执行前目标目录下已存在的文件（workspace 相对路径；目标不存在 = 空表）。 */
	preExisting: string[];
}

/** mv/cp 命令的目标扫描上下文（快照时计算）；非 mv/cp、目标越出工作区 → undefined。 */
function createdScanFor(segments: ReturnType<typeof parseCommandSegments>, workspaceRoot: string): CreatedScan | undefined {
	const seg = segments[0];
	if (!seg?.exec || (seg.exec !== "cp" && seg.exec !== "mv")) return undefined;
	const targets = seg.tokens.filter((t) => t && !t.startsWith("-"));
	const dest = targets[targets.length - 1];
	if (!dest) return undefined;
	const destAbs = path.resolve(workspaceRoot, dest);
	const rel = path.relative(workspaceRoot, destAbs);
	// 撤销承诺仅限工作区文件操作（D7）——目标越出工作区不扫描、不承诺
	if (rel.startsWith("..") || path.isAbsolute(rel)) return undefined;
	let preExisting: string[] = [];
	try {
		const st = fs.lstatSync(destAbs);
		if (st.isDirectory()) preExisting = listWorkspaceFilesUnder(workspaceRoot, rel.split(path.sep).join("/"));
		// 目标为已存在文件 = 覆盖写：内容备份需受影响清单支持（目的地不计入受影响源——既有定案），不在补记范围
	} catch { /* 目标不存在 → 执行后其下全部为新建 */ }
	return { destRel: rel.split(path.sep).join("/"), preExisting };
}

function normalizeCommand(command: string): string {
	return command.trim().replace(/\s+/g, " ").slice(0, 2048);
}

/** 脚本保持换行/缩进（shell 语义），仅去首尾空白并截断到工具同款上限。 */
function normalizeScript(script: string): string {
	return script.trim().slice(0, MAX_SCRIPT_CHARS);
}

/** 审批历史容量上限（每 chatKey 一条，LRU 式覆盖最旧）。 */
const MAX_HISTORY = 256;
/** BRD-008：已结算审批 ID 保留上限（容量/替换边界；淘汰后回统一失效提示）。 */
const MAX_SETTLED_IDS = 128;
/** BRD-008：卡内嵌审批 ID 形态（UUID；显式 ID 结算受管卡）。 */
const APPROVAL_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** BRD-009 R3：审批执行回执双形态——用户直答与模型侧回执分离（溢出落盘时模型侧换桩）。 */
export interface ExecutedReply {
	/** 用户直答（/approve 的返回值）。2026-12 输出纪律：成功只发简短回执（不内联输出原文）；失败保留内联。 */
	reply: string;
	/** 模型侧回执（结局 note 与同步等待器用）；缺省 = reply（emit 截断链照旧）。 */
	modelResult?: string;
}

/**
 * BRD-009 R3：审批执行回执格式化（execute 的成功/失败共用）。
 * 用户侧输出纪律（2026-12，取代旧「reply 内联 2 万」定案——与提示层 SHELL_OUTPUT_REPORT_RULE
 * 同一原则的宿主侧配套）：成功只发简短回执，原始输出经 modelResult（结局 note → 续跑轮）由模型
 * 总结后发给用户；失败保留内联（错误需用户可见，通常很短）。输出超溢出阈值
 * （MINIPIBOT_TOOL_RESULT_MAX_CHARS）时全文落盘 <stateDir>/tmp/spillover/，模型侧
 * 换紧凑桩（路径 + 首尾 400 字符预览 + cat 提示——chat 会话无 read 工具）；阈值内
 * modelResult 内联全文（与旧 emit 回退链等价，模型侧信息量不变）。
 */
export function formatExecutedReply(opts: {
	command: string;
	/** 完整输出（未截断；空串 = 无输出）。 */
	output: string;
	ok: boolean;
	/** 失败原因（ok=false 时的状态行内容）。 */
	reason?: string;
	stateDir: string;
	/** 溢出阈值（MINIPIBOT_TOOL_RESULT_MAX_CHARS）。 */
	maxChars: number;
}): ExecutedReply {
	const statusLine = opts.ok
		? `${ICON.ok} 已执行：${opts.command}`
		: `${ICON.error} 命令执行失败（${opts.reason ?? "未知错误"}）：`;
	const inline = `${statusLine}\n\n${opts.output ? opts.output.slice(0, 20_000) : "（无输出）"}`;
	const reply = opts.ok ? `${ICON.ok} 已执行：${opts.command}（输出已回传，结论随后发你）` : inline;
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
function approvalAck(command: string, kind: PendingKind, wakeup: boolean, seq?: number): string {
	const label = kind === "script" ? "脚本" : kind === "mount" ? "目录挂载授权" : kind === "task" ? "任务工作单" : kind === "plan" ? "任务计划" : kind === "managed" ? "受管操作" : "命令";
	const display = command.replaceAll("`", "'").slice(0, 120);
	const num = seq !== undefined ? `#${seq} ` : "";
	const sync = wakeup
		? `处理结果（授权生效/执行回执/取消/超时）会以系统通知注入你的会话，并在通知到达时自动唤醒你一轮——届时请当轮直接给出执行结论（成功/失败/输出要点），不要等待用户催促，也不要先处理无关话题。`
		: `处理结果（授权生效/执行回执/取消/超时）会以系统通知注入你的会话（随下一条用户消息生效），届时请直接给出执行结论。`;
	const managedNote = kind === "managed" ? `该操作需用户显式回复 /approve <审批 ID>（卡内嵌 ID）才会执行；裸 /approve 不结算。` : "";
	return `${ICON.queue} 审批卡已直接发送给用户，等待处理：${label} ${num}\`${display}\`。` +
		`用户会回复 /approve（或 /approve <编号>）、/approve all（批量，不含高风险）、/approve session、/approve always 或 /deny；${sync}${managedNote}` +
		`在收到结果前请勿重复提交该请求，也不要在回复中重复完整审批卡内容；用户问到其他事可正常处理。`;
}

/** 相对时间（落空文案用）：刚敿/N 分钟前/N 小时前/N 天前。 */
function relativeTime(deltaMs: number): string {
	const s = Math.max(0, Math.round(deltaMs / 1000));
	if (s < 60) return "刚敿";
	if (s < 3600) return `${Math.round(s / 60)} 分钟前`;
	if (s < 86_400) return `${Math.round(s / 3600)} 小时前`;
	return `${Math.round(s / 86_400)} 天前`;
}

/**
 * R1：审批结局 → 注入模型会话的摘要文本（宿主 serve 接线 onOutcome → router.note）。
 * 明确告诉模型结局与行为约束（不重提、不声称等待批准），治「模型认知停留在等待批准」的漂移。
 * BRD-009 R4：executed/expired 分支带输出纪律（唤醒当轮直接给结论——治「回执注入轮先做别的事」）；
 * BRD-009 R3：回执含溢出落盘路径时附 cat 提示（chat 会话无 read 工具）。
 */
export function approvalOutcomeNote(event: ApprovalOutcomeEvent): string {
	const what = `你此前请求审批的${event.pendingKind === "script" ? "脚本" : event.pendingKind === "mount" ? "目录挂载授权" : event.pendingKind === "task" ? "任务工作单" : event.pendingKind === "plan" ? "任务计划" : event.pendingKind === "managed" ? "受管操作" : "命令"}（\`${event.command.replaceAll("`", "'").slice(0, 120)}\`）`;
	switch (event.kind) {
		case "executed": {
			const detail = (event.result ?? "（无输出）").replaceAll("`", "'");
			const spillHint = event.result?.includes("tmp/spillover/")
				? "回执含溢出落盘路径——可用白名单只读命令（cat / head / tail）按路径分页查看全文后再下结论。" : "";
			return `${what}已被用户批准并已执行。回执摘要：${detail.slice(0, 1400)}。` +
				`${spillHint}请基于该回执当轮直接给出执行结论（成功/失败/输出要点），不要先处理无关话题，也不要等待用户催促；不要重复提交或重新执行该请求，也不要声称仍在等待批准。`;
		}
		case "denied":
			return `${what}已被用户取消（/deny），未执行。除非用户明确要求，否则不要再次提交同一请求。`;
		case "expired":
			return `${what}已因超时自动取消（用户未在限期内回复 /approve），未执行。请本轮直接告知用户审批已超时取消；若仍需完成该任务，待用户确认后再重新发起。`;
		case "superseded":
			return `${what}已被你的新审批请求替换，旧请求未执行，无需再关注。`;
	}
}

/**
 * BRD-009 R2：结局分类唤醒策略——executed（command/script/mount）与 expired 触发续跑；
 * task（编排启动 ack，宿主编排器自推进，见 BRD-009 D7）/denied（用户自己取消，知情）/
 * superseded（新卡已替换，describePending 覆盖感知）仅被动 note。
 */
export function shouldResumeOnApproval(event: ApprovalOutcomeEvent): boolean {
	return event.kind === "expired" || (event.kind === "executed" && event.pendingKind !== "task" && event.pendingKind !== "plan");
}

const NUMERIC_HINT = "\n\n快捷回复：1 = 批准本次 · 2 = 本会话放行 · 0 = 拒绝";

/** 单命令审批卡（BRD-014 R6：风险分级 + 影响预览行 + 数字快捷回复）。 */
function approvalCard(command: string, why?: string, ttlMs = DEFAULT_PENDING_TTL_MS, supersededNote?: string, sandboxNote?: string, risk?: PendingCommand["risk"], impact?: string): string {
	const display = command.replaceAll("`", "'").slice(0, MAX_COMMAND_DISPLAY);
	const reason = why ?? "白名单未命中（命令审批模式已开启）";
	const header = supersededNote ? `${supersededNote}\n\n` : "";
	const riskLine = risk && risk.risk !== "low" ? `\n${riskBadge(risk)}${impact ? `\n${ICON.note} 影响预览：${impact}` : ""}\n` : "";
	const undoable = risk && (risk.risk === "medium" || risk.risk === "high") ? "" : "";
	return `${header}${ICON.warn} MiniPiBot 想执行以下命令，需要你的确认：\n\n💻 ${display}\n${riskLine}\n${ICON.warn} 标记原因：${reason}\n`
		+ `${sandboxNote ? `\n⚠️ ${sandboxNote}\n` : ""}\n`
		+ `1️⃣ ✅ 仅本次执行：/approve\n`
		+ `2️⃣ 🔁 本会话放行该命令：/approve session\n`
		+ `3️⃣ ♾️ 永久放行：/approve always\n`
		+ `0️⃣ 🚫 取消：/deny\n${undoable}`
		+ `\n⏱ ${Math.round(ttlMs / 1000)} 秒内未回复将自动取消，不会执行。${NUMERIC_HINT}`;
}

/** BRD-014 R3.3：汇总卡（同一子会话/同一轮多个请求合并推送；含编号与风险分级）。 */
function summaryCard(pendings: PendingCommand[], ttlMs: number, extraNote?: string, sandboxNote?: string): string {
	const lines = pendings.map((p) => {
		const icon = p.risk?.risk === "high" ? "🔴" : p.risk?.risk === "medium" ? "🟡" : p.risk?.risk === "low" ? "🟢" : "💻";
		const display = p.command.replaceAll("`", "'").slice(0, 160);
		const kindLabel = p.kind === "script" ? "脚本" : p.kind === "mount" ? "挂载" : p.kind === "task" ? "工作单" : p.kind === "plan" ? "计划" : p.kind === "managed" ? "受管" : "";
		const idSuffix = p.kind === "managed" && p.approvalId ? `（需 /approve ${p.approvalId}）` : "";
		return `#${p.seq} ${icon} ${kindLabel ? `${kindLabel} ` : ""}\`${display}\`${idSuffix}`;
	});
	const highCount = pendings.filter((p) => p.risk?.risk === "high" || p.kind === "script" || p.kind === "task" || p.kind === "plan" || p.kind === "managed").length;
	return `${ICON.warn} MiniPiBot 有 ${pendings.length} 项请求等待你的确认：\n\n${lines.join("\n")}\n`
		+ `${sandboxNote ? `\n⚠️ ${sandboxNote}\n` : ""}\n`
		+ `✅ 批量批准（不含高风险/计划/工作单）：/approve all\n`
		+ `逐条处理：/approve <编号> · /approve session <编号> · /approve always <编号> · /deny <编号>\n`
		+ `受管操作：/approve <审批 ID>（见对应卡片末尾 ID）\n`
		+ `稍后处理：/approve later 30m（最多延期 2 次、总窗口 2 小时）\n`
		+ `🚫 全部取消：/deny all\n`
		+ `${highCount ? `\n⚠️ ${highCount} 项为高风险/计划/受管类，需逐条确认，/approve all 不会包含它们。\n` : ""}`
		+ `${extraNote ? `\n${extraNote}\n` : ""}`
		+ `\n⏱ 各项将按各自期限自动取消（默认 ${Math.round(ttlMs / 1000)} 秒），未批准不会执行。`;
}

/**
 * BRD-004 R3 挂载授权卡：目标目录 + 权限模式 + 标记原因 + 三级作用域。
 * always 持久化 sandbox-grants.json（与命令 approvals.json 分离）；敏感遮蔽不因授权失效。
 */
function mountApprovalCard(host: string, mode: "ro" | "rw", why?: string, ttlMs = DEFAULT_PENDING_TTL_MS, supersededNote?: string): string {
	const reason = why ?? "编码沙箱外目录访问需显式授权：沙箱内可见文件系统由挂载表决定，目录内敏感文件始终遮蔽（授权不豁免遮蔽）";
	const header = `${ICON.warn} MiniPiBot 请求为编码沙箱挂载外部目录，需要你的确认：\n\n📁 ${host}（沙箱内 ${mode === "rw" ? "读写" : "只读"}）\n\n${ICON.warn} 标记原因：${reason}`;
	return `${supersededNote ? `${supersededNote}\n\n` : ""}${header}\n\n`
		+ `1️⃣ ✅ 仅本次：/approve\n`
		+ `2️⃣ 🔁 本会话放行该目录：/approve session\n`
		+ `3️⃣ ♾️ 永久授权（sandbox-grants.json）：/approve always\n`
		+ `0️⃣ 🚫 取消：/deny\n\n`
		+ `⏱ ${Math.round(ttlMs / 1000)} 秒内未回复将自动取消，不会挂载。`;
}

/** BRD-008：卡内嵌审批 ID 行（每张卡都有——显式 ID 可跨替换/超时回查结局；老路径裸命令仍有效）。 */
function approvalIdLine(approvalId?: string): string {
	return approvalId ? `\n🆔 审批 ID：\`${approvalId}\`（也可显式回复 /approve ${approvalId} 或 /deny ${approvalId}）` : "";
}

/** 受管卡（BRD-008 managed）：动作摘要 + 标记原因 + 显式 ID 批准指引（裸 /approve 不结算）。 */
function managedApprovalCard(action: string, why?: string, ttlMs = DEFAULT_PENDING_TTL_MS, supersededNote?: string, approvalId?: string): string {
	const display = action.replaceAll("`", "'").slice(0, MAX_COMMAND_DISPLAY);
	const reason = why ?? "受管操作需要确认（白名单/授权策略）";
	const header = supersededNote ? `${supersededNote}\n\n` : "";
	return `${header}${ICON.warn} MiniPiBot 想执行以下受管操作，需要你的确认：\n\n⚙️ ${display}\n\n${ICON.warn} 标记原因：${reason}\n\n`
		+ `1️⃣ ✅ 仅本次执行：/approve ${approvalId ?? "<审批 ID>"}\n`
		+ `0️⃣ 🚫 取消：/deny ${approvalId ?? "<审批 ID>"}\n\n`
		+ `${approvalIdLine(approvalId)}\n`
		+ `⏱ ${Math.round(ttlMs / 1000)} 秒内未回复将自动取消，不会执行。`;
}

/** 脚本审批卡：bash 围栏展示脚本主体（截断）+ Hermes 式风险理由；审批后由宿主创建脚本文件执行。 */
const MAX_SCRIPT_DISPLAY = 600;
const SCRIPT_WHY = "shell 脚本是任意执行面——可创建子进程、修改文件，不经命令级白名单审查；本次批准仅对这一份脚本一次性生效。";
function scriptApprovalCard(script: string, isRepair = false, why?: string, ttlMs = DEFAULT_PENDING_TTL_MS, supersededNote?: string, sandboxNote?: string): string {
	const fence = (() => { const longestRun = (script.match(/`+/g) ?? []).reduce((max, run) => Math.max(max, run.length), 2); return "`".repeat(longestRun + 1); })();
	const body = script.length > MAX_SCRIPT_DISPLAY ? script.slice(0, MAX_SCRIPT_DISPLAY) + `\n…（脚本过长，仅显示前 ${MAX_SCRIPT_DISPLAY} 字符；批准后按完整脚本执行）` : script;
	const reason = why ?? SCRIPT_WHY;
	const header = `${isRepair ? `${ICON.warn} 请审核修订后的脚本：` : `${ICON.warn} MiniPiBot 想执行以下脚本，需要你的确认：`}${supersededNote ? `\n\n${supersededNote}` : ""}`;
	return `${header}\n\n${fence}bash\n${body}\n${fence}\n\n${ICON.warn} 标记原因：${reason}\n`
		+ `${sandboxNote ? `\n⚠️ ${sandboxNote}\n` : ""}\n`
		+ `1️⃣ ✅ 仅本次执行：/approve\n`
		+ `2️⃣ 🔁 本会话放行该脚本：/approve session\n`
		+ `3️⃣ ♾️ 永久放行：/approve always\n`
		+ `0️⃣ 🚫 取消：/deny\n\n`
		+ `⏱ ${Math.round(ttlMs / 1000)} 秒内未回复将自动取消，不会执行。`;
}

/** BRD-014 R4 计划卡文案（宿主根据 plan 数据拼装；审批后注册任务信封）。 */
export function planApprovalCard(plan: { goal: string; steps: string[]; expectedCommands: string[]; paths: string[] }): string {
	const steps = plan.steps.slice(0, 10).map((s, i) => `${i + 1}. ${s.slice(0, 120)}`).join("\n");
	const cmds = plan.expectedCommands.slice(0, 10).map((c) => `\`${c.slice(0, 80)}\``).join("、") || "（无）";
	const paths = plan.paths.slice(0, 8).map((p) => `\`${p.slice(0, 80)}\``).join("、") || "（未声明）";
	return `${ICON.warn} MiniPiBot 提出以下任务计划，批准后在信封范围内自动放行对应命令：\n\n`
		+ `🎯 目标：${plan.goal.slice(0, 200)}\n\n`
		+ `📋 步骤：\n${steps}\n\n`
		+ `💻 预计命令族：${cmds}\n（信封内自动放行；删除类/网络外发类永不自动放行，信封外仍逐条审批）\n\n`
		+ `📁 路径范围：${paths}\n\n`
		+ `1️⃣ ✅ 批准计划：/approve\n`
		+ `0️⃣ 🚫 取消：/deny\n\n`
		+ `⏱ 期内未回复将自动取消。`;
}

/* ---------------- 待批持久化（BRD-014 R8.3） ---------------- */

interface PersistedPending {
	chatKey: string;
	seq: number;
	command: string;
	kind: "command" | "script" | "mount";
	mode?: "ro" | "rw";
	expires: number;
	createdAt: number;
	ttlMs?: number;
	goal?: string;
	extensions: number;
	reminded?: boolean;
	risk?: PendingCommand["risk"];
	impact?: string;
	snapshot?: ExecutionSnapshot;
}

interface PendingStoreDoc {
	version: 1;
	savedAt: number;
	counters: Record<string, number>;
	pendings: PersistedPending[];
}

function isPersistedKind(kind: PendingKind): kind is "command" | "script" | "mount" {
	return kind === "command" || kind === "script" || kind === "mount";
}

function isPendingRisk(value: unknown): PendingCommand["risk"] {
	if (!value || typeof value !== "object") return undefined;
	const r = value as { risk?: unknown; reversible?: unknown };
	if ((r.risk === "low" || r.risk === "medium" || r.risk === "high") && typeof r.reversible === "boolean") {
		return { risk: r.risk, reversible: r.reversible };
	}
	return undefined;
}

/**
 * Hermes 式三级命令审批（管理员单聊，BRD-001 重构）+ BRD-014 Smart Approve：
 * - R3 多请求队列：每 chatKey 并存多个 pending（默认上限 5，短编号 #1..#n），
 *   同命令去重、汇总卡、`/approve all`（不含高风险）、`/deny all`；
 *   替换语义只保留给脚本修订（同一意图的新版本）；
 * - R2 同步等待：requestAndWait 让编码子会话在审批期间原地挂起，批准后拿到真实
 *   执行结果继续同一推理链；挂起上限（默认 1）超出回退异步；
 * - R1 执行上下文忠实：编码 pending 携带请求时快照（工作区/后端/超时），批准后
 *   按 executeCoding 快照执行；聊天白名单 bash 维持 stateDir（D1）；
 * - R8 韧性：到期前提醒（1 分钟、一次）、/approve later 延期（≤2 次、总窗 2h）、
 *   pending 持久化 approvals-pending.json + 重启恢复；
 * - R6 风险分级卡片（🟢🟡🔴 + 影响预览 + /undo 撤销提示）+ 数字快捷回复（1/2/0）。
 * 敏感目标与硬拒清单在 bash 分类层先行拒绝，永远不可经审批放行（不变量）。
 */
export class ApprovalGate {
	private readonly options: ApprovalGateOptions;
	/** 每 chatKey 多个并存 pending（BRD-014 R3）：chatKey → (seq → pending)。 */
	private readonly pending = new Map<string, Map<number, PendingCommand>>();
	/** 每 chatKey 序号计数器（持久化保持）。 */
	private readonly seqCounters = new Map<string, number>();
	/** 每 chatKey 最近一次审批结局（R6）：executed/denied/expired/superseded，供落空文案解释。 */
	private readonly history = new Map<string, OutcomeRecord>();
	private readonly sessionOk = new Map<string, Map<string, { expires: number; kind: PendingKind }>>();
	private readonly active = new Set<Promise<string>>();
	private always: string[] | undefined;
	/** 进程内同步挂起数（R2.3：上限默认 1）。 */
	private activeWaiters = 0;
	/** BRD-008：已结算审批 ID 有限历史（含卡内嵌 ID），key = `${chatKey}:${id}`——显式 ID 落空时回原结局。 */
	private readonly settledIds = new Map<string, { kind: "executed" | "denied" | "expired" | "superseded"; at: number }>();

	constructor(options: ApprovalGateOptions) { this.options = options; }

	private now(): number { return this.options.now?.() ?? Date.now(); }

	private alwaysPath(): string { return path.join(this.options.stateDir, "approvals.json"); }

	/** BRD-006 R6：永久放行存 config.json approval.always（旧 approvals.json 已迁移）；启动迁移后此文件不再读。 */
	private loadAlways(): string[] {
		if (this.always) return this.always;
		const doc = readRuntimeSection<{ always?: unknown }>(this.options.stateDir, "approval", {});
		const commands = Array.isArray(doc.always) ? doc.always.filter((c): c is string => typeof c === "string") : [];
		this.always = commands.slice(0, this.options.maxAlways ?? DEFAULT_MAX_ALWAYS);
		return commands;
	}

	/** BRD-006 R6：写回 config.json 运行段（重读全文件 → 只改 approval.always → 原子写回，运营者键不丢）。 */
	private saveAlways(): void {
		updateRuntimeSection(this.options.stateDir, "approval", (current) => {
			const base = (current && typeof current === "object" && !Array.isArray(current)
				? { ...(current as Record<string, unknown>) } : {});
			base.always = this.always ?? [];
			return base;
		});
	}

	private track(work: Promise<string>): Promise<string> {
		this.active.add(work);
		void work.then(() => this.active.delete(work), () => this.active.delete(work));
		return work;
	}

	/* ---------------- pending 集合操作（BRD-014 R3） ---------------- */

	private pendingsOf(chatKey: string): PendingCommand[] {
		const map = this.pending.get(chatKey);
		if (!map) return [];
		return [...map.values()].sort((a, b) => a.seq - b.seq);
	}

	private nextSeq(chatKey: string): number {
		const next = (this.seqCounters.get(chatKey) ?? 0) + 1;
		this.seqCounters.set(chatKey, next);
		return next;
	}

	private insertPending(pending: PendingCommand): void {
		const map = this.pending.get(pending.chatKey) ?? new Map<number, PendingCommand>();
		map.set(pending.seq, pending);
		this.pending.set(pending.chatKey, map);
	}

	private removePending(pending: PendingCommand): void {
		const map = this.pending.get(pending.chatKey);
		if (!map) return;
		map.delete(pending.seq);
		if (!map.size) this.pending.delete(pending.chatKey);
	}

	/** 记录结局（R6 落空文案用）+ 回调宿主（R1 会话回注用）；回调异常不影响审批流。quiet（同步等待）不回注。 */
	private emit(chatKey: string, kind: ApprovalOutcomeEvent["kind"], pending: PendingCommand, result?: string): void {
		this.history.delete(chatKey);
		this.history.set(chatKey, { kind, command: pending.command, at: this.now() });
		while (this.history.size > MAX_HISTORY) this.history.delete(this.history.keys().next().value!);
		this.rememberSettledId(chatKey, pending, kind);
		if (pending.quiet) return;
		try {
			this.options.onOutcome?.({
				chatKey, kind, pendingKind: pending.kind,
				command: pending.command.slice(0, 160), result: result?.slice(0, 1500),
			});
		} catch (err) {
			log.warn("[approval] outcome callback failed:", (err as Error).message);
		}
	}

	private async safePush(chatKey: string, text: string): Promise<void> {
		try { await this.options.push?.(chatKey, text); }
		catch (err) { log.warn("[approval] push card failed:", (err as Error).message); }
	}

	/** BRD-008：记录已结算审批 ID（进程内有限历史，容量边界内可回结局）。 */
	private rememberSettledId(chatKey: string, pending: PendingCommand, kind: "executed" | "denied" | "expired" | "superseded"): void {
		if (!pending.approvalId) return;
		this.settledIds.set(`${chatKey}:${pending.approvalId.toLowerCase()}`, { kind, at: this.now() });
		while (this.settledIds.size > MAX_SETTLED_IDS) {
			this.settledIds.delete(this.settledIds.keys().next().value!);
		}
	}

	/** BRD-008：显式 ID 落空回执——有限历史内回原结局；淘汰/他方 ID 回统一失效提示（不泄露存在性）。 */
	private settledIdReply(chatKey: string, id: string): string {
		const record = this.settledIds.get(`${chatKey}:${id}`);
		if (record) {
			const reason = ({
				executed: "已被批准并执行完成",
				denied: "已被你取消（/deny），未执行",
				expired: "已超时自动取消，未执行",
				superseded: "已被更新的审批请求替换，未执行",
			} as const)[record.kind];
			return `${ICON.warn} 该审批 ID（${id.slice(0, 8)}…）${reason}（${relativeTime(this.now() - record.at)}）。`;
		}
		return `${ICON.warn} 该审批 ID 无效或已不在保留范围内；请按当前审批卡上的 ID 操作（或让 bot 重新发起请求）。`;
	}

	/** BRD-008：受管卡裸命令查询回执——安全摘要 + 剩余期限 + 含 ID 用法指引（0 执行/0 作用域写入/0 TTL 刷新）。 */
	private managedQueryReply(pending: PendingCommand, isDeny = false): string {
		const remaining = Math.max(0, Math.round((pending.expires - this.now()) / 1000));
		const display = pending.command.replaceAll("`", "'").slice(0, 200);
		const id = pending.approvalId ?? "";
		return `${ICON.queue} 当前有一条待批操作等待确认：${display}\n` +
			`⏱ 约 ${remaining} 秒后自动取消。\n` +
			`✅ 批准请回复：/approve${id ? `（显式带上审批 ID：/approve ${id}）` : ""}\n` +
			`0️⃣ 取消请回复：/deny${id ? ` ${id}` : ""}\n` +
			`（裸 ${isDeny ? "/deny" : "/approve"} 不结算该受管操作；本回复不改变待批状态与期限。）`;
	}

	/** 作用域匹配（R4）：命令走规范化匹配（同意图微变体不重复出卡），脚本仍精确匹配。 */
	private scopeGranted(chatKey: string, kind: PendingKind, normalized: string): boolean {
		// BRD-005：工作单不可作用域化（一次性计划批准，无 session/always 语义）。计划卡同。
		// BRD-008：受管卡不短路——allowedScopes 由绑定限制，显式 ID 结算（进 always 共享存储会
		// 把受管命令文本泄漏进普通命令作用域匹配，绝不共享）。
		if (kind === "task" || kind === "plan" || kind === "managed") return false;
		const always = this.loadAlways();
		if (always.includes(normalized)) return true;
		// approvals.json 无 kind 字段：多行条目是脚本（只精确匹配），单行条目是命令（可规范化匹配）。
		if (kind === "command" && always.some((entry) => !entry.includes("\n") && commandScopeMatches(entry, normalized))) return true;
		for (const [entry, grant] of this.sessionOk.get(chatKey) ?? []) {
			if (grant.expires <= this.now() || grant.kind !== kind) continue;
			if (kind === "script" ? entry === normalized : commandScopeMatches(entry, normalized)) return true;
		}
		return false;
	}

	/** R6/R1：command kind 的风险分级 + 影响预览（宿主确定性，绝不执行目标命令）。 */
	private async assessPendingRisk(command: string, snapshot?: ExecutionSnapshot): Promise<{ risk: PendingCommand["risk"]; impact?: string }> {
		const segments = parseCommandSegments(command);
		const risk = assessRisk(segments);
		if (risk.risk === "low") return { risk: { risk: risk.risk, reversible: risk.reversible }, impact: undefined };
		const cwd = snapshot?.cwd ?? this.options.stateDir;
		const impact = await impactPreview(command, cwd);
		return { risk: { risk: risk.risk, reversible: risk.reversible }, impact };
	}

	/* ---------------- 待批持久化（BRD-014 R8.3） ---------------- */

	private pendingStorePath(): string { return path.join(this.options.stateDir, "approvals-pending.json"); }

	private persistPendings(): void {
		const doc: PendingStoreDoc = { version: 1, savedAt: this.now(), counters: {}, pendings: [] };
		for (const [chatKey, seq] of this.seqCounters) doc.counters[chatKey] = seq;
		for (const list of this.pending.values()) {
			for (const p of list.values()) {
				if (!isPersistedKind(p.kind) || p.waiter) continue;
				if (doc.pendings.length >= MAX_PERSISTED) break;
				doc.pendings.push({
					chatKey: p.chatKey, seq: p.seq, command: p.command, kind: p.kind,
					mode: p.mode, expires: p.expires, createdAt: p.createdAt, ttlMs: p.ttlMs,
					goal: p.goal, extensions: p.extensions, reminded: p.reminded,
					risk: p.risk, impact: p.impact, snapshot: p.snapshot,
				});
			}
		}
		try {
			writeJsonAtomic(this.pendingStorePath(), doc);
		} catch (err) {
			log.warn("[approval] pending persist failed:", (err as Error).message);
		}
	}

	/**
	 * R8.3：重启恢复（serve 启动时调用一次）。task/plan 卡（编排器/子会话已死）转
	 * voided-by-restart；未到期的 command/script/mount 恢复为待批（异步模式——子会话已丢失，
	 * 批准后走 executeCoding/execute + 结局唤醒）。返回恢复与作废清单供宿主推送说明。
	 */
	restorePersisted(): { restored: { chatKey: string; seq: number; command: string }[]; voided: { chatKey: string; command: string; kind: string }[] } {
		const restored: { chatKey: string; seq: number; command: string }[] = [];
		const voided: { chatKey: string; command: string; kind: string }[] = [];
		let doc: PendingStoreDoc | undefined;
		try {
			if (fs.existsSync(this.pendingStorePath())) {
				const raw = readConfigObjectSafe(this.pendingStorePath()) as unknown as PendingStoreDoc;
				if (raw?.version === 1 && Array.isArray(raw.pendings)) doc = raw;
			}
		} catch (err) {
			log.warn("[approval] pending restore failed:", (err as Error).message);
		}
		// task/plan 不持久化——重启即 voided（BRD-005 工作单有自身恢复；此处只通知无对应卡的场景）
		if (doc) {
			for (const [chatKey, seq] of Object.entries(doc.counters ?? {})) this.seqCounters.set(chatKey, seq);
			for (const p of doc.pendings.slice(0, MAX_PERSISTED)) {
				if (!isPersistedKind(p.kind)) continue;
				if (p.expires <= this.now()) continue; // 已过期：静默丢弃（重启通知会说明期限）
				const pending: PendingCommand = {
					chatKey: p.chatKey, seq: p.seq, command: p.command, kind: p.kind,
					mode: p.mode, expires: p.expires, createdAt: p.createdAt, ttlMs: p.ttlMs,
					goal: p.goal, extensions: p.extensions, reminded: p.reminded,
					risk: isPendingRisk(p.risk), impact: p.impact, snapshot: p.snapshot,
				};
				this.insertPending(pending);
				restored.push({ chatKey: p.chatKey, seq: p.seq, command: p.command });
			}
		}
		this.persistPendings();
		if (restored.length) log.info("[approval] pendings restored after restart", { restored: restored.length });
		return { restored, voided };
	}

	/* ---------------- 请求入口 ---------------- */

	/**
	 * bash 白名单未命中 / 模型请求挂载授权 / 宿主提交任务工作单或计划卡时调用：
	 * 返回卡文本（本轮不执行），或 null 表示已在会话/永久/挂载表作用域放行、可直接执行。
	 * BRD-014 R3：不再默认替换——同命令去重合并、新请求追加编号；替换语义仅保留给脚本修订。
	 * BRD-014 R2：opts.waiter 场景请用 requestAndWait（本方法保持异步语义）。
	 * BRD-014 R1：编码命令传 opts.snapshot（批准后按快照执行）。
	 */
	async request(meta: ApprovalMessage, command: string, opts?: {
		kind?: PendingKind; goal?: string; why?: string; mode?: "ro" | "rw"; card?: string; ttlMs?: number;
		snapshot?: ExecutionSnapshot; verdict?: "allow" | "deny" | "ask";
		plan?: { goal: string; steps: string[]; expectedCommands: string[]; paths: string[] };
		/** BRD-008 managed：宿主生成的一次性审批 ID 与执行闭包（卡内嵌 ID，显式 /approve <ID> 结算）。 */
		approvalId?: string;
		executeManaged?: (scope: "once" | "session" | "always") => Promise<string>;
		allowedScopes?: Array<"once" | "session" | "always">;
	}): Promise<string | null> {
		if (!this.options.isAllowed(meta)) return `${ICON.deny} 仅管理员可使用命令审批。`;
		const kind = opts?.kind ?? "command";
		const normalized = kind === "script" ? normalizeScript(command) : normalizeCommand(command);
		if (!normalized) return null;
		// BRD-004 R3：挂载请求先查宿主授权表（静态 sandbox.json + 动态/持久授权）——已覆盖即放行不出卡。
		// BRD-008 managed：受管请求不短路（scopeGranted 跳过；显式 ID 结算）。
		if (kind === "mount") {
			if (this.options.mountGranted?.(normalized)) return null;
		} else if (this.scopeGranted(meta.chatKey, kind, normalized)) return null;
		await this.sweep();
		const ttlMs = opts?.ttlMs ?? this.options.pendingTtlMs ?? DEFAULT_PENDING_TTL_MS;
		const now = this.now();

		// BRD-014 R3.4：替换语义只保留给「同一意图的新版本」——脚本修订（kind=script）
		// 替换既有脚本 pending；task/plan 互斥替换（编排卡/计划卡一次一张）。
		let supersededNote: string | undefined;
		if (kind === "script" || kind === "task" || kind === "plan") {
			for (const existing of this.pendingsOf(meta.chatKey)) {
				if (existing.kind !== kind) continue;
				log.info("[approval] superseded pending", { chatKey: meta.chatKey, old: existing.command.slice(0, 120), kind: existing.kind });
				this.settleWithoutRun(existing, "superseded");
				supersededNote = `${ICON.note} 注意：此审批卡已替换你之前的待批请求（${existing.kind === "script" ? "脚本" : existing.kind === "task" ? "任务工作单" : "任务计划"} #${existing.seq}），旧请求不会执行。`;
			}
		} else {
			// R3.1 同命令去重：同一 pending 重复请求 → 刷新时限、返回合并提示（不出新卡）。
			// BRD-008 managed：按 approvalId 去重（同 ID 重复请求 = 同一绑定刷新时限）。
			const duplicate = kind === "managed"
				? this.pendingsOf(meta.chatKey).find((p) => p.kind === "managed" && !!opts?.approvalId && p.approvalId === opts.approvalId)
				: this.pendingsOf(meta.chatKey).find((p) => p.kind === kind && p.command === normalized);
			if (duplicate) {
				duplicate.expires = now + ttlMs;
				this.persistPendings();
				return `${ICON.queue} 相同请求已在待批队列（#${duplicate.seq}），已刷新时限。`;
			}
		}

		// R3.1 容量上限：超出 → 最旧 pending 按 expired 结算（唤醒告知，不静默丢弃）。
		let evictedNote: string | undefined;
		const existing = this.pendingsOf(meta.chatKey);
		if (existing.length >= (this.options.pendingMax ?? DEFAULT_PENDING_MAX)) {
			const oldest = existing[0]!;
			log.info("[approval] pending overflow: oldest settled as expired", { chatKey: meta.chatKey, seq: oldest.seq });
			this.settleWithoutRun(oldest, "expired");
			evictedNote = `${ICON.note} 注意：最早的请求 #${oldest.seq} 已因队列上限按超时结算（未执行）。`;
		}

		// R6：command kind 风险分级 + 影响预览（宿主确定性计算）。
		let risk: PendingCommand["risk"];
		let impact: string | undefined;
		if (kind === "command") {
			({ risk, impact } = await this.assessPendingRisk(normalized, opts?.snapshot));
		}
		const pending: PendingCommand = {
			chatKey: meta.chatKey,
			seq: this.nextSeq(meta.chatKey),
			command: normalized, kind, mode: opts?.mode,
			expires: now + ttlMs, createdAt: now, ttlMs,
			goal: opts?.goal, extensions: 0,
			risk, impact, snapshot: opts?.snapshot, verdict: opts?.verdict,
			plan: opts?.plan,
			// BRD-008：每张卡都内嵌审批 ID（双轨结算——显式 ID 对老路径/受管卡均有效；
			// 替换/超时后 ID 查询回原结局。调用方可传入 invoke 生成的 ID 以对齐绑定）。
			approvalId: opts?.approvalId ?? randomUUID(),
			executeManaged: opts?.executeManaged,
			allowedScopes: opts?.allowedScopes,
		};
		this.insertPending(pending);

		// R2/R9：出卡（push 场景 telemetry 记录限流；限流或合并窗口内改发汇总卡）。
		if (supersededNote || evictedNote) supersededNote = [supersededNote, evictedNote].filter(Boolean).join("\n");
		const note = this.options.sandboxNote?.();
		if (this.options.push) {
			const rateLimited = this.options.telemetry?.noteCardPushed(meta.chatKey) ?? false;
			const mergeWindow = this.pendingsOf(meta.chatKey).some((p) => p !== pending && p.pushedAt !== undefined && now - p.pushedAt < SUMMARY_MERGE_WINDOW_MS);
			pending.pushedAt = now;
			this.options.telemetry?.recordCardIssued();
			const idLine = approvalIdLine(pending.approvalId);
			const card = opts?.card
				? `${supersededNote ? `${supersededNote}\n\n` : ""}${opts.card}${idLine}\n\n⏱ ${Math.round(ttlMs / 1000)} 秒内未回复将自动取消，不会执行。`
				: kind === "script"
					? `${scriptApprovalCard(normalized, false, opts?.why, ttlMs, supersededNote, note)}${idLine}`
					: kind === "mount"
						? `${mountApprovalCard(normalized, opts?.mode ?? "ro", opts?.why, ttlMs, supersededNote)}${idLine}`
						: kind === "plan" && pending.plan
							? `${supersededNote ? `${supersededNote}\n\n` : ""}${planApprovalCard(pending.plan)}${idLine}\n\n⏱ ${Math.round(ttlMs / 1000)} 秒内未回复将自动取消，不会执行。`
							: kind === "managed"
								? managedApprovalCard(normalized, opts?.why, ttlMs, supersededNote, pending.approvalId)
								: `${approvalCard(normalized, opts?.why, ttlMs, supersededNote, note, risk, impact)}${idLine}`;
			// R3.3 汇总卡：合并窗口内的新请求 / R9 限流触发 → 一张汇总卡覆盖全部待批。
			if ((rateLimited || mergeWindow) && kind !== "task" && kind !== "plan") {
				const others = this.pendingsOf(meta.chatKey).filter((p) => p !== pending);
				const extra = mergeWindow && !rateLimited ? undefined : `${ICON.queue} ⚠️ 出卡频率过高，已合并为汇总卡（降低打扰）。`;
				await this.safePush(meta.chatKey, summaryCard(this.pendingsOf(meta.chatKey), ttlMs, extra, note));
			} else {
				await this.safePush(meta.chatKey, card);
			}
			this.persistPendings();
			return approvalAck(normalized, kind, this.options.resumeNotify?.() ?? true, pending.seq);
		}
		this.persistPendings();
		if (opts?.card) return `${supersededNote ? `${supersededNote}\n\n` : ""}${opts.card}${approvalIdLine(pending.approvalId)}\n\n⏱ ${Math.round(ttlMs / 1000)} 秒内未回复将自动取消，不会执行。`;
		return kind === "script"
			? `${scriptApprovalCard(normalized, false, opts?.why, ttlMs, supersededNote, note)}${approvalIdLine(pending.approvalId)}`
			: kind === "mount"
				? `${mountApprovalCard(normalized, opts?.mode ?? "ro", opts?.why, ttlMs, supersededNote)}${approvalIdLine(pending.approvalId)}`
				: kind === "plan" && pending.plan
					? `${supersededNote ? `${supersededNote}\n\n` : ""}${planApprovalCard(pending.plan)}${approvalIdLine(pending.approvalId)}`
					: kind === "managed"
						? managedApprovalCard(normalized, opts?.why, ttlMs, supersededNote, pending.approvalId)
						: `${approvalCard(normalized, opts?.why, ttlMs, supersededNote, note, risk, impact)}${approvalIdLine(pending.approvalId)}`;
	}

	/**
	 * BRD-014 R2：同步等待（in-turn wait）——编码子会话/工作单阶段在原工具调用里 await
	 * 用户决策。批准后 gate 执行命令（executeCoding 按快照），工具结果拿到真实输出；
	 * 拒绝/超时返回明确结局（模型可改方案，无需主会话重新委派）；/stop 经 signal 中止。
	 * 挂起上限（默认 1）超出 → {status:"fallback"}，调用方回退既有异步模式（request 的卡文本）。
	 */
	async requestAndWait(meta: ApprovalMessage, command: string, opts?: {
		why?: string; snapshot?: ExecutionSnapshot; signal?: AbortSignal;
		suspend?: () => void; resume?: () => void;
	}): Promise<WaitOutcome> {
		const waitLimit = this.options.waitLimit ?? DEFAULT_WAIT_LIMIT;
		if (this.activeWaiters >= waitLimit) {
			const receipt = await this.request(meta, command, { why: opts?.why, snapshot: opts?.snapshot });
			return { status: "fallback", receipt };
		}
		if (opts?.signal?.aborted) return { status: "aborted" };
		const cardText = await this.request(meta, command, { why: opts?.why, snapshot: opts?.snapshot });
		if (cardText === null) {
			// 作用域已放行（session/always 命中）：无需等待，调用方直接执行。
			return { status: "approved", output: "" };
		}
		// 无 push 的形态（终端/测试）：卡片文本已返回给模型转述——同步等待仍可用（用户在下一条消息决策）。
		const pending = this.pendingsOf(meta.chatKey).find((p) => p.command === normalizeCommand(command) && p.kind === "command" && !p.waiter);
		if (!pending) return { status: "fallback", receipt: cardText };
		return await new Promise<WaitOutcome>((resolve) => {
			const waiter: Waiter = {
				settled: false,
				resolve,
				suspend: opts?.suspend,
				resume: opts?.resume,
				signal: opts?.signal,
			};
			pending.waiter = waiter;
			pending.quiet = true;
			this.activeWaiters++;
			// 注册后复查 aborted：信号在入口检查与监听注册之间的窗口内触发时，监听器不会回调——
			// 不复查会让子会话悬挂到 TTL（/stop 竞态，BRD-014 R2）。
			if (opts?.signal?.aborted) {
				waiter.onAbort?.();
				return;
			}
			const settle = (outcome: WaitOutcome): void => {
				if (waiter.settled) return;
				waiter.settled = true;
				if (waiter.timer) clearTimeout(waiter.timer);
				waiter.signal?.removeEventListener("abort", waiter.onAbort!);
				this.activeWaiters = Math.max(0, this.activeWaiters - 1);
				waiter.resume?.();
				resolve(outcome);
			};
			waiter.onAbort = (): void => {
				// /stop 中止挂起：pending 一并撤销（不 emit——子会话直接拿到 aborted 结局）
				this.removePending(pending);
				this.persistPendings();
				settle({ status: "aborted" });
			};
			waiter.signal?.addEventListener("abort", waiter.onAbort, { once: true });
			waiter.timer = setTimeout(() => {
				if (waiter.settled) return;
				this.settleExpired(pending);
				settle({ status: "expired" });
			}, Math.max(1000, pending.expires - this.now()));
			waiter.suspend?.();
		});
	}

	/** A version trial always requires fresh approval of its exact script. */
	async requestScriptTrial(meta: ApprovalMessage, script: string, test: (result: ShellScriptResult) => Promise<string>): Promise<string> {
		if (!this.options.isAllowed(meta) || !this.options.executeScript) return `${ICON.deny} 当前会话无法审批脚本试跑。`;
		if (!script.trim() || script.length > MAX_SCRIPT_CHARS) return `${ICON.warn} 试跑脚本为空或超过长度上限。`;
		await this.sweep();
		const pending: PendingCommand = {
			chatKey: meta.chatKey, seq: this.nextSeq(meta.chatKey),
			command: script.trim(), kind: "script",
			expires: this.now() + (this.options.pendingTtlMs ?? DEFAULT_PENDING_TTL_MS),
			createdAt: this.now(), extensions: 0, test,
		};
		// 试跑卡替换既有脚本 pending（同一意图新版本——R3.4 替换语义）。
		for (const existing of this.pendingsOf(meta.chatKey)) {
			if (existing.kind === "script") this.settleWithoutRun(existing, "superseded");
		}
		this.insertPending(pending);
		this.persistPendings();
		return scriptApprovalCard(script.trim(), true);
	}

	/* ---------------- 决策命令（BRD-014 R3/R8/R6） ---------------- */

	/** 处理 /approve /deny /undo /approvals 与数字快捷回复（1/2/0）；其余返回 null 走正常路由。
	 *  BRD-008：引用正文 + 命令（quote 卡片再发 /approve）——宿主只取末条斜杠命令行解析，
	 *  quote 正文与新 msgid 均不作归属证据（归属只依据编号/审批 ID/pendingKind 路由）。 */
	async handleText(meta: ApprovalMessage, text: string): Promise<string | null> {
		const lines = text.trim().split("\n").map((line) => line.trim()).filter(Boolean);
		const commandLine = [...lines].reverse().find((line) => /^\/(approve|deny|approvals|undo)\b/i.test(line));
		const input = commandLine ?? text.trim();
		if (!this.options.isAllowed(meta)) return null;
		// BRD-014 R6.4/D6：数字快捷回复——有且只有一个待批时生效（多待批提示带编号）。
		// BRD-008：受管卡只认显式审批 ID——数字快捷对其只回查询回执（不结算）。
		if (/^[120]$/.test(input)) {
			const list = this.pendingsOf(meta.chatKey);
			if (!list.length) return null;
			if (list.length > 1) {
				return `${ICON.info} 当前有 ${list.length} 项待批（${list.map((p) => `#${p.seq}`).join("、")}）——请带编号回复（如 /approve ${list[0]!.seq}）或 /approve all。`;
			}
			if (list[0]!.kind === "managed") return this.managedQueryReply(list[0]!, input === "0");
			if (input === "1") return this.decideSingle(meta, list[0]!, "once");
			if (input === "2") return this.decideSingle(meta, list[0]!, "session");
			return this.decideDeny(meta, list[0]!);
		}
		if (!input.startsWith("/")) return null;
		const lower = input.toLowerCase();
		if (lower.startsWith("/approvals")) return this.handleApprovalsCommand(input);
		if (lower.startsWith("/undo")) return this.handleUndo(meta, input);
		const approveMatch = /^\/approve(?:\s+(?<args>[\s\S]+))?$/i.exec(input);
		if (approveMatch) return this.handleApprove(meta, (approveMatch.groups?.args ?? "").trim());
		const denyMatch = /^\/deny(?:\s+(?<args>[\s\S]+))?$/i.exec(input);
		if (denyMatch) return this.handleDeny(meta, (denyMatch.groups?.args ?? "").trim());
		return null;
	}

	private async handleApprove(meta: ApprovalMessage, args: string): Promise<string | null> {
		const tokens = args.split(/\s+/).filter(Boolean);
		// /approve rule（R7 规则建议确认）
		if (tokens[0]?.toLowerCase() === "rule") {
			return this.options.rules?.confirmSuggestion(meta.chatKey)
				?? `${ICON.info} 规则建议不可用（未启用规则学习）。`;
		}
		// /approve later [30m|1h|90s]（R8.2 延期）
		if (tokens[0]?.toLowerCase() === "later") {
			return this.approveLater(meta, tokens.slice(1).join(" "));
		}
		// /approve all（R3.2：批量批准，不含高风险与计划/工作单/脚本）
		if (tokens[0]?.toLowerCase() === "all") {
			return this.approveAll(meta);
		}
		let scope: "once" | "session" | "always" = "once";
		let number: number | undefined;
		let approvalId: string | undefined;
		for (const token of tokens) {
			const t = token.toLowerCase();
			if (t === "session") { scope = "session"; continue; }
			if (t === "always") { scope = "always"; continue; }
			if (/^\d+$/.test(t)) { number = Number(t); continue; }
			// BRD-008：显式审批 ID（UUID）——对受管卡结算（也兼容老路径卡）。
			if (APPROVAL_ID_RE.test(t)) { approvalId = t; continue; }
			return `${ICON.info} 用法：/approve [编号] [session|always]、/approve <审批 ID>、/approve all、/approve later [30m]、/approve rule。`;
		}
		// BRD-008：显式 ID 优先——只操作 ID 对应的原卡片（当前待批 → 结算；已结算 → 回结局）。
		if (approvalId) return this.decideById(meta, approvalId, scope, false);
		const list = this.pendingsOf(meta.chatKey);
		if (number !== undefined) {
			const pending = list.find((p) => p.seq === number);
			if (!pending) return this.missReply(meta.chatKey, number);
			return this.decideSingle(meta, pending, scope);
		}
		if (list.length === 1) return this.decideSingle(meta, list[0]!, scope);
		if (!list.length) return this.missReply(meta.chatKey);
		// R3.2/D3：多待批时无编号 /approve 要求带编号，避免误批（受管项附显式 ID 指引）。
		const lines = list.map((p) => `#${p.seq} ${p.risk?.risk === "high" ? "🔴" : p.risk?.risk === "medium" ? "🟡" : "🟢"} \`${p.command.replaceAll("`", "'").slice(0, 100)}\`${p.kind === "managed" && p.approvalId ? `（需 /approve ${p.approvalId}）` : ""}`).join("\n");
		const managedNote = list.some((p) => p.kind === "managed") ? `\n受管操作只认显式审批 ID（裸 /approve 与编号均不结算）。` : "";
		return `${ICON.info} 当前有 ${list.length} 项待批：\n${lines}\n请带编号回复（如 /approve ${list[0]!.seq}），或 /approve all（批量批准，不含高风险项）、/deny all（全部取消）。${managedNote}`;
	}

	private async handleDeny(meta: ApprovalMessage, args: string): Promise<string | null> {
		const tokens = args.split(/\s+/).filter(Boolean);
		if (tokens[0]?.toLowerCase() === "all") return this.denyAll(meta);
		let number: number | undefined;
		let approvalId: string | undefined;
		for (const token of tokens) {
			if (/^\d+$/.test(token)) { number = Number(token); continue; }
			// BRD-008：显式审批 ID（UUID）——取消只操作 ID 对应的原卡片。
			if (APPROVAL_ID_RE.test(token.toLowerCase())) { approvalId = token.toLowerCase(); continue; }
			return `${ICON.info} 用法：/deny [编号]、/deny <审批 ID>、/deny all。`;
		}
		// BRD-008：显式 ID 优先（取消方向 fail-closed——仅移除 pending，不执行任何闭包）。
		if (approvalId) return this.decideById(meta, approvalId, "once", true);
		const list = this.pendingsOf(meta.chatKey);
		if (number !== undefined) {
			const pending = list.find((p) => p.seq === number);
			if (!pending) return this.missReply(meta.chatKey, number);
			return this.decideDeny(meta, pending);
		}
		if (list.length === 1) return this.decideDeny(meta, list[0]!);
		if (!list.length) {
			// R7：/deny 落在规则建议上（无 pending）→ 忽略建议并冷却。
			if (this.options.rules?.dismissSuggestion(meta.chatKey)) {
				return `${ICON.ok} 已忽略规则建议；同族命令将继续逐条审批。`;
			}
			return this.missReply(meta.chatKey);
		}
		return `${ICON.info} 当前有 ${list.length} 项待批：请带编号回复（如 /deny ${list[0]!.seq}），或 /deny all 全部取消。`;
	}

	/** BRD-008：显式审批 ID 结算——当前待批按 ID 结算（受管卡只认此路径）；已结算 ID 回原结局。 */
	private async decideById(meta: ApprovalMessage, id: string, scope: "once" | "session" | "always", isDeny: boolean): Promise<string> {
		const pending = this.pendingsOf(meta.chatKey).find((p) => (p.approvalId ?? "").toLowerCase() === id);
		if (!pending) return this.settledIdReply(meta.chatKey, id);
		if (isDeny) return this.decideDeny(meta, pending, true);
		return this.decideSingle(meta, pending, scope, true);
	}

	/** 单项决策（approve [scope]）：过期先结算，脚本作用域精确匹配，工作单/计划不可作用域化。
	 *  BRD-008：受管卡只认显式审批 ID（viaId）——裸/编号路径一律回查询回执不结算。 */
	private async decideSingle(meta: ApprovalMessage, pending: PendingCommand, scope: "once" | "session" | "always", viaId = false): Promise<string> {
		if (pending.kind === "managed" && !viaId) return this.managedQueryReply(pending);
		if (this.now() >= pending.expires) {
			this.settleExpired(pending);
			return `${ICON.warn} 批准已超时（#${pending.seq}），命令未执行。请重新发起命令后再批准。`;
		}
		// BRD-005：工作单/计划是一次性计划批准——session/always 作用域无意义，解释后保留 pending。
		if ((pending.kind === "task" || pending.kind === "plan") && scope !== "once") {
			return `${ICON.info} 任务工作单是一次性计划批准：请直接回复 /approve（批准整单并开始执行）或 /deny（取消）。`;
		}
		// BRD-008：受管卡作用域受 binding.allowedScopes 限制（缺省仅 once）；越限保留 pending。
		if (pending.kind === "managed" && scope !== "once" && !(pending.allowedScopes ?? ["once"]).includes(scope)) {
			const id = pending.approvalId ? ` /approve ${pending.approvalId}` : "";
			this.persistPendings();
			return `${ICON.info} 该操作仅支持一次性批准：请直接回复${id || " /approve"}（或 /deny 取消）。`;
		}
		const latencyMs = pending.pushedAt !== undefined ? this.now() - pending.pushedAt : -1;
		this.removePending(pending);
		// R9 盲批检测（批准节奏过快提示，冷却期内只提示一次）。
		const blind = this.options.telemetry?.noteApprove(meta.chatKey, latencyMs) ?? false;
		// BRD-008：受管卡不写 session/always 共享存储——作用域经执行闭包传给绑定层自管持久化
		// （进 always/sessionOk 会把受管命令文本泄漏进普通命令作用域匹配，绝不共享）。
		if (scope === "session" && pending.kind !== "managed") {
			const map = this.sessionOk.get(meta.chatKey) ?? new Map<string, { expires: number; kind: PendingKind }>();
			map.set(pending.command, { expires: this.now() + (this.options.sessionTtlMs ?? DEFAULT_SESSION_TTL_MS), kind: pending.kind });
			this.sessionOk.set(meta.chatKey, map);
		} else if (scope === "always" && pending.kind !== "mount" && pending.kind !== "task" && pending.kind !== "plan" && pending.kind !== "managed") {
			const list = this.loadAlways();
			if (!list.includes(pending.command)) {
				list.push(pending.command);
				while (list.length > (this.options.maxAlways ?? DEFAULT_MAX_ALWAYS)) list.shift();
				this.saveAlways();
			}
		}
		pending.scope = scope;
		const reply = await this.track(this.run(meta, pending));
		// R7 规则建议（编码命令批准后：族统计达标 → 推送建议卡）。
		const suggestNote = this.maybeSuggestRule(meta.chatKey, pending, true);
		const blindNote = blind ? `\n\n${ICON.warn} 审批节奏过快（连续快速批准）——如是重复操作，可回复 /approve rule 确认放行规则，或在编码任务开始前用计划卡一次性批准。` : "";
		return `${reply}${suggestNote ?? ""}${blindNote}`;
	}

	private async decideDeny(meta: ApprovalMessage, pending: PendingCommand, viaId = false): Promise<string> {
		// BRD-008：受管卡只认显式审批 ID——裸/编号路径一律回查询回执（不消费 pending）。
		if (pending.kind === "managed" && !viaId) return this.managedQueryReply(pending, true);
		this.removePending(pending);
		this.settleWithoutRun(pending, "denied");
		this.options.telemetry?.recordDecision("denied", pending.pushedAt !== undefined ? this.now() - pending.pushedAt : -1);
		this.maybeSuggestRule(meta.chatKey, pending, false);
		return `${ICON.ok} 已取消 #${pending.seq} 请求，未执行。`;
	}

	private async approveAll(meta: ApprovalMessage): Promise<string> {
		const list = this.pendingsOf(meta.chatKey);
		if (!list.length) return this.missReply(meta.chatKey);
		// R3.2：all 只作用于命令类，且不含高风险（R6.1：高风险需逐条确认）。
		const eligible = list.filter((p) => p.kind === "command" && p.risk?.risk !== "high");
		const skipped = list.filter((p) => p !== eligible.find((e) => e.seq === p.seq));
		if (!eligible.length) {
			return `${ICON.warn} 当前待批均为高风险/计划/脚本/工作单类，需逐条确认：${list.map((p) => `/approve ${p.seq}`).join("、")}。`;
		}
		const receipts: string[] = [];
		for (const pending of eligible) {
			if (this.now() >= pending.expires) {
				this.settleExpired(pending);
				receipts.push(`#${pending.seq} ⚠️ 已超时取消。`);
				continue;
			}
			this.removePending(pending);
			pending.scope = "once";
			const latencyMs = pending.pushedAt !== undefined ? this.now() - pending.pushedAt : -1;
			this.options.telemetry?.noteApprove(meta.chatKey, latencyMs);
			try {
				const reply = await this.run(meta, pending);
				receipts.push(`#${pending.seq} ${reply}`);
			} catch (err) {
				receipts.push(`#${pending.seq} ❌ ${(err as Error).message.slice(0, 160)}`);
			}
		}
		const skipNote = skipped.length ? `\n\n${ICON.warn} 未包含（高风险/计划类需逐条确认）：${skipped.map((p) => `#${p.seq} \`${p.command.replaceAll("`", "'").slice(0, 80)}\``).join("、")}。` : "";
		return `${ICON.ok} 已批量批准 ${eligible.length} 项：\n\n${receipts.join("\n\n").slice(0, 8000)}${skipNote}`;
	}

	private async denyAll(meta: ApprovalMessage): Promise<string> {
		const list = this.pendingsOf(meta.chatKey);
		if (!list.length) return this.missReply(meta.chatKey);
		for (const pending of list) {
			this.removePending(pending);
			this.settleWithoutRun(pending, "denied");
			this.options.telemetry?.recordDecision("denied", pending.pushedAt !== undefined ? this.now() - pending.pushedAt : -1);
		}
		return `${ICON.ok} 已取消全部 ${list.length} 项待批请求，未执行。`;
	}

	/** R8.2：/approve later [30m]——延期全部待批（上限 2 次、自创建起总窗口 2 小时）。 */
	private approveLater(meta: ApprovalMessage, durationArg: string): string {
		const list = this.pendingsOf(meta.chatKey);
		if (!list.length) return this.missReply(meta.chatKey);
		const durationMs = parseDuration(durationArg) ?? 30 * 60_000;
		const extended: string[] = [];
		const refused: string[] = [];
		for (const pending of list) {
			if (pending.extensions >= LATER_MAX_EXTENSIONS) { refused.push(`#${pending.seq}（已延期 ${pending.extensions} 次）`); continue; }
			const newExpires = Math.min(this.now() + durationMs, pending.createdAt + LATER_MAX_TOTAL_MS);
			if (newExpires <= this.now()) { refused.push(`#${pending.seq}（总窗口已达 2 小时上限）`); continue; }
			pending.expires = newExpires;
			pending.extensions++;
			pending.reminded = false;
			// 挂起中的子会话按同一期限保持（等待计时器重置）。
			if (pending.waiter && !pending.waiter.settled) {
				if (pending.waiter.timer) clearTimeout(pending.waiter.timer);
				pending.waiter.timer = setTimeout(() => {
					if (pending.waiter?.settled) return;
					this.settleExpired(pending);
				}, Math.max(1000, pending.expires - this.now()));
			}
			extended.push(`#${pending.seq}（新期限 ${Math.round((newExpires - this.now()) / 1000)} 秒后）`);
		}
		this.persistPendings();
		const parts = [
			extended.length ? `${ICON.ok} 已延期：${extended.join("、")}。` : "",
			refused.length ? `${ICON.warn} 无法延期：${refused.join("、")}。` : "",
		].filter(Boolean);
		return parts.join("\n") || this.missReply(meta.chatKey);
	}

	/** R6.3：/undo <编号>——撤销工作区文件改动（10 分钟窗口）。 */
	private handleUndo(meta: ApprovalMessage, input: string): string | null {
		const match = /^\/undo(?:\s+(\d+))?$/i.exec(input.trim());
		if (!match) return null;
		const undo = this.options.undo;
		if (!undo) return `${ICON.info} 撤销未启用（需编码工作区审批形态）。`;
		const seq = match[1] ? Number(match[1]) : undefined;
		if (seq === undefined) {
			const list = this.pendingsOf(meta.chatKey);
			return `${ICON.info} 用法：/undo <编号>（执行回执中的编号）。`;
		}
		const entry = undo.findBySeq(meta.chatKey, seq);
		if (!entry) return `${ICON.warn} 未找到 #${seq} 的撤销快照（窗口 10 分钟，且只覆盖工作区文件操作）。`;
		return undo.undo(entry.id);
	}

	private handleApprovalsCommand(input: string): string | null {
		const match = /^\/approvals(?:\s+(?<sub>list|clear|rules|stats|revoke))(?:\s+(?<arg>[\S]+))?$/i.exec(input.trim());
		if (!match) {
			// 兼容旧 /approvals（= list）
			if (/^\/approvals?$/i.test(input.trim())) return this.handleApprovalsList("list");
			return null;
		}
		const sub = (match.groups?.sub ?? "list").toLowerCase();
		const arg = (match.groups?.arg ?? "").trim();
		if (sub === "rules") return this.options.rules?.renderRules() ?? `${ICON.info} 规则学习未启用。`;
		if (sub === "revoke") return arg ? (this.options.rules?.revoke(arg) ?? `${ICON.info} 规则学习未启用。`) : `${ICON.info} 用法：/approvals revoke <id>（用 /approvals rules 查看 id）。`;
		if (sub === "stats") return this.options.telemetry ? `${ICON.info} 详细统计见 /approvals stats 输出（由宿主聚合）。` : `${ICON.info} 审批统计未启用。`;
		return this.handleApprovalsList(sub);
	}

	/** R6：/approve//deny 落空时给带原因的文案（依据最近一次审批结局），永不出现裸「没有待批准」。 */
	private missReply(chatKey: string, number?: number): string {
		const record = this.history.get(chatKey);
		const numNote = number !== undefined ? `（编号 #${number} 不在当前待批队列）` : "";
		if (!record) {
			return `${ICON.info} 当前没有待批准的命令${numNote}。bot 发出审批卡后，回复 /approve（或 /approve <编号>、/approve all、/deny）即可处理。`;
		}
		const display = record.command.replaceAll("`", "'").slice(0, 160);
		const ttl = Math.round((this.options.pendingTtlMs ?? DEFAULT_PENDING_TTL_MS) / 1000);
		const reason = ({
			executed: "已被你批准并执行完成，无需再次批准",
			denied: "已被你取消（/deny），未执行",
			expired: `已超时自动取消（${ttl} 秒内未批准），未执行；请让 bot 重新发起后再批准`,
			superseded: "已被更新的审批请求替换（旧请求未执行）",
		} as const)[record.kind];
		return `${ICON.warn} 当前没有待批准的命令${numNote}。该会话最近一次审批请求（\`${display}\`）${reason}（${relativeTime(this.now() - record.at)}）。`;
	}

	private handleApprovalsList(sub: string): string {
		if (sub === "clear") {
			const count = this.loadAlways().length;
			this.always = [];
			this.saveAlways();
			return `${ICON.ok} 已清空永久放行列表（原 ${count} 条）。`;
		}
		const list = this.loadAlways();
		if (!list.length) return `${ICON.info} 永久放行列表为空。`;
		// 条目可能是命令或脚本（脚本可能很长），列表展示截断。
		const render = (entry: string): string =>
			entry.length > 120 ? `${entry.slice(0, 120)}…` : entry;
		return `${ICON.note} 永久放行 ${list.length} 条：\n${list.map((entry) => `- ${render(entry)}`).join("\n")}`;
	}

	/* ---------------- 执行与结算 ---------------- */

	/** 无执行结算（superseded/expired/denied）：移除、解析等待器（非 approved）、结局 emit。 */
	private settleWithoutRun(pending: PendingCommand, kind: "superseded" | "expired" | "denied"): void {
		this.removePending(pending);
		if (pending.waiter && !pending.waiter.settled) {
			pending.waiter.settled = true;
			if (pending.waiter.timer) clearTimeout(pending.waiter.timer);
			pending.waiter.signal?.removeEventListener("abort", pending.waiter.onAbort!);
			this.activeWaiters = Math.max(0, this.activeWaiters - 1);
			pending.waiter.resume?.();
			pending.waiter.resolve(kind === "expired" ? { status: "expired" } : { status: "denied" });
			pending.waiter = undefined;
		}
		if (kind === "expired") {
			this.emit(pending.chatKey, "expired", pending);
			this.options.telemetry?.recordDecision("expired", pending.pushedAt !== undefined ? this.now() - pending.pushedAt : -1);
		} else {
			this.emit(pending.chatKey, kind, pending);
		}
		this.persistPendings();
	}

	private settleExpired(pending: PendingCommand): void {
		this.settleWithoutRun(pending, "expired");
	}

	/** R7：编码命令批准/拒绝后记录族统计并检查建议阈值（推送建议卡）。 */
	private maybeSuggestRule(chatKey: string, pending: PendingCommand, approved: boolean): string | undefined {
		const rules = this.options.rules;
		const telemetry = this.options.telemetry;
		const root = pending.snapshot?.workspaceRoot;
		if (!rules || !telemetry || !root || pending.kind !== "command") return undefined;
		const segments = parseCommandSegments(pending.command);
		const seg = segments[0];
		if (!seg?.exec) return undefined;
		const family = familyKey(seg.exec, seg.subcommand, seg.flags);
		telemetry.recordFamilyDecision(family, root, approved);
		const counts = telemetry.familyCounts(family, root, 7 * 86_400_000);
		const suggestion = rules.maybeSuggest(chatKey, family, root, counts.approvals, counts.denies);
		if (!suggestion) return undefined;
		log.info("[approval] rule suggestion", { chatKey, family, approvals: counts.approvals });
		return `\n\n📎 规则建议：你已批准 \`${family}\` ${counts.approvals} 次（7 天内零拒绝）——是否在该工作区内自动放行该命令族？回复 /approve rule 确认，/deny 忽略（7 天内不再建议）。`;
	}

	private async run(meta: ApprovalMessage, pending: PendingCommand): Promise<string> {
		const { command, kind } = pending;
		// BRD-009 R3：模型侧回执（execute 双形态时与用户直答分离）。
		let modelResult: string | undefined;
		let undoId: string | undefined;
		try {
			let reply: string;
			if (kind === "managed") {
				// BRD-008：受管执行闭包——scope 为批准作用域（allowedScopes 在 decideSingle 已把守）；
				// 闭包只存在于本进程（不持久化），重启后 pending 不含闭包即报错 fail-closed。
				if (!pending.executeManaged) throw new Error("受管操作未启用执行闭包。");
				reply = await pending.executeManaged((pending.scope as "once" | "session" | "always") ?? "once");
			} else if (kind === "task") {
				// BRD-005 R1：工作单批准——宿主编排器启动整单（异步编排，回执立即返回）。
				if (!this.options.executeTask) throw new Error("任务工作单未启用（需审批模式 + 通道形态）。");
				reply = await this.options.executeTask(command);
			} else if (kind === "plan") {
				// BRD-014 R4：计划批准——宿主注册任务信封。
				if (!this.options.executePlan || !pending.plan) throw new Error("任务计划不可用。");
				reply = await this.options.executePlan({ chatKey: meta.chatKey, ...pending.plan });
			} else if (kind === "mount") {
				// BRD-004 R3：挂载授权无执行段——宿主记录授权（once/session TTL、always 持久化）并返回确认。
				if (!this.options.executeMount) throw new Error("当前未启用编码沙箱，目录挂载授权不可用。");
				reply = await this.options.executeMount({ command, mode: pending.mode ?? "ro", scope: (pending.scope as "once" | "session" | "always") ?? "once" });
			} else if (kind !== "script" || !this.options.executeScript) {
				// BRD-014 R1：编码命令按请求时快照执行（工作区 + 后端 + 编码超时）；快照失效不执行。
				let raw: string | ExecutedReply;
				if (kind === "command" && pending.snapshot && this.options.executeCoding) {
					const snapshotErr = this.validateSnapshot(pending.chatKey, pending.snapshot);
					if (snapshotErr) {
						raw = `${ICON.warn} 审批已通过，但执行上下文已失效，未执行：${snapshotErr}。请让 bot 重新发起该命令（将在当前工作区重新请求审批）。`;
					} else {
						const undoSnap = this.snapshotForUndo(meta.chatKey, pending);
						undoId = undoSnap?.undoId;
						raw = await this.options.executeCoding(command, pending.snapshot);
						if (undoSnap?.undoId && undoSnap.createdScan) {
							this.recordCreatedAfterExec(undoSnap.undoId, undoSnap.createdScan, pending.snapshot.workspaceRoot);
						}
					}
				} else {
					raw = await this.options.execute(command);
				}
				const executedReply = typeof raw === "string" ? { reply: raw } : raw;
				reply = executedReply.reply;
				modelResult = executedReply.modelResult;
			} else {
				const result = await this.options.executeScript(command);
				if (pending.test) {
					if (typeof result === "string") reply = `${ICON.warn} 脚本试跑执行器未返回可验证状态。`;
					else reply = await pending.test(result);
				} else if (typeof result !== "string" && result.status === "ok") {
					// 用户侧输出纪律（2026-12，宿主侧配套提示层 SHELL_OUTPUT_REPORT_RULE）：
					// 成功只发简短回执——原始输出经 modelResult 走结局 note → 续跑轮，
					// 由模型总结后发给用户（用户不直接看到执行结果原文）。
					modelResult = result.text;
					reply = `${ICON.ok} 脚本已执行完成，输出已回传——结论随后发你。`;
				} else {
					// string 旧形态与 rejected 安全校验判定直答用户；failed/timeout 走修复诊断（结论直答，失败可见性）。
					reply = typeof result === "string" ? result
						: result.status !== "failed" && result.status !== "timeout" ? result.text
						: await this.repairAfterFailure(meta, pending, result);
					// 脚本输出在 runShellScript 源头已截 2 万字符（< 默认溢出阈值）——不落盘，modelResult 留空。
				}
			}
			// R6.3：撤销提示（仅快照成功且执行未报上下文失效时）。
			if (undoId) reply = `${reply}${UNDO_HINT.replace("<编号>", `#${pending.seq}`)}`;
			// R2：同步等待——批准结局连同输出解析等待器（子会话原工具调用继续）。
			// 等待器消费者是编码子会话（模型侧）→ 用 modelResult（真实输出/spill 桩），
			// 不用 reply（用户侧简短回执——输出纪律后 reply 不再携带输出原文）。
			if (pending.waiter && !pending.waiter.settled) {
				pending.waiter.settled = true;
				if (pending.waiter.timer) clearTimeout(pending.waiter.timer);
				pending.waiter.signal?.removeEventListener("abort", pending.waiter.onAbort!);
				this.activeWaiters = Math.max(0, this.activeWaiters - 1);
				pending.waiter.resume?.();
				pending.waiter.resolve({ status: "approved", output: modelResult ?? reply });
				pending.waiter = undefined;
			}
			// R1：结局回注——无论成败，让模型知道审批已处理完，不再重提/声称等待批准。
			this.emit(meta.chatKey, "executed", pending, modelResult ?? reply);
			this.options.telemetry?.recordDecision("approved", pending.pushedAt !== undefined ? this.now() - pending.pushedAt : -1);
			// R9：reviewer 判决与用户决策一致率（deny 判决被批准 = 不一致）。
			if (pending.verdict) this.options.telemetry?.recordReviewerAgreement(pending.verdict !== "deny");
			return reply;
		} catch (error) {
			const reply = `${ICON.error} ${kind === "script" ? "脚本" : kind === "task" ? "任务工作单" : kind === "plan" ? "任务计划" : kind === "managed" ? "受管操作" : "命令"}执行失败：${(error as Error).message.slice(0, 240)}`;
			if (pending.waiter && !pending.waiter.settled) {
				pending.waiter.settled = true;
				if (pending.waiter.timer) clearTimeout(pending.waiter.timer);
				this.activeWaiters = Math.max(0, this.activeWaiters - 1);
				pending.waiter.resume?.();
				pending.waiter.resolve({ status: "approved", output: reply });
				pending.waiter = undefined;
			}
			this.emit(meta.chatKey, "executed", pending, reply);
			return reply;
		}
	}

	/** R1：快照有效性校验——工作区目录仍在，且（宿主提供当前 root 时）与当前注册的工作区一致。 */
	private validateSnapshot(chatKey: string, snapshot: ExecutionSnapshot): string | undefined {
		const currentRoot = this.options.resolveWorkspaceRoot?.(chatKey);
		return snapshotInvalidReason(snapshot, currentRoot);
	}

	/** R6.3：删除/覆盖写类编码命令执行前快照（失败不阻塞执行）。
	 *  同时返回 mv/cp 目标的「新建文件扫描」上下文——执行后由 recordCreatedAfterExec 补记
	 *  （评审修复 2026-12：recordCreated 原本无调用点，cp/mv 复制出的文件不进 undo 条目）。 */
	private snapshotForUndo(chatKey: string, pending: PendingCommand): { undoId?: string; createdScan?: CreatedScan } | undefined {
		const undo = this.options.undo;
		const snapshot = pending.snapshot;
		if (!undo || !snapshot) return undefined;
		const segments = parseCommandSegments(pending.command);
		const risk = assessRisk(segments);
		if (risk.category !== "delete" && risk.category !== "write") return undefined;
		let affected: string[];
		try {
			affected = collectAffectedPaths(pending.command, snapshot.cwd);
		} catch (err) {
			log.warn("[approval] undo affected scan failed:", (err as Error).message);
			return undefined;
		}
		if (!affected.length) return undefined;
		try {
			const undoId = undo.snapshot(chatKey, pending.seq, pending.command, snapshot.workspaceRoot, affected);
			if (!undoId) return undefined;
			return { undoId, createdScan: createdScanFor(segments, snapshot.workspaceRoot) };
		} catch (err) {
			log.warn("[approval] undo snapshot failed:", (err as Error).message);
			return undefined;
		}
	}

	/** R6.3 补记：执行后扫描 mv/cp 目标，新建文件进 undo 条目（撤销时删除；失败不阻塞）。 */
	private recordCreatedAfterExec(undoId: string, scan: CreatedScan, workspaceRoot: string): void {
		try {
			const pre = new Set(scan.preExisting);
			const created: string[] = [];
			let st: fs.Stats | undefined;
			try { st = fs.lstatSync(path.resolve(workspaceRoot, scan.destRel)); } catch { /* 目标仍不存在 */ }
			if (st?.isFile()) created.push(scan.destRel);
			else if (st?.isDirectory()) created.push(...listWorkspaceFilesUnder(workspaceRoot, scan.destRel));
			const fresh = created.filter((p) => !pre.has(p)).slice(0, 200);
			if (fresh.length) this.options.undo?.recordCreated(undoId, fresh);
		} catch (err) {
			log.warn("[approval] undo created scan failed:", (err as Error).message);
		}
	}

	private async repairAfterFailure(meta: ApprovalMessage, pending: PendingCommand, failure: ShellScriptResult): Promise<string> {
		const repair = this.options.repairScript;
		if (!repair) return failure.text;
		const attempts = pending.repairs ?? 0;
		if (attempts >= MAX_SCRIPT_REPAIRS) return `${failure.text}\n\n已达到本次脚本修订上限，请根据错误确认仍需处理的问题。`;
		try {
			const { diagnosis, script } = await repair(pending.command, failure, pending.goal);
			const diagnostic = `${failure.text}\n\n${ICON.info} 诊断：${diagnosis}`;
			const revised = script?.trim();
			if (!revised || revised === pending.command || revised.length > MAX_SCRIPT_CHARS) return diagnostic;
			await this.sweep();
			if (!this.options.isAllowed(meta)) {
				return `${diagnostic}\n暂时无法提交修订脚本，请先处理待批事项或确认当前权限。`;
			}
			// R3.4：修订脚本替换既有脚本 pending（同一意图新版本）。
			for (const existing of this.pendingsOf(meta.chatKey)) {
				if (existing.kind === "script") this.settleWithoutRun(existing, "superseded");
			}
			const expires = this.now() + (this.options.pendingTtlMs ?? DEFAULT_PENDING_TTL_MS);
			const revisedPending: PendingCommand = { ...pending, seq: this.nextSeq(meta.chatKey), command: revised, expires, extensions: 0, repairs: attempts + 1, waiter: undefined, quiet: false };
			delete revisedPending.waiter;
			this.insertPending(revisedPending);
			this.persistPendings();
			const pendingNote = this.describePending(meta.chatKey) ?? "";
			return `${diagnostic}\n\n${scriptApprovalCard(revised, true)}${pendingNote ? `\n\n${pendingNote}` : ""}`;
		} catch (error) {
			log.warn("[approval] 脚本诊断失败:", error);
			return `${failure.text}\n\n${ICON.warn} 自动诊断暂不可用，请根据错误信息确认执行环境。`;
		}
	}

	/* ---------------- sweep / 提醒 / 状态 ---------------- */

	async sweep(): Promise<void> {
		for (const list of [...this.pending.values()]) {
			for (const pending of [...list.values()]) {
				if (pending.expires <= this.now()) {
					this.settleExpired(pending);
					continue;
				}
				// R8.1：到期前 1 分钟提醒（每个 pending 最多一次；TTL 本身 ≤1min 的不提醒）。
				if (!pending.reminded && !pending.waiter
					&& (pending.ttlMs ?? this.options.pendingTtlMs ?? DEFAULT_PENDING_TTL_MS) > REMIND_BEFORE_MS
					&& pending.expires - this.now() <= REMIND_BEFORE_MS) {
					pending.reminded = true;
					const display = pending.command.replaceAll("`", "'").slice(0, 100);
					void this.safePush(pending.chatKey,
						`${ICON.warn} 待批请求 #${pending.seq}（\`${display}\`）将在约 ${Math.max(1, Math.round((pending.expires - this.now()) / 1000))} 秒后自动取消，不会执行。可回复 /approve ${pending.seq} 批准，或 /approve later 30m 延期。`);
				}
			}
		}
		for (const [chatKey, map] of this.sessionOk) {
			for (const [command, grant] of map) {
				if (grant.expires <= this.now()) map.delete(command);
			}
			if (!map.size) this.sessionOk.delete(chatKey);
		}
		this.options.undo?.sweep();
	}

	/** /status 审批行用：该 chatKey 待批数量。 */
	pendingCount(chatKey: string): number { return this.pendingsOf(chatKey).length; }

	/** R3：pending 感知——宿主在每轮 LLM 输入前注入；无 pending 返回 undefined。 */
	describePending(chatKey: string): string | undefined {
		const list = this.pendingsOf(chatKey);
		if (!list.length) return undefined;
		const render = (p: PendingCommand): string => {
			const remaining = Math.max(0, Math.round((p.expires - this.now()) / 1000));
			const display = p.command.replaceAll("`", "'").slice(0, 100);
			const kindLabel = p.kind === "script" ? "脚本" : p.kind === "mount" ? "目录挂载授权" : p.kind === "task" ? "任务工作单" : p.kind === "plan" ? "任务计划" : p.kind === "managed" ? "受管操作" : "命令";
			const idSuffix = p.kind === "managed" && p.approvalId ? `；批准/取消需显式回复 /approve ${p.approvalId}（裸 /approve 不结算）` : "";
			return `#${p.seq} ${kindLabel} \`${display}\`（约 ${remaining} 秒后自动取消）${idSuffix}`;
		};
		if (list.length === 1) {
			const p = list[0]!;
			return `${ICON.queue} 当前有一条待批审批等待用户处理：${render(p)}。` +
				`若用户本轮消息与此相关，请勿重复提交同一请求，可提醒用户回复 /approve（或 /approve ${p.seq}）；与此无关则正常回答用户的问题。`;
		}
		return `${ICON.queue} 当前有 ${list.length} 项待批审批等待用户处理：\n${list.map(render).join("\n")}。` +
			`若用户本轮消息与此相关，请勿重复提交同一请求，可提醒用户回复 /approve all（不含高风险）或逐条 /approve <编号>；与此无关则正常回答用户的问题。`;
	}

	async close(): Promise<void> {
		// 优雅关停：pending 落盘（重启后恢复为异步待批——R8.3），等待器以 aborted 解析
		// （子会话随进程消亡，挂起的工具调用不能悬挂关停链）。
		this.persistPendings();
		for (const list of [...this.pending.values()]) {
			for (const pending of [...list.values()]) {
				if (pending.waiter && !pending.waiter.settled) {
					pending.waiter.settled = true;
					if (pending.waiter.timer) clearTimeout(pending.waiter.timer);
					this.activeWaiters = Math.max(0, this.activeWaiters - 1);
					pending.waiter.resume?.();
					pending.waiter.resolve({ status: "aborted" });
				}
			}
		}
		await Promise.allSettled(this.active);
		this.pending.clear();
	}

	/** /clear 联动：丢弃全部 pending 与历史（会话清空后模型上下文已失，残留审批卡必落空）。 */
	clear(): void {
		const dropped = [...this.pending.values()].reduce((sum, map) => sum + map.size, 0);
		for (const list of [...this.pending.values()]) {
			for (const pending of [...list.values()]) {
				if (pending.waiter && !pending.waiter.settled) {
					pending.waiter.settled = true;
					if (pending.waiter.timer) clearTimeout(pending.waiter.timer);
					this.activeWaiters = Math.max(0, this.activeWaiters - 1);
					pending.waiter.resume?.();
					pending.waiter.resolve({ status: "denied" });
				}
			}
		}
		this.pending.clear();
		this.seqCounters.clear();
		this.history.clear();
		this.settledIds.clear();
		this.options.rules?.clearAll();
		this.options.undo?.clear();
		try { fs.rmSync(this.pendingStorePath(), { force: true }); } catch { /* 忽略 */ }
		if (dropped) log.info("[approval] cleared with sessions", { dropped });
	}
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
