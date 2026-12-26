/**
 * Orca 编排桥（BRD-037 + BRD-038）：双通道推送企微，补齐「orca 侧事件/进展 → 用户」断链。
 *
 * 通道一（BRD-037 邮箱事件）：把 Orca orchestration 邮箱（澄清 ask / 权限升级
 * escalation / 卡住 status / worker 完成 worker_done）推送到企微。
 *
 * 通道二（BRD-038 任务跟踪，分任务跟进、终态即停）：实现已切至 ./orca-tracker.ts
 * （runTrackerTick 窄接口注入；跟踪卡渲染与邮箱终态结算同址），根因与设计见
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
import { createHash, randomUUID } from "node:crypto";
import { ToolAuditStore } from "../infra/tool-audit.ts";
import { matchesSensitive, matchesHardDeny } from "../../tools/bash.ts";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { log } from "../infra/logger.ts";
import { redactText, scopeRefOf } from "../infra/redact.ts";
import { spawnSpec, restrictToOwner } from "../infra/platform.ts";
import { writeJsonAtomic } from "../config/config-files.ts";
import { channelTag, ICON } from "../chat/ui.ts";
import type { AppConfig } from "../config/config.ts";
// BRD-038 跟踪差分实现已切至 orca-tracker.ts（依赖单向：orca-bridge → orca-tracker）。
import { clip, DISCOVERY_WINDOW_MS, pickStr, runTrackerTick, settleByMail } from "./orca-tracker.ts";
import type { OrcaBridgeDiag, OrcaBridgeState, OrcaCliRunner, OrcaPendingAsk, OrcaPendingSettle, OrcaTrackedTask } from "./orca-tracker.ts";
// BRD-043 R1：CLI 多路径探测回退（单点 resolveOrcaBin）。
import { resolveOrcaBin } from "./orca-cli-resolve.ts";
// F14（BRD-047）：输出截断复用 coding-exec runProcess 的 capture 原语（单点，不另造）。
import { cappedCapture } from "../../tools/coding-exec.ts";

// 被搬出的公开符号在此转口 re-export（消费方 import 路径零改动）。
export type { OrcaBridgeDiag, OrcaCliRunner, OrcaPendingAsk, OrcaTrackedTask } from "./orca-tracker.ts";
export { renderAgentWaitCard, renderHeartbeatCard, renderLostCard, renderSettleCard, renderZombieCard } from "./orca-tracker.ts";

const STATE_FILE = "orca-bridge.json";
const SEEN_CAP = 256;
const CLI_TIMEOUT_MS = 30_000;
/**
 * F14（BRD-047）：CLI stdout/stderr 捕获上限。口径取 256KiB——与 orca-status（同一 CLI
 * 族的 execSync maxBuffer）一致；截断逻辑复用 coding-exec runProcess 的 capture 原语
 * （cappedCapture 单点）。超限丢弃后续输出并带显式标记——CLI 刷屏不再无界累积耗尽
 * Pi 内存；超限 JSON 的解析失败错误信息可诊断（此前无界累积静默吃内存）。
 */
export const CLI_OUTPUT_CAPTURE_LIMIT = 256 * 1024;
const BODY_EXCERPT_CHARS = 600;
/** BRD-041 R2：主动推送 WeCom markdown 保守字节上限（实际硬限 ~4096B，留余量并按行分片不丢选项）。 */
export const ORCA_CARD_MAX_BYTES = 3_500;
/** BRD-041 R3：单条邮件推送失败重试上限（超限发极简死信告警并标 seen，防毒丸永久阻塞）。 */
const MAX_PUSH_RETRIES = 3;
/** BRD-041 R5：待答澄清指针上限（有界 FIFO，供 /orca status 展示）。 */
const PENDING_ASKS_CAP = 10;
/** BRD-041 R4：派发后短期加频核查延时（无需死等 60s 周期）。 */
const BURST_POLL_DELAYS_MS = [10_000, 30_000] as const;
/** BRD-043 R7①：读时对账去抖窗口（tickNow 连续调用 5s 内合并，不重复开销整轮）。 */
const DEBOUNCE_MS = 5_000;

/** 句柄验活周期：每 N 轮 inbox 轮询做一次 terminal list 验活（60s 轮询 ≈ 5 分钟）。
 * BRD-044 A2：导出供工具侧/状态侧计算「预计 N 秒」自愈窗口（N = 本值 × bridgePollMs）。 */
export const LIVENESS_EVERY_N_TICKS = 5;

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

export function orcaActionId(id: string): string {
	return createHash("sha256").update(id).digest("hex").slice(0, 8);
}

export interface OrcaBridgeHandle {
	respond?(chatKey: string, verb: string, id: string, body: string): Promise<string>;
	stop(): void;
	/** 手动触发一轮（测试/诊断用——立即执行，无去抖）。 */
	tickNow(): Promise<void>;
	/**
	 * BRD-043 R7①：用户可读入口的读时对账（5s 去抖合并；fire-and-forget 语义）。
	 * /orca status、/orca tasks、/code status 聚合区块渲染前调用——消灭「假在途 ≤1 拍」窗口。
	 */
	readSync(): Promise<void>;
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
				// BRD-043 R1：静默原因分类（读侧同样消毒——非法值 undefined 回退通用文案）。
				quietReason: doc.diag.quietReason === "cli-missing" || doc.diag.quietReason === "runtime-unavailable" ? doc.diag.quietReason : undefined,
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
			// BRD-044 A2：句柄失效/重建事件与连续失败计数（读侧同样消毒——非法值 undefined）。
			handleLostAt: typeof doc.handleLostAt === "string" ? doc.handleLostAt : undefined,
			handleRebuiltAt: typeof doc.handleRebuiltAt === "string" ? doc.handleRebuiltAt : undefined,
			handleFailStreak: typeof doc.handleFailStreak === "number" && Number.isFinite(doc.handleFailStreak) && doc.handleFailStreak >= 0 ? Math.floor(doc.handleFailStreak) : undefined,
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

/** 共享 CLI 执行原语（桥与 orca_exec 工具同一 argv 直跑/超时/数据根注入口径）。
 * BRD-043 R1：bin 解析升级为多路径候选回退（resolveOrcaBin 单点）——显式 bin 死链时
 * 逐个跳过候选（PATH 双名 orca/orca-ide → 常见安装位置），全部失败才报错（错误信息
 * 含候选探测清单，供 /orca status 与 doctor 修复指引）。 */
export function runOrcaCli(opts: { bin: string; userDataPath?: string; timeoutMs?: number }, args: string[]): Promise<{
	ok: boolean; exitCode: number | null; stdout: string; stderr: string; error?: string;
}> {
	const extraEnv: Record<string, string> = {};
	if (opts.userDataPath) extraEnv.ORCA_USER_DATA_PATH = opts.userDataPath;
	// BRD-043 R1：候选解析先行（进程内缓存；失败错误带探测清单）。
	const resolution = resolveOrcaBin({ bin: opts.bin });
	if (!resolution.bin) {
		const probedList = resolution.probed.slice(0, 4).map((p) => `${p.candidate}(${p.error ?? "?"})`).join("、");
		return Promise.resolve({ ok: false, exitCode: null, stdout: "", stderr: "", error: `未找到 orca CLI（候选探测全失败：${probedList}${resolution.probed.length > 4 ? "…" : ""}）——修复指引见 /orca status 或 minipibot doctor` });
	}
	const effectiveBin = resolution.bin;
	return new Promise((resolve) => {
		let spec;
		try {
			spec = spawnSpec(effectiveBin, args);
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
		// F14（BRD-047）：stdout/stderr 截断捕获（复用 cappedCapture 原语）——Buffer 累积
		// 超限即丢弃后续；收尾按截断字节数补显式标记（logger 同款形态），JSON 损坏可诊断。
		let out: Buffer = Buffer.alloc(0);
		let errOut: Buffer = Buffer.alloc(0);
		const stdoutState = { received: 0 };
		const stderrState = { received: 0 };
		let spawnError: Error | undefined;
		child.on("error", (e) => { spawnError = e; });
		child.stdout?.on("data", (d: Buffer) => { stdoutState.received += d.length; out = cappedCapture(out, d, CLI_OUTPUT_CAPTURE_LIMIT); });
		child.stderr?.on("data", (d: Buffer) => { stderrState.received += d.length; errOut = cappedCapture(errOut, d, CLI_OUTPUT_CAPTURE_LIMIT); });
		child.once("close", (code) => {
			if (spawnError) {
				const errno = (spawnError as NodeJS.ErrnoException).code;
				resolve({ ok: false, exitCode: null, stdout: decodeCaptured(out, stdoutState), stderr: decodeCaptured(errOut, stderrState), error: errno === "ENOENT" ? `未找到 orca CLI（${effectiveBin}）` : spawnError.message });
				return;
			}
			resolve({ ok: code === 0, exitCode: code, stdout: decodeCaptured(out, stdoutState), stderr: decodeCaptured(errOut, stderrState) });
		});
	});
}

/** F14（BRD-047）：截断捕获的 Buffer 解码；有丢弃字节时补显式标记（logger 同款形态）。 */
function decodeCaptured(buf: Buffer, state: { received: number }): string {
	const text = buf.toString("utf8");
	const dropped = state.received - buf.length;
	return dropped > 0 ? `${text}\n…[truncated ${dropped} bytes]` : text;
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

/** BRD-043 R8③：终态邮件的 verdict 判定（fail 族 → fail；done/complete/finish → ok）。 */
function isFailMail(row: OrcaMailRow): boolean {
	const type = (row.type ?? "").toLowerCase();
	return type.includes("fail") || type.includes("stop") || type.includes("error");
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
	const short = orcaActionId(id);
	if (type.includes("ask") || type.includes("question")) {
		return `答复：/orca reply ${short} <答复>，或让 bot 执行「orca-ide orchestration reply --id ${id} --body 答复」`;
	}
	if (type.includes("escalat")) {
		const payload = parseMailPayload(row.payload) ?? {};
		const dispatch = typeof payload.dispatchId === "string" ? payload.dispatchId : "";
		const prompt = typeof payload.approvalId === "string" ? payload.approvalId : typeof payload.promptId === "string" ? payload.promptId : "";
		const gate = pickStr(payload, ["gateId", "gate_id"]);
		if (gate) return `允许 /orca allow ${short}` + (dispatch && prompt ? ` · 拒绝 /orca deny ${short}` : "");
		if (dispatch && prompt) {
			return `拒绝 /orca deny ${short} 或「orca-ide orchestration deny --dispatch ${dispatch} --prompt ${prompt} --reason 理由」；允许请在对话中说明`;
		}
		return `处理：回复本消息说明意图，bot 会以「orchestration reply --id ${id}」转达`;
	}
	return "";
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

/** 桥是否应忽略该错误（Orca 未运行 / CLI 缺失属预期静默态）。
 * BRD-043 R1：CLI 缺失类静默（含候选探测全失败新文案）区别于 serve 未运行——
 * quietErrorKind 分类供状态文件 diag.quietReason 与告警卡（D1 默认关）取用。 */
function isQuietError(error: string): boolean {
	return quietErrorKind(error) !== undefined;
}

/** 静默原因分类（R1 预期行为 2：CLI 缺失/死链 vs 运行时不可达）。 */
export function quietErrorKind(error: string): "cli-missing" | "runtime-unavailable" | undefined {
	if (error.includes("未找到 orca CLI") || error.includes("候选探测全失败")) return "cli-missing";
	if (error.includes("runtime_unavailable") || error.includes("no_active_sender_terminal") || error.includes("connect ECONNREFUSED") || error.includes("ENOENT")) return "runtime-unavailable";
	return undefined;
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
	/**
	 * BRD-043 R8③：任务终态结算回注（邮箱全卡或差分简卡两条路径都触发）——向发起会话
	 * note 一条含终态与 dispatchId 的最新事实，覆盖 compact 摘要里陈旧的「进行中」叙述。
	 * 回执与 onCardPushed 同款 fail-open（回调异常只记日志）。
	 */
	onSettled?: (evt: { chatKey: string; dispatchId: string; verdict: "ok" | "fail"; title?: string }) => void;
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
	// BRD-043 R7①：最近一次 tick 完成时刻（读时对账去抖——tickNow 5s 内合并）。
	let lastTickDoneAt = 0;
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
	const pending = new Map<string, OrcaPendingSettle>();
	const responding = new Set<string>();
	const audit = new ToolAuditStore({ stateDir });
	async function respond(chatKey: string, verb: string, id: string, body: string): Promise<string> {
		const matches = state.pendingAsks?.filter(a => orcaActionId(a.msgId) === id || a.msgId === id) ?? [];
		const ask = matches[0];
		if (matches.length !== 1 || !ask || (ask.originChatKey && ask.originChatKey !== chatKey)) return "未找到唯一待答事项，请查看 /inbox。";
		if (responding.has(ask.msgId)) return "该事项正在处理。";
		if (body.length > 2000 || /[\0\r\n]/.test(body) || matchesSensitive(body, opts.config.sensitivePatterns) || matchesHardDeny(body, opts.config.shellHardDeny)) return "答复含敏感内容、禁止命令或无效字符。";
		if (verb === "reply" && !body) return "请填写答复内容。";
		responding.add(ask.msgId);
		try {
			const handle = opts.config.orca.bridgeTerminalHandle ?? readBridgeTerminalHandle(stateDir);
			if (!handle || stopped) return "桥句柄不可用，请查 /orca status。";
			const inbox = await run(["orchestration", "inbox", "--json", "--full", "--limit", "200"]);
			const row = inbox.ok ? extractMessages(inbox.json).find(r => r.id === ask.msgId && !r.handled && !rowRecipient(r).startsWith("dispatch:")) : undefined;
			if (!row || !isActionMail(row) || !state.pendingAsks?.includes(ask) || stopped) return "事项已处理或无法核实，请查 /orca status。";
			const payload = parseMailPayload(row.payload) ?? {};
			const gate = pickStr(payload, ["gateId", "gate_id"]);
			const dispatch = payloadDispatchId(row);
			const prompt = pickStr(payload, ["approvalId", "promptId", "approval_id", "prompt_id"]);
			const escalation = /escalat/i.test(row.type ?? "");
			const args = verb === "reply" && !escalation ? ["reply", "--id", row.id, "--body", body]
				: verb === "allow" && escalation && gate ? ["gate-resolve", "--id", gate, "--resolution", body || "允许本次"]
				: verb === "deny" && escalation && dispatch && prompt ? ["deny", "--dispatch", dispatch, "--prompt", prompt, "--reason", body || "用户拒绝"] : undefined;
			if (!args) return "此事项缺少对应操作所需的标识，请查 /orca status。";
			if (args.some(a => matchesSensitive(a, opts.config.sensitivePatterns) || matchesHardDeny(a, opts.config.shellHardDeny))) return "操作参数命中限制。";
			const ref = (value: string) => scopeRefOf(stateDir, [value]);
			const event = { callId: randomUUID(), approvalId: null, at: Date.now(), botRef: ref(opts.config.wecom.botId),
				subjectRef: ref(chatKey), entry: "wecom", sessionRef: ref(chatKey), taskRef: ref(row.id),
				toolId: "minipibot/orca_exec", verb: args[0]!, decision: "approved", backend: "orca", executionStarted: false };
			for (const kind of ["requested", "approval_decided", "started"] as const) {
				if (audit.appendDurable({ ...event, kind }).kind !== "committed") return "审计不可用，操作未发起。";
			}
			const result = await run(["orchestration", ...args, "--from", handle, "--json"]);
			const saved = audit.appendDurable({ ...event, kind: "settled", executionStarted: true, status: result.ok ? "succeeded" : "failed" });
			if (!result.ok) return "Orca 操作未确认，请先核对现场。";
			state.pendingAsks = state.pendingAsks.filter(a => a.msgId !== ask.msgId);
			writeState(stateDir, state);
			const summary = `[orca] ${id} 已处理（${verb}）`;
			opts.onCardPushed?.({ chatKey, msgId: ask.msgId, kind: verb, summary });
			return summary + (saved.kind === "committed" ? "" : "，终态审计待核对");
		} catch {
			return "Orca 操作结果待核对，请查 /orca status。";
		} finally {
			responding.delete(ask.msgId);
		}
	}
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
		ask.originChatKey = resolveTarget(dispatchId).chatKey;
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

	const markSeen = (ids: string[]): void => {
		state.seen = [...state.seen, ...ids].slice(-SEEN_CAP);
	};

	const createTerminal = async (): Promise<string | null> => {
		let res = await run(["terminal", "create", "--title", "minipibot-bridge", "--json"]);
		let handle = res.ok
			? ((res.json?.result as { terminal?: { handle?: unknown } } | undefined)?.terminal?.handle)
			: undefined;
		if (typeof handle !== "string" || !handle) {
			// 无头 serve（无 app 窗口）无默认工作区可解析，plain create 恒败——2026-12-23 实发
			// （本机无头沙箱 serve 句柄永不生成，树莓派 systemd 部署同型）：回退探测首个已注册
			// 工作区显式 --worktree 重试，句柄自愈不再依赖窗口/默认工作区存在。
			const wt = await run(["worktree", "ps", "--json"]);
			const first = (wt.json?.result as { worktrees?: { repoId?: unknown; path?: unknown }[] } | undefined)
				?.worktrees?.find((w) => typeof w?.repoId === "string" && typeof w?.path === "string");
			if (first) {
				res = await run(["terminal", "create", "--title", "minipibot-bridge", "--worktree", `id:${first.repoId}::${first.path}`, "--json"]);
				handle = res.ok
					? ((res.json?.result as { terminal?: { handle?: unknown } } | undefined)?.terminal?.handle)
					: undefined;
			}
		}
		if (typeof handle !== "string" || !handle) {
			log.debug("[orca-bridge] 专属终端创建失败:", res.error ?? "无 handle");
			return null;
		}
		state.terminalHandle = handle;
		// BRD-044 A2：重建成功事件（自愈中 → 就绪判据）；连续失败计数复位。
		state.handleRebuiltAt = new Date().toISOString();
		state.handleFailStreak = 0;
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
		// BRD-044 A2：失效事件记录（/orca status 与 orca_exec 报错的「自愈中」三态渲染原料）；
		// 连续失败计数累计——重建成功在 createTerminal 内复位。
		state.handleLostAt = new Date().toISOString();
		state.handleRebuiltAt = undefined;
		state.handleFailStreak = (state.handleFailStreak ?? 0) + 1;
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
				const kind = quietErrorKind(res.error ?? "");
				const flipped = dFail.health !== "quiet" || dFail.quietReason !== kind;
				dFail.health = "quiet";
				// BRD-043 R1：静默原因分类（CLI 缺失 vs 运行时不可达）——原因翻转即落盘（status 细化读此键）。
				if (kind) dFail.quietReason = kind;
				if (flipped) writeState(stateDir, state);
				if (kind) {
					if (!quiet) {
						quiet = true;
						log.info(kind === "cli-missing"
							? "[orca-bridge] orca CLI 不可用（缺失/死链，候选回退全失败），暂停轮询——修复指引见 /orca status"
							: "[orca-bridge] Orca 运行时不可达，暂停轮询（恢复后自动继续）");
					}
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
						if (d && isTerminalMail(effRow)) {
							const settledTask = state.tracked?.find((t) => t.dispatchId === d);
							settleByMail(state, pending, d);
							// BRD-043 R8③：邮箱全卡路径同样回注终态事实（verdict 按邮件类型判定——fail 族 → fail）。
							if (settledTask) noteSettled({ chatKey: settledTask.originChatKey ?? "", dispatchId: d, verdict: isFailMail(effRow) ? "fail" : "ok", title: settledTask.title });
						}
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
							askEvt.originChatKey = resolveTarget(d).chatKey;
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
			lastTickDoneAt = Date.now();
			// BRD-043 R7②：tick 结算后按最新跟踪态变频（在途→短档；清空→回落长档）。
			// 注意 tick 是闭包前向引用（armTimer 在下方定义、调用点均在启动后），互不早触发。
			if (!stopped) armTimer();
		}
	};

	// BRD-038 跟踪通道实现已切至 orca-tracker.ts：runTrackerTick 窄接口注入（状态/队列/推送回调仍由本闭包持有）。
	const noteSettled = (evt: { chatKey: string; dispatchId: string; verdict: "ok" | "fail"; title?: string }): void => {
		if (!evt.chatKey || !evt.chatKey.includes(":u:")) return;
		const label = evt.verdict === "ok" ? "完成" : "失败";
		const title = evt.title ? `「${clip(redactText(evt.title), 40)}」` : "";
		const text = `[orca] 任务${label}（dispatchId ${evt.dispatchId.slice(0, 20)}）${title}——此为最新终态事实；此前会话里若仍有「进行中」的旧叙述，以本条为准（回答状态问题前先查 /orca status 或 worker-list）。`;
		try { opts.onSettled?.({ ...evt, chatKey: evt.chatKey }); }
		catch (err) { log.warn("[orca-bridge] onSettled failed:", (err as Error).message); }
		log.info("[orca-bridge] 终态回注发起会话", { dispatchId: evt.dispatchId.slice(0, 24), verdict: evt.verdict, note: text.slice(0, 80) });
	};
	const watchTick = async (): Promise<void> => {
		await runTrackerTick({ stateDir, state, run, writeState, pushCard, recordPendingAsk, getLastPushAt: () => lastPushAt, pending, titleCache, onSettled: noteSettled });
	};

	// BRD-043 R7②：在途自适应加频——单 timer 变频（不新增常驻进程/timer）：
	// 跟踪表非空（含 pending 结算队列）→ 短档 activePollMs（缺省 15s，钳位 5..60s）；清空回落 pollMs。
	// 在途期正是用户盯着要结果的时期；空闲期不增负载。每次 tick 结算后按最新跟踪态重排下一拍间隔。
	const activePollMs = Math.max(5_000, Math.min(60_000, opts.pollMsOverride ? Math.max(opts.pollMsOverride, 5_000) : opts.config.orca.bridgeActivePollMs));
	const effectiveInterval = (): number => ((state.tracked?.length ?? 0) > 0 || pending.size > 0) && activePollMs < pollMs ? activePollMs : pollMs;
	let timer: ReturnType<typeof setInterval> | undefined;
	const armTimer = (): void => {
		if (timer) clearInterval(timer);
		timer = setInterval(() => { void tick(); }, effectiveInterval());
	};
	armTimer();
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
			if (timer) clearInterval(timer);
			timer = undefined;
			clearTimeout(early);
			for (const bt of burstTimers) clearTimeout(bt);
			burstTimers.clear();
		},
		respond,
		tickNow(): Promise<void> {
			// BRD-043 R7①：读时对账入口（tick 完成后按跟踪态重排间隔）。
			const p = tick();
			void p.then(() => { if (!stopped) armTimer(); }).catch(() => {});
			return p;
		},
		/**
		 * BRD-043 R7①：用户可读入口（/orca status、/orca tasks、/code status 区块）的读时对账——
		 * 5s 去抖合并连续读取（inFlight 重入保护在 tick 内）；fire-and-forget：渲染不等轮询完成
		 * （渲染读状态文件，本触发只保证「下一次读取前数据已新鲜」；去抖期内返回进行中的 Promise）。
		 */
		readSync(): Promise<void> {
			if (stopped) return Promise.resolve();
			if (inFlight) return Promise.resolve(); // 一轮在途：合并进本轮即可
			if (lastTickDoneAt && Date.now() - lastTickDoneAt < DEBOUNCE_MS) return Promise.resolve();
			return this.tickNow();
		},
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
