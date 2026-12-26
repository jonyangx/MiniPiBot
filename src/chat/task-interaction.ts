import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { sanitizeId } from "../config/config.ts";
import { readJsonFile, writeJsonDurable, type DurableWriteResult } from "../config/durable-write.ts";
import { acquireExclusiveLock } from "../infra/tool-audit.ts";
import { log } from "../infra/logger.ts";
import { isPidAlive } from "../ops/service.ts";

/**
 * BRD-008 §4.6/§5.2：澄清与跨轮 Todo（task-interaction，AC-7、RQ-01）。
 *
 * - `<stateDir>/tool-interactions/<scope-hash>.json` 按入口/Bot/主体独立；
 *   同键串行（互斥锁 + 重读 revision）+ expectedRevision CAS + 持久原子写提交。
 * - Clarification phase: pending | accepted | dispatching | unconfirmed | completed | cancelled。
 *   只接受一次答复（CAS pending→accepted，写入不可变 answer/taskId/接受时间，保留原 ID 与到期）。
 *   续轮是独立 FIFO 屏障（由宿主 ChatRouter 承载；本模块提供状态机与恢复判据）。
 * - Todo: get/replace/complete，expectedRevision CAS；每任务 ≤32 项；24h 到期；
 *   完成快照首次确认读取后清理。
 * - 澄清 15 分钟到期清理；重启后未到期原 ID 可查/可答（不派发，旧动作零重放）。
 */

export const CLARIFY_TTL_MS = 15 * 60_000;
export const TODO_TTL_MS = 24 * 60 * 60_000;
export const CLARIFY_MAX_CHOICES = 8;
export const INTERACTION_TEXT_MAX = 2000;
export const TODO_MAX_ITEMS = 32;
/** 每 scope 最多 32 个任务与未决记录。 */
export const INTERACTION_MAX_RECORDS = 32;

export type ClarifyPhase = "pending" | "accepted" | "dispatching" | "unconfirmed" | "completed" | "cancelled";

export interface Clarification {
	id: string;
	taskId: string;
	/** 受限任务上下文（脱敏用户请求，≤2000 字符；TTL 回收/重启后识别原目标）。 */
	taskContext: string;
	question: string;
	choices: string[];
	answer?: string;
	expiresAt: number;
	createdAt?: number;
	extensions?: number;
	acceptedAt?: number;
	phase: ClarifyPhase;
	initialDispatchId?: string;
	resumeDispatchId?: string;
	/** CAS 时记录的派发持有进程（PID+实例；启动只收敛可证已退出的原进程记录）。 */
	dispatchOwner?: { pid: number; instance: string };
}

export interface TodoItem {
	id: string;
	text: string;
	status: "pending" | "done";
}

export interface TodoList {
	taskId: string;
	items: TodoItem[];
	revision: number;
	expiresAt: number;
	completedAt?: number;
}

export interface InteractionDoc {
	schemaVersion: 1;
	clarifications: Record<string, Clarification>;
	todos: Record<string, TodoList>;
}

export type InteractionWrite =
	| { kind: "committed" }
	| { kind: "failed"; reason: string }
	| { kind: "uncertain"; reason: string }
	| { kind: "busy" };

export interface InteractionReply {
	ok: boolean;
	reason?: "not_found" | "expired" | "not_pending" | "invalid_choice" | "store_failed" | "capacity" | "revision_conflict" | "invalid_input";
	clarification?: Clarification;
	/** 接受答复后的续轮票据信息（宿主经 enqueueContinuation 派发）。 */
	continuation?: { clarificationId: string; taskId: string; dispatchId: string; mode: "initial" | "resume" };
	todo?: TodoList;
}

function scopeFileName(chatKey: string): string {
	// 与会话目录同源 sanitizeId：入口/Bot/主体独立、可读前缀+摘要防碰撞。
	return `${sanitizeId(chatKey)}.json`;
}

export class TaskInteractionStore {
	private readonly dir: string;
	private readonly lockFile: string;
	private readonly instance: string;
	private readonly now: () => number;

	constructor(opts: { stateDir: string; instance?: string; now?: () => number }) {
		this.dir = path.join(opts.stateDir, "tool-interactions");
		this.lockFile = path.join(this.dir, ".lock");
		this.instance = opts.instance ?? `${process.pid}.${Math.random().toString(36).slice(2, 10)}`;
		this.now = opts.now ?? Date.now;
	}

	private fileFor(chatKey: string): string {
		return path.join(this.dir, scopeFileName(chatKey));
	}

	private load(chatKey: string): InteractionDoc {
		const fallback: InteractionDoc = { schemaVersion: 1, clarifications: {}, todos: {} };
		try {
			const doc = readJsonFile<InteractionDoc>(this.fileFor(chatKey), fallback);
			if (doc && doc.schemaVersion === 1) return { schemaVersion: 1, clarifications: doc.clarifications ?? {}, todos: doc.todos ?? {} };
			return fallback;
		} catch {
			// 坏记录安全报告（按空处理 + 日志）；查询回执说明存储异常。
			log.warn("[interaction] store unreadable, treated as empty:", this.fileFor(chatKey));
			return fallback;
		}
	}

	private save(chatKey: string, doc: InteractionDoc): InteractionWrite {
		const result = writeJsonDurable(this.fileFor(chatKey), doc);
		if (result.kind === "committed") return { kind: "committed" };
		return { kind: result.kind, reason: result.reason };
	}

	/** 惰性过期清理（每次访问先判断）。 */
	private pruneExpired(doc: InteractionDoc): void {
		const now = this.now();
		for (const [id, clarify] of Object.entries(doc.clarifications)) {
			// 已接受未确认的记录保留（RQ-01），仅纯 pending 到期清理。
			if (clarify.phase === "pending" && clarify.expiresAt <= now) delete doc.clarifications[id];
			if (clarify.phase === "completed" && clarify.expiresAt + TODO_TTL_MS <= now) delete doc.clarifications[id];
			if (clarify.phase === "cancelled") delete doc.clarifications[id];
		}
		for (const [taskId, todo] of Object.entries(doc.todos)) {
			if (todo.completedAt !== undefined) {
				// 完成快照保留至首次确认读取（completeTodo/confirmRead 清理）或 24h 到期。
				if (todo.expiresAt <= now) delete doc.todos[taskId];
			} else if (todo.expiresAt <= now) {
				delete doc.todos[taskId];
			}
		}
	}

	private withLock<T>(chatKey: string, work: (doc: InteractionDoc) => { value: T; doc?: InteractionDoc; write?: InteractionWrite } | undefined, opts?: { skipPrune?: boolean }): { value?: T; write?: InteractionWrite } {
		const release = acquireExclusiveLock(this.lockFile, this.instance);
		if (!release) return { write: { kind: "busy" } };
		try {
			const doc = this.load(chatKey);
			if (!opts?.skipPrune) this.pruneExpired(doc);
			const outcome = work(doc);
			if (!outcome) return {};
			if (outcome.doc) {
				const write = this.save(chatKey, outcome.doc);
				return { value: outcome.value, write };
			}
			return { value: outcome.value };
		} finally {
			release();
		}
	}

	/** 创建澄清（宿主建 ID；缺任务时 taskId 由宿主生成）。 */
	createClarification(chatKey: string, input: { question: string; choices?: string[]; taskId?: string; taskContext?: string; ttlMs?: number }): InteractionReply {
		const question = input.question.trim();
		if (!question || question.length > INTERACTION_TEXT_MAX) return { ok: false, reason: "invalid_input" };
		const choices = (input.choices ?? []).map((choice) => choice.trim()).filter(Boolean);
		if (choices.length > CLARIFY_MAX_CHOICES) return { ok: false, reason: "invalid_input" };
		if (choices.some((choice) => choice.length > INTERACTION_TEXT_MAX)) return { ok: false, reason: "invalid_input" };
		const out = this.withLock(chatKey, (doc) => {
			if (Object.keys(doc.clarifications).length >= INTERACTION_MAX_RECORDS) {
				return { value: { ok: false, reason: "capacity" } as InteractionReply };
			}
			const id = randomUUID();
			const clarification: Clarification = {
				id,
				taskId: input.taskId ?? randomUUID(),
				taskContext: (input.taskContext ?? "").slice(0, INTERACTION_TEXT_MAX),
				question,
				choices,
				createdAt: this.now(),
				expiresAt: this.now() + (input.ttlMs ?? CLARIFY_TTL_MS),
				phase: "pending",
			};
			doc.clarifications[id] = clarification;
			return { value: { ok: true, clarification }, doc };
		});
		if (out.write && out.write.kind !== "committed") return { ok: false, reason: "store_failed" };
		return out.value ?? { ok: false, reason: "store_failed" };
	}

	/**
	 * 答复澄清：同 scope 的持久 CAS 校验 pending/期限/候选后只接受一次；
	 * 写入不可变 answer + taskId + 接受时间，保留原 ID 与到期时间。
	 * 返回 continuation（宿主派发绑定续轮）；重复 reply 只查原接受状态，绝不再派发。
	 * BRD-034：opts.freeText = true 时允许自由答复文本（引擎 ask_user 卡的「其他」路径）；
	 * 缺省保持既有严格 choices 校验（pi 路径语义不变）。
	 */
	replyClarification(chatKey: string, id: string, answer: string, opts?: { freeText?: boolean }): InteractionReply {
		const text = answer.trim();
		if (!text || text.length > INTERACTION_TEXT_MAX) return { ok: false, reason: "invalid_input" };
		const out = this.withLock(chatKey, (doc) => {
			const clarify = doc.clarifications[id];
			if (!clarify) return { value: { ok: false, reason: "not_found" } as InteractionReply };
			if (clarify.phase === "accepted" || clarify.phase === "dispatching" || clarify.phase === "unconfirmed" || clarify.phase === "completed") {
				// 重复答复：只查原接受状态，不再派发。
				return { value: { ok: true, clarification: clarify } as InteractionReply };
			}
			if (clarify.phase === "cancelled") return { value: { ok: false, reason: "not_pending" } as InteractionReply };
			if (clarify.expiresAt <= this.now()) {
				// 到期回执可区分于空页（pruneExpired 跳过：显式结算删除）。
				delete doc.clarifications[id];
				return { value: { ok: false, reason: "expired" } as InteractionReply, doc };
			}
			if (clarify.choices.length && !opts?.freeText && !clarify.choices.includes(text)) {
				return { value: { ok: false, reason: "invalid_choice" } as InteractionReply };
			}
			clarify.answer = text;
			clarify.acceptedAt = this.now();
			clarify.phase = "accepted";
			return { value: { ok: true, clarification: clarify, continuation: { clarificationId: clarify.id, taskId: clarify.taskId, dispatchId: randomUUID(), mode: "initial" } } as InteractionReply, doc };
		}, { skipPrune: true });
		if (out.write && out.write.kind !== "committed") return { ok: false, reason: "store_failed" };
		return out.value ?? { ok: false, reason: "store_failed" };
	}

	/** BRD-034：读取单条澄清（含已结算；惰性过期清理先行）。 */
	getClarification(chatKey: string, id: string): Clarification | undefined {
		return this.withLock(chatKey, (doc) => ({ value: doc.clarifications[id] })).value;
	}

	extendClarification(chatKey: string, id: string, durationMs: number): number | undefined {
		const result = this.withLock(chatKey, doc => {
			const c = doc.clarifications[id];
			if (!c || c.phase !== "pending" || (c.extensions ?? 0) >= 2) return { value: undefined };
			const limit = (c.createdAt ?? c.expiresAt - CLARIFY_TTL_MS) + 2 * 3600000;
			const expiresAt = c.expiresAt + durationMs;
			if (expiresAt > limit || durationMs <= 0) return { value: undefined };
			c.expiresAt = expiresAt;
			c.extensions = (c.extensions ?? 0) + 1;
			return { value: expiresAt, doc };
		});
		return result.write?.kind === "committed" ? result.value : undefined;
	}

	/** BRD-034：列出本 chatKey 挂起问题（惰性过期清理先行；按创建序返回）。 */
	listPendingClarifications(chatKey: string): Clarification[] {
		return this.withLock(chatKey, (doc) => ({
			value: Object.values(doc.clarifications).filter((c) => c.phase === "pending"),
		})).value ?? [];
	}

	/** BRD-034 R3：列出本 chatKey 全部问题（含已结算历史——迟到答复/重复答复寻址用；cancelled 随惰性清理不可见）。 */
	listClarifications(chatKey: string): Clarification[] {
		return this.withLock(chatKey, (doc) => ({ value: Object.values(doc.clarifications) })).value ?? [];
	}

	/**
	 * BRD-034：CAS 取消挂起问题（仅 pending → cancelled）。
	 * 到期超时/用户 0 取消均走此路；已接受的记录不受影响（并发答复安全）。
	 */
	cancelPendingClarification(chatKey: string, id: string): boolean {
		const out = this.withLock(chatKey, (doc) => {
			const clarify = doc.clarifications[id];
			if (!clarify || clarify.phase !== "pending") return { value: false };
			clarify.phase = "cancelled";
			return { value: true, doc };
		}, { skipPrune: true });
		return out.value ?? false;
	}

	/**
	 * BRD-034：启动恢复——引擎 ask_user 的挂起问题跨重启必死（引擎轮随进程消亡，waiter 不可复活），
	 * 全部标记 cancelled；pi 路径无 waiter 的澄清不在本范围（沿用既有「重启后原 ID 可查/可答」语义）。
	 */
	expireEnginePending(): number {
		let entries: string[];
		try {
			entries = fs.readdirSync(this.dir).filter((name) => name.endsWith(".json") && !name.startsWith("."));
		} catch {
			return 0;
		}
		let expired = 0;
		for (const entry of entries) {
			const file = path.join(this.dir, entry);
			let doc: InteractionDoc;
			try {
				doc = JSON.parse(fs.readFileSync(file, "utf8")) as InteractionDoc;
			} catch {
				continue;
			}
			let changed = false;
			for (const clarify of Object.values(doc.clarifications ?? {})) {
				if (clarify.phase === "pending" && clarify.taskId.startsWith("engine:")) {
					clarify.phase = "cancelled";
					changed = true;
					expired++;
				}
			}
			if (changed) {
				const result = writeJsonDurable(file, doc);
				if (result.kind !== "committed") {
					log.warn("[interaction] engine-pending expiry write failed:", result.kind === "uncertain" ? result.reason : "");
				}
			}
		}
		return expired;
	}

	/** 续轮派发前 CAS：accepted → dispatching（记录 dispatchOwner；真正提交模型轮前才消耗）。 */
	beginDispatch(chatKey: string, id: string, dispatchId: string): InteractionReply {
		const out = this.withLock(chatKey, (doc) => {
			const clarify = doc.clarifications[id];
			if (!clarify || clarify.phase !== "accepted") return { value: { ok: false, reason: "not_pending" } as InteractionReply };
			clarify.phase = "dispatching";
			clarify.initialDispatchId = dispatchId;
			clarify.dispatchOwner = { pid: process.pid, instance: this.instance };
			return { value: { ok: true, clarification: clarify } as InteractionReply, doc };
		});
		if (out.write && out.write.kind !== "committed") return { ok: false, reason: "store_failed" };
		return out.value ?? { ok: false, reason: "store_failed" };
	}

	/** 派发结果结算：completed（轮已 settle 且保存）或 unconfirmed（中止/异常/超时）。 */
	finishDispatch(chatKey: string, id: string, confirmed: boolean): InteractionReply {
		const out = this.withLock(chatKey, (doc) => {
			const clarify = doc.clarifications[id];
			if (!clarify || clarify.phase !== "dispatching") return { value: { ok: false, reason: "not_pending" } as InteractionReply };
			clarify.phase = confirmed ? "completed" : "unconfirmed";
			return { value: { ok: true, clarification: clarify } as InteractionReply, doc };
		});
		if (out.write && out.write.kind !== "committed") return { ok: false, reason: "store_failed" };
		return out.value ?? { ok: false, reason: "store_failed" };
	}

	/** 显式续办：unconfirmed/accepted 且未到期、无在途票据时排队一次（mode=resume；副作用收窄由宿主执行）。 */
	resumeClarification(chatKey: string, id: string): InteractionReply {
		const out = this.withLock(chatKey, (doc) => {
			const clarify = doc.clarifications[id];
			if (!clarify) return { value: { ok: false, reason: "not_found" } as InteractionReply };
			if (clarify.expiresAt <= this.now()) return { value: { ok: false, reason: "expired" } as InteractionReply };
			if (clarify.phase !== "accepted" && clarify.phase !== "unconfirmed") {
				return { value: { ok: false, reason: "not_pending" } as InteractionReply };
			}
			if (clarify.resumeDispatchId) return { value: { ok: false, reason: "not_pending" } as InteractionReply };
			const dispatchId = randomUUID();
			clarify.resumeDispatchId = dispatchId;
			clarify.phase = "accepted";
			return { value: { ok: true, clarification: clarify, continuation: { clarificationId: clarify.id, taskId: clarify.taskId, dispatchId, mode: "resume" } } as InteractionReply, doc };
		});
		if (out.write && out.write.kind !== "committed") return { ok: false, reason: "store_failed" };
		return out.value ?? { ok: false, reason: "store_failed" };
	}

	/** 取消未完成记录（同所有权 + CAS）；有在途轮由宿主发信号，禁止迟到完成覆盖取消。 */
	cancelClarification(chatKey: string, id: string): InteractionReply {
		const out = this.withLock(chatKey, (doc) => {
			const clarify = doc.clarifications[id];
			if (!clarify) return { value: { ok: false, reason: "not_found" } as InteractionReply };
			clarify.phase = "cancelled";
			return { value: { ok: true, clarification: clarify } as InteractionReply, doc };
		});
		if (out.write && out.write.kind !== "committed") return { ok: false, reason: "store_failed" };
		return out.value ?? { ok: false, reason: "store_failed" };
	}

	/** 启动恢复：dispatching 且原持有进程可证已退出 → unconfirmed（自动派发 0，旧动作零重放）。 */
	recoverExpiredDispatches(): Array<{ chatKeyFile: string; id: string }> {
		const out: Array<{ chatKeyFile: string; id: string }> = [];
		let entries: string[];
		try {
			entries = fs.readdirSync(this.dir).filter((name) => name.endsWith(".json") && !name.startsWith("."));
		} catch {
			return out;
		}
		for (const entry of entries) {
			const file = path.join(this.dir, entry);
			let doc: InteractionDoc;
			try {
				doc = JSON.parse(fs.readFileSync(file, "utf8")) as InteractionDoc;
			} catch {
				continue;
			}
			let changed = false;
			for (const [id, clarify] of Object.entries(doc.clarifications ?? {})) {
				if (clarify.phase !== "dispatching") continue;
				const owner = clarify.dispatchOwner;
				if (owner && owner.pid !== process.pid) {
					// 原持有进程可证已退出才收敛；仍活则保留待核实。
					if (isPidAlive(owner.pid)) continue;
					clarify.phase = "unconfirmed";
					changed = true;
					out.push({ chatKeyFile: entry, id });
				}
			}
			if (changed) {
				const result = writeJsonDurable(file, doc);
				if (result.kind !== "committed") {
					log.warn("[interaction] recovery write failed:", result.kind === "uncertain" ? result.reason : "");
				}
			}
		}
		return out;
	}

	// ---------------- Todo ----------------

	/** 查询 Todo（含完成快照；首次确认读取清理完成快照）。 */
	getTodo(chatKey: string, taskId: string, confirmCompletedRead = false): InteractionReply {
		const out = this.withLock(chatKey, (doc) => {
			const todo = doc.todos[taskId];
			if (!todo) return { value: { ok: false, reason: "not_found" } as InteractionReply };
			if (confirmCompletedRead && todo.completedAt !== undefined) {
				delete doc.todos[taskId];
				return { value: { ok: true, todo } as InteractionReply, doc };
			}
			return { value: { ok: true, todo } as InteractionReply };
		});
		if (out.write && out.write.kind !== "committed") return { ok: false, reason: "store_failed" };
		return out.value ?? { ok: false, reason: "store_failed" };
	}

	/** replace：expectedRevision CAS（新增使用 expectedRevision=0）；同一旧修订并发最多提交一个。 */
	replaceTodo(chatKey: string, taskId: string, expectedRevision: number, items: Array<{ id?: string; text: string; status?: "pending" | "done" }>): InteractionReply {
		if (items.length > TODO_MAX_ITEMS) return { ok: false, reason: "invalid_input" };
		if (items.some((item) => !item.text.trim() || item.text.length > INTERACTION_TEXT_MAX)) return { ok: false, reason: "invalid_input" };
		const out = this.withLock(chatKey, (doc) => {
			const existing = doc.todos[taskId];
			const currentRevision = existing?.revision ?? 0;
			if (existing && existing.completedAt !== undefined) return { value: { ok: false, reason: "not_pending" } as InteractionReply };
			if (currentRevision !== expectedRevision) {
				return { value: { ok: false, reason: "revision_conflict", todo: existing } as InteractionReply };
			}
			const todo: TodoList = {
				taskId,
				revision: currentRevision + 1,
				items: items.map((item, index) => ({ id: item.id ?? `t${index + 1}`, text: item.text.trim(), status: item.status ?? "pending" })),
				expiresAt: this.now() + TODO_TTL_MS,
			};
			doc.todos[taskId] = todo;
			return { value: { ok: true, todo } as InteractionReply, doc };
		});
		if (out.write && out.write.kind !== "committed") {
			if (out.write.kind === "busy") return { ok: false, reason: "store_failed" };
			return { ok: false, reason: "store_failed" };
		}
		return out.value ?? { ok: false, reason: "store_failed" };
	}

	/** complete：保留完成快照供第一次确认查询后清理；CAS 语义同 replace。 */
	completeTodo(chatKey: string, taskId: string, expectedRevision: number): InteractionReply {
		const out = this.withLock(chatKey, (doc) => {
			const todo = doc.todos[taskId];
			if (!todo) return { value: { ok: false, reason: "not_found" } as InteractionReply };
			if (todo.completedAt !== undefined) return { value: { ok: true, todo } as InteractionReply };
			if (todo.revision !== expectedRevision) return { value: { ok: false, reason: "revision_conflict", todo } as InteractionReply };
			todo.completedAt = this.now();
			todo.items = todo.items.map((item) => ({ ...item, status: "done" as const }));
			return { value: { ok: true, todo } as InteractionReply, doc };
		});
		if (out.write && out.write.kind !== "committed") return { ok: false, reason: "store_failed" };
		return out.value ?? { ok: false, reason: "store_failed" };
	}
}

export type { DurableWriteResult };
