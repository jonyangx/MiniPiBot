import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { promisify } from "node:util";
import { sanitizeId, type AppConfig } from "../config/config.ts";
import { writeJsonDurable } from "../config/durable-write.ts";
import { log } from "../infra/logger.ts";

const execFileAsync = promisify(execFile);

/**
 * BRD-025 编码任务持久化（R1/R6）：pi 编码委派的进度与修改依据持久化。
 *
 * - 记录：`<stateDir>/coding-tasks/<taskId>.json`（0600，writeJsonDurable 原子写）。
 *   有界结构化：goal/plan/描述/证据全部截断，steps/changes/checkpoints 超限丢最旧，
 *   单记录硬上限 RECORD_MAX_BYTES（超出按最旧 steps → changes 逐级裁剪后仍超则拒绝保存）。
 * - 子会话仍 inMemory 即用即弃（装配不变量不变）；本记录只承载「续跑所需最小状态」：
 *   任务身份/主体/目标/计划、工作区身份、基线、已完成步骤、变更清单（pre/post sha）、
 *   检查点引用、验证证据、剩余工作。
 * - 授权：记录绑定 chatKey（与主体一一对应）；load/list 只返回本 chat 的记录，
 *   跨主体查询一律零数据（验收 AC-1：其他主体不能查询任务、差异或恢复记录）。
 * - 恢复面（R3/R5）：computeResumeSurface 用磁盘当前 sha 对账变更清单——
 *   intact（写后未动）/reverted（回到写前）/conflict（外部修改）/missing（外部删除）；
 *   中断步骤的 pending 文件按 sha 三态判定（written-inferred / unwritten / conflict），
 *   与「已写、已恢复、冲突、未写」验收口径逐文件对应。
 * - 检查点实体仍在 `<stateDir>/tmp/checkpoints`（复用 tmp-cleanup 3 天窗口，R6 复用既有
 *   清理机制）；记录只存引用，实体过期时按 R4 明示「恢复受限」，不伪称可回退。
 */

export const CODING_TASKS_DIR = "coding-tasks";

/* ---------------- 有界常量（R1：有界结构化记录） ---------------- */

const GOAL_MAX_CHARS = 8 * 1024;
const PLAN_MAX_CHARS = 4 * 1024;
const TITLE_MAX_CHARS = 120;
const STEP_DESC_MAX_CHARS = 200;
const EVIDENCE_MAX_CHARS = 400;
const SUMMARY_MAX_CHARS = 1024;
export const MAX_STEPS_PER_TASK = 60;
export const MAX_CHANGES_PER_TASK = 120;
export const MAX_CHECKPOINT_REFS = 40;
const RECORD_MAX_BYTES = 256 * 1024;

/* ---------------- 记录类型 ---------------- */

export interface CodingTaskFileEntry {
	path: string;
	preSha256: string | null;
	postSha256: string;
	/** pending = 已登记待写（写前持久化，中断恢复按 sha 三态判定）；written = 确认已写。 */
	state: "pending" | "written";
}

export interface CodingTaskStep {
	index: number;
	kind: "write" | "changeset" | "resume";
	description: string;
	/** confirmed = 全部文件写后未动；unknown = 存在 pending/失败待对账；blocked = 恢复面判定冲突。 */
	status: "confirmed" | "unknown" | "blocked";
	files: CodingTaskFileEntry[];
	/** 写前快照 seq（变更清单回写时引用；tmp/checkpoints 实体可能已过清理期）。 */
	checkpointId?: string;
	evidence?: string;
	at: number;
}

export interface CodingTaskChange {
	path: string;
	/** 写前内容 sha（新文件 null）。 */
	preSha256: string | null;
	postSha256: string;
	/** 写前快照 seq（tmp/checkpoints 实体可能已过清理期——恢复受限按 R4 明示）。 */
	checkpointId?: string;
	at: number;
	step: number;
}

export interface CodingTaskCheckpointRef {
	checkpointId: string;
	at: number;
}

export type CodingTaskStatus = "running" | "paused" | "completed" | "failed" | "cancelled";

export interface CodingTaskRecord {
	schemaVersion: 1;
	id: string;
	chatKey: string;
	/** 发起主体（userid / operator；展示与审计用，授权以 chatKey 为准）。 */
	owner: string;
	title: string;
	goal: string;
	/** BRD-040 R5：执行引擎名（缺省 pi）与跟踪模式（full=含文件 sha/检查点；lite=外部引擎仅元信息）。 */
	engine?: string;
	trackMode?: "full" | "lite";
	lastPhase?: string;
	plan?: string;
	workspaceRoot: string;
	workspaceAlias?: string;
	baseline: { gitHead?: string; capturedAt: number };
	status: CodingTaskStatus;
	steps: CodingTaskStep[];
	changes: CodingTaskChange[];
	checkpoints: CodingTaskCheckpointRef[];
	remaining?: string;
	verification?: string;
	acceptance?: {
		status: import("./verify-acceptance.ts").AcceptanceStatus;
		callId?: string;
		setDigest?: string;
		digest?: string;
		checksRequired?: boolean;
		validatorsChanged?: boolean;
		validatorsConfirmedAt?: number;
	};
	/** 最近一次续跑受阻（可读原因 + 下一步；R3/AC-3）。 */
	resumeBlock?: { code: "permission" | "workspace_identity" | "baseline_drift" | "unknown_side_effect" | "conflict"; reason: string; at: number };
	/** 委派中止（stop/timeout）时在途命令结果未知——续跑需显式确认。 */
	unverifiedRuntime?: boolean;
	createdAt: number;
	updatedAt: number;
	endedAt?: number;
}

/* ---------------- 恢复面（R3/R5：磁盘对账） ---------------- */

export type ChangeState = "intact" | "reverted" | "conflict" | "missing" | "unwritten";

export interface ChangeSurfaceEntry {
	path: string;
	state: ChangeState;
	preSha256: string | null;
	postSha256: string;
	/** pending 文件的 sha 三态推断结果（written/unwritten/conflict/missing）。 */
	pendingInferred?: "written" | "unwritten" | "conflict" | "missing";
}

export type StepVerdict = "confirmed" | "conflicted" | "undone" | "partial";

export interface ResumeSurface {
	entries: ChangeSurfaceEntry[];
	/** 步骤级判定：confirmed=全部 intact；conflicted=存在 conflict/missing；undone=全部 reverted/missing；partial=混合。 */
	steps: Array<{ index: number; kind: CodingTaskStep["kind"]; description: string; verdict: StepVerdict; evidence?: string; at: number }>;
	confirmedSteps: number;
	conflictedSteps: number;
	intact: number;
	conflict: number;
	reverted: number;
	missing: number;
	unwritten: number;
	/** pending 文件按当前磁盘推断为已写（中断前实际落盘）。 */
	inferredWritten: number;
}

function currentShaOf(root: string, relPath: string): string | null {
	try {
		return createHash("sha256").update(fs.readFileSync(path.join(root, relPath))).digest("hex");
	} catch {
		return null;
	}
}

/** pending 文件三态判定（中断恢复核心，验收 AC-2 口径）。 */
function inferPending(entry: CodingTaskFileEntry, current: string | null): NonNullable<ChangeSurfaceEntry["pendingInferred"]> {
	if (current === null) return "missing";
	if (current === entry.postSha256) return "written";
	if (entry.preSha256 !== null && current === entry.preSha256) return "unwritten";
	return "conflict";
}

/**
 * 变更清单 ∪ 在途 pending 步骤文件 × 当前磁盘 → 恢复面。纯函数（只读磁盘），不落盘；
 * resume 流程可选择性把 pending 推断结果回写记录（resolveInterruptedSteps）。
 * pending 且未入变更清单的文件（endStep 未执行即中断）也参与对账——
 * 「已写推断 / 未写 / 冲突」正是验收 AC-2 的中断恢复口径。
 */
export function computeResumeSurface(record: CodingTaskRecord, root: string): ResumeSurface {
	const entries: ChangeSurfaceEntry[] = [];
	const seen = new Set<string>();
	let intact = 0, conflict = 0, reverted = 0, missing = 0, unwritten = 0, inferredWritten = 0;
	const push = (path: string, state: ChangeState, preSha256: string | null, postSha256: string, pendingInferred?: ChangeSurfaceEntry["pendingInferred"]) => {
		if (seen.has(path)) return;
		seen.add(path);
		if (state === "intact") intact++;
		else if (state === "conflict") conflict++;
		else if (state === "reverted") reverted++;
		else if (state === "unwritten") unwritten++;
		else missing++;
		entries.push({ path, state, preSha256, postSha256, ...(pendingInferred ? { pendingInferred } : {}) });
	};
	// 在途 pending 步骤文件（变更清单可能还没有它们——endStep 未执行即中断）。
	for (const step of record.steps) {
		for (const file of step.files) {
			if (file.state !== "pending") continue;
			const inferred = inferPending(file, currentShaOf(root, file.path));
			const state: ChangeState = inferred === "written" ? "intact"
				: inferred === "unwritten" ? "unwritten"
				: inferred === "missing" ? "missing" : "conflict";
			if (inferred === "written") inferredWritten++;
			push(file.path, state, file.preSha256, file.postSha256, inferred);
		}
	}
	// 已确认写入（changes 权威清单）；同路径已在 pending 判定的以 pending 结果为准。
	for (const change of record.changes) {
		const current = currentShaOf(root, change.path);
		if (seen.has(change.path)) continue;
		const state: ChangeState = current !== null && current === change.postSha256 ? "intact"
			: current !== null && change.preSha256 !== null && current === change.preSha256 ? "reverted"
			: current === null ? "missing" : "conflict";
		push(change.path, state, change.preSha256, change.postSha256);
	}
	const byPath = new Map(entries.map((entry) => [entry.path, entry]));
	const steps = record.steps.map((step): ResumeSurface["steps"][number] => {
		const states = step.files.map((file) => byPath.get(file.path)?.state).filter((s): s is ChangeState => s !== undefined);
		const verdict: StepVerdict = !states.length ? "confirmed"
			: states.every((s) => s === "intact") ? "confirmed"
			: states.every((s) => s === "reverted" || s === "missing" || s === "unwritten") ? "undone"
			: states.some((s) => s === "conflict" || s === "missing") ? "conflicted" : "partial";
		return { index: step.index, kind: step.kind, description: step.description, verdict, ...(step.evidence ? { evidence: step.evidence } : {}), at: step.at };
	});
	return {
		entries, steps,
		confirmedSteps: steps.filter((s) => s.verdict === "confirmed").length,
		conflictedSteps: steps.filter((s) => s.verdict === "conflicted").length,
		intact, conflict, reverted, missing, unwritten, inferredWritten,
	};
}

/** 把 pending 文件的 sha 推断结果回写记录（中断步骤结算；返回是否有变更，调用方决定 save）。 */
export function resolveInterruptedSteps(record: CodingTaskRecord, root: string): boolean {
	let mutated = false;
	for (const step of record.steps) {
		for (const file of step.files) {
			if (file.state !== "pending") continue;
			const current = currentShaOf(root, file.path);
			const inferred = inferPending(file, current);
			if (inferred === "written" || inferred === "unwritten") {
				file.state = "written";
				mutated = true;
			} else {
				// conflict/missing 无法自动结算：保持 pending（恢复面对账持续可见），步骤 blocked。
				step.status = "blocked";
				mutated = true;
			}
		}
		if (step.status === "unknown" && step.files.every((file) => file.state === "written")) step.status = "confirmed";
	}
	return mutated;
}

/** 步骤内已写文件 → 变更清单合并（同路径去重——后写覆盖前写，保留原 preSha 与最早检查点引用）。 */
function syncChangesFromSteps(record: CodingTaskRecord): void {
	for (const step of record.steps) {
		for (const file of step.files) {
			if (file.state !== "written") continue;
			const existing = record.changes.find((change) => change.path === file.path);
			if (existing) {
				existing.postSha256 = file.postSha256;
				existing.at = step.at;
				existing.step = step.index;
			} else {
				record.changes.push({
					path: file.path,
					preSha256: file.preSha256,
					postSha256: file.postSha256,
					...(step.checkpointId ? { checkpointId: step.checkpointId } : {}),
					at: step.at,
					step: step.index,
				});
			}
		}
	}
	if (record.changes.length > MAX_CHANGES_PER_TASK) record.changes.shift();
}

/* ---------------- 基线（git HEAD；只读、有界） ---------------- */

/** git HEAD（非 git 仓库/不可用 → undefined；不参与安全边界，仅基线漂移提示）。 */
export async function gitHeadOf(root: string): Promise<string | undefined> {
	try {
		const { stdout } = await execFileAsync("git", ["--no-pager", "rev-parse", "--verify", "HEAD"], {
			cwd: root, timeout: 5000, windowsHide: true, maxBuffer: 4096,
			env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" },
		});
		const head = stdout.trim();
		return /^[0-9a-f]{40}$/.test(head) ? head : undefined;
	} catch {
		return undefined;
	}
}

/* ---------------- 持久化 ---------------- */

function tasksRoot(stateDir: string): string {
	return path.join(stateDir, CODING_TASKS_DIR);
}

function taskFile(stateDir: string, id: string): string {
	// id 由本模块生成（`ct-` 前缀 + 有限字符集）；再 sanitize 兜底路径注入。
	return path.join(tasksRoot(stateDir), `${sanitizeId(id)}.json`);
}

function clampChars(text: string, max: number): string {
	return text.length > max ? `${text.slice(0, max)}…（超长截断）` : text;
}

function truncateForSave(record: CodingTaskRecord): void {
	record.goal = clampChars(record.goal, GOAL_MAX_CHARS);
	if (record.plan) record.plan = clampChars(record.plan, PLAN_MAX_CHARS);
	record.title = record.title.slice(0, TITLE_MAX_CHARS);
	while (record.steps.length > MAX_STEPS_PER_TASK) record.steps.shift();
	for (const step of record.steps) {
		step.description = step.description.slice(0, STEP_DESC_MAX_CHARS);
		if (step.evidence) step.evidence = clampChars(step.evidence, EVIDENCE_MAX_CHARS);
	}
	while (record.changes.length > MAX_CHANGES_PER_TASK) record.changes.shift();
	while (record.checkpoints.length > MAX_CHECKPOINT_REFS) record.checkpoints.shift();
	if (record.remaining) record.remaining = clampChars(record.remaining, SUMMARY_MAX_CHARS);
	if (record.verification) record.verification = clampChars(record.verification, SUMMARY_MAX_CHARS);
}

function readRecord(file: string): CodingTaskRecord | undefined {
	try {
		const doc = JSON.parse(fs.readFileSync(file, "utf8")) as CodingTaskRecord;
		if (!doc || doc.schemaVersion !== 1 || typeof doc.id !== "string" || typeof doc.chatKey !== "string"
			|| typeof doc.workspaceRoot !== "string" || !Array.isArray(doc.steps) || !Array.isArray(doc.changes)) return undefined;
		return doc;
	} catch {
		return undefined;
	}
}

/* ---------------- 持久化桥（子会话工具 → 记录） ---------------- */

/** 子会话写族工具经此把进度写进任务记录（宿主侧实现；失败只降级不抛）。 */
export interface CodingTaskJournal {
	/** false = 记录持久化失败（多文件变更集对它 fail-closed 拒绝）。 */
	readonly persistent: boolean;
	beginStep(input: { kind: CodingTaskStep["kind"]; description: string; checkpointId?: string; files: Array<{ path: string; preSha256: string | null; postSha256: string }> }): number | undefined;
	markFileWritten(stepIndex: number, relPath: string, postSha256: string): void;
	endStep(stepIndex: number, evidence?: string): void;
}

/** 续跑/检查点管理需要的记录只读视图（+ 持久化回退依据）。 */
export interface CodingTaskBridge {
	journal: CodingTaskJournal;
	record: () => CodingTaskRecord | undefined;
	/** 回退持久化依据：checkpointId\0relPath → 该次写入后的内容 sha（R4 持久化记录）。 */
	postShaOf: (checkpointId: string, relPath: string) => string | undefined;
	/** 该路径在本任务中受过管写入（回退资格）。 */
	isManagedPath: (relPath: string) => boolean;
}

export function createTaskBridge(journal: CodingTaskJournal, recordRef: () => CodingTaskRecord | undefined): CodingTaskBridge {
	return {
		journal,
		record: recordRef,
		postShaOf: (checkpointId, relPath) => {
			const record = recordRef();
			return record?.changes.find((change) => change.checkpointId === checkpointId && change.path === relPath)?.postSha256;
		},
		isManagedPath: (relPath) => recordRef()?.changes.some((change) => change.path === relPath) ?? false,
	};
}

/* ---------------- Store ---------------- */

export interface CodingTaskStoreOptions {
	config: Pick<AppConfig, "stateDir" | "codingTasks">;
	now?: () => number;
}

/** 同一服务的各会话共享在途文件名。启动时从正本重建，后续仅跟踪成功写入。 */
const activeByConfig = new WeakMap<CodingTaskStoreOptions["config"], {
	files: Set<string>;
	onFinish: (record: CodingTaskRecord) => void;
}>();

export class CodingTaskStore {
	private readonly options: CodingTaskStoreOptions;
	private readonly now: () => number;

	constructor(options: CodingTaskStoreOptions) {
		this.options = options;
		this.now = options.now ?? Date.now;
	}

	private root(): string {
		return tasksRoot(this.options.config.stateDir);
	}

	private save(record: CodingTaskRecord): { ok: boolean; persistent: boolean } {
		record.updatedAt = this.now();
		truncateForSave(record);
		// 硬上限兜底：有界裁剪后仍超（极端 goal/changes 内容）→ 丢最旧 steps 再试，仍超则放弃。
		for (let attempt = 0; attempt < 4; attempt++) {
			if (Buffer.byteLength(JSON.stringify(record), "utf8") <= RECORD_MAX_BYTES) break;
			record.steps.shift();
			record.changes.shift();
		}
		if (Buffer.byteLength(JSON.stringify(record), "utf8") > RECORD_MAX_BYTES) {
			log.warn("[coding-tasks] record exceeds hard size bound, drop not persisted", { id: record.id });
			return { ok: false, persistent: false };
		}
		try {
			fs.mkdirSync(this.root(), { recursive: true, mode: 0o700 });
		} catch (err) {
			log.warn("[coding-tasks] mkdir failed:", (err as Error).message);
			return { ok: false, persistent: false };
		}
		const result = writeJsonDurable(taskFile(this.options.config.stateDir, record.id), record);
		if (result.kind !== "committed") {
			log.warn("[coding-tasks] durable write not committed:", result.kind, result.reason ?? "");
			return { ok: false, persistent: false };
		}
		const active = activeByConfig.get(this.options.config);
		if (active) {
			const file = taskFile(this.options.config.stateDir, record.id);
			if (record.status === "running" || record.status === "paused") active.files.add(file);
			else active.files.delete(file);
		}
		return { ok: true, persistent: true };
	}

	private nextId(): string {
		for (let attempt = 0; attempt < 16; attempt++) {
			const id = `ct-${Date.now().toString(36)}-${randomBytes(3).toString("hex")}`;
			if (!fs.existsSync(taskFile(this.options.config.stateDir, id))) return id;
		}
		return `ct-${Date.now().toString(36)}-${randomBytes(6).toString("hex")}`;
	}

	/** 本 chat 已结束任务的限额淘汰（R6 空间限额：超 maxPerChat 删最旧已结束记录）。 */
	private prunePerChat(chatKey: string): void {
		const max = this.options.config.codingTasks.maxPerChat;
		// list 新→旧；本次 create 还会 +1 条，超限即从最旧端淘汰。
		const ended = this.list(chatKey).filter((record) => record.endedAt !== undefined);
		for (let i = ended.length; i >= max; i--) {
			const victim = ended[i - 1];
			// 不变量：maxPerChat 配置钳制 ≥ 1（INT_IN(1,100)）且 i ≤ ended.length ⇒ i-1 恒为界内下标；
			// 缺失为不可达防御分支（跳过该轮淘汰）。
			if (!victim) continue;
			try { fs.rmSync(taskFile(this.options.config.stateDir, victim.id), { force: true }); } catch { /* 下轮再试 */ }
		}
	}

	async create(input: {
		chatKey: string;
		owner: string;
		goal: string;
		plan?: string;
		workspaceRoot: string;
		workspaceAlias?: string;
		engine?: string;
		trackMode?: "full" | "lite";
	}): Promise<CodingTaskRecord> {
		const now = this.now();
		const goal = clampChars(input.goal, GOAL_MAX_CHARS);
		const record: CodingTaskRecord = {
			schemaVersion: 1,
			id: this.nextId(),
			chatKey: input.chatKey,
			owner: input.owner,
			// split 按规范恒返回非空数组 ⇒ [0] 必为 string；?. 仅为类型面收窄（不可达分支）。
			title: input.goal.trim().split("\n")[0]?.slice(0, TITLE_MAX_CHARS) || "编码任务",
			goal,
			...(input.engine ? { engine: input.engine } : {}),
			...(input.trackMode ? { trackMode: input.trackMode } : {}),
			...(input.plan ? { plan: clampChars(input.plan, PLAN_MAX_CHARS) } : {}),
			workspaceRoot: input.workspaceRoot,
			...(input.workspaceAlias ? { workspaceAlias: input.workspaceAlias } : {}),
			baseline: { gitHead: await gitHeadOf(input.workspaceRoot), capturedAt: now },
			status: "running",
			steps: [],
			changes: [],
			checkpoints: [],
			createdAt: now,
			updatedAt: now,
		};
		this.prunePerChat(input.chatKey);
		this.save(record);
		return record;
	}

	/** 授权读取（AC-1）：chatKey 不匹配 → undefined（统一零数据，不区分不存在/无权）。 */
	load(taskId: string, viewerChatKey: string): CodingTaskRecord | undefined {
		const record = readRecord(taskFile(this.options.config.stateDir, taskId));
		if (!record || record.chatKey !== viewerChatKey) return undefined;
		return record;
	}

	list(chatKey: string): CodingTaskRecord[] {
		let names: string[] = [];
		try { names = fs.readdirSync(this.root()); } catch { return []; }
		return names.filter((name) => name.endsWith(".json"))
			.map((name) => readRecord(path.join(this.root(), name)))
			.filter((record): record is CodingTaskRecord => record !== undefined && record.chatKey === chatKey)
			.sort((a, b) => b.createdAt - a.createdAt || b.id.localeCompare(a.id));
	}

	/** 服务启动时对账。旧进程可能已产生副作用，续跑前必须核对现场。 */
	startTracking(onFinish: (record: CodingTaskRecord) => void, onHistorical?: (record: CodingTaskRecord) => void): void {
		const active = { files: new Set<string>(), onFinish };
		activeByConfig.set(this.options.config, active);
		for (const record of this.scanInFlight(onHistorical)) {
			active.files.add(taskFile(this.options.config.stateDir, record.id));
			if (record.status === "running") {
				this.finish(record, {
					status: record.trackMode === "lite" ? "failed" : "paused",
					remaining: "进程中断，执行结果未知，请先核对工作区。",
					unverifiedRuntime: true,
					lastPhase: "interrupted",
				});
			}
		}
	}

	listInFlight(): CodingTaskRecord[] {
		const active = activeByConfig.get(this.options.config);
		if (!active) return this.scanInFlight();
		const records: CodingTaskRecord[] = [];
		for (const file of active.files) {
			const record = readRecord(file);
			if (record && (record.status === "running" || record.status === "paused")) records.push(record);
			else active.files.delete(file);
		}
		return records.sort((a, b) => b.createdAt - a.createdAt || b.id.localeCompare(a.id));
	}

	private scanInFlight(onHistorical?: (record: CodingTaskRecord) => void): CodingTaskRecord[] {
		let names: string[] = [];
		try { names = fs.readdirSync(this.root()); } catch { return []; }
		return names.filter((name) => name.endsWith(".json"))
			.map((name) => readRecord(path.join(this.root(), name)))
			.filter((record): record is CodingTaskRecord => {
				if (!record) return false;
				if (record.status === "running") return true;
				onHistorical?.(record);
				return record.status === "paused";
			})
			.sort((a, b) => b.createdAt - a.createdAt || b.id.localeCompare(a.id));
	}

	/** 最近一个可续跑任务（paused/failed/running——running 含进程中断遗留）。 */
	latestResumeable(chatKey: string): CodingTaskRecord | undefined {
		return this.list(chatKey).find((record) => record.status !== "completed" && record.status !== "cancelled");
	}

	/** 持久化桥：beginStep 落盘失败 → persistent=false（多文件变更集 fail-closed 拒绝）。 */
	createJournal(record: CodingTaskRecord): CodingTaskJournal {
		let persistent = true;
		const store = this;
		const saveStep = (mutate: () => void): boolean => {
			mutate();
			const result = store.save(record);
			if (!result.persistent) persistent = false;
			return result.persistent;
		};
		return {
			get persistent() { return persistent; },
			beginStep(input) {
				const index = record.steps.length ? Math.max(...record.steps.map((step) => step.index)) + 1 : 0;
				const step: CodingTaskStep = {
					index, kind: input.kind,
					description: clampChars(input.description, STEP_DESC_MAX_CHARS),
					status: "unknown",
					files: input.files.map((file) => ({ ...file, state: "pending" as const })),
					...(input.checkpointId ? { checkpointId: input.checkpointId } : {}),
					at: store.now(),
				};
				if (input.checkpointId) {
					record.checkpoints.push({ checkpointId: input.checkpointId, at: step.at });
					if (record.checkpoints.length > MAX_CHECKPOINT_REFS) record.checkpoints.shift();
				}
				return saveStep(() => record.steps.push(step)) ? index : undefined;
			},
			markFileWritten(stepIndex, relPath, postSha256) {
				saveStep(() => {
					const step = record.steps.find((entry) => entry.index === stepIndex);
					const file = step?.files.find((entry) => entry.path === relPath && entry.state === "pending");
					if (file) { file.state = "written"; file.postSha256 = postSha256; }
				});
			},
			endStep(stepIndex, evidence) {
				saveStep(() => {
					const step = record.steps.find((entry) => entry.index === stepIndex);
					if (!step) return;
					if (evidence) step.evidence = clampChars(evidence, EVIDENCE_MAX_CHARS);
					if (step.status !== "blocked") step.status = step.files.every((file) => file.state === "written") ? "confirmed" : "unknown";
					// 变更清单合并（同路径去重——后写覆盖前写，保留最新 postSha 与原 preSha）。
					syncChangesFromSteps(record);
				});
			},
		};
	}

	finish(record: CodingTaskRecord, input: { status: CodingTaskStatus; verification?: string; acceptance?: CodingTaskRecord["acceptance"]; remaining?: string; unverifiedRuntime?: boolean; lastPhase?: string }): void {
		record.status = input.status;
		if (input.lastPhase) record.lastPhase = input.lastPhase;
		if (input.verification) record.verification = clampChars(input.verification, SUMMARY_MAX_CHARS);
		if (input.acceptance) {
			record.acceptance = input.acceptance;
			record.remaining = undefined;
			record.unverifiedRuntime = undefined;
		}
		if (input.remaining) record.remaining = clampChars(input.remaining, SUMMARY_MAX_CHARS);
		if (input.unverifiedRuntime) record.unverifiedRuntime = true;
		record.endedAt = input.status === "running" ? undefined : this.now();
		this.save(record);
		if (input.status !== "running") activeByConfig.get(this.options.config)?.onFinish(record);
	}

	setResumeBlock(record: CodingTaskRecord, code: NonNullable<CodingTaskRecord["resumeBlock"]>["code"], reason: string): void {
		record.resumeBlock = { code, reason: clampChars(reason, SUMMARY_MAX_CHARS), at: this.now() };
		record.status = record.status === "running" ? "paused" : record.status;
		record.endedAt = undefined;
		this.save(record);
	}

	clearResumeBlock(record: CodingTaskRecord): void {
		if (record.resumeBlock) delete record.resumeBlock;
		this.save(record);
	}

	/** 中断步骤结算：pending 文件按 sha 三态回写（可判定）+ 变更清单同步并持久化；不可判定保持 pending + 步骤 blocked。 */
	settle(record: CodingTaskRecord, root: string): void {
		if (resolveInterruptedSteps(record, root)) {
			syncChangesFromSteps(record);
			this.save(record);
		}
	}

	/** R6 保留期：清理已结束且超过 retentionDays 的记录（0=关；随每日 sweeper 跑）。 */
	retireExpired(retentionDays: number, now: number = this.now()): number {
		if (!(retentionDays > 0)) return 0;
		const cutoff = now - retentionDays * 86_400_000;
		let removed = 0;
		let names: string[] = [];
		try { names = fs.readdirSync(this.root()); } catch { return 0; }
		for (const name of names) {
			if (!name.endsWith(".json")) continue;
			const record = readRecord(path.join(this.root(), name));
			if (!record) { try { fs.rmSync(path.join(this.root(), name), { force: true }); removed++; } catch { /* 坏文件下一轮再试 */ } continue; }
			const endedAt = record.endedAt ?? record.updatedAt;
			if (record.status === "running" || record.status === "paused" || endedAt >= cutoff) continue;
			try { fs.rmSync(path.join(this.root(), name), { force: true }); removed++; } catch { /* 下轮再试 */ }
		}
		return removed;
	}
}

/* ---------------- 每日保留期清理器（随 serve sweeper；与 session pruner 同构门控） ---------------- */

export interface CodingTaskPruner {
	maybeRun(): Promise<void>;
}

export function createCodingTaskPruner(config: Pick<AppConfig, "stateDir" | "codingTasks" | "tmpCleanup">, now: () => Date = () => new Date()): CodingTaskPruner {
	const store = new CodingTaskStore({ config });
	let lastRunDate = "";
	return {
		async maybeRun(): Promise<void> {
			const nowDate = now();
			const key = `${nowDate.getFullYear()}-${nowDate.getMonth()}-${nowDate.getDate()}`;
			if (key === lastRunDate) return;
			if (nowDate.getHours() < config.tmpCleanup.hour) return;
			lastRunDate = key;
			const days = config.codingTasks.retentionDays;
			if (!(days > 0)) return;
			const removed = store.retireExpired(days, nowDate.getTime());
			if (removed > 0) log.info("[coding-tasks] pruned expired task records", { retentionDays: days, removed });
		},
	};
}

/* ---------------- 展示辅助 ---------------- */

export const CHANGE_STATE_LABEL: Record<ChangeState, string> = {
	intact: "已确认（写后未动）",
	reverted: "已还原（回到写前）",
	conflict: "冲突（外部修改）",
	missing: "缺失（外部删除）",
	unwritten: "未写入（中断，变更未落盘）",
};
