/**
 * Shell 任务结构化判定/解析/结论渲染纯函数层——P0-4 守卫与终态判定所在层。
 * 自 shell-task.ts 切出，2026-12 >800 行重构。
 */

import type { LaunchCommandResult } from "../../tools/shell-launcher.ts";
import { ICON } from "./ui.ts";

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
export const MAX_CHECK_TEXT_CHARS = 200;
export const MAX_LABEL_CHARS = 40;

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
