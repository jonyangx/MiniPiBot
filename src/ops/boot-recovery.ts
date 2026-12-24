import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { AppConfig } from "../config/config.ts";
import { log } from "../infra/logger.ts";
import { atomicReplace, restrictToOwner } from "../infra/platform.ts";
import { bootReadyPath, readTransaction, type RepairTransaction } from "./self-repair-store.ts";

/**
 * BRD-012 R6：启动看门狗协议的 TS 侧（boot-ready 握手 + 启动状态 pickup）。
 *
 * 跨后端唯一事实源（D4）：<stateDir>/self-repair/active.json（phase=restarting）
 * + <stateDir>/self-repair/boot-ready.json（新进程就绪握手）。
 * shell 侧 = scripts/boot-guard.sh（daemon 由 start.sh 拉起、systemd 由 ExecStartPost 拉起）；
 * TS 侧 = 本模块（新进程写就绪标记 / 旧版进程启动时 pickup rolled-back 告警）。
 */

export interface BootReady {
	repairId: string;
	pid: number;
	commit: string;
	at: number;
}

/** 新进程核心服务就绪后写就绪握手标记（原子写 0600）。 */
export function writeBootReady(config: AppConfig, opts: { repairId: string; pid: number; commit: string }): void {
	const payload: BootReady = { ...opts, at: Date.now() };
	const file = bootReadyPath(config.stateDir);
	const tmp = `${file}.${randomUUID()}.tmp`;
	fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
	fs.writeFileSync(tmp, `${JSON.stringify(payload)}\n`, { mode: 0o600, flag: "wx" });
	atomicReplace(tmp, file);
	try { restrictToOwner(file); } catch { /* best effort */ }
	log.info("[self-repair] boot-ready 握手完成", { repairId: opts.repairId, pid: opts.pid });
}

export function readBootReady(stateDir: string): BootReady | undefined {
	try {
		const raw = JSON.parse(fs.readFileSync(bootReadyPath(stateDir), "utf8")) as BootReady;
		if (raw && typeof raw.repairId === "string" && typeof raw.pid === "number") return raw;
	} catch { /* 缺失/坏文件 = 未就绪 */ }
	return undefined;
}

/** 启动时对 active.json 的处置分类（serve 启动序调用一次）。 */
export type BootPickup =
	| { kind: "resume-verify"; tx: RepairTransaction }   // 新进程：phase=restarting → 写握手 + 异步验收
	| { kind: "rolled-back-alarm"; tx: RepairTransaction } // 旧版进程：自动回滚后的告警与归档
	| { kind: "finish-rollback"; tx: RepairTransaction }   // rolling-back 中断（回滚未完成即退出）→ 补完成
	| { kind: "stale-verifying"; tx: RepairTransaction };  // verifying 中断 → 恢复验收（进程已活）

export function surveyBootState(config: AppConfig, pidAlive: (pid: number) => boolean = defaultPidAlive): BootPickup | undefined {
	const tx = readTransaction(config.stateDir);
	if (!tx) return undefined;
	switch (tx.phase) {
		case "restarting":
			return { kind: "resume-verify", tx };
		case "rolled-back":
			return { kind: "rolled-back-alarm", tx };
		case "installing":
		case "rolling-back":
			return { kind: "finish-rollback", tx };
		case "verifying": {
			// 已有进程在验收（boot-ready pid 存活）→ 新实例不动；否则本进程接手验收。
			const ready = readBootReady(config.stateDir);
			if (ready && ready.repairId === tx.repairId && pidAlive(ready.pid)) return undefined;
			return { kind: "stale-verifying", tx };
		}
		default:
			// 启动薄壳会阻止 rollback-failed 进入服务装配。
			return undefined;
	}
}

/** kill(pid, 0)：存活 true；EPERM（无权限但进程在）也算存活——与 service.isPidAlive /
 * workspaces.processAlive 口径一致（F20：跨用户场景误判进行中实例已死会重复拉起）。 */
export function defaultPidAlive(pid: number): boolean {
	if (pid === process.pid) return true;
	try { process.kill(pid, 0); return true; }
	catch (err) { return (err as NodeJS.ErrnoException).code === "EPERM"; }
}
