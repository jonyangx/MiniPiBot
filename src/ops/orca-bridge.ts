/**
 * Orca 编排桥（BRD-037 + BRD-038）：双通道推送企微，补齐「orca 侧事件/进展 → 用户」断链。
 *
 * 通道一（BRD-037 邮箱事件）：把 Orca orchestration 邮箱（澄清 ask / 权限升级
 * escalation / 卡住 status / worker 完成 worker_done）推送到企微。
 *
 * 通道二（BRD-038 任务跟踪，分任务跟进、终态即停）：orca_exec 派出任务注记 →
 * 30min 发现窗口内 worker-list 注册跟踪 → 跟踪期差分状态 + 主动探测 agentWait
 * （邮箱永远看不到的盲区）→ 终态推送即注销；无跟踪任务零开销。根因与设计见
 * docs/brd/038-orca-task-watch.md。
 *
 * 设计约束：
 * - 旁观口径（Orca 官方约定）：只读 `orchestration inbox`，绝不 `check`（消费式，会
 *   夺走 agent 自己的邮件）——桥是「只旁观的脚本」，消费权留给会话内模型。
 * - 专属终端句柄：`terminal create --json` 一次、持久化 `<stateDir>/orca-bridge.json`；
 *   模型侧编排命令统一 `--from <该句柄>`，escalation/ask 才会落到被轮询的邮箱。
 * - **句柄保活自愈**：serve 重启会以新句柄恢复终端、空闲终端会被回收——每 5 轮
 *   `terminal list` 验活，句柄消亡即重建并更新状态文件（模型侧现读永得活句柄）。
 * - 首轮基线跳过：首次见到邮箱时只记 seen 不推送（防部署时旧邮件风暴）。
 * - Orca 未运行 / CLI 缺失：debug 级静默跳过（状态翻转才记一次 info/warn），零噪音。
 * - 失败隔离：tick 异常绝不外抛；推送失败不标 seen（下轮重试）。
 * - 数据根显式化：`orca.userDataPath` → 子进程 env ORCA_USER_DATA_PATH（无头 serve
 *   的独立 profile；bash 工具 argv 直跑无法用 `VAR=x cmd` 前缀，必须宿主注入）。
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { log } from "../infra/logger.ts";
import { redactText } from "../infra/redact.ts";
import { spawnSpec, restrictToOwner } from "../infra/platform.ts";
import { writeJsonAtomic } from "../config/config-files.ts";
import { ICON } from "../chat/ui.ts";
import type { AppConfig } from "../config/config.ts";

const STATE_FILE = "orca-bridge.json";
const SEEN_CAP = 256;
const CLI_TIMEOUT_MS = 30_000;
const BODY_EXCERPT_CHARS = 600;

/** 句柄验活周期：每 N 轮 inbox 轮询做一次 terminal list 验活（60s 轮询 ≈ 5 分钟）。 */
const LIVENESS_EVERY_N_TICKS = 5;

/** ===== BRD-038 任务跟踪通道（分任务跟进、终态即停） ===== */
/** 发现窗口：orca_exec 变更派发（mutation）后在此窗口内做 worker-list 发现扫描。 */
const DISCOVERY_WINDOW_MS = 30 * 60_000;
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
	/** 连续从 worker-list 消失的 tick 数。 */
	missingTicks?: number;
}

/** 桥状态（0600 原子写；仅句柄/已见消息 id/跟踪表，无敏感内容）。 */
interface OrcaBridgeState {
	terminalHandle?: string;
	/** 已推送过的消息 id（有界 FIFO；首轮基线也记入）。 */
	seen: string[];
	/** 是否已完成首轮基线（未基线前不推送）。 */
	baselined: boolean;
	/** BRD-038 跟踪表（分任务跟进，终态注销）。 */
	tracked?: OrcaTrackedTask[];
	/** ISO 最近一次 orca_exec 变更派发注记时刻（发现窗口基准）。 */
	lastMutationAt?: string;
}

/** inbox --json 的消息行（字段按实测形状宽松解析）。 */
export interface OrcaMailRow {
	id: string;
	type?: string;
	from?: string;
	/** 常规形态字段；--full 形态为 to_handle（接收方归一读取见 rowRecipient）。 */
	to?: string;
	to_handle?: string;
	subject?: string;
	priority?: string;
	handled?: boolean;
	body?: string;
	payload?: Record<string, unknown>;
}

export type OrcaCliRunner = (args: string[]) => Promise<{ ok: boolean; json?: Record<string, unknown>; error?: string }>;

export interface OrcaBridgeHandle {
	stop(): void;
	/** 手动触发一轮（测试/诊断用）。 */
	tickNow(): Promise<void>;
	/** BRD-038：orca_exec 变更派发注记——开启发现窗口（工具侧提交审批卡前调用）。 */
	noteMutation(): void;
}

function emptyState(): OrcaBridgeState {
	return { seen: [], baselined: false };
}

/** 桥状态读取（工具/诊断共用单点）：文件缺失/损坏按未初始化处理。 */
export function readBridgeState(stateDir: string): OrcaBridgeState {
	try {
		const raw = fs.readFileSync(path.join(stateDir, STATE_FILE), "utf8");
		const doc = JSON.parse(raw) as Partial<OrcaBridgeState>;
		if (!doc || typeof doc !== "object" || !Array.isArray(doc.seen)) return emptyState();
		const tracked = Array.isArray(doc.tracked)
			? doc.tracked.filter((t): t is OrcaTrackedTask => !!t && typeof t === "object" && typeof t.dispatchId === "string" && typeof t.registeredAt === "string")
			: [];
		return {
			terminalHandle: typeof doc.terminalHandle === "string" ? doc.terminalHandle : undefined,
			seen: doc.seen.filter((id) => typeof id === "string"),
			baselined: doc.baselined === true,
			tracked,
			lastMutationAt: typeof doc.lastMutationAt === "string" ? doc.lastMutationAt : undefined,
		};
	} catch {
		return emptyState();
	}
}

/** 当前桥句柄（工具侧 @bridge 解析单点；未初始化返回 undefined）。 */
export function readBridgeTerminalHandle(stateDir: string): string | undefined {
	return readBridgeState(stateDir).terminalHandle;
}

function writeState(stateDir: string, state: OrcaBridgeState): void {
	try {
		writeJsonAtomic(path.join(stateDir, STATE_FILE), state);
		try { restrictToOwner(path.join(stateDir, STATE_FILE)); } catch { /* 收紧失败不致命 */ }
	} catch (err) {
		log.warn("[orca-bridge] 状态写入失败:", (err as Error).message);
	}
}

/** 共享 CLI 执行原语（桥与 orca_exec 工具同一 argv 直跑/超时/数据根注入口径）。 */
export function runOrcaCli(opts: { bin: string; userDataPath?: string; timeoutMs?: number }, args: string[]): Promise<{
	ok: boolean; exitCode: number | null; stdout: string; stderr: string; error?: string;
}> {
	const extraEnv: Record<string, string> = {};
	if (opts.userDataPath) extraEnv.ORCA_USER_DATA_PATH = opts.userDataPath;
	return new Promise((resolve) => {
		let spec;
		try {
			spec = spawnSpec(opts.bin, args);
		} catch (err) {
			resolve({ ok: false, exitCode: null, stdout: "", stderr: "", error: `orca CLI 解析失败: ${(err as Error).message}` });
			return;
		}
		const child = spawn(spec.program, spec.args, {
			stdio: ["ignore", "pipe", "pipe"],
			windowsHide: true,
			windowsVerbatimArguments: spec.windowsVerbatimArguments,
			env: extraEnv.ORCA_USER_DATA_PATH ? { ...process.env, ...extraEnv } : process.env,
			signal: AbortSignal.timeout(opts.timeoutMs ?? CLI_TIMEOUT_MS),
			killSignal: "SIGKILL",
		});
		let out = "";
		let errOut = "";
		let spawnError: Error | undefined;
		child.on("error", (e) => { spawnError = e; });
		child.stdout?.on("data", (d: Buffer) => { out += d.toString("utf8"); });
		child.stderr?.on("data", (d: Buffer) => { errOut += d.toString("utf8"); });
		child.once("close", (code) => {
			if (spawnError) {
				const errno = (spawnError as NodeJS.ErrnoException).code;
				resolve({ ok: false, exitCode: null, stdout: out, stderr: errOut, error: errno === "ENOENT" ? `未找到 orca CLI（${opts.bin}）` : spawnError.message });
				return;
			}
			resolve({ ok: code === 0, exitCode: code, stdout: out, stderr: errOut });
		});
	});
}

/** 组装桥轮询用 runner：runOrcaCli 的 JSON 语义封装。 */
function defaultRunner(config: AppConfig): OrcaCliRunner {
	return async (args) => {
		const res = await runOrcaCli({ bin: config.orca.bin, userDataPath: config.orca.userDataPath }, args);
		if (res.error) return { ok: false, error: res.error };
		if (!res.ok) return { ok: false, error: (res.stderr || res.stdout).trim().slice(0, 300) || `exit ${res.exitCode}` };
		try {
			return { ok: true, json: JSON.parse(res.stdout) as Record<string, unknown> };
		} catch {
			return { ok: false, error: `输出不是 JSON: ${res.stdout.slice(0, 120)}` };
		}
	};
}

function extractMessages(json: Record<string, unknown> | undefined): OrcaMailRow[] {
	const result = json?.result;
	const rows = result && typeof result === "object"
		? (result as { messages?: unknown; rows?: unknown }).messages ?? (result as { rows?: unknown }).rows
		: undefined;
	if (!Array.isArray(rows)) return [];
	return rows.filter((r): r is OrcaMailRow => !!r && typeof r === "object" && typeof (r as OrcaMailRow).id === "string");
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

/** 邮箱 payload 里的 dispatchId（worker_done/status 自带；string 或 object 两形态都收）。 */
function payloadDispatchId(row: OrcaMailRow): string | undefined {
	const p = row.payload;
	if (!p) return undefined;
	const obj = typeof p === "string"
		? (() => { try { return JSON.parse(p) as Record<string, unknown>; } catch { return undefined; } })()
		: p;
	const d = obj?.dispatchId;
	return typeof d === "string" && d ? d : undefined;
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

function clip(text: string, max: number): string {
	const t = text.trim();
	return t.length > max ? `${t.slice(0, max)}…` : t;
}

/** 接收方归一（常规 to / --full to_handle）——worker 间邮件过滤与渲染共用。 */
function rowRecipient(row: OrcaMailRow): string {
	return row.to ?? row.to_handle ?? "";
}

/** 正文配额：行动类（澄清 ask / 升级 escalation）给到 900 字符（200 预览截断事故的补偿——
 * 正文里的问题/选项/答复指引必须在卡内完整可见），其余通知类 600。 */
function bodyBudget(row: OrcaMailRow): number {
	const type = (row.type ?? "").toLowerCase();
	return type.includes("ask") || type.includes("question") || type.includes("escalat") ? 900 : BODY_EXCERPT_CHARS;
}

/** 依消息类型选图标与标题（未知类型走通用通知，绝不静默丢弃）。 */
function cardHead(row: OrcaMailRow): { icon: string; label: string } {
	const type = (row.type ?? "").toLowerCase();
	if (type.includes("escalat")) return { icon: ICON.warn, label: row.priority === "high" ? "Orca 升级（高优）" : "Orca 升级" };
	if (type.includes("ask") || type.includes("question")) return { icon: ICON.question, label: "Orca 澄清" };
	if (type.includes("done") || type.includes("complete") || type.includes("finish")) return { icon: ICON.ok, label: "Orca worker 完成" };
	if (type.includes("fail") || type.includes("stop") || type.includes("error")) return { icon: ICON.error, label: "Orca worker 失败" };
	return { icon: ICON.notify, label: `Orca 通知（${row.type || "mail"}）` };
}

/** 回执命令提示：澄清→reply；升级→deny（approve 无 CLI 时提示界面处理）。
 * WeCom markdown 兼容纪律：不用反引号/空行（实测标题行后正文不渲染的根因），
 * 命令用「」包裹纯文本。 */
function replyHint(row: OrcaMailRow): string {
	const type = (row.type ?? "").toLowerCase();
	const id = row.id;
	if (type.includes("ask") || type.includes("question")) {
		return `答复：在对话中直接回复内容，或让 bot 执行「orca-ide orchestration reply --id ${id} --body 答复」`;
	}
	if (type.includes("escalat")) {
		const payload = row.payload ?? {};
		const dispatch = typeof payload.dispatchId === "string" ? payload.dispatchId : "";
		const prompt = typeof payload.approvalId === "string" ? payload.approvalId : typeof payload.promptId === "string" ? payload.promptId : "";
		if (dispatch && prompt) {
			return `拒绝：「orca-ide orchestration deny --dispatch ${dispatch} --prompt ${prompt} --reason 理由」；允许请在对话中说明`;
		}
		return `处理：回复本消息说明意图，bot 会以「orchestration reply --id ${id}」转达`;
	}
	return "";
}

/** 渲染单张推送卡（redact 脱敏；WeCom markdown 保守格式——无空行、无反引号）。
 * 逐卡独立推送（单卡 ≈ 标题120+正文≤900+提示 ≈3KB，天然处于 WeCom markdown 4096 字节限内；
 * 合并多卡会按字节超限——2026-12-20 反思缺陷 B）。 */
export function renderOrcaCards(rows: OrcaMailRow[]): string {
	const row = rows[0]!;
	const head = cardHead(row);
	const lines: string[] = [`${head.icon} **${head.label}** · ${row.subject ? clip(redactText(row.subject), 120) : row.id}`];
	if (row.body) lines.push(clip(redactText(row.body), bodyBudget(row)));
	const hint = replyHint(row);
	if (hint) lines.push(hint);
	return lines.join("\n");
}

/** ===== BRD-038 跟踪卡渲染（WeCom markdown 纪律同上：无反引号/空行，redact 脱敏） ===== */

function taskLabel(task: OrcaTrackedTask): string {
	return clip(redactText(task.title ?? task.dispatchId.slice(0, 16)), 60);
}

function elapsedMin(task: OrcaTrackedTask, now: number): number {
	const t = Date.parse(task.registeredAt);
	return Number.isFinite(t) ? Math.max(1, Math.round((now - t) / 60_000)) : 0;
}

/** agentWait 探测卡：worker 停在只有人能答的 prompt 上（邮箱盲区，BRD-038 RC3 根治点）。 */
export function renderAgentWaitCard(task: OrcaTrackedTask, evidence: unknown): string {
	const ev = evidence == null ? "" : clip(redactText(typeof evidence === "string" ? evidence : JSON.stringify(evidence)), 300);
	const lines = [`${ICON.question} **Orca worker 等待人工输入** · ${taskLabel(task)}`,
		`已运行 ${elapsedMin(task, Date.now())} 分钟${ev ? ` · 证据：${ev}` : ""}`,
		"处理：检查澄清/升级通知并答复；或让 bot 执行 worker-read 查看现场"];
	return lines.join("\n");
}

/** 心跳汇总卡：静默期有界可见（在途合并一张；跟踪清空自然停止）。 */
export function renderHeartbeatCard(tasks: OrcaTrackedTask[], now: number): string {
	const lines = [`${ICON.notify} **Orca 任务进行中** · 在途 ${tasks.length}`];
	for (const t of tasks) lines.push(`${taskLabel(t)} · 已运行 ${elapsedMin(t, now)} 分钟`);
	return lines.join("\n");
}

/** 僵尸兜底卡：每任务一次（不自动停，给用户处置指引）。 */
export function renderZombieCard(task: OrcaTrackedTask, now: number): string {
	return [`${ICON.warn} **Orca 任务长时间无进展** · ${taskLabel(task)}`,
		`已运行 ${Math.round(elapsedMin(task, now) / 60)} 小时 · 排障：worker-read；终止：worker-stop --dispatch ${task.dispatchId}（需审批）`].join("\n");
}

/** 终态结算卡（差分兜底简卡；邮箱 worker_done 全卡优先，先到先推）。 */
export function renderSettleCard(task: OrcaTrackedTask, verdict: "ok" | "fail", rawState: string, now: number): string {
	if (verdict === "ok") {
		return [`${ICON.ok} **Orca 任务完成** · ${taskLabel(task)}`,
			`耗时 ${elapsedMin(task, now)} 分钟 · 任务已结束，停止跟进`].join("\n");
	}
	return [`${ICON.error} **Orca 任务失败** · ${taskLabel(task)}`,
		`Orca 状态: ${clip(redactText(rawState || "unknown"), 40)}`,
		`排障：让 bot 执行 worker-read --dispatch ${task.dispatchId} 查看现场`].join("\n");
}

/** 跟踪丢失卡：行消失且 task-list 无法定性（诚实退出，不虚报终态）。 */
export function renderLostCard(task: OrcaTrackedTask): string {
	return [`${ICON.warn} **Orca 任务跟踪丢失** · ${taskLabel(task)}`,
		"Orca 侧已无此 worker 记录且任务非完成态，停止跟进；可用 orca-tasks 手工核查"].join("\n");
}

/** 桥是否应忽略该错误（Orca 未运行 / CLI 缺失属预期静默态）。 */
function isQuietError(error: string): boolean {
	return error.includes("runtime_unavailable") || error.includes("未找到 orca CLI") || error.includes("no_active_sender_terminal") || error.includes("connect ECONNREFUSED") || error.includes("ENOENT");
}

export function startOrcaBridge(opts: {
	config: AppConfig;
	push: (markdown: string) => Promise<void>;
	/** 测试注入：替换 CLI 执行器。 */
	runner?: OrcaCliRunner;
	pollMsOverride?: number;
}): OrcaBridgeHandle | null {
	if (!opts.config.orca.bridgeEnabled) return null;
	const run = opts.runner ?? defaultRunner(opts.config);
	const stateDir = opts.config.stateDir;
	const pollMs = opts.pollMsOverride ?? opts.config.orca.bridgePollMs;
	let state = readBridgeState(stateDir);
	let inFlight = false;
	let quiet = false; // 静默态去重：进入/离开只记一次
	let stopped = false;
	let tickCount = 0;
	// BRD-038：最近推送时刻（内存态，邮箱/跟踪两通道共用；重启后首张跟踪卡立即恢复可见性）。
	let lastPushAt = 0;
	/** 差分发现的终态等待队列（内存态；等邮箱 worker_done 全卡让路，PENDING_SETTLE_TICKS 后兜底简卡）。 */
	const pending = new Map<string, { task: OrcaTrackedTask; verdict: "ok" | "fail"; rawState: string; ticks: number }>();
	/** taskId→title 缓存（task-list 补全，省调用；有界 FIFO）。 */
	const titleCache = new Map<string, string>();
	const pushCard = async (text: string): Promise<void> => {
		await opts.push(text);
		lastPushAt = Date.now();
	};

	const markSeen = (ids: string[]): void => {
		state.seen = [...state.seen, ...ids].slice(-SEEN_CAP);
	};

	const createTerminal = async (): Promise<string | null> => {
		const res = await run(["terminal", "create", "--title", "minipibot-bridge", "--json"]);
		const handle = res.ok
			? ((res.json?.result as { terminal?: { handle?: unknown } } | undefined)?.terminal?.handle)
			: undefined;
		if (typeof handle !== "string" || !handle) {
			log.debug("[orca-bridge] 专属终端创建失败:", res.error ?? "无 handle");
			return null;
		}
		state.terminalHandle = handle;
		writeState(stateDir, state);
		log.info("[orca-bridge] 已创建专属编排终端", { handle });
		return handle;
	};

	const ensureHandle = async (): Promise<string | null> => {
		if (opts.config.orca.bridgeTerminalHandle) return opts.config.orca.bridgeTerminalHandle;
		if (state.terminalHandle) return state.terminalHandle;
		return createTerminal();
	};

	/** 句柄验活：serve 重启后以新句柄恢复终端、空闲终端被回收——消亡即重建（运营者固定句柄只告警）。 */
	const validateHandle = async (): Promise<void> => {
		const handle = state.terminalHandle;
		if (!handle) return;
		const res = await run(["terminal", "list", "--json"]);
		if (!res.ok) return; // 运行时不可达走既有静默/告警路径，不在此重复处理
		const terminals = (res.json?.result as { terminals?: { handle?: unknown; writable?: unknown; verdict?: unknown }[] } | undefined)?.terminals;
		const alive = Array.isArray(terminals) && terminals.some((t) =>
			t?.handle === handle && t.writable !== false && t.verdict !== "exited");
		if (alive) return;
		if (opts.config.orca.bridgeTerminalHandle) {
			log.warn("[orca-bridge] 运营者固定句柄已不可写（不自动重建，请更新 orca.bridgeTerminalHandle）", { handle });
			return;
		}
		log.info("[orca-bridge] 句柄已失效（serve 重启恢复/终端回收），重建中", { stale: handle });
		// 先持久化失效再重建：工具侧 @bridge 现读状态文件，重建失败期间读到死句柄不如 fail-fast。
		state.terminalHandle = undefined;
		writeState(stateDir, state);
		await createTerminal();
	};

	const tick = async (): Promise<void> => {
		if (inFlight || stopped) return;
		inFlight = true;
		try {
			const handle = await ensureHandle();
			if (!handle) return;
			// 旁观轮询：inbox 只读（绝不 check 消费）。无过滤列出全部邮箱——单用户 serve
			// 实例上即本集成产生的全部邮件（含历史 run 的协调者邮箱）；worker 间邮件在
			// 下游按 to 前缀过滤。句柄仅用于编排归属（模型侧 --from），不限定轮询范围。
			const res = await run(["orchestration", "inbox", "--json", "--full", "--limit", "200"]);
			if (!res.ok) {
				if (isQuietError(res.error ?? "")) {
					if (!quiet) { quiet = true; log.info("[orca-bridge] Orca 运行时不可达，暂停轮询（恢复后自动继续）"); }
					return;
				}
				log.warn("[orca-bridge] inbox 轮询失败:", res.error);
				return;
			}
			if (quiet) { quiet = false; log.info("[orca-bridge] Orca 运行时已恢复，继续轮询"); }
			if (++tickCount % LIVENESS_EVERY_N_TICKS === 0) await validateHandle();
			const rows = extractMessages(res.json);
			if (!state.baselined) {
				markSeen(rows.map((r) => r.id));
				state.baselined = true;
				writeState(stateDir, state);
				log.info("[orca-bridge] 基线完成（存量邮件不推送）", { messages: rows.length, handle: state.terminalHandle ?? handle });
				return;
			}
			const seenSet = new Set(state.seen);
			// worker 间邮件（to: dispatch:...）是 agent 自治内容，不推给用户。
			const fresh = rows.filter((r) => !seenSet.has(r.id) && !rowRecipient(r).startsWith("dispatch:"));
			if (fresh.length) {
				// 逐卡独立推送（字节安全：单卡远低于 WeCom markdown 4096B；合并批次会超限）。
				const delivered: string[] = [];
				for (const row of fresh) {
					await pushCard(renderOrcaCards([row]));
					delivered.push(row.id);
					// BRD-038 R4：邮箱终态结算——worker_done payload 命中跟踪表即注销（全卡已推，差分免重推）。
					const d = payloadDispatchId(row);
					if (d) settleByMail(d);
				}
				markSeen(delivered);
				writeState(stateDir, state);
				log.info("[orca-bridge] 已推送 Orca 邮件", { pushed: delivered.length });
			}
			// BRD-038 跟踪通道（发现/差分/agentWait/终态/心跳）。
			await watchTick();
		} catch (err) {
			log.warn("[orca-bridge] tick 异常:", (err as Error).message);
		} finally {
			inFlight = false;
		}
	};

	/** 邮箱终态结算：worker_done payload 命中 pending 等待队列或跟踪表即注销（两处都清，防差分重推）。 */
	const settleByMail = (dispatchId: string): void => {
		pending.delete(dispatchId); // 差分等待中的简卡被邮箱全卡取代
		const before = state.tracked?.length ?? 0;
		if (!before) return;
		state.tracked = state.tracked?.filter((t) => t.dispatchId !== dispatchId);
		if ((state.tracked?.length ?? 0) !== before) {
			log.info("[orca-bridge] 邮箱终态结算跟踪任务（差分免重推）", { dispatchId: dispatchId.slice(0, 24) });
		}
	};

	/** BRD-038 跟踪通道：窗口发现注册 → 差分（终态 pending / agentWait 探测 / 僵尸）→ pending 结算 → 心跳。 */
	const watchTick = async (): Promise<void> => {
		const now = Date.now();
		const tracked = state.tracked ?? (state.tracked = []);
		const windowOpen = state.lastMutationAt ? now - Date.parse(state.lastMutationAt) < DISCOVERY_WINDOW_MS : false;
		// 零开销出口：无跟踪任务且无发现窗口（「任务结束后停止」的落地形态）。
		if (!tracked.length && !windowOpen) return;

		const res = await run(["orchestration", "worker-list", "--json", "--full", "--limit", "100"]);
		if (!res.ok) return; // Orca 不可达：整 tick 静默（跟踪不清零不误结算，与邮箱 quiet 同口径）
		const rows = extractWorkers(res.json);
		const byDispatch = new Map(rows.filter((r) => !!r.dispatchId).map((r) => [r.dispatchId as string, r]));
		let dirty = false;

		// ① 发现窗口注册：只注册在途行（终态行不跟踪）。
		if (windowOpen) {
			for (const row of rows) {
				const id = row.dispatchId;
				if (!id || tracked.some((t) => t.dispatchId === id) || pending.has(id) || classifyWorkerRow(row)) continue;
				tracked.push({
					dispatchId: id, taskId: row.taskId, runId: row.runId,
					title: row.taskId ? titleCache.get(row.taskId) : undefined,
					registeredAt: new Date().toISOString(), lastEventAt: new Date().toISOString(),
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
					if (proven) await pushCard(renderSettleCard(task, proven, raw, now));
					else await pushCard(renderLostCard(task));
					const idx = tracked.findIndex((t) => t.dispatchId === task.dispatchId);
					if (idx >= 0) tracked.splice(idx, 1);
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
				task.longStallNotified = true;
				await pushCard(renderZombieCard(task, now));
				dirty = true;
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
			if (wait) {
				if (!task.waitedNotified) {
					task.waitedNotified = true;
					dirty = true;
					await pushCard(renderAgentWaitCard(task, wait));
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
			await pushCard(renderSettleCard(p.task, p.verdict, p.rawState, now));
			const idx = tracked.findIndex((t) => t.dispatchId === id);
			if (idx >= 0) tracked.splice(idx, 1);
			pending.delete(id);
			log.info("[orca-bridge] 跟踪任务结算注销", { dispatchId: id.slice(0, 24), verdict: p.verdict });
			dirty = true;
		}

		// ⑤ 心跳：静默期有界可见（lastPushAt 含邮箱通道；lastPushAt=0 使注册后首张卡立即确认「进行中」）。
		const inflight = tracked.filter((t) => !pending.has(t.dispatchId));
		if (inflight.length && now - lastPushAt > HEARTBEAT_MS) {
			await pushCard(renderHeartbeatCard(inflight, now));
		}
		if (dirty) writeState(stateDir, state);
	};

	const timer = setInterval(() => { void tick(); }, pollMs);
	const early = setTimeout(() => { void tick(); }, 3_000);
	return {
		stop(): void {
			stopped = true;
			clearInterval(timer);
			clearTimeout(early);
		},
		tickNow(): Promise<void> { return tick(); },
		noteMutation(): void {
			state.lastMutationAt = new Date().toISOString();
			writeState(stateDir, state);
		},
	};
}
