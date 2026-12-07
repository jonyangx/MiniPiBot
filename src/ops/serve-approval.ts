import { exec } from "node:child_process";
import { promisify } from "node:util";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { createOneShotAsk, type BotModel } from "../agent/session.ts";
import type { WeComBotClient } from "../channel/wecom.ts";
import { ApprovalGate, approvalOutcomeNote, formatExecutedReply, shouldResumeOnApproval, type ApprovalTelemetry } from "../chat/approval.ts";
import { ApprovalEnvelopes } from "../chat/approval-envelope.ts";
import { ApprovalRules } from "../chat/approval-rules.ts";
import { ApprovalStats } from "../chat/approval-stats.ts";
import { ApprovalUndoStore } from "../chat/approval-undo.ts";
import { createCodingBashGate, trustFor } from "../chat/assembly.ts";
import { logEvolution } from "../chat/evolution.ts";
import type { ChatRouter } from "../chat/router.ts";
import type { SelfRepairManager } from "../chat/self-repair/repair.ts";
import { TaskWorkOrders } from "../chat/task-workorder.ts";
import { ICON, icon } from "../chat/ui.ts";
import type { AppConfig } from "../config/config.ts";
import { log } from "../infra/logger.ts";
import type { CodingWorkspace } from "../infra/workspaces.ts";
import { resolveCodingBackend } from "../../tools/coding-backend.ts";
import { gateOnlyApprovalNote, resolveCodingSandbox, type CodingSandbox } from "../../tools/coding-sandbox.ts";
import { createScriptRepair, executeShellScript } from "../../tools/script-shell.ts";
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

	const approvalGate = adminApproval
		? new ApprovalGate({
			stateDir: config.stateDir,
			isAllowed: (meta) => trustFor(meta, config) === "admin",
			pendingTtlMs: config.approvalTtlMs,
			sandboxNote: () => gateOnlyApprovalNote(config),
			push: pushApprovalCard,
			executeCoding: async (command, snapshot) => {
				try {
					const chunks: Buffer[] = [];
					const backend = resolveCodingBackend(config);
					const result = await backend.run(command, {
						cwd: snapshot.cwd, timeoutMs: snapshot.timeoutMs,
						onData: (data: Buffer) => chunks.push(data),
					});
					const output = Buffer.concat(chunks).toString("utf8").trimEnd();
					const ok = result.exitCode === 0 || result.exitCode === null;
					return formatExecutedReply({
						command, output, ok,
						reason: ok ? undefined : `退出码 ${result.exitCode}`,
						stateDir: config.stateDir, maxChars: config.toolResultMaxChars,
					});
				} catch (error) {
					return `${ICON.error} 编码命令执行失败：${(error as Error).message.slice(0, 200)}`;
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
				const envelope = approvalEnvelopes?.register(plan.chatKey, plan, workspaceRegistry.get(plan.chatKey)?.root() ?? plan.paths[0] ?? config.stateDir);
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
			mountGranted: (host) => sandbox.authority.isGranted(host),
			executeMount: async (mount) => {
				const rule = sandbox.authority.grant(mount.command, mount.mode, { scope: mount.scope });
				const scopeLabel = mount.scope === "always" ? "永久" : mount.scope === "session" ? "本会话" : "本次";
				return `${ICON.ok} 已授权挂载：${mount.command} → ${rule.sandbox}（${mount.mode === "rw" ? "读写" : "只读"}，${scopeLabel}）。沙箱内以 ${rule.sandbox} 访问；目录内敏感文件仍被遮蔽。`;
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
						cwd: config.stateDir, windowsHide: true,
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
			bashGateFor: (chatKey, fromUserid) => createCodingBashGate(config, runtime, approvalGate, { chatKey, fromUserid, isGroup: false }),
		});
	}

	/** 重启恢复待批：按 chatKey 分组推送，防止多管理员间泄漏彼此的待批命令。 */
	const restoreOnBoot = (): void => {
		if (!approvalGate || !client) return;
		const recovery = approvalGate.restorePersisted();
		const byChat = new Map<string, typeof recovery.restored>();
		for (const item of recovery.restored) {
			const group = byChat.get(item.chatKey) ?? [];
			group.push(item);
			byChat.set(item.chatKey, group);
		}
		for (const [chatKey, items] of byChat) {
			const lines = items.slice(0, 10).map((p) => `#${p.seq} \`${p.command.replaceAll("`", "'").slice(0, 80)}\``).join("\n");
			void pushApprovalCard?.(chatKey, `${ICON.info} 服务重启完成，以下待批请求已恢复（发起它们的子会话已随重启结束——批准后将在原工作区按原上下文执行并回执）：\n${lines}\n回复 /approve <编号>、/approve all，或 /deny all 全部取消。`);
		}
		for (const v of recovery.voided.slice(0, 5)) {
			void pushApprovalCard?.(v.chatKey, `${ICON.warn} 服务重启导致待批请求失效（voided-by-restart，未执行）：${v.kind === "plan" ? "任务计划" : v.kind} \`${v.command.slice(0, 80)}\`。请让 bot 重新发起。`);
		}
	};

	return {
		sandbox, approvalStats, approvalRules, approvalEnvelopes, approvalUndo,
		approvalGate, workOrders, pushApprovalCard, registerWorkspace, restoreOnBoot,
	};
}
