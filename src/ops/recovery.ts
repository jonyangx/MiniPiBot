import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { AppConfig } from "../config/config.ts";
import { atomicReplace, restrictToOwner } from "../infra/platform.ts";
import { isPidAlive } from "./service.ts";

/**
 * 进程生命周期标记（<stateDir>/run-state.json）—— 崩溃可观测性的轻量实现。
 *
 * 仅主服务进程写此文件（src/index.ts 装配）；CLI/doctor 等短命进程只读。
 * 归因纪律：JSONL 末条记录 end 缺失 ≠ 崩铁结论——pid 已被无关进程复用时，
 * 进程死亡只能表述为「非正常关闭/原因未知」，OOM 归因必须由 systemd 日志等
 * 外部证据给出，本模块绝不推断。
 *
 * 文件有界：环形截断至 MAX_RECOVERY_RECORDS 条；写盘为 tmp + rename 原子替换，权限 600。
 *
 * BRD-010：本模块不触碰 config.json（遥测 fail-open 与配置 fail-closed 的故障域分离——
 * R6 曾把状态并入 config.json runtime.runState，已退出；存量段由 runtime-config 的
 * migrateRunStateOut 一次性反向迁出）。
 */
export const RECOVERY_FILE = "run-state.json";
/** 环形上限：最多保留 50 条简短运行记录。 */
export const MAX_RECOVERY_RECORDS = 50;

export type RecoveryEndKind = "clean" | "unclean";

/** 一条运行记录；end 缺失 = 该次运行未见正常/显式异常收尾。 */
export interface RecoveryRecord {
	pid: number;
	/** beginRun 时刻（epoch ms）。 */
	startedAt: number;
	end?: { at: number; kind: RecoveryEndKind; detail?: string };
}

export interface RunStateFile {
	runs: RecoveryRecord[];
}

/** 上一轮运行的归因评估；null = 无历史（首启或文件缺失/损坏）。 */
export interface PriorRunAssessment {
	/** clean = 上轮标记正常退出；unclean = 上轮标记了显式异常（self-report）；
	 *  stale-unclean = end 缺失且记录 pid 已死或无法验证（原因未知，勿当 OOM）；
	 *  live = 记录 pid 仍存活（并发实例或 PID 复用），本次启动应拒绝。 */
	kind: "clean" | "unclean" | "stale-unclean" | "live";
	pid?: number;
	startedAt?: number;
	endedAt?: number;
	detail?: string;
}

export interface BeginRunResult {
	pid: number;
	startedAt: number;
	/** 本次 beginRun 观察到的上一轮评估。 */
	prior: PriorRunAssessment | null;
}

/** doctor / 外部消费者用的派生状态摘要。 */
export interface RecoveryStatus {
	lastRun: PriorRunAssessment | null;
	/** 文件中保留的记录条数（≤ MAX_RECOVERY_RECORDS）。 */
	runCount: number;
	/** 显式 unclean + end 缺失（stale-unclean）的记录总数。 */
	uncleanCount: number;
}

/** 状态文件路径。 */
export function recoveryFilePath(config: Pick<AppConfig, "stateDir">): string {
	return path.join(config.stateDir, RECOVERY_FILE);
}

/** 结构守卫（导出：runtime-config 的 BRD-010 反向迁移共用同一判定，防两套口径漂移）。 */
export function isRecoveryRecord(v: unknown): v is RecoveryRecord {
	if (!v || typeof v !== "object") return false;
	const r = v as RecoveryRecord;
	return typeof r.pid === "number" && Number.isSafeInteger(r.pid) && r.pid > 0
		&& typeof r.startedAt === "number"
		&& (r.end === undefined || (!!r.end && typeof r.end === "object"
			&& typeof r.end.at === "number"
			&& (r.end.kind === "clean" || r.end.kind === "unclean")
			&& (r.end.detail === undefined || typeof r.end.detail === "string")));
}

/** 读状态文件；缺失/损坏/结构非法一律按空历史处理（可观测性不引入新故障面——fail-open）。 */
function readRecoveryFile(config: Pick<AppConfig, "stateDir">): RunStateFile {
	try {
		const parsed: unknown = JSON.parse(fs.readFileSync(recoveryFilePath(config), "utf8"));
		const runs = (parsed as { runs?: unknown })?.runs;
		if (!Array.isArray(runs)) return { runs: [] };
		return { runs: runs.filter(isRecoveryRecord) };
	} catch {
		return { runs: [] };
	}
}

/** tmp + rename 原子写（BRD-013 R4：Windows 占用时有界重试）；环形截断；600 权限（含已存在文件的收紧）。失败仅记 stderr。 */
function writeRecoveryFile(config: AppConfig, state: RunStateFile): void {
	const p = recoveryFilePath(config);
	const tmp = `${p}.${randomUUID()}.tmp`;
	try {
		fs.mkdirSync(config.stateDir, { recursive: true });
		fs.writeFileSync(tmp, JSON.stringify({ runs: state.runs.slice(-MAX_RECOVERY_RECORDS) }, null, "\t"), { mode: 0o600, flag: "wx" });
		atomicReplace(tmp, p);
		try {
			restrictToOwner(p);
		} catch {
			/* 权限收紧失败不致命 */
		}
	} catch (err) {
		try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
		console.error(`[recovery] run-state.json 写入失败 (non-fatal): ${(err as Error).message}`);
	}
}

/**
 * 评估 JSONL 末条记录（无 pid 参数 = 纯读取视角：live 判定同样基于真实 kill(0)）。
 * 归因纪律：end 缺失且 pid 已死 → stale-unclean（非正常关闭，原因未知），
 * 绝不升格为 OOM（pid 复用时死亡事实仍成立但无法定位是哪一代）；
 * pid 存活 → live（并发实例或复用）。
 */
function assessPriorRun(state: RunStateFile, pidAlive: (pid: number) => boolean): PriorRunAssessment | null {
	const last = state.runs.at(-1);
	if (!last) return null;
	if (last.end) {
		return { kind: last.end.kind, pid: last.pid, startedAt: last.startedAt, endedAt: last.end.at, detail: last.end.detail };
	}
	if (pidAlive(last.pid)) {
		return { kind: "live", pid: last.pid, startedAt: last.startedAt };
	}
	// stale-unclean：pid 已死。进程死亡为事实；具体原因（OOM/断电/kill -9）本模块不判定。
	return { kind: "stale-unclean", pid: last.pid, startedAt: last.startedAt };
}

/**
 * doctor 读取视角：派生上次运行状态（含文件级摘要），不产生新记录、不写入。
 * 文件缺失/损坏返回 null；runs 为空同样视为无历史。
 */
export function readRecoveryStatus(
	config: Pick<AppConfig, "stateDir">,
	opts: { pidAlive?: (pid: number) => boolean } = {},
): RecoveryStatus | null {
	const pidAlive = opts.pidAlive ?? isPidAlive;
	try {
		if (!fs.existsSync(recoveryFilePath(config))) return null;
	} catch {
		return null;
	}
	const state = readRecoveryFile(config);
	if (state.runs.length === 0) return null;
	return {
		lastRun: assessPriorRun(state, pidAlive),
		runCount: state.runs.length,
		uncleanCount: state.runs.filter((r) => r.end?.kind === "unclean" || (!r.end && !pidAlive(r.pid))).length,
	};
}

/**
 * 主服务启动时调用：评估上一轮（含并发拒绝信号），追加本代记录，原子写盘。
 * opts.refuseLive 仅在 prior.kind === "live" 时调用，返回并发启动的进程退出码；
 * caller 负责据此退出（本模块不退出进程）。
 * 不抛错：写失败时仍返回结果（可观测性缺失优于服务起不来）。
 */
export function beginRun(
	config: AppConfig,
	opts: { pid?: number; now?: number; pidAlive?: (pid: number) => boolean; refuseLive?: (prior: PriorRunAssessment) => number } = {},
): BeginRunResult {
	const pid = opts.pid ?? process.pid;
	const now = opts.now ?? Date.now();
	const state = readRecoveryFile(config);
	const prior = assessPriorRun(state, opts.pidAlive ?? isPidAlive);
	if (prior?.kind === "live" && opts.refuseLive) {
		const code = opts.refuseLive(prior);
		if (code > 0) return { pid, startedAt: now, prior };
	}
	state.runs.push({ pid, startedAt: now });
	writeRecoveryFile(config, state);
	return { pid, startedAt: now, prior };
}

/**
 * 收尾记录：clean（SIGTERM/SIGINT 正常退出）或 unclean（self-report 显式异常）。
 * 始终落在 JSONL 末条（= 本代）记录上；文件缺失/本代记录不存在时静默跳过。
 */
function markEnd(kind: RecoveryEndKind, config: AppConfig, detail?: string): RecoveryRecord | null {
	const state = readRecoveryFile(config);
	const last = state.runs.at(-1);
	if (!last || last.pid !== process.pid) return null;
	last.end = { at: Date.now(), kind, ...(detail !== undefined ? { detail } : {}) };
	writeRecoveryFile(config, state);
	return last;
}

/** 正常退出标记（src/index.ts 的 shutdown 链路调用）。 */
export function markCleanShutdown(config: AppConfig, detail?: string): RecoveryRecord | null {
	return markEnd("clean", config, detail);
}

/** self-report 显式异常标记（如主循环 catch 后主动退出；OOM 等被动死亡不会有任何标记）。 */
export function markUncleanShutdown(config: AppConfig, detail: string): RecoveryRecord | null {
	return markEnd("unclean", config, detail);
}

/**
 * 强杀收尾（BRD-013 R2，CLI 侧调用）：优雅关停超时后 SIGKILL/taskkill 之前，
 * 给被杀服务代的运行记录补 unclean 终结（reason 注明强杀）——「超时强杀记 unclean
 * 并写明原因」。与 markEnd 不同：不要求 last.pid === process.pid（强杀者是另一进程）；
 * 可传 pid 确认目标代，目标不符（pid 已复用/文件已轮转）不落记录。
 */
export function recordForcedStop(config: AppConfig, reason: string, opts: { pid?: number } = {}): RecoveryRecord | null {
	const state = readRecoveryFile(config);
	const last = state.runs.at(-1);
	if (!last) return null;
	if (opts.pid !== undefined && last.pid !== opts.pid) return null;
	if (last.end) return last; // 已有终态不覆盖
	last.end = { at: Date.now(), kind: "unclean", detail: `forced-stop: ${reason}` };
	writeRecoveryFile(config, state);
	return last;
}
