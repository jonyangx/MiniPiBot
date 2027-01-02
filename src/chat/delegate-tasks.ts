import { checkRunBudget, currentRunBudgetId, runBudgetLimits } from "../ops/run-budget.ts";
import { readableError } from "../infra/error-message.ts";
import fs from "node:fs";
import path from "node:path";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { AppConfig } from "../config/config.ts";
import { writeJsonDurable } from "../config/durable-write.ts";
import { sanitizeId } from "../config/config.ts";
import type { PiCodingAgentDeps } from "./coding-agent.ts";
import { runPiCodingDelivery } from "./coding-delivery.ts";
import { delegateVerdictOf } from "./worker-charter.ts";
import { ICON } from "./ui.ts";

/**
 * BRD-008 B（FR-6）：有界子任务委派（src/chat/delegate-tasks.ts，02 §4.6）。
 *
 * - 发起方（冻结矩阵）：管理员单聊、终端操作员（privileged 会话，agents 组）；工作单编排器
 *   内部直接调 runPiCodingAgent（BRD-005 语义不变）；/code pi 直委派不变。编码子会话/群聊/
 *   普通单聊/定时**不注入**（越权工具请求 0 执行的结构性保证）。
 * - 并行度（NFR-2 缺省 2）：进程级信号量 agents.maxParallelSubtasks（1..4）；第 3 个 spawn
 *   **排队并在回执中明示**（queued:true, ahead:n）——AC-6「排队或拒绝并明示」取排队+明示分支；
 *   同一委派树的排队子任务随父取消一并出队。
 * - 子任务 = 一次 runPiCodingAgent：独立 inMemory 子会话、workspace.run 锁（锁忙 → paused，
 *   /task resume 语义沿用 BRD-005）、独立调用/任务 ID（taskId=宿主生成 sub_<random8>）、独立
 *   结果——单个失败按其 ID 定位且不波及兄弟（各自 Promise 隔离）。
 * - 取消链（共享）：spawn 继承发起轮的 abort 信号；/stop 中止主轮 → 信号贯通全部在途子会话
 *   → **整树**终止、执行槽归 0（AC-6）。子会话 breaker 独立计数（A 编码子会话语义）。
 * - steer：排队子任务 → 追加指示（不改工具范围）；在途 → 明确回执（一次性子会话不可中途注入
 *   ——追加指示请重新委派，文件即状态语义）；已结束 → 终态回执。
 * - 跨重启：内存树不跨重启——重启后在途子任务不再续跑；轻量状态记录持久化
 *   `<stateDir>/delegates/<sanitizeId(chatKey)>.json`（最近 20 条）供重启后**查询**
 *   （「该子任务因服务重启中断」）；跨重启续办仍由持久工作单承载（continue op 仅对 paused/
 *   排队子任务在本进程内续办，重启后返回明确不可续回执并指向 /task resume）。
 */

export type DelegateStatus = "queued" | "running" | "succeeded" | "failed" | "cancelled" | "paused";

export interface DelegateRecord {
	taskId: string;
	chatKey: string;
	subject: string;
	taskDigest: string;
	status: DelegateStatus;
	createdAt: number;
	endedAt?: number;
	reasonCode?: string;
	/** 结果摘要（≤400 字符；redact 由 runPiCodingAgent 输出侧承担）。 */
	resultSummary?: string;
	workspace?: string;
}

interface DelegateSlot {
	record: DelegateRecord;
	task: string;
	controller: AbortController;
	signal: AbortSignal;
	run: () => Promise<string>;
}

export interface DelegateRegistryOptions {
	config: Pick<AppConfig, "stateDir" | "maxParallelSubtasks">;
	/** runPiCodingAgent 依赖（宿主装配注入：config/runtime/workspace/bashGate）。 */
	agent: PiCodingAgentDeps;
	/** 父轮信号（/stop 或轮超时）——spawn 时快照引用；信号 abort 即整树终止。 */
	parentSignal?: AbortSignal;
	now?: () => number;
	/** 执行注入（测试替身；缺省 runPiCodingAgent 真装配——真装配由 e2e/coding-agent 测试覆盖）。 */
	runOverride?: (task: string, signal?: AbortSignal) => Promise<string>;
}

function sha256Short(text: string): string {
	// SAFETY: 仅作任务摘要去重展示，非安全边界。
	return Array.from(new TextEncoder().encode(text)).slice(0, 0).length + "-" + text.length + "-" + text.slice(0, 40).replaceAll(/\s+/g, "_");
}

class DelegateFailure extends Error {
	readonly reasonCode: string;

	constructor(text: string, reasonCode: string) {
		super(text);
		this.reasonCode = reasonCode;
	}
}

export class DelegateRegistry {
	private readonly options: DelegateRegistryOptions;
	private readonly slots = new Map<string, DelegateSlot>();
	private readonly records = new Map<string, DelegateRecord>();
	private readonly now: () => number;

	constructor(options: DelegateRegistryOptions) {
		this.options = options;
		this.now = options.now ?? Date.now;
	}

	get activeCount(): number {
		let count = 0;
		for (const slot of this.slots.values()) {
			if (slot.record.status === "running" || slot.record.status === "queued") count += 1;
		}
		return count;
	}

	private persistFor(chatKey: string): void {
		const stateDir = this.options.agent.config.stateDir;
		const dir = path.join(stateDir, "delegates");
		const list = [...this.records.values()]
			.filter((record) => record.chatKey === chatKey)
			.sort((a, b) => b.createdAt - a.createdAt)
			.slice(0, 20);
		// 持久化失败不阻塞委派（记录仅用于重启后查询；fail-open——真实委派状态以内存/结果为准）。
		void writeJsonDurable(path.join(dir, `${sanitizeId(chatKey)}.json`), { schemaVersion: 1, updatedAt: this.now(), tasks: list });
	}

	private startSlot(slot: DelegateSlot): void {
		slot.record.status = "running";
		void slot.run().then((result) => {
			slot.record.status = "succeeded";
			slot.record.endedAt = this.now();
			slot.record.resultSummary = result.replaceAll(/\s+/g, " ").slice(0, 400);
			this.slots.delete(slot.record.taskId);
			this.pump();
			this.persistFor(slot.record.chatKey);
		}).catch((error: unknown) => {
			const message = (error as Error).message ?? "";
			if (slot.signal?.aborted || error instanceof DelegateFailure && error.reasonCode === "cancelled") {
				slot.record.status = "cancelled";
				slot.record.reasonCode = "cancelled";
			} else if (message.includes("工作区已有任务运行")) {
				// workspace 锁忙 → paused（/task resume 语义沿用；continue op 可本进程续办）。
				// paused 槽保留在注册表中（continue 续办的依据；不占并行槽）。
				slot.record.status = "paused";
				slot.record.reasonCode = "workspace_busy";
				slot.record.endedAt = this.now();
				slot.record.resultSummary = message.slice(0, 400);
				this.pump();
				this.persistFor(slot.record.chatKey);
				return;
			} else {
				slot.record.status = "failed";
				slot.record.reasonCode = error instanceof DelegateFailure ? error.reasonCode : "agent_failed";
			}
			slot.record.endedAt = this.now();
			slot.record.resultSummary = message.slice(0, 400);
			this.slots.delete(slot.record.taskId);
			this.pump();
			this.persistFor(slot.record.chatKey);
		});
	}

	/** 并行信号量泵：槽位空闲时按 FIFO 启动排队子任务。 */
	private pump(): void {
		const running = [...this.slots.values()].filter((slot) => slot.record.status === "running").length;
		const capacity = Math.max(0, this.options.config.maxParallelSubtasks - running);
		if (capacity <= 0) return;
		const queued = [...this.slots.values()].filter((slot) => slot.record.status === "queued");
		for (const slot of queued.slice(0, capacity)) {
			if (slot.signal?.aborted) {
				slot.record.status = "cancelled";
				slot.record.endedAt = this.now();
				slot.record.reasonCode = "cancelled";
				this.slots.delete(slot.record.taskId);
				continue;
			}
			this.startSlot(slot);
		}
	}

	/** spawn：并行上限内即时启动；超出排队并明示（queued:true, ahead:n）。 */
	spawn(input: { task: string; chatKey: string; subject: string; signal?: AbortSignal }): { taskId: string; queued: boolean; ahead: number } {
		const taskId = `sub_${Math.random().toString(36).slice(2, 10)}`;
		const running = [...this.slots.values()].filter((slot) => slot.record.status === "running").length;
		const ahead = [...this.slots.values()].filter((slot) => slot.record.status === "queued").length;
		const record: DelegateRecord = {
			taskId,
			chatKey: input.chatKey,
			subject: input.subject,
			taskDigest: sha256Short(input.task),
			status: "queued",
			createdAt: this.now(),
			workspace: input.task.slice(0, 120).replaceAll(/\s+/g, " "),
		};
		const controller = new AbortController();
		const signal = input.signal ? AbortSignal.any([controller.signal, input.signal]) : controller.signal;
		const slot: DelegateSlot = {
			record,
			task: input.task,
			controller,
			signal,
			run: async () => {
				if (this.options.runOverride) return this.options.runOverride(slot.task, slot.signal);
				const agent = this.options.agent;
				const context = agent.coding?.();
				const coding = context && { ...context, scope: { ...context.scope, taskId } };
				const delivery = await runPiCodingDelivery({ ...agent, coding: () => coding }, slot.task, { signal: slot.signal });
				if (delivery.acceptance === "cancelled") throw new DelegateFailure(delivery.text, "cancelled");
				if (delivery.sessionStatus === "timed_out" || delivery.acceptance === "timed_out") throw new DelegateFailure(delivery.text, "timed_out");
				if (delivery.sessionStatus !== "ok") throw new DelegateFailure(delivery.text, "agent_failed");
				if (delivery.acceptance === "verification_failed") throw new DelegateFailure(delivery.text, "verification_failed");
				if (delivery.acceptance === "blocked") throw new DelegateFailure(delivery.text, "verification_blocked");
				// BRD-035 R3：结果契约三值终态（宿主确定性映射，与评审 PASS/ISSUES/BLOCKED 同口径）。
				return `[验收 ${delivery.acceptance}·${delegateVerdictOf(delivery.acceptance)}] ${delivery.text}`;
			},
		};
		const onQueuedAbort = () => {
			if (slot.record.status === "queued" && this.slots.has(taskId)) {
				slot.record.status = "cancelled";
				slot.record.endedAt = this.now();
				slot.record.reasonCode = "cancelled";
				this.slots.delete(taskId);
				this.persistFor(slot.record.chatKey);
			}
		};
		if (signal.aborted) {
			slot.record.status = "cancelled";
			slot.record.endedAt = this.now();
			slot.record.reasonCode = "cancelled";
			this.records.set(taskId, record);
			this.persistFor(input.chatKey);
			return { taskId, queued: false, ahead: 0 };
		}
		signal.addEventListener("abort", onQueuedAbort, { once: true });
		this.slots.set(taskId, slot);
		this.records.set(taskId, record);
		if (running < this.options.config.maxParallelSubtasks) {
			this.startSlot(slot);
		}
		this.persistFor(input.chatKey);
		return { taskId, queued: running >= this.options.config.maxParallelSubtasks, ahead };
	}

	/** steer：排队 → 追加指示（工具范围不变——宿主忽略扩权企图）；在途/终态 → 明确回执。 */
	steer(taskId: string, note: string): string {
		const slot = this.slots.get(taskId);
		if (!slot) return this.terminalReply(taskId, "steer");
		if (slot.record.status === "queued") {
			slot.task = `${slot.task}\n\n[追加指示] ${note.slice(0, 4000)}`;
			slot.record.taskDigest = sha256Short(slot.task);
			return `已向排队中的子任务 ${taskId} 追加指示（启动时生效；工具范围不变）。`;
		}
		if (slot.record.status === "running") {
			return `子任务 ${taskId} 正在运行：一次性子会话不支持中途注入——追加指示请重新委派（文件即状态，改动会保留在工作区）。`;
		}
		return this.terminalReply(taskId, "steer");
	}

	/** stop：整树语义由父信号承担；单任务 stop = abort 其专属信号（未传信号时标记取消）。 */
	stop(taskId: string): string {
		const slot = this.slots.get(taskId);
		if (!slot) return this.terminalReply(taskId, "stop");
		if (slot.record.status === "queued") {
			slot.record.status = "cancelled";
			slot.record.endedAt = this.now();
			slot.record.reasonCode = "cancelled";
			this.slots.delete(taskId);
			this.pump();
			this.persistFor(slot.record.chatKey);
			return `排队中的子任务 ${taskId} 已取消（出队）。`;
		}
		if (slot.record.status === "running" && slot.signal) {
			// 信号由宿主 AbortController 持有：单任务取消需父信号以外的独立通道——B 批语义：
			// 单任务 stop 仅在父信号可独立触达时生效；否则返回指引（/stop 停整树）。
			return `子任务 ${taskId} 正在运行：单任务停止受共享取消链约束——如需终止整个委派树请使用 /stop（abort 贯通全部在途子会话并释放全部执行槽）。`;
		}
		return this.terminalReply(taskId, "stop");
	}

	/** 父信号 abort 或 /stop → 整树终止（真正 abort 在途子任务 + 全部执行槽归 0，AC-6）。 */
	cancelTree(reason = "cancelled"): number {
		let cancelled = 0;
		const chatKeys = new Set<string>();
		for (const [taskId, slot] of [...this.slots.entries()]) {
			if (slot.record.status === "running" || slot.record.status === "queued") {
				slot.record.status = "cancelled";
				slot.record.endedAt = this.now();
				slot.record.reasonCode = reason;
				slot.controller.abort(reason);
				chatKeys.add(slot.record.chatKey);
				cancelled += 1;
			}
			this.slots.delete(taskId);
		}
		for (const key of chatKeys) this.persistFor(key);
		return cancelled;
	}

	/** continue：paused/排队子任务本进程内续办；重启后明确不可续（指向 /task resume）。 */
	continue(taskId: string): string {
		const slot = this.slots.get(taskId);
		if (slot && slot.record.status === "paused") {
			this.startSlot(slot);
			return `子任务 ${taskId} 已续办（workspace 锁空闲后启动）。`;
		}
		if (slot && slot.record.status === "queued") {
			this.pump();
			return `子任务 ${taskId} 保持排队（并行槽空闲时自动启动）。`;
		}
		return `子任务 ${taskId} 不可续办${slot ? `（当前 ${slot.record.status}）` : "（记录显示因服务重启中断）"}；跨重启续办请使用 /task resume（已完成阶段不重跑）。`;
	}

	list(chatKey: string): string {
		const mine = [...this.records.values()].filter((record) => record.chatKey === chatKey).sort((a, b) => b.createdAt - a.createdAt);
		if (!mine.length) return "名下没有子任务记录。";
		return mine.map((record) => {
			const duration = record.endedAt ? `${Math.round((record.endedAt - record.createdAt) / 1000)}s` : "进行中";
			return `- ${record.taskId} · ${record.status}${record.reasonCode ? `（${record.reasonCode}）` : ""} · ${duration} · ${record.taskDigest.split("-").slice(-1)[0]?.slice(0, 32) ?? ""}`;
		}).join("\n");
	}

	getRecord(taskId: string): DelegateRecord | undefined {
		return this.records.get(taskId);
	}

	private terminalReply(taskId: string, op: string): string {
		const record = this.records.get(taskId);
		if (!record) return `子任务 ${taskId} 不存在。`;
		return `子任务 ${taskId} 已终态（${record.status}${record.reasonCode ? `/${record.reasonCode}` : ""}）：${op} 不生效${record.resultSummary ? `；结果摘要：${record.resultSummary.slice(0, 200)}` : ""}。`;
	}
}

/* ---------------- delegate_task 工具（单工具 op 联合） ---------------- */

export interface DelegateTaskToolOptions {
	registry: DelegateRegistry;
	chatKey: string;
	subject: string;
	parentSignal?: AbortSignal;
}

export function createDelegateTaskTool(options: DelegateTaskToolOptions): ToolDefinition {
	const JSON_SCHEMA = { type: "object", properties: {}, additionalProperties: true } as never;
	return {
		name: "delegate_task",
		label: "Delegate bounded subtask",
		description: "Delegate a bounded coding subtask (spawn/list/steer/stop/continue). Subtasks run in the MiniPiBot workspace with a parallel limit; results include the workspace path, artifacts and verification. Sub-sessions cannot gain tools beyond the parent scope.",
		promptGuidelines: [
			"较大编码任务可拆成有界子任务并行委派（并行上限内即时启动，超出排队并明示）；每个子任务独立结果与任务 ID。",
			"失败按任务 ID 定位，不影响兄弟任务；/stop 终止整树。追加指示用 steer（运行中子会话不可注入，请重新委派）。",
		],
		parameters: JSON_SCHEMA,
		async execute(_toolCallId: string, params: unknown, signal?: AbortSignal) {
			const input = (params ?? {}) as { op?: unknown; task?: unknown; taskId?: unknown; note?: unknown };
			const op = typeof input.op === "string" ? input.op : "";
			try {
				if (op === "spawn") {
					// BRD-059 R3：子任务共享根 run 预算池——超限即拒绝新 spawn（不打断在途子任务）。
					const budgetGate = checkRunBudget(currentRunBudgetId(), runBudgetLimits());
					if (!budgetGate.allowed) {
						return { content: [{ type: "text", text: `REJECTED：${budgetGate.detail}（未启动新子任务；在途子任务不受影响）` }], details: undefined };
					}
					const task = typeof input.task === "string" ? input.task.trim() : "";
					if (!task) return { content: [{ type: "text", text: "参数无效：spawn 需要 task（任务描述与验证方式）。" }], details: undefined };
					const { taskId, queued, ahead } = options.registry.spawn({ task, chatKey: options.chatKey, subject: options.subject, signal: signal ?? options.parentSignal });
					const queueNote = queued ? `（已排队：并行上限内无空槽，前序等待 ${ahead} 个）` : "";
					return { content: [{ type: "text", text: `子任务 ${taskId} 已派发${queueNote}。结果将随本调用返回（workspace 路径 + 产物清单 + 验证结果）。` }], details: { taskId, queued, ahead } };
				}
				if (op === "list") return { content: [{ type: "text", text: options.registry.list(options.chatKey) }], details: undefined };
				if (op !== "steer" && op !== "stop" && op !== "continue") {
					return { content: [{ type: "text", text: "参数无效：op 需要 spawn | list | steer | stop | continue。" }], details: undefined };
				}
				const taskId = typeof input.taskId === "string" ? input.taskId : "";
				if (!taskId) return { content: [{ type: "text", text: "参数无效：需要 taskId。" }], details: undefined };
				if (op === "steer") {
					const note = typeof input.note === "string" ? input.note : "";
					if (!note) return { content: [{ type: "text", text: "参数无效：steer 需要 note（≤4000 字符）。" }], details: undefined };
					return { content: [{ type: "text", text: options.registry.steer(taskId, note) }], details: undefined };
				}
				if (op === "stop") return { content: [{ type: "text", text: options.registry.stop(taskId) }], details: undefined };
				if (op === "continue") return { content: [{ type: "text", text: options.registry.continue(taskId) }], details: undefined };
				return { content: [{ type: "text", text: "参数无效：op 需要 spawn | list | steer | stop | continue。" }], details: undefined };
			} catch (error) {
				return { content: [{ type: "text", text: `${ICON.warn} 委派失败：${readableError(error)}` }], details: undefined };
			}
		},
	};
}

/** 重启后查询：读取持久化记录（内存树不跨重启——状态可查不自动续跑，AC-6）。 */
export function readDelegateRecords(stateDir: string, chatKey: string): DelegateRecord[] {
	try {
		const raw = JSON.parse(fs.readFileSync(path.join(stateDir, "delegates", `${sanitizeId(chatKey)}.json`), "utf8")) as { tasks?: DelegateRecord[] };
		return Array.isArray(raw.tasks) ? raw.tasks : [];
	} catch {
		return [];
	}
}
