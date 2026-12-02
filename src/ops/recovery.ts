import fs from "node:fs";
import path from "node:path";
import type { AppConfig } from "../config/config.ts";
import { isPidAlive } from "./service.ts";
import { configJsonPath, readRuntimeSection, updateRuntimeSection } from "../config/runtime-config.ts";

/**
 * 进程生命周期标记（<stateDir>/run-state.json）—— 崩溃可观测性的轻量实现。
 *
 * 仅主服务进程写此文件（src/index.ts 装配）；CLI/doctor 等短命进程只读。
 * 归因纪律：JSONL 末条记录 end 缺失 ≠ 崩铁结论——pid 已被无关进程复用时，
 * 进程死亡只能表述为「非正常关闭/原因未知」，OOM 归因必须由 systemd 日志等
 * 外部证据给出，本模块绝不推断。
 *
 * 文件有界：环形截断至 MAX_RECOVERY_RECORDS 条；写盘为 tmp + rename 原子替换，权限 600。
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
export function recoveryFilePath(config: AppConfig): string {
	return path.join(config.stateDir, RECOVERY_FILE);
}

function isRecoveryRecord(v: unknown): v is RecoveryRecord {
	if (!v || typeof v !== "object") return false;
	const r = v as RecoveryRecord;
	return typeof r.pid === "number" && Number.isSafeInteger(r.pid) && r.pid > 0
		&& typeof r.startedAt === "number"
		&& (r.end === undefined || (!!r.end && typeof r.end === "object"
			&& typeof r.end.at === "number"
			&& (r.end.kind === "clean" || r.end.kind === "unclean")
			&& (r.end.detail === undefined || typeof r.end.detail === "string")));
}

/** 读状态文件；缺失/损坏/结构非法一律按空历史处理（可观测性不引入新故障面）。 */
function readRecoveryFile(config: AppConfig): RunStateFile {
	try {
		// BRD-006 R6：状态存 config.json runtime.runState（旧 run-state.json 已迁移）。
		const section = readRuntimeSection<{ runState?: { runs?: unknown } }>(config.stateDir, "runtime", {});
		const runs = section?.runState?.runs;
		if (!Array.isArray(runs)) return { runs: [] };
		return { runs: runs.filter(isRecoveryRecord) };
	} catch {
		return { runs: [] };
	}
}

/** tmp + rename 原子写；环形截断；600 权限（含已存在文件的收紧）。失败仅记 stderr。 */
function writeRecoveryFile(config: AppConfig, state: RunStateFile): void {
	// BRD-006 R6：写 config.json runtime.runState 段（保留运营者键；环形截断）。失败仅记 stderr。
	try {
		updateRuntimeSection(config.stateDir, "runtime", (current) => {
			const base = (current && typeof current === "object" && !Array.isArray(current)
				? { ...(current as Record<string, unknown>) } : {});
			base.runState = { runs: state.runs.slice(-MAX_RECOVERY_RECORDS) };
			return base;
		});
	} catch (err) {
		console.error(`[recovery] run-state 段写入失败 (non-fatal): ${(err as Error).message}`);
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
	config: AppConfig,
	opts: { pidAlive?: (pid: number) => boolean } = {},
): RecoveryStatus | null {
	const pidAlive = opts.pidAlive ?? isPidAlive;
	try {
		// BRD-006 R6：状态在 config.json runtime.runState；旧 run-state.json 仍在盘上时也视为有历史
		//（迁移幂等：旧文件内容已导入，config.json 存在即状态载体）。
		if (!fs.existsSync(configJsonPath(config.stateDir)) && !fs.existsSync(recoveryFilePath(config))) return null;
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
