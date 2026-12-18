import { readableError } from "../../infra/error-message.ts";
import fs from "node:fs";
import path from "node:path";
import type { AppConfig } from "../../config/config.ts";
import { log } from "../../infra/logger.ts";
import { ICON } from "../ui.ts";
import type { BotCommand, CommandContext } from "../commands.ts";
import { createCodingInvocation } from "../tool-assembly.ts";
import { runPiCodingTurn, type PiCodingAgentDeps } from "../coding-agent.ts";
import { runExternalCoding } from "../../../tools/external-coding.ts";
import { worktreeWorkspace } from "../../infra/workspaces.ts";
import { recordDiagnostic } from "../../infra/diagnostics.ts";
import {
	hostExec, createWorktree, diffNameStatus, diskFreeMb, headCommit,
	nodeModulesSymlink, pruneAutofixBranches, GIT_TIMEOUT_MS, type HostRun,
} from "../../ops/self-repair-git.ts";
import {
	fingerprintOf, GovernanceStore, IssueStore, resolveProject,
	selfRepairPath, writeTransaction, archiveTransaction, transactionPath,
	type Issue, type ResolvedProject,
} from "../../ops/self-repair-store.ts";
import {
	installExternal, installSelfBinary, installSelfSource, cleanupRepairWorkspace,
} from "../../ops/self-repair-install.ts";
import { redlineScan, runGateChecks, redlineExcerpts, runFailingBeforeProbe, type GateReport, type RedlineResult } from "./gate.ts";
import { issueCard } from "./reflection.ts";
import {
	GATE_RETRIES, MIN_DISK_MB,
	type RepairPhaseRunner, type RepairRecord, type RepairStatus, type SelfRepairDeps,
} from "./types.ts";
import { createShortId, readTransactionSafe, RepairRecordStore } from "./records.ts";
import {
	diffStatSafe, isRepoClean, patchDeliveredMessage, reflectHelpText,
	releaseReviewCard, renderIssuesList, stagePrompt, summarize,
} from "./prompts.ts";
import { SelfRepairVerifier } from "./verify.ts";

/**
 * BRD-012 R3/R4/R7：受控修复流水线编排器（闸门 1 = /reflect fix 命令本身，
 * 闸门 2 = 安装重启审阅卡）。宿主当调度器：worktree、门禁、红线、快照、重启、回滚
 * 全部宿主确定性代码；模型只在 analyze/fix 两个受限阶段经 pi_code_agent 干活。
 */
export class SelfRepairManager {
	private readonly deps: SelfRepairDeps;
	private readonly config: AppConfig;
	private readonly run: HostRun;
	private readonly issues: IssueStore;
	private readonly governance: GovernanceStore;
	private readonly recordStore: RepairRecordStore;
	private readonly verifier: SelfRepairVerifier;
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
		this.recordStore = new RepairRecordStore(this.config.stateDir, deps.now);
		this.verifier = new SelfRepairVerifier({
			config: this.config,
			run: this.run,
			issues: this.issues,
			governance: this.governance,
			records: this.records,
			recordStore: this.recordStore,
			reflection: deps.reflection,
			getRouter: deps.getRouter,
			push: (k, t) => this.push(k, t),
			restart: deps.restart,
			restartDelayMs: deps.restartDelayMs,
			platformHealth: deps.platformHealth,
			now: () => this.now(),
			track: (task) => {
				const tracked = task.finally(() => { this.inflight.delete(tracked); });
				this.inflight.add(tracked);
			},
		});
		this.recordStore.recoverInterrupted(this.issues);
	}

	private now(): number { return this.deps.now?.() ?? Date.now(); }

	private scheduleRestart(): void {
		const delay = this.deps.restartDelayMs ?? 2000;
		if (delay <= 0) {
			this.deps.restart();
			return;
		}
		const t = setTimeout(() => this.deps.restart(), delay);
		t.unref();
	}

	private push(chatKey: string, text: string): Promise<void> {
		return Promise.resolve(this.deps.push(chatKey, text)).catch((err) => {
			log.warn("[self-repair] 推送失败:", (err as Error).message);
		});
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
			case "": case "list": return renderIssuesList(this.issues.list(), this.now());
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
			case "rollback": return this.verifier.manualRollback(ctx.key, body);
			case "resume": return `${ICON.ok} ${this.governance.resume()}`;
			default: return reflectHelpText();
		}
	}

	statusLine(): string {
		const tx = readTransactionSafe(this.config.stateDir);
		const state = this.governance.snapshot();
		if (state.paused) return `冻结（${state.pauseReason ?? "连续回滚"}）——/reflect resume 解冻`;
		const active = this.activeRecord();
		const parts: string[] = [];
		if (tx) parts.push(`事务 ${tx.repairId}=${tx.phase}`);
		if (active) parts.push(`修复 ${active.id}=${active.status}`);
		const daily = state.dailyCount;
		const today = new Date(this.now());
		const day = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, "0")}-${String(today.getDate()).padStart(2, "0")}`;
		if (daily.day === day && daily.count > 0) parts.push(`今日发布 ${daily.count}/${this.config.selfRepair.dailyQuota}`);
		return parts.length ? parts.join("；") : "空闲";
	}

	private statusDetail(): string {
		const records = this.recordStore.list(5);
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
		this.starting = true;
		try {
			const projectHint = /--project\s+(\S+)/.exec(body)?.[1];
			const rest = body.replace(/--project\s+\S+\s*/g, "").trim();
			if (!rest) return `${ICON.info} 用法：/reflect fix <issueId> [--project <name>]\n或直接描述：/reflect fix --project <name> <问题描述>`;

			let projectName = projectHint ?? "self";
			let issue: Issue | undefined;
			let description: string | undefined;
			const maybeIssue = this.issues.get(rest.split(/\s+/)[0] ?? "");
			if (maybeIssue) {
				issue = maybeIssue;
				// 安全护栏：拒绝仅凭 LLM 产出的 suggestedProject 静默改道到外部项目，需管理员显式 --project 确认。
				if (!projectHint && issue.suggestedProject && issue.suggestedProject !== "self") {
					return `${ICON.warn} 该 Issue 建议项目为 \`${issue.suggestedProject}\`（非 self）；为防日志提示注入误改目标仓库，请显式指定：/reflect fix ${issue.id} --project ${issue.suggestedProject}（或 --project self）。`;
				}
			} else {
				description = rest;
			}
			let project: ResolvedProject;
			try {
				project = resolveProject(this.config, projectName);
			} catch (err) {
				return `${ICON.warn} ${readableError(err)}`;
			}

			const fingerprint = issue?.fingerprint ?? fingerprintOf(description ?? rest);
			if (issue && this.issues.isCoolingDown(issue.fingerprint) && !projectHint) {
				return `${ICON.warn} 该 Issue 在冷却期内（重复修复被拦截）；确需修复请 /reflect fix ${issue.id} --project ${projectName} 显式指定。`;
			}
			const cooldownMs = this.config.selfRepair.cooldownDays * 86_400_000;
			const gateCheck = this.governance.canStartRepair(fingerprint, {
				dailyQuota: this.config.selfRepair.dailyQuota,
				maxPerFingerprint: this.config.selfRepair.maxPerFingerprint,
				cooldownMs,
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

			const now = this.now();
			const repairId = `rep-${createShortId()}`;
			const baseCommit = await headCommit(this.run, project.repoDir);
			const branch = `autofix/${issue?.id ?? "adhoc"}-${repairId.slice(-4)}`;
			const worktreeDir = path.join(this.config.tmpDir, "self-repair", repairId);
			try {
				await createWorktree(this.run, { repoDir: project.repoDir, worktreeDir, branch, baseCommit });
			} catch (err) {
				return `${ICON.warn} worktree 创建失败：${readableError(err)}`;
			}
			nodeModulesSymlink(worktreeDir, project.repoDir, { isSelf: project.isSelf });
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
			this.recordStore.save(record);
			if (issue) this.issues.markStatus(issue.id, "fixing", { lastRepairId: repairId });
			this.governance.recordRepairStarted(fingerprint, repairId, cooldownMs);
			const ack = [
				`${ICON.ok} 已启动受控修复 ${repairId}`,
				`- 项目：${project.name}${project.isSelf ? `（${project.deployMode === "binary" ? "二进制" : "源码"}部署）` : ""}`,
				`- 分支：${branch}（worktree 隔离，主目录零影响）`,
				`- 预算：${Math.round(record.budgetMs / 1000)}s（分析→修复→门禁，${GATE_RETRIES} 次自修重试）`,
				record.patchOnly ? "- patch-only 模式：只交付分支与补丁，不自动安装。" : "- 通过门禁后将推送变更审阅卡，显式 /approve 才会安装重启。",
				`随时 /reflect cancel ${repairId} 或 /stop 中止。`,
			].join("\n");
			void this.orchestrate(record, project).catch((err) => log.error("[self-repair] 编排异常:", err));
			return ack;
		} finally {
			this.starting = false;
		}
	}

	private activeRecord(): RepairRecord | undefined {
		return [...this.records.values()].find((r) =>
			r.status === "analyzing" || r.status === "fixing" || r.status === "gating"
			|| r.status === "pending-approval" || r.status === "installing",
		);
	}

	/* ---------------- 三段式编排 ---------------- */

	private async orchestrate(record: RepairRecord, project: ResolvedProject): Promise<void> {
		const startedAt = this.now();
		const abort = new AbortController();
		this.aborts.set(record.id, abort);
		const remainingMs = () => Math.max(0, record.budgetMs - (this.now() - startedAt));
		const runOrchestrated = (async () => {
			try {
				await this.push(record.chatKey, `${ICON.agent} 修复 ${record.id} 开始：阶段 1/3 根因定位与方案（只读）`);
				const analysis = await this.runStage(record, project, "analyze", abort.signal, { remainingMs: remainingMs() });
				if (this.consumeStop(record, analysis)) return;
				if (analysis.failed) { await this.failRepair(record, `根因分析失败：${analysis.text.slice(0, 200)}`); return; }
				if (!(await this.ensureWorktreeClean(record))) return;

				// BRD-035 R8：失败前证据探针（worktree 仍为基线、未含修复；fail-open 不阻塞修复流程）。
				record.failingBefore = await this.captureFailingBefore(project, record, remainingMs());

				const plan = analysis.text.slice(0, 4000);
				record.status = "fixing";
				this.recordStore.save(record);
				await this.push(record.chatKey, `${ICON.agent} 阶段 2/3 代码修复与回归测试\n\n根因结论：${summarize(analysis.text, 300)}`);

				const fix = await this.runStage(record, project, "fix", abort.signal, { plan, remainingMs: remainingMs() });
				if (this.consumeStop(record, fix)) return;
				if (fix.failed) { await this.failRepair(record, `代码修复失败：${fix.text.slice(0, 200)}`); return; }
				const changed = await diffNameStatus(this.run, record.worktreeDir, record.baseCommit).catch(() => []);
				if (!changed.length) { await this.failRepair(record, "修复阶段未产生任何代码变更"); return; }

				const gate = await this.runGateLoop(record, project, abort, remainingMs);
				if (!gate) return;
				record.gateSteps = gate.steps;
				record.targetTestFiles = await this.collectTargetTestFiles(record);

				const redline = await redlineScan({ config: this.config, run: this.run }, { project, repoDir: record.worktreeDir, fromCommit: record.baseCommit });
				if (redline.blocked) {
					await this.failRepair(record, `红线拦截：触碰受保护/越界文件 ${redline.blockedFiles.slice(0, 5).join(", ")}（worktree 保留，主仓库零影响）`);
					return;
				}
				record.redlineHighRisk = redline.highRisk;
				record.status = record.patchOnly ? "delivered" : "pending-approval";
				this.recordStore.save(record);
				if (record.patchOnly) {
					await this.deliverPatch(record, gate);
					return;
				}
				await this.requestRelease(record, project, gate, redline);
			} catch (err) {
				if ((err as Error).name === "AbortError" || abort.signal.aborted) {
					this.cancelLocal(record, "编排被中止");
					return;
				}
				log.error("[self-repair] 编排失败:", err);
				await this.failRepair(record, `编排异常：${summarize(String(readableError(err) ?? err), 200)}`);
			} finally {
				record.spentMs += this.now() - startedAt;
				this.recordStore.save(record);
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
		extra: { plan?: string; failureExcerpt?: string; remainingMs?: number },
	): Promise<{ text: string; failed?: boolean; stopped?: boolean }> {
		const runner = this.deps.runPhase ?? ((s, rctx) => this.defaultRunPhase(s, rctx));
		return runner(stage, { record, project, ...extra, signal });
	}

	private async defaultRunPhase(
		stage: "analyze" | "fix" | "fix-retry",
		ctx: { record: RepairRecord; project: ResolvedProject; plan?: string; failureExcerpt?: string; signal: AbortSignal; remainingMs?: number },
	): Promise<{ text: string; failed?: boolean; stopped?: boolean }> {
		const issue = ctx.record.issueId ? this.issues.get(ctx.record.issueId) : undefined;
		const task = stagePrompt(stage, ctx.record, ctx.project, { issue, plan: ctx.plan, failureExcerpt: ctx.failureExcerpt });
		const remaining = ctx.remainingMs ?? Math.max(0, ctx.record.budgetMs - ctx.record.spentMs);
		if (remaining <= 0) return { text: "自修总预算耗尽", failed: true };
		if (ctx.project.repairEngine && ctx.project.repairEngine !== "pi") {
			try {
				const text = await runExternalCoding(this.config, ctx.record.worktreeDir, ctx.project.repairEngine, task);
				return { text };
			} catch (err) {
				return { text: readableError(err), failed: true };
			}
		}
		const scope = {
			botId: ctx.record.chatKey.split(":")[0] ?? "minipibot",
			subject: ctx.record.owner,
			entry: "self-repair",
			chatKey: ctx.record.chatKey,
			taskId: ctx.record.id,
		};
		const coding = createCodingInvocation(this.config, scope);
		const deps: PiCodingAgentDeps = {
			chatKey: ctx.record.chatKey,
			coding: () => coding,
			config: this.config,
			runtime: this.deps.runtime as never,
			workspace: worktreeWorkspace(ctx.record.worktreeDir, this.config.stateDir),
			bashGate: this.deps.bashGateFor?.(ctx.record.chatKey, ctx.record.owner),
		};
		const { text, status } = await runPiCodingTurn(deps, task, {
			signal: ctx.signal,
			timeoutMs: Math.min(remaining, this.config.codingTimeoutMs),
			readOnly: stage === "analyze",
		});
		if (status === "cancelled") return { text, stopped: true };
		if (status !== "ok") return { text, failed: true };
		return { text };
	}

	private async runGateLoop(record: RepairRecord, project: ResolvedProject, abort: AbortController, remainingMs: () => number): Promise<GateReport | null> {
		record.status = "gating";
		this.recordStore.save(record);
		await this.push(record.chatKey, `${ICON.search} 阶段 3/3 安装前验证门禁（build + test，宿主执行）`);
		let report = await runGateChecks({ config: this.config, run: this.run }, { project, cwd: record.worktreeDir });
		let retries = 0;
		while (!report.passed && retries < GATE_RETRIES) {
			if (abort.signal.aborted) { this.cancelLocal(record, "用户中止"); return null; }
			retries += 1;
			await this.push(record.chatKey, `${ICON.warn} 门禁失败（第 ${retries}/${GATE_RETRIES} 次自修重试）：\n${summarize(report.failureExcerpt ?? "", 600)}`);
			record.status = "fixing";
			this.recordStore.save(record);
			const retry = await this.runStage(record, project, "fix-retry", abort.signal, { failureExcerpt: report.failureExcerpt, remainingMs: remainingMs() });
			if (this.consumeStop(record, retry)) return null;
			if (retry.failed) {
				await this.failRepair(record, `重试修复失败：${retry.text.slice(0, 200)}`);
				return null;
			}
			record.status = "gating";
			this.recordStore.save(record);
			report = await runGateChecks({ config: this.config, run: this.run }, { project, cwd: record.worktreeDir });
		}
		if (!report.passed) {
			await this.failRepair(record, `门禁持续失败（已重试 ${GATE_RETRIES} 次），不进入安装。失败摘要：${summarize(report.failureExcerpt ?? "", 400)}`);
			return null;
		}
		return report;
	}

	private async ensureWorktreeClean(record: RepairRecord): Promise<boolean> {
		const changed = await diffNameStatus(this.run, record.worktreeDir, record.baseCommit).catch(() => [{ status: "M", file: "x" }]);
		if (changed.length) {
			await this.failRepair(record, "只读分析阶段产生了代码改动（违反只读约束），已终止");
			return false;
		}
		return true;
	}

	/**
	 * BRD-035 R8：失败前证据探针（tdd：修复前先证明它失败过）。
	 * 预算上界 = 剩余预算 1/3（且 ≤300s）；探针异常/超预算不足 → undefined（fail-open）。
	 */
	private async captureFailingBefore(project: ResolvedProject, record: RepairRecord, remainingMs: number): Promise<string | undefined> {
		try {
			const probe = await runFailingBeforeProbe({ config: this.config, run: this.run }, {
				project,
				cwd: record.worktreeDir,
				timeoutMs: Math.floor(remainingMs / 3),
			});
			if (!probe) return undefined;
			return probe.reproduced ? `${probe.cmd}\n${probe.excerpt ?? "（无输出摘录）"}` : probe.excerpt;
		} catch (err) {
			log.warn("[self-repair] 失败前探针异常:", (err as Error).message);
			return undefined;
		}
	}

	private async collectTargetTestFiles(record: RepairRecord): Promise<string[]> {
		const files = await diffNameStatus(this.run, record.worktreeDir, record.baseCommit).catch(() => []);
		return files
			.filter((f) => f.status !== "D" && f.file.startsWith("test/") && /\.test\.[cm]?[jt]s$/.test(f.file))
			.map((f) => f.file)
			.filter((file) => fs.existsSync(path.join(record.worktreeDir, file)))
			.slice(0, 8);
	}

	private async failRepair(record: RepairRecord, reason: string): Promise<void> {
		record.status = "failed";
		record.reason = reason;
		this.recordStore.save(record);
		if (record.issueId) {
			this.issues.markStatus(record.issueId, "open", { cooldownUntil: this.now() + this.config.selfRepair.cooldownDays * 86_400_000 });
		}
		// 保留分支供人工排查（keepBranch = true），仅移除 worktree。
		await cleanupRepairWorkspace({ config: this.config, run: this.run }, this.recordStore.toTx(record), true);
		await this.push(record.chatKey, `${ICON.error} 修复 ${record.id} 失败：${reason}\n分支 ${record.branch} 已保留供人工介入。`);
	}

	private cancelLocal(record: RepairRecord, reason: string): void {
		record.status = "cancelled";
		record.reason = reason;
		this.recordStore.save(record);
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
		const card = releaseReviewCard({
			record,
			issueTitle: record.issueId ? this.issues.get(record.issueId)?.title : undefined,
			project, toCommit, stat, excerpt, gate, redline,
		});
		const meta = { chatKey: record.chatKey, fromUserid: record.owner, isGroup: false };
		const reply = await this.deps.approvalGate.request(meta, record.id, {
			kind: "repair",
			why: `自修发布审阅（${record.id}）`,
			card,
			ttlMs: this.config.selfRepair.reviewTtlMs,
		});
		if (reply && reply.startsWith(ICON.deny)) {
			this.cancelLocal(record, "审批通道拒绝提交审阅卡（权限不足或已解绑）");
			await this.push(record.chatKey, `${ICON.warn} 自修 ${record.id} 无法提交审阅卡：${reply}`);
			return;
		}
		await this.push(record.chatKey, reply === null
			? `${ICON.ok} 审阅卡已批准（作用域放行），开始安装…`
			: `${ICON.info} 变更审阅卡已直推，请在企微查看并 /approve 或 /deny。`);
		if (reply === null) void this.executeTask(record.id).catch((err) => log.error("[self-repair] 发布执行失败:", err));
	}

	async executeTask(repairId: string): Promise<string> {
		const record = this.records.get(repairId) ?? this.recordStore.load(repairId);
		if (!record) return `未找到修复 ${repairId}。`;
		if (record.status !== "pending-approval") return `修复 ${repairId} 当前状态 ${record.status}，不可安装。`;
		record.status = "installing";
		this.recordStore.save(record);
		let project: ResolvedProject;
		try {
			project = resolveProject(this.config, record.project);
		} catch (err) {
			return this.releaseFailed(record, readableError(err));
		}
		if (record.patchOnly) return this.deliverPatch(record, { passed: true, steps: record.gateSteps ?? [] });
		if (this.deps.codingBusy?.()) {
			return this.releaseFailed(record, "存在活跃编码工作单，安装阶段需独占构建资源；请稍后重新发起。");
		}
		const tx = this.recordStore.toTx(record);
		tx.deployMode = project.deployMode;
		tx.phase = "installing";
		tx.installPrepared = false;
		const active = readTransactionSafe(this.config.stateDir);
		if (active && ["installing", "restarting", "verifying", "rolling-back", "rollback-failed"].includes(active.phase)) {
			return this.releaseFailed(record, "另一个自修事务仍在安装、验收或等待恢复。");
		}
		writeTransaction(this.config.stateDir, tx);
		let installed: typeof tx;
		try {
			if (project.isSelf && project.deployMode === "binary") installed = await installSelfBinary({ config: this.config, run: this.run }, tx);
			else if (project.isSelf) installed = await installSelfSource({ config: this.config, run: this.run }, tx);
			else installed = await installExternal({ config: this.config, run: this.run }, tx, project);
		} catch (err) {
			return this.releaseFailed(record, `安装异常：${readableError(err).slice(0, 200)}`);
		}
		if (installed.phase === "rollback-failed") {
			return this.releaseFailed(record, installed.rollbackReason ?? "回滚失败，事务已保留。");
		}
		if (installed.phase === "failed") {
			await this.afterFailedInstall(record, installed);
			return `${ICON.error} 安装失败：${installed.rollbackReason ?? "未知原因"}（未重启）`;
		}
		if (!project.isSelf) {
			const verified = await this.verifier.verifyExternal(record, project);
			if (verified.ok) {
				record.status = "delivered";
				this.recordStore.save(record);
				this.governance.recordRepairPublished(record.id);
				this.governance.recordVerified();
				archiveTransaction(this.config.stateDir, { ...installed, phase: "verified" });
				if (record.issueId) this.issues.markStatus(record.issueId, "verified");
			} else {
				record.status = "failed";
				record.reason = `外部项目验收失败：${verified.detail}`;
				this.recordStore.save(record);
				if (record.issueId) this.issues.markStatus(record.issueId, verified.restored ? "rolled-back" : "open");
			}
			if (verified.ok || verified.restored) await cleanupRepairWorkspace({ config: this.config, run: this.run }, installed, true);
			void pruneAutofixBranches(this.run, record.repoDir, 10).catch(() => undefined);
			return verified.ok
				? `${ICON.ok} 外部项目 ${project.name} 已安装并通过验收。${verified.detail}`
				: `${ICON.error} 外部项目 ${project.name} 安装后验收失败：${verified.detail}${verified.restored ? "（已回滚基线）" : "（恢复事务已保留）"}`;
		}
		const bootTimeoutMs = this.config.selfRepair.bootTimeoutS * 1000;
		this.governance.recordRepairPublished(record.id);
		writeTransaction(this.config.stateDir, { ...installed, phase: "restarting", verifyDeadline: this.now() + bootTimeoutMs });
		await this.push(record.chatKey, `${ICON.ok} 安装完成（${installed.fromCommit.slice(0, 10)} → ${installed.toCommit?.slice(0, 10)}），即将重启并自动验收（看门狗窗口 ${this.config.selfRepair.bootTimeoutS}s，失败自动回滚）。`);
		this.scheduleRestart();
		return `${ICON.ok} 重启指令已发出。`;
	}

	private releaseFailed(record: RepairRecord, reason: string): string {
		record.status = "failed";
		record.reason = reason;
		this.recordStore.save(record);
		if (record.issueId) this.issues.markStatus(record.issueId, "open");
		return `${ICON.error} ${reason}`;
	}

	private async afterFailedInstall(record: RepairRecord, tx: { phase: string; rollbackReason?: string; repairId: string }): Promise<void> {
		record.status = "failed";
		record.reason = tx.rollbackReason;
		this.recordStore.save(record);
		if (record.issueId) this.issues.markStatus(record.issueId, "open");
		await this.push(record.chatKey, `${ICON.error} 自修 ${record.id} 安装失败：${tx.rollbackReason ?? ""}`);
	}

	private async deliverPatch(record: RepairRecord, gate: GateReport): Promise<string> {
		const patchDir = selfRepairPath(this.config.stateDir, "patches");
		fs.mkdirSync(patchDir, { recursive: true, mode: 0o700 });
		const patchFile = path.join(patchDir, `${record.id}.patch`);
		try {
			const { stdout } = await this.run("git", ["diff", record.baseCommit], GIT_TIMEOUT_MS, record.worktreeDir);
			fs.writeFileSync(patchFile, stdout, { mode: 0o600 });
		} catch (err) {
			return `${ICON.warn} 补丁导出失败：${readableError(err)}（分支 ${record.branch} 已保留）`;
		}
		this.governance.recordRepairPublished(record.id);
		if (record.issueId) this.issues.markStatus(record.issueId, "pending-release");
		await this.push(record.chatKey, patchDeliveredMessage(record, patchFile, gate));
		return `${ICON.ok} 补丁已交付：${patchFile}`;
	}

	/* ---------------- 重启验收 / 取消 / 停机委托 ---------------- */

	beginVerify(tx: { repairId: string; toCommit?: string }): void {
		this.verifier.beginVerify(tx, false);
	}

	async handlePickup(pickup: { kind: string; tx: { repairId: string; issueId?: string; chatKey: string; rollbackReason?: string; manualRollback?: boolean; branch: string; fromCommit?: string; toCommit?: string; project: string; phase: string } }): Promise<void> {
		return this.verifier.handlePickup(pickup);
	}

	async tick(): Promise<void> {
		return this.verifier.tick();
	}

	private async cancelRepair(chatKey: string, repairId: string): Promise<string> {
		const record = repairId ? (this.records.get(repairId) ?? this.recordStore.load(repairId)) : this.activeRecord();
		if (!record || record.chatKey !== chatKey) return `${ICON.warn} 未找到可取消的在途修复。`;
		this.aborts.get(record.id)?.abort();
		if (record.status === "pending-approval") {
			this.cancelLocal(record, "管理员取消");
			await this.push(record.chatKey, `${ICON.stop} 修复 ${record.id} 已取消（审阅卡作废，worktree 保留）。`);
		}
		return `${ICON.ok} 已请求中止 ${record.id}。`;
	}

	stop(chatKey: string): boolean {
		const record = [...this.records.values()].find((r) => r.chatKey === chatKey && (r.status === "analyzing" || r.status === "fixing" || r.status === "gating"));
		if (!record) return false;
		this.aborts.get(record.id)?.abort();
		return true;
	}

	handleApprovalOutcome(event: { chatKey: string; kind: string; command: string; pendingKind?: string }): void {
		if (event.kind === "executed") return;
		const record = this.records.get(event.command);
		if (!record || record.status !== "pending-approval") return;
		this.cancelLocal(record, `审阅卡${event.kind === "denied" ? "被拒绝" : event.kind === "expired" ? "超时" : "被替换"}`);
		void this.push(record.chatKey, `${ICON.info} 自修 ${record.id} 未获批准（${event.kind}），不安装不重启；分支 ${record.branch} 保留，可 /reflect fix 重新发起。`);
	}

	async close(): Promise<void> {
		for (const abort of this.aborts.values()) abort.abort();
		await Promise.allSettled([...this.inflight]);
	}
}

export { transactionPath, type RepairPhaseRunner, type RepairRecord, type RepairStatus, type SelfRepairDeps };
