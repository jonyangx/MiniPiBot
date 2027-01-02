import { isVerificationEvidenceStale } from "./verify-acceptance.ts";
import type { AcceptanceStatus, CheckTerminal, RepairStopReason, SessionStatus } from "./verify-acceptance.ts";
import type { VerifyReport } from "./project-verify.ts";

/**
 * BRD-023：交付报告渲染（架构 02 §4.7，纯函数）。
 *
 * FR-6 四要素：工作区 / 变更摘要（模型自述，宿主标注来源）/ 逐检查验证结果（命令/退出码/耗时/范围/证据引用/是否过期）/ 未验证项。
 * 正文只持受控引用（artifact:<id>），不内联大段原始日志（AC-14）；总长 ≤4000 字超长截断。
 */

const ACCEPTANCE_LABEL: Record<AcceptanceStatus, string> = {
	verified: "已验证",
	verification_failed: "验证失败",
	partial: "部分完成",
	unverified: "未验证",
	blocked: "阻塞",
	cancelled: "已取消",
	timed_out: "超时",
};

const SESSION_LABEL: Record<SessionStatus, string> = {
	ok: "正常结束",
	failed: "无效结果",
	cancelled: "被停止",
	timed_out: "超时中止",
};

const TERMINAL_LABEL: Record<CheckTerminal, string> = {
	pass: "通过",
	exec_failed: "失败",
	not_run: "未执行",
	tool_error: "执行异常",
	timed_out: "超时",
	approval_denied: "审批拒绝",
};

const STOP_MITIGATION: Record<RepairStopReason, string> = {
	repeat_fingerprint: "相同失败指纹连续两轮出现，已停止修复（避免循环）；建议人工排查该失败的根因",
	no_progress: "连续 3 轮修复后失败检查数没有下降，判定为原地打转已停止（避免烧预算）；请人工判断是否需要拆分任务或补环境",
	approval_denied: "验证命令未获批准，已停止（不重试同一被拒命令）；批准后可重新委派",
	cancelled: "已被 /stop 中止；工作区保留现场，可重新委派继续",
	env_blocked: "环境阻塞（依赖缺失/启动失败），已停止；建议检查工作区依赖安装后重新委派",
	verification_timed_out: "验证检查超时，已停止修复；建议检查卡住的命令后重新验证",
	budget_exhausted: "修复预算耗尽；建议排查失败根因后重新委派，或调大 MINIPIBOT_VERIFY_FIX_ATTEMPTS/预算",
	attempts_exhausted: "已用尽修复尝试次数；建议人工排查失败根因后重新委派",
	scope_tampered: "检测到验收范围被篡改（命令集或测试文件变化），已拒绝继续（验收规则不可调低）；请人工审查工作区改动后再委派",
};

export interface FixLoopRound {
	index: number;
	fingerprint?: string;
	verdict: AcceptanceStatus;
}

export interface FixLoopReport {
	attempts: number;
	rounds: FixLoopRound[];
	stopReason?: RepairStopReason;
}

export interface DeliveryReportInput {
	sessionStatus: SessionStatus;
	acceptance: AcceptanceStatus;
	workspaceRoot: string;
	/** 模型最终回复首 400 字（宿主标注「模型自述，未经宿主核实」）。 */
	modelSummary?: string;
	verify?: VerifyReport;
	fix?: FixLoopReport;
	stopReason?: RepairStopReason;
	/** 会话级终态跳过验证时的可读原因（sessionFallback.reason）。 */
	skipReason?: string;
}

const MAX_REPORT_CHARS = 4000;
const MAX_SUMMARY_CHARS = 400;

function renderChecks(verify: VerifyReport): { lines: string[]; pass: number; failed: number; pending: number } {
	const lines: string[] = [];
	let pass = 0;
	let failed = 0;
	let pending = 0;
	for (const check of verify.checks) {
		const stale = isVerificationEvidenceStale(check, verify.digest);
		const bits = [`[${check.scope}]`, "`" + check.cmd + "`", stale ? `→ 证据过期（原结果：${TERMINAL_LABEL[check.terminal]}）` : `→ ${TERMINAL_LABEL[check.terminal]}`];
		if (check.terminal === "pass" || check.terminal === "exec_failed") bits.push(`exit ${check.exitCode ?? "null"}`);
		bits.push(`${(check.durationMs / 1000).toFixed(1)}s`);
		if (check.artifactRef) bits.push(`摘录 ${check.artifactRef}`);
		if (check.reason) bits.push(check.reason);
		lines.push(`- ${bits.join(" ")}`);
		if (stale) pending += 1;
		else if (check.terminal === "pass") pass += 1;
		else if (check.terminal === "exec_failed") failed += 1;
		else pending += 1;
	}
	return { lines, pass, failed, pending };
}

export function renderDeliveryReport(input: DeliveryReportInput): string {
	const out: string[] = [];
	out.push(`【交付验收】${ACCEPTANCE_LABEL[input.acceptance]}（会话结束态：${SESSION_LABEL[input.sessionStatus]}）`);
	out.push(`工作区：${input.workspaceRoot}`);
	if (input.modelSummary) out.push(`变更摘要（模型自述，未经宿主核实）：${input.modelSummary.slice(0, MAX_SUMMARY_CHARS)}`);
	if (input.skipReason) out.push(input.skipReason);
	if (input.verify) {
		const verify = input.verify;
		if (verify.callId) out.push(`调用 ID：${verify.callId}`);
		if (verify.source === "none") {
			out.push(...verify.reasons.map((r) => `- ${r}`));
			if (verify.candidates.length) out.push(`检测到脚本候选（未执行）：${verify.candidates.join("、")}`);
		} else {
			const { lines, pass, failed, pending } = renderChecks(verify);
			out.push(`验证结果（宿主执行，共 ${verify.checks.length} 项 / 通过 ${pass} / 失败 ${failed} / 未完成 ${pending}）：`);
			out.push(...lines);
			const unfinished = verify.checks.filter((c) => isVerificationEvidenceStale(c, verify.digest) || (c.terminal !== "pass" && c.terminal !== "exec_failed"));
			if (unfinished.length) {
				out.push("未验证项：");
				for (const c of unfinished) out.push(`- [${c.scope}] ${c.specId}：${isVerificationEvidenceStale(c, verify.digest) ? "证据过期，需要重新验证" : c.reason ?? TERMINAL_LABEL[c.terminal]}`);
			}
			if (verify.reasons.length) {
				out.push("其他说明：");
				for (const reason of verify.reasons.slice(0, 8)) out.push(`- ${reason}`);
			}
		}
	}
	if (input.fix && input.fix.attempts > 0) {
		const last = input.fix.rounds[input.fix.rounds.length - 1];
		const repeatHint = input.stopReason === "repeat_fingerprint" && last?.fingerprint ? "（与上一轮失败指纹相同）" : "";
		out.push(`修复尝试：${input.fix.attempts} 轮${repeatHint}｜停止原因：${input.stopReason ? STOP_MITIGATION[input.stopReason].split("；")[0] : ACCEPTANCE_LABEL[input.acceptance]}`);
	}
	if (input.stopReason) out.push(`缓解建议：${STOP_MITIGATION[input.stopReason]}`);
	let text = out.join("\n");
	if (text.length > MAX_REPORT_CHARS) text = `${text.slice(0, MAX_REPORT_CHARS)}\n…（报告超长已截断，完整证据引用见上方 artifact）`;
	return text;
}

/** 验证报告摘要（invoke 回执/工具回执用；acceptance 必显式出现，防误读为成功）。 */
export function renderVerifyReceiptSummary(input: { acceptance: AcceptanceStatus; verify?: VerifyReport; stopReason?: RepairStopReason }): string {
	if (!input.verify) return `交付验收：${ACCEPTANCE_LABEL[input.acceptance]}（未执行验证）`;
	const { lines, pass, failed, pending } = renderChecks(input.verify);
	const head = `交付验收：${ACCEPTANCE_LABEL[input.acceptance]}（通过 ${pass} / 失败 ${failed} / 未完成 ${pending}）`;
	const receipt = input.verify.callId ? `调用 ID：${input.verify.callId}` : "";
	return [head, `工作区：${input.verify.workspaceRoot}`, receipt, ...lines.slice(0, 8), ...input.verify.reasons.slice(0, 4)].filter(Boolean).join("\n");
}
