import { readableError } from "../infra/error-message.ts";
import { createHash, randomUUID } from "node:crypto";
import { nextWorkflowRun, parseScheduleRequest, type WorkflowContext } from "./workflow-scheduler.ts";
import { validateResultChecks, type ResultCheck } from "./task-acceptance.ts";
import { ICON } from "../chat/ui.ts";
import { WorkflowRunStore, type WorkflowRun } from "./workflow-runs.ts";
import type { WorkflowTaskOverview } from "./tasks-status.ts";
import { log } from "../infra/logger.ts";

/**
 * BRD-008 §4.7：工作流管理、修订与触发的模型侧领域入口（cronjob_manage 等价，AC-8）。
 *
 * - `manage(scope, input)` 以 op 判别联合类型；owner/Bot 由宿主注入（模型无权填写）。
 * - 目标宿主映射为 original_dm（原单聊）或 local_stdout（终端试跑）；模型不能输入任意
 *   chatid、不能覆盖 WECOM_NOTIFY_CHATID。
 * - 关键字段 schedule/timezone/prompt/checks/executionScope/target/skillPin 规范化生成
 *   内容摘要；修订 ID 每次变更生成；改动关键字段清除旧试跑/确认（enable 失效）。
 * - 启用：模型 request_enable 返回候选 → 原单聊一次性 ID 确认（宿主 /schedule enable
 *   同样走 enableDraft）；未通过试跑无法启用；批准后新 schedule 从当前时间算下次。
 * - 暂停/恢复/移除/取消草稿/取消在途实例按修订 CAS；运行历史与投递回执由 RunStore 承载。
 * - 正式触发经 claimOccurrence（同发生键最多执行一次；5 分钟补跑窗口沿原语义）。
 */

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
export const MAX_WORKFLOWS = 32;
export const MAX_WORKFLOW_TEXT = 2000;
export const DRAFT_TTL_MS = 30 * MINUTE;
/** 错过补跑窗口（沿 WorkflowScheduler GRACE 语义：now-occurrence < 300000 才补最近一次）。 */
export const CATCHUP_GRACE_MS = 5 * MINUTE;

export type WorkflowTarget = "original_dm" | "local_stdout";

export interface ManagedWorkflowDraft {
	id: string;
	owner: string;
	botId: string;
	revision: string;
	/** 规范化关键字段摘要（内容摘要；改动判定用）。 */
	digest: string;
	request: { kind: "interval"; intervalMs: number } | { kind: "daily"; hour: number; minute: number } | { kind: "weekly"; weekday: number; hour: number; minute: number };
	prompt: string;
	checks?: ResultCheck[];
	timezone: string;
	executionScope: "fetch_or_text" | "text_only";
	target: WorkflowTarget;
	createdAt: number;
	expires: number;
	/** 唯一成功试跑绑定（revision 变更即失效）。 */
	trialRunId?: string;
	tested: boolean;
	/** 替换草稿：引用的正式任务 ID。 */
	replacementOf?: string;
	baseRevision?: string;
}

export interface ManagedWorkflow {
	id: string;
	owner: string;
	botId: string;
	revision: string;
	digest: string;
	request: ManagedWorkflowDraft["request"];
	prompt: string;
	checks?: ResultCheck[];
	timezone: string;
	executionScope: ManagedWorkflowDraft["executionScope"];
	target: WorkflowTarget;
	skillPin?: { name: string; version: string };
	status: "active" | "paused";
	nextAt: number;
	approvalId?: string;
	trialRunId?: string;
}

export interface WorkflowManageScope {
	owner: string;
	botId: string;
	/** 原单聊（授权目标映射的宿主事实）。 */
	chatKey: string;
	isTerminal?: boolean;
}

export type WorkflowManageInput =
	| { op: "create"; schedule: string; prompt: string; timezone?: string; checks?: ResultCheck[]; executionScope?: ManagedWorkflowDraft["executionScope"]; target?: WorkflowTarget; replaceWorkflowId?: string }
	| { op: "list" }
	| { op: "get"; workflowId: string }
	| { op: "update"; workflowId: string; expectedRevision: string; patch: Partial<Pick<ManagedWorkflowDraft, "request" | "prompt" | "checks" | "timezone" | "executionScope" | "target">> }
	| { op: "trial"; draftId: string; revision: string }
	| { op: "request_enable"; draftId: string; revision: string; trialRunId: string }
	| { op: "pause"; workflowId: string; revision: string }
	| { op: "resume"; workflowId: string; revision: string }
	| { op: "remove"; workflowId: string; revision: string }
	| { op: "cancel_draft"; draftId: string; revision: string }
	| { op: "cancel_run"; runId: string }
	| { op: "history"; workflowId?: string; runId?: string }
	| { op: "request_retry"; runId: string };

export interface WorkflowManagerDeps {
	stateDir: string;
	timezone: string;
	botId: string;
	/** 工作流执行（复用既有只读 runner；返回脱敏摘要）。 */
	run: (prompt: string, signal: AbortSignal, context: WorkflowContext) => Promise<string>;
	/** 主动推送（原单聊/运营目标；终端 local_stdout 时宿主回本地输出）。 */
	notify: (owner: string, text: string, target: WorkflowTarget) => Promise<void>;
	/** 启用确认（一次性审批 ID 出卡；宿主接线 ApprovalGate managed）。 */
	requestEnableApproval?: (req: { draftId: string; revision: string; trialRunId: string; scope: WorkflowManageScope; approve: () => Promise<string> }) => string | Promise<string>;
	now?: () => number;
	/** 授权复查（撤权/资格）。 */
	isAllowed: (scope: WorkflowManageScope) => boolean;
	/** 终端形态判定（本地草稿目标固定 local_stdout；启用需人审 → 拒绝）。 */
	isTerminalScope?: (scope: WorkflowManageScope) => boolean;
	/** 投递目标授权引用（宿主映射；撤权后拒绝投递）。 */
	deliveryGuard?: (run: WorkflowRun) => { ok: boolean; reasonCode?: string; targetRef?: string; authorizationRef?: string };
	/** 投递发送（transport 单次调用；返回 ACK 事实）。 */
	deliver?: (run: WorkflowRun, sendKey: string) => Promise<{ ack: "delivered" | "failed" | "unconfirmed"; ackRef?: string }>;
	/** skill pin（沿用 SkillVersionStore 绑定）。 */
	pinSkill?: (chatKey: string, pin: { name: string; version: string }, workflowId: string) => Promise<void>;
	unpinSkill?: (chatKey: string, pin: { name: string; version: string }, workflowId: string) => Promise<void>;
	instance?: string;
	/** BRD-049 R2：运行终态回调（透传 WorkflowRunStore.onTerminal；宿主挂离线推送）。 */
	onRunTerminal?: (run: WorkflowRun) => void;
}

function digestOfParts(parts: unknown[]): string {
	return createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 16);
}

function shortId(): string {
	return randomUUID().slice(0, 8);
}

export class WorkflowManager {
	private readonly deps: WorkflowManagerDeps;
	private readonly runs: WorkflowRunStore;
	private readonly drafts = new Map<string, ManagedWorkflowDraft>();
	private readonly controller = new AbortController();
	/** 每次在途运行独立的 AbortController（cancel_run 只中止目标 runId，绝不损坏共享 shutdown controller）。 */
	private readonly runControllers = new Map<string, AbortController>();
	private inFlight?: Promise<void>;
	/** 试跑运行的发生键序号（同刻多试跑唯一；避免撞已认领发生被幂等拒）。 */
	private trialSeq = 0;
	private readonly now: () => number;

	constructor(deps: WorkflowManagerDeps) {
		this.deps = deps;
		this.now = deps.now ?? Date.now;
		this.runs = new WorkflowRunStore({ file: deps.stateDir ? `${deps.stateDir}/scheduled-workflows.json` : "scheduled-workflows.json", now: this.now, instance: deps.instance, onTerminal: deps.onRunTerminal });
	}

	/** 运行存储（宿主恢复/投递钩子共用同一实例与文件）。 */
	get runStore(): WorkflowRunStore {
		return this.runs;
	}

	/**
	 * BRD-049 R1：/tasks workflow 域只读概览（现读 runStore，不新增状态存储）。
	 * 范围：本 botId 的 active 任务与在途运行（claimed/running）。
	 */
	overview(): WorkflowTaskOverview {
		const doc = this.runs.load();
		const mine = (doc.managedJobs ?? []).map((raw) => raw as unknown as ManagedWorkflow)
			.filter((w) => w.botId === this.deps.botId);
		const active = mine.filter((w) => w.status === "active");
		const inflightRuns = this.runs.listRuns()
			.filter((run) => run.botId === this.deps.botId && (run.execution === "claimed" || run.execution === "running"))
			.map((run) => ({ jobId: run.jobId, runId: run.id, execution: run.execution, startedAt: run.startedAt }));
		return {
			activeCount: active.length,
			inflightRuns,
			nextRuns: active
				.map((w) => ({ jobId: w.id, nextAt: w.nextAt }))
				.sort((a, b) => a.nextAt - b.nextAt),
		};
	}

	private validateScope(scope: WorkflowManageScope, input: WorkflowManageInput): string | undefined {
		if (input.op !== "list" && input.op !== "history" && !this.deps.isAllowed(scope)) return "仅管理员可在单聊中管理定时任务。";
		return undefined;
	}

	/** 终端形态（本地无投递；scope.isTerminal 或宿主 isTerminalScope 判定）。 */
	private isTerminal(scope: WorkflowManageScope): boolean {
		return Boolean(scope.isTerminal || this.deps.isTerminalScope?.(scope));
	}

	/** 领域入口（cronjob_manage 等价）。返回 Markdown 回执文本。 */
	async manage(scope: WorkflowManageScope, input: WorkflowManageInput): Promise<string> {
		const denied = this.validateScope(scope, input);
		if (denied) return `${ICON.deny} ${denied}`;
		switch (input.op) {
			case "create": return this.create(scope, input);
			case "list": return this.list(scope);
			case "get": return this.get(scope, input.workflowId);
			case "update": return this.update(scope, input);
			case "trial": return this.trial(scope, input);
			case "request_enable": return this.requestEnable(scope, input);
			case "pause": return this.setPaused(scope, input, true);
			case "resume": return this.setPaused(scope, input, false);
			case "remove": return this.remove(scope, input);
			case "cancel_draft": return this.cancelDraft(scope, input);
			case "cancel_run": return this.cancelRun(scope, input);
			case "history": return this.history(scope, input);
			case "request_retry": return this.requestRetry(scope, input);
		}
		// default：未知 op 落空时曾隐式返回 undefined——host-tools 组装 {type:"text",text:undefined}
		// 序列化丢 text 键，损坏 toolResult 落会话 JSONL，SDK 恢复历史抛 undefined.length 后
		// 该会话每轮秒败（2026-12-21 实发，模型传了 "create-draft" 而非 "create"）。fail-closed
		// 兜底回执 + 显式提示合法 op 集。
		return `参数无效：未知 op（${String((input as { op?: unknown }).op)}）。合法值：create/list/get/update/trial/request_enable/pause/resume/remove/cancel_draft/cancel_run/history/request_retry。`;
	}

	private pruneDrafts(): void {
		const now = this.now();
		for (const [id, draft] of this.drafts) {
			if (draft.expires <= now) this.drafts.delete(id);
		}
	}

	private activeWorkflows(scope: WorkflowManageScope): ManagedWorkflow[] {
		// SAFETY: managedJobs 仅由本模块 saveWorkflows 以 ManagedWorkflow 形态写入；读取侧逐一过滤。
		return (this.runs.load().managedJobs ?? [])
			.map((raw) => raw as unknown as ManagedWorkflow)
			.filter((job) => job.botId === scope.botId && job.owner === scope.owner);
	}

	private saveWorkflows(workflows: ManagedWorkflow[]): boolean {
		const result = this.runs.mutate<Record<string, never>>((doc) => {
			// SAFETY: managedJobs 的元素形状由本模块独占（ManagedWorkflow 的 JSON 投影）。
			doc.managedJobs = workflows as unknown as Array<Record<string, unknown>>;
			return { doc, value: {} };
		});
		return result.write?.kind === "committed";
	}

	private digestOfDraft(input: { request: ManagedWorkflowDraft["request"]; prompt: string; checks?: ResultCheck[]; timezone: string; executionScope: string; target: WorkflowTarget; skillPin?: { name: string; version: string } }): string {
		return digestOfParts([input.request, input.prompt.trim(), input.checks ?? [], input.timezone, input.executionScope, input.target, input.skillPin ?? null]);
	}

	private create(scope: WorkflowManageScope, input: Extract<WorkflowManageInput, { op: "create" }>): string {
		if (this.isTerminal(scope) && (input.target ?? "original_dm") === "original_dm") {
			// 终端本地试跑无外部推送：本地草稿目标固定 local_stdout。
			input = { ...input, target: "local_stdout" };
		}
		const request = parseScheduleRequest(input.schedule);
		if (!request) return `${ICON.warn} 无法识别频率/时间，请用「每天7点…」「每周一9点…」「每隔30分钟…」等描述。`;
		const prompt = input.prompt.trim();
		if (!prompt || prompt.length > MAX_WORKFLOW_TEXT) return `${ICON.warn} 任务内容需 1~${MAX_WORKFLOW_TEXT} 字。`;
		let checks: ResultCheck[] | undefined;
		try {
			checks = input.checks === undefined ? undefined : validateResultChecks(input.checks);
		} catch (err) {
			return `${ICON.warn} 验收规则无效：${readableError(err)}`;
		}
		const timezone = input.timezone ?? this.deps.timezone;
		try {
			new Intl.DateTimeFormat("en", { timeZone: timezone });
		} catch {
			return `${ICON.warn} 时区无效：${timezone}`;
		}
		this.pruneDrafts();
		if (this.drafts.size >= MAX_WORKFLOWS) return `${ICON.queue} 草稿数已达上限（${MAX_WORKFLOWS}）。`;
		const mine = this.activeWorkflows(scope);
		const replacing = input.replaceWorkflowId ? mine.find((job) => job.id === input.replaceWorkflowId) : undefined;
		if (input.replaceWorkflowId && !replacing) return `${ICON.info} 未找到要替换的定时任务。`;
		if (!replacing && mine.length >= MAX_WORKFLOWS) return `${ICON.warn} 已达到 ${MAX_WORKFLOWS} 个定时任务上限。`;
		const target = input.target ?? "original_dm";
		const executionScope = input.executionScope ?? (checks?.length ? "fetch_or_text" : "text_only");
		const digest = this.digestOfDraft({ request, prompt, checks, timezone, executionScope, target });
		const draft: ManagedWorkflowDraft = {
			id: shortId(),
			owner: scope.owner,
			botId: scope.botId,
			revision: shortId(),
			digest,
			request,
			prompt,
			checks,
			timezone,
			executionScope,
			target,
			createdAt: this.now(),
			expires: this.now() + DRAFT_TTL_MS,
			tested: false,
			...(replacing ? { replacementOf: replacing.id, baseRevision: replacing.revision } : {}),
		};
		this.drafts.set(draft.id, draft);
		const label = describeSchedule(request, timezone);
		return `${ICON.job} 定时任务草稿 ${draft.id}（修订 ${draft.revision}）\n频率：${label}\n任务：${prompt}\n目标：${target === "original_dm" ? "原单聊" : "本地输出"}\n\n发送试跑后确认启用；模型侧可调用 trial / request_enable。`;
	}

	private list(scope: WorkflowManageScope): string {
		this.pruneDrafts();
		const mine = this.activeWorkflows(scope);
		const drafts = [...this.drafts.values()].filter((draft) => draft.owner === scope.owner && draft.botId === scope.botId);
		const lines = mine.map((job) => `- ${job.id} · ${describeSchedule(job.request, job.timezone)} · ${job.status === "paused" ? "已暂停" : "启用中"} · 下次 ${new Intl.DateTimeFormat("zh-CN", { timeZone: job.timezone, dateStyle: "short", timeStyle: "short" }).format(job.nextAt)} · ${job.prompt.slice(0, 60)}`);
		const draftLines = drafts.map((draft) => `- 草稿 ${draft.id}（修订 ${draft.revision}${draft.tested ? " · 已试跑" : ""}）· ${draft.prompt.slice(0, 60)}`);
		if (!lines.length && !draftLines.length) return `${ICON.info} 当前没有定时任务。`;
		return `${ICON.job} 定时任务\n${[...lines, ...draftLines].join("\n")}`;
	}

	private get(scope: WorkflowManageScope, workflowId: string): string {
		const job = this.activeWorkflows(scope).find((candidate) => candidate.id === workflowId);
		if (!job) return `${ICON.info} 未找到该定时任务。`;
		return `${ICON.job} ${job.id}（修订 ${job.revision}）\n${describeSchedule(job.request, job.timezone)}\n任务：${job.prompt}\n状态：${job.status}\n下次：${new Intl.DateTimeFormat("zh-CN", { timeZone: job.timezone, dateStyle: "short", timeStyle: "short" }).format(job.nextAt)}`;
	}

	private update(scope: WorkflowManageScope, input: Extract<WorkflowManageInput, { op: "update" }>): string {
		this.pruneDrafts();
		const existing = this.drafts.get(input.workflowId) ?? [...this.drafts.values()].find((draft) => draft.id === input.workflowId);
		const draft = existing && existing.owner === scope.owner && existing.botId === scope.botId ? existing : undefined;
		if (!draft) return `${ICON.info} 请先创建草稿（create）。`;
		if (draft.revision !== input.expectedRevision) return `${ICON.warn} 修订已变化（当前 ${draft.revision}），请重新读取后再修改。`;
		const nextRequest = input.patch.request ?? draft.request;
		if (!isValidScheduleRequest(nextRequest)) {
			return `${ICON.warn} 调度频率/时间配置无效。`;
		}
		const nextPrompt = (input.patch.prompt ?? draft.prompt).trim();
		if (!nextPrompt || nextPrompt.length > MAX_WORKFLOW_TEXT) {
			return `${ICON.warn} 任务内容需 1~${MAX_WORKFLOW_TEXT} 字。`;
		}
		let nextChecks = draft.checks;
		if (input.patch.checks !== undefined) {
			try {
				nextChecks = validateResultChecks(input.patch.checks);
			} catch (err) {
				return `${ICON.warn} 验收规则无效：${readableError(err)}`;
			}
		}
		const nextTimezone = input.patch.timezone ?? draft.timezone;
		try {
			new Intl.DateTimeFormat("en", { timeZone: nextTimezone });
		} catch {
			return `${ICON.warn} 时区无效：${nextTimezone}`;
		}
		const nextExecutionScope = input.patch.executionScope ?? draft.executionScope;
		if (nextExecutionScope !== "text_only" && nextExecutionScope !== "fetch_or_text") {
			return `${ICON.warn} 执行范围无效：${String(nextExecutionScope)}`;
		}
		let nextTarget = input.patch.target ?? draft.target;
		if (nextTarget !== "original_dm" && nextTarget !== "local_stdout") {
			return `${ICON.warn} 投递目标无效：${String(nextTarget)}`;
		}
		if (this.isTerminal(scope) && nextTarget === "original_dm") nextTarget = "local_stdout";
		const merged = {
			request: nextRequest,
			prompt: nextPrompt,
			checks: nextChecks,
			timezone: nextTimezone,
			executionScope: nextExecutionScope,
			target: nextTarget,
		};
		const digest = this.digestOfDraft(merged);
		const keyChanged = digest !== draft.digest;
		// 关键字段变更：新修订 + 清除旧试跑/确认（enable 失效）。
		this.drafts.set(draft.id, { ...draft, ...merged, digest, revision: keyChanged ? shortId() : draft.revision, tested: keyChanged ? false : draft.tested, trialRunId: keyChanged ? undefined : draft.trialRunId, expires: this.now() + DRAFT_TTL_MS });
		const updated = this.drafts.get(draft.id)!;
		return keyChanged
			? `${ICON.ok} 已更新草稿（修订 ${updated.revision}）；关键字段已变化，需重新试跑后再启用。`
			: `${ICON.ok} 已更新草稿（修订 ${updated.revision}）。`;
	}

	/** 试跑：trial 运行记录绑定修订；复用注入的只读 runner；终端 local_stdout 不推送。 */
	private async trial(scope: WorkflowManageScope, input: Extract<WorkflowManageInput, { op: "trial" }>): Promise<string> {
		this.pruneDrafts();
		const draft = [...this.drafts.values()].find((candidate) => candidate.id === input.draftId && candidate.owner === scope.owner && candidate.botId === scope.botId);
		if (!draft) return `${ICON.info} 未找到该草稿（可能已过期，请重新创建）。`;
		if (draft.revision !== input.revision) return `${ICON.warn} 修订不匹配（当前 ${draft.revision}）。`;
		if (this.inFlight) return `${ICON.queue} 有工作流正在执行，请稍后再试跑。`;
		draft.tested = false;
		draft.trialRunId = undefined;
		// 记录 trial 运行（RunStore；phase=trial → 投递 not_applicable）。发生键按序号唯一。
		const claim = this.runs.claimOccurrence({ jobId: draft.id, owner: scope.owner, botId: scope.botId, revision: draft.revision, occurrence: this.now() + this.trialSeq++, nextAt: this.now(), phase: "trial", targetRef: draft.target === "original_dm" ? `dm:${scope.owner}` : "local_stdout" });
		if (!claim.committed || !claim.run) return `${ICON.warn} 试跑记录无法持久化，请稍后重试。`;
		const run = claim.run;
		if (!this.runs.setExecution(run.id, "running").committed) return `${ICON.warn} 试跑状态无法保存，未开始执行。`;
		const runCtrl = new AbortController();
		this.runControllers.set(run.id, runCtrl);
		const work = (async () => {
			try {
				const signal = AbortSignal.any([this.controller.signal, runCtrl.signal]);
				signal.throwIfAborted();
				const result = await this.deps.run(draft.prompt, signal, {
					id: draft.id,
					chatKey: scope.chatKey,
					phase: "trial",
					checks: draft.checks,
					publicRead: draft.executionScope === "fetch_or_text",
					revision: draft.revision,
					setRunId: () => {},
				});
				// 试跑执行成功、记录落盘后绑定该修订的唯一成功试跑。
				const settle = this.runs.settleRunWithDelivery({ runId: run.id, execution: "succeeded", summary: result.slice(0, 200) });
				if (!settle.committed) throw new Error("试跑结果落盘失败，本次试跑不作数。");
				draft.tested = true;
				draft.trialRunId = run.id;
				draft.expires = this.now() + DRAFT_TTL_MS;
				const reply = draft.target === "original_dm"
					? `${ICON.job} 试跑成功（运行 ${run.id.slice(0, 8)}）\n\n${result}\n\n请申请启用确认，在原单聊按审批卡上的 ID 批准。`
					: `${ICON.job} 本地试跑成功（运行 ${run.id.slice(0, 8)}，无外部推送）\n\n${result}`;
				await this.deps.notify(scope.owner, reply, draft.target).catch((err) => log.warn("[workflow] trial receipt delivery failed", err));
			} catch (error) {
				const message = readableError(error).slice(0, 200);
				this.runs.settleRunWithDelivery({ runId: run.id, execution: "failed", summary: message, failureFacts: { exitConfirmed: true, effects: "none", messageSubmitted: "no" }, retryable: false, retryReason: "trial_failure" });
				await this.deps.notify(scope.owner, `${ICON.warn} 试跑失败：${message}`, draft.target).catch(() => {});
			} finally {
				this.runControllers.delete(run.id);
				this.inFlight = undefined;
			}
		})();
		this.inFlight = work;
		return `${ICON.job} 试跑中（运行 ${run.id.slice(0, 8)}，绑定修订 ${draft.revision}），完成后回报结果。`;
	}

	/** request_enable：模型返回候选 + 一次性确认；未通过试跑无法启用。 */
	private async requestEnable(scope: WorkflowManageScope, input: Extract<WorkflowManageInput, { op: "request_enable" }>): Promise<string> {
		this.pruneDrafts();
		const draft = [...this.drafts.values()].find((candidate) => candidate.id === input.draftId && candidate.owner === scope.owner && candidate.botId === scope.botId);
		if (!draft) return `${ICON.info} 未找到该草稿。`;
		if (draft.revision !== input.revision) return `${ICON.warn} 修订不匹配（当前 ${draft.revision}）。`;
		if (!draft.tested || draft.trialRunId !== input.trialRunId) {
			return `${ICON.warn} 该修订没有通过试跑（或试跑运行不匹配），无法申请启用；请先试跑。`;
		}
		if (this.isTerminal(scope)) {
			// 终端模型无人审通道：需人审启用动作拒绝且无生效任务（执行数 0）。
			return `${ICON.deny} 启用需要人工确认：终端本机任务请由运营者使用 minipibot setup job 管理。`;
		}
		if (!this.deps.requestEnableApproval) return `${ICON.warn} 当前会话无法提交启用确认。`;
		const approve = async (): Promise<string> => {
			this.pruneDrafts();
			const current = this.drafts.get(input.draftId);
			if (!this.deps.isAllowed(scope) || current?.owner !== scope.owner || current.botId !== scope.botId
				|| current.revision !== input.revision || current.trialRunId !== input.trialRunId) {
				return `${ICON.warn} 草稿、试跑或启用权限已变化，请重新申请确认。`;
			}
			return this.enableDraft(current);
		};
		return this.deps.requestEnableApproval({ draftId: draft.id, revision: draft.revision, trialRunId: input.trialRunId, scope, approve });
	}

	/** 宿主确认后的启用：同修订/试跑键检查 + 从当前时间算下次。 */
	private enableDraft(draft: ManagedWorkflowDraft): string {
		if (!draft.tested || !draft.trialRunId) return `${ICON.warn} 该草稿未通过试跑，无法启用。`;
		// SAFETY: managedJobs 仅由本模块写入（ManagedWorkflow JSON 投影）；读取即过滤归属。
		const workflows = (this.runs.load().managedJobs ?? []).map((raw) => raw as unknown as ManagedWorkflow);
		const original = workflows.find((job) => job.id === draft.replacementOf && job.owner === draft.owner && job.botId === draft.botId);
		if (draft.replacementOf && !original) return `${ICON.info} 原定时任务已经移除。`;
		if (workflows.length >= MAX_WORKFLOWS && !original) return `${ICON.warn} 已达到 ${MAX_WORKFLOWS} 个定时任务上限。`;
		const nextAt = nextWorkflowRun(draft.request, this.now(), draft.timezone);
		const job: ManagedWorkflow = {
			id: draft.id,
			owner: draft.owner,
			botId: draft.botId,
			revision: draft.revision,
			digest: draft.digest,
			request: draft.request,
			prompt: draft.prompt,
			checks: draft.checks,
			timezone: draft.timezone,
			executionScope: draft.executionScope,
			target: draft.target,
			status: "active",
			nextAt,
			trialRunId: draft.trialRunId,
		};
		const committed = this.saveWorkflows([...workflows.filter((entry) => entry !== original), job]);
		if (!committed) return `${ICON.warn} 启用授权持久化失败，未生效；请重试（任务保持旧授权运行）。`;
		this.drafts.delete(draft.id);
		const next = new Intl.DateTimeFormat("zh-CN", { timeZone: job.timezone, dateStyle: "short", timeStyle: "short" }).format(job.nextAt);
		return `${ICON.ok} 已启用任务 ${job.id}（修订 ${job.revision}）。下次运行 ${next}（${job.timezone}），结果发送到原单聊。`;
	}

	private setPaused(scope: WorkflowManageScope, input: { workflowId: string; revision: string }, paused: boolean): string {
		// SAFETY: managedJobs 仅由本模块写入（ManagedWorkflow JSON 投影）。
		const workflows = (this.runs.load().managedJobs ?? []).map((raw) => raw as unknown as ManagedWorkflow);
		const job = workflows.find((candidate) => candidate.id === input.workflowId && candidate.owner === scope.owner && candidate.botId === scope.botId);
		if (!job) return `${ICON.info} 未找到该定时任务。`;
		if (job.revision !== input.revision) return `${ICON.warn} 修订不匹配（当前 ${job.revision}）。`;
		if ((job.status === "paused") === paused) return `${ICON.info} 该任务已处于${paused ? "暂停" : "启用"}状态。`;
		const next: ManagedWorkflow = paused
			? { ...job, status: "paused" }
			: { ...job, status: "active", nextAt: nextWorkflowRun(job.request, this.now(), job.timezone) };
		const committed = this.saveWorkflows(workflows.map((entry) => (entry === job ? next : entry)));
		if (!committed) return `${ICON.warn} 状态持久化失败，未生效。`;
		return paused
			? `${ICON.ok} 已停用 ${job.id}：后续触发为 0；已开始实例可按运行 ID 取消。`
			: `${ICON.ok} 已恢复 ${job.id}：从恢复后首个未来点继续。`;
	}

	private remove(scope: WorkflowManageScope, input: Extract<WorkflowManageInput, { op: "remove" }>): string {
		// SAFETY: managedJobs 仅由本模块写入（ManagedWorkflow JSON 投影）。
		const workflows = (this.runs.load().managedJobs ?? []).map((raw) => raw as unknown as ManagedWorkflow);
		const job = workflows.find((candidate) => candidate.id === input.workflowId && candidate.owner === scope.owner && candidate.botId === scope.botId);
		if (!job) return `${ICON.info} 未找到该定时任务。`;
		if (job.revision !== input.revision) return `${ICON.warn} 修订不匹配（当前 ${job.revision}）。`;
		const committed = this.saveWorkflows(workflows.filter((entry) => entry !== job));
		if (!committed) return `${ICON.warn} 移除持久化失败，未生效。`;
		// 抑制其在途结果的新推送 + 未认领投递结算 not_sent。
		this.runs.settleNotSentForJob(job.id, "workflow_removed");
		if (job.skillPin) void this.deps.unpinSkill?.(scope.chatKey, job.skillPin, job.id);
		return `${ICON.ok} 已移除 ${job.id}（未来触发停止；近期历史保留 3 天）。`;
	}

	private cancelDraft(scope: WorkflowManageScope, input: Extract<WorkflowManageInput, { op: "cancel_draft" }>): string {
		this.pruneDrafts();
		const draft = [...this.drafts.values()].find((candidate) => candidate.id === input.draftId && candidate.owner === scope.owner && candidate.botId === scope.botId);
		if (!draft) return `${ICON.info} 未找到该草稿。`;
		if (draft.revision !== input.revision) return `${ICON.warn} 修订不匹配（当前 ${draft.revision}）。`;
		this.drafts.delete(draft.id);
		// 草稿试跑的取消：丢弃草稿 + 关闭其待确认（正式任务与在途实例不动）。
		return `${ICON.ok} 已取消草稿 ${draft.id}（该草稿无法再启用；已启用任务按原计划继续）。`;
	}

	private async cancelRun(scope: WorkflowManageScope, input: Extract<WorkflowManageInput, { op: "cancel_run" }>): Promise<string> {
		const run = this.runs.getRun(input.runId);
		if (!run || run.owner !== scope.owner || run.botId !== scope.botId) return `${ICON.info} 未找到该运行。`;
		if (!run.execution || ["succeeded", "failed", "cancelled", "timed_out", "unknown"].includes(run.execution)) {
			return `${ICON.info} 该运行已结束（${run.execution}），无需取消。`;
		}
		// 仅中止目标运行专属 controller（绝不触发共享 shutdown controller，避免瘫痪后续全部工作流）。
		this.runControllers.get(input.runId)?.abort();
		const settle = this.runs.setExecution(input.runId, "cancelled", { finish: true, summary: "用户取消" });
		if (!settle.committed) return `${ICON.warn} 取消持久化失败（运行可能已结束）。`;
		// 指定运行取消：下一次计划仍有效（只结算本实例）。
		return `${ICON.ok} 已取消运行 ${input.runId.slice(0, 8)}；该任务的下一次计划不受影响。`;
	}

	private history(scope: WorkflowManageScope, input: Extract<WorkflowManageInput, { op: "history" }>): string {
		const runs = this.runs.listRuns({ jobId: input.workflowId, runId: input.runId })
			.filter((run) => run.owner === scope.owner && run.botId === scope.botId)
			.slice(-20);
		if (!runs.length) return `${ICON.info} 没有运行记录。`;
		const lines = runs.map((run) => {
			const execution = run.execution === "unknown" ? "待核实" : run.execution;
			const delivery = run.delivery.state === "not_applicable" ? "（无投递）" : `投递 ${run.delivery.state}${run.delivery.attempt !== "none" ? `/attempt=${run.delivery.attempt}` : ""}`;
			return `- ${run.id.slice(0, 8)} · ${run.phase} · ${execution}${run.executionReason ? `（${run.executionReason}）` : ""} · ${delivery}${run.delivery.reasonCode ? ` · ${run.delivery.reasonCode}` : ""}`;
		});
		return `${ICON.job} 运行历史\n${lines.join("\n")}`;
	}

	/** 手动重试（RQ-02）：准入判定在 RunStore.requestRetry；确认后执行恰 1 次。 */
	private async requestRetry(scope: WorkflowManageScope, input: Extract<WorkflowManageInput, { op: "request_retry" }>): Promise<string> {
		if (this.inFlight) return `${ICON.queue} 有工作流正在执行，请稍后再试。`;
		const failed = this.runs.getRun(input.runId);
		if (!failed || failed.owner !== scope.owner || failed.botId !== scope.botId) return `${ICON.info} 未找到该运行。`;
		// 重试按当前有效修订与原授权目标执行：工作流已移除/修订失效则拒绝。
		const job = this.activeWorkflows(scope).find((candidate) => candidate.id === failed.jobId);
		if (!job) return `${ICON.warn} 该运行所属定时任务已不存在或修订失效，无法重试。`;
		const outcome = this.runs.requestRetry({ failedRunId: input.runId, owner: scope.owner, botId: scope.botId, revision: job.revision });
		if (!outcome.ok) {
			const reasonText: Record<string, string> = {
				not_found: "运行不存在",
				not_failed: "该运行不是确定失败状态",
				not_retryable: "该失败不满足安全重试条件（有部分副作用或证据不足）",
				delivery_pending: "该运行存在待送/已送/未确认的主动回执，禁止重试",
				already_retried: "该失败已被重试过（重复确认不新增执行）",
				storage_failed: "重试授权持久化失败，未创建新运行",
				busy: "存储忙，请稍后重试",
			};
			return `${ICON.warn} 无法重试：${reasonText[outcome.reason ?? ""] ?? outcome.reason}`;
		}
		const run = outcome.run!;
		// 执行恰 1 次（受 inFlight 串行保护，并通过 deliverRun 统一走投递状态机防重复投递）。
		if (!this.runs.setExecution(run.id, "running").committed) return `${ICON.warn} 重试状态无法保存，未开始执行。`;
		const runCtrl = new AbortController();
		this.runControllers.set(run.id, runCtrl);
		let reply = `${ICON.ok} 已创建关联重试运行 ${run.id.slice(0, 8)}（原运行 ${failed.id.slice(0, 8)}）并执行 1 次；重复确认不新增执行。`;
		const work = (async () => {
			try {
				const signal = AbortSignal.any([this.controller.signal, runCtrl.signal]);
				const result = await this.deps.run(job.prompt, signal, {
					id: job.id,
					chatKey: scope.chatKey,
					phase: "retry",
					checks: job.checks,
					publicRead: job.executionScope === "fetch_or_text",
					revision: job.revision,
					setRunId: () => {},
				});
				const settle = this.runs.settleRunWithDelivery({
					runId: run.id,
					execution: "succeeded",
					summary: result.slice(0, 500),
					targetRef: job.target === "original_dm" ? `dm:${scope.owner}` : undefined,
					authorizationRef: job.target === "original_dm" ? "original_dm" : undefined,
				});
				if (job.target === "original_dm" && settle.committed) {
					await this.deliverRun(run.id, scope);
				} else if (job.target === "local_stdout" && settle.committed) {
					await this.deps.notify(scope.owner, `${ICON.job} 本地重试成功\n\n${result}`, job.target);
				}
			} catch (error) {
				const message = readableError(error).slice(0, 200);
				this.runs.settleRunWithDelivery({ runId: run.id, execution: "failed", summary: message, failureFacts: { exitConfirmed: true, effects: "unknown", messageSubmitted: "unknown" }, retryable: false, retryReason: "retry_failure_unverified" });
				reply = `${ICON.warn} 重试执行失败：${message}`;
			} finally {
				this.runControllers.delete(run.id);
				this.inFlight = undefined;
			}
		})();
		this.inFlight = work;
		await work;
		return reply;
	}

	/**
	 * 定时触发（宿主 sweeper 调用）：到期任务认领 → 执行 → 结算 + 投递。
	 * 同发生键最多执行一次；5 分钟补跑窗口沿原语义；暂停任务不触发。
	 */
	async tick(): Promise<void> {
		if (this.controller.signal.aborted || this.inFlight) return;
		this.runs.pruneRuns();
		const now = this.now();
		// SAFETY: managedJobs 仅由本模块写入（ManagedWorkflow JSON 投影）；到期过滤在宿主权威状态上。
		const workflows = (this.runs.load().managedJobs ?? []).map((raw) => raw as unknown as ManagedWorkflow);
		const due = workflows.filter((job) => job.botId === this.deps.botId && job.status === "active" && job.nextAt <= now);
		if (!due.length) return;
		const work = (async () => {
			for (const job of due) {
				if (this.controller.signal.aborted) return;
				// 授权复查（撤权后不认领、不执行）。
				const scope: WorkflowManageScope = { owner: job.owner, botId: job.botId, chatKey: `${job.botId}:u:${job.owner}` };
				if (!this.deps.isAllowed(scope)) continue;
				const { occurrence, nextAt } = advanceManaged(job, now);
				const claim = this.runs.claimOccurrence({
					jobId: job.id,
					owner: job.owner,
					botId: job.botId,
					revision: job.revision,
					occurrence,
					nextAt,
					targetRef: job.target === "original_dm" ? `dm:${job.owner}` : "local_stdout",
					managed: { expectedNextAt: job.nextAt, skip: occurrence > now || now - occurrence >= CATCHUP_GRACE_MS },
				});
				if (claim.committed && claim.run) await this.executeRun(claim.run, scope, job);
			}
		})();
		this.inFlight = work.finally(() => {
			this.inFlight = undefined;
		});
		await this.inFlight;
	}

	/** 单次运行执行 + 结算 + 投递（trial/正式/重试共用；§4.8 执行段）。 */
	async executeRun(run: WorkflowRun, scope: WorkflowManageScope, job: Pick<ManagedWorkflow, "prompt" | "checks" | "executionScope" | "target" | "timezone">): Promise<void> {
		if (!this.runs.setExecution(run.id, "running").committed) return;
		const runCtrl = new AbortController();
		this.runControllers.set(run.id, runCtrl);
		const signal = AbortSignal.any([this.controller.signal, runCtrl.signal]);
		try {
			signal.throwIfAborted();
			const result = await this.deps.run(job.prompt, signal, {
				id: run.jobId,
				chatKey: scope.chatKey,
				phase: run.phase === "trial" ? "trial" : "scheduled",
				checks: job.checks,
				publicRead: job.executionScope === "fetch_or_text",
				revision: run.revision,
				setRunId: () => {},
			});
			const delivery = run.phase === "trial" ? { state: "not_applicable" as const, attempt: "none" as const }
				: job.target === "original_dm" ? { state: "pending" as const, attempt: "none" as const, targetRef: `dm:${scope.owner}`, authorizationRef: "original_dm" }
					: { state: "not_applicable" as const, attempt: "none" as const };
			const settle = this.runs.settleRunWithDelivery({ runId: run.id, execution: "succeeded", summary: result.slice(0, 500), targetRef: delivery.targetRef, authorizationRef: delivery.authorizationRef });
			if (delivery.state === "pending" && settle.committed) {
				await this.deliverRun(run.id, scope);
			} else if (delivery.state === "pending") {
				// 结算失败：投递保留 pending（恢复路径按资格重查）。
				log.warn("[workflow] settle persist failed; delivery stays pending", { runId: run.id });
			}
			if (run.phase !== "trial" && job.target !== "original_dm") {
				// local_stdout：宿主本地输出回执（终端）。
				await this.deps.notify(scope.owner, `${ICON.job} 定时任务 ${run.jobId} 执行完成\n\n${result}`, job.target);
			}
		} catch (error) {
			if (signal.aborted) {
				this.runs.setExecution(run.id, "cancelled", { finish: true, summary: "已取消" });
				return;
			}
			const message = readableError(error).slice(0, 300);
			// 确定失败事实（RQ-02）：受控数据源失败且执行确认退出才可重试；网络/进程未知按待核实。
			const retryable = false;
			const settle = this.runs.settleRunWithDelivery({
				runId: run.id,
				execution: "failed",
				summary: message,
				targetRef: job.target === "original_dm" ? `dm:${scope.owner}` : undefined,
				authorizationRef: job.target === "original_dm" ? "original_dm" : undefined,
				failureFacts: { exitConfirmed: true, effects: "unknown", messageSubmitted: "unknown" },
				retryable,
				retryReason: "effects_unverified",
			});
			if (job.target === "original_dm" && settle.committed) {
				await this.deliverRun(run.id, scope);
			}
		} finally {
			this.runControllers.delete(run.id);
		}
	}

	/**
	 * 投递（§4.8 投递段）：guard 复查 → CAS pending→sending → 传输一次 → ACK 终态。
	 * 完成时投递与恢复投递共用本路径；一次最多一个 transport 调用在途。
	 */
	async deliverRun(runId: string, scope: WorkflowManageScope): Promise<{ state?: string } | undefined> {
		const claim = this.runs.beginDelivery(runId, () => {
			const run = this.runs.getRun(runId);
			if (run?.owner !== scope.owner || run.botId !== scope.botId || run.botId !== this.deps.botId
				|| run.delivery.targetRef !== `dm:${scope.owner}` || run.delivery.authorizationRef !== "original_dm") {
				return { ok: false, reasonCode: "delivery_not_authorized" };
			}
			return this.deps.deliveryGuard?.(run) ?? { ok: true };
		});
		if (claim.sendKey) {
			const run = this.runs.getRun(runId)!;
			if (!this.deps.deliver) {
				// 无投递通道（终端本地）：结算 not_applicable（非传输回执，attempt=none）。
				this.runs.settleDelivery(runId, { state: "not_applicable", attempt: "none" });
				return { state: "not_applicable" };
			}
			try {
				const ack = await this.deps.deliver(run, claim.sendKey);
				this.runs.settleDelivery(runId, { state: ack.ack, attempt: "sent", ackRef: ack.ackRef });
				return { state: ack.ack };
			} catch (error) {
				// 发出后异常/超时/无有效 ACK → unconfirmed（不自动重发）。
				log.warn("[workflow] delivery transport error:", (error as Error).message);
				this.runs.settleDelivery(runId, { state: "unconfirmed", attempt: "sent", reasonCode: "transport_error" });
				return { state: "unconfirmed" };
			}
		}
		if (claim.denied) return { state: "not_sent" };
		if (claim.storageFailed || claim.busy || claim.notClaimable) return undefined;
		return undefined;
	}

	/**
	 * 首次投递恢复（§4.8）：pending 且执行已终态的候选按资格重查后投递。
	 * 完成时的投递与恢复共用 deliverRun 同一条串行路径；通道未就绪时保留 pending。
	 */
	async deliverPendingAll(): Promise<void> {
		const candidates = this.runs.pendingDeliveries().filter((run) => run.botId === this.deps.botId);
		for (const run of candidates) {
			if (this.controller.signal.aborted) return;
			const scope: WorkflowManageScope = { owner: run.owner, botId: run.botId, chatKey: `${run.botId}:u:${run.owner}` };
			if (!this.deps.isAllowed(scope)) {
				this.runs.settleNotSentForJob(run.jobId, "owner_not_admin");
				continue;
			}
			const job = this.activeWorkflows(scope).find((candidate) => candidate.id === run.jobId);
			if (run.phase === "scheduled" && (!job || job.status !== "active")) {
				this.runs.settleNotSentForJob(run.jobId, "workflow_inactive");
				continue;
			}
			await this.deliverRun(run.id, scope);
		}
	}

	async waitForIdle(): Promise<void> {
		await this.inFlight;
	}

	async close(): Promise<void> {
		this.controller.abort();
		await this.waitForIdle();
	}

	/** 草稿导出（测试/诊断）。 */
	draftFor(owner: string, draftId: string): ManagedWorkflowDraft | undefined {
		this.pruneDrafts();
		return [...this.drafts.values()].find((draft) => draft.id === draftId && draft.owner === owner);
	}
}

export function describeSchedule(schedule: ManagedWorkflowDraft["request"], timezone: string): string {
	if (schedule.kind === "interval") return `每 ${Math.round(schedule.intervalMs / MINUTE)} 分钟`;
	const time = [schedule.hour, schedule.minute].map((n) => String(n).padStart(2, "0")).join(":");
	return `${schedule.kind === "daily" ? "每天" : `每周${"日一二三四五六"[schedule.weekday]}`} ${time}（${timezone}）`;
}

/** 下次触发推进（间隔沿 advanceJob 语义；非间隔取时区首个未来点）。 */
function advanceManaged(job: ManagedWorkflow, now: number): { occurrence: number; nextAt: number } {
	if (job.request.kind === "interval") {
		const occurrence = job.nextAt + Math.floor((now - job.nextAt) / job.request.intervalMs) * job.request.intervalMs;
		return { occurrence, nextAt: occurrence + job.request.intervalMs };
	}
	const occurrence = nextWorkflowRun(job.request, Math.max(job.nextAt - 1, now - CATCHUP_GRACE_MS), job.timezone);
	return { occurrence, nextAt: occurrence <= now ? nextWorkflowRun(job.request, now, job.timezone) : occurrence };
}

/** 校验调度结构（供 update() 复查，防非法 intervalMs/hour/minute/weekday）。 */
function isValidScheduleRequest(req: unknown): req is ManagedWorkflowDraft["request"] {
	if (!req || typeof req !== "object") return false;
	const r = req as Record<string, unknown>;
	if (r.kind === "interval") {
		return typeof r.intervalMs === "number" && Number.isFinite(r.intervalMs) && r.intervalMs >= 10 * MINUTE && r.intervalMs <= 30 * DAY;
	}
	if (r.kind === "daily") {
		return typeof r.hour === "number" && Number.isInteger(r.hour) && r.hour >= 0 && r.hour <= 23
			&& typeof r.minute === "number" && Number.isInteger(r.minute) && r.minute >= 0 && r.minute <= 59;
	}
	if (r.kind === "weekly") {
		return typeof r.weekday === "number" && Number.isInteger(r.weekday) && r.weekday >= 0 && r.weekday <= 6
			&& typeof r.hour === "number" && Number.isInteger(r.hour) && r.hour >= 0 && r.hour <= 23
			&& typeof r.minute === "number" && Number.isInteger(r.minute) && r.minute >= 0 && r.minute <= 59;
	}
	return false;
}

export { DAY };
