import fs from "node:fs";
import path from "node:path";
import { writeJsonDurable, type DurableWriteResult } from "../config/durable-write.ts";
import { log } from "../infra/logger.ts";
import type { ToolAuditStore } from "../infra/tool-audit.ts";
import { isPidAlive } from "../ops/service.ts";
import {
	CHECKPOINT_DIR,
	MAX_CHECKPOINTS,
	type ActiveAuditCheckpoint,
	type AuditStatus,
	type InvocationStatus,
} from "./invocation-types.ts";

/**
 * 受管调用检查点存储与崩溃恢复（ActiveAudit §5.1）。
 * 独立于执行管道，只负责检查点原子读写、容量守卫、状态查询与进程退出后恢复。
 */
export class CheckpointStore {
	private readonly dir: string;

	constructor(stateDir: string) {
		this.dir = path.join(stateDir, CHECKPOINT_DIR);
	}

	pathOf(callId: string): string {
		return path.join(this.dir, `${callId}.json`);
	}

	/** 检查点原子更新（writeJsonDurable 提交契约）。 */
	write(checkpoint: ActiveAuditCheckpoint): DurableWriteResult {
		return writeJsonDurable(this.pathOf(checkpoint.callId), checkpoint);
	}

	read(callId: string): ActiveAuditCheckpoint | undefined {
		// SAFETY: 检查点由本模块 writeJsonDurable 写入；读取失败（缺失/损坏）按不存在处理。
		try {
			return JSON.parse(fs.readFileSync(this.pathOf(callId), "utf8")) as ActiveAuditCheckpoint;
		} catch {
			return undefined;
		}
	}

	removeQuiet(callId: string): void {
		try {
			fs.rmSync(this.pathOf(callId), { force: true });
		} catch (err) {
			log.debug("[invocation] checkpoint cleanup failed:", (err as Error).message);
		}
	}

	/** 容量守卫：检查点上限 256（资源用尽时需审调用在出卡前 audit_unavailable）。 */
	capacityOk(): boolean {
		try {
			const entries = fs.readdirSync(this.dir).filter((name) => name.endsWith(".json"));
			return entries.length < MAX_CHECKPOINTS;
		} catch {
			return true;
		}
	}

	/**
	 * 启动恢复（§5.1）：只结算可证实原进程已结束的检查点。
	 * - phase=settled：采纳终态投影；审计缺行则幂等补一条同 eventId；清检查点。
	 * - dispatch_intent：结算 unknown / executionStarted=null / dispatch_unverified。
	 * - pre_dispatch：rejected / interrupted_before_dispatch（保留原因）。
	 * 仅在审计持久化 committed 后才清理检查点，避免审计失败时丢失崩溃记录。
	 */
	recover(audit: ToolAuditStore, now: () => number): Array<{ callId: string; status: InvocationStatus; reasonCode?: string }> {
		const out: Array<{ callId: string; status: InvocationStatus; reasonCode?: string }> = [];
		let files: string[];
		try {
			files = fs.readdirSync(this.dir).filter((name) => name.endsWith(".json"));
		} catch {
			return out;
		}
		for (const file of files) {
			const callId = file.slice(0, -".json".length);
			let checkpoint: ActiveAuditCheckpoint;
			try {
				checkpoint = JSON.parse(fs.readFileSync(path.join(this.dir, file), "utf8")) as ActiveAuditCheckpoint;
			} catch {
				continue; // 坏文件安全跳过
			}
			// 原持有进程可证明已退出（同机 PID 不存在）才可恢复；仍活着/本进程则保留。
			if (typeof checkpoint.ownerPid === "number" && checkpoint.ownerPid !== process.pid && isPidAlive(checkpoint.ownerPid)) continue;
			if (checkpoint.ownerPid === process.pid) continue;

			const base = {
				callId,
				approvalId: checkpoint.approvalId,
				kind: "settled" as const,
				at: now(),
				botRef: checkpoint.projection.botRef,
				subjectRef: checkpoint.projection.subjectRef,
				entry: checkpoint.projection.entry,
				sessionRef: checkpoint.projection.sessionRef,
				...(checkpoint.projection.taskRef ? { taskRef: checkpoint.projection.taskRef } : {}),
				toolId: checkpoint.projection.toolId,
				verb: checkpoint.projection.verb,
				backend: checkpoint.projection.backend,
			};

			if (checkpoint.phase === "settled" && checkpoint.projection.terminal) {
				const terminal = checkpoint.projection.terminal;
				const appended = audit.appendDurable({
					...base,
					decision: terminal.status === "rejected" ? "denied" : "approved",
					executionStarted: terminal.status !== "rejected",
					durationMs: terminal.durationMs ?? checkpoint.projection.observedDurationMs,
					status: terminal.status,
					reasonCode: terminal.reasonCode,
				});
				if (appended.kind !== "committed") continue;
				this.removeQuiet(callId);
				out.push({ callId, status: terminal.status, reasonCode: terminal.reasonCode });
			} else if (checkpoint.phase === "dispatch_intent") {
				const appended = audit.appendDurable({
					...base,
					decision: "unknown",
					executionStarted: null,
					status: "unknown",
					reasonCode: "dispatch_unverified",
				});
				if (appended.kind !== "committed") continue;
				this.removeQuiet(callId);
				out.push({ callId, status: "unknown", reasonCode: "dispatch_unverified" });
			} else {
				const appended = audit.appendDurable({
					...base,
					decision: "interrupted",
					executionStarted: false,
					status: "rejected",
					reasonCode: "interrupted_before_dispatch",
				});
				if (appended.kind !== "committed") continue;
				this.removeQuiet(callId);
				out.push({ callId, status: "rejected", reasonCode: "interrupted_before_dispatch" });
			}
		}
		return out;
	}

	/** 调用回执查询（/result status <callId>）：从审计与检查点重建，不触发执行。 */
	statusOf(callId: string, audit: ToolAuditStore): { found: boolean; status?: string; reasonCode?: string; auditStatus: AuditStatus; events: number } {
		const { events, corrupt } = audit.queryByCallId(callId);
		if (corrupt && !events.length) return { found: false, auditStatus: "unavailable", events: 0 };
		if (!events.length) {
			const checkpoint = this.read(callId);
			if (checkpoint?.projection.terminal) {
				return {
					found: true,
					status: checkpoint.projection.terminal.status,
					reasonCode: checkpoint.projection.terminal.reasonCode,
					auditStatus: "degraded",
					events: 0,
				};
			}
			return { found: false, auditStatus: corrupt ? "unavailable" : "committed", events: 0 };
		}
		const settled = events.filter((event) => event.kind === "settled");
		if (settled.length) {
			const last = settled.at(-1);
			// 防御守卫：上方 settled.length 已判非空，last 不可能 undefined；undefined 分支回落与下方无 settled 事件路径同形态。
			if (last === undefined) return { found: true, status: undefined, auditStatus: corrupt ? "degraded" : "committed", events: events.length };
			return { found: true, status: last.status, reasonCode: last.reasonCode, auditStatus: "committed", events: events.length };
		}
		return { found: true, status: undefined, auditStatus: corrupt ? "degraded" : "committed", events: events.length };
	}
}
