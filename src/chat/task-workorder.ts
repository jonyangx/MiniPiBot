import { readableError } from "../infra/error-message.ts";
import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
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
import { ICON, STATE } from "./ui.ts";
import type { CodingBashGate } from "../../tools/pi-coding.ts";
import { sandboxAlias, type CodingSandbox } from "../../tools/coding-sandbox.ts";
import { listWorkOrders, MAX_ORDERS_PER_KEY, orderFile, readOrderFile, tasksDir } from "./workorder-store.ts";
export { listWorkOrders } from "./workorder-store.ts";
import {
	checkpointReport,
	finalNotice,
	finalReport,
	fmtDuration,
	phaseNotice,
	phaseReport,
	phaseTask,
	shortInstruction,
	sourceLabel,
	startNotice,
	statusLabel,
	summarizePhase,
	workOrderCard,
	type WorkOrderPhase,
	type WorkOrderRecord,
	type WorkOrderSource,
} from "./workorder-report.ts";
export {
	finalReport,
	phaseReport,
	phaseTask,
	sourceLabel,
	statusLabel,
	workOrderCard,
} from "./workorder-report.ts";
export type { WorkOrderPhase, WorkOrderRecord, WorkOrderSource, WorkOrderStatus } from "./workorder-report.ts";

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

/* ---------------- 工作单管理器 ---------------- */

/** 工作区忙（另一委派持锁）时的重试节奏：5s × 24 ≈ 2 分钟，超时转 paused 等 /task resume。 */
const LOCK_RETRY_DELAY_MS = 5_000;
const LOCK_RETRY_MAX = 24;
const LOCK_BUSY_MARK = "工作区已有任务运行";

/** BRD-051 R4：动态工作单阶段上限（BRD ≤10；skill 来源解析沿用 MAX_PHASES=20 不变）。 */
const MAX_PLAN_PHASES = 10;

/** 工作区变更统计（git diff --stat 只读摘要；非 git 仓库/失败 → undefined 降级明示）。 */
async function workspaceChangeStat(root: string): Promise<string | undefined> {
	try {
		const stdout = await new Promise<string>((resolve, reject) =>
			execFile("git", ["--no-pager", "diff", "--stat"], { cwd: root, timeout: 5_000, maxBuffer: 256 * 1024 }, (error, out) =>
				error ? reject(error) : resolve(String(out))));
		const text = stdout.trim();
		return text ? text.split("\n").slice(-8).join("\n").slice(0, 1200) : "（无未提交变更）";
	} catch {
		return undefined;
	}
}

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
	/** 该会话是否有正在运行的工作单（供 ApprovalEnvelopes 任务活跃探针判定）。 */
	hasRunning(chatKey: string): boolean {
		for (const order of this.records.values()) {
			if (order.chatKey === chatKey && order.status === "running") return true;
		}
		return false;
	}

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
			"动态检查点工作单：让 bot 调 propose_plan（mode=workorder）提交阶段计划（可带人工检查点），免预装 skill",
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
			source: { kind: "skill", name: skill },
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

	/**
	 * BRD-051 R4：动态检查点工作单（Plan-to-WorkOrder）——模型经 propose_plan mode=workorder
	 * 提交有序阶段清单（≤10 阶段，可声明人工检查点），免预装 SKILL.md。宿主校验 fail-closed
	 * 后生成工作单卡（kind="task"，D4 拍板：保留整单审批卡；工作单批准 ≠ 命令豁免），
	 * 批准走既有 executeTask → start 编排。返回与 request 一致的回执文本。
	 */
	async startPlanRequest(chatKey: string, owner: string, plan: {
		goal: string;
		stages: Array<{ instruction: string; humanCheckpoint?: boolean }>;
	}): Promise<string> {
		const goal = plan.goal.trim();
		if (!goal) return `${ICON.warn} 动态工作单需要目标（goal）。`;
		if (!plan.stages.length) return `${ICON.warn} 动态工作单至少需要 1 个阶段。`;
		if (plan.stages.length > MAX_PLAN_PHASES) return `${ICON.warn} 动态工作单阶段上限 ${MAX_PLAN_PHASES} 个（当前 ${plan.stages.length}）——请合并或拆分任务。`;
		const bad = plan.stages.find((stage) => !stage.instruction.trim());
		if (bad !== undefined) return `${ICON.warn} 阶段指令不能为空。`;
		const existing = this.activeFor(chatKey);
		if (existing) {
			return `${ICON.warn} 本会话已有未完成工作单 ${existing.id}（${statusLabel(existing.status)}，阶段 ${existing.currentPhase}/${existing.phases.length}）。请 /task resume 或 /task cancel 后再发起新工作单。`;
		}
		const phases: WorkOrderPhase[] = plan.stages.map((stage) => ({
			instruction: stage.instruction.trim().slice(0, 500),
			...(stage.humanCheckpoint ? { humanCheckpoint: true } : {}),
		}));
		const source: WorkOrderSource = { kind: "plan", goal: goal.slice(0, 200) };
		const seq = listWorkOrders(this.deps.config, chatKey).length + 1;
		const id = `${sanitizeId(chatKey)}-${String(seq).padStart(3, "0")}`;
		let uniqueId = id;
		for (let n = seq; this.records.has(uniqueId) || fs.existsSync(orderFile(this.deps.config, uniqueId)); n++) {
			if (n > seq + MAX_ORDERS_PER_KEY * 2) break;
			uniqueId = `${sanitizeId(chatKey)}-${String(n).padStart(3, "0")}`;
		}
		const order: WorkOrderRecord = {
			id: uniqueId,
			chatKey,
			owner,
			source,
			phases,
			approvedChecks: this.deps.approvedChecksFor?.(chatKey, this.workspaceFor(chatKey).root()),
			status: "pending-approval",
			currentPhase: 0,
			summaries: phases.map(() => ""),
			budgetMs: phases.length * this.deps.config.codingTimeoutMs,
			spentMs: 0,
			createdAt: this.now(),
			updatedAt: this.now(),
		};
		this.records.set(order.id, order);
		this.save(order);
		const checkpoints = phases.filter((phase) => phase.humanCheckpoint).length;
		const card = workOrderCard(order, this.deps.config, this.deps.sandbox.active);
		const reply = await this.deps.approvalGate.request(
			{ chatKey, fromUserid: owner, isGroup: false },
			order.id,
			{ kind: "task", why: `动态工作单（目标：${goal.slice(0, 60)}，${phases.length} 个阶段${checkpoints ? `，${checkpoints} 个人工检查点` : ""}）`, card },
		);
		if (reply === null) return this.start(order.id);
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
		log.info("[workorder] approved; orchestration starting", { id: order.id, source: sourceLabel(order), phases: order.phases.length });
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
		let checkpointPushed = false; // BRD-051 R4：检查点暂停已推 checkpointReport，finally 不再重复推 finalReport
		try {
			while (order.currentPhase < order.phases.length) {
				if (order.status !== "running") break;
				if (order.spentMs >= order.budgetMs) {
					order.status = "budget-exhausted";
					order.reason = `总预算 ${fmtDuration(order.budgetMs)} 已耗尽`;
					emitDiagnostic({ kind: "workorder-failure", summary: `工作单 ${order.id}（source=${sourceLabel(order)}）预算耗尽：${order.reason}` });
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
					emitDiagnostic({ kind: "workorder-failure", summary: `工作单 ${order.id}（source=${sourceLabel(order)}）${order.reason}` });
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
					emitDiagnostic({ kind: "workorder-failure", summary: `工作单 ${order.id}（source=${sourceLabel(order)}）${order.reason}` });
					break;
				}
				order.summaries[index] = summarizePhase(result.text);
				order.currentPhase = index + 1;
				this.save(order);
				log.info("[workorder] phase completed", { id: order.id, phase: index + 1, total: order.phases.length, spentMs: this.now() - started });
				// BRD-051 R4：人工检查点——阶段完成后暂停（推送结论 + 工作区变更统计替代常规阶段
				// 汇报与模型通知），等 /task resume 或修正说明；绝不跳过检查点自动续跑。
				// 最后一个阶段同样暂停（用户确认后才结算 completed，resume 即结算不重跑）。
				if (phase.humanCheckpoint && order.status === "running") {
					order.status = "paused";
					order.reason = `人工检查点：阶段 ${index + 1} 已完成，等待确认后继续。`;
					this.save(order);
					const stat = await workspaceChangeStat(this.workspaceFor(order.chatKey, order.workspaceAlias).root());
					await this.push(order.chatKey, checkpointReport(order, index, stat));
					checkpointPushed = true;
					this.notify(order, `【任务工作单·人工检查点】阶段 ${index + 1} 完成，工作单已暂停等用户确认（/task resume 继续）。用户确认或修正前不要假设后续阶段会执行。`);
					log.info("[workorder] human checkpoint pause", { id: order.id, phase: index + 1 });
					break;
				}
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
			// 检查点暂停：用户侧已收 checkpointReport，跳过重复的 finalReport（模型侧 finalNotice 照发）。
			if (!checkpointPushed) {
				const stale = await this.stalePhases(order);
				await this.push(order.chatKey, finalReport(order, stale));
			}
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
			if (order.currentPhase >= order.phases.length) {
				return `${ICON.ok} 正在结算工作单 ${order.id}（全部 ${order.phases.length} 个阶段已完成）。`;
			}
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
			...orders.map((order) => `- ${order.id} · ${statusLabel(order.status)} · 阶段 ${order.currentPhase}/${order.phases.length} · ${sourceLabel(order)} · ${new Date(order.createdAt).toISOString().slice(0, 16).replace("T", " ")}`),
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
			`Source:     ${sourceLabel(current)}`,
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
