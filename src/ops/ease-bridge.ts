/**
 * ease 桥（BRD-052，2027-01-01 流面重构）：ease-cli/OmniSight 任务事件反向通知——
 * 宿主两平面轮询/流消费 + 确定性判定 + 企微推送；发现判定零模型参与，答复恒由人驱动
 * （聊天内经 bash 审批链执行 task answer，桥绝不自动代答）。
 *
 * 上游 0.9.2（Lynes 1.1.12，agent-context schema 5）已把事件面下沉进 CLI：
 * `task watch-stream --json --card`＝账号级 SSE 事件流（阶段/终态/问卡/健康四型帧），
 * 逐帧自带**渲染完成的通知卡文本**（EM-121/122：bot 零呈现逻辑）、全局单调游标
 * （断线 `--cursor` 续订、静默超时自退 exit 3＋游标回显）。本桥据此两平面运行：
 * - **monitor 面**（60s 档 poller）：`status --json` 三态探针——healthy／recovering
 *   （服务可达但未登录→推「需要 /login」提醒卡，同一失效期一次、恢复复位、推送失败
 *   有界重试）／unreachable（静默待恢复，orca 桥同口径）＋执行中平安卡 watchdog
 *   （10min 无事件推送且存在在途任务时聚合播报——替代旧逐会话心跳记账）；
 * - **stream 面**（schema ≥5 能力探针门控，legacy 不武装）：长驻 watch-stream 子进程
 *   逐行消费——卡文本直达推送（markdown 降级链）；**游标＝最近一次推送成功的帧游标**
 *   （推送失败不推进＝下窗重放即重试，不重试轰炸）；正常退窗（exit 0/3）秒级重订；
 *   错误退窗退避 pollMs（登录分型提醒由 monitor 面承接，不重复建面）。
 *
 * 删除面（相对 2026-12-31 版，上游已原生覆盖）：会话登记表/自动登记/auto-prune（账号级
 * 流全量覆盖，/ease watch 登记面随之退役）、逐会话消息差量拉取与文案正则分类、卡片自
 * 渲染、心跳聚合记账、受理去重、seenEvents 账本、ease.bridgeActivePollMs 变频键。
 *
 * 设计纪律（照抄 orca 桥）：off（缺省）= 零开销零推送；tick/流循环异常绝不外抛；静默态
 * 翻转才记日志；状态翻转才落盘（SD 写入纪律）。架构合并（BRD-052 §6）：CLI 子进程/流式
 * 原语/markdown 降级/轮询器单点 bridge-runtime.ts；timer 与状态文件两桥各自独立。
 */
import { log } from "../infra/logger.ts";
import { redactText } from "../infra/redact.ts";
import { channelTag, ICON } from "../chat/ui.ts";
import type { AppConfig } from "../config/config.ts";
import {
	createBridgePoller,
	isFormatOrSizeError,
	readBridgeJson,
	runCliProcess,
	runCliStream,
	stripMarkdownForFallback,
	writeBridgeJson,
	type BridgePoller,
	type CliRunResult,
	type CliStreamHandle,
} from "./bridge-runtime.ts";
import { resolveEaseBin } from "./ease-cli-resolve.ts";

const STATE_FILE = "ease-bridge.json";
const CLI_TIMEOUT_MS = 30_000;
/** 能力探针周期：每 N tick 现读 agent-context（60s 轮询 ≈ 10 分钟；CLI 升级自动跟进）。 */
export const CAPABILITY_PROBE_EVERY_N_TICKS = 10;
/** 登录提醒卡推送重试上限（超限放弃本轮失效期，防毒丸；恢复 healthy 后复位重算）。 */
const MAX_LOGIN_NOTIFY_RETRIES = 3;
/** 流子进程静默预算（CLI --timeout：无帧且无心跳自退；宿主不加杀钟——契约权威在 CLI）。 */
const STREAM_SILENT_TIMEOUT_S = 96;
/** 正常退窗（exit 0/3）后的重订延迟（事件延迟上界）。 */
const STREAM_RESPAWN_FAST_MS = 3_000;
/** 短命退窗防循环：子进程 <10s 即退（服务端连续 EOF 等）降频重订。 */
const STREAM_RESPAWN_SLOW_MS = 30_000;
const STREAM_MIN_RUN_MS = 10_000;
/** 门控空转重查间隔（能力/健康态翻转后流面 ≤3s 跟进；空转零 CLI 调用）。 */
const STREAM_GATE_RECHECK_MS = 3_000;
/** [执行中平安卡] 账号级流静默期（长执行无事件帧）聚合播报间隔；锚＝max(上次平安卡, 上次成功推送)。 */
const HEARTBEAT_CARD_INTERVAL_MS = 10 * 60 * 1000;
/** 终态集（task list status/statusMachine 契约口径）。 */
const TERMINAL_STATUSES = new Set(["completed", "failed", "cancelled", "paused"]);

/** 能力探针结果（agent-context 现读解析）。 */
export interface EaseCapability {
	schemaVersion?: number;
	/** 流面武装（schema ≥5＝watch-stream --card 契约在位；schema ≤4 不武装，diag 明示 legacy）。 */
	streamMode: boolean;
	checkedAt: string;
}

/** 流面排障快照（/ease status 渲染；running/lastLineAt/lastExit 活内存态不落盘）。 */
export interface EaseStreamDiag {
	running?: boolean;
	lastLineAt?: string;
	lastFrameAt?: string;
	/** 累计推送帧数（持久计数）。 */
	frames?: number;
	lastExit?: string;
}

export interface EaseBridgeDiag {
	health?: "running" | "quiet";
	quietReason?: "cli-missing" | "runtime-unavailable" | "unknown-state";
	/** 事件通道档位：legacy = 上游无流契约（schema ≤4，探针每 N tick 复查自动升级）。 */
	eventsMode?: "legacy" | "stream";
	lastPollOkAt?: string;
	lastPushOkAt?: string;
	lastPushErrorAt?: string;
	lastPushError?: string;
	/** 最近一次 status.state 原值（健康检查面）。 */
	easeState?: string;
	stream?: EaseStreamDiag;
}

export interface EaseBridgeState {
	/** 登录提醒已推（同一失效期一次；healthy 复位）。 */
	loginNotified?: boolean;
	loginNotifyFails?: number;
	/** 流面续订游标（＝最近一次推送成功的帧游标；undefined＝高水位起订不回放历史）。 */
	cursor?: number;
	/** 执行中平安卡上次播报时刻（10min 节流锚）。 */
	heartbeatCardAt?: string;
	capability?: EaseCapability;
	diag?: EaseBridgeDiag;
}

export interface EaseStatusRow {
	server?: string;
	state?: string;
	message?: string;
}

/** ease-cli status --json 的确定性状态集（0.9.2 实测；未知值按 quiet 处理不猜）。 */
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
	/** 手动触发一轮 monitor tick（测试/诊断用）。 */
	tickNow(): Promise<void>;
	/** 读时对账（去抖合并；fire-and-forget）。 */
	readSync(): Promise<void>;
	/** 活内存态快照（/ease status 宿主直答渲染——lastPollOkAt 等稳态字段不落盘）。 */
	snapshot(): EaseBridgeState;
}

function emptyState(): EaseBridgeState {
	return {};
}

export function readEaseBridgeState(stateDir: string): EaseBridgeState {
	const doc = readBridgeJson<Partial<EaseBridgeState>>(stateDir, STATE_FILE, emptyState());
	const capability = doc.capability && typeof doc.capability === "object"
		? {
			schemaVersion: typeof doc.capability.schemaVersion === "number" ? doc.capability.schemaVersion : undefined,
			streamMode: doc.capability.streamMode === true,
			checkedAt: typeof doc.capability.checkedAt === "string" ? doc.capability.checkedAt : "",
		}
		: undefined;
	const stream = doc.diag?.stream && typeof doc.diag.stream === "object"
		? {
			lastLineAt: typeof doc.diag.stream.lastLineAt === "string" ? doc.diag.stream.lastLineAt : undefined,
			lastFrameAt: typeof doc.diag.stream.lastFrameAt === "string" ? doc.diag.stream.lastFrameAt : undefined,
			frames: typeof doc.diag.stream.frames === "number" && Number.isFinite(doc.diag.stream.frames) ? Math.floor(doc.diag.stream.frames) : undefined,
			lastExit: typeof doc.diag.stream.lastExit === "string" ? doc.diag.stream.lastExit : undefined,
		}
		: undefined;
	const diag = doc.diag && typeof doc.diag === "object"
		? {
			health: doc.diag.health === "running" || doc.diag.health === "quiet" ? doc.diag.health : undefined,
			quietReason: doc.diag.quietReason === "cli-missing" || doc.diag.quietReason === "runtime-unavailable" || doc.diag.quietReason === "unknown-state" ? doc.diag.quietReason : undefined,
			eventsMode: doc.diag.eventsMode === "legacy" || doc.diag.eventsMode === "stream" ? doc.diag.eventsMode : undefined,
			lastPollOkAt: typeof doc.diag.lastPollOkAt === "string" ? doc.diag.lastPollOkAt : undefined,
			lastPushOkAt: typeof doc.diag.lastPushOkAt === "string" ? doc.diag.lastPushOkAt : undefined,
			lastPushErrorAt: typeof doc.diag.lastPushErrorAt === "string" ? doc.diag.lastPushErrorAt : undefined,
			lastPushError: typeof doc.diag.lastPushError === "string" ? doc.diag.lastPushError : undefined,
			easeState: typeof doc.diag.easeState === "string" ? doc.diag.easeState : undefined,
			...(stream ? { stream } : {}),
		}
		: undefined;
	// 旧版（2026-12-31 消息差量轮询桥）状态字段（sessions/cursors/seenEvents/baselined）
	// 不再读取——首次 writeState 即以新形态覆写，旧字段自然退役（游标语义已换流面）。
	return {
		loginNotified: doc.loginNotified === true,
		loginNotifyFails: typeof doc.loginNotifyFails === "number" && doc.loginNotifyFails >= 0 ? Math.floor(doc.loginNotifyFails) : undefined,
		cursor: typeof doc.cursor === "number" && Number.isFinite(doc.cursor) ? doc.cursor : undefined,
		heartbeatCardAt: typeof doc.heartbeatCardAt === "string" ? doc.heartbeatCardAt : undefined,
		capability,
		diag,
	};
}

export function readEaseNotifyChatid(config: AppConfig): string | undefined {
	return config.ease.bridgeNotifyChatid || config.wecom.notifyChatid || undefined;
}

/** [会话单源 2026-12-31] ease-cli 登录态目录：<stateDir>/.ease——与 bash 审批卡路径（宿主钉
 *  HOME=<stateDir>）同约定单源（2026-12-31 互踢实证收敛口径，见 git history）。 */
export const easeSessionDir = (stateDir: string): string => `${stateDir}/.ease`;

/** 共享 CLI 执行原语：ease-cli 候选解析 + argv 直跑（桥与排障共用同口径）。
 *  stateDir 传入时注入 EASE_DIR（setdefault：process.env 显式设置优先）。 */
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

/** JSON 语义 runner（monitor 轮询/watchdog 用；测试注入同款签名）。 */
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

/** 流子进程注入缝（测试用同款形态）。 */
export type EaseStreamSpawner = (args: string[], onLine: (line: string) => void) => CliStreamHandle;

/**
 * 能力探针：agent-context 现读。**流面门槛＝schema ≥5**（watch-stream --card 契约在位：
 * EM-121 流订阅 + EM-122 卡呈现；schema 4 只有消息差量契约、无流）。无 contract 字段
 * （schema ≤3）＝不武装，diag 明示 legacy——升级 ease-cli 后无需重启自动升级（探针周期
 * 复查）。探针失败 fail-open（保留旧 capability / 未曾探过按 legacy）。
 */
export function parseEaseCapability(json: Record<string, unknown> | undefined): EaseCapability {
	const compatibility = json?.compatibility && typeof json?.compatibility === "object" ? json!.compatibility as Record<string, unknown> : undefined;
	const declared = compatibility?.schemaVersion;
	const version = typeof declared === "number" && Number.isFinite(declared) ? declared
		: typeof json?.schema_version === "number" ? json!.schema_version as number : undefined;
	return {
		schemaVersion: version,
		streamMode: (version ?? 0) >= 5,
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
		(schemaVersion !== undefined ? `\n（ease-cli agent-context schema v${schemaVersion}）` : "");
}

function clipLine(text: string, max: number): string {
	const flat = text.replace(/\s+/g, " ").trim();
	return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

function fmtClock(ms: number): string {
	if (!Number.isFinite(ms) || ms <= 0) return "";
	const d = new Date(ms);
	const p = (n: number): string => String(n).padStart(2, "0");
	return `${p(d.getHours())}:${p(d.getMinutes())}`;
}

export function startEaseBridge(opts: {
	config: AppConfig;
	push: (markdown: string, targetChatid?: string) => Promise<void>;
	runner?: EaseCliRunner;
	/** 流子进程注入缝（测试用）；缺省真实 ease-cli watch-stream。 */
	stream?: EaseStreamSpawner;
	/** 重订延迟注入缝（测试用；缺省按退窗形态分级 3s/30s）。 */
	respawnMsOverride?: number;
	pollMsOverride?: number;
}): EaseBridgeHandle | null {
	if (!opts.config.ease.bridgeEnabled) return null;
	const run = opts.runner ?? defaultRunner(opts.config);
	const spawner = opts.stream ?? defaultStreamSpawner(opts.config);
	const stateDir = opts.config.stateDir;
	const pollMs = opts.pollMsOverride ?? opts.config.ease.bridgePollMs;
	let state = readEaseBridgeState(stateDir);
	const pollerStopped = { value: false };
	let streamLoopStopped = false;
	let currentChild: CliStreamHandle | undefined;
	const stopWaiters: Array<() => void> = [];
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

	/** 可中断延时（stop 立即解除——服务关停不被流退避挂住）。 */
	const delay = (ms: number): Promise<void> => new Promise((resolve) => {
		const t = setTimeout(() => resolve(), Math.max(1, ms));
		stopWaiters.push(() => { clearTimeout(t); resolve(); });
	});

	/** 能力探针（每 N tick；失败保留旧值）。 */
	const probeCapability = async (): Promise<void> => {
		try {
			const res = await run(["agent-context", "--json"]);
			if (res.ok && res.json) {
				const next = parseEaseCapability(res.json);
				const prev = state.capability;
				if (prev?.streamMode !== next.streamMode || prev?.schemaVersion !== next.schemaVersion) {
					log.info("[ease-bridge] 能力探针更新", { schemaVersion: next.schemaVersion ?? "unknown", streamMode: next.streamMode });
				}
				state.capability = next;
				ensureDiag().eventsMode = next.streamMode ? "stream" : "legacy";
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

	/** task list --json 行提取（watchdog 在途判定；非对象行过滤——脏行不饿死整拍）。 */
	const fetchTaskRows = async (): Promise<Array<Record<string, unknown>> | undefined> => {
		try {
			const res = await run(["task", "list", "--json"]);
			if (!res.ok || !res.json) return undefined;
			const rows = Array.isArray(res.json) ? res.json : Array.isArray((res.json as { tasks?: unknown }).tasks) ? (res.json as { tasks: unknown[] }).tasks : undefined;
			return Array.isArray(rows) ? rows.filter((r): r is Record<string, unknown> => !!r && typeof r === "object") : undefined;
		} catch {
			return undefined;
		}
	};

	/**
	 * [执行中平安卡]（替代旧逐会话心跳聚合）：流静默期（长执行无事件帧，2027-01-01 实测
	 * 静默窗零帧）聚合播报——10min 无成功推送且存在在途任务（非终态、非待人态）时推一张
	 * 在途清单卡；查询失败 fail-open 下拍自愈；锚＝max(上次平安卡, 上次成功推送)。
	 */
	const maybeHeartbeatCard = async (): Promise<void> => {
		if (!state.capability?.streamMode) return;
		const anchor = Math.max(
			Date.parse(state.heartbeatCardAt ?? "") || 0,
			Date.parse(state.diag?.lastPushOkAt ?? "") || 0,
		);
		if (Date.now() - anchor < HEARTBEAT_CARD_INTERVAL_MS) return;
		const rows = await fetchTaskRows();
		if (!rows) return;
		const active = rows.filter((r) => {
			const s = typeof r.status === "string" ? r.status.toLowerCase() : "";
			return s !== "" && !TERMINAL_STATUSES.has(s) && !s.startsWith("waiting_for");
		});
		if (active.length === 0) return;
		const lines = active.slice(0, 3).map((r) => {
			const code = typeof r.code === "string" && r.code ? r.code : typeof r.id === "string" && r.id ? r.id : "?";
			const status = typeof r.status === "string" ? r.status : "?";
			const at = typeof r.lastActivityAt === "string" && Date.parse(r.lastActivityAt) > 0 ? ` · 最后活动 ${fmtClock(Date.parse(r.lastActivityAt))}` : "";
			return `任务 ${clipLine(code, 24)} · ${status}${at}`;
		});
		await pushCard(`${ICON.info} **${channelTag("ease")} 执行中**（${active.length} 个在途任务）\n${lines.join("\n")}${active.length > 3 ? `\n…（共 ${active.length} 个）` : ""}\n（约 10 分钟聚合播报一次；问题/终态事件随时推）`);
		state.heartbeatCardAt = new Date().toISOString();
		writeState();
	};

	const tick = async (): Promise<void> => {
		if (pollerStopped.value) return;
		try {
			tickCount += 1;
			// 首拍即探，此后每 N 拍复探（CLI 升级后无需重启自动升级流面）。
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
			// 恢复即清陈旧静默因（旧版残留误导排障——2026-12-31 review 实证）。
			const quietReasonCleared = diag.quietReason !== undefined;
			if (quietReasonCleared) diag.quietReason = undefined;
			const { state: easeState, message } = classifyEaseStatus((res.json ?? {}) as EaseStatusRow);
			diag.easeState = easeState;
			// SD 写入纪律（orca 桥同源）：稳态轮询不落盘——lastPollOkAt 常驻内存（读时对账），
			// 仅状态翻转或登录提醒复位时持久化。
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
				await maybeHeartbeatCard();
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
				// 静默态翻转才记日志——同值重复不逐拍刷 warn。
				log.warn("[ease-bridge] status 返回未知状态（按静默处理，不猜）", { state: easeState, message: clipLine(message, 80) });
			}
		} catch (err) {
			log.warn("[ease-bridge] tick 异常:", (err as Error).message);
		}
	};

	/**
	 * 流帧行处理：串行推送链（帧按到达序推送）。**游标只在推送成功后推进**——推送失败
	 * 窗口冻结（后续成功帧照推但不推进游标＝下窗整体重放重试，少量重复换不丢帧）；首帧
	 * 推送失败且游标未建时回填「失败帧游标−1」作重放起点（否则重订走高水位＝丢帧）。
	 * 退窗/摘要行不消费其游标（帧游标是唯一推进源，过滤型事件跨过无害）。
	 * 帧无游标（防御）：照推不记账（信息优先）。
	 */
	let pushChain: Promise<void> = Promise.resolve();
	let windowPushFailed = false;
	const handleStreamLine = (line: string): void => {
		const text = line.trim();
		if (!text) return;
		const streamDiag = ensureDiag().stream ?? (ensureDiag().stream = {});
		streamDiag.lastLineAt = new Date().toISOString();
		let doc: Record<string, unknown>;
		try {
			doc = JSON.parse(text) as Record<string, unknown>;
		} catch {
			return;
		}
		const card = typeof doc.card === "string" ? doc.card.trim() : "";
		if (!card) return;
		const rawCursor = doc.cursor ?? doc.seq;
		const cursor = typeof rawCursor === "number" && Number.isFinite(rawCursor) ? rawCursor
			: typeof rawCursor === "string" && rawCursor.trim() !== "" && Number.isFinite(Number(rawCursor)) ? Number(rawCursor) : undefined;
		if (cursor !== undefined && state.cursor !== undefined && cursor <= state.cursor) return; // 重放/竞速去重
		pushChain = pushChain.then(async () => {
			try {
				await pushCard(card);
			} catch (err) {
				windowPushFailed = true;
				// 首帧行回填：游标未建时以「失败帧游标−1」作重放起点（--cursor N 交付 seq>N，
				// 含失败帧）；cursor=0 不回填（--cursor 0＝全量重放，永不启用）。
				const backfilled = cursor !== undefined && cursor > 0 && state.cursor === undefined;
				if (backfilled) state.cursor = cursor! - 1;
				log.warn("[ease-bridge] 事件卡推送失败（游标冻结，重订后重放重试）:", (err as Error).message?.slice(0, 120));
				if (backfilled) writeState();
				return;
			}
			try {
				const streamDiag2 = ensureDiag().stream ?? (ensureDiag().stream = {});
				streamDiag2.lastFrameAt = new Date().toISOString();
				streamDiag2.frames = (streamDiag2.frames ?? 0) + 1;
				// 窗口冻结：本窗已有失败帧时成功帧照推但不推进游标（下窗重放——重复可容忍，丢帧不可）。
				if (!windowPushFailed && cursor !== undefined) state.cursor = cursor;
				writeState();
			} catch (err) {
				log.debug("[ease-bridge] 流帧记账异常（不阻塞推送链）:", (err as Error).message);
			}
		});
	};

	/**
	 * 流监督循环：能力未武装（legacy）或 monitor 非 healthy → 空转等待（登录/不可达分型
	 * 提醒由 monitor 面承接，流面不重复建面）；否则长驻订阅，退窗后按形态分级重订。
	 */
	const streamLoop = async (): Promise<void> => {
		while (!streamLoopStopped) {
			if (!state.capability?.streamMode || state.diag?.easeState !== "healthy") {
				// 门控空转：短重查（能力/健康翻转 ≤3s 跟进），零 CLI 调用。
				await delay(Math.min(pollMs, STREAM_GATE_RECHECK_MS));
				continue;
			}
			const args = ["task", "watch-stream", "--json", "--card", "--timeout", String(STREAM_SILENT_TIMEOUT_S),
				...(state.cursor !== undefined ? ["--cursor", String(state.cursor)] : [])];
			windowPushFailed = false;
			const startedAt = Date.now();
			ensureDiag().stream ?? (ensureDiag().stream = {});
			(ensureDiag().stream as EaseStreamDiag).running = true;
			let res: CliRunResult;
			try {
				const child = spawner(args, handleStreamLine);
				currentChild = child;
				try {
					res = await child.done;
				} finally {
					currentChild = undefined;
					const sd = ensureDiag().stream;
					if (sd) sd.running = false;
				}
			} catch (err) {
				// spawner 自身异常（理论不可达——注入缝测试面）：按错误退窗退避，绝不外抛。
				log.warn("[ease-bridge] 流子进程异常:", (err as Error).message);
				await delay(pollMs);
				continue;
			}
			await pushChain.catch(() => {});
			if (streamLoopStopped) break;
			const ranMs = Date.now() - startedAt;
			const sd = ensureDiag().stream ?? (ensureDiag().stream = {});
			sd.lastExit = res.error ? `spawn 错误: ${clipLine(res.error, 80)}` : `exit ${res.exitCode ?? "?"}`;
			if (res.error) {
				// 含 bin 解析失败（cli-missing）——静默退避，diag/修复指引见 monitor 面。
				log.debug("[ease-bridge] 流子进程启动失败（退避后重试）:", clipLine(res.error, 120));
				await delay(pollMs);
				continue;
			}
			if (res.exitCode === 0 || res.exitCode === 3) {
				// 正常退窗（EOF=0／静默超时=3）：秒级重订；短命退窗降频防 EOF 循环。
				const respawn = opts.respawnMsOverride ?? (ranMs >= STREAM_MIN_RUN_MS ? STREAM_RESPAWN_FAST_MS : STREAM_RESPAWN_SLOW_MS);
				await delay(respawn);
				continue;
			}
			// 错误退窗（1=auth 401／2=NOT_LOGGED_IN 等）：退避 pollMs；分型提醒由 monitor 承接。
			log.debug("[ease-bridge] 流退窗（错误码，退避重试）:", { exitCode: res.exitCode, stderr: clipLine(res.stderr, 120) });
			await delay(pollMs);
		}
	};
	void streamLoop();

	const poller: BridgePoller = createBridgePoller({ getIntervalMs: () => pollMs, onTick: tick, earlyMs: 3_000, debounceMs: 5_000 });
	return {
		stop(): void {
			pollerStopped.value = true;
			streamLoopStopped = true;
			for (const w of stopWaiters.splice(0)) w();
			currentChild?.kill();
			poller.stop();
		},
		tickNow(): Promise<void> {
			return poller.tickNow();
		},
		readSync(): Promise<void> {
			if (pollerStopped.value) return Promise.resolve();
			return poller.readSync();
		},
		snapshot(): EaseBridgeState {
			return state;
		},
	};
}

/** 真实流子进程：bin 解析 + EASE_DIR 单源注入（与 runEaseCli 同口径）。 */
function defaultStreamSpawner(config: AppConfig): EaseStreamSpawner {
	return (args, onLine): CliStreamHandle => {
		const resolution = resolveEaseBin({ bin: config.ease.bin });
		if (!resolution.bin) {
			const probedList = resolution.probed.slice(0, 4).map((p) => `${p.candidate}(${p.error ?? "?"})`).join("、");
			return {
				done: Promise.resolve({ ok: false, exitCode: null, stdout: "", stderr: "", error: `未找到 ease-cli（候选探测全失败：${probedList}）——修复指引：sudo ln -sf <真实 ease-cli> /usr/local/bin/ease-cli 或设 env MINIPIBOT_EASE_BIN` }),
				kill(): void {},
			};
		}
		const env: Record<string, string> | undefined =
			(!process.env.EASE_DIR && config.stateDir) ? { EASE_DIR: easeSessionDir(config.stateDir) } : undefined;
		return runCliStream(resolution.bin, args, { onLine, errorLabel: "ease-cli", ...(env ? { env } : {}) });
	};
}
