/**
 * BRD-040 R1 + R6：`/code` 编码任务实时在途注册表（ActiveCodingTracker）与按需心跳/静默监控（CodingTaskWatcher）。
 *
 * 设计约束：
 * - 单进程轻量内存 Map，零外部依赖、零高频磁盘写。
 * - 零空转开销：Watcher 仅在 `tracker.activeCount() > 0` 时启动单个 timer，清空即 `clearInterval`。
 * - 权限隔离：`listByChat` / `get` / `abort` 严格绑定 `chatKey`（跨主体零泄漏）。
 * - 脱敏：`currentAction` / `waitReason` 写入与渲染统一经 `redactText`。
 * - 符号合规：全部图标取自 `src/chat/ui.ts`。
 */
import { log } from "../infra/logger.ts";
import { redactText } from "../infra/redact.ts";
import { channelTag, ICON, STATE } from "./ui.ts";

export type CodingPhase =
	| "starting"
	| "running"
	| "verifying"
	| "fixing"
	| "reviewing"
	| "waiting_approval"
	| "waiting_clarify"
	| "settling";

export interface ActiveCodingTask {
	taskId: string;
	chatKey: string;
	owner: string;
	workspaceRoot: string;
	engine: string;
	spec?: boolean;
	phase: CodingPhase;
	startedAt: number;
	lastEventAt: number;
	phaseChangedAt: number;
	toolCount: number;
	turnCount: number;
	fixRound?: number;
	maxFixAttempts?: number;
	currentAction?: string;
	waitReason?: string;
	/** 最近一次非等待态静默告警对应的 lastEventAt（事件推进即复位）。 */
	stallNotifiedAt?: number;
	/** 后台模式标记（--bg）。 */
	background?: boolean;
	aborted?: boolean;
	/** 宿主内部中止句柄（绝不序列化暴露）。 */
	abort?: () => void;
}

/** BRD-049 R1：/tasks 编码域阶段标签（export 供聚合渲染；单点避免复制）。 */
export const PHASE_LABEL: Record<CodingPhase, string> = {
	starting: "启动中",
	running: "执行中",
	verifying: "验证中",
	fixing: "定向修复中",
	reviewing: "独立评审中",
	waiting_approval: "等待审批",
	waiting_clarify: "等待澄清",
	settling: "收尾中",
};

const ACTION_MAX_CHARS = 120;

export function formatCodingElapsed(ms: number): string {
	const totalSec = Math.max(0, Math.floor(ms / 1000));
	if (totalSec < 60) return `${totalSec}秒`;
	const mins = Math.floor(totalSec / 60);
	const secs = totalSec % 60;
	if (mins < 60) return secs ? `${mins}分${secs}秒` : `${mins}分`;
	const hrs = Math.floor(mins / 60);
	return `${hrs}小时${mins % 60}分`;
}

export function tagForCodingTask(task: Pick<ActiveCodingTask, "engine" | "spec">): string {
	return task.spec ? channelTag("claude", "spec") : channelTag(task.engine);
}

function isWaitingPhase(phase: CodingPhase): boolean {
	return phase === "waiting_approval" || phase === "waiting_clarify";
}

export class ActiveCodingTracker {
	private readonly tasks = new Map<string, ActiveCodingTask>();
	private readonly listeners = new Set<() => void>();
	private readonly now: () => number;

	constructor(opts: { now?: () => number } = {}) {
		this.now = opts.now ?? Date.now;
	}

	/** 监听任务数/状态变化（供 Watcher 实现 0→1 启动、1→0 停表）。 */
	onChange(listener: () => void): () => void {
		this.listeners.add(listener);
		return () => { this.listeners.delete(listener); };
	}

	private notify(): void {
		for (const fn of this.listeners) {
			try { fn(); } catch { /* 监听异常不反噬执行主链 */ }
		}
	}

	register(input: {
		taskId: string;
		chatKey: string;
		owner?: string;
		workspaceRoot: string;
		engine: string;
		spec?: boolean;
		background?: boolean;
		maxFixAttempts?: number;
		abort?: () => void;
	}): ActiveCodingTask {
		const ts = this.now();
		const task: ActiveCodingTask = {
			taskId: input.taskId,
			chatKey: input.chatKey,
			owner: input.owner ?? "",
			workspaceRoot: input.workspaceRoot,
			engine: input.engine,
			spec: input.spec,
			phase: "starting",
			startedAt: ts,
			lastEventAt: ts,
			phaseChangedAt: ts,
			toolCount: 0,
			turnCount: 0,
			maxFixAttempts: input.maxFixAttempts,
			background: input.background,
			abort: input.abort,
		};
		this.tasks.set(task.taskId, task);
		this.notify();
		return task;
	}

	setPhase(taskId: string, phase: CodingPhase, opts: { action?: string; fixRound?: number; waitReason?: string } = {}): void {
		const task = this.tasks.get(taskId);
		if (!task) return;
		const ts = this.now();
		task.phase = phase;
		task.phaseChangedAt = ts;
		task.lastEventAt = ts;
		task.stallNotifiedAt = undefined;
		if (opts.fixRound !== undefined) task.fixRound = opts.fixRound;
		if (opts.action !== undefined) task.currentAction = redactText(opts.action).slice(0, ACTION_MAX_CHARS);
		if (opts.waitReason !== undefined) task.waitReason = redactText(opts.waitReason).slice(0, ACTION_MAX_CHARS);
		else if (!isWaitingPhase(phase)) task.waitReason = undefined;
	}

	recordEvent(taskId: string, action?: string, kind: "tool" | "turn" | "info" = "info"): void {
		const task = this.tasks.get(taskId);
		if (!task) return;
		task.lastEventAt = this.now();
		task.stallNotifiedAt = undefined;
		if (kind === "tool") task.toolCount += 1;
		else if (kind === "turn") task.turnCount += 1;
		if (action) task.currentAction = redactText(action).slice(0, ACTION_MAX_CHARS);
	}

	end(taskId: string): void {
		if (this.tasks.delete(taskId)) this.notify();
	}

	listByChat(chatKey: string): ActiveCodingTask[] {
		return [...this.tasks.values()]
			.filter((t) => t.chatKey === chatKey)
			.sort((a, b) => a.startedAt - b.startedAt);
	}

	get(taskId: string, chatKey: string): ActiveCodingTask | undefined {
		const task = this.tasks.get(taskId);
		if (!task || task.chatKey !== chatKey) return undefined;
		return task;
	}

	listAll(): ActiveCodingTask[] {
		return [...this.tasks.values()].sort((a, b) => a.startedAt - b.startedAt);
	}

	activeCount(): number {
		return this.tasks.size;
	}

	/** 精确中止指定 taskId（严格校验 chatKey 归属；幂等防抛）。 */
	abort(taskId: string, chatKey: string): boolean {
		const task = this.get(taskId, chatKey);
		if (!task?.abort || task.aborted) return false;
		task.aborted = true;
		try { task.abort(); } catch (err) { log.warn("[coding-tracker] abort threw:", (err as Error).message); }
		return true;
	}

	/** BRD-040 R8：`/status` 精简单行摘要（按 chatKey 隔离，无在途返回 undefined 零噪音）。 */
	statusLine(chatKey?: string): string | undefined {
		const scoped = chatKey ? this.listByChat(chatKey) : this.listAll();
		if (!scoped.length) return undefined;
		const ts = this.now();
		const head = scoped[0]!;
		const elapsed = formatCodingElapsed(ts - head.startedAt);
		return `${scoped.length} 进行中（${head.taskId} ${tagForCodingTask(head)} ${PHASE_LABEL[head.phase]} ${elapsed}）`;
	}

	/** BRD-040 R2：只读快照渲染（单任务详细 / 多任务列表）。 */
	renderSnapshot(task: ActiveCodingTask, ts = this.now()): string {
		const tag = tagForCodingTask(task);
		const elapsed = formatCodingElapsed(ts - task.startedAt);
		const idleSec = Math.max(0, Math.floor((ts - task.lastEventAt) / 1000));
		const phaseText = task.phase === "fixing" && task.fixRound
			? `${PHASE_LABEL[task.phase]}（第 ${task.fixRound}${task.maxFixAttempts ? `/${task.maxFixAttempts}` : ""} 轮）`
			: PHASE_LABEL[task.phase];
		const lines = [
			`${ICON.status} ${tag} 进行中 · ${task.taskId}（已运行 ${elapsed}）`,
			`阶段：${phaseText}${task.toolCount ? ` · 工具调用 ${task.toolCount} 次` : ""}${task.background ? " · 后台模式" : ""}`,
			`最近事件：${idleSec} 秒前${task.currentAction ? ` · ${task.currentAction}` : ""}`,
		];
		if (isWaitingPhase(task.phase)) {
			lines.push(`状态：${STATE.paused} ${PHASE_LABEL[task.phase]}${task.waitReason ? `（${task.waitReason}）` : ""}，轮超时已暂停`);
		} else {
			lines.push(`状态：正常运行中（发送 /stop 或 /code cancel ${task.taskId} 可中止）`);
		}
		return lines.join("\n");
	}
}

export interface CodingWatcherHandle {
	stop(): void;
	tickNow(): Promise<void>;
	isTimerActive(): boolean;
}

/**
 * BRD-040 R6：按需心跳与长静默告警监控器。
 * - 空载零 timer：仅 `tracker.activeCount() > 0` 时启动 `setInterval`，归零即停止。
 * - 等待审批/澄清期间不触发卡死告警，仅在心跳注明暂停状态。
 */
export function startCodingWatcher(opts: {
	tracker: ActiveCodingTracker;
	push: (chatKey: string, text: string) => Promise<void>;
	pollMs?: number;
	heartbeatMs?: number;
	stallMs?: number;
	now?: () => number;
}): CodingWatcherHandle {
	const pollMs = opts.pollMs ?? 30_000;
	const heartbeatMs = opts.heartbeatMs ?? 3 * 60_000;
	const stallMs = opts.stallMs ?? 3 * 60_000;
	const now = opts.now ?? Date.now;
	let timer: ReturnType<typeof setInterval> | undefined;
	let stopped = false;
	let inFlight = false;
	const lastBeatAt = new Map<string, number>();

	const tick = async (): Promise<void> => {
		if (stopped || inFlight) return;
		inFlight = true;
		try {
		const active = opts.tracker.listAll();
		if (!active.length) {
			syncTimer();
			lastBeatAt.clear();
			return;
		}
		const ts = now();
		const liveIds = new Set(active.map((t) => t.taskId));
		for (const id of [...lastBeatAt.keys()]) {
			if (!liveIds.has(id)) lastBeatAt.delete(id);
		}
		for (const task of active) {
			// 等待审批/澄清期间免卡死告警
			if (!isWaitingPhase(task.phase)) {
				const idleMs = ts - task.lastEventAt;
				if (idleMs >= stallMs && task.stallNotifiedAt !== task.lastEventAt) {
					const alert = [
						`${ICON.warn} ${tagForCodingTask(task)} 任务静默告警 · ${task.taskId}`,
						`已连续 ${formatCodingElapsed(idleMs)} 无新事件（可能长思考 / 命令阻塞 / 网络重试）`,
						`阶段：${PHASE_LABEL[task.phase]} · 已运行 ${formatCodingElapsed(ts - task.startedAt)}`,
						`处理：发送 /code status 核对，或 /stop / /code cancel ${task.taskId} 中止`,
					].join("\n");
					try {
						await opts.push(task.chatKey, alert);
						task.stallNotifiedAt = task.lastEventAt;
						lastBeatAt.set(task.taskId, ts);
					} catch (err) { log.warn("[coding-watcher] stall push failed:", (err as Error).message); }
					continue;
				}
			}
			const prevBeat = lastBeatAt.get(task.taskId) ?? task.startedAt;
			if (ts - prevBeat >= heartbeatMs) {
				try {
					await opts.push(task.chatKey, opts.tracker.renderSnapshot(task, ts));
					lastBeatAt.set(task.taskId, ts);
				} catch (err) { log.warn("[coding-watcher] heartbeat push failed:", (err as Error).message); }
			}
		}
		} finally {
			inFlight = false;
		}
	};

	const syncTimer = (): void => {
		if (stopped) return;
		if (opts.tracker.activeCount() > 0 && !timer) {
			timer = setInterval(() => { void tick(); }, pollMs);
		} else if (opts.tracker.activeCount() === 0 && timer) {
			clearInterval(timer);
			timer = undefined;
		}
	};

	const unsubscribe = opts.tracker.onChange(syncTimer);
	syncTimer();

	return {
		stop(): void {
			stopped = true;
			unsubscribe();
			if (timer) { clearInterval(timer); timer = undefined; }
		},
		tickNow(): Promise<void> { return tick(); },
		isTimerActive(): boolean { return timer !== undefined; },
	};
}
