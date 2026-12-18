import { readableError } from "../../infra/error-message.ts";
import fs from "node:fs";
import path from "node:path";
import type { AppConfig } from "../../config/config.ts";
import { redactText } from "../../infra/diagnostics.ts";
import { log } from "../../infra/logger.ts";
import { headCommit, pruneAutofixBranches, type HostRun } from "../../ops/self-repair-git.ts";
import {
	cleanupRepairWorkspace,
	rollbackToBaseline,
	splitCommand,
} from "../../ops/self-repair-install.ts";
import {
	archiveTransaction,
	writeTransaction,
	type GovernanceStore,
	type IssueStore,
	type RepairTransaction,
	type ResolvedProject,
} from "../../ops/self-repair-store.ts";
import type { ChatRouter } from "../router.ts";
import { ICON } from "../ui.ts";
import { summarize } from "./prompts.ts";
import { readTransactionSafe, type RepairRecordStore } from "./records.ts";
import type { SelfReflection } from "./reflection.ts";
import type { RepairRecord } from "./types.ts";

export interface VerifierDeps {
	config: AppConfig;
	run: HostRun;
	issues: IssueStore;
	governance: GovernanceStore;
	records: Map<string, RepairRecord>;
	recordStore: RepairRecordStore;
	reflection?: SelfReflection;
	getRouter: () => ChatRouter;
	push: (chatKey: string, text: string) => Promise<void>;
	restart: () => void;
	restartDelayMs?: number;
	platformHealth?: () => string;
	now: () => number;
	track: (task: Promise<void>) => void;
}

/**
 * BRD-012 R6：重启后验收、pickup 接管、周期看护、外部项目验收与人工回滚。
 */
export class SelfRepairVerifier {
	private readonly deps: VerifierDeps;
	private tickInFlight = false;

	constructor(deps: VerifierDeps) {
		this.deps = deps;
	}

	private scheduleRestart(): void {
		const delay = this.deps.restartDelayMs ?? 2000;
		if (delay <= 0) {
			this.deps.restart();
			return;
		}
		const t = setTimeout(() => this.deps.restart(), delay);
		t.unref();
	}

	/** 外部项目验收（无自重启）；失败自动回滚并归档 active.json 避免下次重启重复计回滚。 */
	async verifyExternal(record: RepairRecord, project: ResolvedProject): Promise<{ ok: boolean; detail: string; restored?: boolean }> {
		if (!project.verifyCmd) return { ok: true, detail: "（未配置 verifyCmd，跳过自动验收）" };
		const argv = splitCommand(project.verifyCmd);
		if (!argv.length) return { ok: true, detail: "（verifyCmd 为空，跳过自动验收）" };
		try {
			await this.deps.run(argv[0]!, argv.slice(1), this.deps.config.selfRepair.verifyTimeoutS * 1000, record.repoDir);
			return { ok: true, detail: `验收命令 ${project.verifyCmd} 通过。` };
		} catch (err) {
			const rolled = await rollbackToBaseline(
				{ config: this.deps.config, run: this.deps.run },
				{ repairId: record.id, reason: `外部项目验收失败：${summarize(String(readableError(err)), 120)}` },
			);
			if (rolled?.phase === "rolled-back") {
				archiveTransaction(this.deps.config.stateDir, rolled);
				this.deps.governance.recordRollback("外部项目验收失败");
				return { ok: false, restored: true, detail: summarize(String(readableError(err)), 200) };
			}
			return { ok: false, detail: rolled?.rollbackReason ?? "没有可恢复的发布事务。" };
		}
	}

	/** 新进程就绪后由 serve 调用：写握手 → 异步验收（不阻塞聊天主循环）。
	 *  allowVerifying=true 时接管中断的 stale-verifying 事务（不再误判跳过）。 */
	beginVerify(tx: { repairId: string; toCommit?: string }, allowVerifying = false): void {
		const current = readTransactionSafe(this.deps.config.stateDir);
		if (!current || current.repairId !== tx.repairId) return;
		if (current.phase !== "restarting" && !(allowVerifying && current.phase === "verifying")) return;
		writeTransaction(this.deps.config.stateDir, {
			...current,
			phase: "verifying",
			verifyBudgetMs: this.deps.config.selfRepair.verifyTimeoutS * 1000,
			verifyDeadline: this.deps.now() + this.deps.config.selfRepair.verifyTimeoutS * 1000,
		});
		const task = (async () => {
			const outcome = await this.runVerifySuite(current);
			if (outcome.ok) await this.finalizeVerified(current);
			else await this.finalizeRollback(current, outcome.detail);
		})().catch((err) => log.error("[self-repair] 验收异常:", err));
		this.deps.track(task);
	}

	private async runVerifySuite(tx: { verifyDeadline?: number; targetTestFiles?: string[]; repoDir: string; toCommit?: string }): Promise<{ ok: boolean; detail: string }> {
		const details: string[] = [];
		// 0) HEAD 校验（fail-closed：确认新版本提交已真正落地主仓）
		if (tx.toCommit && tx.repoDir && fs.existsSync(path.join(tx.repoDir, ".git"))) {
			let currentHead: string;
			try {
				currentHead = await headCommit(this.deps.run, tx.repoDir);
			} catch (err) {
				return { ok: false, detail: `HEAD 校验失败：${summarize(readableError(err), 200)}` };
			}
			if (currentHead !== tx.toCommit) {
				return { ok: false, detail: `HEAD 校验失败：当前 ${currentHead.slice(0, 10)} 与目标提交 ${tx.toCommit.slice(0, 10)} 不一致` };
			}
			details.push(`HEAD：${currentHead.slice(0, 10)}`);
		}
		// 1) doctor 核心项（fail-closed：runDoctor 异常直接判失败，不静默当通过）。
		let checks: Array<{ status: string; label: string; detail: string }>;
		try {
			const { runDoctor } = await import("../../ops/doctor.ts");
			checks = await runDoctor(this.deps.config, {
				ctx: { modelProbe: async () => ({ provider: this.deps.config.modelProvider, id: this.deps.config.modelId }) },
			});
		} catch (err) {
			return { ok: false, detail: `doctor 执行失败：${summarize(readableError(err), 200)}` };
		}
		const errors = checks.filter((c) => c.status === "error");
		details.push(`doctor：${checks.length} 项（${errors.length} 个 error）`);
		if (errors.length) {
			return { ok: false, detail: `${details.join("；")}｜error：${errors.map((c) => `${c.label} ${c.detail}`.slice(0, 120)).join("；")}` };
		}
		// 2) 通道健康
		const health = this.deps.platformHealth?.() ?? "离线模式";
		details.push(`通道：${health}`);
		if (/fatal|失败/.test(health)) return { ok: false, detail: details.join("；") };
		// 3) 定向回归（轻量验收）
		const files = tx.targetTestFiles ?? [];
		if (files.length) {
			try {
				await this.deps.run("node", ["--experimental-strip-types", "--test", "--test-concurrency=2", ...files], this.deps.config.selfRepair.verifyTimeoutS * 1000, tx.repoDir);
				details.push(`定向回归：${files.length} 个测试文件通过`);
			} catch (err) {
				const e = err as Error & { stderr?: string };
				return { ok: false, detail: `${details.join("；")}｜定向回归失败：${redactText(`${e.stderr ?? e.message}`.slice(-1500), this.deps.config.sensitivePatterns)}` };
			}
		} else {
			details.push("定向回归：本次修复未涉及测试文件，跳过");
		}
		return { ok: true, detail: details.join("；") };
	}

	private async finalizeVerified(tx: RepairTransaction): Promise<void> {
		const current = readTransactionSafe(this.deps.config.stateDir);
		if (!current || current.repairId !== tx.repairId) return;
		this.deps.governance.recordVerified();
		archiveTransaction(this.deps.config.stateDir, { ...current, phase: "verified" });
		if (tx.issueId) this.deps.issues.markStatus(tx.issueId, "verified");
		await cleanupRepairWorkspace({ config: this.deps.config, run: this.deps.run }, { ...current, phase: "verified" }, true);
		void pruneAutofixBranches(this.deps.run, tx.repoDir, 10).catch(() => undefined);
		const record = this.deps.records.get(tx.repairId) ?? this.deps.recordStore.load(tx.repairId);
		if (record) { record.status = "delivered"; this.deps.recordStore.save(record); }
		const report = [
			`${ICON.ok} 自修 ${tx.repairId} 验收通过，新版本已生效`,
			`版本：${tx.fromCommit?.slice(0, 10)} → ${tx.toCommit?.slice(0, 10)}（项目 ${tx.project}）`,
		];
		const { logEvolution } = await import("../evolution.ts");
		logEvolution(this.deps.config, "self-repair-verified", `自修 ${tx.repairId} 发布并验收通过（${tx.project}）`);
		await this.deps.push(tx.chatKey, report.join("\n"));
		try {
			this.deps.getRouter().note(tx.chatKey, `【系统通知】自修 ${tx.repairId} 已发布并验收通过：${tx.fromCommit?.slice(0, 10)} → ${tx.toCommit?.slice(0, 10)}。如用户询问服务更新，可如实告知。`);
		} catch { /* router 未就绪 */ }
	}

	async finalizeRollback(tx: { repairId: string; issueId?: string; chatKey: string; project?: string }, detail: string): Promise<void> {
		const isSelf = !tx.project || tx.project === "self";
		const reason = `验收失败：${summarize(detail, 200)}`;
		const record = this.deps.records.get(tx.repairId) ?? this.deps.recordStore.load(tx.repairId);
		if (record) {
			record.status = "failed";
			record.reason = reason;
			this.deps.recordStore.save(record);
		}
		await rollbackToBaseline(
			{ config: this.deps.config, run: this.deps.run },
			{
				repairId: tx.repairId,
				reason,
				...(isSelf ? { restart: () => this.deps.restart() } : {}),
			},
		);
	}

	/** 启动 pickup（serve 启动序调用）。 */
	async handlePickup(pickup: { kind: string; tx: { repairId: string; issueId?: string; chatKey: string; rollbackReason?: string; manualRollback?: boolean; branch: string; fromCommit?: string; toCommit?: string; project: string; phase: string } }): Promise<void> {
		if (pickup.kind === "resume-verify") {
			this.beginVerify(pickup.tx, false);
			return;
		}
		if (pickup.kind === "stale-verifying") {
			log.warn("[self-repair] 上次验收中断，本进程接手:", pickup.tx.repairId);
			this.beginVerify(pickup.tx, true);
			return;
		}
		if (pickup.kind === "finish-rollback") {
			const isSelf = pickup.tx.project === "self";
			await rollbackToBaseline(
				{ config: this.deps.config, run: this.deps.run },
				{
					repairId: pickup.tx.repairId,
					reason: pickup.tx.rollbackReason ?? "回滚中断恢复",
					...(isSelf ? { restart: () => this.deps.restart() } : {}),
				},
			);
			return;
		}
		if (pickup.kind === "rolled-back-alarm") {
			const tx = pickup.tx;
			const record = this.deps.records.get(tx.repairId) ?? this.deps.recordStore.load(tx.repairId);
			if (tx.manualRollback) {
				if (record && record.status !== "failed") {
					record.status = "failed";
					record.reason = tx.rollbackReason ?? "管理员 /reflect rollback";
					this.deps.recordStore.save(record);
				}
				if (tx.issueId) this.deps.issues.markStatus(tx.issueId, "rolled-back");
				await this.deps.push(tx.chatKey, `${ICON.ok} 人工回滚 ${tx.repairId} 已重启生效：已恢复至 ${tx.fromCommit?.slice(0, 10) ?? "上一版本"}。`);
				archiveTransaction(this.deps.config.stateDir, tx as never);
				return;
			}
			if (record && record.status !== "failed") {
				record.status = "failed";
				record.reason = tx.rollbackReason ?? "启动失败自动回滚";
				this.deps.recordStore.save(record);
			}
			this.deps.governance.recordRollback(tx.rollbackReason ?? "启动失败自动回滚");
			const { logEvolution } = await import("../evolution.ts");
			logEvolution(this.deps.config, "self-repair-rolled-back", `自修 ${tx.repairId} 自动回滚：${tx.rollbackReason ?? "启动失败"}`);
			if (tx.issueId) this.deps.issues.markStatus(tx.issueId, "rolled-back");
			const frozen = this.deps.governance.snapshot().paused;
			await this.deps.push(tx.chatKey, [
				`${ICON.error} 自修 ${tx.repairId} 已自动回滚（防变砖护栏）`,
				`原因：${tx.rollbackReason ?? "启动失败/验收超时"}`,
				`已恢复：${tx.fromCommit?.slice(0, 10) ?? "上一健康版本"}；分支 ${tx.branch} 保留供排查`,
				frozen ? `${ICON.warn} 连续回滚，流水线已冻结——/reflect resume 解冻` : "",
			].filter(Boolean).join("\n"));
			archiveTransaction(this.deps.config.stateDir, tx as never);
		}
	}

	/** 60s sweeper：每日反思 + 验收超时看护（单并发防重入）。 */
	async tick(): Promise<void> {
		if (this.tickInFlight) return;
		this.tickInFlight = true;
		try {
			try {
				await this.deps.reflection?.maybeRun();
			} catch { /* 反思失败不影响 sweeper */ }
			const tx = readTransactionSafe(this.deps.config.stateDir);
			if (tx && (tx.phase === "verifying" || tx.phase === "restarting")) {
				const deadline = tx.verifyDeadline ?? 0;
				if (deadline && this.deps.now() > deadline + 120_000) {
					await this.finalizeRollback(tx, "验收超时（进程内看护）");
				}
			}
		} finally {
			this.tickInFlight = false;
		}
	}

	/** 人工回滚：先回滚代码，仅 self 项目触发 MiniPiBot 重启。 */
	async manualRollback(chatKey: string, repairId: string): Promise<string> {
		const target = repairId || this.deps.governance.snapshot().lastRepairId;
		const tx = await rollbackToBaseline({ config: this.deps.config, run: this.deps.run }, {
			repairId: target,
			reason: "管理员 /reflect rollback",
			manual: true,
		});
		if (!tx) return `${ICON.warn} 未找到可回滚的发布记录${target ? `（${target}）` : ""}。`;
		if (tx.phase !== "rolled-back") return `${ICON.error} ${tx.rollbackReason ?? "回滚未完成，事务已保留。"}`;
		const { logEvolution } = await import("../evolution.ts");
		logEvolution(this.deps.config, "self-repair-manual-rollback", `人工回滚 ${tx.repairId}（${tx.project}）`);
		if (tx.project === "self") {
			await this.deps.push(chatKey, `${ICON.ok} 人工回滚已执行（${tx.repairId}）：恢复 ${tx.fromCommit?.slice(0, 10) ?? "备份版本"}，即将重启验证。`);
			this.scheduleRestart();
			return `${ICON.ok} 回滚完成，服务重启中。`;
		}
		archiveTransaction(this.deps.config.stateDir, { ...tx, phase: "rolled-back" });
		await this.deps.push(chatKey, `${ICON.ok} 外部项目 ${tx.project} 已人工回滚（${tx.repairId}）：恢复 ${tx.fromCommit?.slice(0, 10) ?? "基线版本"}（MiniPiBot 无需重启）。`);
		return `${ICON.ok} 外部项目 ${tx.project} 回滚完成。`;
	}
}
