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
	/** 手工登记的跟踪会话（P0 面；P1 ease_exec 注记接线；message 通道待 EM-084 P0）。 */
	sessions?: Array<{ sessionId: string; chatKey?: string; registeredAt: string }>;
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
	/** 手工登记跟踪会话（P0 面；message 通道待 EM-084 P0 启用）。 */
	noteSession(sessionId: string, chatKey?: string): void;
}

function emptyState(): EaseBridgeState {
	return {};
}

export function readEaseBridgeState(stateDir: string): EaseBridgeState {
	const doc = readBridgeJson<Partial<EaseBridgeState>>(stateDir, STATE_FILE, emptyState());
	const sessions = Array.isArray(doc.sessions)
		? doc.sessions.filter((s): s is { sessionId: string; chatKey?: string; registeredAt: string } =>
			!!s && typeof s === "object" && typeof s.sessionId === "string" && s.sessionId.length > 0)
		: [];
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
			const clean = sessionId.trim();
			if (!clean || clean.length > 128) return;
			const list = state.sessions ?? (state.sessions = []);
			const existing = list.findIndex((s) => s.sessionId === clean);
			if (existing >= 0) list.splice(existing, 1);
			list.push({ sessionId: clean, ...(chatKey ? { chatKey } : {}), registeredAt: new Date().toISOString() });
			while (list.length > 64) list.shift();
			writeState();
		},
	};
}

/** 事件内容指纹（未来 events 档的去重键基元；monitor 档暂不消费——EM-084 P0 落地即用）。 */
export function easeEventFingerprint(sessionId: string, content: string): string {
	return createHash("sha256").update(`${sessionId}\0${content}`).digest("hex");
}
