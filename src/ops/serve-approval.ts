import { approvedVerifyChecks } from "../chat/project-verify.ts";
import { readableError } from "../infra/error-message.ts";
import { exec } from "node:child_process";
import fs from "node:fs";
import { promisify } from "node:util";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { createOneShotAsk, type BotModel } from "../agent/session.ts";
import type { WeComBotClient } from "../channel/wecom.ts";
import { ApprovalGate, approvalOutcomeNote, formatExecutedReply, shouldResumeOnApproval, type ApprovalTelemetry } from "../chat/approval.ts";
import { formatApprovalCommand, formatApprovalContext } from "../chat/approval-cards.ts";
import { ApprovalEnvelopes } from "../chat/approval-envelope.ts";
import { ApprovalRules } from "../chat/approval-rules.ts";
import { ApprovalStats } from "../chat/approval-stats.ts";
import { ApprovalUndoStore } from "../chat/approval-undo.ts";
import { createCodingBashGate, trustFor } from "../chat/assembly.ts";
import { logEvolution } from "../chat/evolution.ts";
import type { ChatRouter } from "../chat/router.ts";
import type { SelfRepairManager } from "../chat/self-repair/repair.ts";
import { TaskWorkOrders } from "../chat/task-workorder.ts";
import { cancelUnapprovedWorkOrders } from "../chat/workorder-store.ts";
import { ICON, icon } from "../chat/ui.ts";
import type { AppConfig } from "../config/config.ts";
import { log } from "../infra/logger.ts";
import { hostShellEnv } from "../infra/platform.ts";
import type { CodingWorkspace } from "../infra/workspaces.ts";
import { resolveEffectiveCodingBackend, type ExecutionSnapshot } from "../../tools/coding-backend.ts";
import { gateOnlyApprovalNote, resolveCodingSandbox, type CodingSandbox } from "../../tools/coding-sandbox.ts";
import { classifyScript, createScriptRepair, executeShellScript } from "../../tools/script-shell.ts";
import type { HookPayload } from "./hooks.ts";

const execP = promisify(exec);

export interface ApprovalStackDeps {
	config: AppConfig;
	runtime: { modelRuntime: ModelRuntime; model: BotModel };
	client: WeComBotClient | null;
	scriptGuards: { sensitivePatterns: string[]; hardDeny: string[] };
	getRouter: () => ChatRouter;
	getSelfRepair: () => SelfRepairManager | undefined;
	emitHook: (payload: HookPayload) => void;
}

export interface ApprovalStack {
	sandbox: CodingSandbox;
	approvalStats?: ApprovalStats;
	approvalRules?: ApprovalRules;
	approvalEnvelopes?: ApprovalEnvelopes;
	approvalUndo?: ApprovalUndoStore;
	approvalGate?: ApprovalGate;
	workOrders?: TaskWorkOrders;
	pushApprovalCard?: (chatKey: string, text: string) => void;
	registerWorkspace: (key: string, workspace: CodingWorkspace) => void;
	restoreOnBoot: () => void;
	notifyRecovered: () => Promise<void>;
}

/**
 * 装配服务审批栈（ApprovalGate / Smart Approve / CodingSandbox / TaskWorkOrders）。
 */
export function buildApprovalStack(deps: ApprovalStackDeps): ApprovalStack {
	const { config, runtime, client, scriptGuards, getRouter, getSelfRepair, emitHook } = deps;
	const pushApprovalCard = client
		? (chatKey: string, text: string) => {
			if (!chatKey.includes(":u:")) return;
			void client.pushMarkdown(chatKey.slice(chatKey.indexOf(":u:") + 3), text)
				.catch((err: unknown) => log.warn("[approval] push failed:", (err as Error).message));
		}
		: undefined;

	const adminApproval = Boolean(client && config.approvalMode === "admin");
	const approvalStats = adminApproval
		? new ApprovalStats({ stateDir: config.stateDir, cardRatePerMin: config.approvalCardRatePerMin })
		: undefined;
	const approvalTelemetry: ApprovalTelemetry | undefined = approvalStats ? {
		noteCardPushed: (key) => approvalStats.noteCardPushed(key),
		nextCardDelay: (key) => approvalStats.nextCardDelay(key),
		noteApprove: (key, latencyMs) => approvalStats.noteApprove(key, latencyMs),
		recordDecision: (kind, durationMs) => approvalStats.recordDecision(kind, durationMs),
		recordCardIssued: () => approvalStats.recordCardIssued(),
		recordReviewerAgreement: (match) => approvalStats.recordReviewerAgreement(match),
		recordFamilyDecision: (family, workspaceRoot, approved) => approvalStats.recordFamilyDecision(family, workspaceRoot, approved),
		familyCounts: (family, workspaceRoot, windowMs) => approvalStats.familyCounts(family, workspaceRoot, windowMs),
		summary: (days) => approvalStats.summary(days),
	} : undefined;

	const approvalRules = adminApproval
		? new ApprovalRules({
			stateDir: config.stateDir,
			stats: approvalStats,
			onLedger: (kind, detail) => { try { logEvolution(config, kind, detail); } catch { /* 账本失败不影响审批流 */ } },
		})
		: undefined;
	const approvalEnvelopes = adminApproval ? new ApprovalEnvelopes() : undefined;
	const approvalUndo = adminApproval ? new ApprovalUndoStore({ stateDir: config.stateDir }) : undefined;

	const workspaceRegistry = new Map<string, CodingWorkspace>();
	const registerWorkspace = (key: string, workspace: CodingWorkspace): void => {
		workspaceRegistry.delete(key);
		workspaceRegistry.set(key, workspace);
		while (workspaceRegistry.size > 64) {
			const oldest = workspaceRegistry.keys().next().value!;
			workspaceRegistry.delete(oldest);
		}
	};

	let workOrders: TaskWorkOrders | undefined;
	// BRD-004：编码沙箱（静态 sandbox.json 加载 + 授权表；invalid 配置此处抛错拒启——fail-closed）。
	const sandbox = resolveCodingSandbox(config);

	const resolveApprovalBackend = (snapshot: ExecutionSnapshot, signal?: AbortSignal, chatKey?: string) => {
		const access = chatKey ? { chatKey, workspaceRoot: snapshot.workspaceRoot } : undefined;
		const backend = resolveEffectiveCodingBackend(config, access);
		return backend.bindApprovalTarget?.(snapshot.cwd, signal) ?? backend;
	};
	const codingBackendChanged = (snapshot: ExecutionSnapshot, backend: ReturnType<typeof resolveEffectiveCodingBackend>): boolean =>
		backend.name !== snapshot.backend || backend.approvalTarget !== snapshot.backendTarget;

	const approvalGate = adminApproval
		? new ApprovalGate({
			stateDir: config.stateDir,
			isAllowed: (meta) => trustFor(meta, config) === "admin",
			pendingTtlMs: config.approvalTtlMs,
			sandboxNote: () => gateOnlyApprovalNote(config),
			push: pushApprovalCard,
			validateCodingBackend: async (snapshot, signal, chatKey) =>
				codingBackendChanged(snapshot, await resolveApprovalBackend(snapshot, signal, chatKey)) ? "执行后端或发行版已变更" : undefined,
			executeCoding: async (command, snapshot, signal, chatKey) => {
				try {
					if (signal?.aborted || classifyScript(command, scriptGuards) !== "run") {
						return { exitCode: 1, terminal: signal?.aborted ? "cancelled" : "rejected_security", reply: `${ICON.warn} 命令已取消或被当前执行规则拒绝，未执行。` };
					}
					const chunks: Buffer[] = [];
					const backend = await resolveApprovalBackend(snapshot, signal, chatKey);
					if (codingBackendChanged(snapshot, backend)) {
						return { exitCode: 1, terminal: "tool_error", reply: `${ICON.warn} 审批已通过，但执行后端或发行版已变更，未执行。请在当前环境重新发起审批。` };
					}
					const result = await backend.run(command, {
						cwd: snapshot.cwd, timeoutMs: snapshot.timeoutMs, signal,
						onData: (data: Buffer) => chunks.push(data),
					});
					const output = Buffer.concat(chunks).toString("utf8").trimEnd();
					const ok = result.exitCode === 0;
					const receipt = formatExecutedReply({
						command, output, ok,
						reason: ok ? undefined : result.exitCode === null ? "进程被信号终止" : `退出码 ${result.exitCode}`,
						stateDir: config.stateDir, maxChars: config.toolResultMaxChars,
					});
					return { ...receipt, exitCode: result.exitCode };
				} catch (error) {
					const detail = readableError(error);
					const terminal = signal?.aborted ? "cancelled" : detail.includes("超时") ? "timed_out" : "tool_error";
					return { exitCode: 1, terminal, reply: `${ICON.error} 编码命令执行失败：${detail.slice(0, 200)}` };
				}
			},
			resolveWorkspaceRoot: (chatKey) => {
				try { return workspaceRegistry.get(chatKey)?.root(); } catch { return undefined; }
			},
			telemetry: approvalTelemetry,
			rules: approvalRules,
			undo: approvalUndo,
			pendingMax: config.approvalPendingMax,
			waitLimit: config.approvalWaitLimit,
			executePlan: async (plan) => {
				const workspace = workspaceRegistry.get(plan.chatKey);
				if (!workspace || fs.realpathSync(workspace.root()) !== plan.workspaceRoot) {
					return `${ICON.warn} 计划提交后工作区已变更，信封未生效。请重新提交计划。`;
				}
				const envelope = approvalEnvelopes?.register(plan.chatKey, plan, plan.workspaceRoot);
				if (!envelope) return `${ICON.warn} 计划已批准，但预计命令无法解析为命令族——信封未注册，命令将逐条审批。`;
				return `${ICON.ok} 任务信封已生效（${Math.round((envelope.expires - Date.now()) / 60_000)} 分钟内）：命中「${envelope.families.join("、")}」族且路径在 ${envelope.pathPrefixes.join("、") || "（未声明）"} 内的命令自动放行；删除类/网络外发类与信封外命令仍逐条审批。/stop 作废信封。`;
			},
			resumeNotify: () => config.approvalResume,
			onOutcome: (event) => {
				const router = getRouter();
				router.note(event.chatKey, approvalOutcomeNote(event));
				workOrders?.handleApprovalOutcome(event);
				getSelfRepair()?.handleApprovalOutcome(event);
				if (!config.approvalResume || !shouldResumeOnApproval(event)) return;
				void router.resume(event.chatKey).then((reply) => {
					if (!reply) return;
					pushApprovalCard?.(event.chatKey, icon(reply, "resume"));
					emitHook({ event: "turn_end", text: "[approval-resume]", answer: reply, chatKey: event.chatKey, isGroup: false });
				}).catch((err: unknown) => log.warn("[approval] resume turn failed:", (err as Error).message));
			},
			executeTask: async (taskId) => {
				if (taskId.startsWith("rep-")) return getSelfRepair()?.executeTask(taskId) ?? `${ICON.warn} 自修流水线未启用。`;
				return workOrders?.start(taskId) ?? `${ICON.warn} 任务工作单未启用。`;
			},
			executeRepair: async (repairId) => getSelfRepair()?.executeTask(repairId) ?? `${ICON.warn} 自修流水线未启用。`,
			mountGranted: (host, chatKey, workspaceRoot, mode) => sandbox.authority.isGranted(host, workspaceRoot ? { chatKey, workspaceRoot } : undefined, mode),
			executeMount: async (mount) => {
				if (!sandbox.active || !mount.workspaceRoot || workspaceRegistry.get(mount.chatKey)?.root() !== mount.workspaceRoot) {
					throw new Error("沙箱或原工作区已变化，请重新申请挂载。");
				}
				const access = { chatKey: mount.chatKey, workspaceRoot: mount.workspaceRoot };
				const rule = sandbox.authority.grant(mount.command, mount.mode, { scope: mount.scope, access });
				const scopeLabel = mount.scope === "always" ? "永久" : mount.scope === "session" ? "本会话" : "本次";
				return `${ICON.ok} 已授权挂载：${mount.command} → ${rule.sandbox}（${mount.mode === "rw" ? "读写" : "只读"}，${scopeLabel}）。沙箱内以 ${rule.sandbox} 访问；已识别的敏感路径会在启动时遮蔽。`;
			},
			executeScript: (script) => executeShellScript({
				tmpDir: config.tmpDir,
				cwd: config.stateDir,
				timeoutMs: config.turnTimeoutMs,
				...scriptGuards,
			}, script),
			repairScript: createScriptRepair(createOneShotAsk(config, runtime), scriptGuards),
			execute: async (command) => {
				try {
					const { stdout, stderr } = await execP(command, {
						timeout: config.turnTimeoutMs, killSignal: "SIGKILL", maxBuffer: 4 * 1024 * 1024,
						cwd: config.stateDir, env: hostShellEnv(config.stateDir), windowsHide: true,
					});
					return formatExecutedReply({
						command, output: `${stdout}${stderr}`.trimEnd(), ok: true,
						stateDir: config.stateDir, maxChars: config.toolResultMaxChars,
					});
				} catch (error) {
					const err = error as { stdout?: string; stderr?: string; code?: string | number; killed?: boolean; message?: string };
					if (err.killed) return `${ICON.error} 命令执行超时已终止。`;
					return formatExecutedReply({
						command, output: `${err.stdout ?? ""}${err.stderr ?? ""}`.trimEnd(), ok: false,
						reason: err.code !== undefined && err.code !== "" ? `退出码 ${err.code}` : (err.message ?? "未知错误").slice(0, 200),
						stateDir: config.stateDir, maxChars: config.toolResultMaxChars,
					});
				}
			},
		})
		: undefined;

	if (approvalGate && client) {
		workOrders = new TaskWorkOrders({
			config,
			runtime,
			sandbox,
			approvalGate,
			getRouter,
			push: async (chatKey, text) => {
				if (chatKey.includes(":u:")) {
					await client.pushMarkdown(chatKey.slice(chatKey.indexOf(":u:") + 3), text);
				} else {
					log.info("[workorder] notification", { chatKey, text: text.slice(0, 200) });
				}
			},
			authorize: (fromUserid) => trustFor({ isGroup: false, fromUserid }, config) === "admin",
			bashGateFor: (chatKey, fromUserid) => createCodingBashGate(config, runtime, approvalGate, { chatKey, fromUserid, isGroup: false }, { envelopes: approvalEnvelopes, rules: approvalRules }),
			approvedChecksFor: (chatKey, root) => approvedVerifyChecks(config, root, approvalEnvelopes?.active(chatKey)),
		});
	}

	// Restore before accepting messages. Send only after the channel authenticates.
	const recoveryNotices: Array<{ chatKey: string; text: string }> = [];
	let notifyingRecovery = false;
	const restoreOnBoot = (): void => {
		cancelUnapprovedWorkOrders(config);
		if (!approvalGate || !client) return;
		const recovery = approvalGate.restorePersisted();
		const byChat = new Map<string, string[]>();
		const add = (chatKey: string, line: string): void => {
			const list = byChat.get(chatKey) ?? [];
			list.push(line);
			byChat.set(chatKey, list);
		};
		for (const item of recovery.restored) {
			const context = item.snapshot ? `\n${formatApprovalContext(item.snapshot)}` : "";
			add(item.chatKey, `#${item.seq} 已恢复，回复 /approve ${item.seq} 可处理。${context}\n${formatApprovalCommand(item.command)}`);
		}
		for (const item of recovery.voided) {
			add(item.chatKey, `- ${item.kind} 已作废（服务重启，未执行）：${item.command.replaceAll("`", "'").slice(0, 80)}`);
		}
		for (const [chatKey, lines] of byChat) {
			recoveryNotices.push({ chatKey, text: `${ICON.info} 服务重启后的审批状态\n${lines.join("\n")}` });
		}
	};
	const notifyRecovered = async (): Promise<void> => {
		if (!client || notifyingRecovery) return;
		notifyingRecovery = true;
		try {
			for (const notice of [...recoveryNotices]) {
				const marker = notice.chatKey.indexOf(":u:");
				const fromUserid = marker < 0 ? "" : notice.chatKey.slice(marker + 3);
				if (fromUserid && trustFor({ isGroup: false, fromUserid }, config) === "admin") {
					try { await client.pushMarkdown(fromUserid, notice.text); }
					catch (err) {
						log.warn("[approval] recovery notification failed:", (err as Error).message);
						continue;
					}
				}
				recoveryNotices.splice(recoveryNotices.indexOf(notice), 1);
			}
		} finally {
			notifyingRecovery = false;
		}
	};

	return {
		sandbox, approvalStats, approvalRules, approvalEnvelopes, approvalUndo,
		approvalGate, workOrders, pushApprovalCard, registerWorkspace, restoreOnBoot, notifyRecovered,
	};
}
