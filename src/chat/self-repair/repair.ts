import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { AppConfig } from "../../config/config.ts";
import { sanitizeId } from "../../config/config.ts";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { log } from "../../infra/logger.ts";
import { ICON } from "../ui.ts";
import type { BotCommand, CommandContext } from "../commands.ts";
import type { ChatRouter } from "../router.ts";
import type { ApprovalGate } from "../approval.ts";
import type { CodingBashGate } from "../../../tools/pi-coding.ts";
import { runPiCodingAgent } from "../coding-agent.ts";
import type { PiCodingAgentDeps } from "../coding-agent.ts";
import { runExternalCoding } from "../../../tools/external-coding.ts";
import { worktreeWorkspace } from "../../infra/workspaces.ts";
import { recordDiagnostic, redactText } from "../../infra/diagnostics.ts";
import { writeJsonAtomic } from "../../config/config-files.ts";
import {
	hostExec, createWorktree, diffNameStatus, diskFreeMb, headCommit,
	nodeModulesSymlink, removeWorktree, pruneAutofixBranches,
	GIT_TIMEOUT_MS,
} from "../../ops/self-repair-git.ts";
import type { HostRun } from "../../ops/self-repair-git.ts";
import {
	fingerprintOf, GovernanceStore, IssueStore, readTransaction, resolveProject,
	selfRepairPath, writeTransaction, archiveTransaction, transactionPath,
	type Issue, type ResolvedProject,
} from "../../ops/self-repair-store.ts";
import {
	installExternal, installSelfBinary, installSelfSource, rollbackToBaseline,
	cleanupRepairWorkspace, splitCommand,
} from "../../ops/self-repair-install.ts";
import { redlineScan, runGateChecks, redlineExcerpts, touchesDependencyManifest, type GateReport, type GateStep, type RedlineResult } from "./gate.ts";
import { issueCard, type SelfReflection } from "./reflection.ts";
import { NPM_TIMEOUT_MS } from "../../ops/self-repair-git.ts";

/**
 * BRD-012 R3/R4/R7：受控修复流水线编排器（闸门 1 = /reflect fix 命令本身，
 * 闸门 2 = 安装重启审阅卡）。宿主当调度器：worktree、门禁、红线、快照、重启、回滚
 * 全部宿主确定性代码；模型只在 analyze/fix 两个受限阶段经 pi_code_agent 干活。
 */

const MAX_REPAIRS_KEPT = 10;
const MIN_DISK_MB = 200;
const GATE_RETRIES = 2;

export type RepairStatus =
	| "analyzing" | "fixing" | "gating" | "pending-approval"
	| "installing" | "delivered" | "failed" | "cancelled";

export interface RepairRecord {
	id: string;
	issueId?: string;
	/** 直接描述问题发起（无 Issue）时的原文。 */
	description?: string;
	chatKey: string;
	owner: string;
	project: string;
	repoDir: string;
	worktreeDir: string;
	branch: string;
	baseCommit: string;
	status: RepairStatus;
	gateSteps?: GateStep[];
	redlineHighRisk?: string[];
	targetTestFiles?: string[];
	patchOnly: boolean;
	spentMs: number;
	budgetMs: number;
	createdAt: number;
	updatedAt: number;
	reason?: string;
}

export type RepairPhaseRunner = (
	stage: "analyze" | "fix" | "fix-retry",
	ctx: {
		record: RepairRecord; project: ResolvedProject;
		plan?: string; failureExcerpt?: string; signal: AbortSignal;
	},
) => Promise<{ text: string; failed?: boolean; stopped?: boolean }>;

export interface SelfRepairDeps {
	config: AppConfig;
	runtime: { modelRuntime: ModelRuntime; model: unknown };
	approvalGate: ApprovalGate;
	getRouter: () => ChatRouter;
	/** 管理员推送（serve 实现 admin-broadcast 解析）。 */
	push: (chatKey: string, text: string) => Promise<void> | void;
	/** 受控重启（serve 的 opsDeps.restart 闭包）。 */
	restart: () => void;
	/** 通道健康（重启后验收用；离线模式返回固定文案）。 */
	platformHealth?: () => string;
	bashGateFor?: (chatKey: string, fromUserid: string) => CodingBashGate | undefined;
	/** 活跃编码工作单存在时拒绝启动修复（Pi 2GB 构建互斥）。 */
	codingBusy?: () => boolean;
	/** 测试注入。 */
	runPhase?: RepairPhaseRunner;
	run?: HostRun;
	issues?: IssueStore;
	governance?: GovernanceStore;
	reflection?: SelfReflection;
	now?: () => number;
}

export class SelfRepairManager {
	private readonly deps: SelfRepairDeps;
	private readonly config: AppConfig;
	private readonly run: HostRun;
	private readonly issues: IssueStore;
	private readonly governance: GovernanceStore;
	private readonly records = new Map<string, RepairRecord>();
	private readonly aborts = new Map<string, AbortController>();
	private readonly inflight = new Set<Promise<void>>();
	private starting = false;

	constructor(deps: SelfRepairDeps) {
		this.deps = deps;
		this.config = deps.config;
		this.run = deps.run ?? hostExec;
		this.issues = deps.issues ?? new IssueStore(this.config.stateDir, deps.now);
		this.governance = deps.governance ?? new GovernanceStore(this.config.stateDir, deps.now);
		this.recoverInterrupted();
	}

	private push(chatKey: string, text: string): Promise<void> {
		return Promise.resolve(this.deps.push(chatKey, text)).catch((err) => {
			log.warn("[self-repair] 推送失败:", (err as Error).message);
		});
	}

	/* ---------------- 持久化 ---------------- */

	private repairFile(id: string): string {
		return selfRepairPath(this.config.stateDir, "repairs", `${id}.json`);
	}

	private save(record: RepairRecord): void {
		record.updatedAt = this.deps.now?.() ?? Date.now();
		try {
			fs.mkdirSync(path.dirname(this.repairFile(record.id)), { recursive: true, mode: 0o700 });
			writeJsonAtomic(this.repairFile(record.id), record);
		} catch (err) {
			log.warn("[self-repair] 记录持久化失败:", (err as Error).message);
		}
	}

	private loadRecord(id: string): RepairRecord | undefined {
		try {
			const raw = JSON.parse(fs.readFileSync(this.repairFile(id), "utf8")) as RepairRecord;
			if (raw && raw.id === id) return raw;
		} catch { /* 忽略 */ }
		return undefined;
	}

	private listRecords(): RepairRecord[] {
		const dir = selfRepairPath(this.config.stateDir, "repairs");
		let files: string[];
		try { files = fs.readdirSync(dir).filter((f) => f.endsWith(".json")); } catch { return []; }
		const out: RepairRecord[] = [];
		for (const f of files) {
			try { out.push(JSON.parse(fs.readFileSync(path.join(dir, f), "utf8")) as RepairRecord); } catch { /* 忽略 */ }
		}
		return out.sort((a, b) => b.createdAt - a.createdAt).slice(0, MAX_REPAIRS_KEPT);
	}

	/** 启动时收尾：重启前的在途修复标记失败（worktree 保留供人工检查）。 */
	private recoverInterrupted(): void {
		for (const r of this.listRecords()) {
			if (r.status === "analyzing" || r.status === "fixing" || r.status === "gating" || r.status === "pending-approval") {
				r.status = "failed";
				r.reason = "服务重启导致修复中断（worktree 与分支已保留）";
				this.save(r);
				if (r.issueId) this.issues.markStatus(r.issueId, "open");
			}
		}
	}

	/* ---------------- /reflect 命令 ---------------- */

	command(): BotCommand {
		return {
			matches: (text) => /^\/reflect(?:\s|$)/.test(text.trim()),
			barrier: true,
			execute: async (ctx, text) => this.handleCommand(ctx, text),
		};
	}

	private async handleCommand(ctx: CommandContext, text: string): Promise<string> {
		if (ctx.isGroup) return `${ICON.deny} /reflect 仅在单聊可用。`;
		if (ctx.trust !== "admin" && ctx.trust !== "operator") {
			return `${ICON.deny} 自我反思与修复仅管理员可用。发送「配对」可申请管理员。`;
		}
		const arg = text.trim().slice("/reflect".length).trim();
		const sub = arg.split(/\s+/).filter(Boolean)[0]?.toLowerCase() ?? "";
		const body = arg.slice(sub.length).trim();
		switch (sub) {
			case "": case "list": return this.renderIssues();
			case "show": {
				const issue = this.issues.get(body.split(/\s+/)[0] ?? "");
				return issue ? issueCard(issue) : `${ICON.warn} 未找到 Issue：${body}`;
			}
			case "now": {
				if (!this.deps.reflection) return `${ICON.warn} 反思引擎未启用（MINIPIBOT_SELF_REPAIR=1 开启）。`;
				return `${ICON.info} 正在聚合证据反思（约 1–2 分钟）…\n` + await this.deps.reflection.runNow();
			}
			case "report": {
				if (!body) return `${ICON.info} 用法：/reflect report <问题描述>`;
				recordDiagnostic(this.config, { kind: "user-report", chatKey: ctx.key, summary: body.slice(0, 500) });
				await this.deps.reflection?.runNow().catch(() => undefined);
				return `${ICON.ok} 已记录你的问题上报并触发一次反思；若归因为代码缺陷将生成 Issue。`;
			}
			case "dismiss": {
				const id = body.split(/\s+/)[0] ?? "";
				if (!id) return `${ICON.info} 用法：/reflect dismiss <issueId>`;
				return `${ICON.ok} ${this.issues.dismiss(id, this.config.selfRepair.cooldownDays * 86_400_000)}`;
			}
			case "fix": return this.startRepair(ctx, body);
			case "cancel": return this.cancelRepair(ctx.key, body);
			case "status": return this.statusDetail();
			case "rollback": return this.manualRollback(ctx, body);
			case "resume": return `${ICON.ok} ${this.governance.resume()}`;
			default:
				return [
					`${ICON.info} 自我反思与修复用法：`,
					"/reflect — 缺陷 Issue 列表",
					"/reflect now — 立即聚合证据反思",
					"/reflect report <描述> — 上报问题并触发反思",
					"/reflect show <id> — Issue 详情",
					"/reflect dismiss <id> — 忽略（进入冷却期）",
					"/reflect fix <id> [--project <name>] — 发起受控修复（默认项目 self）",
					"/reflect fix --project <name> <问题描述> — 直接定向修复",
					"/reflect status — 修复流水线状态",
					"/reflect cancel <repairId> — 中止在途修复",
					"/reflect rollback [repairId] — 人工回滚最近发布",
					"/reflect resume — 解冻流水线",
				].join("\n");
		}
	}

	private renderIssues(): string {
		const issues = this.issues.list();
		if (!issues.length) return `${ICON.ok} 当前无缺陷 Issue。/reflect report <描述> 可手动上报。`;
		const lines = [`${ICON.info} 缺陷 Issue（新→旧，最多 ${issues.length} 条）：`];
		for (const it of issues.slice(0, 10)) {
			const cooling = it.cooldownUntil && it.cooldownUntil > (this.deps.now?.() ?? Date.now()) ? "（冷却中）" : "";
			lines.push(`- [${it.status}] ${it.id}（${it.severity}）${it.title}${cooling}`);
		}
		lines.push("/reflect show <id> 查看详情；/reflect fix <id> 发起修复。");
		return lines.join("\n");
	}

	statusLine(): string {
		const tx = readTransactionSafe(this.config.stateDir);
		const state = this.governance.snapshot();
		if (state.paused) return `冻结（${state.pauseReason ?? "连续回滚"}）——/reflect resume 解冻`;
		const active = [...this.records.values()].find((r) => r.status !== "failed" && r.status !== "cancelled" && r.status !== "delivered");
		const parts: string[] = [];
		if (tx) parts.push(`事务 ${tx.repairId}=${tx.phase}`);
		if (active) parts.push(`修复 ${active.id}=${active.status}`);
		const daily = state.dailyCount;
		const today = new Date(this.deps.now?.() ?? Date.now());
		const day = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, "0")}-${String(today.getDate()).padStart(2, "0")}`;
		if (daily.day === day && daily.count > 0) parts.push(`今日发布 ${daily.count}/${this.config.selfRepair.dailyQuota}`);
		return parts.length ? parts.join("；") : "空闲";
	}

	private statusDetail(): string {
		const records = this.listRecords().slice(0, 5);
		const lines = [
			`${ICON.info} 自修流水线状态：`,
			`- 流水线：${this.statusLine()}`,
			`- 连续回滚：${this.governance.snapshot().consecutiveRollbacks}（≥2 自动冻结）`,
		];
		for (const r of records) lines.push(`- ${r.id} [${r.status}] ${r.project}${r.reason ? `：${r.reason.slice(0, 80)}` : ""}`);
		if (!records.length) lines.push("- 暂无修复记录。");
		return lines.join("\n");
	}

	/* ---------------- 闸门 1：发起修复 ---------------- */

	private async startRepair(ctx: CommandContext, body: string): Promise<string> {
		if (this.starting || this.activeRecord()) {
			return `${ICON.warn} 已有修复在途（/reflect status 查看）；完成或 /reflect cancel 后再发起新修复。`;
		}
		// 解析 --project 与目标（issueId 或问题描述）
		const projectHint = /--project\s+(\S+)/.exec(body)?.[1];
		const rest = body.replace(/--project\s+\S+\s*/g, "").trim();
		if (!rest) return `${ICON.info} 用法：/reflect fix <issueId> [--project <name>]\n或直接描述：/reflect fix --project <name> <问题描述>`;
		let projectName = projectHint ?? "self";
		let issue: Issue | undefined;
		let description: string | undefined;
		const maybeIssue = this.issues.get(rest.split(/\s+/)[0]);
		if (maybeIssue) {
			issue = maybeIssue;
			if (!projectHint && issue.suggestedProject && issue.suggestedProject !== "self") projectName = issue.suggestedProject;
		} else {
			description = rest;
		}
		let project: ResolvedProject;
		try {
			project = resolveProject(this.config, projectName);
		} catch (err) {
			return `${ICON.warn} ${(err as Error).message}`;
		}
		// 治理护栏（R7）：冻结 / 每日配额 / 指纹次数
		const fingerprint = issue?.fingerprint ?? fingerprintOf(description ?? rest);
		if (issue && this.issues.isCoolingDown(issue.fingerprint) && !projectHint) {
			return `${ICON.warn} 该 Issue 在冷却期内（重复修复被拦截）；确需修复请 /reflect fix ${issue.id} --project ${projectName} 显式指定。`;
		}
		const gateCheck = this.governance.canStartRepair(fingerprint, {
			dailyQuota: this.config.selfRepair.dailyQuota,
			maxPerFingerprint: this.config.selfRepair.maxPerFingerprint,
		});
		if (!gateCheck.ok) return `${ICON.deny} ${gateCheck.reason}`;
		if (this.deps.codingBusy?.()) {
			return `${ICON.warn} 当前有活跃编码工作单，Pi 内存不足以并行构建；请稍后再试。`;
		}
		try {
			if (diskFreeMb(this.config.stateDir) < MIN_DISK_MB) {
				return `${ICON.warn} 磁盘可用空间不足 ${MIN_DISK_MB} MiB，拒绝启动自修；请先清理。`;
			}
		} catch { /* statfs 不可用时跳过预检 */ }
		if (!(await isRepoClean(this.run, project.repoDir))) {
			return `${ICON.deny} 目标仓库存在未提交改动（${project.repoDir}）；自动修复要求干净基线（防覆盖人工现场）。请先提交或暂存。`;
		}
		// 建修复记录 + worktree
		const now = this.deps.now?.() ?? Date.now();
		const repairId = `rep-${createShortId()}`;
		const baseCommit = await headCommit(this.run, project.repoDir);
		const branch = `autofix/${issue?.id ?? "adhoc"}-${repairId.slice(-4)}`;
		const worktreeDir = selfRepairPath(this.config.stateDir, "tmp", repairId);
		try {
			await createWorktree(this.run, { repoDir: project.repoDir, worktreeDir, branch, baseCommit });
		} catch (err) {
			return `${ICON.warn} worktree 创建失败：${(err as Error).message}`;
		}
		nodeModulesSymlink(worktreeDir, project.repoDir);
		const record: RepairRecord = {
			id: repairId,
			issueId: issue?.id,
			description,
			chatKey: ctx.key,
			owner: ctx.fromUserid ?? "",
			project: project.name,
			repoDir: project.repoDir,
			worktreeDir,
			branch,
			baseCommit,
			status: "analyzing",
			patchOnly: project.applyMode === "patch-only",
			spentMs: 0,
			budgetMs: this.config.selfRepair.timeoutMs,
			createdAt: now,
			updatedAt: now,
		};
		this.records.set(repairId, record);
		this.save(record);
		if (issue) this.issues.markStatus(issue.id, "fixing", { lastRepairId: repairId });
		this.governance.recordRepairStarted(fingerprint, repairId);
		const ack = [
			`${ICON.ok} 已启动受控修复 ${repairId}`,
			`- 项目：${project.name}${project.isSelf ? `（${project.deployMode === "binary" ? "二进制" : "源码"}部署）` : ""}`,
			`- 分支：${branch}（worktree 隔离，主目录零影响）`,
			`- 预算：${Math.round(record.budgetMs / 1000)}s（分析→修复→门禁，${GATE_RETRIES} 次自修重试）`,
			record.patchOnly ? "- patch-only 模式：只交付分支与补丁，不自动安装。" : "- 通过门禁后将推送变更审阅卡，显式 /approve 才会安装重启。",
			"随时 /reflect cancel " + repairId + " 或 /stop 中止。",
		].join("\n");
		void this.orchestrate(record, project).catch((err) => log.error("[self-repair] 编排异常:", err));
		return ack;
	}

	private activeRecord(): RepairRecord | undefined {
		return [...this.records.values()].find((r) =>
			r.status === "analyzing" || r.status === "fixing" || r.status === "gating" || r.status === "pending-approval");
	}

	/* ---------------- 三段式编排 ---------------- */

	private async orchestrate(record: RepairRecord, project: ResolvedProject): Promise<void> {
		const startedAt = this.deps.now?.() ?? Date.now();
		const abort = new AbortController();
		this.aborts.set(record.id, abort);
		const runOrchestrated = (async () => {
			try {
				await this.push(record.chatKey, `${ICON.agent} 修复 ${record.id} 开始：阶段 1/3 根因定位与方案（只读）`);
				// 阶段 1：只读分析
				const analysis = await this.runStage(record, project, "analyze", abort.signal, {});
				if (this.consumeStop(record, analysis)) return;
				if (analysis.failed) return this.failRepair(record, `根因分析失败：${analysis.text.slice(0, 200)}`);
				if (!(await this.ensureWorktreeClean(record))) return;
				const plan = analysis.text.slice(0, 4000);
				record.status = "fixing";
				this.save(record);
				await this.push(record.chatKey, `${ICON.agent} 阶段 2/3 代码修复与回归测试\n\n根因结论：${summarize(analysis.text, 300)}`);
				// 阶段 2：修复 + 回归测试
				const fix = await this.runStage(record, project, "fix", abort.signal, { plan });
				if (this.consumeStop(record, fix)) return;
				if (fix.failed) return this.failRepair(record, `代码修复失败：${fix.text.slice(0, 200)}`);
				const changed = await diffNameStatus(this.run, record.worktreeDir, record.baseCommit).catch(() => []);
				if (!changed.length) return this.failRepair(record, "修复阶段未产生任何代码变更");
				// 阶段 3：宿主门禁（≤2 次自修重试）
				const gate = await this.runGateLoop(record, project, abort);
				if (!gate) return; // 失败/中止已在 runGateLoop 内收尾
				record.gateSteps = gate.steps;
				record.targetTestFiles = await this.collectTargetTestFiles(record);
				// 红线扫描（R3.3）
				const redline = await redlineScan({ config: this.config, run: this.run }, { project, repoDir: record.worktreeDir, fromCommit: record.baseCommit });
				if (redline.blocked) {
					return this.failRepair(record, `红线拦截：触碰受保护/越界文件 ${redline.blockedFiles.slice(0, 5).join(", ")}（worktree 保留，主仓库零影响）`);
				}
				record.redlineHighRisk = redline.highRisk;
				record.status = record.patchOnly ? "delivered" : "pending-approval";
				this.save(record);
				if (record.patchOnly) {
					await this.deliverPatch(record, project, gate);
					return;
				}
				// 闸门 2：变更审阅卡
				await this.requestRelease(record, project, gate, redline);
			} catch (err) {
				if ((err as Error).name === "AbortError" || abort.signal.aborted) {
					this.cancelLocal(record, "编排被中止");
					return;
				}
				log.error("[self-repair] 编排失败:", err);
				this.failRepair(record, `编排异常：${summarize(String((err as Error).message ?? err), 200)}`);
			} finally {
				record.spentMs += (this.deps.now?.() ?? Date.now()) - startedAt;
				this.save(record);
				this.aborts.delete(record.id);
			}
		})();
		const tracked = runOrchestrated.finally(() => { this.inflight.delete(tracked); });
		this.inflight.add(tracked);
		await tracked;
	}

	private async runStage(
		record: RepairRecord, project: ResolvedProject,
		stage: "analyze" | "fix" | "fix-retry", signal: AbortSignal,
		extra: { plan?: string; failureExcerpt?: string },
	): Promise<{ text: string; failed?: boolean; stopped?: boolean }> {
		const runner = this.deps.runPhase ?? ((s, rctx) => this.defaultRunPhase(s, rctx));
		return runner(stage, { record, project, ...extra, signal });
	}

	/** 默认阶段执行：pi_code_agent 委派（或外部引擎 R8.3）。 */
	private async defaultRunPhase(
		stage: "analyze" | "fix" | "fix-retry",
		ctx: { record: RepairRecord; project: ResolvedProject; plan?: string; failureExcerpt?: string; signal: AbortSignal },
	): Promise<{ text: string; failed?: boolean; stopped?: boolean }> {
		const task = stagePrompt(stage, ctx.record, ctx.project, ctx.plan, ctx.failureExcerpt);
		const remaining = ctx.record.budgetMs - ctx.record.spentMs;
		if (remaining <= 0) return { text: "自修总预算耗尽", failed: true };
		if (ctx.project.repairEngine && ctx.project.repairEngine !== "pi") {
			try {
				const text = await runExternalCoding(this.config, ctx.record.worktreeDir, ctx.project.repairEngine, task);
				return { text };
			} catch (err) {
				return { text: (err as Error).message, failed: true };
			}
		}
		const deps: PiCodingAgentDeps = {
			config: this.config,
			runtime: this.deps.runtime as never,
			workspace: worktreeWorkspace(ctx.record.worktreeDir, this.config.stateDir),
			bashGate: this.deps.bashGateFor?.(ctx.record.chatKey, ctx.record.owner),
		};
		const text = await runPiCodingAgent(deps, task, {
			signal: ctx.signal,
			timeoutMs: Math.min(remaining, this.config.codingTimeoutMs),
		});
		if (text.includes("编码任务已停止")) return { text, stopped: true };
		if (/编码任务超时|编码任务未返回有效结果/.test(text)) return { text, failed: true };
		return { text };
	}

	/** 门禁循环：失败 → 脱敏摘录回喂修复 → 重试 ≤2。 */
	private async runGateLoop(record: RepairRecord, project: ResolvedProject, abort: AbortController): Promise<GateReport | null> {
		record.status = "gating";
		this.save(record);
		await this.push(record.chatKey, `${ICON.search} 阶段 3/3 安装前验证门禁（build + test，宿主执行）`);
		let report = await runGateChecks({ config: this.config, run: this.run }, { project, cwd: record.worktreeDir });
		let retries = 0;
		while (!report.passed && retries < GATE_RETRIES) {
			if (abort.signal.aborted) { this.cancelLocal(record, "用户中止"); return null; }
			retries += 1;
			await this.push(record.chatKey, `${ICON.warn} 门禁失败（第 ${retries}/${GATE_RETRIES} 次自修重试）：\n${summarize(report.failureExcerpt ?? "", 600)}`);
			record.status = "fixing";
			this.save(record);
			const retry = await this.runStage(record, project, "fix-retry", abort.signal, { failureExcerpt: report.failureExcerpt });
			if (this.consumeStop(record, retry)) return null;
			if (retry.failed) return this.failRepairReturnNull(record, `重试修复失败：${retry.text.slice(0, 200)}`);
			record.status = "gating";
			this.save(record);
			report = await runGateChecks({ config: this.config, run: this.run }, { project, cwd: record.worktreeDir });
		}
		if (!report.passed) {
			return this.failRepairReturnNull(record, `门禁持续失败（已重试 ${GATE_RETRIES} 次），不进入安装。失败摘要：${summarize(report.failureExcerpt ?? "", 400)}`);
		}
		return report;
	}

	private async ensureWorktreeClean(record: RepairRecord): Promise<boolean> {
		const changed = await diffNameStatus(this.run, record.worktreeDir, record.baseCommit).catch(() => [{ file: "x" }]);
		if (changed.length) {
			await this.failRepair(record, "只读分析阶段产生了代码改动（违反只读约束），已终止");
			return false;
		}
		return true;
	}

	private async collectTargetTestFiles(record: RepairRecord): Promise<string[]> {
		const files = await diffNameStatus(this.run, record.worktreeDir, record.baseCommit).catch(() => []);
		return files.map((f) => f.file).filter((f) => f.startsWith("test/")).slice(0, 8);
	}

	/** 终态收尾：失败 → Issue 回 open + 冷却 + 清理 + 推送。 */
	private async failRepair(record: RepairRecord, reason: string): Promise<void> {
		record.status = "failed";
		record.reason = reason;
		this.save(record);
		if (record.issueId) {
			this.issues.markStatus(record.issueId, "open", { cooldownUntil: (this.deps.now?.() ?? Date.now()) + this.config.selfRepair.cooldownDays * 86_400_000 });
		}
		await cleanupRepairWorkspace({ config: this.config, run: this.run }, this.toTx(record), false);
		await this.push(record.chatKey, `${ICON.error} 修复 ${record.id} 失败：${reason}\n分支 ${record.branch} 已保留供人工介入。`);
	}

	private failRepairReturnNull(record: RepairRecord, reason: string): null {
		void this.failRepair(record, reason);
		return null;
	}

	private cancelLocal(record: RepairRecord, reason: string): void {
		record.status = "cancelled";
		record.reason = reason;
		this.save(record);
		if (record.issueId) this.issues.markStatus(record.issueId, "open");
	}

	private consumeStop(record: RepairRecord, result: { text: string; stopped?: boolean }): boolean {
		if (result.stopped) {
			this.cancelLocal(record, "用户 /stop 中止");
			void this.push(record.chatKey, `${ICON.stop} 修复 ${record.id} 已中止（worktree 保留）。`);
			return true;
		}
		return false;
	}

	/* ---------------- 闸门 2：审阅卡与发布 ---------------- */

	private async requestRelease(record: RepairRecord, project: ResolvedProject, gate: GateReport, redline: RedlineResult): Promise<void> {
		const toCommit = await headCommit(this.run, record.worktreeDir);
		const stat = await diffStatSafe(this.run, record.worktreeDir, record.baseCommit);
		const excerpt = redline.highRisk.length
			? await redlineExcerpts(this.run, record.worktreeDir, record.baseCommit, redline.highRisk)
			: "";
		const card = [
			`${ICON.warn} 自修发布审阅（${record.id}）`,
			record.issueId ? `Issue：${record.issueId} ${this.issues.get(record.issueId)?.title ?? ""}` : `问题：${summarize(record.description ?? "", 120)}`,
			`项目：${project.name}${project.isSelf ? `（${project.deployMode === "binary" ? "二进制" : "源码"}）` : ""}`,
			`基线：${record.baseCommit.slice(0, 10)} → ${toCommit.slice(0, 10)}（分支 ${record.branch}）`,
			`diff --stat：\n\`\`\`\n${stat}\n\`\`\``,
			record.redlineHighRisk?.length ? `⚠️ 高风险触碰：${record.redlineHighRisk.join("、")}${touchesDependencyManifest(redline.files) ? "（含依赖清单变更）" : ""}\n\`\`\`diff\n${excerpt}\n\`\`\`` : "",
			`门禁：${gate.steps.map((s) => `${s.ok ? "✅" : "❌"}${s.cmd}(${Math.round(s.durationMs / 1000)}s)`).join(" → ")}${reportNoTests(gate)}`,
			record.patchOnly ? "patch-only 模式" : `批准后将：${installPlan(project)}\n回滚基线：${record.baseCommit.slice(0, 10)}（失败自动回滚）`,
			"回复 /approve 批准安装发布，/deny 取消（一次性审批；超时自动取消不安装）。",
		].filter(Boolean).join("\n");
		const meta = { chatKey: record.chatKey, fromUserid: record.owner, isGroup: false };
		const reply = await this.deps.approvalGate.request(meta, record.id, {
			kind: "task",
			why: `自修发布审阅（${record.id}）`,
			card,
			ttlMs: this.config.selfRepair.reviewTtlMs,
		});
		await this.push(record.chatKey, reply === null
			? `${ICON.ok} 审阅卡已批准（作用域放行），开始安装…`
			: `${ICON.info} 变更审阅卡已直推，请在企微查看并 /approve 或 /deny。`);
		if (reply === null) void this.executeTask(record.id).catch((err) => log.error("[self-repair] 发布执行失败:", err));
	}

	/** ApprovalGate executeTask 回调（/approve 命中 rep- 前缀时由 serve 分发进来）。 */
	async executeTask(repairId: string): Promise<string> {
		const record = this.records.get(repairId) ?? this.loadRecord(repairId);
		if (!record) return `未找到修复 ${repairId}。`;
		if (record.status !== "pending-approval") return `修复 ${repairId} 当前状态 ${record.status}，不可安装。`;
		record.status = "installing";
		this.save(record);
		let project: ResolvedProject;
		try {
			project = resolveProject(this.config, record.project);
		} catch (err) {
			return this.releaseFailed(record, (err as Error).message);
		}
		if (record.patchOnly) return this.deliverPatch(record, project, { passed: true, steps: record.gateSteps ?? [] });
		if (!record.patchOnly && this.deps.codingBusy?.()) {
			return this.releaseFailed(record, "存在活跃编码工作单，安装阶段需独占构建资源；请稍后重新发起。");
		}
		// 持久化事务单（破坏性动作之前）
		const tx = this.toTx(record);
		tx.phase = "installing";
		writeTransaction(this.config.stateDir, tx);
		let installed: typeof tx;
		try {
			if (project.isSelf && project.deployMode === "binary") installed = await installSelfBinary({ config: this.config, run: this.run }, tx);
			else if (project.isSelf) installed = await installSelfSource({ config: this.config, run: this.run }, tx);
			else installed = await installExternal({ config: this.config, run: this.run }, tx, project);
		} catch (err) {
			return this.releaseFailed(record, `安装异常：${(err as Error).message.slice(0, 200)}`);
		}
		if (installed.phase === "failed") {
			await this.afterFailedInstall(record, installed);
			return `${ICON.error} 安装失败：${installed.rollbackReason ?? "未知原因"}（已恢复基线，未重启）`;
		}
		if (!project.isSelf) {
			// 外部项目：verifyCmd 验收（无自重启）
			const verified = await this.verifyExternal(record, project);
			this.finishInstallBookkeeping(record, installed, verified.ok);
			await cleanupRepairWorkspace({ config: this.config, run: this.run }, installed, true);
			void pruneAutofixBranches(this.run, record.repoDir, 10).catch(() => undefined);
			return verified.ok
				? `${ICON.ok} 外部项目 ${project.name} 已安装并通过验收。${verified.detail}`
				: `${ICON.error} 外部项目 ${project.name} 安装后验收失败：${verified.detail}（已回滚基线）`;
		}
		// self：进入受控重启
		const bootTimeoutMs = this.config.selfRepair.bootTimeoutS * 1000;
		writeTransaction(this.config.stateDir, { ...installed, phase: "restarting", verifyDeadline: (this.deps.now?.() ?? Date.now()) + bootTimeoutMs });
		await this.push(record.chatKey, `${ICON.ok} 安装完成（${installed.fromCommit.slice(0, 10)} → ${installed.toCommit?.slice(0, 10)}），即将重启并自动验收（看门狗窗口 ${this.config.selfRepair.bootTimeoutS}s，失败自动回滚）。`);
		this.deps.restart();
		return `${ICON.ok} 重启指令已发出。`;
	}

	private releaseFailed(record: RepairRecord, reason: string): string {
		record.status = "failed";
		record.reason = reason;
		this.save(record);
		if (record.issueId) this.issues.markStatus(record.issueId, "open");
		return `${ICON.error} ${reason}`;
	}

	private async afterFailedInstall(record: RepairRecord, tx: { phase: string; rollbackReason?: string; repairId: string }): Promise<void> {
		record.status = "failed";
		record.reason = tx.rollbackReason;
		this.save(record);
		if (record.issueId) this.issues.markStatus(record.issueId, "open");
		await this.push(record.chatKey, `${ICON.error} 自修 ${record.id} 安装失败：${tx.rollbackReason ?? ""}`);
	}

	private async verifyExternal(record: RepairRecord, project: ResolvedProject): Promise<{ ok: boolean; detail: string }> {
		if (!project.verifyCmd) return { ok: true, detail: "（未配置 verifyCmd，跳过自动验收）" };
		const argv = splitCommand(project.verifyCmd);
		try {
			await this.run(argv[0], argv.slice(1), this.config.selfRepair.verifyTimeoutS * 1000, record.repoDir);
			return { ok: true, detail: `验收命令 ${project.verifyCmd} 通过。` };
		} catch (err) {
			// 验收失败 → 回滚（rollbackCmd 优先，否则恢复 fromCommit）
			await rollbackToBaseline({ config: this.config, run: this.run }, { repairId: record.id, reason: `外部项目验收失败：${summarize(String((err as Error).message), 120)}` });
			this.governance.recordRollback("外部项目验收失败");
			return { ok: false, detail: summarize(String((err as Error).message), 200) };
		}
	}

	private finishInstallBookkeeping(record: RepairRecord, tx: { phase: string; repairId: string; issueId?: string }, ok: boolean): void {
		if (ok && record.issueId) this.issues.markStatus(record.issueId, "verified");
		else if (record.issueId) this.issues.markStatus(record.issueId, "rolled-back");
	}

	/* ---------------- R8 patch-only 交付 ---------------- */

	private async deliverPatch(record: RepairRecord, project: ResolvedProject, gate: GateReport): Promise<string> {
		const patchDir = selfRepairPath(this.config.stateDir, "patches");
		fs.mkdirSync(patchDir, { recursive: true, mode: 0o700 });
		const patchFile = path.join(patchDir, `${record.id}.patch`);
		try {
			const { stdout } = await this.run("git", ["diff", record.baseCommit], GIT_TIMEOUT_MS, record.worktreeDir);
			fs.writeFileSync(patchFile, stdout, { mode: 0o600 });
		} catch (err) {
			return `${ICON.warn} 补丁导出失败：${(err as Error).message}（分支 ${record.branch} 已保留）`;
		}
		if (record.issueId) this.issues.markStatus(record.issueId, "pending-release");
		await this.push(record.chatKey, [
			`${ICON.ok} patch-only 修复完成（${record.id}）`,
			`分支：${record.branch}｜补丁：${patchFile}`,
			`门禁：${(gate.steps ?? record.gateSteps ?? []).map((s) => `${s.ok ? "✅" : "❌"}${s.cmd}`).join(" → ")}`,
			"未自动合入主分支；请人工评审后自行合并或推送。",
		].join("\n"));
		return `${ICON.ok} 补丁已交付：${patchFile}`;
	}

	/* ---------------- 重启后验收（R6 第二道防线） ---------------- */

	/** 新进程就绪后由 serve 调用：写握手 → 异步验收（不阻塞聊天主循环）。 */
	beginVerify(tx: { repairId: string; toCommit?: string }): void {
		const current = readTransactionSafe(this.config.stateDir);
		if (!current || current.repairId !== tx.repairId || current.phase !== "restarting") return;
		writeTransaction(this.config.stateDir, {
			...current,
			phase: "verifying",
			verifyBudgetMs: this.config.selfRepair.verifyTimeoutS * 1000,
			verifyDeadline: (this.deps.now?.() ?? Date.now()) + this.config.selfRepair.verifyTimeoutS * 1000,
		});
		const task = (async () => {
			const outcome = await this.runVerifySuite(current);
			if (outcome.ok) await this.finalizeVerified(current);
			else await this.finalizeRollback(current, outcome.detail);
		})().catch((err) => log.error("[self-repair] 验收异常:", err));
		const tracked = task.finally(() => { this.inflight.delete(tracked); });
		this.inflight.add(tracked);
	}

	private async runVerifySuite(tx: { verifyDeadline?: number; targetTestFiles?: string[]; repoDir: string }): Promise<{ ok: boolean; detail: string }> {
		const details: string[] = [];
		// 1) doctor 核心项（model-probe 以现有运行时替身，避免 Pi 上二次建运行时）
		const { runDoctor } = await import("../../ops/doctor.ts");
		const checks = await runDoctor(this.config, { ctx: { modelProbe: async (cfg) => ({ provider: this.config.modelProvider, id: this.config.modelId }) } }).catch(() => []);
		const errors = checks.filter((c) => c.status === "error");
		details.push(`doctor：${checks.length} 项（${errors.length} 个 error）`);
		if (errors.length) {
			return { ok: false, detail: `${details.join("；")}｜error：${errors.map((c) => `${c.label} ${c.detail}`.slice(0, 120)).join("；")}` };
		}
		// 2) 通道健康
		const health = this.deps.platformHealth?.() ?? "离线模式";
		details.push(`通道：${health}`);
		if (/fatal|失败/.test(health)) return { ok: false, detail: details.join("；") };
		// 3) 定向回归（重启后不跑全量——安装前门禁已跑过；D6 轻量验收）
		const files = tx.targetTestFiles ?? [];
		if (files.length) {
			try {
				await this.run("node", ["--experimental-strip-types", "--test", "--test-concurrency=2", ...files], this.config.selfRepair.verifyTimeoutS * 1000, tx.repoDir);
				details.push(`定向回归：${files.length} 个测试文件通过`);
			} catch (err) {
				const e = err as Error & { stderr?: string };
				return { ok: false, detail: `${details.join("；")}｜定向回归失败：${redactText(`${e.stderr ?? e.message}`.slice(-1500), this.config.sensitivePatterns)}` };
			}
		} else {
			details.push("定向回归：本次修复未涉及测试文件，跳过");
		}
		return { ok: true, detail: details.join("；") };
	}

	private async finalizeVerified(tx: { repairId: string; issueId?: string; fromCommit?: string; toCommit?: string; branch: string; worktreeDir: string; repoDir: string; chatKey: string; project: string }): Promise<void> {
		const current = readTransactionSafe(this.config.stateDir);
		if (!current || current.repairId !== tx.repairId) return;
		this.governance.recordVerified();
		archiveTransaction(this.config.stateDir, { ...current, phase: "verified" });
		if (tx.issueId) this.issues.markStatus(tx.issueId, "verified");
		await cleanupRepairWorkspace({ config: this.config, run: this.run }, { ...current, phase: "verified" }, true);
		void pruneAutofixBranches(this.run, tx.repoDir, 10).catch(() => undefined);
		const record = this.records.get(tx.repairId);
		if (record) { record.status = "delivered"; this.save(record); }
		const report = [
			`${ICON.ok} 自修 ${tx.repairId} 验收通过，新版本已生效`,
			`版本：${tx.fromCommit?.slice(0, 10)} → ${tx.toCommit?.slice(0, 10)}（项目 ${tx.project}）`,
		];
		// 账本
		const { logEvolution } = await import("../evolution.ts");
		logEvolution(this.config, "self-repair-verified", `自修 ${tx.repairId} 发布并验收通过（${tx.project}）`);
		await this.push(tx.chatKey, report.join("\n"));
		try { this.deps.getRouter().note(tx.chatKey, `【系统通知】自修 ${tx.repairId} 已发布并验收通过：${tx.fromCommit?.slice(0, 10)} → ${tx.toCommit?.slice(0, 10)}。如用户询问服务更新，可如实告知。`); } catch { /* router 未就绪 */ }
	}

	private async finalizeRollback(tx: { repairId: string; issueId?: string; chatKey: string }, detail: string): Promise<void> {
		await rollbackToBaseline({ config: this.config, run: this.run }, { repairId: tx.repairId, reason: `验收失败：${summarize(detail, 200)}`, restart: () => this.deps.restart() });
	}

	/** 启动 pickup（serve 启动序调用）。 */
	async handlePickup(pickup: { kind: string; tx: { repairId: string; issueId?: string; chatKey: string; rollbackReason?: string; branch: string; fromCommit?: string; toCommit?: string; project: string; phase: string } }): Promise<void> {
		if (pickup.kind === "resume-verify") {
			this.beginVerify(pickup.tx);
			return;
		}
		if (pickup.kind === "stale-verifying") {
			log.warn("[self-repair] 上次验收中断，本进程接手:", pickup.tx.repairId);
			this.beginVerify({ ...pickup.tx, phase: "restarting" } as never);
			return;
		}
		if (pickup.kind === "finish-rollback") {
			await rollbackToBaseline({ config: this.config, run: this.run }, { repairId: pickup.tx.repairId, reason: pickup.tx.rollbackReason ?? "回滚中断恢复", restart: () => this.deps.restart() });
			return;
		}
		if (pickup.kind === "rolled-back-alarm") {
			const tx = pickup.tx;
			this.governance.recordRollback(tx.rollbackReason ?? "启动失败自动回滚");
			const { logEvolution } = await import("../evolution.ts");
			logEvolution(this.config, "self-repair-rolled-back", `自修 ${tx.repairId} 自动回滚：${tx.rollbackReason ?? "启动失败"}`);
			if (tx.issueId) this.issues.markStatus(tx.issueId, "rolled-back");
			const frozen = this.governance.snapshot().paused;
			await this.push(tx.chatKey, [
				`${ICON.error} 自修 ${tx.repairId} 已自动回滚（防变砖护栏）`,
				`原因：${tx.rollbackReason ?? "启动失败/验收超时"}`,
				`已恢复：${tx.fromCommit?.slice(0, 10) ?? "上一健康版本"}；分支 ${tx.branch} 保留供排查`,
				frozen ? `⚠️ 连续回滚，流水线已冻结——/reflect resume 解冻` : "",
			].filter(Boolean).join("\n"));
			archiveTransaction(this.config.stateDir, tx as never);
		}
	}

	/** 60s sweeper：每日反思 + 验收超时看护。 */
	async tick(): Promise<void> {
		try {
			await this.deps.reflection?.maybeRun();
		} catch { /* 反思失败不影响 sweeper */ }
		const tx = readTransactionSafe(this.config.stateDir);
		if (tx && (tx.phase === "verifying" || tx.phase === "restarting")) {
			const deadline = tx.verifyDeadline ?? 0;
			if (deadline && (this.deps.now?.() ?? Date.now()) > deadline + 120_000) {
				// 进程内验收挂死兜底：超出验收窗口 2 分钟仍未终态 → 回滚重启
				await this.finalizeRollback(tx, "验收超时（进程内看护）");
			}
		}
	}

	/* ---------------- 取消 / 停止 / 审批联动 ---------------- */

	private async cancelRepair(chatKey: string, repairId: string): Promise<string> {
		const record = repairId ? (this.records.get(repairId) ?? this.loadRecord(repairId)) : this.activeRecord();
		if (!record || record.chatKey !== chatKey) return `${ICON.warn} 未找到可取消的在途修复。`;
		this.aborts.get(record.id)?.abort();
		if (record.status === "pending-approval") {
			this.cancelLocal(record, "管理员取消");
			await this.push(record.chatKey, `${ICON.stop} 修复 ${record.id} 已取消（审阅卡作废，worktree 保留）。`);
		}
		return `${ICON.ok} 已请求中止 ${record.id}。`;
	}

	/** /stop 联动：中止该会话在途修复。 */
	stop(chatKey: string): boolean {
		const record = [...this.records.values()].find((r) => r.chatKey === chatKey && (r.status === "analyzing" || r.status === "fixing" || r.status === "gating"));
		if (!record) return false;
		this.aborts.get(record.id)?.abort();
		return true;
	}

	/** ApprovalGate onOutcome 联动：审阅卡被拒/超时/替换 → 修复转取消。 */
	handleApprovalOutcome(event: { chatKey: string; kind: string; command: string; pendingKind?: string }): void {
		if (event.kind === "executed") return;
		const record = this.records.get(event.command);
		if (!record || record.status !== "pending-approval") return;
		this.cancelLocal(record, `审阅卡${event.kind === "denied" ? "被拒绝" : event.kind === "expired" ? "超时" : "被替换"}`);
		void this.push(record.chatKey, `${ICON.info} 自修 ${record.id} 未获批准（${event.kind}），不安装不重启；分支 ${record.branch} 保留，可 /reflect fix 重新发起。`);
	}

	private async manualRollback(ctx: CommandContext, repairId: string): Promise<string> {
		const target = repairId || this.governance.snapshot().lastRepairId;
		const tx = await rollbackToBaseline({ config: this.config, run: this.run }, {
			repairId: target,
			reason: `管理员 /reflect rollback`,
			restart: () => this.deps.restart(),
		});
		if (!tx) return `${ICON.warn} 未找到可回滚的发布记录${target ? `（${target}）` : ""}。`;
		const { logEvolution } = await import("../evolution.ts");
		logEvolution(this.config, "self-repair-manual-rollback", `人工回滚 ${tx.repairId}（${tx.project}）`);
		await this.push(ctx.key, `${ICON.ok} 人工回滚已执行（${tx.repairId}）：恢复 ${tx.fromCommit?.slice(0, 10) ?? "备份版本"}，即将重启验证。`);
		return `${ICON.ok} 回滚完成，服务重启中。`;
	}

	async close(): Promise<void> {
		for (const abort of this.aborts.values()) abort.abort();
		await Promise.allSettled([...this.inflight]);
	}

	/* ---------------- 杂项 ---------------- */

	private toTx(record: RepairRecord): import("../../ops/self-repair-store.ts").RepairTransaction {
		return {
			repairId: record.id,
			issueId: record.issueId,
			project: record.project,
			repoDir: record.repoDir,
			branch: record.branch,
			worktreeDir: record.worktreeDir,
			fromCommit: record.baseCommit,
			chatKey: record.chatKey,
			owner: record.owner,
			phase: "installing",
			targetTestFiles: record.targetTestFiles,
			patchOnly: record.patchOnly,
			startedAt: record.createdAt,
			updatedAt: record.updatedAt,
		};
	}
}

/* ---------------- 辅助 ---------------- */

function createShortId(): string {
	return randomUUID().replaceAll("-", "").slice(0, 6);
}

function summarize(text: string, max: number): string {
	const t = text.replaceAll("\n", " ").trim();
	return t.length > max ? `${t.slice(0, max)}…` : t;
}


function readTransactionSafe(stateDir: string): ReturnType<typeof readTransaction> {
	try { return readTransaction(stateDir); } catch { return undefined; }
}

function isRepoClean(run: HostRun, repoDir: string): Promise<boolean> {
	return run("git", ["status", "--porcelain"], GIT_TIMEOUT_MS, repoDir)
		.then((r) => r.stdout.trim() === "")
		.catch(() => false);
}

async function diffStatSafe(run: HostRun, cwd: string, from: string): Promise<string> {
	try {
		const r = await run("git", ["diff", "--stat", from], GIT_TIMEOUT_MS, cwd);
		return r.stdout.slice(0, 2500) || "（无 diff）";
	} catch {
		return "（diff 统计不可用）";
	}
}

function reportNoTests(gate: GateReport): string {
	return gate.noAutoTests ? "（该项目未配置 testCmd：无自动测试，请人工确认变更面）" : "";
}

function installPlan(project: ResolvedProject): string {
	if (!project.isSelf) {
		return [project.installCmd ? `installCmd（${project.installCmd}）` : "合入目标分支", project.restartCmd ? `restartCmd（${project.restartCmd}）` : "", project.verifyCmd ? `verifyCmd 验收` : ""].filter(Boolean).join(" → ");
	}
	return project.deployMode === "binary"
		? "build-bin 构建 → 冒烟 → 备份旧二进制 → 原子替换 → 受控重启"
		: "规范化提交 → ff 合入当前分支 →（依赖变更时 npm ci）→ 受控重启";
}

function stagePrompt(stage: "analyze" | "fix" | "fix-retry", record: RepairRecord, project: ResolvedProject, plan?: string, failureExcerpt?: string): string {
	const context = [
		`你在隔离的 git worktree 中工作（分支 ${record.branch}，基线 ${record.baseCommit.slice(0, 10)}）。主仓库绝不触碰。`,
		project.isSelf ? "这是 MiniPiBot 自身源码仓（TypeScript，Node strip-types 直跑；构建：npm run build；测试：npm test）。" : `目标项目：${project.name}。`,
		record.issueId ? `关联 Issue：${record.issueId}` : "",
		record.description ? `问题描述：${record.description}` : "",
	].filter(Boolean).join("\n");
	if (stage === "analyze") {
		return `${context}\n\n任务（只读分析，严禁修改任何文件）：定位问题根因，产出：① 根因结论 ② 修改计划（改哪些文件、怎么改、补什么回归测试）。先自行验证假设（可运行只读命令），不确定就如实说明。`;
	}
	if (stage === "fix") {
		return `${context}\n\n已批准的修改计划：\n${plan ?? "（无既定计划，自行定位）"}\n\n任务：按计划修改代码，并新增/更新最小回归测试覆盖该缺陷。改动保持最小聚焦，严禁顺手重构、严禁触碰审批/门禁/部署脚本等安全边界文件（会被红线扫描拦截）。完成后确保 npm run build 与 npm test 通过。`;
	}
	return `${context}\n\n上一轮修改未通过安装前验证门禁，失败摘录如下：\n\`\`\`\n${failureExcerpt ?? ""}\n\`\`\`\n任务：修复失败原因（保持改动最小），确保 npm run build 与 npm test 通过。`;
}

export { transactionPath };
