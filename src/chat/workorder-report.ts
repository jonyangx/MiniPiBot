/**
 * 任务工作单文案渲染纯函数（工作单记录类型 + 审批卡 / 阶段汇报 / 终局报告 / 通知语）。
 * 自 task-workorder.ts 切出（2026-12 >800 行重构）；不持状态、不做 IO，
 * 依赖方向 task-workorder → 本文件（本文件不回引 task-workorder）。
 */
import type { AppConfig } from "../config/config.ts";
import { ICON, NUM, OPT, STATE } from "./ui.ts";
import type { AcceptanceStatus } from "./verify-acceptance.ts";
import type { VerifyCheckSpec } from "./project-verify.ts";

export type WorkOrderStatus = "pending-approval" | "running" | "paused" | "completed" | "failed" | "cancelled" | "budget-exhausted";

export interface WorkOrderPhase {
	/** 阶段指令（SKILL.md Steps 的一行，已去除复选框标记）。 */
	instruction: string;
	acceptanceGate?: "partial";
	/** BRD-051 R4：人工检查点——阶段完成后宿主推送结论+变更统计并置 paused，等 /task resume。 */
	humanCheckpoint?: boolean;
	acceptanceStatus?: AcceptanceStatus;
	verifySummary?: string;
	verifySubject?: { workspaceRoot: string; digest: string };
}

/** BRD-051 R4：工作单来源（skill 正文解析 = 既有；动态计划 = 模型 propose_plan workorder 模式提交）。 */
export type WorkOrderSource = { kind: "skill"; name: string } | { kind: "plan"; goal: string };

export interface WorkOrderRecord {
	/** 工作单 id（宿主生成，审批 pending 的 command 字段；`<sanitizeId(chatKey)>-<seq>`）。 */
	id: string;
	chatKey: string;
	/** 发起人 userid（阶段委派门禁链的审批路由元数据）。 */
	owner: string;
	/** skill 名（skill 来源；动态计划来源缺省——展示走 sourceLabel 单点）。 */
	skill?: string;
	/** 来源（缺省按 skill 字段回退兼容旧记录）。 */
	source?: WorkOrderSource;
	/** 阶段清单。 */
	phases: WorkOrderPhase[];
	approvedChecks?: VerifyCheckSpec[];
	/** 目标目录宿主路径（realpath；未指定 = 仅工作区）。 */
	target?: string;
	/** 目标目录沙箱别名（沙箱激活时；否则 undefined）。 */
	targetSandbox?: string;
	/** 委派使用的工作区别名（未指定 = scratch）。 */
	workspaceAlias?: string;
	status: WorkOrderStatus;
	/** 下一个待执行阶段（0-based；= phases.length 表示全部完成）。 */
	currentPhase: number;
	/** 每阶段产物摘要（与 phases 对齐；未完成阶段为空串）。 */
	summaries: string[];
	/** 总预算（阶段数 × 编码超时）。 */
	budgetMs: number;
	/** 已耗（每阶段委派墙钟累计）。 */
	spentMs: number;
	createdAt: number;
	updatedAt: number;
	startedAt?: number;
	endedAt?: number;
	/** 终态原因（失败/中止/超预算说明）。 */
	reason?: string;
	/** 触发失败/中止的阶段序号（0-based）。 */
	failedPhase?: number;
}

/** 单阶段指令摘要（卡片展示用，截断）。 */
export function shortInstruction(instruction: string, max = 60): string {
	const oneLine = instruction.replace(/\s+/g, " ").trim();
	return oneLine.length > max ? `${oneLine.slice(0, max)}…` : oneLine;
}

/** 来源标签单点（skill 名 / 动态计划；旧记录无 source 按 skill 字段回退）。 */
export function sourceLabel(order: Pick<WorkOrderRecord, "skill" | "source">): string {
	if (order.source?.kind === "plan") return `动态计划`;
	if (order.skill) return order.skill;
	return order.source?.kind === "skill" ? order.source.name : "未知来源";
}

/* ---------------- 卡片/汇报/提示文案 ---------------- */

const PHASE_REPORT_CHARS = 600;

export function fmtDuration(ms: number): string {
	const minutes = Math.round(ms / 60_000);
	if (minutes < 1) return `${Math.round(ms / 1000)} 秒`;
	if (minutes < 60) return `${minutes} 分钟`;
	return `${(minutes / 60).toFixed(1)} 小时`;
}

export function statusLabel(status: WorkOrderStatus): string {
	return ({
		"pending-approval": "待批准",
		running: "执行中",
		paused: "已暂停",
		completed: "已完成",
		failed: "失败",
		cancelled: "已取消",
		"budget-exhausted": "预算耗尽",
	} as const)[status];
}

/** R1 工作单卡（宿主构造；ApprovalGate 追加 TTL 尾注 + 直推/覆盖语义）。 */
export function workOrderCard(order: WorkOrderRecord, config: AppConfig, sandboxActive: boolean): string {
	const checkpointCount = order.phases.filter((phase) => phase.humanCheckpoint).length;
	const lines = [
		`${ICON.warn} MiniPiBot 请求启动任务工作单，需要你的确认：`,
		"",
		`${ICON.steps} 工作单 ${order.id}（来源：${sourceLabel(order)}${order.source?.kind === "plan" ? `「${order.source.goal.slice(0, 60)}」` : ""}）— 共 ${order.phases.length} 个阶段`,
		"",
		"阶段清单：",
		...order.phases.map((phase, index) => `${index + 1}. ${shortInstruction(phase.instruction, 80)}（验收：${phase.acceptanceGate === "partial" ? "接受部分完成" : "要求通过已配置检查"}${phase.humanCheckpoint ? `；${ICON.checkpoint} 完成后暂停等确认` : ""}）`),
		"",
	];
	if (checkpointCount) {
		lines.push(
			`${ICON.queue} ${checkpointCount} 个阶段标记了人工检查点（${ICON.checkpoint}）：该阶段完成后自动暂停，推送本阶段结论与工作区变更统计，等你 /task resume 或给修正说明。`,
			"",
		);
	}
	if (order.target) {
		lines.push(
			`${ICON.folder} 目标目录：${order.target}（${sandboxActive ? `沙箱内读写 ${order.targetSandbox}` : "沙箱未激活：bash 使用宿主路径"}）`,
			"目录内敏感文件始终遮蔽（授权不豁免遮蔽）。",
			"",
		);
	} else {
		lines.push(`${ICON.folder} 目标目录：未指定（仅在当前工作区内执行）`, "");
	}
	if (order.approvedChecks?.length) lines.push("交付验收命令：", ...order.approvedChecks.map((check) => `    ${check.cmd}`), "");
	if (order.workspaceAlias) lines.push(`工作区：${order.workspaceAlias}`, "");
	lines.push(
		`${ICON.timer} 预算：${order.phases.length} × ${fmtDuration(config.codingTimeoutMs)} = ${fmtDuration(order.budgetMs)}`,
		"",
		`${NUM["1"]} ${OPT.approve} 批准整单并开始执行：/approve`,
		`${NUM["0"]} ${OPT.deny} 取消：/deny`,
		"",
		"批准后 bot 自主逐阶段执行并在每阶段完成时推送汇报；期间可发 /stop 中止。阶段内命令仍逐条过门禁链（工作单批准不等于命令豁免）。",
	);
	return lines.join("\n");
}

/** R2：阶段委派任务文本（skill 名触发宿主正文注入；目标目录路径 + 上阶段摘要）。 */
export function phaseTask(order: WorkOrderRecord, index: number, sandboxActive: boolean): string {
	const phase = order.phases[index]!;
	const previous = order.summaries.slice(0, index)
		.map((summary, i) => `- 阶段 ${i + 1}（${shortInstruction(order.phases[i]!.instruction, 40)}）产物摘要：${summary || "（无）"}`)
		.join("\n");
	const target = order.target
		? sandboxActive && order.targetSandbox
			? `目标目录：沙箱内挂载为 ${order.targetSandbox}（读写）。用 bash 经该路径读写目标项目（文件工具仅限工作区）；敏感文件被遮蔽不可读。`
			: `目标目录：宿主路径 ${order.target}（读写）。用 bash 经该路径读写目标项目（文件工具仅限工作区）。`
		: "目标目录：未指定——产物请落在工作区内。";
	return [
		`任务工作单阶段 ${index + 1}/${order.phases.length}（来源：${sourceLabel(order)}）：${phase.instruction}`,
		"",
		target,
		"",
		previous ? `已完成阶段产物摘要（供参考，不要重复已完成的工作）：\n${previous}` : "这是第一个阶段。",
		"",
		order.source?.kind === "plan"
			? `按工作单整体目标「${order.source.goal.slice(0, 120)}」执行本阶段，完成后简要汇报本阶段产物清单与验证结果。`
			: `严格按 skill「${order.skill}」的流程要求执行本阶段（产物路径与格式按技能规定），完成后简要汇报本阶段产物清单与验证结果。`,
	].join("\n");
}

export function summarizePhase(text: string): string {
	const cleaned = text
		.replace(/^.*工作区 .*\n+/, "") // 去掉宿主标注的工作区头
		.trim();
	const clipped = cleaned.length > PHASE_REPORT_CHARS ? `${cleaned.slice(0, PHASE_REPORT_CHARS)}…` : cleaned;
	return clipped || "（阶段无文本产物）";
}

/** R3 阶段汇报（push）：完成 + 产物摘要 + 下一步。 */
export function phaseReport(order: WorkOrderRecord, index: number): string {
	const phase = order.phases[index]!;
	const next = order.phases[index + 1];
	const lines = [
		`${ICON.queue} 阶段 ${index + 1}/${order.phases.length}「${shortInstruction(phase.instruction, 40)}」完成`,
		"",
		`产物摘要：${order.summaries[index] || "（无）"}`,
	];
	if (phase.verifySummary) lines.push(phase.verifySummary);
	lines.push(next
		? `下一步：阶段 ${index + 2}「${shortInstruction(next.instruction, 40)}」`
		: "这是最后一个阶段，正在整理最终汇报。");
	return lines.join("\n");
}

/** 最终汇报：状态 + 各阶段产物 + 目标目录/工作区落点。 */
export function finalReport(order: WorkOrderRecord, stale: ReadonlySet<WorkOrderPhase> = new Set()): string {
	const lines = [
		`${order.status === "completed" ? ICON.ok : ICON.warn} 工作单 ${order.id}（${sourceLabel(order)}）${statusLabel(order.status)}`,
		"",
		`阶段：${order.currentPhase}/${order.phases.length} 完成 · 用时 ${fmtDuration(order.spentMs)} / 预算 ${fmtDuration(order.budgetMs)}`,
	];
	if (order.reason) lines.push(`原因：${order.reason}`);
	if (order.target) lines.push(`目标目录：${order.target}`);
	lines.push("", "各阶段产物：");
	for (let i = 0; i < order.phases.length; i++) {
		const done = i < order.currentPhase;
		const phase = order.phases[i]!;
		const summary = done ? (order.summaries[i] || "（无）") : phase.acceptanceStatus ? "未通过阶段验收" : "未执行";
		lines.push(`${done ? STATE.done : STATE.pending} 阶段 ${i + 1}「${shortInstruction(phase.instruction, 36)}」：${summary}`);
		if (stale.has(phase)) lines.push("验证证据已过期。以下结果仅对应该阶段当时的工作区。");
		if (phase.verifySummary) lines.push(phase.verifySummary);
		else if (done) lines.push("交付验收：未验证");
	}
	if (order.phases.some((phase) => phase.verifySummary?.includes("artifact:"))) {
		lines.push(`验证日志可通过 tool_result_read 分页读取，工作单 ID：${order.id}`);
	}
	if (order.status === "paused") lines.push("", "空闲后发送 /task resume 继续。");
	return lines.join("\n").slice(0, 12_000);
}

/**
 * BRD-051 R4：人工检查点暂停汇报（push）——阶段结论 + 工作区变更统计（git diff --stat 只读
 * 摘要，调用方采集；失败给降级说明）+ 续行指引。绝不贴命令原文/完整输出。
 */
export function checkpointReport(order: WorkOrderRecord, index: number, changeStat: string | undefined): string {
	const phase = order.phases[index]!;
	const next = order.phases[index + 1];
	return [
		`${ICON.queue} 人工检查点 · 阶段 ${index + 1}/${order.phases.length}「${shortInstruction(phase.instruction, 40)}」完成，工作单已暂停`,
		"",
		`本阶段结论：${order.summaries[index] || "（无）"}`,
		phase.verifySummary ? phase.verifySummary : undefined,
		`工作区变更：${changeStat ?? "（无法获取 git 统计——工作区可能不是 git 仓库）"}`,
		"",
		next
			? `回复 /task resume 继续下一阶段（${index + 2}/${order.phases.length}「${shortInstruction(next.instruction, 40)}」），或直接发修正说明。`
			: "这是最后一个阶段：/task resume 结算工作单。",
	].filter((line) => line !== undefined).join("\n");
}

export function startNotice(order: WorkOrderRecord): string {
	return `${ICON.queue} 任务工作单 ${order.id} 已批准，开始执行 ${order.phases.length} 个阶段（${sourceLabel(order)}）。每阶段完成会推送汇报，可用 /stop 中止。`;
}

export function phaseNotice(order: WorkOrderRecord, index: number, instruction: string): string {
	const next = order.phases[index + 1];
	return `【任务工作单阶段汇报】阶段 ${index + 1}/${order.phases.length}「${shortInstruction(instruction, 40)}」完成，产物摘要：${order.summaries[index] || "（无）"}。` +
		(next ? `下一步：阶段 ${index + 2}「${shortInstruction(next.instruction, 40)}」。` : "这是最后一个阶段。") +
		"（宿主驱动编排中，无需用户催促。）";
}

export function finalNotice(order: WorkOrderRecord): string {
	return `【任务工作单结局】工作单 ${order.id} ${statusLabel(order.status)}（阶段 ${order.currentPhase}/${order.phases.length}${order.reason ? `；${order.reason}` : ""}）。` +
		"汇报已推送给用户；不要再声称任务仍在进行中。";
}
