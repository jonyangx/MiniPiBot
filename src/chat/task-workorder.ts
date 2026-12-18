import { readableError } from "../infra/error-message.ts";
import fs from "node:fs";
import path from "node:path";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { BotModel } from "../agent/session.ts";
import { sanitizeId, type AppConfig } from "../config/config.ts";
import { writeJsonAtomic } from "../config/config-files.ts";
import type { CodingWorkspace } from "../infra/workspaces.ts";
import { CodingWorkspace as WorkspaceCtor } from "../infra/workspaces.ts";
import { log } from "../infra/logger.ts";
import { emitDiagnostic } from "../infra/diagnostics.ts";
import type { ChatRouter } from "./router.ts";
import type { ApprovalGate } from "./approval.ts";
import type { BotCommand, CommandContext } from "./commands.ts";
import type { CodingSessionFactory } from "./coding-agent.ts";
import { runPiCodingDelivery } from "./coding-delivery.ts";
import { renderVerifyReceiptSummary } from "./delivery-report.ts";
import { computeChangeDigest, type VerifyCheckSpec } from "./project-verify.ts";
import { createCodingInvocation } from "./tool-assembly.ts";
import type { AcceptanceStatus } from "./verify-acceptance.ts";
import { stripFrontmatter } from "./skill-reflection.ts";
import { ICON, NUM, OPT, STATE } from "./ui.ts";
import type { CodingBashGate } from "../../tools/pi-coding.ts";
import { sandboxAlias, type CodingSandbox } from "../../tools/coding-sandbox.ts";
import { listWorkOrders, MAX_ORDERS_PER_KEY, orderFile, readOrderFile, tasksDir } from "./workorder-store.ts";
export { listWorkOrders } from "./workorder-store.ts";

/**
 * BRD-005 任务工作单（Task Work Order）：宿主编排器把「人当调度器」换成「宿主当调度器」。
 *
 * 一次 /task run 生成一张工作单卡（阶段清单 + 目标目录挂载 + 预算），/approve 批准整单，
 * 之后宿主逐阶段委派 pi_code_agent，每阶段边界 pushMarkdown 汇报并 router.note 回注模型，
 * /stop 中止、/task resume 断点续跑；工作单持久化到 <stateDir>/tasks/（每 chatKey 保留 10 份）。
 *
 * 信任模型（BRD-005 §4.1）：
 * - 阶段清单由宿主从 SKILL.md 结构化约定解析（`## Steps` + `- [ ]`），不由模型即兴生成；
 *   无该节 → 整份正文为单阶段（流程确定性仍由 skill 正文注入保证）；
 * - 工作单批准 ≠ 命令豁免：阶段内命令照常过门禁链（敏感/硬拒 → reviewer → 审批卡）；
 * - 目标目录挂载复用 MountAuthority（工作单生命周期内按阶段续期，结束自然过期，不写 always）。
 */

export type WorkOrderStatus = "pending-approval" | "running" | "paused" | "completed" | "failed" | "cancelled" | "budget-exhausted";

export interface WorkOrderPhase {
	/** 阶段指令（SKILL.md Steps 的一行，已去除复选框标记）。 */
	instruction: string;
	acceptanceGate?: "partial";
	acceptanceStatus?: AcceptanceStatus;
	verifySummary?: string;
	verifySubject?: { workspaceRoot: string; digest: string };
}

export interface WorkOrderRecord {
	/** 工作单 id（宿主生成，审批 pending 的 command 字段；`<sanitizeId(chatKey)>-<seq>`）。 */
	id: string;
	chatKey: string;
	/** 发起人 userid（阶段委派门禁链的审批路由元数据）。 */
	owner: string;
	skill: string;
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

interface PhaseResult {
	text: string;
	failed?: boolean;
	reason?: string;
	acceptanceStatus?: AcceptanceStatus;
	verifySummary?: string;
	verifySubject?: { workspaceRoot: string; digest: string };
}

/** 阶段委派执行器（可注入；默认宿主交付编排）。 */
export type PhaseRunner = (
	order: WorkOrderRecord,
	phaseIndex: number,
	signal: AbortSignal,
) => Promise<PhaseResult>;

export interface TaskWorkOrderDeps {
	config: AppConfig;
	runtime: { modelRuntime: ModelRuntime; model: BotModel };
	sandbox: CodingSandbox;
	/** 工作单审批卡（复用 ApprovalGate 生命周期：TTL/直推/覆盖/结局）。 */
	approvalGate: ApprovalGate;
	/** 会话回注（阶段汇报同步进模型上下文）。 */
	getRouter: () => ChatRouter;
	/** 通道直推（阶段汇报）。失败只记日志，不阻塞编排。 */
	push: (chatKey: string, text: string) => Promise<void> | void;
	/** 编码 bash 门禁链工厂（按工作单 chatKey/owner 构造 assembly 同款：reviewer 缓存 + 审批通道）。 */
	bashGateFor?: (chatKey: string, fromUserid: string) => CodingBashGate | undefined;
	approvedChecksFor?: (chatKey: string, workspaceRoot: string) => VerifyCheckSpec[] | undefined;
	authorize?: (owner: string) => boolean;
	/** 测试注入：阶段委派执行器（缺省真委派 runPiCodingAgent）。 */
	runPhase?: PhaseRunner;
	codingSessionFactory?: CodingSessionFactory;
	/** 测试注入：工作区实例工厂（默认按 chatKey 新建）。 */
	createWorkspace?: (chatKey: string) => CodingWorkspace;
	/** 测试注入：锁忙重试节奏（默认 5s × 24）。 */
	lockRetry?: { delayMs: number; max: number };
	now?: () => number;
}

/* ---------------- R1：SKILL.md 阶段解析 ---------------- */

/** `## Steps` 节标题（兼容 Steps/步骤/流程/Phase 等常见写法）。 */
const STEPS_HEADING = /^##+\s*(?:steps?|phases?|步骤|流程|阶段)\s*$/i;
const CHECKBOX = /^\s*[-*+]\s*\[[ xX]?]\s+(.+)$/;
const MAX_PHASES = 20;

/** 解析 skill 正文中的阶段清单：`## Steps` 节 + 复选框行；无该节 → 整份正文为单阶段。 */
export function parseSkillSteps(body: string): string[] {
	const lines = stripFrontmatter(body).split(/\r?\n/);
	const start = lines.findIndex((line) => STEPS_HEADING.test(line.trim()));
	if (start >= 0) {
		const phases: string[] = [];
		for (const line of lines.slice(start + 1)) {
			if (/^##+\s/.test(line.trim())) break; // 下一个同级/更高级标题结束该节
			const match = CHECKBOX.exec(line);
			if (match?.[1]?.trim()) phases.push(match[1].trim());
			if (phases.length >= MAX_PHASES) break;
		}
		if (phases.length) return phases;
	}
	const trimmed = stripFrontmatter(body).trim();
	if (!trimmed) return [];
	return [trimmed.slice(0, 2000)];
}

/** 单阶段指令摘要（卡片展示用，截断）。 */
function shortInstruction(instruction: string, max = 60): string {
	const oneLine = instruction.replace(/\s+/g, " ").trim();
	return oneLine.length > max ? `${oneLine.slice(0, max)}…` : oneLine;
}

/* ---------------- 工作单管理器 ---------------- */

const PHASE_REPORT_CHARS = 600;
/** 工作区忙（另一委派持锁）时的重试节奏：5s × 24 ≈ 2 分钟，超时转 paused 等 /task resume。 */
const LOCK_RETRY_DELAY_MS = 5_000;
const LOCK_RETRY_MAX = 24;
const LOCK_BUSY_MARK = "工作区已有任务运行";

export class TaskWorkOrders {
	private readonly deps: TaskWorkOrderDeps;
	/** 内存态工作单（id → record）；其余从盘上读。 */
	private readonly records = new Map<string, WorkOrderRecord>();
	/** 在途编排的 abort 控制器（/stop 用）。 */
	private readonly aborts = new Map<string, AbortController>();
	/** 在途编排 promise（关停时等待收尾）。 */
	private readonly inflight = new Set<Promise<void>>();
	/** 最近一次 push/router 失败不阻塞编排（只记日志）。 */
	private readonly now: () => number;

	constructor(deps: TaskWorkOrderDeps) {
		this.deps = deps;
		this.now = deps.now ?? Date.now;
	}

	/** BRD-012：是否存在活动工作单（自修流水线的构建互斥判据）。 */
	hasActiveWork(): boolean {
		return this.activeForAnyChat() !== undefined;
	}

	/** /status 的 Tasks 行。 */
	statusLine(): string {
		const running = [...this.records.values()].filter((o) => o.status === "running" || o.status === "pending-approval").length;
		return running ? `${running} 个进行中工作单（/task status 查看）` : "无进行中工作单";
	}

	/** 任意会话的活动工作单（BRD-012 构建互斥；内存态即可——编排是本进程的事）。 */
	private activeForAnyChat(): WorkOrderRecord | undefined {
		return [...this.records.values()].find((order) =>
			order.status === "pending-approval" || order.status === "running" || order.status === "paused");
	}

	/** 活动工作单（同 chatKey 重叠校验/诊断用；内存态 ∪ 盘上记录——重启后仍能拦住重叠）。 */
	private activeFor(chatKey: string): WorkOrderRecord | undefined {
		const active = (order: WorkOrderRecord): boolean =>
			order.chatKey === chatKey && (order.status === "pending-approval" || order.status === "running" || order.status === "paused");
		const memory = [...this.records.values()].filter(active);
		const memoryIds = new Set(memory.map((order) => order.id));
		const fromDisk = listWorkOrders(this.deps.config, chatKey).filter((order) => !memoryIds.has(order.id) && active(order));
		return [...memory, ...fromDisk].sort((a, b) => b.createdAt - a.createdAt)[0];
	}

	/** /task 命令注册入口（宿主直答，barrier）。 */
	command(): BotCommand {
		return {
			matches: (text) => /^\/task(?:\s|$)/.test(text.trim()),
			barrier: true,
			execute: async (ctx, text) => this.handleCommand(ctx, text),
		};
	}

	private async handleCommand(ctx: CommandContext, text: string): Promise<string> {
		if (ctx.isGroup) return `${ICON.deny} 任务工作单仅在单聊可用（群聊共享会话不承载编排）。`;
		if (ctx.trust !== "admin" && ctx.trust !== "operator") {
			return `${ICON.deny} 任务工作单需要编码执行面，仅管理员可用。发送「配对」可申请管理员。`;
		}
		const arg = text.trim().slice("/task".length).trim();
		const sub = arg.split(/\s+/).filter(Boolean)[0] ?? "";
		const body = arg.slice(sub.length).trim();
		switch (sub.toLowerCase()) {
			case "": case "list": return this.renderList(ctx.key);
			case "status": return this.renderStatus(ctx.key);
			case "run": return this.startRequest(ctx, body);
			case "resume": return this.resume(ctx.key, body);
			case "cancel": return this.cancel(ctx.key, body);
			default:
				return [
					`${ICON.info} 任务工作单用法：`,
					"/task run --skill <name> [--target <目录>] [--workspace <别名>] — 生成工作单卡（一次 /approve 批准整单）",
					"/task status — 当前工作单进度",
					"/task list — 本会话工作单列表",
					"/task resume [序号] — 继续未完成工作单（重启后从断点续跑）",
					"/task cancel [序号] — 取消工作单",
					"编排中可发 /stop 中止当前阶段。",
				].join("\n");
		}
	}

	/** R1：/task run 解析 + 校验 + 工作单卡（经 ApprovalGate 出卡/直推）。 */
	private async startRequest(ctx: CommandContext, body: string): Promise<string> {
		const skill = /--skill\s+(\S+)/.exec(body)?.[1];
		const target = /--target\s+(\S+)/.exec(body)?.[1];
		const alias = /--workspace\s+(\S+)/.exec(body)?.[1];
		if (!skill) return `${ICON.info} 用法：/task run --skill <name> [--target <目录>] [--workspace <别名>]\n先 /skill list 查看已安装技能。`;
		const existing = this.activeFor(ctx.key);
		if (existing) {
			return `${ICON.warn} 本会话已有未完成工作单 ${existing.id}（${statusLabel(existing.status)}，阶段 ${existing.currentPhase}/${existing.phases.length}）。请用 /task status 查看、/task resume 继续或 /task cancel 取消后再发起新工作单。`;
		}
		const skillsDir = path.join(this.deps.config.stateDir, "skills");
		let bodyMd: string;
		try {
			bodyMd = fs.readFileSync(path.join(skillsDir, skill, "SKILL.md"), "utf8");
		} catch {
			return `${ICON.warn} 未找到 skill「${skill}」（${path.join(skillsDir, skill, "SKILL.md")}）。用 /skill list 查看已安装技能。`;
		}
		const phases = parseSkillSteps(bodyMd).map((step): WorkOrderPhase => {
			const marker = /\s+\[accept:partial\]\s*$/i;
			return marker.test(step) ? { instruction: step.replace(marker, ""), acceptanceGate: "partial" } : { instruction: step };
		});
		if (!phases.length) return `${ICON.warn} skill「${skill}」正文为空，无法生成工作单。`;
		// 目标目录：同 request_workspace_mount 校验（黑名单/嵌套/工作区互斥，fail-closed 不出卡）。
		let resolvedTarget: string | undefined;
		if (target) {
			try { resolvedTarget = this.deps.sandbox.authority.validate(target); }
			catch (error) { return `${ICON.deny} 目标目录不可用：${readableError(error)}`; }
		}
		if (alias) {
			try { this.workspaceFor("probe", alias).select(alias); }
			catch (error) { return `${ICON.warn} ${readableError(error)}`; }
		}
		const seq = listWorkOrders(this.deps.config, ctx.key).length + 1;
		const id = `${sanitizeId(ctx.key)}-${String(seq).padStart(3, "0")}`;
		// id 冲突（历史残留 seq）时递增，最多 999。
		let uniqueId = id;
		for (let n = seq; this.records.has(uniqueId) || fs.existsSync(orderFile(this.deps.config, uniqueId)); n++) {
			if (n > seq + MAX_ORDERS_PER_KEY * 2) break;
			uniqueId = `${sanitizeId(ctx.key)}-${String(n).padStart(3, "0")}`;
		}
		const budgetMs = phases.length * this.deps.config.codingTimeoutMs;
		const order: WorkOrderRecord = {
			id: uniqueId,
			chatKey: ctx.key,
			owner: ctx.fromUserid ?? "",
			skill,
			phases,
			approvedChecks: this.deps.approvedChecksFor?.(ctx.key, this.workspaceFor(ctx.key, alias).root()),
			target: resolvedTarget,
			targetSandbox: resolvedTarget && this.deps.sandbox.active ? sandboxAlias(resolvedTarget) : undefined,
			workspaceAlias: alias,
			status: "pending-approval",
			currentPhase: 0,
			summaries: phases.map(() => ""),
			budgetMs,
			spentMs: 0,
			createdAt: this.now(),
			updatedAt: this.now(),
		};
		this.records.set(order.id, order);
		this.save(order);
		// 工作单卡：阶段清单 + 目标目录 + 预算，一次 /approve 批准整单。
		const card = workOrderCard(order, this.deps.config, this.deps.sandbox.active);
		const reply = await this.deps.approvalGate.request(
			{ chatKey: ctx.key, fromUserid: ctx.fromUserid ?? "", isGroup: false },
			order.id,
			{ kind: "task", why: `任务工作单（skill：${skill}，${phases.length} 个阶段）`, card },
		);
		if (reply === null) {
			// 审批通道已在作用域放行（任务不可作用域化——防御性：直接启动）。
			return this.start(order.id);
		}
		return reply;
	}

	/** R1：工作单批准回调（approvalGate.executeTask 接线）。返回回执文本，编排在后台继续。 */
	start(orderId: string): string {
		const order = this.records.get(orderId) ?? this.loadById(orderId);
		if (!order) return `${ICON.warn} 工作单 ${orderId} 不存在或已过期。`;
		if (order.status === "running") return `${ICON.info} 工作单 ${order.id} 已在执行中。`;
		if (order.status !== "pending-approval" && order.status !== "paused" && order.status !== "failed") {
			return `${ICON.info} 工作单 ${order.id} 当前状态为「${statusLabel(order.status)}」，不能启动。`;
		}
		// R1：目标挂载随工作单批准生效（session 作用域 + 每阶段续期；不写 always，结束自然过期）。
		if (order.target) {
			try {
				this.grantTarget(order, order.target);
			} catch (error) {
				order.status = "failed";
				order.reason = `目标目录挂载失败：${readableError(error)}`;
				this.save(order);
				return `${ICON.deny} ${order.reason}`;
			}
		}
		order.status = "running";
		order.reason = undefined;
		order.failedPhase = undefined;
		order.endedAt = undefined;
		order.startedAt ??= this.now();
		this.save(order);
		log.info("[workorder] approved; orchestration starting", { id: order.id, skill: order.skill, phases: order.phases.length });
		const work = this.orchestrate(order);
		this.inflight.add(work);
		void work.then(() => this.inflight.delete(work), () => this.inflight.delete(work));
		return `${ICON.ok} 工作单 ${order.id} 已批准，开始逐阶段执行（${order.phases.length} 个阶段，预算 ${fmtDuration(order.budgetMs)}）。每阶段完成会推送汇报；发 /stop 可中止。`;
	}

	/** R2/R3/R5：宿主编排循环（阶段边界汇报 + 预算 + 锁忙暂停 + 中止）。 */
	private async orchestrate(order: WorkOrderRecord): Promise<void> {
		const abort = new AbortController();
		this.aborts.set(order.id, abort);
		this.notify(order, startNotice(order));
		try {
			while (order.currentPhase < order.phases.length) {
				if (order.status !== "running") break;
				if (order.spentMs >= order.budgetMs) {
					order.status = "budget-exhausted";
					order.reason = `总预算 ${fmtDuration(order.budgetMs)} 已耗尽`;
					emitDiagnostic({ kind: "workorder-failure", summary: `工作单 ${order.id}（skill=${order.skill}）预算耗尽：${order.reason}` });
					break;
				}
				if (this.deps.authorize?.(order.owner) === false) {
					order.status = "cancelled";
					order.reason = "发起人权限已撤销。";
					break;
				}
				const index = order.currentPhase;
				const phase = order.phases[index]!;
				// R5：目标挂载续期（session 作用域 30min TTL，长工作单靠每阶段续期保活）。
				if (order.target) {
					try { this.grantTarget(order, order.target); }
					catch (error) {
						order.status = "failed";
						order.reason = `目标目录授权续期失败：${readableError(error)}`;
						break;
					}
				}
				log.info("[workorder] phase starting", { id: order.id, phase: index + 1, total: order.phases.length });
				const started = this.now();
				let result: PhaseResult;
				try {
					result = await this.runPhaseWithLockRetry(order, index, abort.signal);
				} catch (error) {
					if (abort.signal.aborted) break;
					order.status = "failed";
					order.failedPhase = index;
					order.reason = `阶段 ${index + 1} 委派异常：${readableError(error).slice(0, 300)}`;
					emitDiagnostic({ kind: "workorder-failure", summary: `工作单 ${order.id}（skill=${order.skill}）${order.reason}` });
					break;
				}
				order.spentMs += Math.max(0, this.now() - started);
				if (result.acceptanceStatus) phase.acceptanceStatus = result.acceptanceStatus;
				if (result.verifySummary) phase.verifySummary = result.verifySummary;
				if (result.acceptanceStatus) phase.verifySubject = result.verifySubject;
				// /stop：中止标记优先于结果判定（委派会以 stopped 文本返回，不视为阶段失败）。
				if (order.status !== "running") break;
				if (result.failed) {
					order.status = "failed";
					order.failedPhase = index;
					order.reason = `阶段 ${index + 1} 失败：${result.reason ?? "委派未返回有效结果"}`.slice(0, 400);
					emitDiagnostic({ kind: "workorder-failure", summary: `工作单 ${order.id}（skill=${order.skill}）${order.reason}` });
					break;
				}
				order.summaries[index] = summarizePhase(result.text);
				order.currentPhase = index + 1;
				this.save(order);
				log.info("[workorder] phase completed", { id: order.id, phase: index + 1, total: order.phases.length, spentMs: this.now() - started });
				this.notify(order, phaseNotice(order, index, phase.instruction));
				if (order.currentPhase < order.phases.length) {
					await this.push(order.chatKey, phaseReport(order, index));
				}
			}
			if (order.status === "running") order.status = "completed";
		} finally {
			this.aborts.delete(order.id);
			order.endedAt = this.now();
			order.updatedAt = this.now();
			this.save(order);
			log.info("[workorder] finished", { id: order.id, status: order.status, phases: order.currentPhase, spentMs: order.spentMs, reason: order.reason });
			const stale = await this.stalePhases(order);
			await this.push(order.chatKey, finalReport(order, stale));
			this.notify(order, finalNotice(order));
		}
	}

	/** R5：工作区锁忙（另一委派持锁）→ 短暂等待重试；仍忙 → paused 等 /task resume。 */
	private async runPhaseWithLockRetry(order: WorkOrderRecord, index: number, signal: AbortSignal): Promise<PhaseResult> {
		const started = this.now();
		const retry = this.deps.lockRetry ?? { delayMs: LOCK_RETRY_DELAY_MS, max: LOCK_RETRY_MAX };
		for (let attempt = 0; ; attempt++) {
			try {
				const remaining = order.budgetMs - order.spentMs - (this.now() - started);
				if (remaining <= 0) {
					order.status = "budget-exhausted";
					order.reason = "等待工作区期间已耗尽工作单预算。";
					return { text: "" };
				}
				return await this.runPhase(order, index, signal, remaining);
			} catch (error) {
				const message = (error as Error).message ?? "";
				if (!message.includes(LOCK_BUSY_MARK)) throw error;
				if (attempt >= retry.max || signal.aborted) {
					order.status = "paused";
					order.reason = `工作区被其他编码任务占用，阶段 ${index + 1} 已暂停；空闲后 /task resume 继续。`;
					return { text: "", failed: true, reason: order.reason };
				}
				await new Promise((resolve) => setTimeout(resolve, retry.delayMs));
				if (signal.aborted) return { text: "", failed: true, reason: "已中止" };
			}
		}
	}

	private async runPhase(order: WorkOrderRecord, index: number, signal: AbortSignal, remainingMs: number): Promise<PhaseResult> {
		if (this.deps.runPhase) return this.deps.runPhase(order, index, signal);
		const { config, runtime } = this.deps;
		const workspace = this.workspaceFor(order.chatKey, order.workspaceAlias);
		const bashGate = this.deps.bashGateFor?.(order.chatKey, order.owner);
		const authorize = () => this.deps.authorize?.(order.owner) !== false;
		const coding = createCodingInvocation(config, {
			botId: order.chatKey.split(":")[0] || "minipibot",
			subject: order.owner,
			entry: "workorder",
			chatKey: order.chatKey,
			taskId: order.id,
		}, authorize);
		const delivery = await runPiCodingDelivery(
			{ config, runtime, workspace, bashGate, chatKey: order.chatKey, authorize, coding: () => coding },
			phaseTask(order, index, this.deps.sandbox.active),
			{ signal, budgetMs: remainingMs,
				approvedChecks: order.approvedChecks, createSession: this.deps.codingSessionFactory },
		);
		const acceptance = delivery.acceptance;
		const passed = delivery.sessionStatus === "ok" && (
			acceptance === "verified"
			|| (acceptance === "partial" && order.phases[index]?.acceptanceGate === "partial")
			|| (acceptance === "unverified" && delivery.verify?.source === "none" && delivery.verify.digest === "unavailable:not_configured")
		);
		const verifySummary = renderVerifyReceiptSummary({ acceptance, verify: delivery.verify });
		return {
			text: delivery.text,
			failed: !passed,
			reason: passed ? undefined : verifySummary.slice(0, 300),
			acceptanceStatus: acceptance,
			verifySummary: verifySummary.slice(0, 1200),
			verifySubject: delivery.verify?.checks.length ? { workspaceRoot: delivery.verify.workspaceRoot, digest: delivery.verify.digest } : undefined,
		};
	}

	/** 工作区实例（--workspace 别名；缺省 scratch）。 */
	private grantTarget(order: WorkOrderRecord, target: string): void {
		const workspaceRoot = this.workspaceFor(order.chatKey, order.workspaceAlias).root();
		this.deps.sandbox.authority.grant(target, "rw", { scope: "session", access: { chatKey: order.chatKey, workspaceRoot } });
	}

	private workspaceFor(chatKey: string, alias?: string): CodingWorkspace {
		if (this.deps.createWorkspace) return this.deps.createWorkspace(chatKey);
		const workspace = new WorkspaceCtor(this.deps.config, chatKey);
		if (alias) workspace.select(alias);
		return workspace;
	}

	/**
	 * 审批结局联动（serve 接线 approvalGate.onOutcome）：/deny、超时、被替换 —— 工作单记 cancelled
	 * （未批准即终态，不再可 resume/start）；executed 由 start() 处理。
	 */
	handleApprovalOutcome(event: { chatKey: string; kind: string; command: string }): void {
		if (event.kind === "executed") return;
		const order = this.records.get(event.command) ?? this.loadById(event.command);
		if (!order || order.chatKey !== event.chatKey) return;
		if (order.status !== "pending-approval") return; // 已批准后的结局由编排驱动（start 已接管）
		const reason = ({
			denied: "用户 /deny 取消",
			expired: "审批超时未批准",
			superseded: "被新的审批请求替换",
		} as const)[event.kind as "denied" | "expired" | "superseded"] ?? event.kind;
		order.status = "cancelled";
		order.reason = reason;
		order.endedAt = this.now();
		this.save(order);
		log.info("[workorder] approval outcome → cancelled", { id: order.id, kind: event.kind });
	}

	/** R3：/stop —— 中止在途阶段（abort 信号），标记 cancelled。返回是否有工作单被中止。 */
	stop(chatKey: string): boolean {
		const running = [...this.records.values()]
			.filter((order) => order.chatKey === chatKey && order.status === "running");
		let stopped = false;
		for (const order of running) {
			order.status = "cancelled";
			order.reason = "用户 /stop 中止";
			this.aborts.get(order.id)?.abort();
			log.info("[workorder] stopped by user", { id: order.id, phase: order.currentPhase + 1 });
			stopped = true;
		}
		return stopped;
	}

	/** R4：继续未完成工作单（服务重启后从断点续跑；已完成阶段不重跑）。 */
	private async resume(chatKey: string, body: string): Promise<string> {
		const seqArg = /^(\d+)$/.exec(body.trim())?.[1];
		const candidates = listWorkOrders(this.deps.config, chatKey)
			.concat([...this.records.values()].filter((order) => order.chatKey === chatKey))
			// 去重（内存记录与盘上同 id 取内存态）。
			.filter((order, index, all) => all.findIndex((other) => other.id === order.id) === index)
			.sort((a, b) => b.createdAt - a.createdAt || b.id.localeCompare(a.id));
		const resumable = candidates.filter((order) => ["running", "paused", "failed"].includes(order.status));
		const order = seqArg
			? candidates.find((item) => item.id.endsWith(`-${String(Number(seqArg)).padStart(3, "0")}`))
			: resumable[0];
		if (!order) {
			return seqArg
				? `${ICON.warn} 未找到序号 ${seqArg} 的工作单；/task list 查看。`
				: `${ICON.info} 没有可继续的工作单（未完成状态：running/paused/failed）；/task list 查看全部。`;
		}
		if (!["running", "paused", "failed"].includes(order.status)) {
			return `${ICON.info} 工作单 ${order.id} 状态为「${statusLabel(order.status)}」，无需继续。`;
		}
		if (order.status === "running") {
			// 重启后的陈旧 running（进程内无编排在途）：按 paused 续跑语义处理。
			if (this.aborts.has(order.id)) return `${ICON.info} 工作单 ${order.id} 正在执行中（阶段 ${order.currentPhase + 1}/${order.phases.length}）。`;
			order.status = "paused";
		}
		const previous = order.status;
		this.records.set(order.id, order);
		const reply = this.start(order.id);
		if (this.records.get(order.id)?.status === "running") {
			return `${ICON.ok} 已从阶段 ${order.currentPhase + 1}/${order.phases.length} 继续工作单 ${order.id}（原状态：${statusLabel(previous)}）。`;
		}
		return reply;
	}

	/** 取消未完成工作单：running 则先中止编排，再标记 cancelled。 */
	private async cancel(chatKey: string, body: string): Promise<string> {
		const seqArg = /^(\d+)$/.exec(body.trim())?.[1];
		const candidates = [...this.records.values()]
			.concat(listWorkOrders(this.deps.config, chatKey))
			.filter((order, index, all) => all.findIndex((other) => other.id === order.id) === index)
			.filter((order) => order.chatKey === chatKey)
			.sort((a, b) => b.createdAt - a.createdAt);
		const order = seqArg
			? candidates.find((item) => item.id.endsWith(`-${String(Number(seqArg)).padStart(3, "0")}`))
			: candidates.find((item) => ["pending-approval", "running", "paused", "failed"].includes(item.status));
		if (!order) return `${ICON.info} 没有可取消的工作单。`;
		if (["completed", "cancelled", "budget-exhausted"].includes(order.status)) {
			return `${ICON.info} 工作单 ${order.id} 已结束（${statusLabel(order.status)}），无需取消。`;
		}
		order.status = "cancelled";
		order.reason = "用户 /task cancel 取消";
		order.endedAt = this.now();
		this.aborts.get(order.id)?.abort();
		this.records.set(order.id, order);
		this.save(order);
		log.info("[workorder] cancelled by user", { id: order.id });
		return `${ICON.ok} 已取消工作单 ${order.id}。`;
	}

	private renderList(chatKey: string): string {
		const orders = [...this.records.values()]
			.concat(listWorkOrders(this.deps.config, chatKey))
			.filter((order, index, all) => all.findIndex((other) => other.id === order.id) === index)
			.filter((order) => order.chatKey === chatKey)
			.sort((a, b) => b.createdAt - a.createdAt)
			.slice(0, MAX_ORDERS_PER_KEY);
		if (!orders.length) return `${ICON.info} 本会话还没有工作单。用法：/task run --skill <name> [--target <目录>]`;
		return [
			`${ICON.info} 本会话工作单（新→旧）：`,
			...orders.map((order) => `- ${order.id} · ${statusLabel(order.status)} · 阶段 ${order.currentPhase}/${order.phases.length} · skill ${order.skill} · ${new Date(order.createdAt).toISOString().slice(0, 16).replace("T", " ")}`),
			"查看详情：/task status；继续：/task resume；取消：/task cancel <序号>",
		].join("\n");
	}

	private async stalePhases(order: WorkOrderRecord): Promise<Set<WorkOrderPhase>> {
		const phases = order.phases.filter((phase) => phase.verifySubject && !phase.verifySubject.digest.startsWith("unavailable:"));
		if (!phases.length) return new Set();
		try {
			const root = this.workspaceFor(order.chatKey, order.workspaceAlias).root();
			const change = await computeChangeDigest(root);
			if (!change.truncated) {
				return new Set(phases.filter(({ verifySubject }) => verifySubject?.workspaceRoot !== root || verifySubject.digest !== change.digest));
			}
		} catch { /* 无法检查当前工作区时，原证据不能代表当前内容。 */ }
		return new Set(phases);
	}

	private async renderStatus(chatKey: string): Promise<string> {
		const current = this.activeFor(chatKey)
			?? [...this.records.values()].filter((order) => order.chatKey === chatKey).sort((a, b) => b.createdAt - a.createdAt)[0]
			?? listWorkOrders(this.deps.config, chatKey)[0];
		if (!current) return `${ICON.info} 本会话没有工作单（/task run --skill <name> 创建）。`;
		const lines = [
			`${ICON.status} 工作单 ${current.id}`,
			`Skill:      ${current.skill}`,
			`Status:     ${statusLabel(current.status)}`,
			`Phase:      ${Math.min(current.currentPhase + (current.status === "running" ? 1 : 0), current.phases.length)}/${current.phases.length}`,
			`预算:       ${fmtDuration(current.spentMs)} / ${fmtDuration(current.budgetMs)}`,
		];
		if (current.target) lines.push(`Target:     ${current.target}${current.targetSandbox ? `（沙箱内 ${current.targetSandbox}）` : "（沙箱未激活，bash 用宿主路径）"}`);
		if (current.reason) lines.push(`Reason:     ${current.reason}`);
		const stale = await this.stalePhases(current);
		lines.push(`阶段清单：`, ...current.phases.map((phase, index) => {
			const mark = index < current.currentPhase ? STATE.done : index === current.currentPhase && current.status === "running" ? STATE.running : STATE.pending;
			const evidence = stale.has(phase) ? "（验证证据已过期）" : "";
			return `${mark} ${index + 1}. ${shortInstruction(phase.instruction)}${evidence}`;
		}));
		if (current.status === "pending-approval") lines.push("等待 /approve 批准整单（/deny 取消）。");
		else if (["running", "paused", "failed"].includes(current.status)) lines.push("继续：/task resume；中止：/stop（编排中）。");
		return lines.join("\n");
	}

	/** 关停：中止全部在途编排并等待收尾（阶段结果落盘后进程退出）。 */
	async close(): Promise<void> {
		for (const [id, abort] of this.aborts) {
			abort.abort();
			log.info("[workorder] aborting on shutdown", { id });
		}
		await Promise.allSettled([...this.inflight]);
	}

	private loadById(id: string): WorkOrderRecord | undefined {
		const record = readOrderFile(orderFile(this.deps.config, id));
		if (record) this.records.set(id, record);
		return record;
	}

	/** 持久化（原子写 + 每 chatKey 保留最近 10 份）。 */
	private save(order: WorkOrderRecord): void {
		order.updatedAt = this.now();
		try {
			fs.mkdirSync(tasksDir(this.deps.config), { recursive: true, mode: 0o700 });
			writeJsonAtomic(orderFile(this.deps.config, order.id), order);
			this.prune(order.chatKey);
		} catch (error) {
			log.warn("[workorder] persist failed:", (error as Error).message);
		}
	}

	private prune(chatKey: string): void {
		const orders = listWorkOrders(this.deps.config, chatKey);
		for (const stale of orders.slice(MAX_ORDERS_PER_KEY)) {
			try { fs.rmSync(orderFile(this.deps.config, stale.id), { force: true }); }
			catch { /* 清理失败不影响主流程 */ }
		}
	}

	/** R3：阶段汇报（push 直推通道；失败只记日志）。 */
	private async push(chatKey: string, text: string): Promise<void> {
		try { await this.deps.push(chatKey, text); }
		catch (error) { log.warn("[workorder] push failed:", (error as Error).message); }
	}

	/** R3：阶段汇报同时回注模型（router.note，下一轮 LLM 输入前注入）。 */
	private notify(order: WorkOrderRecord, text: string): void {
		try { this.deps.getRouter().note(order.chatKey, text); }
		catch (error) { log.warn("[workorder] note failed:", (error as Error).message); }
	}
}

/* ---------------- 卡片/汇报/提示文案 ---------------- */

function fmtDuration(ms: number): string {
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
	const lines = [
		`${ICON.warn} MiniPiBot 请求启动任务工作单，需要你的确认：`,
		"",
		`${ICON.steps} 工作单 ${order.id}（skill：${order.skill}）— 共 ${order.phases.length} 个阶段`,
		"",
		"阶段清单：",
		...order.phases.map((phase, index) => `${index + 1}. ${shortInstruction(phase.instruction, 80)}（验收：${phase.acceptanceGate === "partial" ? "接受部分完成" : "要求通过已配置检查"}）`),
		"",
	];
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
		`任务工作单阶段 ${index + 1}/${order.phases.length}（skill：${order.skill}）：${phase.instruction}`,
		"",
		target,
		"",
		previous ? `已完成阶段产物摘要（供参考，不要重复已完成的工作）：\n${previous}` : "这是第一个阶段。",
		"",
		`严格按 skill「${order.skill}」的流程要求执行本阶段（产物路径与格式按技能规定），完成后简要汇报本阶段产物清单与验证结果。`,
	].join("\n");
}

function summarizePhase(text: string): string {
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
		`${order.status === "completed" ? ICON.ok : ICON.warn} 工作单 ${order.id}（skill：${order.skill}）${statusLabel(order.status)}`,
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

function startNotice(order: WorkOrderRecord): string {
	return `${ICON.queue} 任务工作单 ${order.id} 已批准，开始执行 ${order.phases.length} 个阶段（skill：${order.skill}）。每阶段完成会推送汇报，可用 /stop 中止。`;
}

function phaseNotice(order: WorkOrderRecord, index: number, instruction: string): string {
	const next = order.phases[index + 1];
	return `【任务工作单阶段汇报】阶段 ${index + 1}/${order.phases.length}「${shortInstruction(instruction, 40)}」完成，产物摘要：${order.summaries[index] || "（无）"}。` +
		(next ? `下一步：阶段 ${index + 2}「${shortInstruction(next.instruction, 40)}」。` : "这是最后一个阶段。") +
		"（宿主驱动编排中，无需用户催促。）";
}

function finalNotice(order: WorkOrderRecord): string {
	return `【任务工作单结局】工作单 ${order.id} ${statusLabel(order.status)}（阶段 ${order.currentPhase}/${order.phases.length}${order.reason ? `；${order.reason}` : ""}）。` +
		"汇报已推送给用户；不要再声称任务仍在进行中。";
}
