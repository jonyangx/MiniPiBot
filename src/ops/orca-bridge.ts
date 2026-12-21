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
import { channelTag, ICON } from "../chat/ui.ts";
import type { AppConfig } from "../config/config.ts";

const STATE_FILE = "orca-bridge.json";
const SEEN_CAP = 256;
const CLI_TIMEOUT_MS = 30_000;
const BODY_EXCERPT_CHARS = 600;
/** BRD-041 R2：主动推送 WeCom markdown 保守字节上限（实际硬限 ~4096B，留余量并按行分片不丢选项）。 */
export const ORCA_CARD_MAX_BYTES = 3_500;
/** BRD-041 R3：单条邮件推送失败重试上限（超限发极简死信告警并标 seen，防毒丸永久阻塞）。 */
const MAX_PUSH_RETRIES = 3;
/** BRD-041 R5：待答澄清指针上限（有界 FIFO，供 /orca status 展示）。 */
const PENDING_ASKS_CAP = 10;
/** BRD-041 R4：派发后短期加频核查延时（无需死等 60s 周期）。 */
const BURST_POLL_DELAYS_MS = [10_000, 30_000] as const;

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
	/** BRD-041 R4 增强：任务级发起单聊 chatKey（隔离多用户，防全局 originChatKey 交叉泄漏）。 */
	originChatKey?: string;
}

/** BRD-041 R5：已推送的待答澄清指针（有界持久化）。 */
export interface OrcaPendingAsk {
	msgId: string;
	type: string;
	title: string;
	summary: string;
	pushedAt: string;
}

/** BRD-041 R7：桥健康与推送诊断快照（不含正文敏感内容）。 */
export interface OrcaBridgeDiag {
	health?: "running" | "quiet";
	lastPollOkAt?: string;
	lastPushOkAt?: string;
	lastPushErrorAt?: string;
	lastPushError?: string;
	deadLetterCount?: number;
}

/** 桥状态（0600 原子写；仅句柄/已见消息 id/跟踪表/待答澄清指针/诊断，无敏感内容）。 */
interface OrcaBridgeState {
	terminalHandle?: string;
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

/** inbox --json 的消息行（字段按 schema v1.4.316 实测形态归一解析）。 */
export interface OrcaMailRow {
	id: string;
	type?: string;
	/** 常规形态字段；--full --json 形态为 from_handle。 */
	from?: string;
	from_handle?: string;
	/** 常规形态字段；--full --json 形态为 to_handle（接收方归一读取见 rowRecipient）。 */
	to?: string;
	to_handle?: string;
	subject?: string;
	priority?: string;
	handled?: boolean;
	body?: string;
	payload?: Record<string, unknown> | string;
}

export type OrcaCliRunner = (args: string[]) => Promise<{ ok: boolean; json?: Record<string, unknown>; error?: string }>;

export interface OrcaBridgeHandle {
	stop(): void;
	/** 手动触发一轮（测试/诊断用）。 */
	tickNow(): Promise<void>;
	/** BRD-038/041：orca_exec 变更派发注记——开启发现窗口、记发起单聊、触发短期加频核查。 */
	noteMutation(originChatKey?: string): void;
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
		const pendingAsks = Array.isArray(doc.pendingAsks)
			? doc.pendingAsks.filter((a): a is OrcaPendingAsk =>
				!!a && typeof a === "object"
				&& typeof a.msgId === "string"
				&& typeof a.type === "string"
				&& typeof a.title === "string"
				&& typeof a.summary === "string"
				&& typeof a.pushedAt === "string")
			: [];
		const diag = doc.diag && typeof doc.diag === "object"
			? {
				health: doc.diag.health === "running" || doc.diag.health === "quiet" ? doc.diag.health : undefined,
				lastPollOkAt: typeof doc.diag.lastPollOkAt === "string" ? doc.diag.lastPollOkAt : undefined,
				lastPushOkAt: typeof doc.diag.lastPushOkAt === "string" ? doc.diag.lastPushOkAt : undefined,
				lastPushErrorAt: typeof doc.diag.lastPushErrorAt === "string" ? doc.diag.lastPushErrorAt : undefined,
				lastPushError: typeof doc.diag.lastPushError === "string" ? doc.diag.lastPushError : undefined,
				deadLetterCount: typeof doc.diag.deadLetterCount === "number" ? doc.diag.deadLetterCount : undefined,
			}
			: undefined;
		const pendingOrigins = Array.isArray(doc.pendingOrigins)
			? doc.pendingOrigins.filter((p): p is { chatKey: string; at: string } => !!p && typeof p === "object" && typeof p.chatKey === "string" && typeof p.at === "string")
			: [];
		return {
			terminalHandle: typeof doc.terminalHandle === "string" ? doc.terminalHandle : undefined,
			seen: doc.seen.filter((id) => typeof id === "string"),
			baselined: doc.baselined === true,
			tracked,
			lastMutationAt: typeof doc.lastMutationAt === "string" ? doc.lastMutationAt : undefined,
			originChatKey: typeof doc.originChatKey === "string" ? doc.originChatKey : undefined,
			pendingOrigins,
			pendingAsks,
			diag,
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

/** BRD-041 R1：统一解析 payload（兼容对象与 JSON 字符串两形态，供渲染/replyHint/dispatchId 共用）。 */
export function parseMailPayload(raw: unknown): Record<string, unknown> | undefined {
	if (!raw) return undefined;
	if (typeof raw === "string") {
		try {
			const parsed = JSON.parse(raw) as unknown;
			return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : undefined;
		} catch {
			return undefined;
		}
	}
	return typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, unknown> : undefined;
}

/** 邮箱 payload 里的 dispatchId（worker_done/status 自带；string 或 object 两形态都收）。 */
function payloadDispatchId(row: OrcaMailRow): string | undefined {
	const d = parseMailPayload(row.payload)?.dispatchId;
	return typeof d === "string" && d ? d : undefined;
}

/** BRD-041：行动类邮件（澄清 ask/question 或升级 escalation）。 */
function isActionMail(row: OrcaMailRow): boolean {
	const type = (row.type ?? "").toLowerCase();
	return type.includes("ask") || type.includes("question") || type.includes("escalat");
}

/** 终态邮件判定：仅 done/complete/finish/fail/stop/error 结算跟踪表（ask/escalation 不得提前注销）。 */
function isTerminalMail(row: OrcaMailRow): boolean {
	const type = (row.type ?? "").toLowerCase();
	return type.includes("done") || type.includes("complete") || type.includes("finish")
		|| type.includes("fail") || type.includes("stop") || type.includes("error");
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

/** 发送方归一（--full --json 形态优先 from_handle，schema v1.4.316 权威说明）。 */
function rowSender(row: OrcaMailRow): string {
	return row.from_handle ?? row.from ?? "";
}

/** 依消息类型选图标与标题（未知类型走通用通知，绝不静默丢弃；BRD-039 R2 统一 [orca] 徽章）。 */
function cardHead(row: OrcaMailRow): { icon: string; label: string } {
	const type = (row.type ?? "").toLowerCase();
	const tag = channelTag("orca");
	if (type.includes("escalat")) return { icon: ICON.warn, label: row.priority === "high" ? `${tag} 升级（高优）` : `${tag} 升级` };
	if (type.includes("ask") || type.includes("question")) return { icon: ICON.question, label: `${tag} 澄清` };
	if (type.includes("done") || type.includes("complete") || type.includes("finish")) return { icon: ICON.ok, label: `${tag} worker 完成` };
	if (type.includes("fail") || type.includes("stop") || type.includes("error")) return { icon: ICON.error, label: `${tag} worker 失败` };
	return { icon: ICON.notify, label: `${tag} 通知（${row.type || "mail"}）` };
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
		const payload = parseMailPayload(row.payload) ?? {};
		const dispatch = typeof payload.dispatchId === "string" ? payload.dispatchId : "";
		const prompt = typeof payload.approvalId === "string" ? payload.approvalId : typeof payload.promptId === "string" ? payload.promptId : "";
		if (dispatch && prompt) {
			return `拒绝：「orca-ide orchestration deny --dispatch ${dispatch} --prompt ${prompt} --reason 理由」；允许请在对话中说明`;
		}
		return `处理：回复本消息说明意图，bot 会以「orchestration reply --id ${id}」转达`;
	}
	return "";
}

/** 从 payload 抽取首个非空字符串值。 */
function pickStr(obj: Record<string, unknown> | undefined, keys: readonly string[]): string | undefined {
	if (!obj) return undefined;
	for (const k of keys) {
		const v = obj[k];
		if (typeof v === "string" && v.trim()) return v.trim();
	}
	return undefined;
}

/** BRD-041 R1：格式化 payload.options / payload.choices（兼容字符串与 {label/title/description}）。 */
function formatOptions(obj: Record<string, unknown> | undefined): string[] {
	const raw = obj?.options ?? obj?.choices;
	if (!Array.isArray(raw)) return [];
	const out: string[] = [];
	raw.forEach((item, idx) => {
		let label = "";
		if (typeof item === "string") label = item.trim();
		else if (item && typeof item === "object") {
			const rec = item as Record<string, unknown>;
			const head = pickStr(rec, ["label", "title", "name", "value", "text"]) ?? "";
			const desc = pickStr(rec, ["description", "detail", "reason"]);
			label = head && desc && desc !== head ? `${head} — ${desc}` : head || desc || "";
		}
		if (label) out.push(`${idx + 1}. ${redactText(label)}`);
	});
	return out;
}

/** BRD-041 R1：按 UTF-8 字节预算按行分片（按 Unicode 码点切分，严禁切断 UTF-16 代理对）。 */
function splitLinesByBytes(lines: string[], maxBytes: number): string[][] {
	const budget = Math.max(1, maxBytes);
	const chunks: string[][] = [];
	let current: string[] = [];
	let currentBytes = 0;
	const pushHardClip = (line: string): void => {
		let part = "";
		let partBytes = 0;
		for (const cp of line) {
			const b = Buffer.byteLength(cp, "utf8");
			if (part && partBytes + b > budget) {
				chunks.push([part]);
				part = cp;
				partBytes = b;
			} else {
				part += cp;
				partBytes += b;
			}
		}
		if (part) chunks.push([part]);
	};
	for (const line of lines) {
		const lineBytes = Buffer.byteLength(line, "utf8");
		const sep = current.length ? 1 : 0;
		if (current.length && currentBytes + sep + lineBytes > budget) {
			chunks.push(current);
			current = [];
			currentBytes = 0;
		}
		if (lineBytes > budget) {
			if (current.length) { chunks.push(current); current = []; currentBytes = 0; }
			pushHardClip(line);
			continue;
		}
		current.push(line);
		currentBytes += (current.length > 1 ? 1 : 0) + lineBytes;
	}
	if (current.length) chunks.push(current);
	return chunks.length ? chunks : [[]];
}

/** BRD-041 R2：提取完整澄清/通知内容行（合并 body + payload 结构化字段 + 任务归属，全量脱敏）。 */
export function extractOrcaCardContent(row: OrcaMailRow, tracked?: OrcaTrackedTask[]): { title: string; bodyLines: string[]; summary: string } {
	const payload = parseMailPayload(row.payload);
	const dispatchId = payloadDispatchId(row);
	const matchedTask = dispatchId ? tracked?.find((t) => t.dispatchId === dispatchId) : undefined;
	const taskTitle = matchedTask?.title ?? pickStr(payload, ["taskTitle", "task_title", "title"]);
	const runId = matchedTask?.runId ?? pickStr(payload, ["runId", "run_id"]);
	const titleBase = row.subject ? clip(redactText(row.subject), 120) : (taskTitle ? clip(redactText(taskTitle), 80) : row.id);
	const bodyLines: string[] = [];

	// 归属元信息（多任务并行时明确哪个任务在发问）
	const metaParts: string[] = [];
	if (taskTitle && (!row.subject || !row.subject.includes(taskTitle))) metaParts.push(`任务：${clip(redactText(taskTitle), 60)}`);
	if (runId) metaParts.push(`run：${runId.slice(0, 24)}`);
	if (dispatchId) metaParts.push(`dispatch：${dispatchId.slice(0, 20)}`);
	const sender = rowSender(row);
	if (sender && sender !== dispatchId) metaParts.push(`来自：${clip(redactText(sender), 32)}`);
	if (metaParts.length) bodyLines.push(metaParts.join(" · "));

	// 正文：body 优先，缺失时从 payload 结构化字段兜底
	const rawBody = (row.body ?? "").trim();
	const bodyText = rawBody || pickStr(payload, ["question", "prompt", "message", "summary", "reason", "text", "content"]) || "";
	if (bodyText) {
		const redacted = redactText(bodyText);
		const clipped = isActionMail(row) ? redacted : clip(redacted, BODY_EXCERPT_CHARS);
		for (const ln of clipped.split(/\r?\n/)) {
			const trimmed = ln.trim();
			if (trimmed) bodyLines.push(trimmed);
		}
		if (/\(truncated;\s*--full\)/i.test(rawBody)) {
			bodyLines.push(`${ICON.warn} 原邮件正文含截断标记，可能缺失末尾内容，必要时让 bot 查询 orchestration inbox --full`);
		}
	}

	// 结构化选项（payload.options / payload.choices）
	const options = formatOptions(payload);
	if (options.length) {
		bodyLines.push("选项：");
		bodyLines.push(...options);
	}

	// 短关键上下文（避免整段 JSON dump）
	const ctxParts: string[] = [];
	const contextStr = pickStr(payload, ["context"]);
	const commandStr = pickStr(payload, ["command"]);
	const gateId = pickStr(payload, ["gateId", "gate_id"]);
	const requestId = pickStr(payload, ["requestId", "request_id"]);
	if (contextStr) ctxParts.push(`上下文：${clip(redactText(contextStr), 240)}`);
	if (commandStr) ctxParts.push(`命令：${clip(redactText(commandStr), 180)}`);
	if (gateId) ctxParts.push(`gateId：${gateId}`);
	if (requestId) ctxParts.push(`requestId：${requestId}`);
	if (ctxParts.length) bodyLines.push(...ctxParts);

	// 行动类真实空体显式提示（严禁发空壳澄清卡）
	if (!bodyText && !options.length && isActionMail(row)) {
		bodyLines.push(`${ICON.warn} 原邮件正文缺失（msg_id=${row.id}），请让 bot 执行 orchestration inbox --full 复查现场`);
	}

	// summary 优先保留问题首部 + 全部编号选项，避免长正文截掉 options（BRD-041 R5）
	const optionSummary = options.length ? `选项：${options.join("；")}` : "";
	const bodySummary = bodyText ? clip(redactText(bodyText).replace(/\s+/g, " "), optionSummary ? 320 : 540) : "";
	const summaryParts = [metaParts.join(" · "), bodySummary, optionSummary, ctxParts.join(" · ")].filter(Boolean);
	return { title: titleBase, bodyLines, summary: clip(summaryParts.join(" / ") || titleBase, 600) };
}

/** BRD-041 R2：渲染为字节安全的单卡或多片卡片（每片 UTF-8 ≤ ORCA_CARD_MAX_BYTES）。 */
export function renderOrcaCardChunks(row: OrcaMailRow, tracked?: OrcaTrackedTask[], maxBytes = ORCA_CARD_MAX_BYTES): string[] {
	const head = cardHead(row);
	const { title, bodyLines } = extractOrcaCardContent(row, tracked);
	const hint = replyHint(row);
	const makeHeader = (part?: string) => `${head.icon} **${head.label}${part ? ` ${part}` : ""}** · ${title}`;
	const reserveBytes = Buffer.byteLength(makeHeader("(99/99)") + "\n" + (hint ? `\n${hint}` : ""), "utf8");
	const contentBudget = Math.max(64, maxBytes - reserveBytes);
	const rawChunks = splitLinesByBytes(bodyLines.length ? bodyLines : [], contentBudget);
	const total = rawChunks.length;
	return rawChunks.map((chunkLines, idx) => {
		const part = total > 1 ? `(${idx + 1}/${total})` : undefined;
		const lines = [makeHeader(part), ...chunkLines];
		if (hint && idx === total - 1) lines.push(hint);
		return lines.join("\n");
	});
}

/** 剥离 markdown 与图标用于主动推送格式报错降级重试（BRD-041 R2）。 */
export function stripMarkdownForFallback(text: string): string {
	return text.replace(/\*\*/g, "").replace(/`/g, "'").replace(/[\u{1F300}-\u{1FAFF}\u2600-\u27BF]/gu, "").replace(/  +/g, " ").trim();
}

/** 渲染单张推送卡（兼容既有调用点；超预算多片时按换行拼接）。 */
export function renderOrcaCards(rows: OrcaMailRow[], tracked?: OrcaTrackedTask[]): string {
	return renderOrcaCardChunks(rows[0]!, tracked).join("\n");
}

/** 判定推送错误是否因 markdown 格式引起（收窄匹配，避免限流/鉴权/参数错误触发重复推送）。 */
function isFormatOrSizeError(msg: string): boolean {
	return /markdown|bad format|invalid format|unsupported format|content format/i.test(msg);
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

/** 桥是否应忽略该错误（Orca 未运行 / CLI 缺失属预期静默态）。 */
function isQuietError(error: string): boolean {
	return error.includes("runtime_unavailable") || error.includes("未找到 orca CLI") || error.includes("no_active_sender_terminal") || error.includes("connect ECONNREFUSED") || error.includes("ENOENT");
}

export function startOrcaBridge(opts: {
	config: AppConfig;
	/** 推送函数：第 2 参 targetChatid 为动态寻址（优先发起单聊，回落配置默认目标）；旧单参签名仍兼容。 */
	push: (markdown: string, targetChatid?: string) => Promise<void>;
	/** 测试注入：替换 CLI 执行器。 */
	runner?: OrcaCliRunner;
	pollMsOverride?: number;
	/** BRD-041 R5：澄清/升级/agentWait 推送成功后回注主会话上下文（router.note）。 */
	onCardPushed?: (evt: { chatKey: string; msgId: string; kind: string; summary: string }) => void;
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
	// BRD-041 R3：单条失败重试计数与多片续传进度（防毒丸阻塞与已送达分片重复推送）。
	const failCounts = new Map<string, number>();
	const chunkProgress = new Map<string, number>();
	// BRD-041 R6：按 msgId 缓存补全结果（同一消息只补拉一次，避免重试风暴）。
	const hydratedCache = new Map<string, { row: OrcaMailRow; source?: string }>();
	// BRD-041 R4：派发后短期加频核查定时器。
	const burstTimers = new Set<ReturnType<typeof setTimeout>>();
	/** 差分发现的终态等待队列（内存态；等邮箱 worker_done 全卡让路，PENDING_SETTLE_TICKS 后兜底简卡）。 */
	const pending = new Map<string, { task: OrcaTrackedTask; verdict: "ok" | "fail"; rawState: string; ticks: number }>();
	/** taskId→title 缓存（task-list 补全，省调用；有界 FIFO）。 */
	const titleCache = new Map<string, string>();
	const ensureDiag = (): OrcaBridgeDiag => state.diag ?? (state.diag = {});
	/** BRD-041 R4：解析推送目标（任务级 originChatKey 优先，其次窗口内全局 originChatKey，缺省回落配置目标）。 */
	const resolveTarget = (dispatchId?: string): { chatid?: string; chatKey?: string } => {
		const taskOrigin = dispatchId ? state.tracked?.find((t) => t.dispatchId === dispatchId)?.originChatKey : undefined;
		const windowOpen = state.lastMutationAt ? Date.now() - Date.parse(state.lastMutationAt) < DISCOVERY_WINDOW_MS : false;
		const origin = taskOrigin ?? (windowOpen ? state.originChatKey : undefined);
		if (origin && origin.includes(":u:")) {
			const userid = origin.slice(origin.indexOf(":u:") + 3).trim();
			if (userid) return { chatid: userid, chatKey: origin };
		}
		return { chatid: undefined, chatKey: undefined };
	};
	const pushChunk = async (text: string, dispatchId?: string): Promise<string | undefined> => {
		const { chatid } = resolveTarget(dispatchId);
		try {
			await opts.push(text, chatid);
		} catch (err) {
			const msg = (err as Error).message ?? String(err);
			if (!isFormatOrSizeError(msg)) {
				const diag = ensureDiag();
				diag.lastPushErrorAt = new Date().toISOString();
				diag.lastPushError = redactText(msg).slice(0, 120);
				writeState(stateDir, state);
				throw err;
			}
			log.warn("[orca-bridge] markdown 推送受限，降级纯文本重试:", msg.slice(0, 120));
			try {
				await opts.push(stripMarkdownForFallback(text), chatid);
			} catch (fbErr) {
				const diag = ensureDiag();
				diag.lastPushErrorAt = new Date().toISOString();
				diag.lastPushError = redactText((fbErr as Error).message ?? String(fbErr)).slice(0, 120);
				writeState(stateDir, state);
				throw fbErr;
			}
		}
		lastPushAt = Date.now();
		ensureDiag().lastPushOkAt = new Date(lastPushAt).toISOString();
		return chatid;
	};
	const pushCard = async (text: string, dispatchId?: string): Promise<void> => {
		await pushChunk(text, dispatchId);
	};
	const recordPendingAsk = (ask: OrcaPendingAsk, kind: string, dispatchId?: string): void => {
		const list = state.pendingAsks ?? (state.pendingAsks = []);
		const existing = list.findIndex((a) => a.msgId === ask.msgId);
		if (existing >= 0) list.splice(existing, 1);
		list.push(ask);
		while (list.length > PENDING_ASKS_CAP) list.shift();
		const { chatKey } = resolveTarget(dispatchId);
		if (chatKey && opts.onCardPushed) {
			try { opts.onCardPushed({ chatKey, msgId: ask.msgId, kind, summary: ask.summary }); }
			catch (cbErr) { log.warn("[orca-bridge] onCardPushed failed:", (cbErr as Error).message); }
		}
	};
	/** BRD-041 R6：按需补拉 gate-list --full（schema v1.4.316 证实 request-show 仅是变更幂等回执，不承载澄清正文）。 */
	const hydrateActionMail = async (row: OrcaMailRow): Promise<{ row: OrcaMailRow; source?: string }> => {
		if (!isActionMail(row)) return { row };
		const cached = hydratedCache.get(row.id);
		if (cached) return cached;
		const payload = parseMailPayload(row.payload) ?? {};
		const rawBody = (row.body ?? "").trim();
		const gateId = pickStr(payload, ["gateId", "gate_id"]);
		const dispatchId = payloadDispatchId(row);
		const runId = pickStr(payload, ["runId", "run_id"]) ?? (dispatchId ? state.tracked?.find((t) => t.dispatchId === dispatchId)?.runId : undefined);
		const needsHydrate = Boolean(gateId && runId) && (!rawBody || /\(truncated;\s*--full\)/i.test(rawBody) || Boolean(gateId));
		if (!needsHydrate) return { row };
		let hydrated: Record<string, unknown> | undefined;
		let source: string | undefined;
		try {
			const gr = await run(["orchestration", "gate-list", "--run", runId!, "--json", "--full"]);
			const gates = (gr.json?.result as { gates?: unknown[] } | undefined)?.gates;
			if (gr.ok && Array.isArray(gates)) {
				const found = gates.find((g) => g && typeof g === "object" && ((g as { id?: unknown }).id === gateId || (g as { gateId?: unknown }).gateId === gateId));
				if (found && typeof found === "object") { hydrated = found as Record<string, unknown>; source = "gate-list"; }
			}
		} catch (err) {
			log.debug("[orca-bridge] gate-list 补拉失败（fail-open）:", (err as Error).message);
		}
		if (!hydrated) {
			const res = { row };
			if (hydratedCache.size >= 128) hydratedCache.delete(hydratedCache.keys().next().value!);
			hydratedCache.set(row.id, res);
			return res;
		}
		const mergedPayload: Record<string, unknown> = { ...hydrated, ...payload };
		const hydratedBody = rawBody && !/\(truncated;\s*--full\)/i.test(rawBody)
			? rawBody
			: pickStr(hydrated, ["question", "prompt", "body", "message", "description", "reason", "text"]) ?? rawBody;
		const res = { row: { ...row, body: hydratedBody || row.body, payload: mergedPayload }, source };
		if (hydratedCache.size >= 128) hydratedCache.delete(hydratedCache.keys().next().value!);
		hydratedCache.set(row.id, res);
		return res;
	};
	/** BRD-041 R6：agentWait 命中时一次性读取 worker-read 尾部（schema v1.4.316：支持 --limit/--full，fail-open，≤800 字符脱敏）。 */
	const fetchWorkerTail = async (dispatchId: string): Promise<string | undefined> => {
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
			// BRD-041 R4：句柄仅用于模型侧 --from，不再阻塞 inbox 旁观轮询（句柄缺失仍照常推澄清卡）。
			const handle = await ensureHandle();
			if (!handle) log.debug("[orca-bridge] 句柄暂未就绪，继续旁观轮询 inbox");
			// 旁观轮询：inbox 只读（绝不 check 消费）。无过滤列出全部邮箱——单用户 serve
			// 实例上即本集成产生的全部邮件（含历史 run 的协调者邮箱）；worker 间邮件在
			// 下游按 to 前缀过滤。
			const res = await run(["orchestration", "inbox", "--json", "--full", "--limit", "200"]);
			if (!res.ok) {
				const dFail = ensureDiag();
				const flipped = dFail.health !== "quiet";
				dFail.health = "quiet";
				if (flipped) writeState(stateDir, state);
				if (isQuietError(res.error ?? "")) {
					if (!quiet) { quiet = true; log.info("[orca-bridge] Orca 运行时不可达，暂停轮询（恢复后自动继续）"); }
					return;
				}
				log.warn("[orca-bridge] inbox 轮询失败:", res.error);
				return;
			}
			if (quiet) { quiet = false; log.info("[orca-bridge] Orca 运行时已恢复，继续轮询"); }
			const dPoll = ensureDiag();
			const recovered = dPoll.health !== "running";
			dPoll.health = "running";
			dPoll.lastPollOkAt = new Date().toISOString();
			if (recovered) writeState(stateDir, state);
			if (handle && ++tickCount % LIVENESS_EVERY_N_TICKS === 0) await validateHandle();
			const rowsById = new Map<string, OrcaMailRow>();
			for (const r of extractMessages(res.json)) rowsById.set(r.id, r);
			// BRD-041 R4.4：schema v1.4.316 的 inbox 无 --cursor；对在途跟踪 run 补拉 --run <id>（上限 3 个），
			// 确保即使全局邮箱历史超 200 条，活跃 run 的澄清也不会掉出切片。
			const activeRuns = [...new Set((state.tracked ?? []).map((t) => t.runId).filter((x): x is string => Boolean(x)))].slice(0, 3);
			for (const runId of activeRuns) {
				const rr = await run(["orchestration", "inbox", "--run", runId, "--json", "--full", "--limit", "200"]);
				if (!rr.ok) continue;
				for (const r of extractMessages(rr.json)) rowsById.set(r.id, r);
			}
			const rows = [...rowsById.values()];
			// BRD-041 R5：自动清理已被 Orca 标为 handled 的旧 pendingAsks 指针。
			if (state.pendingAsks?.length) {
				const handledIds = new Set(rows.filter((r) => r.handled === true).map((r) => r.id));
				const before = state.pendingAsks.length;
				state.pendingAsks = state.pendingAsks.filter((a) => !handledIds.has(a.msgId));
				if (state.pendingAsks.length !== before) writeState(stateDir, state);
			}
			if (!state.baselined) {
				// BRD-041 R4：首轮基线跳过存量风暴，但若存在未处理行动类（ask/escalation）则汇总推一条提醒。
				const unhandledActions = rows.filter((r) => r.handled !== true && isActionMail(r) && !rowRecipient(r).startsWith("dispatch:"));
				markSeen(rows.map((r) => r.id));
				state.baselined = true;
				writeState(stateDir, state);
				log.info("[orca-bridge] 基线完成（存量邮件不逐条推送）", { messages: rows.length, unhandledActions: unhandledActions.length, handle: state.terminalHandle ?? handle ?? "none" });
				if (unhandledActions.length > 0) {
					try {
						await pushCard(`${ICON.mailbox} **${channelTag("orca")} 发现 ${unhandledActions.length} 条存量待答澄清/升级**\n请让 bot 查看「orchestration inbox --full」或发送 /orca status 核对。`);
					} catch (err) {
						log.warn("[orca-bridge] 基线存量提醒推送失败:", (err as Error).message);
					}
				}
				await watchTick();
				return;
			}
			const seenSet = new Set(state.seen);
			// worker 间邮件（to: dispatch:...）是 agent 自治内容，不推给用户。
			const fresh = rows.filter((r) => !seenSet.has(r.id) && !rowRecipient(r).startsWith("dispatch:"));
			if (fresh.length) {
				let pushedCount = 0;
				for (const row of fresh) {
					try {
						const d = payloadDispatchId(row);
						const hydrated = await hydrateActionMail(row);
						const effRow = hydrated.row;
						const payloadObj = parseMailPayload(effRow.payload);
						const chunks = renderOrcaCardChunks(effRow, state.tracked);
						const startIdx = chunkProgress.get(row.id) ?? 0;
						let targetChatid: string | undefined;
						for (let ci = startIdx; ci < chunks.length; ci++) {
							targetChatid = await pushChunk(chunks[ci]!, d);
							chunkProgress.set(row.id, ci + 1);
						}
						// BRD-041 R3：每成功一条立即 markSeen + 持久化，防前条重复推送。
						chunkProgress.delete(row.id);
						hydratedCache.delete(row.id);
						markSeen([row.id]);
						failCounts.delete(row.id);
						if (d && isTerminalMail(effRow)) settleByMail(d);
						// BRD-041 R5：先写 seen 再调 onCardPushed（避免回调异常导致漏标 seen）。
						let askEvt: OrcaPendingAsk | undefined;
						if (isActionMail(effRow)) {
							const info = extractOrcaCardContent(effRow, state.tracked);
							askEvt = {
								msgId: row.id,
								type: row.type ?? "ask",
								title: info.title,
								summary: `[orca] 澄清/升级已推送（${row.id} · ${info.title}）：${info.summary}；用户直接回复选项或方案时，请用 orca_exec 执行 orchestration reply --id ${row.id} --body <答复>（升级拒答用 deny）。`,
								pushedAt: new Date().toISOString(),
							};
							const list = state.pendingAsks ?? (state.pendingAsks = []);
							const existing = list.findIndex((a) => a.msgId === askEvt!.msgId);
							if (existing >= 0) list.splice(existing, 1);
							list.push(askEvt);
							while (list.length > PENDING_ASKS_CAP) list.shift();
						}
						writeState(stateDir, state);
						if (askEvt) {
							const { chatKey } = resolveTarget(d);
							if (chatKey && opts.onCardPushed) {
								try { opts.onCardPushed({ chatKey, msgId: askEvt.msgId, kind: askEvt.type, summary: askEvt.summary }); }
								catch (cbErr) { log.warn("[orca-bridge] onCardPushed failed:", (cbErr as Error).message); }
							}
						}
						pushedCount += 1;
						log.info("[orca-bridge] 邮件推送成功", {
							msgId: row.id,
							type: row.type ?? "mail",
							targetChatid: targetChatid ?? "default",
							chunks: chunks.length,
							bodyLen: (effRow.body ?? "").length,
							payloadKeys: payloadObj ? Object.keys(payloadObj).slice(0, 12) : [],
							hydratedFrom: hydrated.source ?? "none",
							ok: true,
						});
					} catch (err) {
						// BRD-041 R3：单条异常隔离（绝不阻塞后续澄清卡与 watchTick）。
						const fails = (failCounts.get(row.id) ?? 0) + 1;
						failCounts.set(row.id, fails);
						const errMsg = redactText((err as Error).message ?? String(err)).slice(0, 160);
						log.warn("[orca-bridge] 单条邮件推送失败", { msgId: row.id, fails, max: MAX_PUSH_RETRIES, ok: false, error: errMsg });
						if (fails >= MAX_PUSH_RETRIES) {
							const d = payloadDispatchId(row);
							try {
								await pushChunk(`${ICON.warn} ${channelTag("orca")} 邮件推送多次失败（${row.type ?? "mail"} · ${row.id}）：${errMsg}。请让 bot 查询 orchestration inbox --full。`, d);
							} catch { /* 死信告警自身失败不阻塞 */ }
							chunkProgress.delete(row.id);
							hydratedCache.delete(row.id);
							markSeen([row.id]);
							failCounts.delete(row.id);
							const diag = ensureDiag();
							diag.deadLetterCount = (diag.deadLetterCount ?? 0) + 1;
							writeState(stateDir, state);
						}
					}
				}
				if (pushedCount) log.info("[orca-bridge] 已推送 Orca 邮件", { pushed: pushedCount });
			}
			// BRD-038 跟踪通道（发现/差分/agentWait/终态/心跳）。
			await watchTick();
		} catch (err) {
			log.warn("[orca-bridge] tick 异常:", (err as Error).message);
		} finally {
			inFlight = false;
		}
	};

	/** 邮箱终态结算：worker_done payload 命中 pending 等待队列、跟踪表或待答 wait 指针即注销（防差分重推与陈旧指针）。 */
	const settleByMail = (dispatchId: string): void => {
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
	};

	/** BRD-038 跟踪通道：窗口发现注册 → 差分（终态 pending / agentWait 探测 / 僵尸）→ pending 结算 → 心跳。 */
	const watchTick = async (): Promise<void> => {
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
			if (wait) {
				if (!task.waitedNotified) {
					try {
						const tail = await fetchWorkerTail(task.dispatchId);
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
		const scheduleBurstPolls = (): void => {
		for (const bt of burstTimers) clearTimeout(bt);
		burstTimers.clear();
		for (const delay of BURST_POLL_DELAYS_MS) {
			const bt = setTimeout(() => {
				burstTimers.delete(bt);
				if (!stopped) void tick();
			}, delay);
			burstTimers.add(bt);
		}
	};
	return {
		stop(): void {
			stopped = true;
			clearInterval(timer);
			clearTimeout(early);
			for (const bt of burstTimers) clearTimeout(bt);
			burstTimers.clear();
		},
		tickNow(): Promise<void> { return tick(); },
		noteMutation(originChatKey?: string): void {
			if (stopped) return;
			const nowIso = new Date().toISOString();
			state.lastMutationAt = nowIso;
			if (originChatKey && originChatKey.includes(":u:") && originChatKey.slice(originChatKey.indexOf(":u:") + 3).trim()) {
				const list = state.pendingOrigins ?? (state.pendingOrigins = []);
				const cutoff = Date.now() - DISCOVERY_WINDOW_MS;
				state.pendingOrigins = list.filter((p) => Date.parse(p.at) >= cutoff);
				state.pendingOrigins.push({ chatKey: originChatKey, at: nowIso });
				while (state.pendingOrigins.length > 4) state.pendingOrigins.shift();
				// 仅在无冲突或列表仅 1 项时设置全局回退；多管理员并行时保留首项不被后来者覆写
				state.originChatKey = state.pendingOrigins[0]!.chatKey;
			} else if (originChatKey !== undefined) {
				state.originChatKey = undefined;
			}
			writeState(stateDir, state);
			scheduleBurstPolls();
		},
	};
}
