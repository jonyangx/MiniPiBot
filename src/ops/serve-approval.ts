import { approvedVerifyChecks } from "../chat/project-verify.ts";
import { readableError } from "../infra/error-message.ts";
import fs from "node:fs";
import path from "node:path";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { createOneShotAsk, type BotModel } from "../agent/session.ts";
import type { WeComBotClient } from "../channel/wecom.ts";
import { ApprovalGate, approvalOutcomeNote, formatExecutedReply, shouldResumeOnApproval, type ApprovalTelemetry } from "../chat/approval.ts";
import { formatApprovalCommand, formatApprovalContext } from "../chat/approval-cards.ts";
import { ApprovalEnvelopes } from "../chat/approval-envelope.ts";
import { ApprovalRules } from "../chat/approval-rules.ts";
import { ApprovalStats } from "../chat/approval-stats.ts";
import { ApprovalUndoStore } from "../chat/approval-undo.ts";
import type { TrashCtx } from "../infra/trash.ts";
import { createCodingBashGate, trustFor } from "../chat/assembly.ts";
import { logEvolution } from "../chat/evolution.ts";
import type { ChatRouter } from "../chat/router.ts";
import type { SelfRepairManager } from "../chat/self-repair/repair.ts";
import { TaskWorkOrders } from "../chat/task-workorder.ts";
import { cancelUnapprovedWorkOrders } from "../chat/workorder-store.ts";
import { ICON, icon } from "../chat/ui.ts";
import type { AppConfig } from "../config/config.ts";
import { log } from "../infra/logger.ts";
import type { CodingWorkspace } from "../infra/workspaces.ts";
import { launchValidatedCommand } from "../../tools/shell-launcher.ts";
import { resolveEffectiveCodingBackend, type ExecutionSnapshot } from "../../tools/coding-backend.ts";
import { gateOnlyApprovalNote, resolveCodingSandbox, type CodingSandbox } from "../../tools/coding-sandbox.ts";
import { classifyScript, createScriptRepair, executeShellScript } from "../../tools/script-shell.ts";
import { settleAwaitingShellTasks, ShellTaskStore } from "../chat/shell-task.ts";
import type { HookPayload } from "./hooks.ts";

export interface ApprovalStackDeps {
	config: AppConfig;
	runtime: { modelRuntime: ModelRuntime; model: BotModel };
	client: WeComBotClient | null;
	scriptGuards: { sensitivePatterns: string[]; hardDeny: string[] };
	getRouter: () => ChatRouter;
	getSelfRepair: () => SelfRepairManager | undefined;
	emitHook: (payload: HookPayload) => void;
	/** BRD-050 R4：信封任务活跃探针（late-bound——serve.ts 经 holder 闭包注入，
	 *  tracker 创建晚于本函数调用也不失效）。 */
	taskActive?: (chatKey: string) => boolean;
}

export interface ApprovalStack {
	sandbox: CodingSandbox;
	approvalStats?: ApprovalStats;
	approvalRules?: ApprovalRules;
	approvalEnvelopes?: ApprovalEnvelopes;
	approvalUndo?: ApprovalUndoStore;
	approvalGate?: ApprovalGate;
	workOrders?: TaskWorkOrders;
	/** BRD-028：Shell 任务记录存储（全局单点；onOutcome 对账 + 会话装配注入）。 */
	shellTaskStore: ShellTaskStore;
	pushApprovalCard?: (chatKey: string, text: string) => void;
	registerWorkspace: (key: string, workspace: CodingWorkspace) => void;
	restoreOnBoot: () => void;
	notifyRecovered: () => Promise<void>;
}

/**
 * 装配服务审批栈（ApprovalGate / Smart Approve / CodingSandbox / TaskWorkOrders）。
 */
export function buildApprovalStack(deps: ApprovalStackDeps): ApprovalStack {
	const { config, runtime, client, scriptGuards, getRouter, getSelfRepair, emitHook, taskActive } = deps;
	const sendApprovalCard = client
		? async (chatKey: string, text: string) => {
			const separator = chatKey.indexOf(":u:");
			if (separator === -1) throw new Error("审批通知需要原单聊。");
			await client.pushMarkdown(chatKey.slice(separator + 3), text);
		}
		: undefined;
	const pushApprovalCard = sendApprovalCard
		? (chatKey: string, text: string) => {
			void sendApprovalCard(chatKey, text).catch((err: unknown) => log.warn("[approval] push failed:", (err as Error).message));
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
		// BRD-042 R4：同款脚本复批计数埋点（gate finishExecution → approval-stats.json）。
		recordScriptApproval: (sha) => approvalStats.recordScriptApproval(sha),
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
	// BRD-050 R4：taskActive 经闭包注入（late-bound——探针引用 holder，tracker 后创建亦生效）。
	const approvalEnvelopes = adminApproval ? new ApprovalEnvelopes({ taskActive }) : undefined;
	// UC-001/UC-003（001-trash-mechanism）：TrashCtx 装配单点——与 approvalUndo 同缝构造：
	// 开启（enabled 且 retentionDays>0，BR-012）时注入 ApprovalGate（卡面可恢复标注 + 捕获拦截）
	// 与 ApprovalUndoStore（BR-009 双窗移交）；关闭传 undefined，装配面零膨胀
	// （执行链判 undefined 直接跳过入桶）。BR-005：off = 现状逐字节一致。
	// BR-019：此处读 loadConfig 产物，进程生命周期内不变（配置需重启生效）。
	// 用例文档：docs/domains/002-reversible-deletion/usecases/001-trash-capture/usecase.md
	const builtinTrashRoots = [
		path.join(config.stateDir, "tmp", "coding"),
		...(config.orca.userDataPath ? [config.orca.userDataPath] : []),
		...(config.delete.trash.roots ?? []),
	].filter((r, i, arr) => Boolean(r) && arr.indexOf(r) === i);
	const trashCtx: TrashCtx | undefined = config.delete.trash.enabled && config.delete.trash.retentionDays > 0
		? { stateDir: config.stateDir, config: { ...config.delete.trash, roots: builtinTrashRoots }, includeWorkspaceRoot: true }
		: undefined;
	const approvalUndo = adminApproval ? new ApprovalUndoStore({ stateDir: config.stateDir, trash: trashCtx }) : undefined;

	const workspaceRegistry = new Map<string, CodingWorkspace>();
	const registerWorkspace = (key: string, workspace: CodingWorkspace): void => {
		workspaceRegistry.delete(key);
		workspaceRegistry.set(key, workspace);
		while (workspaceRegistry.size > 64) {
			const oldest = workspaceRegistry.keys().next().value!;
			workspaceRegistry.delete(oldest);
		}
	};

	// BRD-028：Shell 任务记录存储（全局单点；gate.onOutcome 对账 + 会话装配经 ApprovalStack 传递）。
	const shellTaskStore = new ShellTaskStore(config.stateDir);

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
			push: sendApprovalCard,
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
			trash: trashCtx,
			pendingMax: config.approvalPendingMax,
			waitLimit: config.approvalWaitLimit,
			executePlan: async (plan) => {
				// BRD-043 R6：orca 派发信封分支（envelopeKind="orca"——注册 orchestration 族信封，无工作区/路径约束）。
				if (plan.envelopeKind === "orca") {
					const orcaEnvelope = approvalEnvelopes?.registerOrca(plan.chatKey, { goal: plan.goal, families: plan.expectedCommands });
					if (!orcaEnvelope) return `${ICON.warn} Orca 计划已批准，但无可入族（worker-start/reply/gate-resolve）——信封未注册，命令将逐条审批。`;
					return `${ICON.ok} Orca 派发信封已生效（${Math.round((orcaEnvelope.expires - Date.now()) / 60_000)} 分钟内）：命中「${orcaEnvelope.families.join("、")}」族的 orca_exec 变更命令自动放行；高危族与信封外命令仍逐条审批。/stop 作废信封。`;
				}
				// BRD-052 R7：ease 答复信封分支（envelopeKind="ease"——答复族钉单一 sessionId）。
				if (plan.envelopeKind === "ease") {
					const easeEnvelope = plan.easeSessionId
						? approvalEnvelopes?.registerEase(plan.chatKey, { goal: plan.goal, sessionId: plan.easeSessionId })
						: undefined;
					if (!easeEnvelope) return `${ICON.warn} Ease 计划已批准，但缺少有效 sessionId——信封未注册，答复将逐条审批。`;
					return `${ICON.ok} Ease 答复信封已生效（${Math.round((easeEnvelope.expires - Date.now()) / 60_000)} 分钟内）：会话 ${easeEnvelope.sessionId.slice(0, 12)} 的答复族（task answer/session answer）自动放行；其它 ease 变更仍逐条审批。/stop 作废信封。`;
				}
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
				// BRD-028：审批 deny/expire/supersede → 结算等待中的 Shell 任务步（任务 ID 关联事实）。
				settleAwaitingShellTasks(shellTaskStore, event);
				if ((!config.approvalResume && !event.denyReason) || !shouldResumeOnApproval(event)) return;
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
				// 重启恢复后 workspaceRegistry 尚未重建（undefined）时，只要原工作区目录仍在磁盘即允许授权
				//（与 command 快照 snapshotInvalidReason 同口径）；仅当当前已切到其他工作区或目录消失时拒绝。
				const currentRoot = workspaceRegistry.get(mount.chatKey)?.root();
				if (!sandbox.active || !mount.workspaceRoot || (currentRoot !== undefined && currentRoot !== mount.workspaceRoot) || !fs.existsSync(mount.workspaceRoot)) {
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
				// BRD-028 R2：审批后执行与直跑共用统一已校验 argv 启动器（原 execP 走 shell 解释——
				// 与 run_whitelisted_command 参数语义不一致；此处命令均先经 classifyCommand 门禁，
				// 元字符已在上游拒绝，按 argv 直跑安全）。
				const result = await launchValidatedCommand(command, {
					cwd: config.stateDir,
					timeoutMs: config.turnTimeoutMs,
					maxBuffer: 4 * 1024 * 1024,
				});
				if (result.aborted) {
					return { reply: `${ICON.warn} 命令已中止，未产生完整回执。`, exitCode: undefined, terminal: "cancelled" as const };
				}
				const output = result.output.trimEnd();
				if (result.killed) {
					return { reply: `${ICON.error} 命令执行超时已终止。`, exitCode: null, terminal: "timed_out" as const };
				}
				if (result.exitCode !== 0) {
					return {
						...formatExecutedReply({
							command, output, ok: false,
							reason: result.exitCode === null ? "进程被信号终止" : `退出码 ${result.exitCode}`,
							stateDir: config.stateDir, maxChars: config.toolResultMaxChars,
						}),
						exitCode: result.exitCode,
						...(result.exitCode === null ? { terminal: "tool_error" as const } : {}),
					};
				}
				return {
					...formatExecutedReply({
						command, output, ok: true,
						stateDir: config.stateDir, maxChars: config.toolResultMaxChars,
					}),
					exitCode: 0,
				};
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
		for (const item of recovery.unknown) {
			add(item.chatKey, `#${item.seq} 已认领，重启后执行结果待核对。请先核对现场。`);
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
		approvalGate, workOrders, shellTaskStore, pushApprovalCard, registerWorkspace, restoreOnBoot, notifyRecovered,
	};
}
