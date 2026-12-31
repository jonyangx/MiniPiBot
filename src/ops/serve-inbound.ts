import { readableError } from "../infra/error-message.ts";
import { resolveCodingSandbox } from "../../tools/coding-sandbox.ts";
import { stopCodingJobs } from "../../tools/job-process.ts";
import { isMediaEditReady } from "../../tools/media.ts";
import fs from "node:fs";
import path from "node:path";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { BotModel } from "../agent/session.ts";
import { createAttachmentInbox } from "../channel/attachment-service.ts";
import type { WeComBotClient } from "../channel/wecom.ts";
import type { ApprovalGate } from "../chat/approval.ts";
import type { ApprovalEnvelopes } from "../chat/approval-envelope.ts";
import type { ClarifyService } from "../chat/clarify.ts";
import { trustFor } from "../chat/assembly.ts";
import type { MemoryAdmin } from "../chat/memory-admin.ts";
import type { MemoryCandidates } from "../chat/memory-candidates.ts";
import type { MemoryHistory } from "../chat/memory-history.ts";
import { resolveVisionModel } from "../chat/model-roles.ts";
import type { ChatRouter } from "../chat/router.ts";
import type { ActiveCodingTracker } from "../chat/coding-tracker.ts";
import type { SelfRepairManager } from "../chat/self-repair/repair.ts";
import type { SessionIndexStore } from "../chat/session-index.ts";
import type { TaskWorkOrders } from "../chat/task-workorder.ts";
import { ICON } from "../chat/ui.ts";
import type { AppConfig } from "../config/config.ts";
import { pairedAdmins } from "../config/pairing.ts";
import { redactText } from "../infra/redact.ts";
import { scrubTaskText } from "./task-notify.ts";
import { log } from "../infra/logger.ts";
import type { HookPayload } from "./hooks.ts";
import { parseSystemCommand, parseTrashCommand, renderTrashListReply, renderTrashRestoreReply, renderTrashSummaryReply, systemCommandReply, type OpsDeps } from "./ops.ts";
import { listEntries, restoreEntry } from "../infra/trash.ts";
import type { WorkflowScheduler } from "./workflow-scheduler.ts";
import { parseTasksCommand, panelBoardSummary, renderTasksDomain, renderTasksOverview, TASKS_USAGE, type TasksStatusDeps } from "./tasks-status.ts";
import { handleEaseCommand, parseEaseCommand } from "./ease-watch.ts";
import { parseTodoCommand, renderTodoReply, TaskPanelStore } from "../chat/task-panel.ts";
import { managedScopeRef } from "../chat/tool-assembly.ts";

export interface InboundDeps {
	changeWatch?: import("./change-watch.ts").ChangeWatch;
	inboxStatus?: (chatKey: string) => import("./inbox-status.ts").InboxStatus;
	orcaBridge?: import("./orca-bridge.ts").OrcaBridgeHandle | null;
	healthReport?: () => string;
	config: AppConfig;
	runtime: { modelRuntime: ModelRuntime; model: BotModel };
	client: WeComBotClient | null;
	router: ChatRouter;
	approvalGate?: ApprovalGate;
	approvalEnvelopes?: ApprovalEnvelopes;
	/** BRD-034：问题答复路由（审批 handleText 之后拦截 /clarify 族与裸数字快捷答复）。 */
	clarify?: ClarifyService;
	/** BRD-051 R3：/steer 转向指令缓冲（stage-0 入队；/stop 清该会话、/clear 全清）。 */
	steerBuffer?: import("../chat/steer-buffer.ts").SteerBuffer;
	/** BRD-040 R2：实时在途 `/code` 任务表（运行期只读旁路 + /stop 中止后台任务）。 */
	codingTracker?: ActiveCodingTracker;
	/** BRD-049 R1：/tasks 宿主直答的五域只读聚合数据源。 */
	tasksStatus?: TasksStatusDeps;
	/** BRD-052 盯守登记面：/ease watch|unwatch|status（仅单聊管理员，stage-0 宿主直答）。 */
	easeBridge?: import("./ease-bridge.ts").EaseBridgeHandle | null;
	workflows?: WorkflowScheduler;
	workOrders?: TaskWorkOrders;
	selfRepair?: SelfRepairManager;
	memoryCandidates: MemoryCandidates;
	memoryHistory?: MemoryHistory;
	/** BRD-017 R2：会话索引——/clear 清盘 sessions/ 后必须一并作废内存条目（防 flush 复活已删数据）。 */
	sessionIndex?: SessionIndexStore;
	memoryAdmins: Map<string, Promise<MemoryAdmin>>;
	lastTrust: Map<string, string>;
	/** 系统 ops 依赖（不含 restart——重启按消息在下方逐条注入，回复送达后才触发）。 */
	opsDeps: OpsDeps;
	/** 独立重启器（update=true 走 /update 事务启动验证链）。 */
	restart: (update: boolean) => Promise<boolean>;
	/** 在途运维操作（reply 后动作；shutdown 等它跑完再停通道）。 */
	opsInFlight: Set<Promise<void>>;
	isStopping: () => boolean;
	/** /update 候选启动验证期间（confirm 前）拒收新消息。 */
	isCandidateBoot?: () => boolean;
	emitHook: (payload: HookPayload) => void;
}

/**
 * 装配企微入站通道与附件收件箱，处理 /stop、/clear（带互斥屏障）、系统命令、信任升级与主路由。
 */
export async function startInboundChannel(deps: InboundDeps): Promise<{
	inbox?: ReturnType<typeof createAttachmentInbox>;
}> {
	const {
		config, runtime, client, router, approvalGate, approvalEnvelopes, clarify, codingTracker,
		tasksStatus, workflows, workOrders, selfRepair, memoryCandidates, memoryHistory, sessionIndex,
		memoryAdmins, lastTrust, opsDeps, restart, opsInFlight, isStopping, isCandidateBoot, emitHook,
		steerBuffer, easeBridge,
	} = deps;

	const refreshTrust = (m: { chatKey: string; isGroup: boolean; fromUserid: string }) => {
		const prior = lastTrust.get(m.chatKey);
		if (!prior || m.isGroup) return;
		const current = trustFor(m, config);
		if (prior === current) return;
		if (current === "admin") {
			if (router.retireIfIdle(m.chatKey)) lastTrust.delete(m.chatKey);
		} else if (prior === "admin" || prior === "all-users") {
			router.revoke(m.chatKey);
			stopCodingJobs(config, m.chatKey);
			for (const active of codingTracker?.listByChat(m.chatKey) ?? []) {
				codingTracker?.abort(active.taskId, m.chatKey);
			}
			resolveCodingSandbox(config).authority.revokeChat(m.chatKey);
			lastTrust.delete(m.chatKey);
			approvalEnvelopes?.end(m.chatKey);
			workOrders?.stop(m.chatKey);
			selfRepair?.stop(m.chatKey);
		}
	};

	const inbox = client ? createAttachmentInbox(config, runtime, {
		notify: ({ fromUserid }, text) => client.pushMarkdown(fromUserid, text),
		selectedModel: ({ chatKey }) => router.selectedModel(chatKey),
		visionModel: () => resolveVisionModel(config, runtime.modelRuntime),
		visionTurn: async ({ message, file, caption, signal }) => {
			if (message.isGroup || clearing || isStopping()) return null;
			if (!file.imageMime) return null;
			const vision = resolveVisionModel(config, runtime.modelRuntime);
			const canEdit = isMediaEditReady(config);
			if (!vision && !canEdit) return null;
			const images = vision
				? [{ type: "image" as const, mimeType: file.imageMime, data: await fs.promises.readFile(file.file, { signal, encoding: "base64" }) }]
				: undefined;
			if (signal?.aborted || clearing || isStopping()) return null;
			refreshTrust(message);
			if (trustFor(message, config) !== "admin") return null;
			const input = canEdit && !caption.trimStart().startsWith("/")
				? `【当前会话附件图片 · 宿主注入】ref=att:${file.id}（${file.imageMime}，${Math.max(1, Math.round(file.bytes / 1024))} KB）。如需换背景或编辑图片，请先通过 tool_search 查找 media 工具再调用 media(op="edit_image", sourceImage="att:${file.id}", prompt="...")；若仅询问图片内容请直接回答。\n\n${caption}`
				: caption;
			return await router.handle(message.chatKey, input, { isGroup: false, fromUserid: message.fromUserid }, {
				...(images ? { images } : {}), signal,
			});
		},
	}) : undefined;

	await inbox?.restore();

	let clearing = false;
	let restartQueued = false;
	client?.start(async (m) => {
		if (isStopping()) return `${ICON.warn} 服务正在关闭，请稍后重试。`;
		if (clearing) return `${ICON.warn} 正在清空会话，请稍候重试。`;
		if (isCandidateBoot?.()) return `${ICON.info} 更新后正在启动，请稍后重试。`;
		const started = Date.now();
		try {
			refreshTrust(m);
			if (/^\/watch(?:\s|$)/i.test(m.text.trim())) {
				return await deps.changeWatch?.handleText(m) ?? "变化订阅未接入。";
			}
			if (/^\/health$/i.test(m.text.trim())) {
				if (m.isGroup || trustFor(m, config) !== "admin") return `${ICON.warn} /health 仅单聊管理员可用。`;
				return deps.healthReport?.() ?? "健康监控未接入。";
			}
			const action = /^\/orca\s+(reply|allow|deny)\b(?:\s+(\S+)(?:\s+([\s\S]+))?)?$/i.exec(m.text.trim());
			if (action || /^\/inbox$/i.test(m.text.trim())) {
				if (m.isGroup || trustFor(m, config) !== "admin") return "仅单聊管理员可用。";
				if (!action) return deps.inboxStatus?.(m.chatKey).render() ?? "收件箱未接入。";
				if (!action[2]) return "请从 /inbox 复制事项编号。";
				return deps.orcaBridge?.respond?.(m.chatKey, action[1]!.toLowerCase(), action[2], action[3] ?? "") ?? "Orca 桥未启用。";
			}
			const approvalReply = await approvalGate?.handleText(m, m.text);
			if (approvalReply != null) return approvalReply;
			// BRD-034：问题答复路由（审批先行——裸数字到此处即审批未认领；并存时澄清不猜数字）。
			const clarifyReply = clarify?.handleText(m, m.text);
			if (clarifyReply != null) return clarifyReply;
			const scheduledReply = await workflows?.handleText(m, m.text);
			if (scheduledReply != null) return scheduledReply;
			const attachmentReply = await inbox?.handleText(m, m.text);
			if (attachmentReply != null) return attachmentReply;

			if (m.text.trim().toLowerCase() === "/stop") {
				const stoppedOrder = workOrders?.stop(m.chatKey) ?? false;
				const stoppedRepair = selfRepair?.stop(m.chatKey) ?? false;
				const stoppedTurn = router.stop(m.chatKey);
				const stoppedJobs = stopCodingJobs(config, m.chatKey);
				let stoppedBgCoding = false;
				for (const active of codingTracker?.listByChat(m.chatKey) ?? []) {
					if (codingTracker?.abort(active.taskId, m.chatKey)) stoppedBgCoding = true;
				}
				// BRD-050 R4 + BRD-043 R6：/stop 无条件作废当前会话的 bash 与 orca 自动放行信封
				//（空闲态或后台任务态 router.stop() 返回 false 时原 onStop 不会触发）。
				const voidedEnvelope = approvalEnvelopes?.void(m.chatKey) ?? false;
				// BRD-051 R3：/stop 即作废未消费转向指令（生命周期不越过任务生命周期）。
				steerBuffer?.drain(m.chatKey);
				if (stoppedOrder || stoppedRepair || stoppedTurn || stoppedJobs || stoppedBgCoding) return `${ICON.stop} 已发送停止指令，正在结束当前处理。`;
				if (voidedEnvelope) return `${ICON.stop} 已作废当前会话的自动放行信封。`;
				return `${ICON.info} 当前没有正在处理的任务。`;
			}

			// BRD-051 R3：/steer 中途转向 stage-0 宿主直答（管理员单聊；忙时入槽，编码检查点消费）。
			if (/^\/steer(?:\s|$)/i.test(m.text.trim())) {
				if (m.isGroup || trustFor(m, config) !== "admin") return `${ICON.warn} /steer 仅单聊管理员可用。`;
				const steerText = m.text.trim().replace(/^\/steer\s*/i, "").trim();
				if (!steerText) return `用法：/steer <补充/纠偏指令>（≤500 字；在途编码任务的工具返回/验证修复边界消费一次）`;
				const active = codingTracker?.listByChat(m.chatKey) ?? [];
				if (!active.length) return `${ICON.info} 当前无在途编码任务，请直接发送消息即可（转向指令不入槽，防残留污染下一轮）。`;
				const external = [...new Set(active.filter((t) => t.engine !== "pi").map((t) => t.engine ?? "external"))];
				if (external.length >= active.length) {
					return `${ICON.info} 当前在途任务运行在外部引擎 ${external.join("/")}，不支持轮内注入；可发 /stop 中止重派，或对 Orca 任务用 orca_exec 发邮件追补。`;
				}
				if (!steerBuffer) return `${ICON.warn} 转向缓冲未接入（服务形态缺依赖）。`;
				const redacted = scrubTaskText(redactText(steerText), config.stateDir);
				const pushed = steerBuffer.push(m.chatKey, redacted);
				if (!pushed.ok) return `${ICON.warn} ${pushed.reason}`;
				return `${ICON.ok} 已记录转向指令（${steerBuffer.pending(m.chatKey)} 条未消费），将在工具返回/验证修复边界注入执行（如需立即强停请发 /stop）。`;
			}

			// BRD-040 R2：`/code status` 与 `/status` 只读监控旁路（绕过 router 队列与 workspace 锁）。
			if (!m.isGroup && codingTracker) {
				const active = codingTracker.listByChat(m.chatKey);
				if (active.length) {
					const trimmed = m.text.trim();
					const codeStatusMatch = /^\/code\s+status(?:\s+(\S+))?$/i.exec(trimmed);
					const isStatus = /^\/status$/i.test(trimmed) && router.isBusy(m.chatKey);
					if (codeStatusMatch || isStatus) {
						if (trustFor(m, config) === "admin") {
							const reqId = codeStatusMatch?.[1];
							const matched = reqId ? active.filter((t) => t.taskId === reqId) : active;
							if (matched.length) {
								const header = isStatus ? `${ICON.info} 当前会话正在执行 /code（以下为实时只读快照，不等待队列）：\n` : "";
								return header + matched.map((t) => codingTracker.renderSnapshot(t)).join("\n\n");
							}
						}
					}
				}
			}

			if (m.text.trim().toLowerCase() === "/clear") {
				if (m.isGroup) return `${ICON.warn} /clear 仅单聊管理员可用。`;
				const admins = new Set([...config.adminUserids, ...pairedAdmins(config.stateDir)]);
				if (!admins.has(m.fromUserid)) return `${ICON.warn} 仅管理员可执行 /clear。`;
				if (clearing) return `${ICON.warn} 正在清空会话，请稍候重试。`;
				clearing = true;
				try {
					const draining = router.clearAll();
					approvalGate?.clear();
					stopCodingJobs(config);
					for (const active of codingTracker?.listAll() ?? []) {
						codingTracker?.abort(active.taskId, active.chatKey);
					}
					resolveCodingSandbox(config).authority.clearTemporary();
					await draining;
					router.clearNotes();
					// BRD-051 R3：/clear 全量清空转向指令（绝不残留）。
					steerBuffer?.clearAll();
					approvalEnvelopes?.voidAll();
					memoryCandidates.invalidateAll();
					memoryAdmins.clear();
					lastTrust.clear();
					// BRD-017 R2：sessions/ 清盘后同步作废索引内存——防下次 flush 复活已删数据。
					sessionIndex?.clear();
					const sessionsDir = path.join(config.stateDir, "sessions");
					try {
						fs.rmSync(sessionsDir, { recursive: true, force: true });
						fs.mkdirSync(sessionsDir, { recursive: true });
					} catch (error) {
						log.warn("[ops] /clear session files cleanup failed:", error);
						return `${ICON.warn} 内存会话已清理，持久化记录删除失败，请重试。`;
					}
					try { await memoryHistory?.clearAll(true); }
					catch (error) {
						log.warn("[ops] /clear history index cleanup failed:", error);
						return `${ICON.warn} 会话记录已清理，历史索引清理失败，请重试。`;
					}
					log.info("[ops] /clear executed", { by: m.fromUserid });
					emitHook({ event: "command", text: m.text, chatKey: m.chatKey, isGroup: m.isGroup });
					return `${ICON.ok} 已清空所有会话（在途轮已收尾、持久化记录已删除）。下一条消息将开启全新会话。`;
				} catch (error) {
					log.error("[ops] /clear failed:", error);
					return `${ICON.error} 清理会话失败：${readableError(error).slice(0, 200)}`;
				} finally {
					clearing = false;
				}
			}

			emitHook({ event: "message", text: m.text, chatKey: m.chatKey, isGroup: m.isGroup });
			// [修改] /trash 宿主直答分派（模型不可直达——R5 安全红线）：仅单聊管理员
			// （/clear 同款 admins 判定 = env ∪ pairings.json）；summary/list/restore 三式，
			// 聊天内无 purge（UC-009 仅 CLI，BR-018）。解析与渲染经 ops.ts 单点
			// （parseTrashCommand/renderTrash*），注册表消费与 CLI 同源（listEntries/restoreEntry）。
			// 关闭态恒等回执「未启用」（BR-005）；恢复冲突零覆盖并逐项明细（BR-017）。
			// 用例文档：docs/domains/002-reversible-deletion/usecases/003-restore-observability/usecase.md
			{
				const trashCommand = parseTrashCommand(m.text);
				if (trashCommand) {
					if (m.isGroup) return `${ICON.warn} /trash 仅单聊管理员可用。`;
					const trashAdmins = new Set([...config.adminUserids, ...pairedAdmins(config.stateDir)]);
					if (!trashAdmins.has(m.fromUserid)) return `${ICON.warn} 仅管理员可查看/恢复 trash 暂存。`;
					const trashCtx = { stateDir: config.stateDir, config: config.delete.trash };
					if (trashCommand.kind === "summary") {
						const entries = await listEntries(trashCtx, { limit: 200 });
						return renderTrashSummaryReply(entries, config.delete.trash);
					}
					if (trashCommand.kind === "list") {
						const entries = await listEntries(trashCtx, { limit: trashCommand.limit ?? 20 });
						if ((!config.delete.trash.enabled || !(config.delete.trash.retentionDays > 0)) && entries.length === 0) {
							return `${ICON.info} trash 暂存未启用（delete.trash.enabled=false 或 retentionDays=0；合法稳态）。`;
						}
						return renderTrashListReply(entries, config.delete.trash.retentionDays);
					}
					try {
						const outcome = await restoreEntry(trashCtx, trashCommand.entryId);
						return renderTrashRestoreReply(outcome);
					} catch (error) {
						log.warn("[ops] /trash restore failed:", error);
						return `${ICON.error} 恢复失败：${readableError(error).slice(0, 200)}`;
					}
				}
			}
			// BRD-051 R4：/todo 宿主直答（仅单聊管理员——/trash 同款 admins 判定）：私有任务
			// 看板查看与快捷销项；store 与模型侧 task_panel 同 ownerScope 同一状态机（非法流转
			// 诚实回执）；忙时同样直答（看板正是要看的东西）。
			{
				const todoCommand = parseTodoCommand(m.text);
				if (todoCommand) {
					if (m.isGroup) return `${ICON.warn} /todo 仅单聊管理员可用。`;
					const todoAdmins = new Set([...config.adminUserids, ...pairedAdmins(config.stateDir)]);
					if (!todoAdmins.has(m.fromUserid)) return `${ICON.warn} 仅管理员可查看任务看板。`;
					const botId = m.chatKey.includes(":") ? m.chatKey.slice(0, m.chatKey.indexOf(":")) : "minipibot";
					const todoStore = new TaskPanelStore({
						config,
						chatKey: m.chatKey,
						ownerScope: managedScopeRef(config.stateDir, { botId, subject: m.fromUserid, entry: "wecom", chatKey: m.chatKey }),
					});
					return renderTodoReply(todoStore, todoCommand);
				}
			}
			// BRD-049 R1：/tasks 宿主直答（不经模型；仅单聊管理员——与 /trash 同款 admins
			// 判定 = env ∪ pairings.json）。五域只读聚合：本机编码 / shell_task / orca /
			// workflow / 定时任务；`/tasks <域>` 下钻单域详情。渲染单点在 tasks-status.ts
			// （parseTasksCommand / renderTasksOverview / renderTasksDomain）——服务忙时
			// 同样直答（在途任务正是要看的东西）。
			{
				const tasksCommand = parseTasksCommand(m.text);
				if (tasksCommand) {
					if (m.isGroup) return `${ICON.warn} /tasks 仅单聊管理员可用。`;
					const tasksAdmins = new Set([...config.adminUserids, ...pairedAdmins(config.stateDir)]);
					if (!tasksAdmins.has(m.fromUserid)) return `${ICON.warn} 仅管理员可查看在途任务总览。`;
					if (!tasksStatus) return `${ICON.warn} 当前服务形态未接入任务聚合（/tasks 不可用）。`;
					if (tasksCommand.kind === "help") return `${ICON.info} ${TASKS_USAGE}`;
					if (tasksCommand.kind === "domain") {
						if (tasksCommand.domain === "orca") await deps.orcaBridge?.readSync().catch(() => {});
						return renderTasksDomain(tasksStatus, tasksCommand.domain);
					}
					if (tasksCommand.kind === "history") {
						return tasksStatus.history?.render(m.chatKey, tasksCommand.mode, tasksCommand.arg, tasksStatus.workflowRuns?.()) ?? "任务历史未接入。";
					}
					await deps.orcaBridge?.readSync().catch(() => {});
					// BRD-051 R4：底部附本会话看板摘要行（空看板零噪音——panelBoardSummary 返回 undefined）。
					return renderTasksOverview(tasksStatus, Date.now(), deps.inboxStatus?.(m.chatKey).count, panelBoardSummary(config.stateDir, m.chatKey));
				}
			}
			// BRD-052 盯守登记面＋排障面（2026-12-31 补齐）：/ease 宿主直答（仅单聊管理员——
			// /tasks 同款 env ∪ pairing 门禁）。watch 经 task list --json 确定性解析 sessionId
			// 登记桥盯守（终态即停）；status 渲染桥活内存态（事件档/跟踪表/推送目标缺失明示）。
			// 零模型零队列；桥未启用或通道不可用时如实回执。
			{
				const easeCommand = parseEaseCommand(m.text);
				if (easeCommand) {
					if (m.isGroup) return `${ICON.warn} /ease 仅单聊管理员可用。`;
					const easeAdmins = new Set([...config.adminUserids, ...pairedAdmins(config.stateDir)]);
					if (!easeAdmins.has(m.fromUserid)) return `${ICON.warn} 仅管理员可使用 /ease。`;
					if (!easeBridge) return `${ICON.warn} ease 桥未启用（ease.bridgeEnabled）或企微通道不可用——见 logs 与 doctor。`;
					return handleEaseCommand(easeCommand, { config, bridge: easeBridge }, m.chatKey);
				}
			}
			// 系统 slash 命令门禁：命中（单聊管理员）即宿主直答，不进 LLM 路由。
			// 重启类命令（/update、/restart）采用「回复先行重启」：此处仅置位，真实重启器在
			// 答复送达后由 afterReply 触发（/update 事务化收口——restart(update=true) 拉起的新
			// 实例经启动验证才提交事务，重启器失败即回滚）。管理员 = env ∪ pairings.json 并集，
			// 仅命中系统命令才读配对文件。
			const systemCommand = parseSystemCommand(m.text);
			if (systemCommand && !m.isGroup) {
				if (isStopping()) return `${ICON.warn} 服务正在关闭，请稍后重试。`;
				const admins = [...new Set([...config.adminUserids, ...pairedAdmins(config.stateDir)])];
				const allowed = admins.includes(m.fromUserid);
				if (allowed && restartQueued) return `${ICON.info} 服务已安排重启，请稍后重试。`;
				let restartRequested = false;
				if (allowed) {
					let replySettled!: () => void;
					const reply = new Promise<void>((resolve) => { replySettled = resolve; });
					opsInFlight.add(reply);
					m.afterReply(async () => {
						opsInFlight.delete(reply);
						replySettled();
						if (!restartRequested) return;
						try {
							if (!await restart(systemCommand === "update") && !isStopping()) {
								await client?.pushMarkdown(m.fromUserid, `${ICON.error} 重启未完成，请查看 logs/restart.log。`);
							}
						} finally { restartQueued = false; }
					});
				}
				const sysReply = await systemCommandReply(
					m.text,
					{ userid: m.fromUserid, isGroup: false },
					admins,
					{
						...opsDeps,
						restart: () => { restartQueued = true; restartRequested = true; },
						// 2026-12-22 实发：/update 全程静默 2 分钟（首帧 2 分钟后才发，企微侧
						// 静默丢弃，用户误判未生效而重发）——步骤进度接入流式气泡，首帧秒回。
						onStep: (stepName) => m.onProgress?.(`${ICON.retry} 更新进行中：${stepName}…`),
					},
				);
				if (sysReply !== null) {
					emitHook({ event: "command", text: m.text, chatKey: m.chatKey, isGroup: false });
					emitHook({ event: "turn_end", text: m.text, answer: sysReply, chatKey: m.chatKey, isGroup: false });
					return sysReply;
				}
			}

			const answer = await router.handle(m.chatKey, m.text, m);
			emitHook({ event: "turn_end", text: m.text, answer, chatKey: m.chatKey, isGroup: m.isGroup });
			return answer;
		} finally {
			log.info("[chat] turn completed", { durationMs: Date.now() - started, rss: process.memoryUsage().rss });
		}
	}, inbox ? async (meta, file) => (isStopping() || clearing)
		? `${ICON.warn} 服务暂不可用，请稍后重试。`
		: inbox.receive(meta, file) : undefined);

	return { inbox };
}
