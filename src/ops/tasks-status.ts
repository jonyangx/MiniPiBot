/**
 * BRD-049 R1：`/tasks` 统一在途任务视图（宿主直答，只读聚合，不新增状态存储）。
 *
 * - 聚合五域在途态：本机编码（ActiveCodingTracker + 任务记录在途项）、shell_task
 *   （在途 + 等审批步，拾起 BRD-028 R8 面板语义）、orca（桥状态文件跟踪表 + worker
 *   在途，桥未启用明示「未启用」）、workflow（绑定版本运行态）、定时任务（下次触发
 *   + 最近一次结果）。
 * - 各域数据源均为既有单点现读；渲染遵循 ui.ts 符号词典与「关键摘要不贴原文」纪律
 *   （标签一律 redactText（凭据形态）+ scrubTaskText（临时路径）→ clip，不承载命令
 *   原文/输出/临时路径）。
 * - 时效标注沿 BRD-043 R7③ 纪律：每域区块附「数据截至 <时刻>」。
 * - 仅单聊管理员可用（serve-inbound 门禁）；`/tasks <域>` 下钻单域详情。
 */
import fs from "node:fs";
import path from "node:path";
import type { AppConfig } from "../config/config.ts";
import { sanitizeId } from "../config/config.ts";
import type { ActiveCodingTask } from "../chat/coding-tracker.ts";
import { formatCodingElapsed, PHASE_LABEL, tagForCodingTask } from "../chat/coding-tracker.ts";
import type { CodingTaskRecord } from "../chat/coding-task-store.ts";
import type { ShellTaskRecord } from "../chat/shell-task.ts";
import { redactText } from "../infra/redact.ts";
import { channelTag, ICON } from "../chat/ui.ts";
import { readBridgeState } from "./orca-bridge.ts";
import { readEaseBridgeState } from "./ease-bridge.ts";
import { readSwarmBridgeState, type SwarmBridgeStatus } from "./swarm-bridge.ts";
import { scrubTaskText } from "./task-notify.ts";
import type { OrcaTrackedTask } from "./orca-tracker.ts";

/* ---------------- 类型 ---------------- */

export type TaskDomain = "coding" | "shell" | "orca" | "swarm" | "workflow" | "jobs" | "ease";

/** 各域数据源窄接口（serve 注入既有单点现读；测试注入 fake——纯函数聚合零副作用）。 */
export interface TasksStatusDeps {
	history?: import("./task-history.ts").TaskHistory;
	workflowRuns?: () => import("./workflow-runs.ts").WorkflowRun[];
	config: Pick<AppConfig, "stateDir" | "orca" | "ease" | "wecom" | "task"> & Partial<Pick<AppConfig, "swarm">>;
	coding?: { listAll(): ActiveCodingTask[] };
	/** 任务记录在途项（status running/paused 未结束）；与 tracker 去重后并入编码域。 */
	codingRecords?: { listInFlight(): CodingTaskRecord[] };
	shell?: { listInFlight(): ShellTaskRecord[] };
	swarm?: { status(): SwarmBridgeStatus };
	workflow?: { overview(): WorkflowTaskOverview };
	jobs?: { status(): CronJobStatus[] };
}

export interface WorkflowTaskOverview {
	/** 已启用（active）的定时工作流数。 */
	activeCount: number;
	/** 在途运行（execution claimed/running）。 */
	inflightRuns: Array<{ jobId: string; runId: string; execution: string; startedAt: number }>;
	/** 下次触发（active 任务）。 */
	nextRuns: Array<{ jobId: string; nextAt: number }>;
}

export interface CronJobStatus {
	name: string;
	intervalMs: number;
	/** 最近一次触发时刻（未运行过 = undefined）。 */
	lastRunAt?: number;
	/** 最近一次结果（成功/失败；只存脱敏标记 + 时间戳，不存输出）。 */
	lastOk?: boolean;
	/** 正在执行（overlap guard busy）。 */
	inFlight: boolean;
}

/* ---------------- 解析 ---------------- */

export function parseTasksCommand(text: string): { kind: "overview" } | { kind: "domain"; domain: TaskDomain } | { kind: "help" }
	| { kind: "history"; mode: "recent" | "failed" | "missed" | "show"; arg?: string } | null {
	const t = text.trim();
	if (!/^\/tasks(?:\s|$)/i.test(t)) return null;
	const history = /^\/tasks\s+(recent|failed|missed)(?:\s+([1-9]\d{0,3}))?$/i.exec(t);
	if (history) return { kind: "history", mode: history[1]!.toLowerCase() as "recent" | "failed" | "missed", arg: history[2] };
	const show = /^\/tasks\s+show\s+([a-z0-9_-]{1,128})$/i.exec(t);
	if (show) return { kind: "history", mode: "show", arg: show[1] };
	const rest = t.replace(/^\/tasks/i, "").trim().toLowerCase();
	if (rest === "help" || rest === "-h" || rest === "--help") return { kind: "help" };
	if (!rest) return { kind: "overview" };
	if (/^(recent|failed|missed|show)\b/.test(rest)) return { kind: "help" };
	if (!/^[a-z]+$/.test(rest)) return null;
	if (rest === "coding" || rest === "shell" || rest === "orca" || rest === "swarm" || rest === "workflow" || rest === "jobs" || rest === "ease") {
		return { kind: "domain", domain: rest };
	}
	return null;
}

/* ---------------- 渲染辅助 ---------------- */

function fmtAsOf(ms: number | undefined): string {
	if (ms === undefined || !Number.isFinite(ms)) return "未知";
	const d = new Date(ms);
	const p = (n: number): string => String(n).padStart(2, "0");
	return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

const clip = (s: string, max = 48): string => {
	const t = s.trim();
	return t.length > max ? `${t.slice(0, max)}…` : t;
};

/** 目标标签渲染单点：redactText（凭据形态擦除）→ scrubTaskText（临时路径擦除）→ clip。 */
const labelOf = (stateDir: string, s: string | undefined, max = 48): string =>
	clip(scrubTaskText(redactText(s ?? ""), stateDir), max) || "（无标签）";

const DOMAIN_BADGE: Record<TaskDomain, string> = {
	coding: "编码",
	shell: "shell",
	orca: channelTag("orca"),
	swarm: channelTag("swarm"),
	workflow: "定时工作流",
	jobs: "定时任务",
	ease: channelTag("ease"),
};

export const TASKS_USAGE = `用法：/tasks（在途总览）· /tasks <coding|shell|orca|swarm|workflow|jobs|ease>（单域详情）
/tasks <recent|failed|missed> [页码] · /tasks show <任务ID>`;

/* ---------------- 六域取数与渲染 ---------------- */

/** /tasks 无参：在途总览（各域区块恒展示 + 数据截至时刻；各域空态自行明示）。 */
export function renderTasksOverview(deps: TasksStatusDeps, now = Date.now(), inboxCount = 0, panelLine?: string): string {
	const lines: string[] = [`${ICON.status} 在途任务总览（数据截至 ${fmtAsOf(now)}）`];
	if (inboxCount > 0) lines.push(`${ICON.alert} 当前有 ${inboxCount} 项待你裁决阻塞任务推进（发 /inbox 查看并处理）`);
	for (const domain of ["coding", "shell", "orca", "swarm", "workflow", "jobs", "ease"] as const) {
		lines.push(`── ${DOMAIN_BADGE[domain]} ──`);
		lines.push(renderDomainBlock(deps, domain, now));
	}
	// BRD-051 R4：看板摘要行（仅当存在活跃/临期条目时展示——空看板零噪音）。
	if (panelLine) lines.push("", panelLine);
	lines.push("", TASKS_USAGE);
	return lines.join("\n");
}

/**
 * BRD-051 R4：任务看板摘要行（/tasks 总览底部；读请求会话的 panel 文件现算）。
 * 仅当存在 in_progress/blocked/review 活跃条目或 24h 内到期条目时返回一行摘要；
 * 空看板/无文件 → undefined（零噪音）。
 */
export function panelBoardSummary(stateDir: string, chatKey: string, now = Date.now()): string | undefined {
	const file = path.join(stateDir, "panel", `${sanitizeId(chatKey)}.json`);
	let doc: import("../chat/task-panel.ts").PanelFile;
	try {
		doc = JSON.parse(fs.readFileSync(file, "utf8")) as import("../chat/task-panel.ts").PanelFile;
	} catch {
		return undefined;
	}
	const counts = { in_progress: 0, blocked: 0, review: 0, todo: 0 };
	let dueSoon = 0;
	for (const task of doc.tasks) {
		if (task.status in counts) counts[task.status as keyof typeof counts] += 1;
		if (task.due && task.due.dueAt > now && task.due.dueAt <= now + 24 * 60 * 60_000 && task.due.firedAt === undefined) dueSoon += 1;
	}
	const active = counts.in_progress + counts.blocked + counts.review + counts.todo;
	if (!active && !dueSoon) return undefined;
	const parts: string[] = [];
	if (counts.in_progress) parts.push(`进行中 ${counts.in_progress}`);
	if (counts.blocked) parts.push(`阻塞 ${counts.blocked}`);
	if (counts.review) parts.push(`待验收 ${counts.review}`);
	if (counts.todo) parts.push(`待办 ${counts.todo}`);
	if (dueSoon) parts.push(`24h 内到期 ${dueSoon}`);
	return `── ${ICON.queue} 任务看板 ── ${parts.join(" · ")}（/todo 查看）`;
}

/** 单域渲染（每行「域徽章 + 目标标签 + 阶段 + 已耗时 + 数据截至」）。 */
export function renderTasksDomain(deps: TasksStatusDeps, domain: TaskDomain, now = Date.now()): string {
	const lines: string[] = [`${ICON.status} ${DOMAIN_BADGE[domain]} · ${domainDesc(domain)}（数据截至 ${fmtAsOf(now)}）`];
	lines.push(renderDomainBlock(deps, domain, now));
	lines.push("", TASKS_USAGE);
	return lines.join("\n");
}

function domainDesc(domain: TaskDomain): string {
	switch (domain) {
		case "coding": return "本机编码委派（/code）";
		case "shell": return "Shell 运维任务（shell_task）";
		case "orca": return "后台编排 worker";
		case "swarm": return "bot-swarm-dsh 出站协同桥";
		case "workflow": return "企微定时工作流";
		case "jobs": return "本机定时任务（jobs.json）";
		case "ease": return "ease/OmniSight 盯守会话";
	}
}

/** 单域区块正文（恒返回字符串——空态/未启用/未接入均有明示文案，绝不留白）。 */
function renderDomainBlock(deps: TasksStatusDeps, domain: TaskDomain, now: number): string {
	switch (domain) {
		case "coding": return renderCodingBlock(deps, now);
		case "shell": return renderShellBlock(deps, now);
		case "orca": return renderOrcaBlock(deps, now);
		case "swarm": return renderSwarmBlock(deps, now);
		case "workflow": return renderWorkflowBlock(deps, now);
		case "jobs": return renderJobsBlock(deps, now);
		case "ease": return renderEaseBlock(deps, now);
	}
}

/* ---------------- 编码域 ---------------- */

function renderCodingBlock(deps: TasksStatusDeps, now: number): string {
	if (!deps.coding || !deps.codingRecords) return `${ICON.info} 未接入（服务形态缺依赖）。`;
	const active = deps.coding.listAll();
	const lines: string[] = [];
	for (const t of active) {
		const elapsed = formatCodingElapsed(now - t.startedAt);
		const idleSec = Math.max(0, Math.floor((now - t.lastEventAt) / 1000));
		const phase = PHASE_LABEL[t.phase] ?? t.phase;
		const parts = [`${tagForCodingTask(t)} ${labelOf(deps.config.stateDir, t.taskId, 40)} · ${phase} · 已运行 ${elapsed}`];
		if (t.currentAction) parts.push(`最近动作：${labelOf(deps.config.stateDir, t.currentAction, 60)}`);
		else parts.push(`最近事件 ${idleSec} 秒前`);
		if (t.background) parts.push("后台模式");
		lines.push(`• ${parts.join(" · ")} · 数据截至 ${fmtAsOf(t.lastEventAt)}`);
	}
	// 任务记录在途项（与 tracker 去重——running 记录恒有对应 tracker 行；仅补 paused/遗留）。
	const trackerIds = new Set(active.map((t) => t.taskId));
	for (const r of deps.codingRecords?.listInFlight() ?? []) {
		if (trackerIds.has(r.id)) continue;
		const elapsed = formatCodingElapsed(now - (r.updatedAt ?? r.createdAt));
		const state = r.status === "paused" ? `已暂停（/code resume ${r.id}${r.unverifiedRuntime ? " --confirm，先核对现场" : ""} 续跑）` : r.status;
		lines.push(`• ${channelTag("pi")} ${labelOf(deps.config.stateDir, r.title, 40)} · ${r.id} · ${state} · 已记录 ${elapsed} · 数据截至 ${fmtAsOf(r.updatedAt)}`);
	}
	if (!lines.length) return `${ICON.info} 无在途。`;
	return lines.join("\n");
}

/* ---------------- shell 域 ---------------- */

function renderShellBlock(deps: TasksStatusDeps, now: number): string {
	if (!deps.shell) return `${ICON.info} 未接入（服务形态缺依赖）。`;
	const records = deps.shell.listInFlight();
	if (!records.length) return `${ICON.info} 无在途。`;
	return records.map((r) => {
		const awaiting = r.steps.filter((s) => s.status === "awaiting_approval").length;
		const done = r.steps.filter((s) => s.status === "done").length;
		const stage = awaiting ? `${done}/${r.steps.length} 步完成 · ${awaiting} 步等审批` : `${done}/${r.steps.length} 步完成`;
		return `• ${ICON.shell} ${labelOf(deps.config.stateDir, r.goal, 40)} · ${r.id} · ${stage} · 已运行 ${formatCodingElapsed(now - r.createdAt)} · 数据截至 ${fmtAsOf(r.updatedAt)}`;
	}).join("\n");
}

/* ---------------- orca 域 ---------------- */

function renderOrcaBlock(deps: TasksStatusDeps, now: number): string {
	if (!deps.config.orca.bridgeEnabled) return `${ICON.info} 桥未启用（设 orca.bridgeEnabled=true 或 MINIPIBOT_ORCA_BRIDGE=1 开启）。`;
	const state = readBridgeState(deps.config.stateDir);
	const tracked = state.tracked ?? [];
	if (!tracked.length) return `${ICON.info} 无在途 worker（桥已启用）。`;
	return tracked.map((t) => orcaRow(deps, t, now, state)).join("\n");
}

function orcaRow(deps: TasksStatusDeps, t: OrcaTrackedTask, now: number, state: { diag?: { lastPollOkAt?: string } }): string {
	const elapsedMin = (() => {
		const ts = Date.parse(t.registeredAt);
		return Number.isFinite(ts) ? Math.max(1, Math.round((now - ts) / 60_000)) : 0;
	})();
	const asOf = (() => {
		const ev = Date.parse(t.lastEventAt);
		const poll = state.diag?.lastPollOkAt ? Date.parse(state.diag.lastPollOkAt) : undefined;
		const best = Number.isFinite(ev) ? ev : Number.isFinite(poll as number) ? (poll as number) : undefined;
		return fmtAsOf(best);
	})();
	return `• ${channelTag("orca", t.dispatchId.slice(0, 20))} ${labelOf(deps.config.stateDir, t.title ?? t.dispatchId.slice(0, 16), 40)} · 已运行 ${elapsedMin} 分钟 · 数据截至 ${asOf}`;
}

/* ---------------- ease 域（BRD-052 R8） ---------------- */

function renderEaseBlock(deps: TasksStatusDeps, now: number): string {
	if (!deps.config.ease?.bridgeEnabled) return `${ICON.info} 桥未启用（设 ease.bridgeEnabled=true 或 MINIPIBOT_EASE_BRIDGE=1 开启）。`;
	const state = readEaseBridgeState(deps.config.stateDir);
	const tracked = state.sessions ?? [];
	const lines: string[] = [];
	// 通道与登录态行（空态也明示——绝不静默留白）。
	const mode = state.diag?.eventsMode === "cursor" ? "事件档" : state.diag?.eventsMode === "legacy" ? "monitor 档（事件待上游契约）" : "monitor 档";
	const easeState = state.diag?.easeState ?? "未知";
	const discovery = state.pendingDiscoveries?.length ? ` · 发现窗口 ${state.pendingDiscoveries.length} 个在途` : "";
	lines.push(`${ICON.info} 通道 ${mode} · 服务 ${easeState}${discovery} · 数据截至 ${fmtAsOf(state.diag?.lastPollOkAt ? Date.parse(state.diag.lastPollOkAt) : now)}`);
	for (const t of tracked) {
		const elapsedMin = (() => {
			const ts = Date.parse(t.registeredAt);
			return Number.isFinite(ts) ? Math.max(1, Math.round((now - ts) / 60_000)) : 0;
		})();
		const asOf = (() => {
			const ev = Date.parse(t.lastEventAt ?? "");
			const reg = Date.parse(t.registeredAt);
			const best = Number.isFinite(ev) ? ev : Number.isFinite(reg) ? reg : undefined;
			return fmtAsOf(best);
		})();
		const flags = [t.zombieNotified ? "停滞提醒中" : "", state.capability?.cursorMode ? "" : "monitor 档"].filter(Boolean).join(" · ");
		lines.push(`• ${channelTag("ease", t.sessionId.slice(0, 16))} ${labelOf(deps.config.stateDir, t.sessionId.slice(0, 16), 32)} · 已跟踪 ${elapsedMin} 分钟${flags ? ` · ${flags}` : ""} · 数据截至 ${asOf}`);
	}
	if (!tracked.length) lines.push(`${ICON.info} 无盯守会话（task create 派发自动注册，或 noteSession 手工登记）。`);
	return lines.join("\n");
}

/* ---------------- swarm 域（BRD-053 R8） ---------------- */

function renderSwarmBlock(deps: TasksStatusDeps, now: number): string {
	if (!deps.config.swarm?.enabled) return `${ICON.info} 桥未启用（设 swarm.enabled=true 或 MINIPIBOT_SWARM_ENABLED=1 开启）。`;
	const live = deps.swarm?.status();
	if (live) {
		const conn = live.connected ? "已连接" : "未连接";
		const parts = [
			`${channelTag("swarm")} ${deps.config.swarm.botName || "edge"} · ${conn}`,
			`在途 ${live.inFlight}`,
			`账本 ${live.ledgerSize}`,
		];
		if (live.pendingInterrupted > 0) parts.push(`待上报中断 ${live.pendingInterrupted}`);
		if (live.lastError) parts.push(`最近错误：${labelOf(deps.config.stateDir, live.lastError, 48)}`);
		const asOf = live.lastConnectedAt ? fmtAsOf(Date.parse(live.lastConnectedAt)) : fmtAsOf(now);
		return `• ${parts.join(" · ")} · 数据截至 ${asOf}`;
	}
	const state = readSwarmBridgeState(deps.config.stateDir);
	const running = state.ledger.filter((e) => e.status === "running").length;
	const interrupted = state.ledger.filter((e) => e.status === "interrupted").length;
	return `• ${channelTag("swarm")} ${deps.config.swarm.botName || "edge"} · 离线快照 · 账本 ${state.ledger.length}（running=${running}, interrupted=${interrupted}） · 数据截至 ${fmtAsOf(now)}`;
}

/* ---------------- workflow 域 ---------------- */

function renderWorkflowBlock(deps: TasksStatusDeps, now: number): string {
	const overview = deps.workflow?.overview();
	if (!overview) return `${ICON.info} 未接入（服务形态缺依赖）。`;
	const lines: string[] = [];
	if (overview.inflightRuns.length) {
		for (const run of overview.inflightRuns) {
			lines.push(`• ${ICON.job} ${labelOf(deps.config.stateDir, run.jobId, 24)} · ${run.execution === "running" ? "执行中" : "已认领"} · 已运行 ${formatCodingElapsed(now - run.startedAt)} · 数据截至 ${fmtAsOf(run.startedAt)}`);
		}
	} else {
		lines.push(`${ICON.info} 无在途运行。`);
	}
	if (overview.activeCount) {
		const next = overview.nextRuns.slice(0, 3).map((r) => `${labelOf(deps.config.stateDir, r.jobId, 24)} 下次 ${fmtAsOf(r.nextAt)}`).join("；");
		lines.push(`${ICON.info} 已启用 ${overview.activeCount} 个${next ? `（${next}${overview.nextRuns.length > 3 ? "…" : ""}）` : ""}`);
	} else {
		lines.push(`${ICON.info} 未启用任何定时工作流。`);
	}
	return lines.join("\n");
}

/* ---------------- 定时任务域 ---------------- */

function renderJobsBlock(deps: TasksStatusDeps, now: number): string {
	const jobs = deps.jobs?.status() ?? [];
	if (!jobs.length) return `${ICON.info} 未配置定时任务（jobs.json 为空）。`;
	return jobs.map((j) => {
		const cadence = `每 ${Math.round(j.intervalMs / 60_000)} 分钟`;
		const last = j.lastRunAt === undefined ? "未运行"
			: `上次 ${fmtAsOf(j.lastRunAt)} ${j.lastOk === true ? "成功" : j.lastOk === false ? "失败" : "结果未知"}`;
		const next = j.lastRunAt === undefined ? `首轮约 ${fmtAsOf(now + j.intervalMs)} 后`
			: `下次约 ${fmtAsOf(j.lastRunAt + j.intervalMs)}`;
		return `• ${ICON.job} ${labelOf(deps.config.stateDir, j.name, 40)} · ${cadence} · ${last} · ${j.inFlight ? "正在执行" : next} · 数据截至 ${fmtAsOf(now)}`;
	}).join("\n");
}
