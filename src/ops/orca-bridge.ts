/**
 * Orca 编排桥（BRD-037）：把 Orca orchestration 邮箱（澄清 ask / 权限升级
 * escalation / worker 完成等）推送到企微，补齐「orca 侧事件 → 用户」的断链。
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
/** WeCom markdown 内容上限 ~4096 字节（CJK 3B/字）——卡片总长 1200 字符留余量。 */
const CARD_TOTAL_CHARS = 1_300;
/** 句柄验活周期：每 N 轮 inbox 轮询做一次 terminal list 验活（60s 轮询 ≈ 5 分钟）。 */
const LIVENESS_EVERY_N_TICKS = 5;

/** 桥状态（0600 原子写；仅句柄与已见消息 id，无敏感内容）。 */
interface OrcaBridgeState {
	terminalHandle?: string;
	/** 已推送过的消息 id（有界 FIFO；首轮基线也记入）。 */
	seen: string[];
	/** 是否已完成首轮基线（未基线前不推送）。 */
	baselined: boolean;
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
		return { terminalHandle: typeof doc.terminalHandle === "string" ? doc.terminalHandle : undefined, seen: doc.seen.filter((id) => typeof id === "string"), baselined: doc.baselined === true };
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

/** 渲染推送卡（多条合并一条；redact 脱敏；WeCom markdown 保守格式——无空行、无反引号、总长有界）。 */
export function renderOrcaCards(rows: OrcaMailRow[]): string {
	const blocks: string[] = [];
	for (const row of rows) {
		const head = cardHead(row);
		const lines: string[] = [`${head.icon} **${head.label}** · ${row.subject ? clip(redactText(row.subject), 120) : row.id}`];
		if (row.body) lines.push(clip(redactText(row.body), bodyBudget(row)));
		const hint = replyHint(row);
		if (hint) lines.push(hint);
		blocks.push(lines.join("\n"));
		if (blocks.join("\n").length > CARD_TOTAL_CHARS) break;
	}
	const text = blocks.join("\n");
	return rows.length > 1 ? `${ICON.mailbox} Orca 邮箱有 ${rows.length} 条新消息：\n${text}` : text;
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
			if (!fresh.length) return;
			const text = renderOrcaCards(fresh);
			await opts.push(text);
			markSeen(fresh.map((r) => r.id));
			writeState(stateDir, state);
			log.info("[orca-bridge] 已推送 Orca 邮件", { pushed: fresh.length });
		} catch (err) {
			log.warn("[orca-bridge] tick 异常:", (err as Error).message);
		} finally {
			inFlight = false;
		}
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
	};
}
