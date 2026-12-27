import type { CodingExecutionRunOptions } from "./coding-backend.ts";
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import type { AppConfig } from "../src/config/config.ts";
import { log } from "../src/infra/logger.ts";
import { redactText, scopeRefOf } from "../src/infra/redact.ts";
import { checkShellReady, decodeConsoleOutput, killTree, platformId, shellCommandSpec } from "../src/infra/platform.ts";
import { classifyScript } from "./script-shell.ts";
import { isReadOnlyCommand } from "./coding-exec.ts";
import { codingEnv } from "./coding-exec.ts";
import type { CodingBashGate } from "./pi-coding.ts";

/**
 * BRD-008 B（FR-2）：后台作业 process_manage（tools/job-process.ts，02 §4.2）。
 *
 * - submit：命令文本先过编码 bash 同一完整门禁链（classifyScript 敏感/硬拒 → 只读免审 →
 *   reviewer → 审批卡）；审批通过后才真正 spawn。审批绑定的是「启动该命令为后台作业」。
 * - spawnJobProcess：runProcess 同款 detached 进程组、超时/停止 SIGKILL、stdout/stderr 管道
 *   捕获 + 时间戳序列——但不等待退出（后台化）。
 * - 归属绑定：ownerScope = scopeRefOf(botId, subject, entry, chatKey, taskId)；poll/log/wait/
 *   write/stop/close 全部先验当前 scope 相等——他主体/他 Bot 统一安全回执（0 数据、不泄漏
 *   路径/命令摘要）。
 * - 并发：进程级活跃作业上限 maxActive（缺省 4）；第 5 个 submit 回并发上限回执。
 * - 输出：内存环形缓冲（ringBufferBytes，保留最近，丢弃计数可查）+ 全量流式落盘
 *   `<stateDir>/tmp/jobs/<jobId>.out`（0600）；close 时发布为授权产物，落盘失败回退纯截断。
 * - 终态：完成/超时/取消/停止先落定者胜（CAS）；迟到回调只做清理不覆盖；stop 后进程组
 *   必杀、执行槽数归 0；元数据内存保留 24h（惰性清理），进程句柄即时释放。
 * - 重启语义：作业是本进程子进程，进程退出即随之终止——重启后旧 jobId 统一无权回执。
 *   不支持跨主体 handoff（Q-7 冻结口径）。
 */

export type JobStatus = "running" | "succeeded" | "failed" | "stopped" | "timed_out" | "cancelled";

export interface JobRecord {
	jobId: string;
	ownerScope: string;
	workspaceRoot: string;
	backend: string;
	commandDigest: string;
	/** 仅供 owner 展示的脱敏命令摘要（≤80 字符）。 */
	commandDisplay: string;
	status: JobStatus;
	exitCode: number | null;
	startedAt: number;
	endedAt?: number;
	/** BRD-049 R4：最近一次输出/状态活动时刻（卡住检测基准；每 chunk 推进）。 */
	lastActivityAt: number;
	/** OP-4：submit 调用的 callId（审计映射：doctor --tool-audit <submitCallId> 可对账）。 */
	submitCallId?: string;
	droppedBytes: number;
	truncated: boolean;
	artifactId?: string;
	stdinOpen: boolean;
}

/** BRD-049 R2：作业终态信息（settle 时回调；chatKey 供推送目标解析，commandDisplay 已脱敏）。 */
export interface JobSettledInfo {
	jobId: string;
	status: JobStatus;
	exitCode: number | null;
	startedAt: number;
	endedAt: number;
	chatKey: string;
	commandDisplay: string;
}

/** BRD-049 R4：卡住检测行（无输出/无状态变化 ≥N 分钟的 running 作业）。 */
export interface StalledJob {
	jobId: string;
	chatKey: string;
	commandDisplay: string;
	startedAt: number;
	lastActivityAt: number;
}

export interface JobProcessOptions {
	config: Pick<AppConfig, "stateDir" | "jobsMaxActive" | "jobsTimeoutMs" | "jobsRingBufferBytes" | "jobsSpillEnabled" | "toolResultMaxChars">;
	/** 编码超时上限（缺省钳制 jobsTimeoutMs 之上不再放宽）。 */
	codingTimeoutMs: number;
	backend: { name?: string };
	review?: CodingBashGate["review"];
	requestApproval?: CodingBashGate["requestApproval"];
	now?: () => number;
	/** scopeRefOf 绑定（宿主注入：ownerScope 判定单源）。 */
	scopeRefOf: (parts: Array<string | undefined>) => string;
	/** 敏感目标子串（submit 门禁链第一步；命中即拒）。 */
	sensitivePatterns: string[];
	/** 硬拒清单（命中即拒，任何配置不可越过）。 */
	hardDeny: string[];
}

export interface SubmitInput {
	command: string;
	scope: { botId: string; subject: string; entry: string; chatKey: string; taskId?: string };
	workspaceRoot: string;
	backendName?: () => string;
	gate?: CodingBashGate;
	authorize?: () => boolean;
	signal?: AbortSignal;
	/** submit 经受管管道（OBSP-4：审计三事件）；缺省直跑仅测试用。 */
	invokeSubmit?: (input: { needsApproval: boolean; why?: string; execute: () => Promise<{ text: string; jobId?: string; error?: string }>; planArgs: Record<string, unknown> }) => Promise<{ callId?: string; status: string; reasonCode?: string; summary: string }>;
}

export const UNAUTHORIZED_JOB_REPLY = "作业不存在或无权访问。";

const META_RETENTION_MS = 24 * 60 * 60_000;
const LOG_PAGE_BYTES = 8192;
/** 溢出落盘上限（与产物存储预留额度同量级；超限停止追加并标 truncated）。 */
const OUT_FILE_MAX_BYTES = 64 * 1024 * 1024;

const registries = new WeakMap<AppConfig, JobRegistry>();

export function codingJobs(config: AppConfig): JobRegistry {
	const existing = registries.get(config);
	if (existing) return existing;
	const registry = new JobRegistry({
		config, codingTimeoutMs: config.codingTimeoutMs, backend: { name: "local" },
		scopeRefOf: (parts) => scopeRefOf(config.stateDir, parts),
		sensitivePatterns: config.sensitivePatterns, hardDeny: config.shellHardDeny,
	});
	registries.set(config, registry);
	return registry;
}

export function stopCodingJobs(config: AppConfig, chatKey?: string): number {
	return registries.get(config)?.stopChat(chatKey) ?? 0;
}

export function shutdownCodingJobs(config: AppConfig): void {
	registries.get(config)?.shutdown();
}

export function sweepCodingJobs(config: AppConfig): void {
	registries.get(config)?.stopUnauthorized();
}

export class JobRegistry {
	private closing = false;
	private readonly options: JobProcessOptions;
	/** BRD-049 R2：终态回调（settle 先落定者胜触发恰一次；宿主挂离线推送）。 */
	onTerminal?: (settled: JobSettledInfo) => void;
	onStarted?: (jobId: string, chatKey: string) => void;
	/** spawnJob 的 record 字面量需与此内部类型一致（child/outFd/drain/timer 以 undefined 起始后赋值）。 */
	private readonly jobs = new Map<string, JobRecord & {
		child?: ChildProcess;
		chatKey: string;
		authorize?: () => boolean;
		/** 环形缓冲（F28：预分配固定容量，零 per-chunk 全量 concat）；有效窗口 = [0, ringLen)。 */
		ringBuf: Buffer;
		ringLen: number;
		ringStart: number; // 环形缓冲丢弃后的全局起始偏移
		totalWritten: number;
		outPath: string;
		outFd?: number;
		outBytes: number;
		finalSettled: boolean;
		drain?: NodeJS.Timeout;
		timer?: NodeJS.Timeout;
		/** win32 临时批处理文件（POSIX 无）；settle 时删除。 */
		tempFile?: string;
		/** 启动前即失败的平台 shell 可读原因（checkShellReady/shellCommandSpec 失败）。 */
		failureReason?: string;
	}>();
	private readonly now: () => number;

	constructor(options: JobProcessOptions) {
		this.options = options;
		this.now = options.now ?? Date.now;
		try {
			fs.mkdirSync(path.join(options.config.stateDir, "tmp", "jobs"), { recursive: true, mode: 0o700 });
		} catch { /* 写入时再试 */ }
	}

	/** 活跃作业数（并发上限判据；惰性清理过期元数据）。 */
	get activeCount(): number {
		this.sweepExpired();
		let count = 0;
		for (const job of this.jobs.values()) if (job.status === "running") count += 1;
		return count;
	}

	/** 后端名（submit 的 ActionPlan.backend 记实际后端）。 */
	backendName(): string {
		return this.options.backend.name ?? "local";
	}

	private sweepExpired(): void {
		const cutoff = this.now() - META_RETENTION_MS;
		for (const [jobId, job] of this.jobs) {
			if (job.status !== "running" && (job.endedAt ?? 0) < cutoff) {
				this.jobs.delete(jobId);
			}
		}
	}

	ownerScopeOf(scope: SubmitInput["scope"], workspaceRoot: string): string {
		return this.options.scopeRefOf([scope.botId, scope.subject, scope.entry, scope.chatKey, scope.taskId, fs.realpathSync(workspaceRoot)]);
	}

	/**
	 * 提交后台作业：门禁链（敏感/硬拒 → 只读免审 → reviewer → 审批）在 spawn 之前；
	 * invokeSubmit 缺省时（测试注入）直接执行 execute。
	 */
	async submit(input: SubmitInput): Promise<{ ok: true; jobId: string; status: string; needsApproval?: boolean } | { ok: false; reason: string; reasonCode?: string }> {
		this.sweepExpired();
		const command = input.command.trim();
		if (command.includes("\0")) return { ok: false, reason: "命令包含无效字符。", reasonCode: "invalid_command" };
		const ownerScope = this.ownerScopeOf(input.scope, input.workspaceRoot);
		const backendName = input.backendName?.() ?? this.backendName();
		// 仅 local 后端支持后台作业；win32 本地作业经 cmd.exe 批处理执行（2026-12 起支持）。
		if (backendName !== "local") {
			return { ok: false, reason: `后端 ${backendName} 不支持后台作业，请使用前台编码工具。`, reasonCode: "backend_unsupported" };
		}
		const isAuthorized = () => !this.closing && !input.signal?.aborted && input.authorize?.() !== false;
		if (!isAuthorized()) return { ok: false, reason: "作业启动权限已失效。", reasonCode: "authorization_revoked" };
		const reviewCommand = input.gate?.review ?? this.options.review;
		const approvalAvailable = Boolean(input.gate?.requestApproval ?? this.options.requestApproval);
		// 1. 敏感/硬拒（任何配置不可越过；0 进程创建）。
		const gateVerdict = classifyScript(command, { sensitivePatterns: this.options.sensitivePatterns, hardDeny: this.options.hardDeny });
		if (gateVerdict !== "run") {
			return { ok: false, reason: gateVerdict === "reject-harddeny" ? "FORBIDDEN: 命令命中硬拒绝清单（系统级破坏命令），任何配置都不能放行。" : gateVerdict === "reject-sensitive" ? "DENIED: 命令命中敏感目标（密钥/凭据文件），拒绝执行。" : "REJECTED: 命令为空或超过长度上限。", reasonCode: gateVerdict };
		}
		if (this.activeCount >= this.options.config.jobsMaxActive) {
			return { ok: false, reason: `并发作业已达上限（${this.options.config.jobsMaxActive}）；当前活跃 ${this.activeCount} 个，请等待既有作业完成或 stop 后重试。`, reasonCode: "job_limit" };
		}
		// 2. 只读免审 / reviewer / 审批判定。
		let needsApproval = false;
		let why: string | undefined;
		if (!isReadOnlyCommand(command)) {
			if (reviewCommand) {
				const review = await reviewCommand(command);
				if (review.verdict === "deny") {
					return { ok: false, reason: `DENY: 自动审查拒绝该后台作业${review.reason ? `（${review.reason}）` : ""}。`, reasonCode: "reviewer_deny" };
				}
				if (review.verdict === "ask") {
					if (!approvalAvailable) {
						return { ok: false, reason: "DENIED: 该命令有副作用需人工确认，但当前无审批通道。", reasonCode: "approval_unavailable" };
					}
					needsApproval = true;
					why = review.reason;
				}
			} else if (approvalAvailable || input.backendName) {
				needsApproval = true;
			}
		}
		if (needsApproval && (!approvalAvailable || !input.invokeSubmit)) {
			return { ok: false, reason: "该后台作业需要人工确认，当前无可用审批通道。", reasonCode: "approval_unavailable" };
		}
		// 审批可能晚于原轮结束。启动时重查权限、后端、工作区和进程级并发槽。
		// F34（BRD-048）：jobId 结构化产出——execute 直接返回 `{ jobId }`（文案仅展示），
		// 闭包变量供 invokeSubmit 路径取回（受管管道会改写 receipt.summary，正则反解
		// 文案一改即静默「作业注册失败」，已退役）。
		let spawnedJobId: string | undefined;
		const execute = async (): Promise<{ text: string; jobId?: string; error?: string }> => {
			if (!isAuthorized() || this.ownerScopeOf(input.scope, input.workspaceRoot) !== ownerScope || (input.backendName && input.backendName() !== backendName)) {
				return { text: "", error: "作业权限、工作区或后端已变化。" };
			}
			if (this.activeCount >= this.options.config.jobsMaxActive) return { text: "", error: "并发作业已达上限。" };
			const spawned = this.spawnJob(command, input.workspaceRoot, ownerScope, backendName, input.scope.chatKey, input.authorize);
			const spawnedRecord = this.jobs.get(spawned.jobId);
			if (spawnedRecord?.status === "failed" && spawnedRecord.failureReason) {
				return { text: "", error: spawnedRecord.failureReason };
			}
			spawnedJobId = spawned.jobId;
			return { text: `作业 ${spawned.jobId} 已在后台启动（后端 ${backendName}）。用 process_manage op=poll/log/wait/stop/close 管理。`, jobId: spawned.jobId };
		};
		if (input.invokeSubmit) {
			const receipt = await input.invokeSubmit({ needsApproval, why, execute, planArgs: { commandDigest: digestOf(command), workspaceRoot: input.workspaceRoot } });
			if (receipt.status !== "succeeded") {
				return { ok: false, reason: receipt.reasonCode === "pending_approval" ? receipt.summary : `提交失败：${receipt.summary}`, reasonCode: receipt.reasonCode };
			}
			const job = spawnedJobId ? this.jobs.get(spawnedJobId) : undefined;
			if (job && receipt.callId) job.submitCallId = receipt.callId; // OP-4：审计映射补记
			return job ? { ok: true, jobId: job.jobId, status: job.status } : { ok: false, reason: "作业注册失败。" };
		}
		const result = await execute();
		if (result.error) return { ok: false, reason: result.error };
		if (!result.jobId) return { ok: false, reason: "作业注册失败。" };
		return { ok: true, jobId: result.jobId, status: "running" };
	}

	/** 执行已通过门禁的宿主验证。复用后台作业槽和进程组生命周期，验证调用等待终态。 */
	async runApprovedCheck(command: string, opts: CodingExecutionRunOptions, scope: { ownerScope: string; chatKey: string }): Promise<{ exitCode: number | null }> {
		opts.signal?.throwIfAborted();
		if (this.closing || this.activeCount >= this.options.config.jobsMaxActive) {
			throw Object.assign(new Error("后台验证作业槽不可用，请稍后重新验证"), { code: "EAGAIN" });
		}
		const { jobId, closed } = this.spawnJob(command, opts.cwd, scope.ownerScope, "local", scope.chatKey, undefined, opts);
		const record = this.jobs.get(jobId)!;
		const abort = () => this.stop(jobId, scope.ownerScope);
		opts.signal?.addEventListener("abort", abort, { once: true });
		if (opts.signal?.aborted) abort();
		try {
			await closed;
			if (record.status === "timed_out") throw new Error("编码命令超时。");
			if (record.status === "stopped" || opts.signal?.aborted) throw new Error("编码命令已取消。");
			return { exitCode: record.exitCode };
		} finally {
			opts.signal?.removeEventListener("abort", abort);
			this.jobs.delete(jobId);
		}
	}

	/** runProcess 同款语义的后台化 spawn：平台 shell 执行（POSIX bash -c；win32 cmd.exe 批处理）、detached 进程组、超时/停止 SIGKILL、输出捕获 + 流式落盘。 */
	private spawnJob(command: string, cwd: string, ownerScope: string, backendName: string, chatKey: string, authorize?: () => boolean, check?: CodingExecutionRunOptions): { jobId: string; closed: Promise<void> } {
		const jobId = `job_${randomUUID().slice(0, 8)}`;
		const outPath = path.join(this.options.config.stateDir, "tmp", "jobs", `${jobId}.out`);
		const record = {
			jobId,
			ownerScope, chatKey, authorize,
			workspaceRoot: cwd,
			backend: backendName,
			commandDigest: digestOf(command),
			commandDisplay: redactText(command).replaceAll(/\s+/g, " ").slice(0, 80),
			status: "running" as JobStatus,
			exitCode: null as number | null,
			startedAt: this.now(),
			lastActivityAt: this.now(),
			droppedBytes: 0,
			truncated: false,
			stdinOpen: true,
			ringBuf: Buffer.alloc(this.options.config.jobsRingBufferBytes),
			ringLen: 0,
			ringStart: 0,
			totalWritten: 0,
			outPath,
			outBytes: 0,
			finalSettled: false,
			internalCheck: Boolean(check),
			child: undefined as ChildProcess | undefined,
			outFd: undefined as number | undefined,
			drain: undefined as NodeJS.Timeout | undefined,
			timer: undefined as NodeJS.Timeout | undefined,
			tempFile: undefined as string | undefined,
			failureReason: undefined as string | undefined,
		};
		this.jobs.set(jobId, record);
		if (!check) {
			try { this.onStarted?.(jobId, chatKey); }
			catch { log.warn("[jobs] start history unavailable"); }
		}
		if (!check) {
			try {
				fs.mkdirSync(path.dirname(outPath), { recursive: true, mode: 0o700 });
				record.outFd = fs.openSync(outPath, "w", 0o600);
			} catch (err) {
				log.warn("[jobs] 输出落盘打开失败（回退环形缓冲）:", (err as Error).message);
			}
		}
		const timeoutMs = check?.timeoutMs ?? Math.min(this.options.config.jobsTimeoutMs, this.options.codingTimeoutMs);
		// 平台 shell 解析 + PATH 完整性校验（fail-closed：shell 不可用立即落定 failed，0 进程创建）。
		const ready = checkShellReady();
		if (!ready.ok) {
			record.failureReason = ready.reason;
			this.settle(record, "failed", null);
			return { jobId, closed: Promise.resolve() };
		}
		// 命令串经平台 shell 执行：POSIX bash --noprofile --norc -c（逐字节不变）；win32 写入临时
		// 批处理经 cmd.exe /d /s /c（静默 + 显式退出码）。cmd 批处理逐行读盘——tempFile 只能在 settle 后删除。
		let exec: ReturnType<typeof shellCommandSpec>;
		try {
			exec = shellCommandSpec(command, path.join(this.options.config.stateDir, "tmp", "jobs"));
		} catch (err) {
			record.failureReason = (err as Error).message;
			this.settle(record, "failed", null);
			return { jobId, closed: Promise.resolve() };
		}
		record.tempFile = exec.tempFile;
		const child = spawn(exec.spec.program, exec.spec.args, {
			cwd,
			env: codingEnv(cwd),
			detached: platformId() !== "win32",
			windowsHide: true,
			windowsVerbatimArguments: exec.spec.windowsVerbatimArguments,
			stdio: ["pipe", "pipe", "pipe"],
		});
		record.child = child;
		const terminateGroup = (): void => {
			if (!child.pid) return;
			killTree(child.pid);
		};
		const timer = setTimeout(() => {
			if (!record.finalSettled) {
				this.settle(record, "timed_out", null);
			}
			terminateGroup();
		}, timeoutMs);
		record.timer = timer;
		const appendChunk = (chunk: Buffer): void => {
			if (check) {
				check.onData?.(chunk);
				return;
			}
			// BRD-049 R4：输出即活动——每 chunk 推进卡住检测基准（「无输出/无状态变化」判定）。
			record.lastActivityAt = this.now();
			// 环形缓冲：保留最近 ringBufferBytes，丢弃计数可查。
			// F28（BRD-047）：预分配固定容量 + 写入偏移轮转，append 只搬运新 chunk 本身——
			// 旧实现每 chunk Buffer.concat([ring, chunk]) 全量拷贝，高频小 chunk 输出
			// （编译/进度类作业）O(事件数×容量)，Pi 单核跑满。不变量：ringStart + ringLen == totalWritten。
			const capacity = this.options.config.jobsRingBufferBytes;
			record.totalWritten += chunk.byteLength;
			if (chunk.byteLength >= capacity) {
				// 整块覆盖：仅保留 chunk 末尾 capacity 字节，原环有效内容全部计入丢弃。
				record.droppedBytes += record.ringLen + chunk.byteLength - capacity;
				chunk.subarray(chunk.byteLength - capacity).copy(record.ringBuf, 0);
				record.ringLen = capacity;
			} else if (record.ringLen + chunk.byteLength <= capacity) {
				// 未溢出：尾随追加（零丢弃）。
				chunk.copy(record.ringBuf, record.ringLen);
				record.ringLen += chunk.byteLength;
			} else {
				// 溢出：环内有效字节左移腾位后尾接 chunk（同缓冲 copy = memmove 语义）。
				const overflow = record.ringLen + chunk.byteLength - capacity;
				record.droppedBytes += overflow;
				record.ringBuf.copy(record.ringBuf, 0, overflow, record.ringLen);
				chunk.copy(record.ringBuf, record.ringLen - overflow);
				record.ringLen = capacity;
			}
			record.ringStart = record.totalWritten - record.ringLen;
			// 全量流式落盘（spill 关闭或超限时标 truncated）。
			if (record.outFd !== undefined && this.options.config.jobsSpillEnabled) {
				if (record.outBytes + chunk.byteLength > OUT_FILE_MAX_BYTES) {
					record.truncated = true;
					return;
				}
				try {
					fs.writeSync(record.outFd, chunk);
					record.outBytes += chunk.byteLength;
				} catch (err) {
					log.warn("[jobs] 输出落盘写入失败（回退纯截断）:", (err as Error).message);
					record.truncated = true;
				}
			}
		};
		child.stdout?.on("data", appendChunk);
		child.stderr?.on("data", appendChunk);
		child.stdin?.on("error", () => { record.stdinOpen = false; });
		child.once("exit", (code, signalName) => {
			// 先落定者胜；迟到退出回调只做清理不覆盖终态。
			if (!record.finalSettled) {
				if (signalName === "SIGKILL" && record.status === "running") {
					this.settle(record, "stopped", code);
				} else {
					this.settle(record, code === 0 ? "succeeded" : "failed", code);
				}
			}
			terminateGroup();
			record.drain = setTimeout(() => {
				child.stdout?.destroy();
				child.stderr?.destroy();
			}, 200);
		});
		child.once("error", (err) => {
			log.warn("[jobs] 作业进程错误:", jobId, err.message);
			if (!record.finalSettled) this.settle(record, "failed", null);
		});
		if (check) child.stdin?.end();
		const closed = new Promise<void>((resolve) => child.once("close", () => {
			if (record.drain) clearTimeout(record.drain);
			resolve();
		}));
		return { jobId, closed };
	}

	/** 唯一终态 CAS：finalSettled 先落定者胜；释放进程句柄与输出 fd（槽数归 0）。 */
	private settle(record: { finalSettled: boolean; status: JobStatus; internalCheck?: boolean } & JobRecord & { child?: ChildProcess; chatKey: string; outFd?: number; drain?: NodeJS.Timeout; timer?: NodeJS.Timeout; tempFile?: string; failureReason?: string }, status: JobStatus, exitCode: number | null): void {
		if (record.finalSettled) return;
		record.finalSettled = true;
		record.status = status;
		record.exitCode = exitCode;
		record.endedAt = this.now();
		record.lastActivityAt = record.endedAt;
		record.stdinOpen = false;
		// BRD-049 R2：终态回调（先落定者胜 CAS 保证恰一次；runApprovedCheck 宿主内部验证作业跳过，
		// 不污染 task-history 与 [job] 离线推送）。
		if (!record.internalCheck) {
			try {
				this.onTerminal?.({
					jobId: record.jobId,
					status,
					exitCode,
					startedAt: record.startedAt,
					endedAt: record.endedAt,
					chatKey: record.chatKey,
					commandDisplay: record.commandDisplay,
				});
			} catch (err) {
				log.warn("[jobs] terminal callback failed:", (err as Error).message);
			}
		}
		if (record.timer) clearTimeout(record.timer);
		if (record.drain) clearTimeout(record.drain);
		record.child = undefined;
		// win32 临时批处理文件：settle 后才删除（cmd 批处理逐行读盘；先落定者胜 CAS 保证只删一次）。
		if (record.tempFile) {
			try { fs.rmSync(record.tempFile, { force: true }); } catch { /* 尽力清理（进程句柄未完全释放等） */ }
			record.tempFile = undefined;
		}
		if (record.outFd !== undefined) {
			try { fs.closeSync(record.outFd); } catch { /* 已关闭 */ }
			record.outFd = undefined;
		}
	}

	/** 归属校验：ownerScope 不相等 → 统一安全回执（0 数据）。 */
	private authorize(jobId: string, ownerScope: string): { record: JobRecord & { ringBuf: Buffer; ringLen: number; ringStart: number; totalWritten: number; outPath: string; outFd?: number; outBytes: number; finalSettled: boolean; child?: ChildProcess; drain?: NodeJS.Timeout; chatKey: string; commandDisplay: string; tempFile?: string; failureReason?: string } } | { error: string } {
		this.sweepExpired();
		const record = this.jobs.get(jobId);
		if (!record || record.ownerScope !== ownerScope) return { error: UNAUTHORIZED_JOB_REPLY };
		return { record };
	}

	/** BRD-049 R4：作业是否仍在 running（提醒标记回收用；不存在的作业返回 false）。 */
	isRunning(jobId: string): boolean {
		const record = this.jobs.get(jobId);
		return Boolean(record && record.status === "running" && !record.finalSettled);
	}

	/** BRD-049 R4：作业最近活动时刻（提醒标记复位判定；不存在的作业返回 0）。 */
	lastActivityAtOf(jobId: string): number {
		return this.jobs.get(jobId)?.lastActivityAt ?? 0;
	}

	/**
	 * BRD-049 R4：卡住检测——running 作业「无输出/无状态变化 ≥quietMs」列出（不自动终止；
	 * 宿主 sweeper 据此推提醒卡，同任务一次、恢复活动即复位）。只读现读，零副作用。
	 */
	stalledJobs(quietMs: number, now: number = this.now()): StalledJob[] {
		const out: StalledJob[] = [];
		for (const record of this.jobs.values()) {
			if (record.status !== "running" || record.finalSettled) continue;
			if (now - record.lastActivityAt >= quietMs) {
				out.push({
					jobId: record.jobId,
					chatKey: record.chatKey,
					commandDisplay: record.commandDisplay,
					startedAt: record.startedAt,
					lastActivityAt: record.lastActivityAt,
				});
			}
		}
		return out;
	}

	status(jobId: string, ownerScope: string): string {
		const verdict = this.authorize(jobId, ownerScope);
		if ("error" in verdict) return verdict.error;
		const job = verdict.record;
		const elapsed = Math.round(((job.endedAt ?? this.now()) - job.startedAt) / 1000);
		return [
			`作业 ${job.jobId}：${job.status}${job.exitCode !== null ? `（exit ${job.exitCode}）` : ""}${job.failureReason ? `（${job.failureReason}）` : ""}`,
			`运行 ${elapsed}s · 后端 ${job.backend}`,
			`输出 ${job.totalWritten} 字节${job.droppedBytes > 0 ? `（环形丢弃 ${job.droppedBytes}）` : ""}${job.truncated ? " · 落盘已截断" : ""}`,
			job.artifactId ? `产物 ${job.artifactId}` : "",
			job.status === "running" ? "用 op=log 分页读取输出、op=stop 终止。" : "",
		].filter(Boolean).join("\n");
	}

	list(ownerScope: string): string {
		this.sweepExpired();
		const mine = [...this.jobs.values()].filter((job) => job.ownerScope === ownerScope);
		if (!mine.length) return "名下没有作业。";
		return mine.map((job) => {
			const elapsed = Math.round(((job.endedAt ?? this.now()) - job.startedAt) / 1000);
			return `- ${job.jobId} · ${job.status}${job.exitCode !== null ? ` exit=${job.exitCode}` : ""} · ${elapsed}s · ${job.commandDisplay || job.commandDigest.slice(0, 12)}${job.submitCallId ? ` · submit=${job.submitCallId.slice(0, 8)}…` : ""}`;
		}).join("\n");
	}

	/** log 分页：优先 .out 文件（完整），落盘不可用时回退环形缓冲；≤8KiB/页，码点边界收尾。 */
	log(jobId: string, ownerScope: string, cursor?: string): { text: string; nextCursor?: string } | { error: string } {
		const verdict = this.authorize(jobId, ownerScope);
		if ("error" in verdict) return { error: verdict.error };
		const job = verdict.record;
		const offset = Math.max(0, Number(cursor ?? 0) || 0);
		if (job.outFd === undefined && fs.existsSync(job.outPath) && this.options.config.jobsSpillEnabled) {
			try {
				const fd = fs.openSync(job.outPath, "r");
				try {
					const size = fs.fstatSync(fd).size;
					if (offset >= size) return { text: job.totalWritten > offset ? "（游标位置超出已落盘范围）" : "（无更多输出）" };
					const buffer = Buffer.alloc(Math.min(LOG_PAGE_BYTES, size - offset));
					fs.readSync(fd, buffer, 0, buffer.byteLength, offset);
					return this.page(job, offset, buffer);
				} finally {
					fs.closeSync(fd);
				}
			} catch {
				// 落盘不可用 → 环形缓冲回退
			}
		}
		// 环形缓冲窗口：仅保留最近 ringBufferBytes（有效字节 [0, ringLen)，分页收口在窗口内）。
		const availableFrom = Math.max(job.ringStart, offset);
		if (availableFrom >= job.totalWritten) return { text: "（无更多输出）" };
		const relative = availableFrom - job.ringStart;
		const chunk = job.ringBuf.subarray(relative, Math.min(relative + LOG_PAGE_BYTES, job.ringLen));
		if (!chunk.byteLength) return { text: job.droppedBytes > 0 ? `（最早 ${job.droppedBytes} 字节已按环形策略丢弃，输出仅保留最近 ${this.options.config.jobsRingBufferBytes} 字节）` : "（无更多输出）" };
		return this.page(job, availableFrom, chunk);
	}

	private page(job: { totalWritten: number }, offset: number, chunk: Buffer): { text: string; nextCursor?: string } {
		let text = decodeConsoleOutput(chunk);
		// UTF-8 码点边界收尾：截掉不完整的多字节序列尾部。
		while (text.length && /[\u0080-\u00BF]$/.test(text)) text = text.slice(0, -1);
		const next = offset + chunk.byteLength;
		return {
			text: `${text}${next < job.totalWritten ? `\n…（继续读取：op=log cursor=${next}）` : "\n（已到末尾）"}`,
			...(next < job.totalWritten ? { nextCursor: String(next) } : {}),
		};
	}

	/** wait：至多 waitMs（≤60s）；返回终态或仍在运行。 */
	async wait(jobId: string, ownerScope: string, waitMs: number): Promise<string> {
		const verdict = this.authorize(jobId, ownerScope);
		if ("error" in verdict) return verdict.error;
		const budget = Math.min(Math.max(0, waitMs), 60_000);
		const deadline = this.now() + budget;
		const record = verdict.record;
		while (record.status === "running" && this.now() < deadline) {
			await new Promise((resolve) => setTimeout(resolve, Math.min(200, deadline - this.now())));
		}
		return record.status === "running" ? `作业 ${jobId} 仍在运行（等待 ${Math.round(budget / 1000)}s 后返回）。` : this.status(jobId, ownerScope);
	}

	write(jobId: string, ownerScope: string, stdin: string): string {
		const verdict = this.authorize(jobId, ownerScope);
		if ("error" in verdict) return verdict.error;
		const record = verdict.record;
		if (record.status !== "running" || !record.stdinOpen || !record.child?.stdin) return `作业 ${jobId} 已${record.status}，无法写入输入。`;
		const payload = Buffer.from(stdin, "utf8");
		if (payload.byteLength > 8192) return "单次输入超过 8KiB 上限。";
		try {
			record.child.stdin.write(payload);
			return `已写入 ${payload.byteLength} 字节到作业 ${jobId} 的 stdin。`;
		} catch {
			record.stdinOpen = false;
			return `写入失败（stdin 管道已关闭）：作业 ${jobId}。`;
		}
	}

	stop(jobId: string, ownerScope: string): string {
		const verdict = this.authorize(jobId, ownerScope);
		if ("error" in verdict) return verdict.error;
		const record = verdict.record;
		if (record.status !== "running") return `作业 ${jobId} 已${record.status}。`;
		if (record.child?.pid) killTree(record.child.pid);
		this.settle(record, "stopped", null);
		return `作业 ${jobId} 已停止（SIGKILL 进程组）；执行槽已释放。`;
	}

	stopChat(chatKey?: string): number {
		let stopped = 0;
		for (const job of this.jobs.values()) {
			if (job.status !== "running" || (chatKey !== undefined && chatKey !== job.chatKey)) continue;
			this.stop(job.jobId, job.ownerScope);
			stopped++;
		}
		return stopped;
	}

	stopUnauthorized(): void {
		for (const job of this.jobs.values()) {
			if (job.status !== "running" || !job.authorize) continue;
			let allowed = false;
			try { allowed = job.authorize(); } catch { /* 权限无法校验时停止 */ }
			if (!allowed) this.stop(job.jobId, job.ownerScope);
		}
	}

	shutdown(): void {
		this.closing = true;
		this.stopChat();
	}

	close(jobId: string, ownerScope: string, publish: (content: Buffer, ref: string) => string | undefined): string {
		const verdict = this.authorize(jobId, ownerScope);
		if ("error" in verdict) return verdict.error;
		const record = verdict.record;
		if (record.status === "running") return `作业 ${jobId} 仍在运行；请先 stop 或 wait。`;
		if (record.artifactId) return `作业 ${jobId} 已关闭（产物 ${record.artifactId}）。`;
		let content: Buffer;
		try {
			content = fs.readFileSync(record.outPath);
		} catch {
			content = record.ringBuf.subarray(0, record.ringLen);
		}
		if (!content.byteLength) {
			this.jobs.delete(jobId);
			return `作业 ${jobId} 已关闭（无输出留存）。`;
		}
		const artifactId = publish(content, jobId);
		if (artifactId) {
			record.artifactId = artifactId;
			try { fs.rmSync(record.outPath, { force: true }); } catch { /* 尽力清理 */ }
			return `作业 ${jobId} 输出已发布为授权产物 ${artifactId}（3 天 TTL；用 tool_result_read 分页读取）。`;
		}
		// 发布失败：保留 .out（落盘失败回退语义，不阻塞）。
		return `作业 ${jobId} 输出留存于 ${record.outPath}${record.truncated ? "（已截断）" : ""}；产物发布失败，可稍后重试 close。`;
	}
}

/** 命令摘要（作业元数据用；与审批绑定 digest 同构但独立作用域）。 */
function digestOf(command: string): string {
	// 轻量摘要：仅用于 list 展示与去重，非安全边界（安全判定走门禁链原文）。
	return `${command.length.toString(36)}-${hashOf(command)}`;
}

function hashOf(command: string): string {
	// 与 tool-invocation digestOf 区分（此处无 HMAC 需求，快速摘要即可）。
	return createHash("sha256").update(command).digest("hex").slice(0, 16);
}
