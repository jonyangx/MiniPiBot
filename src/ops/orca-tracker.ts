/**
 * BRD-038 任务跟踪差分（自 orca-bridge.ts 切出，2026-12 >800 行重构）。
 *
 * 职责：BRD-038 任务跟踪差分——发现窗口注册 / 跟踪期差分状态 / agentWait 主动探测 /
 * 终态结算（含邮箱 worker_done 命中 dispatchId 的先结算免重推）/ 心跳汇总与僵尸兜底，
 * 以及跟踪卡渲染（agentWait/心跳/僵尸/结算/丢失）。跟踪表与 lastMutationAt 持久化
 * 仍走桥状态文件（orca-bridge.json，经宿主 writeState 单点）。
 *
 * 依赖单向：orca-bridge → orca-tracker；跟踪块经 OrcaTrackerDeps 窄接口取宿主闭包
 * 状态（state/run/pushCard/recordPendingAsk/pending/titleCache/lastPushAt），不回引
 * orca-bridge。邮箱桥本体（inbox 轮询/推送/seen/句柄保活）在 orca-bridge.ts。
 */
import { log } from "../infra/logger.ts";
import { redactText } from "../infra/redact.ts";
import { channelTag, ICON } from "../chat/ui.ts";

export type OrcaCliRunner = (args: string[]) => Promise<{ ok: boolean; json?: Record<string, unknown>; error?: string }>;

/** ===== BRD-038 任务跟踪通道（分任务跟进、终态即停） ===== */
/** 发现窗口：orca_exec 变更派发（mutation）后在此窗口内做 worker-list 发现扫描。 */
export const DISCOVERY_WINDOW_MS = 30 * 60_000;
/** 心跳汇总卡：跟踪表有在途且超过此时长无任何 orca 推送时推一张。 */
const HEARTBEAT_MS = 10 * 60_000;
/** 僵尸兜底：在途注册超过此时长推一次「长时间无进展」卡（不自动停）。 */
const ZOMBIE_MS = 6 * 3_600_000;
/** 跟踪行连续 N tick 从 worker-list 消失 → task-list 核查后注销。 */
const MISSING_TICKS_LIMIT = 3;
/** 差分发现终态后延迟 N tick 结算，给邮箱 worker_done 全卡让路。 */
const PENDING_SETTLE_TICKS = 2;
/** agentWait 探测预算：每 tick 最多探测 N 个在途（按注册时刻取最老）。 */
const MAX_AGENTWAIT_PROBES = 4;
/** taskId→title 内存缓存上限（title 经 task-list 补，省调用）。 */
const TITLE_CACHE_CAP = 256;
/** worker/task 终态值（观察值 + 宽松别名；未知值按在途续跟——fail-open 不误结算）。 */
const TERMINAL_OK = new Set(["succeeded", "completed", "done", "ok"]);
const TERMINAL_FAIL = new Set(["failed", "error", "errored", "abandoned", "stopped", "denied", "cancelled", "canceled"]);

/** 跟踪表行（持久化；时间均 ISO——Orca 侧无时间戳，耗时由桥自记，BRD-038 RC6）。 */
export interface OrcaTrackedTask {
	dispatchId: string;
	taskId?: string;
	runId?: string;
	title?: string;
	/** ISO 注册时刻（发现时刻 ≈ 派出时刻，差 ≤ 发现窗口）。 */
	registeredAt: string;
	/** ISO 最近一次见到在途/状态变化时刻（心跳/丢失判定基准）。 */
	lastEventAt: string;
	/** 僵尸卡已推（每任务一次）。 */
	longStallNotified?: boolean;
	/** agentWait 卡已推（同一等待期一次；探测到 null 复位）。 */
	waitedNotified?: boolean;
	lastAgentWait?: boolean;
	/** 连续从 worker-list 消失的 tick 数。 */
	missingTicks?: number;
	/** BRD-041 R4 增强：任务级发起单聊 chatKey（隔离多用户，防全局 originChatKey 交叉泄漏）。 */
	originChatKey?: string;
}

/** BRD-041 R5：已推送的待答澄清指针（有界持久化）。 */
export interface OrcaPendingAsk {
	originChatKey?: string;
	msgId: string;
	type: string;
	title: string;
	summary: string;
	pushedAt: string;
}

/** BRD-041 R7：桥健康与推送诊断快照（不含正文敏感内容）。 */
export interface OrcaBridgeDiag {
	health?: "running" | "quiet";
	/** BRD-043 R1：静默原因分类（cli-missing = CLI 缺失/死链；runtime-unavailable = serve 未运行）。 */
	quietReason?: "cli-missing" | "runtime-unavailable";
	lastPollOkAt?: string;
	lastPushOkAt?: string;
	lastPushErrorAt?: string;
	lastPushError?: string;
	deadLetterCount?: number;
}

/** 桥状态（0600 原子写；仅句柄/已见消息 id/跟踪表/待答澄清指针/诊断，无敏感内容）。 */
export interface OrcaBridgeState {
	terminalHandle?: string;
	/** BRD-044 A2：句柄失效事件 ISO 时刻（validateHandle 判亡即记；自愈中三态渲染原料）。 */
	handleLostAt?: string;
	/** BRD-044 A2：句柄重建成功 ISO 时刻（createTerminal 成功即记；重建后「就绪」判据）。 */
	handleRebuiltAt?: string;
	/** BRD-044 A2：句柄失效连续失败计数（重建失败累计；重建成功复位 0）。 */
	handleFailStreak?: number;
	/** 已推送过的消息 id（有界 FIFO；首轮基线也记入）。 */
	seen: string[];
	/** 是否已完成首轮基线（未基线前不逐条风暴推送）。 */
	baselined: boolean;
	/** BRD-038 跟踪表（分任务跟进，终态注销）。 */
	tracked?: OrcaTrackedTask[];
	/** ISO 最近一次 orca_exec 变更派发注记时刻（发现窗口基准）。 */
	lastMutationAt?: string;
	/** BRD-041 R4：最近一次派发窗口内的发起单聊 chatKey（发现新 dispatch 时复制到任务行，窗口过期即清）。 */
	originChatKey?: string;
	/** BRD-041 R4 增强：近期派发发起单聊队列（防止 B 派发覆盖 A 尚未发现的 dispatch）。 */
	pendingOrigins?: Array<{ chatKey: string; at: string }>;
	/** BRD-041 R5：已推送待答澄清指针列表（最多 PENDING_ASKS_CAP 条）。 */
	pendingAsks?: OrcaPendingAsk[];
	/** BRD-041 R7：诊断快照。 */
	diag?: OrcaBridgeDiag;
}

/** ===== BRD-038 跟踪通道助手 ===== */

/** worker-list --json 的行（实测形状：dispatchId/taskId/runId/workerState/dispatchStatus/terminalState，无时间戳）。 */
interface OrcaWorkerRow {
	dispatchId?: string;
	taskId?: string;
	runId?: string;
	workerState?: string;
	dispatchStatus?: string;
	terminalState?: string;
}

function extractWorkers(json: Record<string, unknown> | undefined): OrcaWorkerRow[] {
	const result = json?.result;
	const rows = result && typeof result === "object" ? (result as { workers?: unknown }).workers : undefined;
	if (!Array.isArray(rows)) return [];
	return rows.filter((r): r is OrcaWorkerRow => !!r && typeof r === "object" && typeof (r as OrcaWorkerRow).dispatchId === "string");
}

/** 行终态分类：ok / fail / null（在途或未知——未知按在途续跟，fail-open 不误结算）。 */
function classifyWorkerRow(row: OrcaWorkerRow): "ok" | "fail" | null {
	for (const v of [row.workerState, row.dispatchStatus]) {
		const s = (v ?? "").toLowerCase();
		if (!s) continue;
		if (TERMINAL_OK.has(s)) return "ok";
		if (TERMINAL_FAIL.has(s)) return "fail";
	}
	return null;
}

/** task-list --json（--full --brief）的行：id/status/task_title（orca-tasks 同款教训：不带 --full 只回 3 字段）。 */
function extractTasks(json: Record<string, unknown> | undefined): Array<{ id?: string; status?: string; task_title?: string }> {
	const result = json?.result;
	const rows = result && typeof result === "object" ? (result as { tasks?: unknown }).tasks : undefined;
	if (!Array.isArray(rows)) return [];
	return rows.filter((r): r is { id?: string; status?: string; task_title?: string } => !!r && typeof r === "object");
}

export function clip(text: string, max: number): string {
	const t = text.trim();
	return t.length > max ? `${t.slice(0, max)}…` : t;
}

/** 从 payload 抽取首个非空字符串值。 */
export function pickStr(obj: Record<string, unknown> | undefined, keys: readonly string[]): string | undefined {
	if (!obj) return undefined;
	for (const k of keys) {
		const v = obj[k];
		if (typeof v === "string" && v.trim()) return v.trim();
	}
	return undefined;
}

/** 差分发现的终态等待队列条目（内存态；等邮箱 worker_done 全卡让路，PENDING_SETTLE_TICKS 后兜底简卡）。 */
export interface OrcaPendingSettle {
	task: OrcaTrackedTask;
	verdict: "ok" | "fail";
	rawState: string;
	ticks: number;
}

/** ===== BRD-038 跟踪卡渲染（WeCom markdown 纪律同上：无反引号/空行，redact 脱敏） ===== */

function taskLabel(task: OrcaTrackedTask): string {
	return clip(redactText(task.title ?? task.dispatchId.slice(0, 16)), 60);
}

function elapsedMin(task: OrcaTrackedTask, now: number): number {
	const t = Date.parse(task.registeredAt);
	return Number.isFinite(t) ? Math.max(1, Math.round((now - t) / 60_000)) : 0;
}

/** agentWait 探测卡：worker 停在只有人能答的 prompt 上（邮箱盲区，BRD-038 RC3 / BRD-041 R6 增强）。 */
export function renderAgentWaitCard(task: OrcaTrackedTask, evidence: unknown, workerTail?: string): string {
	const ev = evidence == null ? "" : clip(redactText(typeof evidence === "string" ? evidence : JSON.stringify(evidence)), 300);
	const lines = [`${ICON.question} **${channelTag("orca", task.dispatchId)} 等待人工输入** · ${taskLabel(task)}`,
		`已运行 ${elapsedMin(task, Date.now())} 分钟${ev ? ` · 证据：${ev}` : ""}`];
	if (workerTail?.trim()) {
		lines.push(`现场尾部：${clip(redactText(workerTail.trim().replace(/\s+\n/g, "\n")), 800)}`);
	}
	lines.push("处理：检查澄清/升级通知并答复；或让 bot 执行 worker-read 查看现场");
	return lines.join("\n");
}

/** 心跳汇总卡：静默期有界可见（在途合并一张；跟踪清空自然停止）。 */
export function renderHeartbeatCard(tasks: OrcaTrackedTask[], now: number): string {
	const lines = [`${ICON.notify} **${channelTag("orca")} 任务进行中** · 在途 ${tasks.length}`];
	for (const t of tasks) lines.push(`${channelTag("orca", t.dispatchId)} ${taskLabel(t)} · 已运行 ${elapsedMin(t, now)} 分钟`);
	return lines.join("\n");
}

/** 僵尸兜底卡：每任务一次（不自动停，给用户处置指引）。 */
export function renderZombieCard(task: OrcaTrackedTask, now: number): string {
	return [`${ICON.warn} **${channelTag("orca", task.dispatchId)} 任务长时间无进展** · ${taskLabel(task)}`,
		`已运行 ${Math.round(elapsedMin(task, now) / 60)} 小时 · 排障：worker-read；终止：worker-stop --dispatch ${task.dispatchId}（需审批）`].join("\n");
}

/** 终态结算卡（差分兜底简卡；邮箱 worker_done 全卡优先，先到先推）。 */
export function renderSettleCard(task: OrcaTrackedTask, verdict: "ok" | "fail", rawState: string, now: number): string {
	if (verdict === "ok") {
		return [`${ICON.ok} **${channelTag("orca", task.dispatchId)} 任务完成** · ${taskLabel(task)}`,
			`耗时 ${elapsedMin(task, now)} 分钟 · 任务已结束，停止跟进`].join("\n");
	}
	return [`${ICON.error} **${channelTag("orca", task.dispatchId)} 任务失败** · ${taskLabel(task)}`,
		`Orca 状态: ${clip(redactText(rawState || "unknown"), 40)}`,
		`排障：让 bot 执行 worker-read --dispatch ${task.dispatchId} 查看现场`].join("\n");
}

/** 跟踪丢失卡：行消失且 task-list 无法定性（诚实退出，不虚报终态）。 */
export function renderLostCard(task: OrcaTrackedTask): string {
	return [`${ICON.warn} **${channelTag("orca", task.dispatchId)} 任务跟踪丢失** · ${taskLabel(task)}`,
		"Orca 侧已无此 worker 记录且任务非完成态，停止跟进；可用 /orca tasks 手工核查"].join("\n");
}

/** BRD-041 R6：agentWait 命中时一次性读取 worker-read 尾部（schema v1.4.316：支持 --limit/--full，fail-open，≤800 字符脱敏）。 */
async function fetchWorkerTail(run: OrcaCliRunner, dispatchId: string): Promise<string | undefined> {
	try {
		const r = await run(["orchestration", "worker-read", "--dispatch", dispatchId, "--source", "auto", "--limit", "50", "--json", "--full"]);
		if (!r.ok || !r.json) return undefined;
		const result = r.json.result as Record<string, unknown> | undefined;
		const text = pickStr(result, ["output", "content", "text", "transcript", "tail"]) ?? "";
		if (!text) return undefined;
		return text.slice(-800);
	} catch {
		return undefined;
	}
}

/** 邮箱终态结算：worker_done payload 命中 pending 等待队列、跟踪表或待答 wait 指针即注销（防差分重推与陈旧指针）。 */
export function settleByMail(state: OrcaBridgeState, pending: Map<string, OrcaPendingSettle>, dispatchId: string): void {
	pending.delete(dispatchId); // 差分等待中的简卡被邮箱全卡取代
	if (state.pendingAsks?.length) {
		state.pendingAsks = state.pendingAsks.filter((a) => a.msgId !== `wait:${dispatchId}`);
	}
	const before = state.tracked?.length ?? 0;
	if (!before) return;
	state.tracked = state.tracked?.filter((t) => t.dispatchId !== dispatchId);
	if ((state.tracked?.length ?? 0) !== before) {
		log.info("[orca-bridge] 邮箱终态结算跟踪任务（差分免重推）", { dispatchId: dispatchId.slice(0, 24) });
	}
}

/** BRD-038 跟踪通道依赖窄接口（宿主 startOrcaBridge 注入；状态与队列由宿主持有，跟踪侧原位读写）。 */
export interface OrcaTrackerDeps {
	stateDir: string;
	state: OrcaBridgeState;
	run: OrcaCliRunner;
	/** 持久化桥状态（宿主 writeState 单点）。 */
	writeState: (stateDir: string, state: OrcaBridgeState) => void;
	/** 推送跟踪卡（宿主 pushCard：目标解析/降级重试/诊断全继承）。 */
	pushCard: (text: string, dispatchId?: string) => Promise<void>;
	/** 记录待答指针并回注主会话（宿主 recordPendingAsk）。 */
	recordPendingAsk: (ask: OrcaPendingAsk, kind: string, dispatchId?: string) => void;
	/** 最近推送时刻（含邮箱通道；心跳可见性判定）。 */
	getLastPushAt: () => number;
	/** 差分终态等待队列（桥实例私有，跨 tick 存续；与 settleByMail 共享同一 Map）。 */
	pending: Map<string, OrcaPendingSettle>;
	/** taskId→title 缓存（task-list 补全，省调用；有界 FIFO）。 */
	titleCache: Map<string, string>;
	/** BRD-043 R8③：终态结算回注（差分简卡路径；宿主注入 onSettled→router.note）。缺省无操作。 */
	onSettled?: (evt: { chatKey: string; dispatchId: string; verdict: "ok" | "fail"; title?: string }) => void;
}

/** BRD-038 跟踪通道：窗口发现注册 → 差分（终态 pending / agentWait 探测 / 僵尸）→ pending 结算 → 心跳。 */
export async function runTrackerTick(deps: OrcaTrackerDeps): Promise<void> {
	const { stateDir, state, run, writeState, pushCard, recordPendingAsk, pending, titleCache, getLastPushAt, onSettled } = deps;
	const now = Date.now();
	const tracked = state.tracked ?? (state.tracked = []);
	const windowOpen = state.lastMutationAt ? now - Date.parse(state.lastMutationAt) < DISCOVERY_WINDOW_MS : false;
	// 发现窗口关闭后清理临时 originChatKey 与 pendingOrigins，杜绝陈旧全局目标劫持。
	if (!windowOpen && (state.originChatKey || state.pendingOrigins?.length)) {
		state.originChatKey = undefined;
		state.pendingOrigins = [];
		writeState(stateDir, state);
	}
	// 零开销出口：无跟踪任务且无发现窗口（「任务结束后停止」的落地形态）。
	if (!tracked.length && !windowOpen) return;

	const res = await run(["orchestration", "worker-list", "--json", "--full", "--limit", "100"]);
	if (!res.ok) return; // Orca 不可达：整 tick 静默（跟踪不清零不误结算，与邮箱 quiet 同口径）
	const rows = extractWorkers(res.json);
	const byDispatch = new Map(rows.filter((r) => !!r.dispatchId).map((r) => [r.dispatchId as string, r]));
	let dirty = false;

	// ① 发现窗口注册：只注册在途行（终态行不跟踪；按 FIFO 认领 pendingOrigins 防 B 覆盖 A）。
	if (windowOpen) {
		for (const row of rows) {
			const id = row.dispatchId;
			if (!id || tracked.some((t) => t.dispatchId === id) || pending.has(id) || classifyWorkerRow(row)) continue;
			const claimedOrigin = state.pendingOrigins?.shift()?.chatKey ?? state.originChatKey;
			tracked.push({
				dispatchId: id, taskId: row.taskId, runId: row.runId,
				title: row.taskId ? titleCache.get(row.taskId) : undefined,
				registeredAt: new Date().toISOString(), lastEventAt: new Date().toISOString(),
				...(claimedOrigin ? { originChatKey: claimedOrigin } : {}),
			});
			log.info("[orca-bridge] 跟踪新派发任务", { dispatchId: id.slice(0, 24), taskId: row.taskId?.slice(0, 24) });
			dirty = true;
		}
		// title 补全：无 title 的跟踪行经 task-list 取（每 tick ≤2 run；任务行恒带 --full，否则只回 3 字段）。
		const needTitle = tracked.filter((t) => !t.title && t.taskId);
		const runIds = [...new Set(needTitle.map((t) => t.runId).filter((x): x is string => !!x))].slice(0, 2);
		for (const runId of runIds) {
			const tr = await run(["orchestration", "task-list", "--run", runId, "--json", "--full", "--brief"]);
			if (!tr.ok) continue;
			for (const t of extractTasks(tr.json)) {
				if (typeof t.id === "string" && typeof t.task_title === "string" && t.task_title) {
					if (titleCache.size >= TITLE_CACHE_CAP) {
						const first = titleCache.keys().next().value;
						if (first !== undefined) titleCache.delete(first);
					}
					titleCache.set(t.id, t.task_title);
				}
			}
		}
		for (const t of needTitle) {
			const title = t.taskId ? titleCache.get(t.taskId) : undefined;
			if (title) { t.title = title; dirty = true; }
		}
	}

	// ② 差分：终态 → pending 队列（延迟让路邮箱）；在途 → agentWait/僵尸路径。
	const candidates: OrcaTrackedTask[] = [];
	for (const task of [...tracked]) {
		if (pending.has(task.dispatchId)) continue;
		const row = byDispatch.get(task.dispatchId);
		if (!row) {
			task.missingTicks = (task.missingTicks ?? 0) + 1;
			dirty = true;
			if (task.missingTicks >= MISSING_TICKS_LIMIT) {
				// 行消失定性结算：task-list 证实终态 → 结算卡；否则「跟踪丢失」卡注销（不虚报）。
				let proven: "ok" | "fail" | null = null;
				let raw = "";
				if (task.runId && task.taskId) {
					const tr = await run(["orchestration", "task-list", "--run", task.runId, "--json", "--full", "--brief"]);
					if (tr.ok) {
						const t = extractTasks(tr.json).find((x) => x.id === task.taskId);
						const s = (t?.status ?? "").toLowerCase();
						if (TERMINAL_OK.has(s)) { proven = "ok"; raw = t?.status ?? ""; }
						else if (TERMINAL_FAIL.has(s)) { proven = "fail"; raw = t?.status ?? ""; }
					}
				}
				if (proven) await pushCard(renderSettleCard(task, proven, raw, now), task.dispatchId);
				else await pushCard(renderLostCard(task), task.dispatchId);
				// BRD-043 R8③：行消失定性结算同样回注终态事实（proven 路径；lost 不注——无终态事实）。
				if (proven && onSettled) {
					try { onSettled({ chatKey: task.originChatKey ?? "", dispatchId: task.dispatchId, verdict: proven, title: task.title }); }
					catch (err) { log.warn("[orca-bridge] onSettled failed:", (err as Error).message); }
				}
				const idx = tracked.findIndex((t) => t.dispatchId === task.dispatchId);
				if (idx >= 0) tracked.splice(idx, 1);
				if (state.pendingAsks) state.pendingAsks = state.pendingAsks.filter((a) => a.msgId !== `wait:${task.dispatchId}`);
				log.info("[orca-bridge] 跟踪行消失注销", { dispatchId: task.dispatchId.slice(0, 24), proven: proven ?? "lost" });
			}
			continue;
		}
		if (task.missingTicks) { task.missingTicks = 0; dirty = true; }
		task.lastEventAt = new Date().toISOString();
		const verdict = classifyWorkerRow(row);
		if (verdict) {
			pending.set(task.dispatchId, { task, verdict, rawState: row.workerState ?? row.dispatchStatus ?? "", ticks: 0 });
			log.info("[orca-bridge] 跟踪任务到终态（pending 邮箱让路）", { dispatchId: task.dispatchId.slice(0, 24), verdict });
			continue;
		}
		candidates.push(task);
		if (!task.longStallNotified && now - Date.parse(task.registeredAt) > ZOMBIE_MS) {
			try {
				await pushCard(renderZombieCard(task, now), task.dispatchId);
				task.longStallNotified = true;
				dirty = true;
			} catch (err) {
				log.warn("[orca-bridge] 僵尸卡推送失败（下轮重试）:", (err as Error).message);
			}
		}
	}

	// ③ agentWait 主动探测：在途按注册时刻取最老 N 个；absent（undefined）不动 flag（schema：absent ≠ 没在等）。
	const probes = candidates.sort((a, b) => Date.parse(a.registeredAt) - Date.parse(b.registeredAt)).slice(0, MAX_AGENTWAIT_PROBES);
	for (const task of probes) {
		const r = await run(["orchestration", "worker-show", "--dispatch", task.dispatchId, "--json"]);
		if (!r.ok) continue;
		const obs = (r.json?.result as { observation?: unknown } | undefined)?.observation;
		const wait = obs && typeof obs === "object" ? (obs as { agentWait?: unknown }).agentWait : undefined;
		if (wait === undefined) continue;
		if (task.lastAgentWait !== Boolean(wait)) {
			task.lastAgentWait = Boolean(wait);
			dirty = true;
		}
		if (!wait && state.pendingAsks) state.pendingAsks = state.pendingAsks.filter(a => a.msgId !== `wait:${task.dispatchId}`);
		if (wait) {
			if (!task.waitedNotified) {
				try {
					const tail = await fetchWorkerTail(run, task.dispatchId);
					const card = renderAgentWaitCard(task, wait, tail);
					await pushCard(card, task.dispatchId);
					task.waitedNotified = true;
					dirty = true;
					recordPendingAsk({
						msgId: `wait:${task.dispatchId}`,
						type: "agentWait",
						title: taskLabel(task),
						summary: `[orca] worker 等待人工输入（${task.dispatchId} · ${taskLabel(task)}）${tail ? `；现场尾部：${clip(redactText(tail).replace(/\s+/g, " "), 240)}` : ""}；必要时用 orca_exec 执行 worker-read --dispatch ${task.dispatchId} 查看现场并答复。`,
						pushedAt: new Date().toISOString(),
					}, "agentWait", task.dispatchId);
				} catch (err) {
					log.warn("[orca-bridge] agentWait 卡推送失败（下轮重试）:", (err as Error).message);
				}
			}
		} else if (task.waitedNotified) {
			task.waitedNotified = false; // 等待解除复位（再次等待可再推）
			dirty = true;
		}
	}

	// ④ pending 结算：邮箱未到才推简卡（先到先推，后到不重推）。
	for (const [id, p] of [...pending]) {
		p.ticks += 1;
		if (p.ticks < PENDING_SETTLE_TICKS) continue;
		await pushCard(renderSettleCard(p.task, p.verdict, p.rawState, now), id);
		const idx = tracked.findIndex((t) => t.dispatchId === id);
		if (idx >= 0) tracked.splice(idx, 1);
		if (state.pendingAsks) state.pendingAsks = state.pendingAsks.filter((a) => a.msgId !== `wait:${id}`);
		pending.delete(id);
		log.info("[orca-bridge] 跟踪任务结算注销", { dispatchId: id.slice(0, 24), verdict: p.verdict });
		// BRD-043 R8③：差分简卡结算同样回注终态事实（邮箱全卡路径在 orca-bridge settleByMail 调用侧）。
		if (onSettled) {
			try { onSettled({ chatKey: p.task.originChatKey ?? "", dispatchId: id, verdict: p.verdict, title: p.task.title }); }
			catch (err) { log.warn("[orca-bridge] onSettled failed:", (err as Error).message); }
		}
		dirty = true;
	}

	// ⑤ 心跳：静默期有界可见（lastPushAt 含邮箱通道；lastPushAt=0 使注册后首张卡立即确认「进行中」）。
	const inflight = tracked.filter((t) => !pending.has(t.dispatchId));
	if (inflight.length && now - getLastPushAt() > HEARTBEAT_MS) {
		await pushCard(renderHeartbeatCard(inflight, now));
	}
	if (dirty) writeState(stateDir, state);
}
