/**
 * ease 桥（BRD-052）：ease-cli/OmniSight 任务事件反向通知——宿主 tick 差量轮询 + 确定性
 * 判定 + 企微推送；发现判定零模型参与，答复恒由人驱动（经审批/信封，绝不自动代答）。
 *
 * 能力门控（本桥与 orca 桥的结构差异——上游契约分期）：
 * ease-cli/OmniSight 当前（0.9.0）只有拉模式且事件面未结构化（ease-mono EM-084 P0
 * 四项未落地）。本桥按「能力阶梯」运行，每一档都确定性可判：
 * - **monitor 档（本档现已可用）**：轮询 `status --json`（结构化 {server,state,message}，
 *   0.9.0 实测）——healthy（运行中）/ recovering（服务可达但未登录→推「需要 /login」
 *   提醒卡，同一失效期一次、恢复复位）/ unreachable（静默待恢复，orca 桥同口径）。
 * - **events 档（能力探针门控）**：差量拉取 + 事件类型化分类推送。探针每 N tick 经
 *   `agent-context --json` 现读 **contract.messagesCommand 结构化字段**（[EM-120-S1]
 *   契约对齐——schema ≥4；命令树/prose 推断已废弃，12-29 断裂教训上游立法）。差量走
 *   `--events-only`（上游滤周期心跳与用户消息）；游标 = 顶层 nextAfterSeq；任务级终态
 *   判据 = terminal 行带结构化 verdict（单源 server completionSummary join——步骤级
 *   交付 summary 同型恒无 verdict，不据此注销）。探针未命中（schema ≤3）事件通道保持
 *   关闭并在 diag 明示，绝不 LLM 读流水猜事件（BRD-052 RC3 纪律）。会话登记面 =
 *   /ease watch 宿主直答命令（serve-inbound stage-0，仅管理员单聊）。
 *
 * 设计约束（照抄 orca 桥纪律）：off（缺省）= 零开销零推送；tick 异常绝不外抛；推送
 * 失败不静默丢事件（提醒卡重试有界）；失败隔离单条卡；静默态翻转才记日志。
 * 架构合并（BRD-052）：CLI 子进程/轮询器/状态文件/markdown 降级原语共用
 * bridge-runtime.ts 单点；timer 与状态文件两桥各自独立（§5 边界）。
 */
import { createHash } from "node:crypto";
import { log } from "../infra/logger.ts";
import { redactText } from "../infra/redact.ts";
import { channelTag, ICON } from "../chat/ui.ts";
import type { AppConfig } from "../config/config.ts";
import {
	createBridgePoller,
	isFormatOrSizeError,
	readBridgeJson,
	runCliProcess,
	stripMarkdownForFallback,
	writeBridgeJson,
	type BridgePoller,
	type CliRunResult,
} from "./bridge-runtime.ts";
import { resolveEaseBin } from "./ease-cli-resolve.ts";

const STATE_FILE = "ease-bridge.json";
const CLI_TIMEOUT_MS = 30_000;
/** 能力探针周期：每 N tick 现读 agent-context（60s 轮询 ≈ 10 分钟；EM-084 出包后自动升级）。 */
export const CAPABILITY_PROBE_EVERY_N_TICKS = 10;
/** 登录提醒卡推送重试上限（超限放弃本轮失效期，防毒丸；恢复 healthy 后复位重算）。 */
const MAX_LOGIN_NOTIFY_RETRIES = 3;

/** 能力探针结果（agent-context 现读解析）。 */
export interface EaseCapability {
	schemaVersion?: number;
	/** 事件档武装（contract.messagesCommand 在位即武装——schema ≥4）。 */
	cursorMode: boolean;
	/** 差量命令面（契约字段直读：BOT.md 权威来源；命令树推断已废弃）。 */
	messagesCommand?: "session" | "task";
	checkedAt: string;
}

export interface EaseBridgeDiag {
	health?: "running" | "quiet";
	quietReason?: "cli-missing" | "runtime-unavailable" | "unknown-state";
	/** 事件通道档位：legacy = 上游契约未结构化（等待 EM-084 P0）。 */
	eventsMode?: "legacy" | "cursor";
	lastPollOkAt?: string;
	lastPushOkAt?: string;
	lastPushErrorAt?: string;
	lastPushError?: string;
	/** 最近一次 status.state 原值（健康检查面）。 */
	easeState?: string;
}

export interface EaseBridgeState {
	baselined?: boolean;
	/** 登录提醒已推（同一失效期一次；healthy 复位）。 */
	loginNotified?: boolean;
	loginNotifyFails?: number;
	/** 手工登记的跟踪会话（P0 面；P1 ease_exec 注记接线；message 通道待 EM-084 P0）。 */
	sessions?: Array<{ sessionId: string; chatKey?: string; registeredAt: string; label?: string; cardedAt?: string; hbCardAt?: string; auto?: boolean; hbSeen?: number; acceptedLabel?: string }>;
	/** [BRD-052 R2 events 档] 会话游标（--since 差量基线；seq 单调，重启续读）。 */
	cursors?: Record<string, number>;
	/** [BRD-052 R3 events 档] 事件去重账本（message id → fingerprint；防重启重推）。 */
	seenEvents?: Record<string, string>;
	capability?: EaseCapability;
	diag?: EaseBridgeDiag;
}

export interface EaseStatusRow {
	server?: string;
	state?: string;
	message?: string;
}

/** ease-cli status --json 的确定性状态集（0.9.0 实测；未知值按 quiet 处理不猜）。 */
export type EaseServiceState = "healthy" | "recovering" | "unreachable";

/** [执行中心跳卡] 长执行阶段服务端只发心跳（核对时间戳推进）——按会话 10 分钟节流转推
 * 「执行中」平安卡（orca「任务进行中」同款慢节奏）；窗口锚定 max(登记, 上次发卡)。 */
const HEARTBEAT_CARD_INTERVAL_MS = 10 * 60 * 1000;
/** A1 终态集（watch-events A1 帧判定同口径）：completed/failed/cancelled/paused。 */
const TERMINAL_STATUSES = new Set(["completed", "failed", "cancelled", "paused"]);

export function classifyEaseStatus(row: EaseStatusRow): { state: EaseServiceState | "unknown"; message: string } {
	const state = (row.state ?? "").toLowerCase();
	if (state === "healthy" || state === "recovering" || state === "unreachable") {
		return { state, message: (row.message ?? "").trim() };
	}
	return { state: "unknown", message: (row.message ?? "").trim() };
}

export interface EaseBridgeHandle {
	stop(): void;
	/** 手动触发一轮（测试/诊断用）。 */
	tickNow(): Promise<void>;
	/** 读时对账（去抖合并；fire-and-forget）。 */
	readSync(): Promise<void>;
	/** 手工登记跟踪会话（P0 面；message 通道待 EM-084 P0 启用）。label＝任务号（watch 时由
	 * 任务 code 带入；事件卡对外标识优先任务号，会话短码仅兜底——[会话 id→任务 id] 改造）。 */
	noteSession(sessionId: string, chatKey?: string, label?: string): void;
	/** 显式注销跟踪（/ease unwatch；终态自动注销之外）。返回是否确实移除。 */
	removeSession(sessionId: string): boolean;
	/** 活内存态快照（/ease status 宿主直答渲染——lastPollOkAt 等稳态字段不落盘）。 */
	snapshot(): EaseBridgeState;
}

function emptyState(): EaseBridgeState {
	return {};
}

export function readEaseBridgeState(stateDir: string): EaseBridgeState {
	const doc = readBridgeJson<Partial<EaseBridgeState>>(stateDir, STATE_FILE, emptyState());
	const sessions = Array.isArray(doc.sessions)
		? doc.sessions.filter((s): s is { sessionId: string; chatKey?: string; registeredAt: string; label?: string; cardedAt?: string; hbCardAt?: string; auto?: boolean; hbSeen?: number; acceptedLabel?: string } =>
			!!s && typeof s === "object" && typeof s.sessionId === "string" && s.sessionId.length > 0)
			.map((s) => ({ ...s, ...(typeof (s as { label?: unknown }).label === "string" && (s as { label?: unknown }).label ? {} : { label: undefined }) }))
		: [];
	const capability = doc.capability && typeof doc.capability === "object"
		? {
			schemaVersion: typeof doc.capability.schemaVersion === "number" ? doc.capability.schemaVersion : undefined,
			cursorMode: doc.capability.cursorMode === true,
			messagesCommand: doc.capability.messagesCommand === "task" || doc.capability.messagesCommand === "session" ? doc.capability.messagesCommand : undefined,
			checkedAt: typeof doc.capability.checkedAt === "string" ? doc.capability.checkedAt : "",
		}
		: undefined;
	const diag = doc.diag && typeof doc.diag === "object"
		? {
			health: doc.diag.health === "running" || doc.diag.health === "quiet" ? doc.diag.health : undefined,
			quietReason: doc.diag.quietReason === "cli-missing" || doc.diag.quietReason === "runtime-unavailable" || doc.diag.quietReason === "unknown-state" ? doc.diag.quietReason : undefined,
			eventsMode: doc.diag.eventsMode === "legacy" || doc.diag.eventsMode === "cursor" ? doc.diag.eventsMode : undefined,
			lastPollOkAt: typeof doc.diag.lastPollOkAt === "string" ? doc.diag.lastPollOkAt : undefined,
			lastPushOkAt: typeof doc.diag.lastPushOkAt === "string" ? doc.diag.lastPushOkAt : undefined,
			lastPushErrorAt: typeof doc.diag.lastPushErrorAt === "string" ? doc.diag.lastPushErrorAt : undefined,
			lastPushError: typeof doc.diag.lastPushError === "string" ? doc.diag.lastPushError : undefined,
			easeState: typeof doc.diag.easeState === "string" ? doc.diag.easeState : undefined,
		}
		: undefined;
	// [BRD-052 R2/R3] 游标与去重账本跨重启保留（字段契约「重启续读」）：重启窗口内的消息
	// 不回放历史但差量续投；终态若发生在停机窗口，重启后首拍仍能识别并注销（终态即停跨
	// 重启成立——旧版加载时丢弃两字段，重启=静默重建基线，停机期终态永不注销且漏完成卡）。
	const cursors: Record<string, number> | undefined = doc.cursors && typeof doc.cursors === "object" && !Array.isArray(doc.cursors)
		? Object.fromEntries(Object.entries(doc.cursors).filter(([k, v]) => k.length > 0 && typeof v === "number" && Number.isFinite(v)))
		: undefined;
	const seenEvents: Record<string, string> | undefined = doc.seenEvents && typeof doc.seenEvents === "object" && !Array.isArray(doc.seenEvents)
		? Object.fromEntries(Object.entries(doc.seenEvents).filter(([k, v]) => k.length > 0 && typeof v === "string" && v.length > 0))
		: undefined;
	return {
		baselined: doc.baselined === true,
		loginNotified: doc.loginNotified === true,
		loginNotifyFails: typeof doc.loginNotifyFails === "number" && doc.loginNotifyFails >= 0 ? Math.floor(doc.loginNotifyFails) : undefined,
		sessions,
		capability,
		diag,
		...(cursors ? { cursors } : {}),
		...(seenEvents ? { seenEvents } : {}),
	};
}

export function readEaseNotifyChatid(config: AppConfig): string | undefined {
	return config.ease.bridgeNotifyChatid || config.wecom.notifyChatid || undefined;
}

/** 共享 CLI 执行原语：ease-cli 候选解析 + argv 直跑（桥与未来 doctor/受管工具同口径）。 */
/** [会话单源 2026-12-31] ease-cli 登录态目录：<stateDir>/.ease——与 skill 侧 cli.py
 *  （ease_support.default_ease_dir）同约定单源。背景：桥此前 spawn 不注入 env，继承
 *  serve 真实 HOME（/home/jonyang）→ 会话落 ~/.ease 旧存储，与技能单源（~/.minipibot/.ease）
 *  互踢——网关 SessionRegistry 为 last-wins 单会话（issue 先吊销全部 active、checkpoint 只保
 *  最近会话），两侧自愈重登互杀（2026-12-31 实证：网关 30 条 stale-token 拒绝持续 46 分钟、
 *  self-heal 三连重登后 give_up、两侧 session.json 同分钟写入不同 token、技能侧 token 出生即死）。
 *  收敛后桥与技能同一存储，互踢面消除（桌面 shell 的 ~/.ease 为偶发调试面，桥自愈可恢复）。 */
export const easeSessionDir = (stateDir: string): string => `${stateDir}/.ease`;

/** 共享 CLI 执行原语：ease-cli 候选解析 + argv 直跑（桥与未来 doctor/受管工具同口径）。
 *  [会话单源 2026-12-31] stateDir 传入时注入 EASE_DIR（setdefault：process.env 显式设置
 *  优先，同 skill child_env 纪律）——桥与技能登录态收敛同一存储。 */
export function runEaseCli(opts: { bin: string; timeoutMs?: number; stateDir?: string }, args: string[]): Promise<CliRunResult> {
	const resolution = resolveEaseBin({ bin: opts.bin });
	if (!resolution.bin) {
		const probedList = resolution.probed.slice(0, 4).map((p) => `${p.candidate}(${p.error ?? "?"})`).join("、");
		return Promise.resolve({ ok: false, exitCode: null, stdout: "", stderr: "", error: `未找到 ease-cli（候选探测全失败：${probedList}${resolution.probed.length > 4 ? "…" : ""}）——修复指引：sudo ln -sf <真实 ease-cli> /usr/local/bin/ease-cli 或设 env MINIPIBOT_EASE_BIN` });
	}
	const env: Record<string, string> | undefined =
		(!process.env.EASE_DIR && opts.stateDir) ? { EASE_DIR: easeSessionDir(opts.stateDir) } : undefined;
	return runCliProcess(resolution.bin, args, { timeoutMs: opts.timeoutMs ?? CLI_TIMEOUT_MS, errorLabel: "ease-cli", ...(env ? { env } : {}) });
}

/** JSON 语义 runner（桥轮询用；测试注入同款签名）。 */
export type EaseCliRunner = (args: string[]) => Promise<{ ok: boolean; json?: Record<string, unknown>; error?: string }>;

function defaultRunner(config: AppConfig): EaseCliRunner {
	return async (args) => {
		const res = await runEaseCli({ bin: config.ease.bin, stateDir: config.stateDir }, args);
		if (res.error) return { ok: false, error: res.error };
		if (!res.ok) return { ok: false, error: (res.stderr || res.stdout).trim().slice(0, 300) || `exit ${res.exitCode}` };
		try {
			return { ok: true, json: JSON.parse(res.stdout) as Record<string, unknown> };
		} catch {
			return { ok: false, error: `输出不是 JSON: ${res.stdout.slice(0, 120)}` };
		}
	};
}

/**
 * 能力探针：agent-context 现读 [EM-120-S1 契约对齐]。读 `contract.messagesCommand` 结构化
 * 字段（BOT.md 唯一权威来源；schema 4 起在位）——**命令树推断废弃**（12-29 EM-096 实发教训
 * 上游已立法：命令面迁移须 bump schema_version＋弃用窗口，消费者按契约字段协商 fail-fast，
 * 按命令树/prose 推断不被支持）。无 contract 字段（schema ≤3）＝不武装事件档，diag 明示
 * legacy——升级 ease-cli 后无需重启自动升级（探针周期复查）。
 * 探针失败 fail-open（保留旧 capability / 未曾探过按 legacy）。
 */
export function parseEaseCapability(json: Record<string, unknown> | undefined): EaseCapability {
	const contract = json?.contract && typeof json?.contract === "object" ? json!.contract as Record<string, unknown> : undefined;
	const compatibility = json?.compatibility && typeof json?.compatibility === "object" ? json!.compatibility as Record<string, unknown> : undefined;
	const declared = compatibility?.schemaVersion;
	const version = typeof declared === "number" && Number.isFinite(declared) ? declared
		: typeof json?.schema_version === "number" ? json!.schema_version as number : undefined;
	const messagesCommand = contract?.messagesCommand === "task" || contract?.messagesCommand === "session"
		? contract.messagesCommand as "task" | "session" : undefined;
	return {
		schemaVersion: version,
		cursorMode: messagesCommand !== undefined,
		messagesCommand,
		checkedAt: new Date().toISOString(),
	};
}

function quietKind(error: string): "cli-missing" | "runtime-unavailable" {
	if (error.includes("未找到 ease-cli") || error.includes("候选探测全失败")) return "cli-missing";
	return "runtime-unavailable";
}

/**
 * [BRD-052 R3 events 档] 确定性事件分类（零 LLM——全部依 session messages 结构化字段）。
 * 分类依据（0.9.2 实测字段）：type（user_message/agent_message/question_card/progress/terminal/
 * coordination…）、authorId、content 首行关键词。四类推送＋其余静默：
 * - question_card → 问题提醒卡（答复经既有 task answer/choose 通道，桥绝不代答）；
 * - terminal（终态）→ 终态卡＋跟踪注销（终态即停）；
 * - progress（阶段推进）→ 轻量阶段卡（仅最新一条/轮，中间态差分可跳）；
 * - agent_message 含「失败/受阻/阻断」→ 阻塞卡（有界频次）。
 */
export type EaseEventKind = "question" | "terminal" | "stage" | "blocked" | "accepted" | "note";

export interface EaseSessionMessage {
	id?: string;
	/** 单调游标（`-o json` 出 number、缺省输出出 string——消费一律 Number 强转）。 */
	seq?: number | string;
	authorId?: string;
	type?: string;
	/** [EM-120-S1] 机器面结构化标记（schema 4）：heartbeat/stage/自由标识透传。 */
	subtype?: string;
	/** [EM-120-S1] 原始叙事节点透传（kind: stage|status）。 */
	node?: { kind: string; detail: string };
	/** [EM-120-S1] 任务级终态 verdict（server completionSummary 单源 join；步骤级交付恒无）。 */
	verdict?: string;
	content?: string;
	createdAt?: string;
}

export function classifyEaseMessage(message: EaseSessionMessage): EaseEventKind | undefined {
	const type = (message.type ?? "").toLowerCase();
	if (type === "question_card") return "question";
	if (type === "terminal") return "terminal";
	if (type === "progress") {
		// [EM-120-S1→EM-126] 心跳已由 drain 心跳卡分支前置消费（结构性依据 subtype=heartbeat）；
		// 此处留结构化字段一行防御（漏网心跳静默）——不再对人类面改写文案做正则。
		if (message.subtype === "heartbeat") return undefined;
		return "stage";
	}
	if (type === "agent_message" || type === "coordination") {
		const text = (message.content ?? "").slice(0, 400);
		if (/失败|受阻|阻断|卡住|异常/.test(text)) return "blocked";
		// [受理卡] 「已受理」＝送达→受理→终态三层口径的关键里程碑（2026-12-31 实发：盯守
		// 基线后唯一事件恰为受理 coordination，被防噪静默致全程无卡）。精确 /已受理/——
		// 「尚未收到任务受理回执」（未受理核对语）不含该连续子串，不误伤。
		if (/已受理/.test(text)) return "accepted";
		if (/已收到答复|继续处理|重新组织/.test(text)) return "note";
		return undefined;
	}
	// user_message / 其余类型不推（用户自己的动作与平台过程性消息）。
	return undefined;
}

/**
 * 差量游标＝顶层 nextAfterSeq（BOT.md 契约钉死恒在；Number 容忍字符串形态）。
 * 不再回退消息 seq 推导——契约面无该漂移空间。
 */
export function nextEaseMessagesCursor(json: Record<string, unknown>): number | undefined {
	const declared = json.nextAfterSeq;
	if (typeof declared === "number" && Number.isFinite(declared)) return declared;
	if (typeof declared === "string" && declared.trim() !== "" && Number.isFinite(Number(declared))) return Number(declared);
	return undefined;
}

/**
 * [EM-120-S1] 任务级终态 verdict（结构化字段透传——单源＝server completionSummary join）。
 * **无 verdict＝步骤级交付/过程性 summary，非任务终态**：type=terminal 来自 kind='summary'，
 * 成员步骤交付同型（既有隐患：旧文案正则版无法区分，任何 terminal 行都会触发注销）。
 * 消费侧判据＝「type=terminal 且带 verdict」——推终态卡与注销盯守同口径。
 */
export function easeTerminalVerdict(message: EaseSessionMessage): { kind: "completed" | "failed" | "cancelled"; title: string } | undefined {
	const verdict = message.verdict;
	if (verdict !== "completed" && verdict !== "failed" && verdict !== "cancelled") return undefined;
	return { kind: verdict, title: clipLine((message.content ?? "").trim(), 120) };
}

/** 登录提醒卡（WeCom markdown 纪律：不用反引号/空行，命令用「」纯文本）。 */
export function renderLoginNotifyCard(easeState: string, message: string, schemaVersion?: number): string {
	const detail = message ? `：${clipLine(redactText(message), 160)}` : "。";
	return `${ICON.warn} **${channelTag("ease")} 服务可达但未登录**（status=${easeState}）${detail}\n` +
		`任务查询暂不可用。请在对话中让 bot 执行「ease-cli /login」完成扫码登录（凭据动作走审批链，登录态持久），之后查询免审批直达。` +
		(schemaVersion !== undefined ? `\n（ease-cli agent-context schema v${schemaVersion}；任务事件推送待上游 EM-084 P0 落地后启用）` : "");
}

function clipLine(text: string, max: number): string {
	const flat = text.replace(/\s+/g, " ").trim();
	return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

/**
 * [2026-12-31 修复] 问题卡正文限宽（保留换行结构）：需人工动作的事件放宽到 1000 字符——
 * 旧版 clipLine(300) 把全文压平单行并截 300 字符，问题卡（含选项清单）常被切在正文中间，
 * 用户须追加询问才能拿到全文（e1492 收口问题卡实发形态）。企微 markdown 通道按
 * PUSH_MARKDOWN_CHUNK_BYTES（3500B）自动分块，1000 字符远未触界——信息性事件
 * （stage/blocked）维持窄口径 clipLine 不动，仅问题卡走本放宽口径。
 */
function clipQuestionBody(text: string, max = 1000): string {
	const trimmed = text.trim();
	return trimmed.length > max ? `${trimmed.slice(0, max)}…` : trimmed;
}

export function startEaseBridge(opts: {
	config: AppConfig;
	push: (markdown: string, targetChatid?: string) => Promise<void>;
	runner?: EaseCliRunner;
	pollMsOverride?: number;
}): EaseBridgeHandle | null {
	if (!opts.config.ease.bridgeEnabled) return null;
	const run = opts.runner ?? defaultRunner(opts.config);
	const stateDir = opts.config.stateDir;
	const pollMs = opts.pollMsOverride ?? opts.config.ease.bridgePollMs;
	let state = readEaseBridgeState(stateDir);
	const pollerStopped = { value: false };
	let tickCount = 0;
	let quiet = false;
	const notifyChatid = (): string | undefined => readEaseNotifyChatid(opts.config);

	const writeState = (): void => writeBridgeJson(stateDir, STATE_FILE, state);
	const ensureDiag = (): EaseBridgeDiag => state.diag ?? (state.diag = {});

	const pushCard = async (text: string): Promise<void> => {
		try {
			await opts.push(text, notifyChatid());
		} catch (err) {
			const msg = (err as Error).message ?? String(err);
			if (!isFormatOrSizeError(msg)) throw err;
			log.warn("[ease-bridge] markdown 推送受限，降级纯文本重试:", msg.slice(0, 120));
			await opts.push(stripMarkdownForFallback(text), notifyChatid());
		}
		ensureDiag().lastPushOkAt = new Date().toISOString();
	};

	/** 能力探针（每 N tick；失败保留旧值）。 */
	const probeCapability = async (): Promise<void> => {
		try {
			const res = await run(["agent-context", "--json"]);
			if (res.ok && res.json) {
				const next = parseEaseCapability(res.json);
				const prev = state.capability;
				if (prev?.cursorMode !== next.cursorMode || prev?.schemaVersion !== next.schemaVersion) {
					log.info("[ease-bridge] 能力探针更新", { schemaVersion: next.schemaVersion ?? "unknown", cursorMode: next.cursorMode });
				}
				state.capability = next;
				ensureDiag().eventsMode = next.cursorMode ? "cursor" : "legacy";
				writeState();
			}
		} catch (err) {
			log.debug("[ease-bridge] 能力探针失败（保留旧值）:", (err as Error).message);
		}
	};

	/** 登录提醒：同一失效期一次（持久化 loginNotified；healthy 复位）；推送失败重试有界。 */
	const notifyLoginNeeded = async (easeState: string, message: string): Promise<void> => {
		if (state.loginNotified) return;
		const fails = state.loginNotifyFails ?? 0;
		try {
			await pushCard(renderLoginNotifyCard(easeState, message, state.capability?.schemaVersion));
		} catch (err) {
			state.loginNotifyFails = fails + 1;
			const diag = ensureDiag();
			diag.lastPushErrorAt = new Date().toISOString();
			diag.lastPushError = redactText((err as Error).message ?? String(err)).slice(0, 120);
			writeState();
			if (state.loginNotifyFails >= MAX_LOGIN_NOTIFY_RETRIES) {
				log.warn("[ease-bridge] 登录提醒多次推送失败，本失效期放弃（恢复 healthy 后重算）", { fails: state.loginNotifyFails });
				state.loginNotified = true;
				writeState();
			}
			return;
		}
		state.loginNotified = true;
		state.loginNotifyFails = undefined;
		writeState();
		log.info("[ease-bridge] 未登录提醒已推送", { easeState });
	};

	const tick = async (): Promise<void> => {
		if (pollerStopped.value) return;
		try {
			tickCount += 1;
			// 首拍即探，此后每 N 拍复探（EM-084 出包后无需重启自动升级事件档）。
			if ((tickCount - 1) % CAPABILITY_PROBE_EVERY_N_TICKS === 0) await probeCapability();
			const res = await run(["status", "--json"]);
			if (!res.ok) {
				const kind = quietKind(res.error ?? "");
				const diag = ensureDiag();
				const flipped = diag.health !== "quiet" || diag.quietReason !== kind;
				diag.health = "quiet";
				diag.quietReason = kind;
				if (flipped) writeState();
				if (!quiet) {
					quiet = true;
					log.info(kind === "cli-missing"
						? "[ease-bridge] ease-cli 不可用（缺失/死链），暂停轮询——修复指引见桥状态（ease-bridge.json diag）"
						: "[ease-bridge] ease 服务端不可达，暂停轮询（恢复后自动继续）");
				}
				return;
			}
			if (quiet) { quiet = false; log.info("[ease-bridge] ease 服务已恢复，继续轮询"); }
			const diag = ensureDiag();
			const healthWasRunning = diag.health === "running";
			const prevEaseState = diag.easeState;
			diag.health = "running";
			diag.lastPollOkAt = new Date().toISOString();
			// 恢复即清陈旧静默因（旧版只在转 quiet 时写入、恢复从不清除——healthy 轮询正常却
			// 长期显示 runtime-unavailable，2026-12-31 review 实证该残留误导排障与状态判读）。
			const quietReasonCleared = diag.quietReason !== undefined;
			if (quietReasonCleared) diag.quietReason = undefined;
			const { state: easeState, message } = classifyEaseStatus((res.json ?? {}) as EaseStatusRow);
			diag.easeState = easeState;
			// SD 写入纪律（orca 桥同源）：稳态轮询不落盘——lastPollOkAt 常驻内存（读时对账），
			// 仅状态翻转（health/easeState/静默因清除）或登录提醒复位时持久化；否则 60s 档即 1440 次/天 SD 写。
			const flipped = !healthWasRunning || prevEaseState !== easeState || quietReasonCleared;
			if (easeState === "healthy") {
				if (state.loginNotified || state.loginNotifyFails) {
					state.loginNotified = false;
					state.loginNotifyFails = undefined;
					log.info("[ease-bridge] 登录态已恢复，提醒复位");
					writeState();
				} else if (flipped) {
					writeState();
				}
				// [BRD-052 R2/R3 events 档] healthy 且 cursorMode 且有跟踪会话 → 差量拉取＋分类推送。
				await drainTrackedSessions();
				return;
			}
			if (easeState === "recovering") {
				if (flipped) writeState();
				await notifyLoginNeeded(easeState, message);
				return;
			}
			// unreachable / unknown：服务不可达类——静默待恢复（记状态不推卡，orca 桥同口径）。
			if (flipped) writeState();
			if (easeState === "unreachable") {
				log.debug("[ease-bridge] 服务端 unreachable，静默待恢复", { message: clipLine(message, 80) });
			} else if (prevEaseState !== "unknown") {
				// 静默态翻转才记日志——同值重复（CLI 升级改词表等）不逐拍刷 warn。
				log.warn("[ease-bridge] status 返回未知状态（按静默处理，不猜）", { state: easeState, message: clipLine(message, 80) });
			}
		} catch (err) {
			log.warn("[ease-bridge] tick 异常:", (err as Error).message);
		}
	};

	/** [会话登记]（手动 /ease watch 与自动登记共用）：去重重插（label 沿用/人工覆盖 auto 标记）、
	 * 64 项上限、落盘。auto=true＝桥自发现（静默无基线卡＋auto-prune 兜底）。 */
	const registerSession = (sessionId: string, chatKey?: string, label?: string, auto = false): void => {
		const clean = sessionId.trim();
		if (!clean || clean.length > 128) return;
		const list = state.sessions ?? (state.sessions = []);
		const existing = list.findIndex((s) => s.sessionId === clean);
		// 重登不带 label 时沿用存量——陈旧会话身份不丢；显式 watch（auto=false）覆盖自动标记。
		const effectiveLabel = label ?? (existing >= 0 ? list[existing]!.label : undefined);
		if (existing >= 0) {
			// [F8] 原地更新（保留对象引用）——drain 在途快照持有的 entry 级记账（cardedAt/
			// hbCardAt/hbSeen/acceptedLabel）挂在同一对象上，splice+push 换新对象会丢在途变异。
			const e = list[existing]!;
			if (chatKey) e.chatKey = chatKey;
			if (effectiveLabel) e.label = effectiveLabel;
			if (auto) e.auto = true; else delete e.auto;
			e.registeredAt = new Date().toISOString();
		} else {
			list.push({ sessionId: clean, ...(chatKey ? { chatKey } : {}), ...(effectiveLabel ? { label: effectiveLabel } : {}), ...(auto ? { auto: true } : {}), registeredAt: new Date().toISOString() });
		}
		while (list.length > 64) list.shift();
		writeState();
	};

	/**
	 * [自动登记] task list 行拉取（本拍共享单次——原每会话各拉一次，自动登记后必拉）：失败
	 * 返回 undefined（跳过自动登记/行反查，沿用存量，下拍自愈）。
	 */
	const fetchTaskRows = async (): Promise<Array<Record<string, unknown>> | undefined> => {
		try {
			const res = await run(["task", "list", "--json"]);
			if (!res.ok || !res.json) return undefined;
			const rows = Array.isArray(res.json) ? res.json : Array.isArray((res.json as { tasks?: unknown }).tasks) ? (res.json as { tasks: unknown[] }).tasks : undefined;
			// F5：非对象行过滤（同 listEaseTasks）——脏行在分组/反查处抛 TypeError 会饿死整拍 drain。
			return Array.isArray(rows) ? rows.filter((r): r is Record<string, unknown> => !!r && typeof r === "object") : undefined;
		} catch {
			return undefined;
		}
	};

	/** 行反查（纯函数——消费本拍共享 rows；唯一命中放行，未命中/多义 undefined 不臆断）。 */
	const rowFromRows = (rows: Array<Record<string, unknown>> | undefined, sessionId: string): { label?: string; status?: string } | undefined => {
		if (!Array.isArray(rows)) return undefined;
		const hits = rows.filter((r) => typeof r.sessionId === "string" && r.sessionId === sessionId);
		if (hits.length === 0) return undefined;
		// [F3] 多行（跨任务轮复用：旧终态行＋新活跃行）取活跃（非终态）行——label 跟随当前
		// 任务轮；全终态多行不臆断（undefined→label 沿用存量）。
		const picked = hits.length === 1
			? hits[0]!
			: (hits.find((r) => !(typeof r.status === "string" && TERMINAL_STATUSES.has(r.status.toLowerCase()))) ?? undefined);
		if (!picked) return undefined;
		const label = picked.code ?? picked.id;
		const status = picked.status;
		return {
			...(typeof label === "string" && label.trim() ? { label: label.trim() } : {}),
			...(typeof status === "string" && status ? { status } : {}),
		};
	};

	/**
	 * [BRD-052 R2/R3 events 档] 差量拉取＋确定性分类推送（tick 内联，healthy 前置）。
	 * - [EM-120-S1 契约对齐] 单面差量：`<messagesCommand> messages --session-id … --since
	 *   <cursor> --limit 50`（命令族＝contract.messagesCommand 契约字段直读）。
	 *   [EM-126 执行中心跳卡] **不带 --events-only**——该面滤心跳致执行期唯一信号（核对
	 *   时间戳）进不来，心跳卡成死代码（2026-12-31 实发）；全消息面下心跳由执行中心跳卡
	 *   消费（10 分钟节流），user_message/其余由 classify 静默兜底；
	 * - 游标 = 顶层 nextAfterSeq（契约钉死恒在；nextEaseMessagesCursor 单点）；
	 * - 基线化：无游标的首拍只建基线（不回放历史——baselined 纪律，orca 桥同款）；
	 * - 分类（classifyEaseMessage 零 LLM）：question→问题卡／terminal→终态卡＋注销（**仅
	 *   任务级终态＝带结构化 verdict**；步骤级交付 summary 静默不注销——EM-120-S1 判据）／
	 *   stage→阶段卡／blocked→阻塞卡；其余静默。去重账本 seenEvents 防重启重推；
	 * - 终态即停（EM-094 C1）：任务级终态注销该会话跟踪；跟踪表清空回纯 monitor。
	 */
	const drainTrackedSessions = async (): Promise<void> => {
		if (!state.capability?.cursorMode) return;
		const messagesCommand = state.capability.messagesCommand ?? "task";
		let stateDirty = false;
		// [自动登记] task list 单次拉取共享本拍（行反查/自动登记同源）：按 sessionId 分组——
		// 组内有活跃（非终态）行且未登记即自动登记（auto=true 静默，label 取活跃行 code）；
		// 同 sessionId 多行（跨任务轮复用）套用唯一命中纪律——活跃行在则登记其 label，不翻拍。
		// 60 上限保护（F4）：逼近 64 上限停止自动登记，防 auto 洪泛逐出手工 watch。
		// 终态即停事件照常注销（drain 内）；漏网由 auto-prune 兜底——prune 在 drain **之后**
		// 执行且仅对该会话本拍消息拉取成功者生效（F1：先 prune 会吞终态卡；拉取失败跳过
		// prune 下拍自愈）；组内全部行终态才 prune；行缺失不 prune（分页下缺失≠不存在）。
		const taskRows = await fetchTaskRows();
		const rowsBySession = new Map<string, Array<Record<string, unknown>>>();
		if (taskRows) {
			for (const row of taskRows) {
				const sessionId = typeof row.sessionId === "string" ? row.sessionId : undefined;
				if (!sessionId) continue;
				const group = rowsBySession.get(sessionId) ?? [];
				group.push(row);
				rowsBySession.set(sessionId, group);
			}
			const terminalStatus = new Set(["completed", "failed", "cancelled", "paused"]);
			const trackedIds = new Set((state.sessions ?? []).map((s) => s.sessionId));
			for (const [sessionId, group] of rowsBySession) {
				if (trackedIds.has(sessionId)) continue;
				const activeRow = group.find((r) => !(typeof r.status === "string" && terminalStatus.has(r.status.toLowerCase())));
				if (!activeRow) continue;
				if ((state.sessions?.length ?? 0) >= 60) {
					log.info("[ease-bridge] 登记表逼近上限，暂停自动登记（保手工 watch）", { count: state.sessions?.length ?? 0 });
					break;
				}
				const label = typeof activeRow.code === "string" && activeRow.code ? activeRow.code : typeof activeRow.id === "string" && activeRow.id ? activeRow.id : undefined;
				registerSession(sessionId, undefined, label, true);
				stateDirty = true;
				log.info("[ease-bridge] 自动登记活跃任务", { sessionId: sessionId.slice(0, 8), ...(label ? { label } : {}) });
			}
		}
		const tracked = state.sessions ?? [];
		const fetchedThisTick = new Set<string>(); // F1：本拍消息拉取成功的会话（prune 前置条件）
		if (tracked.length === 0) {
			if (stateDirty) writeState();
			return;
		}
		for (const entry of [...tracked]) {
			const sessionId = entry.sessionId;
			try {
				const cursor = state.cursors?.[sessionId];
				const args = ["-o", "json", messagesCommand, "messages", "--session-id", sessionId, "--limit", "50",
					...(cursor !== undefined ? ["--since", String(cursor)] : [])];
				const res = await run(args);
				if (!res.ok || !res.json || !Array.isArray(res.json.messages)) continue;
				fetchedThisTick.add(sessionId); // F1：拉取成功才可 prune（失败跳过下拍自愈，不吞终态卡）
				const messages = res.json.messages as EaseSessionMessage[];
				const nextCursor = nextEaseMessagesCursor(res.json);
				// [会话 id→任务 id] 事件卡身份＋[注册状态卡] 现态数据源：本拍共享 taskRows 反查
				// （零额外 CLI 调用；失败/未命中沿用存量 label——不臆断，同 resolveEaseTarget 纪律）。
				let rowCache: { label?: string; status?: string } | undefined | null = null;
				const rowFor = async (): Promise<{ label?: string; status?: string } | undefined> => {
					if (rowCache === null) {
						const fresh = rowFromRows(taskRows, sessionId);
						rowCache = fresh;
						if (fresh?.label && fresh.label !== entry.label) {
							entry.label = fresh.label;
							stateDirty = true;
						}
					}
					return rowCache;
				};
				const labelFor = async (): Promise<string | undefined> => (await rowFor())?.label ?? entry.label;
				// [注册状态卡]（orca「任务进行中」同款）：登记后首拍推现态卡——消「注册后
				// 静默期」＋管线活性回执。触发＝登记晚于上次发卡（unwatch 后重登记同发，游标
				// 已在也发——首版只挂在基线分支漏重登记场景，实发 22:13 重盯守无卡）；行反查
				// 命中才发（无行＝无现态可报，陈旧幽灵盯守不发）；发卡记 cardedAt 防重，
				// 反查暂失败下拍自愈重试。
				const row = await rowFor();
				if (row && !entry.auto && entry.registeredAt > (entry.cardedAt ?? "")) {
					const ident = row.label ? `任务 ${row.label}` : `会话 ${sessionId.slice(0, 8)}`;
					await pushCard(`${ICON.info} **${channelTag("ease")} 盯守生效**（${ident}）\n状态：${row.status ?? "未知"}｜游标基线已建——此后受理/进展/受阻/终态自动推送，历史不回放。`);
					entry.cardedAt = new Date().toISOString();
					stateDirty = true;
				}
				if (cursor === undefined) {
					// 首拍建基线：只记游标不推历史（重启后游标丢失同口径）。
					if (nextCursor !== undefined) {
						(state.cursors ?? (state.cursors = {}))[sessionId] = nextCursor;
						stateDirty = true;
					}
					continue;
				}
				// [定时节流播报] 心跳批内先聚合：计数＋留末条，循环外统一判窗（同批多心跳
				// 一次播报——首条即推会吞掉同批余量，实发测试钉住）。
				let lastHeartbeat: EaseSessionMessage | undefined;
				for (const message of messages) {
					// [执行中心跳卡] 长执行阶段唯一信号＝心跳（核对时间戳推进）——静默数小时＝
					// 用户零感知。10 分钟/会话节流聚合播报；窗口锚 max(登记, 上次心跳卡, 基线卡)
					// ——紧随登记/基线卡不近重复；终态/受理/受阻事件不走节流。
					if (message.type === "progress" && message.subtype === "heartbeat") {
						entry.hbSeen = (typeof entry.hbSeen === "number" ? entry.hbSeen : 0) + 1;
						lastHeartbeat = message;
						stateDirty = true; // 计数变更落盘（聚合跨重启不丢——静默心跳入账不丢的保障）
						continue;
					}
					const kind = classifyEaseMessage(message);
					// 终态行仅任务级（带 verdict）构成事件——步骤级交付 summary 静默。
					if (!kind || (kind === "terminal" && easeTerminalVerdict(message) === undefined)) continue;
					// [受理去重] 核对循环每轮重发「任务已受理」coordination——受理是每任务一次的
					// 里程碑：当前任务已报过即静默（label 变更＝新任务轮，可再报）。实发频率过高
					// 用户反馈（2026-12-31 22:5x）。
					// [F2 修正] 身份＝label ?? sessionId（评审复现：双 undefined 归一 "" 致无 label
					// 会话首次受理被永久静默——受理确认恰是这类会话唯一可达的里程碑）。
					const accIdentity = entry.label ?? entry.sessionId;
					if (kind === "accepted" && entry.acceptedLabel === accIdentity) continue;
					const messageId = message.id ?? `${sessionId}:${message.seq ?? "?"}`;
					const fingerprint = easeEventFingerprint(sessionId, (message.content ?? "").slice(0, 200));
					if (state.seenEvents?.[messageId] === fingerprint) continue;
					((state.seenEvents ?? (state.seenEvents = {}))[messageId] = fingerprint);
					stateDirty = true;
					const isAccepted = kind === "accepted";
					await pushEaseEventCard(kind, message, sessionId, await labelFor());
					if (isAccepted) { entry.acceptedLabel = accIdentity; stateDirty = true; } // F7：推送成功后才记账（失败下拍重发）
				}
				// [定时节流播报] 聚合判窗（本批心跳计满入账后统一判定）：到点推「执行中」
				// 平安摘要（期间 N 次核对＝跨批累计），重置计数＋hbCardAt 记账。
				if (lastHeartbeat) {
					const last = Math.max(
						Date.parse(entry.cardedAt ?? "") || 0,
						Date.parse(entry.hbCardAt ?? "") || 0,
						Date.parse(entry.registeredAt ?? "") || 0,
					);
					if (Date.now() - last >= HEARTBEAT_CARD_INTERVAL_MS) {
						const label = await labelFor();
						const ident = label ? `任务 ${label}` : `会话 ${sessionId.slice(0, 8)}`;
						const seen = entry.hbSeen ?? 1;
						// F7：记账移到推送成功后——失败保留计数/窗口，下拍自愈重发（与基线卡同口径）。
						await pushCard(`${ICON.info} **${channelTag("ease")} 执行中**（${ident}）\n${clipLine(redactText((lastHeartbeat.content ?? "").trim()), 160)}${seen > 1 ? `\n期间 ${seen} 次核对` : ""}\n（执行期约 10 分钟聚合播报一次；受理/受阻/终态随时推）`);
						entry.hbCardAt = new Date().toISOString();
						entry.hbSeen = 0;
						stateDirty = true;
					}
				}
				if (nextCursor !== undefined && nextCursor > cursor) {
					state.cursors![sessionId] = nextCursor;
					stateDirty = true;
				}
				// 终态即停：任务级终态（terminal 且带 verdict）注销跟踪。
				if (messages.some((m) => classifyEaseMessage(m) === "terminal" && easeTerminalVerdict(m) !== undefined)) {
					state.sessions = (state.sessions ?? []).filter((s) => s.sessionId !== sessionId);
					delete state.cursors?.[sessionId];
					stateDirty = true;
					log.info("[ease-bridge] 会话终态，跟踪注销", { sessionId: sessionId.slice(0, 8), ...(entry.label ? { label: entry.label } : {}) });
				}
			} catch (err) {
				log.debug("[ease-bridge] 差量拉取异常（单会话隔离）:", (err as Error).message);
			}
		}
		// [auto-prune 兜底]（F1：移到 drain 之后——先 prune 会吞终态卡，实测复现）；仅对
		// 本拍消息拉取成功的 auto 项生效（失败=下拍自愈）；组内全部行终态才注销（行缺失
		// 不 prune——分页防误删）；终态事件路径已在 drain 内注销，此处为漏网兜底。
		{
			const terminalStatus = new Set(["completed", "failed", "cancelled", "paused"]);
			for (const entry of state.sessions ?? []) {
				if (!entry.auto || !fetchedThisTick.has(entry.sessionId)) continue;
				const group = rowsBySession.get(entry.sessionId);
				if (!group || group.length === 0) continue;
				const allTerminal = group.every((r) => typeof r.status === "string" && terminalStatus.has(r.status.toLowerCase()));
				if (allTerminal) {
					state.sessions = (state.sessions ?? []).filter((s) => s.sessionId !== entry.sessionId);
					delete state.cursors?.[entry.sessionId];
					stateDirty = true;
					log.info("[ease-bridge] 自动登记任务终态，跟踪注销", { sessionId: entry.sessionId.slice(0, 8), ...(entry.label ? { label: entry.label } : {}) });
				}
			}
		}
		// 去重账本有界（最近 200 条）。
		const seen = state.seenEvents;
		if (seen && Object.keys(seen).length > 200) {
			for (const key of Object.keys(seen).slice(0, Object.keys(seen).length - 200)) delete seen[key];
			stateDirty = true;
		}
		if (stateDirty) writeState();
	};

	/** [BRD-052 R3] 事件卡渲染（markdown 纪律与登录卡同源；失败重试有界沿 pushCard 链）。
	 * [会话 id→任务 id] 对外标识优先任务号（label＝watch 登记任务 code／推卡前 task list 反查），
	 * 会话短码仅无任务号时兜底——手机端可辨识「哪个任务」，会话 id 无行动价值。 */
	const pushEaseEventCard = async (kind: EaseEventKind, message: EaseSessionMessage, sessionId: string, label?: string): Promise<void> => {
		const text = redactText((message.content ?? "").trim());
		const short = sessionId.slice(0, 8);
		const ident = label ? `任务 ${label}` : `会话 ${short}`;
		if (kind === "accepted") {
			// [受理卡] 受理里程碑（三层口径第二层）——reg 与派发后的首个确定性确认。
			await pushCard(`${ICON.ok} **${channelTag("ease")} 任务已受理**（${ident}）\n${clipLine(text, 200)}`);
			return;
		}
		if (kind === "question") {
			// [2026-12-31 修复] 问题卡正文走 clipQuestionBody（1000 字符/保留换行）——
			// 需人工事件完整性优先：三选项等关键决策材料须随卡直达，不再截 300。
			await pushCard(`${ICON.alert} **${channelTag("ease")} 任务需要你的输入**（${ident}）\n${clipQuestionBody(text)}\n回复场景名/选项内容，或在聊天中让 bot 经「task answer」答复（审批链）。`);
			return;
		}
		if (kind === "terminal") {
			const verdict = easeTerminalVerdict(message);
			if (!verdict) return;
			const icon = verdict.kind === "completed" ? ICON.ok : verdict.kind === "failed" ? ICON.warn : ICON.stop;
			await pushCard(`${icon} **${channelTag("ease")} 任务终态**（${verdict.kind}，${ident}）\n${verdict.title}\n本会话盯守已停止（终态即停）。`);
			return;
		}
		if (kind === "stage") {
			await pushCard(`${ICON.info} **${channelTag("ease")} 进展**（${ident}）\n${clipLine(text, 200)}`);
			return;
		}
		if (kind === "blocked") {
			await pushCard(`${ICON.warn} **${channelTag("ease")} 任务受阻**（${ident}）\n${clipLine(text, 200)}`);
		}
	};

	// BRD-052 R5：变频轮询——事件通道激活（cursorMode 且有跟踪会话）→ 短档；monitor 档恒长档。
	const activePollMs = Math.max(5_000, Math.min(60_000, opts.pollMsOverride ? Math.max(opts.pollMsOverride, 5_000) : opts.config.ease.bridgeActivePollMs));
	const effectiveInterval = (): number =>
		state.capability?.cursorMode && (state.sessions?.length ?? 0) > 0 && activePollMs < pollMs ? activePollMs : pollMs;
	const poller: BridgePoller = createBridgePoller({ getIntervalMs: effectiveInterval, onTick: tick, earlyMs: 3_000, debounceMs: 5_000 });
	return {
		stop(): void {
			pollerStopped.value = true;
			poller.stop();
		},
		tickNow(): Promise<void> {
			return poller.tickNow();
		},
		readSync(): Promise<void> {
			if (pollerStopped.value) return Promise.resolve();
			return poller.readSync();
		},
		noteSession(sessionId: string, chatKey?: string, label?: string, auto = false): void {
			registerSession(sessionId, chatKey, label, auto);
		},
		removeSession(sessionId: string): boolean {
			const list = state.sessions;
			if (!list) return false;
			const idx = list.findIndex((s) => s.sessionId === sessionId);
			if (idx < 0) return false;
			list.splice(idx, 1);
			delete state.cursors?.[sessionId];
			writeState();
			return true;
		},
		snapshot(): EaseBridgeState {
			return state;
		},
	};
}

/** 事件内容指纹（未来 events 档的去重键基元；monitor 档暂不消费——EM-084 P0 落地即用）。 */
export function easeEventFingerprint(sessionId: string, content: string): string {
	return createHash("sha256").update(`${sessionId}\0${content}`).digest("hex");
}
