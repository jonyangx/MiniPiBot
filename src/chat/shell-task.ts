import fs from "node:fs";
import path from "node:path";
import { createHash, randomBytes } from "node:crypto";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { classifierPlatform, classifyCommand, commandWrapperHint, matchesReadOnly, type ClassifierPlatform } from "../../tools/bash.ts";
import { classifyScript, type ShellScriptResult, type SolidifiedWrapperHint } from "../../tools/script-shell.ts";
import { launchValidatedCommand, type LaunchCommandResult } from "../../tools/shell-launcher.ts";
import type { WaitOutcome } from "./approval-cards.ts";
import { writeJsonDurable } from "../config/durable-write.ts";
import { sanitizeId } from "../config/config.ts";
import { log } from "../infra/logger.ts";
import {
	evaluateCheck,
	OUTCOME_LABELS,
	parseSubmission,
	renderShellConclusion,
	settleOutcome,
	terminalFromLaunch,
	type ShellAttemptRecord,
	type ShellStepRecord,
	type ShellTaskOutcome,
	type ShellTaskRecord,
	type ShellTaskSubmission,
	type ShellTerminal,
} from "./shell-task-verdict.ts";

// 判定/解析/渲染纯函数层已切至 shell-task-verdict.ts——以下转口 re-export，消费方 import 路径不变（私有 helper 不重导出）。
export {
	evaluateCheck,
	extractNumeric,
	MAX_CHECK_TEXT_CHARS,
	MAX_COMMAND_CHARS,
	MAX_GOAL_CHARS,
	MAX_LABEL_CHARS,
	MAX_TASK_STEPS,
	OUTCOME_LABELS,
	parseCheck,
	parseSubmission,
	renderShellConclusion,
	settleOutcome,
	terminalFromLaunch,
} from "./shell-task-verdict.ts";
export type {
	CheckEvaluation,
	ParsedStep,
	ShellAttemptRecord,
	ShellStepCheck,
	ShellStepRecord,
	ShellTaskOutcome,
	ShellTaskRecord,
	ShellTaskSubmission,
	ShellTerminal,
} from "./shell-task-verdict.ts";

/**
 * BRD-028 Shell 运维任务执行与验收（R1–R7）。
 *
 * 宿主以任务 ID 关联步骤、尝试、审批与检查（R3）；执行前确定检查及判定依据（R4）；
 * 依赖推进 + 终态分类 + 只读一次性重试（R5）；不做自动修订重放（R6——修订经模型重新
 * 提交并逐版审批）；用户收到结论/关键数值/未完成项/下一步（R7）。
 *
 * 安全边界：
 * - 诊断任务（kind=diagnosis）每一步都必须是内置只读命令（matchesReadOnly）——
 *   构造性保证零写入、零删除、零脚本审批（AC1）。
 * - 变更任务的命令步与验证命令一律先过 classifyCommand 门禁；脚本步过 classifyScript。
 * - 所有执行经统一 argv 启动器（launchValidatedCommand）——直跑与审批后执行同一份
 *   已校验 argv（R2）；审批后执行由 ApprovalGate 内部走同一起动器。
 * - 记录按 chatKey 绑定：跨主体凭任务 ID 查询/结算一律零数据（AC4）。
 * - 结果存储写失败 fail-open（不阻塞执行、不触发重跑，AC5）；缺失退出码保留未知，
 *   禁止从回执文案推测成功（R3）。
 */

/* ------------------------------------------------------------------ */
/* 校验与限额                                                           */
/* ------------------------------------------------------------------ */

export const MAX_STEP_ATTEMPTS = 6;
/** 记录序列化字节上限（BRD-028）：超限拒绝落盘（fail-open——save 不抛、不阻塞执行与结论）。 */
export const MAX_RECORD_BYTES = 128 * 1024;
const RETENTION_DAYS = 30;

/* ------------------------------------------------------------------ */
/* 任务存储                                                             */
/* ------------------------------------------------------------------ */

function taskFile(stateDir: string, id: string): string {
	return path.join(stateDir, "shell-tasks", `${sanitizeId(id)}.json`);
}

function validTaskId(id: string): boolean {
	return /^st-[0-9a-z]{1,16}-[0-9a-f]{6}$/.test(id);
}

/** 结构校验（读取侧 fail-closed：损坏记录按不存在处理）。 */
function isRecord(value: unknown): value is ShellTaskRecord {
	if (typeof value !== "object" || value === null) return false;
	const r = value as Record<string, unknown>;
	return r.schema === 1 && typeof r.id === "string" && validTaskId(r.id)
		&& typeof r.chatKey === "string" && typeof r.goal === "string"
		&& (r.kind === "diagnosis" || r.kind === "mutation")
		&& Array.isArray(r.steps);
}

function pruneRecord(record: ShellTaskRecord): ShellTaskRecord {
	for (const step of record.steps) {
		if (step.attempts.length > MAX_STEP_ATTEMPTS) step.attempts = step.attempts.slice(-MAX_STEP_ATTEMPTS);
	}
	return record;
}

export class ShellTaskStore {
	private readonly stateDir: string;
	private readonly now: () => number;
	/**
	 * BRD-029：终态回调（serve 注入复盘桥）。save 时 outcome 相对上次记录发生变化才触发
	 * ——同一终态重复落盘（审批回调/迟到对账）只触发一次（R2「重放同一终态只计一次」）。
	 */
	onTerminal?: (record: ShellTaskRecord) => void;
	private readonly lastOutcome = new Map<string, ShellTaskOutcome>();
	private activeFiles?: Set<string>;

	constructor(stateDir: string, now: () => number = Date.now) {
		this.stateDir = stateDir;
		this.now = now;
	}

	nowMs(): number {
		return this.now();
	}

	/** chatKey 绑定访问：跨主体一律「不存在」（零数据）。 */
	get(id: string, chatKey: string): ShellTaskRecord | undefined {
		if (!validTaskId(id)) return undefined;
		try {
			const raw = fs.readFileSync(taskFile(this.stateDir, id), "utf8");
			const parsed: unknown = JSON.parse(raw);
			if (!isRecord(parsed) || parsed.chatKey !== chatKey) return undefined;
			return parsed;
		} catch {
			return undefined;
		}
	}

	list(chatKey: string, limit = 10): ShellTaskRecord[] {
		const dir = path.join(this.stateDir, "shell-tasks");
		let entries: string[];
		try { entries = fs.readdirSync(dir); } catch { return []; }
		const records: ShellTaskRecord[] = [];
		for (const entry of entries.sort().reverse()) {
			if (!entry.endsWith(".json") || records.length >= limit) continue;
			try {
				const parsed: unknown = JSON.parse(fs.readFileSync(path.join(dir, entry), "utf8"));
				if (isRecord(parsed) && parsed.chatKey === chatKey) records.push(parsed);
			} catch { /* 损坏记录跳过 */ }
		}
		return records;
	}

	/** 重启时保留仍有有效审批卡的等待步骤，其余在途记录只标记待核对。 */
	startTracking(isWaiting: (record: ShellTaskRecord) => boolean, onInterrupted: (record: ShellTaskRecord) => void,
		onHistorical?: (record: ShellTaskRecord) => void): void {
		this.activeFiles = new Set();
		for (const record of this.scanInFlight(onHistorical)) {
			if (isWaiting(record)) this.activeFiles.add(taskFile(this.stateDir, record.id));
			else {
				record.outcome = "terminated";
				record.outcomeAt = this.now();
				record.outcomeNote = "进程中断，执行结果未知，请先核对现场。";
				this.save(record);
				onInterrupted(record);
			}
		}
	}

	listInFlight(): ShellTaskRecord[] {
		if (!this.activeFiles) return this.scanInFlight();
		const records: ShellTaskRecord[] = [];
		for (const file of this.activeFiles) {
			try {
				const parsed: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
				if (isRecord(parsed) && parsed.outcome === undefined) {
					records.push(parsed);
					continue;
				}
			} catch { /* 损坏记录跳过 */ }
			this.activeFiles.delete(file);
		}
		return records.sort((a, b) => b.createdAt - a.createdAt);
	}

	private scanInFlight(onHistorical?: (record: ShellTaskRecord) => void): ShellTaskRecord[] {
		const dir = path.join(this.stateDir, "shell-tasks");
		let entries: string[];
		try { entries = fs.readdirSync(dir); } catch { return []; }
		const records: ShellTaskRecord[] = [];
		for (const entry of entries.sort().reverse()) {
			if (!entry.endsWith(".json")) continue;
			try {
				const parsed: unknown = JSON.parse(fs.readFileSync(path.join(dir, entry), "utf8"));
				if (isRecord(parsed)) {
					if (parsed.outcome === undefined) records.push(parsed);
					else onHistorical?.(parsed);
				}
			} catch { /* 损坏记录跳过 */ }
		}
		return records;
	}

	/** fail-open 持久化：写失败仅记日志（AC5：结果存储不可用不触发重跑、不阻塞结论）。 */
	save(record: ShellTaskRecord): void {
		record.updatedAt = this.now();
		const bounded = pruneRecord(record);
		// BRD-028 记录字节上限：超限拒绝落盘（选择拒绝而非截断——记录是审计证据账本，
		// 静默截断会让复盘把残缺证据当完整；与写失败同 fail-open 路径，不抛不阻塞）。
		if (Buffer.byteLength(JSON.stringify(bounded), "utf8") > MAX_RECORD_BYTES) {
			log.warn("[shell-task] record exceeds MAX_RECORD_BYTES, not persisted:", { id: record.id });
		} else {
			const result = writeJsonDurable(taskFile(this.stateDir, record.id), bounded);
			if (result.kind !== "committed") {
				log.warn("[shell-task] record write failed:", result.kind === "failed" ? result.reason : result.reason);
			} else if (this.activeFiles) {
				const file = taskFile(this.stateDir, record.id);
				if (record.outcome) this.activeFiles.delete(file);
				else this.activeFiles.add(file);
			}
		}
		// BRD-029：终态首次落盘时回调复盘桥（进程内去重——同终态重放不重复计数）。
		if (record.outcome && this.onTerminal && this.lastOutcome.get(record.id) !== record.outcome) {
			this.lastOutcome.set(record.id, record.outcome);
			try {
				this.onTerminal(record);
			} catch (err) {
				log.warn("[shell-task] terminal callback failed:", (err as Error).message);
			}
		}
	}

	newId(): string {
		return `st-${Date.now().toString(36)}-${randomBytes(3).toString("hex")}`;
	}

	/** 保留期清理（随低峰 sweeper 调用）。F45（BRD-048）：内存 lastOutcome 终态去重键
	 * 与磁盘记录同生共死——记录文件被保留期清除时同步回收，不再按 id 永久滞留
	 * （文件名经 sanitizeId 变换不可逆查，回收须读记录取 id）。 */
	prune(): number {
		const dir = path.join(this.stateDir, "shell-tasks");
		let entries: string[];
		try { entries = fs.readdirSync(dir); } catch { return 0; }
		const cutoff = this.now() - RETENTION_DAYS * 86_400_000;
		let removed = 0;
		for (const entry of entries) {
			if (!entry.endsWith(".json")) continue;
			const full = path.join(dir, entry);
			try {
				const st = fs.statSync(full);
				if (st.mtimeMs >= cutoff) continue;
				// F45：先读后删——回收内存键需要记录 id；损坏/超限文件跳过内存回收（尽力而为）。
				if (st.size <= MAX_RECORD_BYTES) {
					try {
						const parsed: unknown = JSON.parse(fs.readFileSync(full, "utf8"));
						if (isRecord(parsed)) this.lastOutcome.delete(parsed.id);
					} catch { /* 损坏记录跳过内存回收 */ }
				}
				fs.rmSync(full, { force: true });
				removed++;
			} catch { /* 尽力而为 */ }
		}
		return removed;
	}
}

/* ------------------------------------------------------------------ */
/* 运行器                                                               */
/* ------------------------------------------------------------------ */

/** 门禁钩子（serve/assembly 注入；单元测试注入 fake）。 */
export interface ShellTaskGate {
	/** 命令同步等待审批：approved 携带已执行回执（gate 内部经统一启动器执行）；granted=已放行直接执行；fallback=异步卡。 */
	requestAndWaitCommand: (command: string, why?: string, signal?: AbortSignal) => Promise<WaitOutcome>;
	/** 脚本审批卡（异步）：审批通过后宿主执行脚本并以 test 回调回传 ShellScriptResult。 */
	requestScriptTrial: (script: string, test: (result: ShellScriptResult) => Promise<string>) => Promise<string>;
}

export interface ShellTaskHooks {
	gate?: ShellTaskGate;
	wrapperHint?: (content: string) => SolidifiedWrapperHint | null;
	runSkill?: (skill: string, args: readonly string[], signal?: AbortSignal) => Promise<ShellScriptResult>;
	/** 敏感/硬拒/白名单门禁输入。 */
	guards: { allowlist: string[]; sensitivePatterns: string[]; hardDeny: string[] };
	cwd: string;
	timeoutMs: number;
	/** 统一 argv 启动器（默认 launchValidatedCommand；测试注入记录器断言 argv 一致性）。 */
	launch?: (command: string, opts: { timeoutMs: number; signal?: AbortSignal }) => Promise<LaunchCommandResult>;
}

function terminalFromScript(result: ShellScriptResult): ShellTerminal {
	switch (result.status) {
		case "ok": return "executed";
		case "failed": return typeof result.exitCode === "number" ? "exec_failed" : "unknown";
		case "timeout": return "timed_out";
		case "cancelled": return "cancelled";
		case "rejected": return "launch_failed";
	}
}

/** F38（BRD-046）：审批通过并真实执行的三类结局——fallback 卡批准后宿主执行完毕回传。 */
const APPROVED_OUTCOME_KINDS = new Set(["executed", "approved_only", "approved_failed"]);

/**
 * F38：审批执行结局 → 步骤尝试 terminal。event.terminal 是 CommandTerminal 词表，
 * 仅透传 ShellTerminal 兼容值（timed_out/cancelled/output_overflow）；其余按 kind 与
 * 退出码推导，缺失退出码保留 unknown（R3：禁止从回执文案推测成功）。
 */
function terminalForApprovedOutcome(kind: string, terminal: string | undefined, exitCode: number | undefined): ShellTerminal {
	if (terminal === "timed_out" || terminal === "cancelled" || terminal === "output_overflow") return terminal;
	if (kind === "approved_failed") return terminal === "launch_failed" ? "launch_failed" : "exec_failed";
	if (exitCode !== undefined) return exitCode === 0 ? "executed" : "exec_failed";
	return "unknown";
}

/** 审批事件对账（serve-approval gate.onOutcome 全局单点）：
 * - deny/expire/supersede → 结算对应 chatKey 下等待中的同内容步（未启动失败；跨主体零数据）；
 * - F38（BRD-046）：executed/approved_only/approved_failed → fallback 审批卡批准后宿主
 *   真实执行的结局对账——按 event.exitCode/terminal 将匹配内容的 awaiting_approval 步
 *   收敛 done/failed 并结算任务终态（执行事实不再丢失，BRD-029 复盘桥 onTerminal 可触发）。
 */
export function settleAwaitingShellTasks(
	store: ShellTaskStore,
	event: { chatKey: string; kind: string; command: string; exitCode?: number | null; terminal?: string },
): void {
	const approvedOutcome = APPROVED_OUTCOME_KINDS.has(event.kind);
	if (!approvedOutcome && event.kind !== "denied" && event.kind !== "expired" && event.kind !== "superseded") return;
	for (const record of store.list(event.chatKey, 20)) {
		if (record.outcome) continue;
		let touched = false;
		for (const step of record.steps) {
			if (step.status !== "awaiting_approval" || step.content !== event.command) continue;
			if (approvedOutcome) {
				// 审批后执行结局：exitCode 有值才算真实启动（approved_only 未发起；缺失退出码不推测成功）。
				const exitCode = typeof event.exitCode === "number" ? event.exitCode : undefined;
				const executed = event.kind === "executed" && exitCode === 0;
				step.attempts.push({
					at: Date.now(),
					launched: exitCode !== undefined,
					...(exitCode !== undefined ? { exitCode } : {}),
					terminal: terminalForApprovedOutcome(event.kind, event.terminal, exitCode),
					approvalDecision: "approved",
				});
				step.status = executed ? "done" : "failed";
				if (!executed) {
					step.skipReason = event.kind === "approved_only"
						? "已获批准，实际执行未发起（审批回执）"
						: event.kind === "approved_failed"
							? "已获批准，执行未成功（见审批回执）"
							: "已执行但退出码缺失，按未成功结算（缺失退出码不推测成功）";
				}
				touched = true;
				continue;
			}
			const decision = event.kind === "expired" ? "expired" : "denied";
			step.attempts.push({ at: Date.now(), launched: false, terminal: "cancelled", approvalDecision: decision });
			step.status = "failed";
			step.skipReason = decision === "expired" ? "审批过期，未启动" : "审批未通过，未启动";
			touched = true;
		}
		if (touched) {
			settleOutcome(record, approvedOutcome ? "审批后执行结局对账收敛。" : "存在未获批准的步骤，任务未继续。");
			store.save(record);
		}
	}
}

/** 依赖顺序推进的多步 Shell 任务运行器。 */
export class ShellTaskRunner {
	private readonly launch: NonNullable<ShellTaskHooks["launch"]>;
	private readonly hooks: ShellTaskHooks;
	private readonly store: ShellTaskStore;

	constructor(hooks: ShellTaskHooks, store: ShellTaskStore) {
		this.hooks = hooks;
		this.store = store;
		this.launch = hooks.launch ?? ((command, opts) => launchValidatedCommand(command, { cwd: hooks.cwd, timeoutMs: opts.timeoutMs, signal: opts.signal, maxBuffer: 4 * 1024 * 1024 }));
	}

	private platform(): ClassifierPlatform {
		return classifierPlatform();
	}

	private classify(command: string): ReturnType<typeof classifyCommand> {
		return classifyCommand(command, {
			allowlist: this.hooks.guards.allowlist,
			sensitivePatterns: this.hooks.guards.sensitivePatterns,
			hardDeny: this.hooks.guards.hardDeny,
			// 有审批通道时白名单/只读外命令转审批（而非直接拒绝）；无通道 fail-closed 拒。
			needsApproval: Boolean(this.hooks.gate),
			platform: this.platform(),
		});
	}

	/** 审批事件对账已上移为独立函数 settleAwaitingShellTasks（serve-approval 全局注册）。 */

	/** 创建并执行任务（工具入口）。返回结论文本；记录 fail-open 持久化。 */
	async run(chatKey: string, submission: ShellTaskSubmission, signal?: AbortSignal): Promise<string> {
		const parsed = parseSubmission(submission);
		// AC1：诊断任务构造性零变更——每一步都必须是内置只读命令。
		if (parsed.kind === "diagnosis") {
			for (const step of parsed.steps) {
				if (step.kind !== "command") throw new Error("诊断任务只接受只读命令步骤（不接受脚本）。");
				if (!matchesReadOnly(step.content, this.platform())) {
					throw new Error(`诊断任务只接受内置只读命令；步骤 ${step.id}「${step.content.slice(0, 80)}」不在只读清单（写入/删除类操作请用变更任务并走审批）。`);
				}
			}
		}
		const record: ShellTaskRecord = {
			schema: 1,
			id: this.store.newId(),
			chatKey,
			goal: parsed.goal,
			kind: parsed.kind,
			createdAt: this.store.nowMs(),
			updatedAt: this.store.nowMs(),
			// BRD-029：环境标识 = 运行目录短摘要（不存完整路径）。
			env: createHash("sha256").update(this.hooks.cwd).digest("hex").slice(0, 8),
			steps: parsed.steps.map((s) => ({
				id: s.id, kind: s.kind, content: s.content, dependsOn: s.dependsOn,
				...(s.check ? { check: s.check } : {}), ...(s.verifyCommand ? { verifyCommand: s.verifyCommand } : {}),
				status: "pending" as const, attempts: [],
			})),
		};
		this.store.save(record);
		try {
			await this.dispatch(record, signal);
		} finally {
			// 等待审批的任务保持挂起（审批回调续结算）；其余此刻未终态的按现状结算（单终态）。
			const suspended = record.steps.some((s) => s.status === "awaiting_approval");
			if (!record.outcome && !suspended) settleOutcome(record);
			this.store.save(record);
		}
		return renderShellConclusion(record);
	}

	/** 依赖顺序推进；等待审批步挂起任务（审批回调续结算）。 */
	private async dispatch(record: ShellTaskRecord, signal?: AbortSignal): Promise<void> {
		const done = new Set(record.steps.filter((s) => s.status === "done").map((s) => s.id));
		const failed = new Set<string>();
		for (const step of record.steps) {
			// 2026-12 对抗审查 P0-4：审批 denied/expired/cancelled 在步骤执行器内结算终态
			// （settleOutcome「任务未继续」）后以 "failed" 返回——若不加守卫，循环会继续
			// 真实执行后续独立步骤，与已结算终态直接矛盾。终态一旦写入，禁止再派发。
			if (record.outcome) return;
			if (signal?.aborted) {
				// 取消是用户终态（非推断）：直接置 terminated，阻止后续派发（R8 语义前置）。
				record.outcome = "terminated";
				record.outcomeAt = Date.now();
				record.outcomeNote = "任务被用户中止。";
				return;
			}
			if (step.status !== "pending") continue;
			const blocked = step.dependsOn.find((d) => failed.has(d) || record.steps.find((s) => s.id === d)?.status === "skipped");
			if (blocked) {
				step.status = "skipped";
				step.skipReason = `先决步骤 ${blocked} 未通过，依赖跳过`;
				continue;
			}
			if (!step.dependsOn.every((d) => done.has(d))) continue; // 依赖未就绪（含等待审批）——本轮不推进
			const terminal = step.kind === "command"
				? await this.runCommandStep(record, step, signal)
				: await this.runScriptStep(record, step, signal);
			if (terminal === "awaiting") return; // 审批卡已出：任务挂起，回调续结算
			if (terminal === "ok") {
				done.add(step.id);
				continue;
			}
			failed.add(step.id);
			if (terminal === "timeout") {
				// R5：只读 + 暂时性故障（超时）→ 自动重试一次（计入原超时预算）；相同故障再现即停止。
				const retryable = step.kind === "command"
					&& step.attempts.length < 2
					&& matchesReadOnly(step.content, this.platform());
				if (retryable) {
					const retry = await this.runCommandStep(record, step, signal);
					if (retry === "ok") { done.add(step.id); failed.delete(step.id); continue; }
					if (retry !== "timeout") continue; // 重试后故障形态变化 → 交由终态判定
				}
				settleOutcome(record, "步骤超时终止；有副作用的尝试失败或中断后请先核对现场，未确认前不自动续写。");
				return;
			}
			// failed：继续推进后续步骤（依赖该步的会被跳过）。
		}
	}

	private async runSkillStep(
		record: ShellTaskRecord, step: ShellStepRecord, hint: Exclude<SolidifiedWrapperHint, { kind: "hint" }>, signal?: AbortSignal,
	) {
		if (hint.kind === "blocked") {
			step.attempts.push({ at: Date.now(), launched: false, terminal: "launch_failed" });
			step.status = "failed";
			step.skipReason = hint.text;
			return "failed" as const;
		}
		log.warn("[script] wrapper-redirected", { channel: "shell_task", skill: hint.skill });
		const result = await this.hooks.runSkill!(hint.skill, hint.args ?? [], signal);
		const attempt: ShellAttemptRecord = {
			at: Date.now(), launched: result.status !== "rejected", exitCode: result.exitCode,
			terminal: terminalFromScript(result), truncated: result.truncated,
		};
		if (result.status === "rejected" || result.status === "failed") {
			step.attempts.push(attempt);
			step.status = "failed";
			step.skipReason = result.status === "rejected" ? "固定入口授权或参数校验未通过" : "固定入口执行或验收失败";
			return "failed" as const;
		}
		return this.finishCommandAttempt(record, step, attempt, result.output);
	}

	private async runCommandStep(
		record: ShellTaskRecord,
		step: ShellStepRecord,
		signal?: AbortSignal,
	): Promise<"ok" | "failed" | "awaiting" | "timeout"> {
		const verdict = this.classify(step.content);
		if (record.kind === "mutation" && this.hooks.runSkill && verdict !== "reject-harddeny" && verdict !== "reject-sensitive") {
			const hint = commandWrapperHint(step.content, this.hooks.wrapperHint, this.platform(), this.hooks.guards);
			if (hint && hint.kind !== "hint") return this.runSkillStep(record, step, hint, signal);
		}
		if (verdict === "reject-harddeny" || verdict === "reject-sensitive" || verdict === "reject") {
			// R2：硬拒/敏感/元字符拒绝后禁止换工具、拆段或改写重试——终态并明示。
			// 无审批通道且非白名单（fail-closed 拒）时给出准确原因，不冒充安全拒绝。
			step.attempts.push({ at: Date.now(), launched: false, terminal: "launch_failed" });
			step.status = "failed";
			step.skipReason = verdict === "reject" && !this.hooks.gate
				? "无审批通道，非白名单命令拒绝执行（不静默放行）"
				: "门禁拒绝（硬拒/敏感/元字符），不可经审批放行，禁止换工具或拆段重试";
			return "failed";
		}
		const gate = this.hooks.gate;
		const launchOpts = { timeoutMs: this.hooks.timeoutMs, signal };
		if (verdict === "needs-approval") {
			if (!gate) {
				step.attempts.push({ at: Date.now(), launched: false, terminal: "launch_failed" });
				step.status = "failed";
				step.skipReason = "无审批通道，非白名单命令拒绝执行";
				return "failed";
			}
			const outcome = await gate.requestAndWaitCommand(step.content, `Shell 任务 ${record.id} 步骤 ${step.id}（目标：${record.goal.slice(0, 120)}）`, signal);
			if (outcome.status === "approved") {
				// gate 内部已按统一启动器执行：exitCode/terminal 来自结构化回执。
				const terminal = outcome.terminal === "timed_out" ? "timed_out"
					: outcome.terminal === "cancelled" ? "cancelled"
					: outcome.exitCode === 0 ? "executed" : "exec_failed";
				return this.finishCommandAttempt(record, step, {
					at: Date.now(), launched: outcome.exitCode !== undefined, exitCode: outcome.exitCode,
					terminal, approvalDecision: "approved",
				}, outcome.output);
			}
			if (outcome.status === "granted") {
				return this.launchAndFinish(record, step, launchOpts);
			}
			if (outcome.status === "fallback") {
				// 异步卡：等待期挂起；执行事实由审批回调结算（缺失退出码保留未知）。
				step.attempts.push({ at: Date.now(), launched: false, terminal: "unknown", approvalDecision: "fallback" });
				step.status = "awaiting_approval";
				return "awaiting";
			}
			const decision = outcome.status === "denied" ? "denied" : outcome.status === "expired" ? "expired" : "cancelled";
			step.attempts.push({ at: Date.now(), launched: false, terminal: "cancelled", approvalDecision: decision });
			step.status = "failed";
			step.skipReason = decision === "denied" ? "用户拒绝，未启动" : decision === "expired" ? "审批过期，未启动" : "已中止";
			settleOutcome(record, "存在未获批准的步骤，任务未继续。");
			return "failed";
		}
		return this.launchAndFinish(record, step, launchOpts);
	}

	private async launchAndFinish(
		record: ShellTaskRecord,
		step: ShellStepRecord,
		opts: { timeoutMs: number; signal?: AbortSignal },
	): Promise<"ok" | "failed" | "awaiting" | "timeout"> {
		const result = await this.launch(step.content, opts);
		return this.finishCommandAttempt(record, step, {
			at: Date.now(), launched: result.launched, exitCode: result.exitCode,
			terminal: terminalFromLaunch(result), durationMs: result.durationMs, truncated: result.output.length > 20_000,
		}, result.output);
	}

	private async finishCommandAttempt(
		record: ShellTaskRecord,
		step: ShellStepRecord,
		attempt: ShellAttemptRecord,
		output = "",
	): Promise<"ok" | "failed" | "awaiting" | "timeout"> {
		step.attempts.push(attempt);
		const executed = attempt.launched && typeof attempt.exitCode === "number";
		// 变更步的独立只读复核（R4）：验证命令过门禁 + 只读确认，输出喂给检查；验证被拒保留未验证项。
		if (step.verifyCommand && executed) {
			const verifyVerdict = this.classify(step.verifyCommand);
			if (verifyVerdict !== "run" || !matchesReadOnly(step.verifyCommand, this.platform())) {
				step.checkResult = "unverified";
				step.checkDetail = "验证命令未通过只读门禁，保留未验证项。";
				step.status = attempt.exitCode === 0 ? "done" : "failed";
				return attempt.exitCode === 0 ? "ok" : "failed";
			}
			const verify = await this.launch(step.verifyCommand, { timeoutMs: this.hooks.timeoutMs, signal: undefined });
			return this.evaluateAndFinish(record, step, attempt, verify.output, {
				exitCode: verify.exitCode, truncated: verify.output.length > 20_000, executed: verify.launched,
			});
		}
		return this.evaluateAndFinish(record, step, attempt, output, {
			exitCode: attempt.exitCode, truncated: attempt.truncated, executed,
		});
	}

	private evaluateAndFinish(
		record: ShellTaskRecord,
		step: ShellStepRecord,
		attempt: ShellAttemptRecord,
		output: string,
		facts: { exitCode?: number | null; truncated?: boolean; executed: boolean },
	): "ok" | "failed" | "awaiting" | "timeout" {
		if (step.check) {
			const evaluation = evaluateCheck(step.check, output, facts);
			step.checkResult = evaluation.result;
			step.checkDetail = evaluation.detail;
		}
		if (attempt.terminal === "cancelled" || attempt.terminal === "output_overflow") {
			step.status = "failed";
			settleOutcome(record, attempt.terminal === "cancelled"
				? "任务在执行中被取消。"
				: "输出超限被终止，关键字段可能缺失。");
			return "failed";
		}
		if (attempt.terminal === "timed_out") {
			step.status = "failed";
			return "timeout"; // 结算延迟到 dispatch（只读步有一次重试机会；相同故障再现即停止）
		}
		// 步骤成败：退出零即成功；非零退出是执行失败证据（结果判定：程序异常退出 → 执行失败）。
		// 已声明检查时检查优先：pass → done；fail → failed；unverified 跟随退出码（非零即失败）。
		if (step.check) {
			step.status = step.checkResult === "pass" || (step.checkResult === "unverified" && attempt.exitCode === 0) ? "done" : "failed";
		} else {
			step.status = facts.executed && attempt.exitCode === 0 ? "done" : "failed";
		}
		return step.status === "done" ? "ok" : "failed";
	}

	/** 脚本步：审批卡（异步）→ 宿主执行 → test 回调结算（事实经同一任务 ID 关联）。 */
	private async runScriptStep(record: ShellTaskRecord, step: ShellStepRecord, signal?: AbortSignal): Promise<"ok" | "failed" | "awaiting" | "timeout"> {
		const verdict = classifyScript(step.content, {
			sensitivePatterns: this.hooks.guards.sensitivePatterns,
			hardDeny: this.hooks.guards.hardDeny,
		});
		if (verdict !== "run") {
			step.attempts.push({ at: Date.now(), launched: false, terminal: "launch_failed" });
			step.status = "failed";
			step.skipReason = "脚本门禁拒绝（硬拒/敏感/超长），不可经审批放行";
			return "failed";
		}
		const hint = this.hooks.wrapperHint?.(step.content);
		if (hint && hint.kind !== "hint" && this.hooks.runSkill) return this.runSkillStep(record, step, hint, signal);
		const gate = this.hooks.gate;
		if (!gate) {
			step.attempts.push({ at: Date.now(), launched: false, terminal: "launch_failed" });
			step.status = "failed";
			step.skipReason = "无审批通道，脚本拒绝执行";
			return "failed";
		}
		step.attempts.push({ at: Date.now(), launched: false, terminal: "unknown" });
		step.status = "awaiting_approval";
		void gate.requestScriptTrial(step.content, async (result) => {
			// 幂等守卫（AC2：重复审批回调只结算一次）：已终态的任务忽略迟到回调，不再追加尝试。
			if (record.outcome) return `任务 ${record.id} 已结算（${OUTCOME_LABELS[record.outcome]}），重复回调忽略。`;
			// 审批通过并由宿主执行后回传：结构化退出码入账（AC3：修订未经新批准执行次数为零——本流程不自动修订）。
			const attempt: ShellAttemptRecord = {
				at: Date.now(), launched: result.status !== "rejected", exitCode: result.exitCode,
				terminal: terminalFromScript(result), truncated: result.truncated, approvalDecision: "approved",
			};
			step.attempts.push(attempt);
			if (result.status === "rejected") {
				step.status = "failed";
				step.skipReason = "执行前门禁复查拒绝";
			} else {
				const evaluation = step.check
					// else 分支 status 已排除 "rejected"（恒真收窄）——executed 取「未被取消」口径。
					// BRD-055 R1：验收只匹配进程输出（output ?? text 回退），宿主回执前缀不入判定。
					? evaluateCheck(step.check, result.output ?? result.text, { exitCode: result.exitCode, truncated: result.truncated, executed: result.status !== "cancelled" })
					: undefined;
				if (evaluation) { step.checkResult = evaluation.result; step.checkDetail = evaluation.detail; }
				step.status = result.status === "ok" && (!step.check || evaluation?.result !== "fail") ? "done" : "failed";
			}
			if (result.status === "timeout" || result.status === "cancelled") {
				settleOutcome(record, result.status === "timeout"
					? "脚本超时终止；已确认的变更见关键数值与步骤记录，待核对项以现场为准。"
					: "脚本执行被取消。");
			}
			if (!record.outcome) settleOutcome(record);
			this.store.save(record);
			const conclusion = renderShellConclusion(record);
			return `${conclusion}\n（任务 ${record.id} 已结算）`;
		}).catch((err: unknown) => {
			log.warn("[shell-task] script trial failed:", (err as Error).message);
			step.status = "failed";
			step.skipReason = "审批卡提交失败";
			if (!record.outcome) settleOutcome(record, "审批提交失败，任务未继续。");
			this.store.save(record);
		});
		return "awaiting";
	}
}

/* ------------------------------------------------------------------ */
/* 模型侧工具                                                            */
/* ------------------------------------------------------------------ */

/**
 * shell_task 工具（BRD-028）：模型提交结构化多步 Shell 任务（目标/类型/步骤/依赖/检查），
 * 宿主按依赖推进、按门禁执行、按检查验收，返回结论（R1 多步任务先明确目标与验收条件；
 * R4 检查执行前确定；R7 结论/关键数值/未完成项/下一步）。仅注入审批模式管理员单聊。
 */
export function createShellTaskTool(opts: { runner: ShellTaskRunner; chatKey: string }): ToolDefinition {
	const parameters = {
		type: "object",
		properties: {
			goal: { type: "string", description: "用户目标与验收口径（一句话，例如「根分区可用空间恢复到至少 2GiB」）" },
			kind: { type: "string", enum: ["diagnosis", "mutation"], description: "diagnosis=纯只读诊断（每步必须是内置只读命令，构造性零变更）；mutation=含变更步骤（逐条审批）" },
			steps: {
				type: "array",
				description: "按依赖顺序声明的步骤（1..8 条）；依赖只能指向更早声明的步骤",
				items: {
					type: "object",
					properties: {
						id: { type: "string", description: "步骤 ID（可选，默认 s1..sN；被 dependsOn 引用）" },
						command: { type: "string", description: "单命令（无 shell 元字符；白名单/只读命令直跑，其余需用户审批）" },
						script: { type: "string", description: classifierPlatform() === "windows"
							? "完整 shell 脚本（Windows 下请按 cmd/PowerShell 语法编写；需要用户审批；修改类脚本勿用 command 拆段绕过审批）"
							: "完整 bash 脚本（需要用户审批；修改类脚本勿用 command 拆段绕过审批）" },
						dependsOn: { type: "array", items: { type: "string" }, description: "先决步骤 ID（失败时本步自动跳过）" },
						check: {
							type: "object",
							description: "验收检查（执行前确定）：{kind:\"exit-zero\"} | {kind:\"output-contains\",text} | {kind:\"numeric-ge\",label,target,unit?} | {kind:\"numeric-le\",label,target,unit?}",
						},
						verifyCommand: { type: "string", description: "变更步的独立只读复核命令（同样过只读门禁；输出喂给 check）" },
					},
				},
			},
		},
		required: ["goal", "kind", "steps"],
		// SAFETY: 纯 JSON Schema 对象，SDK 工具适配器按原样校验参数。
	} as never;
	return {
		name: "shell_task",
		label: "Run shell task with verification",
		description: "Submit a structured multi-step shell task with a goal, dependency-ordered steps and pre-declared acceptance checks. Read-only diagnosis steps and authorized fixed skill calls run directly. Other mutation commands and scripts follow the approval policy. The host records every attempt (exit codes, termination reasons, checks) under a task ID and reports a conclusion — never claim success from output text alone.",
		promptGuidelines: [
			"简单查询直接用 run_whitelisted_command 的最小只读检查；诊断请求止于结论——后续变更必须有用户明确请求。",
			"多步任务用 shell_task：goal 写清目标与验收口径；步骤声明 dependsOn 与 check（变更步配 verifyCommand 只读复核）。诊断任务（kind=diagnosis）只接受内置只读命令。",
			"被审批拒绝、硬拒或敏感命中的请求禁止换工具、拆段或改写重试；有副作用的尝试失败或中断后先核对现场，未确认前不要重放写操作。",
			"步骤输出仅供你分析：回复用户只给关键摘要（结论、关键数值、异常），不要原样返回 JSON/Markdown 原文，也不要展示中间结果或临时文件。",
		],
		parameters,
		execute: async (_toolCallId: string, params: unknown, signal: AbortSignal | undefined) => {
			const submission = params as ShellTaskSubmission;
			try {
				const conclusion = await opts.runner.run(opts.chatKey, submission, signal ?? undefined);
				return { content: [{ type: "text" as const, text: conclusion }], details: undefined };
			} catch (err) {
				return { content: [{ type: "text" as const, text: `REJECTED: ${(err as Error).message}` }], details: undefined };
			}
		},
		// SAFETY: 工具对象为字面量（name/label/description/parameters/execute），结构与 SDK ToolDefinition 契约一致。
	} satisfies ToolDefinition;
}
