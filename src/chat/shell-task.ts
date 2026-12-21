import fs from "node:fs";
import path from "node:path";
import { createHash, randomBytes } from "node:crypto";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { classifierPlatform, classifyCommand, matchesReadOnly, type ClassifierPlatform } from "../../tools/bash.ts";
import { classifyScript, type ShellScriptResult } from "../../tools/script-shell.ts";
import { launchValidatedCommand, type LaunchCommandResult } from "../../tools/shell-launcher.ts";
import type { WaitOutcome } from "./approval-cards.ts";
import { writeJsonDurable } from "../config/durable-write.ts";
import { sanitizeId } from "../config/config.ts";
import { log } from "../infra/logger.ts";
import { ICON } from "./ui.ts";

/**
 * BRD-028 Shell 运维任务执行与验收（R1–R7）。
 *
 * 宿主以任务 ID 关联步骤、尝试、审批与检查（R3）；执行前确定检查及判定依据（R4）；
 * 依赖推进 + 终态分类 + 只读一次性重试（R5）；不做自动修订重放（R6——修订经模型重新
 * 提交并逐版审批）；用户收到结论/关键数值/未完成项/下一步（R7）。
 *
 * 安全边界：
 * - 诊断任务（kind=diagnosis）每一步都必须是内置只读命令（matchesReadOnly）——
 *   构造性保证零写入、零删除、零脚本审批（AC1）。
 * - 变更任务的命令步与验证命令一律先过 classifyCommand 门禁；脚本步过 classifyScript。
 * - 所有执行经统一 argv 启动器（launchValidatedCommand）——直跑与审批后执行同一份
 *   已校验 argv（R2）；审批后执行由 ApprovalGate 内部走同一起动器。
 * - 记录按 chatKey 绑定：跨主体凭任务 ID 查询/结算一律零数据（AC4）。
 * - 结果存储写失败 fail-open（不阻塞执行、不触发重跑，AC5）；缺失退出码保留未知，
 *   禁止从回执文案推测成功（R3）。
 */

/* ------------------------------------------------------------------ */
/* 类型与终态判定                                                       */
/* ------------------------------------------------------------------ */

export type ShellStepCheck =
	| { kind: "exit-zero" }
	| { kind: "output-contains"; text: string }
	| { kind: "numeric-ge"; label: string; target: number; unit?: string }
	| { kind: "numeric-le"; label: string; target: number; unit?: string };

/** 单次尝试终态（R5 七类 + 执行完成/未知）。 */
export type ShellTerminal =
	| "executed"        // 已启动并正常退出（exitCode 有效）
	| "exec_failed"     // 已启动、非零退出且无通过检查
	| "launch_failed"   // 程序未能启动（ENOENT 等）
	| "timed_out"       // 超时 SIGKILL
	| "cancelled"       // 用户取消（/stop、审批拒绝/过期）
	| "output_overflow" // 输出超限被杀（maxBuffer）
	| "unknown";        // 结果未知（异步审批执行、缺失退出码）

/** 面向用户的任务结果（结果判定表八值）。 */
export type ShellTaskOutcome =
	| "verified"            // 已验证
	| "acceptance_failed"   // 验收失败
	| "executed_unverified" // 已执行，未验证
	| "partial"             // 部分完成
	| "not_executed"        // 未执行（审批未通过/撤权/过期，尚未启动）
	| "launch_failed"       // 启动失败
	| "exec_failed"         // 执行失败
	| "terminated";         // 终止（超时/取消/失联）

export const OUTCOME_LABELS: Record<ShellTaskOutcome, string> = {
	verified: "已验证",
	acceptance_failed: "验收失败",
	executed_unverified: "已执行，未验证",
	partial: "部分完成",
	not_executed: "未执行",
	launch_failed: "启动失败",
	exec_failed: "执行失败",
	terminated: "已终止",
};

export interface ShellAttemptRecord {
	at: number;
	/** 是否真的启动（false = 未启动：审批未过/门禁拒绝/启动原语失败）。 */
	launched: boolean;
	/** number=正常退出；null=被信号终止；undefined=未知。缺失退出码保留未知。 */
	exitCode?: number | null;
	terminal: ShellTerminal;
	durationMs?: number;
	/** 输出被截断（关键字段可能缺失——检查按未验证处理）。 */
	truncated?: boolean;
	approvalSeq?: number;
	approvalDecision?: "approved" | "granted" | "denied" | "expired" | "fallback" | "cancelled";
}

export interface ShellStepRecord {
	id: string;
	kind: "command" | "script";
	content: string;
	dependsOn: string[];
	check?: ShellStepCheck;
	/** 变更步的独立只读复核命令（R4：验证命令同样过门禁，输出喂给本步检查）。 */
	verifyCommand?: string;
	status: "pending" | "awaiting_approval" | "running" | "done" | "skipped" | "failed" | "cancelled";
	/** 只读复核结果覆盖主输出的检查结论。 */
	checkResult?: "pass" | "fail" | "unverified";
	checkDetail?: string;
	skipReason?: string;
	attempts: ShellAttemptRecord[];
}

export interface ShellTaskRecord {
	schema: 1;
	id: string;
	chatKey: string;
	goal: string;
	kind: "diagnosis" | "mutation";
	createdAt: number;
	updatedAt: number;
	steps: ShellStepRecord[];
	/** 任务终态（settled 一次写入，取消与迟到回调竞态只有一个终态）。 */
	outcome?: ShellTaskOutcome;
	outcomeAt?: number;
	/** 终态补充说明（阻塞原因/未验证原因）。 */
	outcomeNote?: string;
	/** BRD-029：环境标识（运行目录摘要，非完整路径）。 */
	env?: string;
}

/* ------------------------------------------------------------------ */
/* 校验与限额                                                           */
/* ------------------------------------------------------------------ */

export const MAX_TASK_STEPS = 8;
export const MAX_GOAL_CHARS = 500;
export const MAX_COMMAND_CHARS = 4096;
export const MAX_STEP_ATTEMPTS = 6;
export const MAX_CHECK_TEXT_CHARS = 200;
export const MAX_LABEL_CHARS = 40;
/** 记录序列化字节上限（BRD-028）：超限拒绝落盘（fail-open——save 不抛、不阻塞执行与结论）。 */
export const MAX_RECORD_BYTES = 128 * 1024;
const RETENTION_DAYS = 30;

export interface ShellTaskSubmission {
	goal: string;
	kind: "diagnosis" | "mutation";
	steps: Array<{
		id?: string;
		command?: string;
		script?: string;
		dependsOn?: string[];
		check?: unknown;
		verifyCommand?: string;
	}>;
}

function finiteTarget(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value) && Math.abs(value) <= 1e15;
}

/** 检查规格校验（fail-closed）：非法形态整单拒绝。 */
export function parseCheck(value: unknown): ShellStepCheck | undefined {
	if (value === undefined || value === null) return undefined;
	if (typeof value !== "object" || Array.isArray(value)) throw new Error("检查规格必须是对象。");
	const rule = value as Record<string, unknown>;
	switch (rule.kind) {
		case "exit-zero":
			return Object.keys(rule).length === 1 ? { kind: "exit-zero" } : undefined;
		case "output-contains":
			return Object.keys(rule).length === 2 && typeof rule.text === "string"
				&& rule.text.length > 0 && rule.text.length <= MAX_CHECK_TEXT_CHARS
				? { kind: "output-contains", text: rule.text } : undefined;
		case "numeric-ge":
		case "numeric-le": {
			if (Object.keys(rule).length !== 3 && Object.keys(rule).length !== 4) return undefined;
			if (typeof rule.label !== "string" || !rule.label.trim() || rule.label.length > MAX_LABEL_CHARS) return undefined;
			if (!finiteTarget(rule.target)) return undefined;
			if (rule.unit !== undefined && (typeof rule.unit !== "string" || !rule.unit.trim() || rule.unit.length > 12)) return undefined;
			return rule.unit === undefined
				? { kind: rule.kind, label: rule.label.trim(), target: rule.target }
				: { kind: rule.kind, label: rule.label.trim(), target: rule.target, unit: rule.unit.trim() };
		}
		default:
			return undefined;
	}
}

export interface ParsedStep {
	id: string;
	kind: "command" | "script";
	content: string;
	dependsOn: string[];
	check?: ShellStepCheck;
	verifyCommand?: string;
}

/** 提交校验：步骤数/目标长度/依赖 DAG/诊断只读约束，fail-closed 整单拒绝。 */
export function parseSubmission(submission: ShellTaskSubmission): { goal: string; kind: "diagnosis" | "mutation"; steps: ParsedStep[] } {
	const goal = String(submission.goal ?? "").trim();
	if (!goal || goal.length > MAX_GOAL_CHARS) throw new Error(`目标描述为空或超过 ${MAX_GOAL_CHARS} 字符。`);
	if (submission.kind !== "diagnosis" && submission.kind !== "mutation") throw new Error("任务类型必须是 diagnosis 或 mutation。");
	if (!Array.isArray(submission.steps) || submission.steps.length === 0 || submission.steps.length > MAX_TASK_STEPS) {
		throw new Error(`步骤数必须为 1..${MAX_TASK_STEPS}。`);
	}
	const ids = new Set<string>();
	const steps: ParsedStep[] = submission.steps.map((raw, index) => {
		const id = typeof raw.id === "string" && /^[a-z0-9_-]{1,32}$/i.test(raw.id) ? raw.id : `s${index + 1}`;
		if (ids.has(id)) throw new Error(`步骤 ID 重复：${id}`);
		ids.add(id);
		const command = typeof raw.command === "string" ? raw.command.trim() : "";
		const script = typeof raw.script === "string" ? raw.script.trim() : "";
		if (Boolean(command) === Boolean(script)) throw new Error(`步骤 ${id}：command 与 script 必须二选一。`);
		if (command && command.length > MAX_COMMAND_CHARS) throw new Error(`步骤 ${id}：命令超过 ${MAX_COMMAND_CHARS} 字符。`);
		if (script && script.length > 16 * 1024) throw new Error(`步骤 ${id}：脚本超过长度上限。`);
		const dependsOn = Array.isArray(raw.dependsOn)
			? raw.dependsOn.map((d) => String(d).trim()).filter(Boolean)
			: [];
		for (const dep of dependsOn) {
			if (!ids.has(dep)) throw new Error(`步骤 ${id} 依赖未声明的步骤 ${dep}。`);
		}
		if (new Set(dependsOn).size !== dependsOn.length) throw new Error(`步骤 ${id} 依赖重复。`);
		const check = parseCheck(raw.check);
		if (raw.check !== undefined && raw.check !== null && !check) throw new Error(`步骤 ${id}：检查规格无效。`);
		const verifyCommand = typeof raw.verifyCommand === "string" ? raw.verifyCommand.trim() : "";
		if (verifyCommand.length > MAX_COMMAND_CHARS) throw new Error(`步骤 ${id}：验证命令超过 ${MAX_COMMAND_CHARS} 字符。`);
		return { id, kind: command ? "command" : "script", content: command || script, dependsOn, ...(check ? { check } : {}), ...(verifyCommand ? { verifyCommand } : {}) };
	});
	// 依赖 DAG（无环）：拓扑排序计数。
	const remaining = new Map(steps.map((s) => [s.id, s.dependsOn.length]));
	let progressed = true;
	while (remaining.size) {
		if (!progressed) throw new Error("步骤依赖存在环。");
		progressed = false;
		for (const [id, count] of [...remaining]) {
			if (count === 0) { remaining.delete(id); progressed = true; }
		}
		for (const [id] of remaining) {
			const step = steps.find((s) => s.id === id)!;
			remaining.set(id, step.dependsOn.filter((d) => remaining.has(d)).length);
		}
	}
	return { goal, kind: submission.kind, steps };
}

/* ------------------------------------------------------------------ */
/* 检查评估（R4）                                                       */
/* ------------------------------------------------------------------ */

export interface CheckEvaluation {
	result: "pass" | "fail" | "unverified";
	detail?: string;
}

/** 受限数值匹配：在输出中找「label value unit」形态（label 行内定位 + 第一个数值）。 */
export function extractNumeric(output: string, label: string): { value: number; unit?: string } | undefined {
	const lines = output.split(/\r\n?|\n/);
	const labelNorm = label.trim().toLowerCase();
	for (const line of lines) {
		const idx = line.toLowerCase().indexOf(labelNorm);
		if (idx < 0) continue;
		const rest = line.slice(idx + labelNorm.length).replace(/^[\s:：=]+/, "");
		const match = /([+-]?\d+(?:\.\d+)?)\s*([A-Za-z°%μ一-龥]{0,12})/.exec(rest);
		if (!match) continue;
		const value = Number(match[1]);
		if (!Number.isFinite(value)) continue;
		return { value, ...(match[2] ? { unit: match[2] } : {}) };
	}
	return undefined;
}

export function evaluateCheck(
	check: ShellStepCheck,
	output: string,
	facts: { exitCode?: number | null; truncated?: boolean; executed: boolean },
): CheckEvaluation {
	if (!facts.executed) return { result: "unverified", detail: "该步骤未启动，无法评估。" };
	if (facts.truncated) return { result: "unverified", detail: "输出被截断，关键字段可能缺失。" };
	switch (check.kind) {
		case "exit-zero":
			return facts.exitCode === 0
				? { result: "pass" }
				: { result: "fail", detail: `退出码 ${facts.exitCode === null || facts.exitCode === undefined ? "未知" : facts.exitCode} ≠ 0` };
		case "output-contains":
			return output.includes(check.text)
				? { result: "pass", detail: `输出包含 ${JSON.stringify(check.text)}` }
				: { result: "fail", detail: `输出未包含 ${JSON.stringify(check.text)}` };
		case "numeric-ge":
		case "numeric-le": {
			const found = extractNumeric(output, check.label);
			if (!found) return { result: "unverified", detail: `输出中未找到「${check.label}」的数值。` };
			const unitNote = check.unit && found.unit && !found.unit.toLowerCase().startsWith(check.unit.toLowerCase())
				? `（单位 ${found.unit}，与预期 ${check.unit} 不符——按数值比较，请人工核对）` : "";
			const cmp = check.kind === "numeric-ge" ? found.value >= check.target : found.value <= check.target;
			const op = check.kind === "numeric-ge" ? "≥" : "≤";
			return cmp
				? { result: "pass", detail: `${check.label}=${found.value}${found.unit ?? ""} ${op} ${check.target}${check.unit ?? ""}${unitNote}` }
				: { result: "fail", detail: `${check.label}=${found.value}${found.unit ?? ""}，不满足 ${op} ${check.target}${check.unit ?? ""}${unitNote}` };
		}
	}
}

/* ------------------------------------------------------------------ */
/* 任务存储                                                             */
/* ------------------------------------------------------------------ */

function taskFile(stateDir: string, id: string): string {
	return path.join(stateDir, "shell-tasks", `${sanitizeId(id)}.json`);
}

function validTaskId(id: string): boolean {
	return /^st-[0-9a-z]{1,16}-[0-9a-f]{6}$/.test(id);
}

/** 结构校验（读取侧 fail-closed：损坏记录按不存在处理）。 */
function isRecord(value: unknown): value is ShellTaskRecord {
	if (typeof value !== "object" || value === null) return false;
	const r = value as Record<string, unknown>;
	return r.schema === 1 && typeof r.id === "string" && validTaskId(r.id)
		&& typeof r.chatKey === "string" && typeof r.goal === "string"
		&& (r.kind === "diagnosis" || r.kind === "mutation")
		&& Array.isArray(r.steps);
}

function pruneRecord(record: ShellTaskRecord): ShellTaskRecord {
	for (const step of record.steps) {
		if (step.attempts.length > MAX_STEP_ATTEMPTS) step.attempts = step.attempts.slice(-MAX_STEP_ATTEMPTS);
	}
	return record;
}

export class ShellTaskStore {
	private readonly stateDir: string;
	private readonly now: () => number;
	/**
	 * BRD-029：终态回调（serve 注入复盘桥）。save 时 outcome 相对上次记录发生变化才触发
	 * ——同一终态重复落盘（审批回调/迟到对账）只触发一次（R2「重放同一终态只计一次」）。
	 */
	onTerminal?: (record: ShellTaskRecord) => void;
	private readonly lastOutcome = new Map<string, ShellTaskOutcome>();

	constructor(stateDir: string, now: () => number = Date.now) {
		this.stateDir = stateDir;
		this.now = now;
	}

	nowMs(): number {
		return this.now();
	}

	/** chatKey 绑定访问：跨主体一律「不存在」（零数据）。 */
	get(id: string, chatKey: string): ShellTaskRecord | undefined {
		if (!validTaskId(id)) return undefined;
		try {
			const raw = fs.readFileSync(taskFile(this.stateDir, id), "utf8");
			const parsed: unknown = JSON.parse(raw);
			if (!isRecord(parsed) || parsed.chatKey !== chatKey) return undefined;
			return parsed;
		} catch {
			return undefined;
		}
	}

	list(chatKey: string, limit = 10): ShellTaskRecord[] {
		const dir = path.join(this.stateDir, "shell-tasks");
		let entries: string[];
		try { entries = fs.readdirSync(dir); } catch { return []; }
		const records: ShellTaskRecord[] = [];
		for (const entry of entries.sort().reverse()) {
			if (!entry.endsWith(".json") || records.length >= limit) continue;
			try {
				const parsed: unknown = JSON.parse(fs.readFileSync(path.join(dir, entry), "utf8"));
				if (isRecord(parsed) && parsed.chatKey === chatKey) records.push(parsed);
			} catch { /* 损坏记录跳过 */ }
		}
		return records;
	}

	/** fail-open 持久化：写失败仅记日志（AC5：结果存储不可用不触发重跑、不阻塞结论）。 */
	save(record: ShellTaskRecord): void {
		record.updatedAt = this.now();
		const bounded = pruneRecord(record);
		// BRD-028 记录字节上限：超限拒绝落盘（选择拒绝而非截断——记录是审计证据账本，
		// 静默截断会让复盘把残缺证据当完整；与写失败同 fail-open 路径，不抛不阻塞）。
		if (Buffer.byteLength(JSON.stringify(bounded), "utf8") > MAX_RECORD_BYTES) {
			log.warn("[shell-task] record exceeds MAX_RECORD_BYTES, not persisted:", { id: record.id });
		} else {
			const result = writeJsonDurable(taskFile(this.stateDir, record.id), bounded);
			if (result.kind !== "committed") {
				log.warn("[shell-task] record write failed:", result.kind === "failed" ? result.reason : result.reason);
			}
		}
		// BRD-029：终态首次落盘时回调复盘桥（进程内去重——同终态重放不重复计数）。
		if (record.outcome && this.onTerminal && this.lastOutcome.get(record.id) !== record.outcome) {
			this.lastOutcome.set(record.id, record.outcome);
			try {
				this.onTerminal(record);
			} catch (err) {
				log.warn("[shell-task] terminal callback failed:", (err as Error).message);
			}
		}
	}

	newId(): string {
		return `st-${Date.now().toString(36)}-${randomBytes(3).toString("hex")}`;
	}

	/** 保留期清理（随低峰 sweeper 调用）。 */
	prune(): number {
		const dir = path.join(this.stateDir, "shell-tasks");
		let entries: string[];
		try { entries = fs.readdirSync(dir); } catch { return 0; }
		const cutoff = this.now() - RETENTION_DAYS * 86_400_000;
		let removed = 0;
		for (const entry of entries) {
			if (!entry.endsWith(".json")) continue;
			const full = path.join(dir, entry);
			try {
				if (fs.statSync(full).mtimeMs < cutoff) { fs.rmSync(full, { force: true }); removed++; }
			} catch { /* 尽力而为 */ }
		}
		return removed;
	}
}

/* ------------------------------------------------------------------ */
/* 运行器                                                               */
/* ------------------------------------------------------------------ */

/** 门禁钩子（serve/assembly 注入；单元测试注入 fake）。 */
export interface ShellTaskGate {
	/** 命令同步等待审批：approved 携带已执行回执（gate 内部经统一启动器执行）；granted=已放行直接执行；fallback=异步卡。 */
	requestAndWaitCommand: (command: string, why?: string, signal?: AbortSignal) => Promise<WaitOutcome>;
	/** 脚本审批卡（异步）：审批通过后宿主执行脚本并以 test 回调回传 ShellScriptResult。 */
	requestScriptTrial: (script: string, test: (result: ShellScriptResult) => Promise<string>) => Promise<string>;
}

export interface ShellTaskHooks {
	gate?: ShellTaskGate;
	/** 敏感/硬拒/白名单门禁输入。 */
	guards: { allowlist: string[]; sensitivePatterns: string[]; hardDeny: string[] };
	cwd: string;
	timeoutMs: number;
	/** 统一 argv 启动器（默认 launchValidatedCommand；测试注入记录器断言 argv 一致性）。 */
	launch?: (command: string, opts: { timeoutMs: number; signal?: AbortSignal }) => Promise<LaunchCommandResult>;
}

const TERMINAL_LABELS: Record<ShellTerminal, string> = {
	executed: "已执行",
	exec_failed: "执行失败",
	launch_failed: "启动失败",
	timed_out: "超时",
	cancelled: "已取消",
	output_overflow: "输出超限",
	unknown: "结果未知",
};

export function terminalFromLaunch(result: LaunchCommandResult): ShellTerminal {
	if (result.aborted) return "cancelled";
	if (result.killed) return "timed_out";
	if (!result.launched) return "launch_failed";
	if (result.exitCode === 0) return "executed";
	if (typeof result.exitCode === "number") return "exec_failed";
	return "unknown";
}

function terminalFromScript(result: ShellScriptResult): ShellTerminal {
	switch (result.status) {
		case "ok": return "executed";
		case "failed": return typeof result.exitCode === "number" ? "exec_failed" : "unknown";
		case "timeout": return "timed_out";
		case "cancelled": return "cancelled";
		case "rejected": return "launch_failed";
	}
}

/** 任务终态判定（结果判定表；一次 settle，取消与迟到回调只有一个终态）。 */
export function settleOutcome(record: ShellTaskRecord, note?: string): ShellTaskOutcome {
	if (record.outcome) return record.outcome; // 已终态：不再覆盖（单终态竞态保证）
	const steps = record.steps;
	const set = (outcome: ShellTaskOutcome): ShellTaskOutcome => {
		record.outcome = outcome;
		record.outcomeAt = Date.now();
		record.outcomeNote = note;
		return outcome;
	};
	// 无任何已启动尝试 → 未执行（审批未过/撤权/过期或全部挂起）。
	if (!steps.some((s) => s.attempts.some((a) => a.launched))) return set("not_executed");
	// 已启动的尝试被超时/取消/输出超限终止 → 终止（副作用不明先核对，禁止自动续写）。
	if (steps.some((s) => s.attempts.some((a) => a.launched
		&& (a.terminal === "timed_out" || a.terminal === "output_overflow" || a.terminal === "cancelled")))) {
		return set("terminated");
	}
	const allSettled = steps.every((s) => s.status === "done" || s.status === "skipped" || s.status === "failed");
	const passed = steps.filter((s) => s.checkResult === "pass").length;
	if (!allSettled) return set(passed > 0 ? "partial" : "not_executed"); // 等待审批步挂起
	const checkFail = steps.some((s) => s.checkResult === "fail");
	const checks = steps.filter((s) => s.check);
	const checkUnverified = checks.some((s) => s.checkResult !== "pass");
	const blocked = steps.some((s) => s.status === "failed" || s.status === "skipped");
	if (checkFail) return set("acceptance_failed");
	if (blocked) {
		if (passed > 0) return set("partial");
		const launchFail = steps.find((s) => s.status === "failed" && s.attempts.some((a) => a.terminal === "launch_failed"));
		return set(launchFail ? "launch_failed" : "exec_failed");
	}
	// 全部执行且无阻塞：有声明检查全过 → 已验证；无检查/检查未证实 → 未验证（不计为成功）。
	if (checks.length === 0) return set("executed_unverified");
	if (checkUnverified) return set(passed > 0 ? "partial" : "executed_unverified");
	return set("verified");
}

const OUTCOME_NEXT_STEP: Record<ShellTaskOutcome, string> = {
	verified: "可作为成功样本复用。",
	acceptance_failed: "对照实测值与目标差距，确认后调整命令或验收条件重试。",
	executed_unverified: "补充明确的验收检查（或重跑并保留完整输出）后再下结论。",
	partial: "先解除阻塞项，再让模型续跑剩余步骤（引用本任务 ID）。",
	not_executed: "确认审批意愿后重新发起（不要换工具或拆段绕过拒绝）。",
	launch_failed: "确认命令在目标主机可用后重试。",
	exec_failed: "根据失败步骤的退出码与输出定位后重试。",
	terminated: "先核对现场已发生的变更，再决定续跑或回退；未确认前不要自动重放写操作。",
};

/** R7 结论渲染：结论/关键数值/未完成项/下一步。 */
export function renderShellConclusion(record: ShellTaskRecord): string {
	const outcome = record.outcome ?? (record.steps.every((s) => s.status === "pending" || s.status === "awaiting_approval")
		? "not_executed" : "partial");
	const lines: string[] = [`${ICON.info} Shell 任务 ${record.id}（${record.kind === "diagnosis" ? "诊断" : "变更"}）· ${OUTCOME_LABELS[outcome]}`];
	lines.push(`目标：${record.goal}`);
	const keyValues: string[] = [];
	const unfinished: string[] = [];
	for (const step of record.steps) {
		const last = step.attempts.at(-1);
		const head = `- ${step.id}（${step.kind === "command" ? "命令" : "脚本"}）`;
		if (step.status === "skipped") {
			unfinished.push(`${head} 跳过：${step.skipReason ?? "先决步骤未通过"}`);
			continue;
		}
		if (step.status === "awaiting_approval") {
			unfinished.push(`${head} 等待审批（未启动）`);
			continue;
		}
		if (step.status === "failed" || (step.status === "done" && step.checkResult === "fail")) {
			const detail = step.checkDetail ?? step.skipReason ?? (last ? TERMINAL_LABELS[last.terminal] : "失败");
			unfinished.push(`${head} ${step.status === "failed" ? `失败（${detail}）` : `验收不符（${detail}）`}`);
		}
		if (step.checkResult === "pass" && step.checkDetail) keyValues.push(step.checkDetail);
		else if (step.checkResult === "unverified" && step.checkDetail) unfinished.push(`${head} 未验证：${step.checkDetail}`);
	}
	if (keyValues.length) lines.push(`关键数值：${keyValues.join("；")}`);
	if (unfinished.length) lines.push(`未完成项：\n${unfinished.join("\n")}`);
	if (record.outcomeNote) lines.push(record.outcomeNote);
	lines.push(`下一步：${OUTCOME_NEXT_STEP[outcome]}`);
	return lines.join("\n");
}

/** 审批事件对账（serve-approval gate.onOutcome 全局单点）：deny/expire/supersede → 结算
 * 对应 chatKey 下等待中的同内容步（executed 由脚本 test 回调/同步等待承接；跨主体零数据）。 */
export function settleAwaitingShellTasks(store: ShellTaskStore, event: { chatKey: string; kind: string; command: string }): void {
	if (event.kind !== "denied" && event.kind !== "expired" && event.kind !== "superseded") return;
	for (const record of store.list(event.chatKey, 20)) {
		if (record.outcome) continue;
		let touched = false;
		for (const step of record.steps) {
			if (step.status !== "awaiting_approval" || step.content !== event.command) continue;
			const decision = event.kind === "expired" ? "expired" : "denied";
			step.attempts.push({ at: Date.now(), launched: false, terminal: "cancelled", approvalDecision: decision });
			step.status = "failed";
			step.skipReason = decision === "expired" ? "审批过期，未启动" : "审批未通过，未启动";
			touched = true;
		}
		if (touched) {
			settleOutcome(record, "存在未获批准的步骤，任务未继续。");
			store.save(record);
		}
	}
}

/** 依赖顺序推进的多步 Shell 任务运行器。 */
export class ShellTaskRunner {
	private readonly launch: NonNullable<ShellTaskHooks["launch"]>;
	private readonly hooks: ShellTaskHooks;
	private readonly store: ShellTaskStore;

	constructor(hooks: ShellTaskHooks, store: ShellTaskStore) {
		this.hooks = hooks;
		this.store = store;
		this.launch = hooks.launch ?? ((command, opts) => launchValidatedCommand(command, { cwd: hooks.cwd, timeoutMs: opts.timeoutMs, signal: opts.signal, maxBuffer: 4 * 1024 * 1024 }));
	}

	private platform(): ClassifierPlatform {
		return classifierPlatform();
	}

	private classify(command: string): ReturnType<typeof classifyCommand> {
		return classifyCommand(command, {
			allowlist: this.hooks.guards.allowlist,
			sensitivePatterns: this.hooks.guards.sensitivePatterns,
			hardDeny: this.hooks.guards.hardDeny,
			// 有审批通道时白名单/只读外命令转审批（而非直接拒绝）；无通道 fail-closed 拒。
			needsApproval: Boolean(this.hooks.gate),
			platform: this.platform(),
		});
	}

	/** 审批事件对账已上移为独立函数 settleAwaitingShellTasks（serve-approval 全局注册）。 */

	/** 创建并执行任务（工具入口）。返回结论文本；记录 fail-open 持久化。 */
	async run(chatKey: string, submission: ShellTaskSubmission, signal?: AbortSignal): Promise<string> {
		const parsed = parseSubmission(submission);
		// AC1：诊断任务构造性零变更——每一步都必须是内置只读命令。
		if (parsed.kind === "diagnosis") {
			for (const step of parsed.steps) {
				if (step.kind !== "command") throw new Error("诊断任务只接受只读命令步骤（不接受脚本）。");
				if (!matchesReadOnly(step.content, this.platform())) {
					throw new Error(`诊断任务只接受内置只读命令；步骤 ${step.id}「${step.content.slice(0, 80)}」不在只读清单（写入/删除类操作请用变更任务并走审批）。`);
				}
			}
		}
		const record: ShellTaskRecord = {
			schema: 1,
			id: this.store.newId(),
			chatKey,
			goal: parsed.goal,
			kind: parsed.kind,
			createdAt: this.store.nowMs(),
			updatedAt: this.store.nowMs(),
			// BRD-029：环境标识 = 运行目录短摘要（不存完整路径）。
			env: createHash("sha256").update(this.hooks.cwd).digest("hex").slice(0, 8),
			steps: parsed.steps.map((s) => ({
				id: s.id, kind: s.kind, content: s.content, dependsOn: s.dependsOn,
				...(s.check ? { check: s.check } : {}), ...(s.verifyCommand ? { verifyCommand: s.verifyCommand } : {}),
				status: "pending" as const, attempts: [],
			})),
		};
		this.store.save(record);
		try {
			await this.dispatch(record, signal);
		} finally {
			// 等待审批的任务保持挂起（审批回调续结算）；其余此刻未终态的按现状结算（单终态）。
			const suspended = record.steps.some((s) => s.status === "awaiting_approval");
			if (!record.outcome && !suspended) settleOutcome(record);
			this.store.save(record);
		}
		return renderShellConclusion(record);
	}

	/** 依赖顺序推进；等待审批步挂起任务（审批回调续结算）。 */
	private async dispatch(record: ShellTaskRecord, signal?: AbortSignal): Promise<void> {
		const done = new Set(record.steps.filter((s) => s.status === "done").map((s) => s.id));
		const failed = new Set<string>();
		for (const step of record.steps) {
			if (signal?.aborted) {
				// 取消是用户终态（非推断）：直接置 terminated，阻止后续派发（R8 语义前置）。
				record.outcome = "terminated";
				record.outcomeAt = Date.now();
				record.outcomeNote = "任务被用户中止。";
				return;
			}
			if (step.status !== "pending") continue;
			const blocked = step.dependsOn.find((d) => failed.has(d) || record.steps.find((s) => s.id === d)?.status === "skipped");
			if (blocked) {
				step.status = "skipped";
				step.skipReason = `先决步骤 ${blocked} 未通过，依赖跳过`;
				continue;
			}
			if (!step.dependsOn.every((d) => done.has(d))) continue; // 依赖未就绪（含等待审批）——本轮不推进
			const terminal = step.kind === "command"
				? await this.runCommandStep(record, step, signal)
				: await this.runScriptStep(record, step);
			if (terminal === "awaiting") return; // 审批卡已出：任务挂起，回调续结算
			if (terminal === "ok") {
				done.add(step.id);
				continue;
			}
			failed.add(step.id);
			if (terminal === "timeout") {
				// R5：只读 + 暂时性故障（超时）→ 自动重试一次（计入原超时预算）；相同故障再现即停止。
				const retryable = step.kind === "command"
					&& step.attempts.length < 2
					&& matchesReadOnly(step.content, this.platform());
				if (retryable) {
					const retry = await this.runCommandStep(record, step, signal);
					if (retry === "ok") { done.add(step.id); failed.delete(step.id); continue; }
					if (retry !== "timeout") continue; // 重试后故障形态变化 → 交由终态判定
				}
				settleOutcome(record, "步骤超时终止（只读步骤自动重试一次仍超时）；有副作用的尝试失败或中断后请先核对现场，未确认前不自动续写。");
				return;
			}
			// failed：继续推进后续步骤（依赖该步的会被跳过）。
		}
	}

	private async runCommandStep(
		record: ShellTaskRecord,
		step: ShellStepRecord,
		signal?: AbortSignal,
	): Promise<"ok" | "failed" | "awaiting" | "timeout"> {
		const verdict = this.classify(step.content);
		if (verdict === "reject-harddeny" || verdict === "reject-sensitive" || verdict === "reject") {
			// R2：硬拒/敏感/元字符拒绝后禁止换工具、拆段或改写重试——终态并明示。
			// 无审批通道且非白名单（fail-closed 拒）时给出准确原因，不冒充安全拒绝。
			step.attempts.push({ at: Date.now(), launched: false, terminal: "launch_failed" });
			step.status = "failed";
			step.skipReason = verdict === "reject" && !this.hooks.gate
				? "无审批通道，非白名单命令拒绝执行（不静默放行）"
				: "门禁拒绝（硬拒/敏感/元字符），不可经审批放行，禁止换工具或拆段重试";
			return "failed";
		}
		const gate = this.hooks.gate;
		const launchOpts = { timeoutMs: this.hooks.timeoutMs, signal };
		if (verdict === "needs-approval") {
			if (!gate) {
				step.attempts.push({ at: Date.now(), launched: false, terminal: "launch_failed" });
				step.status = "failed";
				step.skipReason = "无审批通道，非白名单命令拒绝执行";
				return "failed";
			}
			const outcome = await gate.requestAndWaitCommand(step.content, `Shell 任务 ${record.id} 步骤 ${step.id}（目标：${record.goal.slice(0, 120)}）`, signal);
			if (outcome.status === "approved") {
				// gate 内部已按统一启动器执行：exitCode/terminal 来自结构化回执。
				const terminal = outcome.terminal === "timed_out" ? "timed_out"
					: outcome.terminal === "cancelled" ? "cancelled"
					: outcome.exitCode === 0 ? "executed" : "exec_failed";
				return this.finishCommandAttempt(record, step, {
					at: Date.now(), launched: outcome.exitCode !== undefined, exitCode: outcome.exitCode,
					terminal, approvalDecision: "approved",
				});
			}
			if (outcome.status === "granted") {
				return this.launchAndFinish(record, step, launchOpts);
			}
			if (outcome.status === "fallback") {
				// 异步卡：等待期挂起；执行事实由审批回调结算（缺失退出码保留未知）。
				step.attempts.push({ at: Date.now(), launched: false, terminal: "unknown", approvalDecision: "fallback" });
				step.status = "awaiting_approval";
				return "awaiting";
			}
			const decision = outcome.status === "denied" ? "denied" : outcome.status === "expired" ? "expired" : "cancelled";
			step.attempts.push({ at: Date.now(), launched: false, terminal: "cancelled", approvalDecision: decision });
			step.status = "failed";
			step.skipReason = decision === "denied" ? "用户拒绝，未启动" : decision === "expired" ? "审批过期，未启动" : "已中止";
			settleOutcome(record, "存在未获批准的步骤，任务未继续。");
			return "failed";
		}
		return this.launchAndFinish(record, step, launchOpts);
	}

	private async launchAndFinish(
		record: ShellTaskRecord,
		step: ShellStepRecord,
		opts: { timeoutMs: number; signal?: AbortSignal },
	): Promise<"ok" | "failed" | "awaiting" | "timeout"> {
		const result = await this.launch(step.content, opts);
		return this.finishCommandAttempt(record, step, {
			at: Date.now(), launched: result.launched, exitCode: result.exitCode,
			terminal: terminalFromLaunch(result), durationMs: result.durationMs, truncated: result.output.length > 20_000,
		}, result.output);
	}

	private async finishCommandAttempt(
		record: ShellTaskRecord,
		step: ShellStepRecord,
		attempt: ShellAttemptRecord,
		output = "",
	): Promise<"ok" | "failed" | "awaiting" | "timeout"> {
		step.attempts.push(attempt);
		const executed = attempt.launched && typeof attempt.exitCode === "number";
		// 变更步的独立只读复核（R4）：验证命令过门禁 + 只读确认，输出喂给检查；验证被拒保留未验证项。
		if (step.verifyCommand && executed) {
			const verifyVerdict = this.classify(step.verifyCommand);
			if (verifyVerdict !== "run" || !matchesReadOnly(step.verifyCommand, this.platform())) {
				step.checkResult = "unverified";
				step.checkDetail = "验证命令未通过只读门禁，保留未验证项。";
				step.status = attempt.exitCode === 0 ? "done" : "failed";
				return attempt.exitCode === 0 ? "ok" : "failed";
			}
			const verify = await this.launch(step.verifyCommand, { timeoutMs: this.hooks.timeoutMs, signal: undefined });
			return this.evaluateAndFinish(record, step, attempt, verify.output, {
				exitCode: verify.exitCode, truncated: verify.output.length > 20_000, executed: verify.launched,
			});
		}
		return this.evaluateAndFinish(record, step, attempt, output, {
			exitCode: attempt.exitCode, truncated: attempt.truncated, executed,
		});
	}

	private evaluateAndFinish(
		record: ShellTaskRecord,
		step: ShellStepRecord,
		attempt: ShellAttemptRecord,
		output: string,
		facts: { exitCode?: number | null; truncated?: boolean; executed: boolean },
	): "ok" | "failed" | "awaiting" | "timeout" {
		if (step.check) {
			const evaluation = evaluateCheck(step.check, output, facts);
			step.checkResult = evaluation.result;
			step.checkDetail = evaluation.detail;
		}
		if (attempt.terminal === "cancelled" || attempt.terminal === "output_overflow") {
			step.status = "failed";
			settleOutcome(record, attempt.terminal === "cancelled"
				? "任务在执行中被取消。"
				: "输出超限被终止，关键字段可能缺失。");
			return "failed";
		}
		if (attempt.terminal === "timed_out") {
			step.status = "failed";
			return "timeout"; // 结算延迟到 dispatch（只读步有一次重试机会；相同故障再现即停止）
		}
		// 步骤成败：退出零即成功；非零退出是执行失败证据（结果判定：程序异常退出 → 执行失败）。
		// 已声明检查时检查优先：pass → done；fail → failed；unverified 跟随退出码（非零即失败）。
		if (step.check) {
			step.status = step.checkResult === "pass" || (step.checkResult === "unverified" && attempt.exitCode === 0) ? "done" : "failed";
		} else {
			step.status = facts.executed && attempt.exitCode === 0 ? "done" : "failed";
		}
		return step.status === "done" ? "ok" : "failed";
	}

	/** 脚本步：审批卡（异步）→ 宿主执行 → test 回调结算（事实经同一任务 ID 关联）。 */
	private async runScriptStep(record: ShellTaskRecord, step: ShellStepRecord): Promise<"ok" | "failed" | "awaiting"> {
		const verdict = classifyScript(step.content, {
			sensitivePatterns: this.hooks.guards.sensitivePatterns,
			hardDeny: this.hooks.guards.hardDeny,
		});
		if (verdict !== "run") {
			step.attempts.push({ at: Date.now(), launched: false, terminal: "launch_failed" });
			step.status = "failed";
			step.skipReason = "脚本门禁拒绝（硬拒/敏感/超长），不可经审批放行";
			return "failed";
		}
		const gate = this.hooks.gate;
		if (!gate) {
			step.attempts.push({ at: Date.now(), launched: false, terminal: "launch_failed" });
			step.status = "failed";
			step.skipReason = "无审批通道，脚本拒绝执行";
			return "failed";
		}
		step.attempts.push({ at: Date.now(), launched: false, terminal: "unknown" });
		step.status = "awaiting_approval";
		void gate.requestScriptTrial(step.content, async (result) => {
			// 幂等守卫（AC2：重复审批回调只结算一次）：已终态的任务忽略迟到回调，不再追加尝试。
			if (record.outcome) return `任务 ${record.id} 已结算（${OUTCOME_LABELS[record.outcome]}），重复回调忽略。`;
			// 审批通过并由宿主执行后回传：结构化退出码入账（AC3：修订未经新批准执行次数为零——本流程不自动修订）。
			const attempt: ShellAttemptRecord = {
				at: Date.now(), launched: result.status !== "rejected", exitCode: result.exitCode,
				terminal: terminalFromScript(result), truncated: result.truncated, approvalDecision: "approved",
			};
			step.attempts.push(attempt);
			if (result.status === "rejected") {
				step.status = "failed";
				step.skipReason = "执行前门禁复查拒绝";
			} else {
				const evaluation = step.check
					// else 分支 status 已排除 "rejected"（恒真收窄）——executed 取「未被取消」口径。
					? evaluateCheck(step.check, result.text, { exitCode: result.exitCode, truncated: result.truncated, executed: result.status !== "cancelled" })
					: undefined;
				if (evaluation) { step.checkResult = evaluation.result; step.checkDetail = evaluation.detail; }
				step.status = result.status === "ok" && (!step.check || evaluation?.result !== "fail") ? "done" : "failed";
			}
			if (result.status === "timeout" || result.status === "cancelled") {
				settleOutcome(record, result.status === "timeout"
					? "脚本超时终止；已确认的变更见关键数值与步骤记录，待核对项以现场为准。"
					: "脚本执行被取消。");
			}
			if (!record.outcome) settleOutcome(record);
			this.store.save(record);
			const conclusion = renderShellConclusion(record);
			return `${conclusion}\n（任务 ${record.id} 已结算）`;
		}).catch((err: unknown) => {
			log.warn("[shell-task] script trial failed:", (err as Error).message);
			step.status = "failed";
			step.skipReason = "审批卡提交失败";
			if (!record.outcome) settleOutcome(record, "审批提交失败，任务未继续。");
			this.store.save(record);
		});
		return "awaiting";
	}
}

/* ------------------------------------------------------------------ */
/* 模型侧工具                                                            */
/* ------------------------------------------------------------------ */

/**
 * shell_task 工具（BRD-028）：模型提交结构化多步 Shell 任务（目标/类型/步骤/依赖/检查），
 * 宿主按依赖推进、按门禁执行、按检查验收，返回结论（R1 多步任务先明确目标与验收条件；
 * R4 检查执行前确定；R7 结论/关键数值/未完成项/下一步）。仅注入审批模式管理员单聊。
 */
export function createShellTaskTool(opts: { runner: ShellTaskRunner; chatKey: string }): ToolDefinition {
	const parameters = {
		type: "object",
		properties: {
			goal: { type: "string", description: "用户目标与验收口径（一句话，例如「根分区可用空间恢复到至少 2GiB」）" },
			kind: { type: "string", enum: ["diagnosis", "mutation"], description: "diagnosis=纯只读诊断（每步必须是内置只读命令，构造性零变更）；mutation=含变更步骤（逐条审批）" },
			steps: {
				type: "array",
				description: "按依赖顺序声明的步骤（1..8 条）；依赖只能指向更早声明的步骤",
				items: {
					type: "object",
					properties: {
						id: { type: "string", description: "步骤 ID（可选，默认 s1..sN；被 dependsOn 引用）" },
						command: { type: "string", description: "单命令（无 shell 元字符；白名单/只读命令直跑，其余需用户审批）" },
						script: { type: "string", description: classifierPlatform() === "windows"
							? "完整 shell 脚本（Windows 下请按 cmd/PowerShell 语法编写；需要用户审批；修改类脚本勿用 command 拆段绕过审批）"
							: "完整 bash 脚本（需要用户审批；修改类脚本勿用 command 拆段绕过审批）" },
						dependsOn: { type: "array", items: { type: "string" }, description: "先决步骤 ID（失败时本步自动跳过）" },
						check: {
							type: "object",
							description: "验收检查（执行前确定）：{kind:\"exit-zero\"} | {kind:\"output-contains\",text} | {kind:\"numeric-ge\",label,target,unit?} | {kind:\"numeric-le\",label,target,unit?}",
						},
						verifyCommand: { type: "string", description: "变更步的独立只读复核命令（同样过只读门禁；输出喂给 check）" },
					},
				},
			},
		},
		required: ["goal", "kind", "steps"],
		// SAFETY: 纯 JSON Schema 对象，SDK 工具适配器按原样校验参数。
	} as never;
	return {
		name: "shell_task",
		label: "Run shell task with verification",
		description: "Submit a structured multi-step shell task with a goal, dependency-ordered steps and pre-declared acceptance checks. Read-only diagnosis steps run directly; mutation commands and scripts require user approval. The host records every attempt (exit codes, termination reasons, checks) under a task ID and reports a conclusion — never claim success from output text alone.",
		promptGuidelines: [
			"简单查询直接用 run_whitelisted_command 的最小只读检查；诊断请求止于结论——后续变更必须有用户明确请求。",
			"多步任务用 shell_task：goal 写清目标与验收口径；步骤声明 dependsOn 与 check（变更步配 verifyCommand 只读复核）。诊断任务（kind=diagnosis）只接受内置只读命令。",
			"被审批拒绝、硬拒或敏感命中的请求禁止换工具、拆段或改写重试；有副作用的尝试失败或中断后先核对现场，未确认前不要重放写操作。",
			"步骤输出仅供你分析：回复用户只给关键摘要（结论、关键数值、异常），不要原样返回 JSON/Markdown 原文，也不要展示中间结果或临时文件。",
		],
		parameters,
		execute: async (_toolCallId: string, params: unknown, signal: AbortSignal | undefined) => {
			const submission = params as ShellTaskSubmission;
			try {
				const conclusion = await opts.runner.run(opts.chatKey, submission, signal ?? undefined);
				return { content: [{ type: "text" as const, text: conclusion }], details: undefined };
			} catch (err) {
				return { content: [{ type: "text" as const, text: `REJECTED: ${(err as Error).message}` }], details: undefined };
			}
		},
		// SAFETY: 工具对象为字面量（name/label/description/parameters/execute），结构与 SDK ToolDefinition 契约一致。
	} satisfies ToolDefinition;
}
