import { createHash } from "node:crypto";
import { redactText } from "../infra/diagnostics.ts";

/**
 * BRD-023 交付验收纯域层（架构 02 §4.1；GATE2-R1 过审版）。
 *
 * 七值验收态与检查级六终态的类型、宿主确定性聚合映射（FR-3 A1–A5 + ADV-1 空集短路 + AC-6 stale）、
 * 会话级终态映射（FR-1 判定优先级）、失败指纹（§7 Q3 固化参数）与修复循环停止条件（FR-4）。
 * 零 IO——聚合语义单点（GATE1 QA-2 防漂移：三入口共享同一实现，禁止在消费方复制判断）。
 */

/** 七值验收态（GATE1 冻结枚举，禁止增删值）。 */
export type AcceptanceStatus = "verified" | "verification_failed" | "partial" | "unverified" | "blocked" | "cancelled" | "timed_out";
/** 检查级终态六值（FR-3；not_run/tool_error/timed_out/approval_denied 相互独立，均不得折叠为 pass）。 */
export type CheckTerminal = "pass" | "exec_failed" | "not_run" | "tool_error" | "timed_out" | "approval_denied";
export type SessionStatus = "ok" | "failed" | "cancelled" | "timed_out";

/** 检查级终态的机器可读原因（报告层独立呈现；A1 精化与 AC-4/5 文案的数据来源）。 */
export type CheckReasonCode =
	| "ok"
	| "not_configured"        // 未配置检查集（AC-4）
	| "budget_exhausted"      // 验证总预算耗尽未执行
	| "aborted"               // /stop 或信号中止
	| "security_rejected"     // 命令命中敏感/硬拒（AC-5；审批不可放行）
	| "env_blocked"           // 环境阻塞：依赖缺失/无法启动（AC-17 → A1 blocked）
	| "permission_denied"     // 权限被拒（AC-17 → A1 blocked）
	| "spawn_error"           // 进程启动失败（非环境类崩溃归 tool_error）
	| "denied_user"           // 用户 /deny 拒绝
	| "denied_reviewer"       // auto-reviewer deny
	| "denied_no_channel"     // ask 无审批通道 fail-closed 拒
	| "denied_pending";       // 异步审批卡挂起未决

/** 单条检查证据（宿主采集；cmd 原文可留——来源是宿主配置/批准方案，非模型输入）。 */
export interface CheckEvidence {
	specId: string;
	scope: string;
	cmd: string;
	workspaceRoot: string;
	terminal: CheckTerminal;
	exitCode: number | null;
	durationMs: number;
	reason?: string;
	reasonCode?: CheckReasonCode;
	artifactRef?: string;
	/** 脱敏且有界的失败摘录，仅供定向修复和失败指纹使用。 */
	failureOutput?: string;
	/** 该检查完成时的工作区变更指纹（stale 判定基准；"unavailable:" 前缀 = 指纹不可用，一律按 stale 处理）。 */
	digest: string;
	// stale 不落在本对象上：聚合时按 currentDigest 重算（AggregateVerdict.staleCount/staleReasons），报告层标注。
}

/** 聚合裁决（宿主确定性；rule 暴露命中行，供报告与测试对账）。 */
export interface AggregateVerdict {
	acceptance: AcceptanceStatus;
	rule: "empty_set" | "A1" | "A2" | "A3" | "A4" | "A5";
	freshCount: number;
	staleCount: number;
	/** 过期证据的可读说明（≤8 条，各 ≤120 字；报告「未验证项」直用）。 */
	staleReasons: string[];
}

/** 会话级终态映射（FR-1：cancelled/timed_out/failed → 验收态取同值，无验证执行）。 */
export function sessionFallback(status: SessionStatus): { acceptance: AcceptanceStatus; reason: string } | undefined {
	if (status === "cancelled") return { acceptance: "cancelled", reason: "委派被停止（/stop），未执行验证" };
	if (status === "timed_out") return { acceptance: "timed_out", reason: "委派超时中止，未执行验证" };
	// RQ-10 仲裁：七值枚举无 "failed" 值（GATE1 冻结），映射 unverified + 会话失败可读原因（02 §7 D6）。
	if (status === "failed") return { acceptance: "unverified", reason: "会话失败：子会话未返回有效结果，无验证执行" };
	return undefined; // ok → 进入验证聚合
}

/** 单条证据是否过期（指纹不匹配或指纹不可用 → 一律不得作为通过证据，AC-6 fail-closed）。 */
export function isVerificationEvidenceStale(evidence: CheckEvidence, currentDigest: string): boolean {
	if (evidence.digest.startsWith("unavailable:")) return true;
	return evidence.digest !== currentDigest;
}

/**
 * 聚合映射（FR-3 表 + ADV-1 短路 + AC-6 stale；宿主确定性）。
 * 1) stale 过滤：digest ≠ currentDigest（或指纹不可用）的证据降为「过期证据」——不进聚合集、不计有效 pass
 *    （RQ-9 仲裁），原因进 staleReasons；
 * 2) ADV-1 短路：过滤后空集（含未配置/空检查集）→ { unverified, "empty_set" }，绝不进 A2 空真；
 * 3) A1：任一 approval_denied，或任一「未实际执行的环境/权限类阻塞」（tool_error ∧ reasonCode∈{env_blocked,permission_denied}，
 *    FR-3 A1 行边界句落地，AC-17）→ blocked；
 *    A2：全部所需检查均有未过期的 pass → verified；
 *    A3：存在任一 exec_failed（失败优先于 partial——已发现负面证据）→ verification_failed；
 *    A4：≥1 pass 且其余 not_run/timed_out/tool_error（非环境类）→ partial；
 *    A5：其余（全为 not_run/timed_out/tool_error）→ unverified。
 */
export function aggregateAcceptance(allChecks: readonly CheckEvidence[], currentDigest: string): AggregateVerdict {
	const staleReasons: string[] = [];
	const fresh = allChecks.filter((check) => {
		if (!isVerificationEvidenceStale(check, currentDigest)) return true;
		if (staleReasons.length < 8) {
			staleReasons.push(`证据过期：[${check.scope}] ${check.specId} 的结果对应变更指纹 ${check.digest.slice(0, 12)}，当前工作区已变化（需重新验证，不作为当前变更的通过证据）`.slice(0, 120));
		}
		return false;
	});
	if (!fresh.length) {
		return { acceptance: "unverified", rule: "empty_set", freshCount: 0, staleCount: allChecks.length, staleReasons };
	}
	const blocked = fresh.some((c) =>
		c.terminal === "approval_denied"
		|| (c.terminal === "tool_error" && (c.reasonCode === "env_blocked" || c.reasonCode === "permission_denied")));
	if (blocked) return { acceptance: "blocked", rule: "A1", freshCount: fresh.length, staleCount: allChecks.length - fresh.length, staleReasons };
	if (fresh.length === allChecks.length && fresh.every((c) => c.terminal === "pass")) {
		return { acceptance: "verified", rule: "A2", freshCount: fresh.length, staleCount: allChecks.length - fresh.length, staleReasons };
	}
	if (fresh.some((c) => c.terminal === "exec_failed")) {
		return { acceptance: "verification_failed", rule: "A3", freshCount: fresh.length, staleCount: allChecks.length - fresh.length, staleReasons };
	}
	const passCount = fresh.filter((c) => c.terminal === "pass").length;
	if (passCount >= 1) return { acceptance: "partial", rule: "A4", freshCount: fresh.length, staleCount: allChecks.length - fresh.length, staleReasons };
	return { acceptance: "unverified", rule: "A5", freshCount: fresh.length, staleCount: allChecks.length - fresh.length, staleReasons };
}

/** 归一化失败输出（指纹用；先 redactText 再去时间戳/绝对路径/长 hex/ANSI，多空格折叠）。 */
export function normalizeFailureOutput(text: string, sensitivePatterns: string[] = []): string {
	return redactText(text, sensitivePatterns)
		// ANSI 色码
		.replaceAll(/\u001b\[[0-9;]*m/g, "")
		// 时间戳 HH:MM:SS / ISO 片段
		.replaceAll(/\d{2}:\d{2}:\d{2}/g, "<t>")
		// 绝对路径（含 POSIX/Windows 分隔）→ basename
		.replaceAll(/(?:[A-Za-z]:)?(?:\/|\\)[^\s"'`)\]:,]*/g, (m) => {
			const parts = m.split(/[\\/]/).filter(Boolean);
			return parts.length ? parts[parts.length - 1]! : "<path>";
		})
		// ≥8 位 hex 串（hash/commit/随机 id）→ <id>
		.replaceAll(/\b[0-9a-fA-F]{8,}\b/g, "<id>")
		// 行内多空格折叠
		.replaceAll(/[ \t]{2,}/g, " ");
}

/**
 * 失败指纹（Q3 固化参数）：sha256(specId|exitCode|归一化失败输出前 40 行，截 4000 字)。
 * 同失败（不同时间戳/路径/随机 id）同指纹；不同失败不同指纹。
 */
export function failureFingerprint(p: {
	specId: string; cmd: string; exitCode: number | null; outputTail: string; sensitivePatterns?: string[];
}): string {
	const lines = normalizeFailureOutput(p.outputTail, p.sensitivePatterns).split("\n").slice(0, 40).join("\n").slice(0, 4000);
	return createHash("sha256").update(`${p.specId}|${p.cmd}|${p.exitCode ?? "null"}|${lines}`).digest("hex");
}

export type RepairStopReason =
	| "repeat_fingerprint" | "approval_denied" | "cancelled" | "env_blocked"
	| "budget_exhausted" | "attempts_exhausted" | "scope_tampered" | "verification_timed_out"
	/** BRD-059 R2：连续 3 轮「失败检查数」未下降（task.stuckRule 开启时才可能产生） */
	| "no_progress";

export interface RepairLoopState {
	/** 已完成修复轮数。 */
	attempts: number;
	maxAttempts: number;
	/** 每轮重验后的失败指纹序列（时间序）。 */
	fingerprints: string[];
	/**
	 * BRD-059 R2：每轮「失败检查数」时间序（仅 task.stuckRule 开启时填充）。
	 * 缺省 undefined = 不判（fail-open：无法测量时绝不把正常长任务误判成卡死）。
	 */
	failingHistory?: number[];
	/** 上一轮检查证据（env_blocked/approval_denied 精确判定的输入）。 */
	lastChecks: readonly CheckEvidence[];
	remainingBudgetMs: number;
	signalAborted: boolean;
}

/** FR-4 停止条件判定（纯函数；顺序=优先级）。 */
export function nextRepairStop(state: RepairLoopState): { stop: true; reason: RepairStopReason } | undefined {
	if (state.signalAborted) return { stop: true, reason: "cancelled" };
	const checks = state.lastChecks;
	if (checks.some((c) => c.terminal === "approval_denied")) return { stop: true, reason: "approval_denied" };
	const toolErrors = checks.filter((c) => c.terminal === "tool_error");
	if (toolErrors.some((c) => c.reasonCode === "env_blocked" || c.reasonCode === "permission_denied")) {
		return { stop: true, reason: "env_blocked" };
	}
	if (checks.some((c) => c.terminal === "timed_out")) return { stop: true, reason: "verification_timed_out" };
	const n = state.fingerprints.length;
	if (n >= 2 && state.fingerprints[n - 1] === state.fingerprints[n - 2]) return { stop: true, reason: "repeat_fingerprint" };
	if (state.remainingBudgetMs <= 0) return { stop: true, reason: "budget_exhausted" };
	// BRD-059 R2 卡死规则：连续 3 次重验「失败检查数」都不下降（且仍 >0）⇒ 换汤不换药，停止烧预算。
	// 与 repeat_fingerprint 互补：指纹判「同样失败重复」，本条判「失败在变但数量不减」（churn）。
	if (state.failingHistory && state.failingHistory.length >= 4) {
		const tail = state.failingHistory.slice(-4);
		const nonDecreasing = tail.slice(1).every((value, i) => value >= tail[i]!);
		if (nonDecreasing && tail[tail.length - 1]! > 0) return { stop: true, reason: "no_progress" };
	}
	if (state.attempts >= state.maxAttempts) return { stop: true, reason: "attempts_exhausted" };
	return undefined;
}
