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
 * - **events 档（EM-084 P0 落地后启用）**：`session messages --since <cursor>` 差量
 *   拉取 + 事件类型化分类推送。本档由能力探针门控——每 N tick 经 `agent-context --json`
 *   现读契约（schema_version + session messages 是否支持 --since 游标），探针未命中前
 *   事件通道保持关闭并在 diag 明示，绝不 LLM 读流水猜事件（BRD-052 RC3 纪律）。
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
/** [R6] task create 发现窗口：注记后窗口内 tick 经 session list 差分注册新会话（审批延迟覆盖）。 */
export const EASE_DISCOVERY_WINDOW_MS = 30 * 60_000;
/** [R6] 停滞探测阈值：跟踪会话 ≥6h 无任何新消息 → 僵尸卡（每会话一次，新消息复位；不自动取消）。 */
export const EASE_ZOMBIE_STALL_MS = 6 * 60 * 60_000;
/** [R6] 会话基线账本上限（FIFO——发现窗口差分的「已知集」，防无界增长）。 */
const SEEN_SESSIONS_CAP = 256;

/** 能力探针结果（agent-context 现读解析）。 */
export interface EaseCapability {
	schemaVersion?: number;
	/** EM-084 R3 差量游标：session messages 支持 --since 时 true（0.9.0 = false）。 */
	cursorMode: boolean;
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
	/** 登记的跟踪会话（手工登记 + P1 ease_exec 注记/发现窗口注册；events 档差量拉取）。 */
	sessions?: Array<{
		sessionId: string;
		chatKey?: string;
		registeredAt: string;
		/** [R6] 最后一次观察到新消息的时刻（停滞探测基准；缺省回退 registeredAt）。 */
		lastEventAt?: string;
		/** [R6] 僵尸卡已推（≥6h 无新消息；新消息复位）。 */
		zombieNotified?: boolean;
	}>;
	/** [BRD-052 R2 events 档] 会话游标（--since 差量基线；seq 单调，重启续读）。 */
	cursors?: Record<string, number>;
	/** [BRD-052 R3 events 档] 事件去重账本（message id → fingerprint；防重启重推）。 */
	seenEvents?: Record<string, string>;
	/** [R6] task create 发现窗口（30min；窗口内 tick 经 session list 差分注册新会话）。 */
	pendingDiscoveries?: Array<{ chatKey?: string; at: string }>;
	/** [R6] 会话基线账本（FIFO ≤256——发现窗口差分的「已知集」；旧会话入账不跟踪）。 */
	seenSessions?: string[];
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
	/** 手工登记跟踪会话（P0 面；events 档差量拉取）。 */
	noteSession(sessionId: string, chatKey?: string): void;
	/**
	 * [BRD-052 R6] ease_exec 变更注记：`task-create` → 开 30min 发现窗口（差分注册新会话
	 * 并触发即时核查拍）；`session-note:<sessionId>` → 直接登记跟踪该会话。
	 */
	noteMutation(mutation: string, chatKey?: string): void;
}

function emptyState(): EaseBridgeState {
	return {};
}

export function readEaseBridgeState(stateDir: string): EaseBridgeState {
	const doc = readBridgeJson<Partial<EaseBridgeState>>(stateDir, STATE_FILE, emptyState());
	const sessions = Array.isArray(doc.sessions)
		? doc.sessions.filter((s): s is { sessionId: string; chatKey?: string; registeredAt: string; lastEventAt?: string; zombieNotified?: boolean } =>
			!!s && typeof s === "object" && typeof s.sessionId === "string" && s.sessionId.length > 0)
		: [];
	const pendingDiscoveries = Array.isArray(doc.pendingDiscoveries)
		? doc.pendingDiscoveries.filter((p): p is { chatKey?: string; at: string } =>
			!!p && typeof p === "object" && typeof p.at === "string")
		: undefined;
	const seenSessions = Array.isArray(doc.seenSessions)
		? doc.seenSessions.filter((s): s is string => typeof s === "string" && s.length > 0).slice(-SEEN_SESSIONS_CAP)
		: undefined;
	const capability = doc.capability && typeof doc.capability === "object"
		? { schemaVersion: typeof doc.capability.schemaVersion === "number" ? doc.capability.schemaVersion : undefined, cursorMode: doc.capability.cursorMode === true, checkedAt: typeof doc.capability.checkedAt === "string" ? doc.capability.checkedAt : "" }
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
	return {
		baselined: doc.baselined === true,
		loginNotified: doc.loginNotified === true,
		loginNotifyFails: typeof doc.loginNotifyFails === "number" && doc.loginNotifyFails >= 0 ? Math.floor(doc.loginNotifyFails) : undefined,
		sessions,
		cursors: doc.cursors && typeof doc.cursors === "object" ? doc.cursors : undefined,
		seenEvents: doc.seenEvents && typeof doc.seenEvents === "object" ? doc.seenEvents : undefined,
		pendingDiscoveries,
		seenSessions,
		capability,
		diag,
	};
}

export function readEaseNotifyChatid(config: AppConfig): string | undefined {
	return config.ease.bridgeNotifyChatid || config.wecom.notifyChatid || undefined;
}

/** 共享 CLI 执行原语：ease-cli 候选解析 + argv 直跑（桥与未来 doctor/受管工具同口径）。 */
export function runEaseCli(opts: { bin: string; timeoutMs?: number }, args: string[]): Promise<CliRunResult> {
	const resolution = resolveEaseBin({ bin: opts.bin });
	if (!resolution.bin) {
		const probedList = resolution.probed.slice(0, 4).map((p) => `${p.candidate}(${p.error ?? "?"})`).join("、");
		return Promise.resolve({ ok: false, exitCode: null, stdout: "", stderr: "", error: `未找到 ease-cli（候选探测全失败：${probedList}${resolution.probed.length > 4 ? "…" : ""}）——修复指引：sudo ln -sf <真实 ease-cli> /usr/local/bin/ease-cli 或设 env MINIPIBOT_EASE_BIN` });
	}
	return runCliProcess(resolution.bin, args, { timeoutMs: opts.timeoutMs ?? CLI_TIMEOUT_MS, errorLabel: "ease-cli" });
}

/** JSON 语义 runner（桥轮询用；测试注入同款签名）。 */
export type EaseCliRunner = (args: string[]) => Promise<{ ok: boolean; json?: Record<string, unknown>; error?: string }>;

function defaultRunner(config: AppConfig): EaseCliRunner {
	return async (args) => {
		const res = await runEaseCli({ bin: config.ease.bin }, args);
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
 * 能力探针：agent-context 现读（0.9.0 schema_version=1；session messages 无 --since →
 * cursorMode=false）。探针失败 fail-open（保留旧 capability / 未曾探过按 legacy）。
 */
export function parseEaseCapability(json: Record<string, unknown> | undefined): EaseCapability {
	let cursorMode = false;
	const commands = Array.isArray(json?.commands) ? json!.commands as Array<Record<string, unknown>> : [];
	const session = commands.find((c) => c?.name === "session" && Array.isArray(c.commands)) as { commands?: Array<Record<string, unknown>> } | undefined;
	const messages = session?.commands?.find((c) => c?.name === "messages");
	if (messages && Array.isArray(messages.options)) {
		cursorMode = (messages.options as Array<Record<string, unknown>>)
			.some((o) => typeof o?.flag === "string" && o.flag.startsWith("--since"));
	}
	const version = json?.schema_version;
	return {
		schemaVersion: typeof version === "number" ? version : undefined,
		cursorMode,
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
export type EaseEventKind = "question" | "terminal" | "stage" | "blocked" | "note";

export interface EaseSessionMessage {
	id?: string;
	seq?: number;
	authorId?: string;
	type?: string;
	content?: string;
	createdAt?: string;
}

export function classifyEaseMessage(message: EaseSessionMessage): EaseEventKind | undefined {
	const type = (message.type ?? "").toLowerCase();
	if (type === "question_card") return "question";
	if (type === "terminal") return "terminal";
	if (type === "progress") return "stage";
	if (type === "agent_message" || type === "coordination") {
		const text = (message.content ?? "").slice(0, 400);
		if (/失败|受阻|阻断|卡住|异常/.test(text)) return "blocked";
		if (/已收到答复|继续处理|重新组织/.test(text)) return "note";
		return undefined;
	}
	// user_message / 其余类型不推（用户自己的动作与平台过程性消息）。
	return undefined;
}

/** 终态判定（terminal 消息 content 前缀）——决定跟踪注销与卡片文案。 */
export function easeTerminalVerdict(message: EaseSessionMessage): { kind: "completed" | "failed" | "cancelled" | "other"; title: string } {
	const text = (message.content ?? "").trim();
	if (/^这项工作已经完成|已完成/.test(text) || text.includes(ICON.ok)) return { kind: "completed", title: clipLine(text, 80) };
	if (/失败|受阻|阻断/.test(text)) return { kind: "failed", title: clipLine(text, 120) };
	if (/已取消|取消/.test(text)) return { kind: "cancelled", title: clipLine(text, 80) };
	return { kind: "other", title: clipLine(text, 80) };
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

function nowIso(): string {
	return new Date().toISOString();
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
			const { state: easeState, message } = classifyEaseStatus((res.json ?? {}) as EaseStatusRow);
			diag.easeState = easeState;
			// SD 写入纪律（orca 桥同源）：稳态轮询不落盘——lastPollOkAt 常驻内存（读时对账），
			// 仅状态翻转（health/easeState）或登录提醒复位时持久化；否则 60s 档即 1440 次/天 SD 写。
			const flipped = !healthWasRunning || prevEaseState !== easeState;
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
				// [BRD-052 R6] 发现窗口核查（task create 注记 → 差分注册新会话）。
				await sweepDiscovery();
				// [BRD-052 R6] 停滞探测（≥6h 无新消息僵尸卡，每会话一次）。
				await checkStalledSessions();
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

	/**
	 * 会话登记内部实现（手工 noteSession 与 R6 发现窗口/注记共用）：
	 * - fresh（发现窗口注册的新会话）：cursor=0——首拍即全量拉取分类推送（会话为本 bot
	 *   刚派工创建，事件自创建起都该推；存量手工登记不回放历史，首拍只建基线）；
	 * - 重复登记 = 刷新位置与 registeredAt（既有语义，保留）。
	 */
	const noteSessionInternal = (sessionId: string, chatKey?: string, opts?: { fresh?: boolean }): void => {
		const clean = sessionId.trim();
		if (!clean || clean.length > 128) return;
		const list = state.sessions ?? (state.sessions = []);
		const existing = list.findIndex((s) => s.sessionId === clean);
		if (existing >= 0) list.splice(existing, 1);
		list.push({
			sessionId: clean,
			...(chatKey ? { chatKey } : {}),
			registeredAt: nowIso(),
		});
		if (opts?.fresh) {
			(state.cursors ?? (state.cursors = {}))[clean] = 0;
		}
		while (list.length > 64) list.shift();
		writeState();
	};

	/**
	 * [BRD-052 R2/R3 events 档] 差量拉取＋确定性分类推送（tick 内联，healthy 前置）。
	 * - 每个跟踪会话：session messages --since <cursor> --limit 50（0.9.2 游标语义实测）；
	 * - 基线化：无游标的首拍只建基线（不回放历史——baselined 纪律，orca 桥同款）；
	 * - 分类（classifyEaseMessage 零 LLM）：question→问题卡／terminal→终态卡＋注销／
	 *   stage→阶段卡／blocked→阻塞卡；其余静默。去重账本 seenEvents 防重启重推；
	 * - 终态即停（EM-094 C1）：terminal 注销该会话跟踪（终态后不再拉）；跟踪表清空回纯 monitor。
	 */
	const drainTrackedSessions = async (): Promise<void> => {
		if (!state.capability?.cursorMode) return;
		const tracked = state.sessions ?? [];
		if (tracked.length === 0) return;
		let stateDirty = false;
		for (const entry of [...tracked]) {
			const sessionId = entry.sessionId;
			try {
				const cursor = state.cursors?.[sessionId];
				const args = ["-o", "json", "session", "messages", "--session-id", sessionId, "--limit", "50",
					...(cursor !== undefined ? ["--since", String(cursor)] : [])];
				const res = await run(args);
				if (!res.ok || !res.json || !Array.isArray(res.json.messages)) continue;
				const messages = res.json.messages as EaseSessionMessage[];
				if (cursor === undefined) {
					// 首拍建基线：只记尾 seq 不推历史（重启后游标丢失同口径）。
					const lastSeq = messages.at(-1)?.seq;
					if (typeof lastSeq === "number") {
						(state.cursors ?? (state.cursors = {}))[sessionId] = lastSeq;
						stateDirty = true;
					}
					continue;
				}
				for (const message of messages) {
					const kind = classifyEaseMessage(message);
					if (!kind) continue;
					const messageId = message.id ?? `${sessionId}:${message.seq ?? "?"}`;
					const fingerprint = easeEventFingerprint(sessionId, (message.content ?? "").slice(0, 200));
					if (state.seenEvents?.[messageId] === fingerprint) continue;
					((state.seenEvents ?? (state.seenEvents = {}))[messageId] = fingerprint);
					stateDirty = true;
					await pushEaseEventCard(kind, message, sessionId);
				}
				const lastSeq = messages.at(-1)?.seq;
				if (typeof lastSeq === "number" && lastSeq > cursor) {
					state.cursors![sessionId] = lastSeq;
					stateDirty = true;
				}
				// [R6] 停滞探测记账：观察到新消息 → 推进 lastEventAt 并复位僵尸标记。
				if (messages.length > 0) {
					const live = (state.sessions ?? []).find((s) => s.sessionId === sessionId);
					if (live && (live.lastEventAt !== nowIso() || live.zombieNotified)) {
						live.lastEventAt = nowIso();
						live.zombieNotified = false;
						stateDirty = true;
					}
				}
				// 终态即停：terminal 出现即注销跟踪。
				if (messages.some((m) => classifyEaseMessage(m) === "terminal")) {
					state.sessions = (state.sessions ?? []).filter((s) => s.sessionId !== sessionId);
					delete state.cursors?.[sessionId];
					stateDirty = true;
					log.info("[ease-bridge] 会话终态，跟踪注销", { sessionId: sessionId.slice(0, 8) });
				}
			} catch (err) {
				log.debug("[ease-bridge] 差量拉取异常（单会话隔离）:", (err as Error).message);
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

	/**
	 * [BRD-052 R6] 停滞探测（events 档专属——legacy 档无消息面，无法区分「安静任务」与
	 * 「停滞任务」，静默不猜）：跟踪会话 ≥EASE_ZOMBIE_STALL_MS 无任何新消息 → 僵尸卡
	 * （每会话一次；新消息复位；不自动代答不自动取消——BRD-052 红线）。
	 */
	const checkStalledSessions = async (): Promise<void> => {
		if (!state.capability?.cursorMode) return;
		const now = Date.now();
		let marked = false;
		for (const entry of state.sessions ?? []) {
			const base = Date.parse(entry.lastEventAt ?? entry.registeredAt);
			if (!Number.isFinite(base) || now - base < EASE_ZOMBIE_STALL_MS || entry.zombieNotified) continue;
			entry.zombieNotified = true;
			marked = true;
			try {
				const hours = Math.round((now - base) / 3600_000);
				await pushCard(`${ICON.warn} **${channelTag("ease")} 任务长时间无进展**（会话 ${entry.sessionId.slice(0, 8)}，约 ${hours} 小时无新消息）\n可能已停滞或终态事件缺失。可用「task watch」盯守或「task-summary」查全局；桥不会自动代答或取消——需要处理请在对话中让 bot 执行（task answer 走审批）。`);
				log.info("[ease-bridge] 僵尸卡已推（每会话一次）", { sessionId: entry.sessionId.slice(0, 8), hours });
			} catch (err) {
				log.debug("[ease-bridge] 僵尸卡推送失败（下轮停滞检查不再重推——标记已落）:", (err as Error).message);
			}
		}
		if (marked) writeState();
	};

	/**
	 * [BRD-052 R6] 发现窗口核查（cursorMode 前置）：窗口内 tick 经 `session list --json`
	 * 差分——新会话（不在 seenSessions 基线、未跟踪）→ 注册跟踪（fresh：cursor=0，
	 * 自注册起全量推送事件）；旧会话入基线账本不跟踪。首拍（seenSessions 未建）只建
	 * 基线不注册（不消耗窗口——注记触发的核查拍先于审批执行，此时新会话尚未创建）。
	 */
	const sweepDiscovery = async (): Promise<void> => {
		const cutoff = Date.now() - EASE_DISCOVERY_WINDOW_MS;
		const live = (state.pendingDiscoveries ?? []).filter((p) => Date.parse(p.at) >= cutoff);
		if (!live.length) {
			if (state.pendingDiscoveries?.length) {
				state.pendingDiscoveries = undefined;
				writeState();
			}
			return;
		}
		if (!state.capability?.cursorMode) return; // legacy 档无差量面，窗口保持待 events 档激活
		try {
			const res = await run(["-o", "json", "session", "list", "--json"]);
			if (!res.ok || !res.json) return; // fail-open：窗口未消耗，下轮重试
			const rows = extractSessionRows(res.json);
			if (rows === undefined) return; // 形态不识别不猜（不消耗窗口）
			const seen = state.seenSessions ?? (state.seenSessions = []);
			let stateDirty = false;
			let baselining = false;
			for (const id of rows) {
				if (seen.includes(id)) continue;
				if ((state.sessions ?? []).some((s) => s.sessionId === id)) {
					seen.push(id);
					stateDirty = true;
					continue;
				}
				if (!baselining && seen.length === 0) {
					// 基线首拍：账本为空时本拍只入账不注册（注记核查拍早于审批执行——
					// 本拍见到的都是存量会话）。窗口不消耗，下拍起差分生效。
					baselining = true;
				}
				if (baselining) {
					seen.push(id);
					stateDirty = true;
					continue;
				}
				// 新会话 → 注册跟踪（fresh：cursor=0 自注册起全量推送）。
				noteSessionInternal(id, live[0]?.chatKey, { fresh: true });
				seen.push(id);
				stateDirty = true;
				log.info("[ease-bridge] 发现窗口注册新会话跟踪", { sessionId: id.slice(0, 8) });
			}
			while (seen.length > SEEN_SESSIONS_CAP) seen.shift();
			state.pendingDiscoveries = live;
			if (stateDirty) writeState();
		} catch (err) {
			log.debug("[ease-bridge] 发现窗口核查异常（fail-open 下轮重试）:", (err as Error).message);
		}
	};

	/** session list --json 行提取（防御式：数组在顶层或常见包裹键下；不识别返回 undefined 不猜）。 */
	const extractSessionRows = (json: Record<string, unknown>): string[] | undefined => {
		const candidates = [
			json.sessions,
			json.data,
			json.items,
			json.list,
			Array.isArray(json) ? json : undefined,
		];
		const rows = candidates.find((c) => Array.isArray(c)) as Array<Record<string, unknown>> | undefined;
		if (!rows) return undefined;
		const ids: string[] = [];
		for (const row of rows) {
			const id = row?.sessionId ?? row?.session_id ?? row?.id;
			if (typeof id === "string" && id.length > 0 && id.length <= 128) ids.push(id);
		}
		return ids;
	};

	/** [BRD-052 R3] 事件卡渲染（markdown 纪律与登录卡同源；失败重试有界沿 pushCard 链）。 */
	const pushEaseEventCard = async (kind: EaseEventKind, message: EaseSessionMessage, sessionId: string): Promise<void> => {
		const text = redactText((message.content ?? "").trim());
		const short = sessionId.slice(0, 8);
		if (kind === "question") {
			await pushCard(`${ICON.alert} **${channelTag("ease")} 任务需要你的输入**（会话 ${short}）\n${clipLine(text, 300)}\n回复场景名/选项内容，或在聊天中让 bot 经「task answer」答复（审批链）。`);
			return;
		}
		if (kind === "terminal") {
			const verdict = easeTerminalVerdict(message);
			const icon = verdict.kind === "completed" ? ICON.ok : verdict.kind === "failed" ? ICON.warn : ICON.stop;
			await pushCard(`${icon} **${channelTag("ease")} 任务终态**（${verdict.kind}，会话 ${short}）\n${verdict.title}\n本会话盯守已停止（终态即停）。`);
			return;
		}
		if (kind === "stage") {
			await pushCard(`${ICON.info} **${channelTag("ease")} 进展**（会话 ${short}）\n${clipLine(text, 200)}`);
			return;
		}
		if (kind === "blocked") {
			await pushCard(`${ICON.warn} **${channelTag("ease")} 任务受阻**（会话 ${short}）\n${clipLine(text, 200)}`);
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
		noteSession(sessionId: string, chatKey?: string): void {
			noteSessionInternal(sessionId, chatKey);
		},
		/**
		 * [BRD-052 R6] ease_exec 变更注记：
		 * - `task-create` → 开 30min 发现窗口（记录发起 chatKey 供注册归属）＋触发即时核查拍
		 *   （首拍为 seenSessions 基线；审批执行后的后续拍差分注册新会话）；
		 * - `session-note:<id>` → 直接登记跟踪（session send/answer 的显式目标会话）。
		 */
		noteMutation(mutation: string, chatKey?: string): void {
			if (pollerStopped.value) return;
			if (mutation === "task-create") {
				const list = state.pendingDiscoveries ?? (state.pendingDiscoveries = []);
				const cutoff = Date.now() - EASE_DISCOVERY_WINDOW_MS;
				const kept = list.filter((p) => Date.parse(p.at) >= cutoff);
				kept.push({ ...(chatKey ? { chatKey } : {}), at: nowIso() });
				while (kept.length > 4) kept.shift();
				state.pendingDiscoveries = kept;
				writeState();
				log.info("[ease-bridge] task create 注记——发现窗口已开", { chatKey: chatKey?.slice(0, 24) ?? "" });
				void poller.tickNow().catch(() => {});
				return;
			}
			if (mutation.startsWith("session-note:")) {
				noteSessionInternal(mutation.slice("session-note:".length), chatKey);
			}
		},
	};
}

/** 事件内容指纹（未来 events 档的去重键基元；monitor 档暂不消费——EM-084 P0 落地即用）。 */
export function easeEventFingerprint(sessionId: string, content: string): string {
	return createHash("sha256").update(`${sessionId}\0${content}`).digest("hex");
}
