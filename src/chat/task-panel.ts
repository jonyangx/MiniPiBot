import fs from "node:fs";
import path from "node:path";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { AppConfig } from "../config/config.ts";
import { sanitizeId } from "../config/config.ts";
import { readJsonFile, writeJsonDurable } from "../config/durable-write.ts";
import { log } from "../infra/logger.ts";
import { ICON } from "./ui.ts";

/**
 * BRD-008 B（FR-7）：私有任务面板（src/chat/task-panel.ts，02 §4.7）。
 *
 * - 本主体私有（ownerScope = scopeRefOf(botId+subject+entry+chatKey)；Q-6：协作者共享默认关闭，
 *   跨主体查询/更新 0 数据 0 生效——AC-7）。
 * - 状态机：todo → in_progress → blocked ⇄ in_progress → review →(request_changes)→ in_progress
 *   → done | cancelled；heartbeat 追加式时间线（≤20 条/任务）；全生命周期可核对（AC-7 十二步）。
 * - 存储：`<stateDir>/panel/<sanitizeId(chatKey)>.json`（writeJsonDurable 原子写；expectedRevision
 *   CAS——并发修订最多接受 1）；活跃任务上限 maxActiveTasks（缺省 100，第 101 个拒建）；
 *   终态任务保留 retentionDays（缺省 30 天，惰性清理）；持久化失败 → 该次变更不生效并回执。
 * - 附件边界：artifactId（授权产物引用，过期给明确回执）/ 工作区文件相对路径（校验存在，只存
 *   引用不复制）/ URL（只存字符串不抓取）；attachments 只读清单。
 * - 到期动作（Q-4 收敛一次性）：每任务至多 1 个未决 {dueAt, action: remind|transition:<status>}；
 *   sweeper 到期即执行并原子写 firedAt（先写后推——重复到期 0 重放；推送失败不重置 firedAt，
 *   补推由日志排查）。复用「持久化一次性触发」模式，不混入工作流存储（D7/OBSP-3：
 *   执行器 = sweeper 挂点 + 持久化一次性触发，AC-7/TC-46 判据机制无关）。
 */

export type PanelStatus = "todo" | "in_progress" | "blocked" | "review" | "done" | "cancelled";

/** BRD-051 R4：执行域关联（模型登记面板卡片时可绑定 ct-* / st-* / dispatchId）。 */
export interface PanelLinkedExec {
	domain: "coding" | "shell" | "orca";
	/** 关联任务 id（精确匹配宿主终态事件的记录 id）。 */
	refId: string;
	/** 终态结算标记（重复事件只结算一次——先查此标记再流转）。 */
	settledAt?: number;
	settledOutcome?: "review" | "blocked";
}

export interface PanelTask {
	id: string;
	title: string;
	status: PanelStatus;
	revision: number;
	createdAt: number;
	updatedAt: number;
	/** 进度时间线（heartbeat/request 等追加，≤20 条）。 */
	timeline: Array<{ at: number; event: string; note?: string }>;
	dependsOn?: string[];
	/** BRD-051 R4：执行域关联（宿主终态 → 看板自动推进）。 */
	linkedExec?: PanelLinkedExec;
	blockReason?: string;
	comments: Array<{ at: number; text: string }>;
	attachments: Array<{ kind: "artifact" | "file" | "url"; ref: string; addedAt: number }>;
	due?: {
		dueAt: number;
		action: string;
		firedAt?: number;
		/** C 批（FR-6⑦/Q-8/C10）：周期维度——缺省 once（B 基线逐字不变）。 */
		repeat?: "once" | "daily" | "weekly";
		/** C 批：上次触发时刻（repeat 逐次 fired 标记——不重放）。 */
		lastFiredAt?: number;
		/** C 批：下次到期（repeat 推进；重启后 sweepDue 扫描自然续期）。 */
		nextDueAt?: number;
	};
	completedAt?: number;
}

export interface PanelFile {
	schemaVersion: 1;
	ownerScope: string;
	/** 真实 chatKey（到期推送原单聊用；sanitizeId 文件名不可逆）。 */
	chatKey: string;
	updatedAt: number;
	tasks: PanelTask[];
}

export interface TaskPanelOptions {
	config: Pick<AppConfig, "stateDir" | "panelMaxActiveTasks" | "panelRetentionDays" | "panelDueActions" | "tmpDir">;
	chatKey: string;
	ownerScope: string;
	/** 推送（面板创建/到期/评审事件按所有权推送原单聊；缺省仅记录）。 */
	push?: (text: string) => Promise<void> | void;
	/** 工作区文件存在性校验（attach file 引用；缺省不做存在性检查）。 */
	fileExists?: (relativePath: string) => boolean;
	/** 产物存在性（TTL 到期 → expired 明确回执——AC-7）。 */
	artifactExists?: (artifactId: string) => "ok" | "expired" | "missing";
	now?: () => number;
}

export type PanelOutcome = { ok: true; message: string } | { ok: false; reason: string; reasonCode: string };

const MAX_TIMELINE = 20;
/** 每面板文件任务上限（存储有界）。 */
const MAX_TASKS = 200;
/** BRD-051 R4：可关联执行域（宿主终态结算点覆盖面；workflow/job 为周期域不入）。 */
const LINKED_DOMAINS = ["coding", "shell", "orca"] as const;
export type LinkedExecDomain = (typeof LINKED_DOMAINS)[number];

/** linkedExec 入参校验（create / link_exec 同口径；合法 → 归一对象，否则 undefined）。 */
function parseLinkedExec(input: { domain?: unknown; refId?: unknown }): PanelLinkedExec | undefined {
	const domain = input.domain;
	const refId = input.refId;
	if (typeof domain !== "string" || !LINKED_DOMAINS.includes(domain as LinkedExecDomain)) return undefined;
	if (typeof refId !== "string" || !refId.trim() || refId.trim().length > 64) return undefined;
	return { domain: domain as LinkedExecDomain, refId: refId.trim() };
}

export class TaskPanelStore {
	private readonly options: TaskPanelOptions;
	private readonly now: () => number;

	constructor(options: TaskPanelOptions) {
		this.options = options;
		this.now = options.now ?? Date.now;
	}

	private get file(): string {
		return path.join(this.options.config.stateDir, "panel", `${sanitizeId(this.options.chatKey)}.json`);
	}

	/** 最近一次 load 的跨主体标记：文件存在但 ownerScope 失配 → 所有变更拒绝（0 生效——AC-7）。 */
	private foreign = false;

	private load(): PanelFile {
		const fallback: PanelFile = { schemaVersion: 1, ownerScope: this.options.ownerScope, chatKey: this.options.chatKey, updatedAt: this.now(), tasks: [] };
		try {
			const data = readJsonFile<PanelFile>(this.file, fallback);
			// 跨主体隔离：文件存在但 ownerScope 不一致（理论上不同 chatKey 文件名不同，纵深防御）→ 0 数据。
			if (data.ownerScope !== this.options.ownerScope) {
				this.foreign = true;
				return { ...fallback, tasks: [] };
			}
			this.foreign = false;
			return data;
		} catch {
			// 损坏文件 → fail-closed 空面板（新写覆盖；不阻塞功能路径）。
			this.foreign = false;
			return fallback;
		}
	}

	/** 原子持久化；失败返回 false（调用方回执「变更不生效」）。 */
	private save(doc: PanelFile): boolean {
		try {
			fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
		} catch { /* 写入时再试 */ }
		doc.updatedAt = this.now();
		const result = writeJsonDurable(this.file, doc);
		return result.kind === "committed";
	}

	/** 惰性清理：终态超 retentionDays 的任务移除；活跃超限（第 N 个）拒建在 create 判定。 */
	private pruneFinished(doc: PanelFile): void {
		const cutoff = this.now() - this.options.config.panelRetentionDays * 24 * 60 * 60_000;
		doc.tasks = doc.tasks.filter((task) => {
			const terminal = task.status === "done" || task.status === "cancelled";
			return !terminal || (task.completedAt ?? task.updatedAt) >= cutoff;
		});
	}

	private mutate(mutator: (doc: PanelFile) => PanelOutcome): PanelOutcome {
		const doc = this.load();
		if (this.foreign) return { ok: false, reason: "跨主体访问：面板不存在或无权访问（0 生效）。", reasonCode: "not_found" };
		this.pruneFinished(doc);
		const outcome = mutator(doc);
		if (!outcome.ok) return outcome; // 失败：无变更可保存
		if (!this.save(doc)) {
			return { ok: false, reason: "面板持久化失败：本次变更不生效（fail-closed）。", reasonCode: "persist_failed" };
		}
		return outcome;
	}

	private find(doc: PanelFile, taskId: string): PanelTask | undefined {
		return doc.tasks.find((task) => task.id === taskId);
	}

	private touch(task: PanelTask, event: string, note?: string): void {
		task.updatedAt = this.now();
		task.revision += 1;
		task.timeline.push({ at: this.now(), event, ...(note ? { note: note.slice(0, 200) } : {}) });
		if (task.timeline.length > MAX_TIMELINE) task.timeline.splice(0, task.timeline.length - MAX_TIMELINE);
	}

	/** 所有权校验（跨主体查询/更新 0 数据 0 生效——AC-7；不同 chatKey 的文件天然隔离，纵深再验）。 */
	private owns(doc: PanelFile): boolean {
		return doc.ownerScope === this.options.ownerScope;
	}

	create(title: string, dependsOn?: string[], linkedExec?: PanelLinkedExec): PanelOutcome {
		return this.mutate((doc) => {
			if (!this.owns(doc)) return { ok: false, reason: "跨主体访问：面板不存在或无权访问。", reasonCode: "not_found" };
			const active = doc.tasks.filter((task) => task.status !== "done" && task.status !== "cancelled");
			if (active.length >= Math.min(this.options.config.panelMaxActiveTasks, MAX_TASKS)) {
				return { ok: false, reason: `活跃任务已达上限（${Math.min(this.options.config.panelMaxActiveTasks, MAX_TASKS)}）：第 ${active.length + 1} 个拒建。`, reasonCode: "limit" };
			}
			const task: PanelTask = {
				id: `task_${Math.random().toString(36).slice(2, 10)}`,
				title: title.slice(0, 300),
				status: "todo",
				revision: 1,
				createdAt: this.now(),
				updatedAt: this.now(),
				timeline: [{ at: this.now(), event: "created" }],
				...(dependsOn?.length ? { dependsOn: dependsOn.slice(0, 10) } : {}),
				...(linkedExec ? { linkedExec } : {}),
				comments: [],
				attachments: [],
			};
			doc.tasks.push(task);
			void this.options.push?.(`${ICON.ok} 任务面板：已创建「${task.title}」（${task.id}）。`);
			return { ok: true, message: `已创建任务 ${task.id}（todo）。` };
		});
	}

	get(taskId?: string): PanelOutcome {
		const doc = this.load();
		if (this.foreign) return { ok: false, reason: "跨主体访问：面板不存在或无权访问（0 数据）。", reasonCode: "not_found" };
		if (taskId) {
			const task = this.find(doc, taskId);
			if (!task) return { ok: false, reason: `任务 ${taskId} 不存在。`, reasonCode: "not_found" };
			return { ok: true, message: JSON.stringify(task, null, 1).slice(0, 2000) };
		}
		const lines = doc.tasks.length
			? doc.tasks.map((task) => `- ${task.id} · ${task.status} · 修订 ${task.revision} · ${task.title.slice(0, 60)}`).join("\n")
			: "（面板为空）";
		return { ok: true, message: `任务面板（${doc.tasks.length} 项）：\n${lines}` };
	}

	private transition(taskId: string, expectedRevision: number | undefined, to: PanelStatus, event: string, extra?: (task: PanelTask) => void): PanelOutcome {
		return this.mutate((doc) => {
			if (!this.owns(doc)) return { ok: false, reason: "跨主体访问：面板不存在或无权访问。", reasonCode: "not_found" };
			const task = this.find(doc, taskId);
			if (!task) return { ok: false, reason: `任务 ${taskId} 不存在。`, reasonCode: "not_found" };
			if (expectedRevision !== undefined && task.revision !== expectedRevision) {
				return { ok: false, reason: `修订冲突（当前 ${task.revision}，期望 ${expectedRevision}）：并发修订最多接受 1，请以当前修订重试。`, reasonCode: "revision_conflict" };
			}
			const legal: Record<PanelStatus, PanelStatus[]> = {
				todo: ["in_progress", "cancelled"],
				in_progress: ["blocked", "review", "done", "cancelled"],
				blocked: ["in_progress", "cancelled"],
				review: ["in_progress", "done", "cancelled"],
				done: [],
				cancelled: [],
			};
			if (!legal[task.status].includes(to)) {
				return { ok: false, reason: `非法流转：${task.status} → ${to}。`, reasonCode: "illegal_transition" };
			}
			task.status = to;
			if (to === "done") task.completedAt = this.now();
			extra?.(task);
			this.touch(task, event);
			return { ok: true, message: `任务 ${taskId} → ${to}（修订 ${task.revision}）。` };
		});
	}

	start(taskId: string, expectedRevision?: number): PanelOutcome { return this.transition(taskId, expectedRevision, "in_progress", "started"); }
	block(taskId: string, expectedRevision: number | undefined, reason: string): PanelOutcome { return this.transition(taskId, expectedRevision, "blocked", "blocked", (task) => { task.blockReason = reason.slice(0, 200); }); }
	unblock(taskId: string, expectedRevision?: number): PanelOutcome { return this.transition(taskId, expectedRevision, "in_progress", "unblocked", (task) => { task.blockReason = undefined; }); }
	requestReview(taskId: string, expectedRevision?: number): PanelOutcome { return this.transition(taskId, expectedRevision, "review", "request_review"); }
	requestChanges(taskId: string, expectedRevision?: number, note?: string): PanelOutcome { return this.transition(taskId, expectedRevision, "in_progress", "request_changes", (task) => { if (note) task.comments.push({ at: this.now(), text: `退回：${note.slice(0, 200)}` }); }); }
	complete(taskId: string, expectedRevision?: number): PanelOutcome { return this.transition(taskId, expectedRevision, "done", "completed"); }
	cancel(taskId: string, expectedRevision?: number): PanelOutcome { return this.transition(taskId, expectedRevision, "cancelled", "cancelled"); }

	link(taskId: string, dependsOn: string, expectedRevision?: number): PanelOutcome {
		return this.mutate((doc) => {
			if (!this.owns(doc)) return { ok: false, reason: "跨主体访问：面板不存在或无权访问。", reasonCode: "not_found" };
			const task = this.find(doc, taskId);
			if (!task) return { ok: false, reason: `任务 ${taskId} 不存在。`, reasonCode: "not_found" };
			if (expectedRevision !== undefined && task.revision !== expectedRevision) {
				return { ok: false, reason: `修订冲突（当前 ${task.revision}）：请以当前修订重试。`, reasonCode: "revision_conflict" };
			}
			if (!this.find(doc, dependsOn)) return { ok: false, reason: `依赖任务 ${dependsOn} 不存在。`, reasonCode: "not_found" };
			task.dependsOn = [...new Set([...(task.dependsOn ?? []), dependsOn])].slice(0, 10);
			this.touch(task, "linked", dependsOn);
			return { ok: true, message: `已关联依赖 ${dependsOn} → ${taskId}。` };
		});
	}

	/** BRD-051 R4：登记执行域关联（委派长任务后把 ct-* / st-* / dispatchId 绑到面板卡片）。 */
	linkExec(taskId: string, domain: "coding" | "shell" | "orca", refId: string): PanelOutcome {
		return this.mutate((doc) => {
			if (!this.owns(doc)) return { ok: false, reason: "跨主体访问：面板不存在或无权访问。", reasonCode: "not_found" };
			const task = this.find(doc, taskId);
			if (!task) return { ok: false, reason: `任务 ${taskId} 不存在。`, reasonCode: "not_found" };
			if (!LINKED_DOMAINS.includes(domain)) return { ok: false, reason: `domain 必须是 ${LINKED_DOMAINS.join("|")}。`, reasonCode: "invalid" };
			const ref = refId.trim();
			if (!ref || ref.length > 64) return { ok: false, reason: "refId 必须是 1-64 字符的任务 ID（ct-* / st-* / dispatchId）。", reasonCode: "invalid" };
			task.linkedExec = { domain, refId: ref };
			this.touch(task, "linked_exec", `${domain}:${ref}`);
			return { ok: true, message: `已关联执行任务 ${ref}（${domain}）→ ${taskId}；宿主捕获其终态后自动推进本卡片（成功 → review，失败 → blocked）。` };
		});
	}

	heartbeat(taskId: string, note: string): PanelOutcome {
		return this.mutate((doc) => {
			const task = this.find(doc, taskId);
			if (!task) return { ok: false, reason: `任务 ${taskId} 不存在。`, reasonCode: "not_found" };
			this.touch(task, "heartbeat", note);
			return { ok: true, message: `进度已记录（时间线 ${task.timeline.length}/${MAX_TIMELINE}）。` };
		});
	}

	comment(taskId: string, text: string): PanelOutcome {
		return this.mutate((doc) => {
			const task = this.find(doc, taskId);
			if (!task) return { ok: false, reason: `任务 ${taskId} 不存在。`, reasonCode: "not_found" };
			task.comments.push({ at: this.now(), text: text.slice(0, 500) });
			this.touch(task, "comment");
			return { ok: true, message: `评论已添加（${task.comments.length} 条）。` };
		});
	}

	attach(taskId: string, kind: "artifact" | "file" | "url", ref: string): PanelOutcome {
		return this.mutate((doc) => {
			const task = this.find(doc, taskId);
			if (!task) return { ok: false, reason: `任务 ${taskId} 不存在。`, reasonCode: "not_found" };
			if (task.attachments.length >= 10) return { ok: false, reason: "附件已达 10 个上限。", reasonCode: "limit" };
			if (kind === "artifact" && this.options.artifactExists) {
				const state = this.options.artifactExists(ref);
				if (state !== "ok") {
					return { ok: false, reason: state === "expired" ? `产物引用已过期（TTL）：${ref.slice(0, 24)}…（附件引用给出明确回执）` : `产物不存在：${ref.slice(0, 24)}…`, reasonCode: state };
				}
			}
			if (kind === "file") {
				const exists = this.options.fileExists ? this.options.fileExists(ref) : true;
				if (!exists) return { ok: false, reason: `工作区文件不存在：${ref.slice(0, 100)}`, reasonCode: "not_found" };
			}
			if (kind === "url" && !/^https?:\/\//.test(ref)) return { ok: false, reason: "URL 附件仅接受 http(s)（只存引用，不抓取不执行）。", reasonCode: "invalid" };
			task.attachments.push({ kind, ref: ref.slice(0, 400), addedAt: this.now() });
			this.touch(task, "attached", `${kind}:${ref.slice(0, 60)}`);
			return { ok: true, message: `附件已登记（${kind}，只存引用）。` };
		});
	}

	attachments(taskId: string): PanelOutcome {
		const doc = this.load();
		if (this.foreign) return { ok: false, reason: "跨主体访问：面板不存在或无权访问（0 数据）。", reasonCode: "not_found" };
		const task = this.find(doc, taskId);
		if (!task) return { ok: false, reason: `任务 ${taskId} 不存在。`, reasonCode: "not_found" };
		const lines = task.attachments.length
			? task.attachments.map((entry) => `- [${entry.kind}] ${entry.ref}${this.options.artifactExists && entry.kind === "artifact" && this.options.artifactExists(entry.ref) === "expired" ? "（已过期）" : ""}`).join("\n")
			: "（无附件）";
		return { ok: true, message: `附件清单（${task.attachments.length}）：\n${lines}` };
	}

	scheduleDue(taskId: string, dueAt: number, action: string, repeat?: "once" | "daily" | "weekly"): PanelOutcome {
		return this.mutate((doc) => {
			const task = this.find(doc, taskId);
			if (!task) return { ok: false, reason: `任务 ${taskId} 不存在。`, reasonCode: "not_found" };
			if (!this.options.config.panelDueActions) return { ok: false, reason: "到期动作已关闭（panel.dueActions=false）。", reasonCode: "disabled" };
			if (!Number.isFinite(dueAt) || dueAt <= this.now()) return { ok: false, reason: "dueAt 必须是将来的时间戳。", reasonCode: "invalid" };
			if (!/^remind$|^transition:(todo|in_progress|blocked|review|done|cancelled)$/.test(action)) {
				return { ok: false, reason: "action 必须是 remind 或 transition:<status>（Q-4 一次性语义）。", reasonCode: "invalid" };
			}
			const repeatValue = repeat ?? "once";
			if (!["once", "daily", "weekly"].includes(repeatValue)) {
				return { ok: false, reason: "repeat 必须是 once | daily | weekly。", reasonCode: "invalid" };
			}
			// repeat 非 once 时允许到期后重新登记（周期语义——旧 once 已 fired 不阻塞新周期）。
			if (task.due && !task.due.firedAt && repeatValue === "once") return { ok: false, reason: "该任务已有未决到期动作（每任务至多 1 个）。", reasonCode: "limit" };
			task.due = { dueAt, action, repeat: repeatValue };
			this.touch(task, "scheduled_due", `${action}(${repeatValue})`);
			return { ok: true, message: `到期动作已登记：${new Date(dueAt).toISOString()} → ${action}（${repeatValue}；${repeatValue === "once" ? "触发后恰执行 1 次" : "周期触发逐次推进不重放"}）。` };
		});
	}

	/** 跨主体防御性示例（AC-7 的 0 数据 0 生效）：不同 ownerScope 的实例天然读不到对方文件。 */

	/** BRD-051 R4：/todo 列表（活跃任务优先；终态计数一行；空面板明示）。 */
	renderTodoList(): string {
		const doc = this.load();
		if (this.foreign) return `${ICON.warn} 面板不存在或无权访问。`;
		const active = doc.tasks.filter((task) => task.status !== "done" && task.status !== "cancelled");
		const doneCount = doc.tasks.length - active.length;
		const lines = active.length
			? active.map((task) => `- ${task.id} · ${task.status}${task.linkedExec ? ` · ↳${task.linkedExec.domain}:${task.linkedExec.refId}` : ""} · ${task.title.slice(0, 60)}`)
			: ["（看板无活跃任务）"];
		return [
			`${ICON.status} 任务看板（活跃 ${active.length}${doneCount ? ` · 已归档/取消 ${doneCount}` : ""}）：`,
			...lines,
			"",
			"销项：/todo done <ID> · 取消：/todo cancel <ID> · 详情：/todo <ID>",
		].join("\n");
	}
}

/* ---------------- 到期动作执行器（sweeper 挂点；OBSP-3 口径） ---------------- */

/**
 * 到期扫描：遍历全部面板文件，到期未决动作 → **先原子写 firedAt，再执行推送/流转**
 * （先写后推：重复到期 0 重放；推送失败不重置 firedAt，补推由日志排查——AC-7/TC-46）。
 * 复用 serve 60s sweeper 挂点（模式同 createCodingContainerPruner 的节流 + 一次性触发）。
 */
export async function runDueTaskPanelActions(options: {
	stateDir: string;
	push?: (chatKey: string, text: string) => Promise<void> | void;
	artifactExists?: (artifactId: string) => "ok" | "expired" | "missing";
	now?: () => number;
}): Promise<{ fired: number; failures: number }> {
	const now = options.now ?? Date.now;
	const panelDir = path.join(options.stateDir, "panel");
	let files: string[];
	try {
		files = fs.readdirSync(panelDir).filter((name) => name.endsWith(".json"));
	} catch {
		return { fired: 0, failures: 0 };
	}
	let fired = 0;
	let failures = 0;
	for (const name of files) {
		const file = path.join(panelDir, name);
		let doc: PanelFile;
		try {
			doc = JSON.parse(fs.readFileSync(file, "utf8")) as PanelFile;
		} catch {
			continue;
		}
		let dirty = false;
		for (const task of doc.tasks) {
			if (!task.due || task.due.dueAt > now()) continue;
			// repeat 周期判定：once 看 firedAt（一次即终）；daily/weekly 看 nextDueAt（逐次推进）。
			const isRepeat = task.due.repeat === "daily" || task.due.repeat === "weekly";
			if (!isRepeat && task.due.firedAt !== undefined) continue;
			if (isRepeat && task.due.nextDueAt !== undefined && task.due.nextDueAt > now()) continue;
			// 先原子标记（重复到期 0 重放——即使推送失败也不回滚推进）。
			task.due.firedAt = task.due.firedAt ?? now();
			task.due.lastFiredAt = now();
			if (isRepeat) {
				// 推进 nextDueAt（daily +24h / weekly +7d）。
				const step = task.due.repeat === "daily" ? 86_400_000 : 7 * 86_400_000;
				task.due.dueAt = (task.due.dueAt < now() ? now() : task.due.dueAt) + step;
				task.due.nextDueAt = task.due.dueAt;
			}
			dirty = true;
			const chatKeyHint = doc.chatKey ?? ""; // 新文件内嵌真实 chatKey；无 chatKey 的旧文件跳过推送
			const text = `${ICON.queue} 任务面板到期：「${task.title.slice(0, 60)}」（${task.id}）→ ${task.due.action}`;
			try {
				if (task.due.action === "remind") {
					if (chatKeyHint) await options.push?.(chatKeyHint, text);
				} else if (task.due.action.startsWith("transition:")) {
					const to = task.due.action.slice("transition:".length) as PanelStatus;
					const legal: Record<string, boolean> = { todo: true, in_progress: true, blocked: true, review: true, done: true, cancelled: true };
					if (legal[to]) {
						task.status = to;
						if (to === "done") task.completedAt = now();
						task.revision += 1;
						task.updatedAt = now();
						task.timeline.push({ at: now(), event: "due_transition", note: to });
						if (chatKeyHint) await options.push?.(chatKeyHint, `${text}（已流转 → ${to}）`);
					}
				}
				fired += 1;
			} catch (error) {
				failures += 1;
				log.warn("[task-panel] 到期动作推送失败（firedAt 已标记，不重放）:", (error as Error).message);
			}
		}
		if (dirty) {
			doc.updatedAt = now();
			const result = writeJsonDurable(file, doc);
			if (result.kind !== "committed") failures += 1;
		}
	}
	return { fired, failures };
}

/* ---------------- task_panel 工具 ---------------- */

export interface TaskPanelToolOptions {
	store: TaskPanelStore;
}

export function createTaskPanelTool(options: TaskPanelToolOptions): ToolDefinition {
	const JSON_SCHEMA = { type: "object", properties: {}, additionalProperties: true } as never;
	const text = (message: string, ok = true): { content: Array<{ type: "text"; text: string }>; details: unknown; isError?: boolean } => ({ content: [{ type: "text" as const, text: message }], details: undefined, ...(ok ? {} : { isError: true }) });
	const run = (outcome: PanelOutcome): { content: Array<{ type: "text"; text: string }>; details: unknown; isError?: boolean } => outcome.ok ? text(outcome.message) : text(`${outcome.reasonCode}：${outcome.reason}`, false);
	return {
		name: "task_panel",
		label: "Private task panel",
		description: "This subject's private task panel (kanban equivalent): create/list/get/link/link_exec/block/unblock/heartbeat/request_review/request_changes/comment/attach/attach_url/attachments/schedule_due/start/complete/cancel. Panel tasks are private to this bot+subject; cross-subject access returns zero data. schedule_due fires ONE-shot due actions. link_exec binds a delegated execution (coding ct-* / shell st-* / orca dispatchId) so the host auto-advances the card on its terminal state (success → review, failure → blocked).",
		promptGuidelines: ["多步协作任务用面板跟踪（创建→开始→依赖→阻塞/解除→进度→评审→完成）；到期动作一次性（remind 或流转）。"],
		parameters: JSON_SCHEMA,
		async execute(_toolCallId: string, params: unknown) {
			const input = (params ?? {}) as Record<string, unknown>;
			const op = typeof input.op === "string" ? input.op : "";
			const taskId = typeof input.taskId === "string" ? input.taskId : "";
			const revision = typeof input.expectedRevision === "number" ? input.expectedRevision : undefined;
			switch (op) {
				case "create": {
					const title = typeof input.title === "string" ? input.title : "";
					if (!title.trim()) return text("参数无效：create 需要 title。", false);
					const dependsOn = Array.isArray(input.dependsOn) ? input.dependsOn.filter((d): d is string => typeof d === "string") : undefined;
					const linked = parseLinkedExec({ domain: input.linkedDomain, refId: input.linkedRefId });
					if ((input.linkedDomain !== undefined || input.linkedRefId !== undefined) && !linked) {
						return text("参数无效：linkedDomain 必须是 coding | shell |orca，linkedRefId 必须是 1-64 字符任务 ID。", false);
					}
					return run(options.store.create(title, dependsOn, linked));
				}
				case "list":
				case "get":
					return run(options.store.get(op === "get" ? taskId : undefined));
				case "start":
					return run(options.store.start(taskId, revision));
				case "link": {
					const dependsOn = typeof input.dependsOn === "string" ? input.dependsOn : "";
					if (!dependsOn) return text("参数无效：link 需要 dependsOn（依赖任务 ID）。", false);
					return run(options.store.link(taskId, dependsOn, revision));
				}
				case "link_exec": {
					const linked = parseLinkedExec(input);
					if (!linked) return text("参数无效：link_exec 需要 domain（coding | shell | orca）与 refId（1-64 字符任务 ID）。", false);
					return run(options.store.linkExec(taskId, linked.domain, linked.refId));
				}
				case "block": {
					const reason = typeof input.note === "string" ? input.note : "blocked";
					return run(options.store.block(taskId, revision, reason));
				}
				case "unblock":
					return run(options.store.unblock(taskId, revision));
				case "heartbeat": {
					const note = typeof input.note === "string" ? input.note : "";
					if (!note) return text("参数无效：heartbeat 需要 note（进度说明）。", false);
					return run(options.store.heartbeat(taskId, note));
				}
				case "request_review":
					return run(options.store.requestReview(taskId, revision));
				case "request_changes": {
					const note = typeof input.note === "string" ? input.note : undefined;
					return run(options.store.requestChanges(taskId, revision, note));
				}
				case "comment": {
					const textArg = typeof input.note === "string" ? input.note : "";
					if (!textArg) return text("参数无效：comment 需要 note。", false);
					return run(options.store.comment(taskId, textArg));
				}
				case "complete":
					return run(options.store.complete(taskId, revision));
				case "cancel":
					return run(options.store.cancel(taskId, revision));
				case "attach": {
					const ref = typeof input.ref === "string" ? input.ref : typeof input.filePath === "string" ? input.filePath : typeof input.artifactId === "string" ? input.artifactId : "";
					const kind = typeof input.refKind === "string" && ["artifact", "file", "url"].includes(input.refKind) ? input.refKind as "artifact" | "file" | "url" : (/^https?:\/\//.test(ref) ? "url" : "file");
					if (!ref) return text("参数无效：attach 需要 ref（产物 ID / 工作区文件路径 / URL）。", false);
					return run(options.store.attach(taskId, kind, ref));
				}
				case "attach_url": {
					const url = typeof input.url === "string" ? input.url : "";
					if (!url) return text("参数无效：attach_url 需要 url。", false);
					return run(options.store.attach(taskId, "url", url));
				}
				case "attachments":
					return run(options.store.attachments(taskId));
				case "schedule_due": {
					const dueAt = typeof input.dueAt === "number" ? input.dueAt : Date.parse(String(input.dueAt ?? ""));
					const action = typeof input.action === "string" ? input.action : "";
					if (!Number.isFinite(dueAt) || !action) return text("参数无效：schedule_due 需要 dueAt（时间戳/ISO）与 action（remind | transition:<status>）。", false);
					return run(options.store.scheduleDue(taskId, dueAt, action));
				}
				default:
					return text("参数无效：op 需要 create | list | get | link | link_exec | block | unblock | heartbeat | request_review | request_changes | comment | attach | attach_url | attachments | schedule_due | start | complete | cancel。", false);
			}
		},
	};
}

/* ---------------- BRD-051 R4：宿主终态联动结算 + /todo 宿主直答 ---------------- */

export interface LinkedExecTerminalEvent {
	refId: string;
	domain: LinkedExecDomain;
	ok: boolean;
	/** 结算说明（blocked → blockReason；调用方保证已脱敏）。 */
	note?: string;
}

/** /todo 直答命令形态（宿主 stage-0 解析结果；非 /todo 文本返回 undefined 放行后续阶段）。 */
export type TodoCommand = { kind: "list" | "help" } | { kind: "done" | "cancel" | "show"; taskId: string };

/** /todo 宿主直答解析（list | done <id> | cancel <id> | <id> 详情 | help；非 /todo 文本 → undefined）。 */
export function parseTodoCommand(text: string): TodoCommand | undefined {
	const match = /^\/todo(?:\s+(\S+)(?:\s+(\S+))?)?\s*$/.exec(text.trim());
	if (!match) return undefined;
	const [, op, arg] = match;
	if (!op || op === "list") return { kind: "list" };
	if (op === "help") return { kind: "help" };
	if ((op === "done" || op === "cancel") && arg) return { kind: op, taskId: arg };
	// 裸 id 详情：操作词（done/cancel/list/help）永不当任务 ID；坏参数按 help。
	if (!arg && op !== "done" && op !== "cancel" && /^[\w.-]{4,64}$/.test(op)) return { kind: "show", taskId: op };
	return { kind: "help" };
}

/** /todo 宿主直答渲染（与模型侧 task_panel 同一 store 同一状态机——非法流转诚实回执）。 */
export function renderTodoReply(store: TaskPanelStore, command: TodoCommand): string {
	switch (command.kind) {
		case "help":
			return `${ICON.info} /todo 用法：/todo（看板列表）· /todo <任务ID>（详情）· /todo done <ID>（销项）· /todo cancel <ID>（取消）`;
		case "list":
			return store.renderTodoList();
		case "show": {
			const outcome = store.get(command.taskId);
			return outcome.ok ? outcome.message : outcome.reason;
		}
		case "done": {
			const outcome = store.complete(command.taskId);
			return outcome.ok ? `${ICON.ok} ${outcome.message}` : `${ICON.warn} ${outcome.reason}`;
		}
		case "cancel": {
			const outcome = store.cancel(command.taskId);
			return outcome.ok ? `${ICON.ok} ${outcome.message}` : `${ICON.warn} ${outcome.reason}`;
		}
	}
}

/**
 * BRD-051 R4：宿主终态 → 看板联动结算（serve.ts 各域终态单写点调用）。
 * 直接读 panel/<sanitizeId(chatKey)>.json（宿主特权路径，不经 ownerScope 校验——文件本身
 * 按 chatKey 隔离）；命中 linkedExec（domain+refId 精确匹配）且未结算的非终态卡片：
 * 成功 → review，失败 → blocked + blockReason（todo 等非法直达先落 in_progress——宿主事实
 * 优先于看板礼貌）。**重复事件只结算一次**：linkedExec.settledAt 先查后写，同 refId 重放
 * 0 生效；持久化失败 = 结算不生效（fail-closed，下轮事件可重结算）。返回结算卡片数。
 */
export function settleLinkedExecTasks(stateDir: string, chatKey: string, evt: LinkedExecTerminalEvent, now = Date.now()): number {
	const file = path.join(stateDir, "panel", `${sanitizeId(chatKey)}.json`);
	let doc: PanelFile;
	try {
		doc = JSON.parse(fs.readFileSync(file, "utf8")) as PanelFile;
	} catch {
		return 0;
	}
	let settled = 0;
	let dirty = false;
	const legal: Record<PanelStatus, PanelStatus[]> = {
		todo: ["in_progress", "cancelled"],
		in_progress: ["blocked", "review", "done", "cancelled"],
		blocked: ["in_progress", "cancelled"],
		review: ["in_progress", "done", "cancelled"],
		done: [],
		cancelled: [],
	};
	const to: PanelStatus = evt.ok ? "review" : "blocked";
	for (const task of doc.tasks) {
		const linked = task.linkedExec;
		if (!linked || linked.refId !== evt.refId || linked.domain !== evt.domain) continue;
		// 重复事件只结算一次；但 paused/失败先落 blocked 后，同一任务续跑成功（ok=true → review）允许升级推进。
		if (linked.settledAt !== undefined && !(linked.settledOutcome === "blocked" && to === "review")) continue;
		if (task.status === "done" || task.status === "cancelled") continue; // 终态卡不推进
		if (task.status !== to && !legal[task.status].includes(to)) {
			if (!legal[task.status].includes("in_progress")) continue;
			task.status = "in_progress"; // 宿主事实前置流转（todo/blocked/review → in_progress）
			task.timeline.push({ at: now, event: "linked_exec_stage", note: "终态联动前置流转" });
		}
		if (task.status !== to) task.status = to;
		if (to === "blocked") task.blockReason = (evt.note ?? "关联执行未达成").slice(0, 200);
		else task.blockReason = undefined;
		linked.settledAt = now;
		linked.settledOutcome = to;
		task.revision += 1;
		task.updatedAt = now;
		task.timeline.push({ at: now, event: "linked_terminal", note: `${evt.domain}:${evt.refId} → ${to}` });
		if (task.timeline.length > MAX_TIMELINE) task.timeline.splice(0, task.timeline.length - MAX_TIMELINE);
		settled += 1;
		dirty = true;
	}
	if (!dirty) return settled;
	doc.updatedAt = now;
	try {
		fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
	} catch { /* 写入时再试 */ }
	const result = writeJsonDurable(file, doc);
	if (result.kind !== "committed") {
		log.warn("[task-panel] linked-exec settle persist failed:", sanitizeId(chatKey));
		return 0;
	}
	return settled;
}
