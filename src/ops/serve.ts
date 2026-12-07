import { exec } from "node:child_process";
import path from "node:path";
import fs from "node:fs";
import { promisify } from "node:util";
import { createAttachmentInbox } from "../channel/attachment-service.ts";
import { ApprovalGate, approvalOutcomeNote, formatExecutedReply, shouldResumeOnApproval, type ApprovalTelemetry } from "../chat/approval.ts";
import { ApprovalEnvelopes } from "../chat/approval-envelope.ts";
import { ApprovalRules } from "../chat/approval-rules.ts";
import { ApprovalStats } from "../chat/approval-stats.ts";
import { ApprovalUndoStore } from "../chat/approval-undo.ts";
import { buildChatToolset, configuredModelList, createChatResource, SHELL_OUTPUT_REPORT_RULE, trustFor } from "../chat/assembly.ts";
import { resolveVisionModel } from "../chat/model-roles.ts";
import { resolveImagesMediaProvider } from "../../tools/media.ts";
import { createBotRuntime, createBotSession, createOneShotAsk, runTurn } from "../agent/session.ts";
import { WeComBotClient } from "../channel/wecom.ts";
import { createGateway, type GatewayHandle } from "../gateway/index.ts";
import { CapabilityCatalog, createFileSkillResolver, fileSkillDescription } from "../gateway/catalog.ts";
import { GatewayConcurrency } from "../gateway/concurrency.ts";
import { createGlobalMemoryWatch } from "../chat/refresh.ts";
import { runDueTaskPanelActions } from "../chat/task-panel.ts";
import { reloadHotConfig } from "../config/runtime-config.ts";
import { loadConfig, type AppConfig } from "../config/config.ts";
import { recordServiceDeployment, resolveRestartStrategy, spawnRestart, spawnRestartScript } from "./service.ts";
import { startControlChannel } from "./control-channel.ts";
import { pairedAdmins } from "../config/pairing.ts";
import { createTempCleaner } from "./tmp-cleanup.ts";
import { beginRun, markCleanShutdown, markUncleanShutdown } from "./recovery.ts";
import { platformLine } from "./doctor.ts";
import { log, type LogLevel } from "../infra/logger.ts";
import { fireHooks, hooksPath, loadHooks, type HookPayload } from "./hooks.ts";
import { parseSystemCommand, readAppVersion, sourceUpdateDeps, systemCommandReply, type OpsDeps } from "./ops.ts";
import { withRuntimeLock } from "./pi-runtime.ts";
import { confirmPendingUpdateBoot, rollbackPendingUpdateBoot } from "./update-recovery.ts";
import { ChatRouter } from "../chat/router.ts";
import { defaultCommands, pairingCommand, skillCommand } from "../chat/commands.ts";
import { TaskWorkOrders } from "../chat/task-workorder.ts";
import { MemoryHistory } from "../chat/memory-history.ts";
import { MemoryCandidates } from "../chat/memory-candidates.ts";
import { createMemoryAdmin, type MemoryAdmin } from "../chat/memory-admin.ts";
import { createCodingBashGate } from "../chat/assembly.ts";
import { reflectionAsk, SkillReflection } from "../chat/skill-reflection.ts";
import { CorrectionLearning, correctionAsk } from "../chat/correction-learning.ts";
import { CommitmentTracker } from "../chat/commitments.ts";
import { Postmortem } from "../chat/postmortem.ts";
import { recordTurnFailure, SelfReflection } from "../chat/self-repair/reflection.ts";
import { SelfRepairManager } from "../chat/self-repair/repair.ts";
import { IssueStore, GovernanceStore } from "./self-repair-store.ts";
import { writeBootReady, surveyBootState } from "./boot-recovery.ts";
import { readTransaction } from "./self-repair-store.ts";
import { recordDiagnostic, setDiagnosticSink } from "../infra/diagnostics.ts";
import { correctionCommand, commitmentCommand, evolutionCommand } from "../chat/commands.ts";
import { ensureSoul } from "../chat/soul.ts";
import { loadJobs, Scheduler } from "./scheduler.ts";
import { createWorkflowRunner } from "./workflow-runner.ts";
import { WorkflowScheduler } from "./workflow-scheduler.ts";
import { WorkflowManager } from "./cronjob-manage.ts";
import { pruneOldRuntimes } from "../infra/sdk.ts";
import { ICON, icon } from "../chat/ui.ts";
import { createScriptRepair, executeShellScript, runShellScript } from "../../tools/script-shell.ts";
import { resolveCodingBackend } from "../../tools/coding-backend.ts";
import { gateOnlyApprovalNote, resolveCodingSandbox, sandboxStatusLine } from "../../tools/coding-sandbox.ts";
import { backendStatusLine } from "../../tools/coding-backend.ts";
import { logEvolution } from "../chat/evolution.ts";
import { CodingWorkspace } from "../infra/workspaces.ts";
const execP = promisify(exec);

let activeConfig: AppConfig | undefined;
let candidateStateDir: string | undefined;

/**
 * 服务主循环（前台运行直到 shutdown 退出）。src/index.ts 是自动运行薄壳，
 * cli 的 `run` 命令与编译二进制的 start 前台回退也走这里。
 */
export async function serveMain(updateStateDir?: string): Promise<void> {
	candidateStateDir = updateStateDir;
	const config = loadConfig();
	// /status 的 Version 行：repoDir 是 git 检出时读短哈希（非 git 部署回落「未知」）。
	const appVersion = readAppVersion(config.repoDir);
	const level = process.env.MINIPIBOT_LOG_LEVEL ?? "info";
	if (!["debug", "info", "warn", "error"].includes(level)) throw new Error("invalid MINIPIBOT_LOG_LEVEL");
	log.init({ dir: path.join(config.stateDir, "logs"), level: level as LogLevel, maxBytes: config.logMaxBytes, maxFiles: config.logFiles });
	const run = beginRun(config, { refuseLive: () => 3 });
	if (run.prior?.kind === "live") throw new Error("另一个服务进程仍存活，请先检查 minipibot status");
	activeConfig = config;
	recordServiceDeployment(config);
	// BRD-012 R1：诊断事件流 sink（采集点经模块级 emitDiagnostic 落盘，self-repair 反思消费）。
	setDiagnosticSink((event) => recordDiagnostic(config, event));
	if (run.prior?.kind === "stale-unclean" || run.prior?.kind === "unclean") {
		log.warn("[recovery] 上次运行未正常收尾，原因需结合系统日志确认", run.prior.kind);
		recordDiagnostic(config, { kind: "unclean-exit", summary: `上次运行非正常退出（${run.prior.kind}）${run.prior.detail ? `：${run.prior.detail}` : ""}` });
	}
	log.info("[minipibot] starting", { node: process.version, rss: process.memoryUsage().rss });
	const { enabled, botId, secret, notifyChatid } = config.wecom;
	if (enabled && (!botId || !secret)) throw new Error("WECOM_BOT_ID / WECOM_BOT_SECRET required");
	const runtime = await createBotRuntime(config, process.env[`${config.modelProvider.toUpperCase()}_API_KEY`]);
	log.info("[model] selected", `${runtime.model.provider}/${runtime.model.id}`);
	// 聊天工具集每进程一份（claude_code 的 busy 锁是进程级单并发语义，必须保持单例）。
	const toolset = buildChatToolset(config);
	let authenticated: (() => void) | undefined;
	let authenticationFailed: ((error: Error) => void) | undefined;
	const authentication = enabled && candidateStateDir ? new Promise<void>((resolve, reject) => {
		authenticated = resolve;
		authenticationFailed = reject;
	}) : undefined;
	// Authentication can fail before the rest of startup reaches the readiness check.
	void authentication?.catch(() => {});
	let requestShutdown: ((signal: string, code?: number) => void) | undefined;
	const client = enabled ? new WeComBotClient({
		botId,
		secret,
		onAuthenticated: authenticated,
		onFatal: () => {
			const reason = "企业微信连接终止";
			if (candidateStateDir) {
				authenticationFailed?.(new Error(reason));
				void serveFatal(new Error(reason));
			} else if (requestShutdown) requestShutdown(reason, 1);
			else void serveFatal(new Error(reason));
		},
	}) : null;
	const scriptGuards = { sensitivePatterns: config.sensitivePatterns, hardDeny: config.shellHardDeny };
	// 审批卡直推（R2）通道回调：chatKey → 单聊 userid（群聊无审批）。
	const pushApprovalCard = client
		? (chatKey: string, text: string) => {
			if (!chatKey.includes(":u:")) return;
			void client.pushMarkdown(chatKey.slice(chatKey.indexOf(":u:") + 3), text)
				.catch((err: unknown) => log.warn("[approval] push failed:", (err as Error).message));
		}
		: undefined;
	// 命令审批（Hermes 式三级）：管理员单聊白名单外命令转审批卡，跨轮 /approve 执行。
	// R2：审批卡由宿主直推通道（绕过模型转述，覆盖时附替换说明）。
	// R1：四类结局（执行/拒绝/超时/被替换）经 onOutcome → router.note 回注模型会话。
	// BRD-005：executeTask 由宿主编排器（TaskWorkOrders，下方声明）启动整单执行。
	let workOrders: TaskWorkOrders | undefined;
	// BRD-014 Smart Approve 组件：遥测（R9）/ 规则（R7）/ 任务信封（R4）/ 撤销快照（R6.3）。
	// 仅审批模式 + 通道形态构造（与 approvalGate 同生命周期）。
	const approvalStats = client && config.approvalMode === "admin"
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
	} : undefined;
	const approvalRules = client && config.approvalMode === "admin"
		? new ApprovalRules({
			stateDir: config.stateDir,
			onLedger: (kind, detail) => { try { logEvolution(config, kind, detail); } catch { /* 账本失败不影响审批流 */ } },
		})
		: undefined;
	const approvalEnvelopes = client && config.approvalMode === "admin" ? new ApprovalEnvelopes() : undefined;
	const approvalUndo = client && config.approvalMode === "admin"
		? new ApprovalUndoStore({ stateDir: config.stateDir })
		: undefined;
	// BRD-014 R1：当前会话工作区注册表（快照有效性校验用——工作区被切换后批准即失效；
	// create 闭包登记，LRU 上限防 chatKey 无界增长）。
	const workspaceRegistry = new Map<string, CodingWorkspace>();
	const registerWorkspace = (key: string, workspace: CodingWorkspace): void => {
		workspaceRegistry.delete(key);
		workspaceRegistry.set(key, workspace);
		while (workspaceRegistry.size > 64) {
			const oldest = workspaceRegistry.keys().next().value!;
			workspaceRegistry.delete(oldest);
		}
	};
	const approvalGate = client && config.approvalMode === "admin"
		? new ApprovalGate({
			stateDir: config.stateDir,
			isAllowed: (meta) => trustFor(meta, config) === "admin",
			pendingTtlMs: config.approvalTtlMs,
			// BRD-013 R5.4：gate-only 平台审批卡加注「本机无沙箱兜底」（读点每次取值）。
			sandboxNote: () => gateOnlyApprovalNote(config),
			push: pushApprovalCard,
			// BRD-014：Smart Approve 注入（R1 执行上下文 / R2 挂起上限 / R3 队列上限 / R9 遥测 / R7 规则 / R6 撤销）。
			executeCoding: async (command, snapshot) => {
				// 按请求时快照执行：工作区 + 编码后端 + 编码超时预算（批准只改变「准入」，
				// 不改变「执行视图」——后端由配置在批准时重新解析）。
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
			// BRD-014 R3/D3 + R2/D2：pending 队列上限与同步挂起上限（Pi 2GB 档默认 1）。
			pendingMax: config.approvalPendingMax,
			waitLimit: config.approvalWaitLimit,
			// BRD-014 R4：计划批准 → 注册任务信封（命令族 + 路径前缀 + 工作区）。
			executePlan: async (plan) => {
				const envelope = approvalEnvelopes?.register(plan.chatKey, plan, workspaceRegistry.get(plan.chatKey)?.root() ?? plan.paths[0] ?? config.stateDir);
				if (!envelope) return `${ICON.warn} 计划已批准，但预计命令无法解析为命令族——信封未注册，命令将逐条审批。`;
				return `${ICON.ok} 任务信封已生效（${Math.round((envelope.expires - Date.now()) / 60_000)} 分钟内）：命中「${envelope.families.join("、")}」族且路径在 ${envelope.pathPrefixes.join("、") || "（未声明）"} 内的命令自动放行；删除类/网络外发类与信封外命令仍逐条审批。/stop 作废信封。`;
			},
			// BRD-009 R4：审批卡回执文案按唤醒开关如实描述（读点每次取值，热加载即时反映）。
			resumeNotify: () => config.approvalResume,
			onOutcome: (event) => {
				router.note(event.chatKey, approvalOutcomeNote(event));
				// BRD-005：/deny/超时/替换——未批准的工作单转 cancelled（终态，不可 resume）。
				workOrders?.handleApprovalOutcome(event);
				// BRD-012 R4：自修审阅卡同语义（未批准 → 修复转取消，分支保留）。
				selfRepair?.handleApprovalOutcome(event);
				// BRD-009 R2/R5：分类唤醒（executed: command/script/mount + expired；denied/
				// superseded/task 仅被动 note）+ 总开关（热加载键 approval.resume，读点每次取值）。
				if (!config.approvalResume || !shouldResumeOnApproval(event)) return;
				void router.resume(event.chatKey).then((reply) => {
					if (!reply) return;
					// D4：pushMarkdown 一次性推送（不走流式气泡）；resume 轮 settle 同样触发 turn_end hooks。
					pushApprovalCard?.(event.chatKey, icon(reply, "resume"));
					emitHook({ event: "turn_end", text: "[approval-resume]", answer: reply, chatKey: event.chatKey, isGroup: false });
				}).catch((err: unknown) => log.warn("[approval] resume turn failed:", (err as Error).message));
			},
			// BRD-005 R1：工作单批准即宿主编排器启动（回执立即返回，编排后台继续）。
			// BRD-012 R4：rep- 前缀 = 自修发布审阅卡（闸门 2）→ SelfRepairManager.executeTask。
			executeTask: async (taskId) => {
				if (taskId.startsWith("rep-")) return selfRepair?.executeTask(taskId) ?? `${ICON.warn} 自修流水线未启用。`;
				return workOrders?.start(taskId) ?? `${ICON.warn} 任务工作单未启用。`;
			},
			// BRD-004 R3：挂载授权卡复用三级作用域——always 持久化 sandbox-grants.json、
			// session/once 记动态 TTL；黑名单在 authority.grant 内再校验一次（纵深）。
			mountGranted: (host) => sandbox.authority.isGranted(host),
			executeMount: async (mount) => {
				const rule = sandbox.authority.grant(mount.command, mount.mode, { scope: mount.scope });
				const scopeLabel = mount.scope === "always" ? "永久" : mount.scope === "session" ? "本会话" : "本次";
				return `${ICON.ok} 已授权挂载：${mount.command} → ${rule.sandbox}（${mount.mode === "rw" ? "读写" : "只读"}，${scopeLabel}）。沙箱内以 ${rule.sandbox} 访问；目录内敏感文件仍被遮蔽。`;
			},
			// 审批通过的 shell 脚本（run_shell_script 路径）：宿主创建临时脚本文件并以 bash 执行
			// （工具层请求审批前已扫描，执行前 runShellScript 再查一次——纵深防御）。
			executeScript: (script) => executeShellScript({
				tmpDir: config.tmpDir,
				cwd: config.stateDir,
				timeoutMs: config.turnTimeoutMs,
				...scriptGuards,
			}, script),
			repairScript: createScriptRepair(createOneShotAsk(config, runtime), scriptGuards),
			// 审批通过的命令执行回执（BRD-009 R3）：用户直答与模型侧回执分离——输出超
			// MINIPIBOT_TOOL_RESULT_MAX_CHARS 时全文落盘 spillover，结局 note 换紧凑桩
			// （路径+首尾 400 字符+cat 提示）；阈值内 modelResult 内联。2026-12 输出纪律：
			// 用户直答成功只发简短回执（输出原文经模型总结后再给用户），失败保留内联。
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
	// BRD-004：编码沙箱（静态 sandbox.json 加载 + 授权表；invalid 配置此处抛错拒启——fail-closed）。
	const sandbox = resolveCodingSandbox(config);
	// BRD-005 任务工作单：宿主编排器（/task 命令 + 审批整单 + 阶段汇报推送 + /stop 中止）。
	// 仅审批模式 + 通道形态（需 approvalGate 出卡）；阶段汇报走 pushMarkdown（单聊）/日志兜底。
	// 必须在 router 之前构造（命令注册表引用）；getRouter 惰性取用（阶段汇报时 router 已在）。
	if (approvalGate && client) {
		workOrders = new TaskWorkOrders({
			config,
			runtime: { modelRuntime: runtime.modelRuntime, model: runtime.model },
			sandbox,
			approvalGate,
			getRouter: () => router,
			push: async (chatKey, text) => {
				if (chatKey.includes(":u:")) {
					await client.pushMarkdown(chatKey.slice(chatKey.indexOf(":u:") + 3), text);
				} else {
					log.info("[workorder] notification", { chatKey, text: text.slice(0, 200) });
				}
			},
			// 门禁链按工作单归属构造：阶段内命令审批卡路由到发起人（与主会话同款链）。
			bashGateFor: (chatKey, fromUserid) => createCodingBashGate(config, runtime, approvalGate, { chatKey, fromUserid, isGroup: false }),
		});
	}
	// Hooks：运营者配置的外部动作（命令 / webhook），每次触发重新读配置——改完即生效。
	const hookFile = hooksPath(config.stateDir);
	const emitHook = (payload: HookPayload): void => {
		void fireHooks(loadHooks(hookFile), payload).catch((err: unknown) =>
			log.warn("[hooks] 触发失败:", (err as Error).message));
	};
	const restartStrategy = () => resolveRestartStrategy(config, process.env.MINIPIBOT_COMPILED_EXECUTABLE, { currentService: true });
	let restartQueued = false;
	const opsInFlight = new Set<Promise<void>>();
	const restart = async (update: boolean): Promise<boolean> => {
		if (stopping) return false;
		const strategy = restartStrategy();
		if (strategy.mode === "systemd" || strategy.mode === "launchd") {
			log.info(`[ops] restart via ${strategy.mode}`);
			shutdown("restart");
			return true;
		}
		const script = strategy.mode === "launcher-script" ? strategy.script : undefined;
		const child = script && !update
			? spawnRestartScript(config, script)
			: spawnRestart(config, { targetPid: process.pid, update, script });
		if (await child.started && await child.completion === 0) return true;
		log.error("[ops] restart failed", { mode: strategy.mode, update });
		if (update && !stopping) await rollbackPendingUpdateBoot(config.stateDir);
		return false;
	};
	const opsDeps: Omit<OpsDeps, "restart"> = {
		...sourceUpdateDeps(config, process.env.MINIPIBOT_COMPILED_EXECUTABLE),
		verifyRestart: true,
		restartLabel: () => {
			const strategy = restartStrategy();
			return strategy.mode === "launcher-script"
				? "将执行 restart.sh"
				: strategy.mode === "systemd" || strategy.mode === "launchd" ? `将由 ${strategy.mode} 拉起新实例` : undefined;
		},
	};
	// /models、/model 只看 minipibot 自己配置的模型（<stateDir>/models.json + 默认模型），
	// 不暴露 pi 内建目录；models.json 启动时加载一次，改配置需重启（列表动态读取文件，重启后生效一致）。
	// 检查近期请求和记忆，向用户推送提案与后台构建结果。
	// 推送回调（企微单聊 push / 日志兜底；skill 反思与自我进化共用）。
	const notifyChat = async (chatKey: string, text: string) => {
		if (client && chatKey.includes(":u:")) {
			await client.pushMarkdown(chatKey.slice(chatKey.indexOf(":u:") + 3), text);
		} else {
			log.info("[evolution] notification", { chatKey, text: text.slice(0, 200) });
		}
	};
	// 自我进化（P0/P1）：SOUL 人格 + 纠错学习 + 承诺跟踪 + 失败复盘。
	ensureSoul(config);
	const corrections = new CorrectionLearning({ config, ask: correctionAsk(config, runtime), notify: notifyChat });
	const commitments = new CommitmentTracker({ config, ask: correctionAsk(config, runtime), notify: notifyChat });
	const postmortem = new Postmortem({ config, ask: correctionAsk(config, runtime), notify: notifyChat });
	const skillReflection = new SkillReflection({
		config,
		ask: reflectionAsk(config, runtime),
		notify: async (chatKey, text) => {
			if (client && chatKey.includes(":u:")) {
				await client.pushMarkdown(chatKey.slice(chatKey.indexOf(":u:") + 3), text);
			} else {
				log.info("[skill-reflection] notification", { chatKey, text: text.slice(0, 200) });
			}
		},
	});
	// BRD-012 R1/R3-R7：自我反思 + 受控修复流水线（selfRepair.enabled 时启用）。
	// 反思接管每日 behavior 车道（postmortem 不再重复推送）；修复需审批通道出卡。
	const adminBroadcast = async (text: string) => {
		const admins = [...new Set([...config.adminUserids, ...pairedAdmins(config.stateDir)])];
		if (client && admins.length) {
			for (const userid of admins) await client.pushMarkdown(userid, text).catch(() => undefined);
		} else {
			log.info("[self-repair] notification", { text: text.slice(0, 300) });
		}
	};
	let selfRepair: SelfRepairManager | undefined;
	let selfReflection: SelfReflection | undefined;
	if (config.selfRepair.enabled) {
		const issues = new IssueStore(config.stateDir);
		const governance = new GovernanceStore(config.stateDir);
		selfReflection = new SelfReflection({
			config,
			ask: createOneShotAsk(config, runtime),
			notify: async (_chatKey, text) => { await adminBroadcast(text); },
			issues,
		});
		if (approvalGate && client) {
			selfRepair = new SelfRepairManager({
				config,
				runtime: { modelRuntime: runtime.modelRuntime, model: runtime.model },
				approvalGate,
				getRouter: () => router,
				push: async (_chatKey, text) => { await adminBroadcast(text); },
				restart: () => { void restart(false).catch((error) => log.error("[ops] restart failed", error)); },
				platformHealth: () => (client ? client.statusLabel() : "离线模式（MINIPIBOT_WECOM_ENABLED=0）"),
				bashGateFor: (chatKey, fromUserid) => createCodingBashGate(config, runtime, approvalGate, { chatKey, fromUserid, isGroup: false }),
				codingBusy: () => !!workOrders?.hasActiveWork(),
				issues,
				governance,
				reflection: selfReflection,
			});
		} else {
			log.warn("[self-repair] MINIPIBOT_SELF_REPAIR=1 已开启，但缺少企微通道或审批模式——修复流水线不启用（反思仍运行）");
		}
	}
	// 信任升级追踪：create 回调记录会话创建时的信任档位；配对完成后下一条消息发现提升
	// （none/all-users → admin）即回收空闲会话重建（免 /new；在途会话等本轮结束后下一条消息）。
	const lastTrust = new Map<string, string>();
	// BRD-011 R4/R7：派生历史检索（JSONL 为正本，SQLite 仅派生索引；运营者开关，默认关）。
	const memoryHistory = config.memoryHistory ? new MemoryHistory(config.stateDir) : undefined;
	// BRD-011 R5：记忆候选（observe→提案→用户确认；运营者开关，默认关）。
	// persist 走 pi-memory（R3 同一写入路径）；每 chatKey 缓存一个 admin（与聊天会话同量级）。
	const memoryAdmins = new Map<string, Promise<MemoryAdmin>>();
	const memoryAdminFor = (chatKey: string): Promise<MemoryAdmin> => {
		let admin = memoryAdmins.get(chatKey);
		if (!admin) {
			admin = createMemoryAdmin(config.stateDir, chatKey);
			memoryAdmins.set(chatKey, admin);
		}
		return admin;
	};
	const memoryCandidates = new MemoryCandidates({
		config,
		enabled: config.memoryCandidates,
		ask: createOneShotAsk(config, runtime),
		persist: async (chatKey, text) => {
			const outcome = await (await memoryAdminFor(chatKey)).add("memory", text);
			if (!outcome.ok) throw new Error(outcome.message ?? "记忆写入失败");
		},
		notify: notifyChat,
	});
	const router: ChatRouter = new ChatRouter({
		ttlMs: config.sessionIdleTtlMs,
		maxActiveSessions: config.maxActiveSessions,
		queueMax: config.queueMax,
		timeoutMs: config.turnTimeoutMs,
		codingTimeoutMs: config.codingTimeoutMs,
		modelRuntime: runtime.modelRuntime,
		configuredModels: () => configuredModelList(config),
		// 带图轮视觉模型（多模型自适应切换）：caption/附件消息整轮切视觉模型、settle 后恢复。
		resolveVisionModel: () => resolveVisionModel(config, runtime.modelRuntime),
		// /status Model-Roles 行：角色键配置与生效状态只读聚合。
		roleModels: () => ({
			vision: config.visionModel,
			imageGen: config.imageGenModel,
			visionValid: Boolean(resolveVisionModel(config, runtime.modelRuntime)),
			imageGenReady: Boolean(resolveImagesMediaProvider(config)),
		}),
		// 命令注册表：默认命令 + WeCom 配对指令 + skill 反思处理（配对仅通道形态注入）。
		commands: [...defaultCommands(), pairingCommand(config), skillCommand(skillReflection, config), ...(workOrders ? [workOrders.command()] : []), ...(selfRepair ? [selfRepair.command()] : [])],
		// 活跃会话 JSONL 增长护栏（永不闲置的群聊靠 sweep 超限 retire，重开时轮转）。
		sessionMaxBytes: config.sessionMaxBytes,
		// /status 的 Connected Platforms 行：wecom 连接状态实时可查。
		platformStatus: () => (client ? client.statusLabel() : "无（离线模式 MINIPIBOT_WECOM_ENABLED=0）"),
		// /status 的 Version 行：启动时读一次 git 短哈希（非 git 部署为「未知」）。
		appVersion: () => appVersion,
		// 命令事件钩子：注册表命令（/models、/model、/status）命中即回调。
		onCommand: (text, isGroup, key) => emitHook({ event: "command", text, chatKey: key, isGroup }),
		// BRD-014 R4：/stop 中止在途轮 → 作废该会话的任务信封（计划级自动放行随任务中止失效）。
		onStop: (chatKey) => { approvalEnvelopes?.void(chatKey); },
		// 失败采集（复盘输入）：超时/空回复/异常记入样本队列 + 诊断事件流（BRD-012 R1）。
		onTurnResult: (chatKey, input, reason) => { if (reason !== "ok") recordTurnFailure(config, chatKey, input, reason); },
		// BRD-011 R5：成功轮喂记忆候选（observe fire-and-forget，不占聊天轮；权限档位用于跳过 none）。
		onTurnAnswer: (chatKey, input, answer) => { memoryCandidates.observe(chatKey, input, answer, lastTrust.get(chatKey)); },
		// pending 感知（R3）：每轮 LLM 输入前注入当前待批事项摘要+剩余时间。
		pendingNotice: (key) => approvalGate?.describePending(key),
		// BRD-013 R8：/status Platform 行（os/arch/服务后端/沙箱能力摘要——与 platformInfo 同源）。
		platformLine: () => platformLine(config),
		// BRD-004 R6：编码沙箱形态（/status Sandbox 行——降级原因可见，不静默）。
		sandboxStatus: () => sandboxStatusLine(config),
		// BRD-008 B（FR-8）：执行后端状态行（当前生效后端 + 降级原因——诊断只读）。
		backendStatus: () => backendStatusLine(config),
		// BRD-005 R6：任务工作单状态（/status Tasks 行）。
		taskStatus: () => workOrders?.statusLine() ?? "未启用（需企微通道 + 审批模式）",
		// BRD-012 R7：自修流水线状态（/status Self-Repair 行）。
		selfRepairStatus: () => selfRepair?.statusLine() ?? (config.selfRepair.enabled ? "反思启用、修复未启用（需企微通道 + 审批模式）" : "未启用（MINIPIBOT_SELF_REPAIR=1 开启）"),
		// BRD-015：Gateway 行（各协议监听地址与暴露数；关闭时显示未启用）。
		gatewayStatus: () => gatewayHandle?.statusLine() ?? "未启用",
		// BRD-014：审批形态行（待批 / 任务信封 / 放行规则——Smart Approve 可见性）。
		approvals: (key) => {
			if (!approvalGate && !approvalEnvelopes && !approvalRules) return undefined;
			const parts: string[] = [];
			const pending = approvalGate?.pendingCount(key) ?? 0;
			if (pending) parts.push(`${pending} 项待批（/approve <编号> 或 /approve all）`);
			const envelope = approvalEnvelopes?.describe(key);
			if (envelope) parts.push(envelope);
			const ruleCount = approvalRules?.list().length ?? 0;
			if (ruleCount) parts.push(`放行规则 ${ruleCount} 条（/approvals rules）`);
			return parts.length ? parts.join(" · ") : undefined;
		},
		// BRD-011 R4：历史检索（未启用时 undefined → /memory search 报未启用）。
		memoryHistory: memoryHistory ? {
			search: (key, keyword, range) => memoryHistory.search(key, keyword, range),
			status: () => memoryHistory.status(),
			clear: (key) => memoryHistory.clear(key),
			clearAll: () => memoryHistory.clearAll(),
		} : undefined,
		invalidateHistory: memoryHistory ? (key) => memoryHistory.clear(key) : undefined,
	/** BRD-011 R5：候选审阅（enabled 才注入）。 */
		memoryCandidates: memoryCandidates.enabled() ? {
			list: (key) => memoryCandidates.list(key),
			accept: (key, id, edited) => memoryCandidates.accept(key, id, edited),
			reject: (key, id) => memoryCandidates.reject(key, id),
			invalidateChat: (key) => memoryCandidates.invalidateChat(key),
		} : undefined,
		create: (key, meta) => {
			const trust = trustFor(meta, config);
			lastTrust.set(key, trust);
			// BRD-014 R1：会话工作区在 serve 登记（快照有效性校验——工作区被切换后批准即失效）。
			const workspace = new CodingWorkspace(config, key);
			registerWorkspace(key, workspace);
			return createChatResource(config, runtime, {
				key,
				meta,
				// 信任档位在 assembly：admin=全量工具；TOOLS_FOR_ALL_USERS=仅白名单 bash
				// （claude_code/a2a 是白名单外执行面，只给管理员）；群聊=无。
				trust,
				toolset,
				workspace,
				approvalGate,
				skillReflection,
				envelopes: approvalEnvelopes,
				rules: approvalRules,
				// BRD-008 §4.7：模型侧定时工作流管理器（仅企微管理员单聊注入 cronjob_manage）。
				workflowManager: workflowManager ? { manage: (scope, input) => workflowManager.manage(scope, input as never) } : undefined,
				// BRD-008 B（R07）：面板推送（创建/到期/评审按所有权推送原单聊）。
				panelPush: client ? (chatKey, text) => {
					if (chatKey.includes(":u:")) return client.pushMarkdown(chatKey.slice(chatKey.indexOf(":u:") + 3), text);
					return undefined;
				} : undefined,
				// 图片生成投递通道（多模型自适应切换）：WSClient 真实 uploadMedia/sendMediaMessage
				// + chatKey→企微目标映射；投递前撤权复查（管理员资格）。
				mediaTransport: client ? {
					uploadMedia: (buffer, mediaType, filename) => client.uploadMedia(buffer, mediaType, filename),
					sendMedia: (chatid, mediaType, mediaId) => client.sendMediaMessage(chatid, mediaType, mediaId),
					resolveTarget: (chatKey) => client.resolveDeliveryTarget(chatKey),
				} : undefined,
				deliveryGuard: () => trustFor({ isGroup: false, fromUserid: meta.fromUserid }, config) === "admin",
			});
		},
	});
	// BRD-014 R8.3：重启恢复待批（异步模式——子会话已丢失，批准后按快照执行 + 结局唤醒；
	// 编号保持不变）。task/plan 卡不持久化，重启即作废（voided-by-restart 主动说明，不静默）。
	if (approvalGate && client) {
		const recovery = approvalGate.restorePersisted();
		if (recovery.restored.length) {
			const chatKey = recovery.restored[0]!.chatKey;
			const lines = recovery.restored.slice(0, 10).map((p) => `#${p.seq} \`${p.command.replaceAll("`", "'").slice(0, 80)}\``).join("\n");
			void pushApprovalCard?.(chatKey, `${ICON.info} 服务重启完成，以下待批请求已恢复（发起它们的子会话已随重启结束——批准后将在原工作区按原上下文执行并回执）：\n${lines}\n回复 /approve <编号>、/approve all，或 /deny all 全部取消。`);
		}
		for (const v of recovery.voided.slice(0, 5)) {
			void pushApprovalCard?.(v.chatKey, `${ICON.warn} 服务重启导致待批请求失效（voided-by-restart，未执行）：${v.kind === "plan" ? "任务计划" : v.kind} \`${v.command.slice(0, 80)}\`。请让 bot 重新发起。`);
		}
	}
	// BRD-008 §4.7/4.8：模型侧定时工作流管理（managedJobs + 运行/投递持久化）。
	// 启动恢复：遗留 claimed/running → unknown；遗留 sending → unconfirmed（不新增传输）。
	// （createResource 闭包在消息到达时才解引用 workflowManager——构造顺序在后是安全的。）
	const workflowManager = new WorkflowManager({
		stateDir: config.stateDir,
		timezone: config.workflowTimezone ?? "Asia/Shanghai",
		botId,
		run: createWorkflowRunner(config, runtime),
		notify: async (owner, text) => {
			if (client) await client.pushMarkdown(owner, text);
			else log.info("[workflow]", text);
		},
		isAllowed: (scope) => trustFor({ isGroup: false, fromUserid: scope.owner }, config) === "admin",
		deliveryGuard: (run) => {
			// 投递前资格复查：原所有者管理员资格 + 任务仍启用 + 原授权目标（original_dm）。
			if (trustFor({ isGroup: false, fromUserid: run.owner }, config) !== "admin") return { ok: false, reasonCode: "owner_not_admin" };
			const managed = workflowManager.runStore.load().managedJobs?.find((job) => (job as { id?: unknown }).id === run.jobId) as { status?: string } | undefined;
			if (run.phase === "scheduled" && managed?.status !== "active") return { ok: false, reasonCode: "workflow_inactive" };
			return { ok: true, targetRef: run.delivery.targetRef ?? `dm:${run.owner}`, authorizationRef: "original_dm" };
		},
		deliver: async (run, sendKey) => {
			if (!client) return { ack: "unconfirmed", reasonCode: "no_channel" };
			const target = run.delivery.targetRef ?? `dm:${run.owner}`;
			await client.pushMarkdown(target, run.summary ? `${ICON.job} 定时任务 ${run.jobId}\n\n${run.summary}` : `${ICON.job} 定时任务 ${run.jobId} 执行完成`);
			void sendKey;
			return { ack: "delivered", ackRef: `wecom:${target}` };
		},
	});
	void workflowManager.runStore.recoverOnStart();

	const jobsInFlight = new Set<Promise<void>>();
	const scheduler = new Scheduler((job) => {
		const work = (async () => {
			const session = await createBotSession({ config, ...runtime,
				// 定时任务结果直推用户（pushMarkdown），同样只发结论——不回流原始输出。
				loadExtensions: false, customTools: [toolset.bashTool], extraPrompt: SHELL_OUTPUT_REPORT_RULE });
			try {
				const result = await runTurn(session, job.prompt, { timeoutMs: config.turnTimeoutMs });
				const text = result.text || (result.timedOut ? "任务超时" : "未得到有效回复");
				if (client && notifyChatid) await client.pushMarkdown(notifyChatid, `${ICON.job} **${job.name}**\n\n${text}`);
				else log.info(`[job:${job.name}]`, text);
			} finally { await session.dispose(); }
		})();
		jobsInFlight.add(work);
		void work.then(() => jobsInFlight.delete(work), () => jobsInFlight.delete(work));
		return work;
	}, (job, err) => log.error(`[scheduler] ${job.name} failed:`, err));

	scheduler.start(loadJobs(path.join(config.stateDir, "jobs.json")));
	const workflows = client ? new WorkflowScheduler({
		stateDir: config.stateDir, botId, timezone: config.workflowTimezone ?? "Asia/Shanghai",
		isAllowed: (message) => trustFor(message, config) === "admin",
		run: createWorkflowRunner(config, runtime),
		notify: (owner, text) => client.pushMarkdown(owner, text),
	}) : undefined;
	// BRD-015 Gateway：统一对外服务网关（A2A 迁移 + MCP Server；按协议分端口监听，共享并发槽）。
	// capability 解析/执行经 CapabilityCatalog 单一真相源（白名单 + 哈希校验 + 两类执行形态）；
	// prompt skill = 一次性无工具 LLM 会话（与 exec-reviewer/skill 反思同信任模型）；
	// script skill = 已采纳固定脚本（哈希校验 + runShellScript 全套护栏，无参执行）。
	let gatewayClose: (() => Promise<void>) | undefined;
	let gatewayHandle: GatewayHandle | undefined;
	let stopping = false;
	if (config.a2aServerPort > 0 || config.mcpServerPort > 0) {
		const oneShot = createOneShotAsk(config, runtime);
		const scriptOpts = { tmpDir: config.tmpDir, cwd: config.stateDir, timeoutMs: config.turnTimeoutMs, ...scriptGuards };
		const catalog = new CapabilityCatalog({
			skills: [...new Set([...config.a2aSkills, ...config.mcpSkills])],
			resolver: createFileSkillResolver(config),
			describe: (name) => fileSkillDescription(config, name),
			executors: {
				runScript: (_skillName, script) => runShellScript(scriptOpts, script),
				runPrompt: (skillName, body, instruction) => oneShot(
					`你是 MiniPiBot 的 skill「${skillName}」执行器（Gateway 远端调用，无工具、纯文本应答）。` +
					`

严格按以下 skill 指引处理用户指令，不得执行任何系统命令、不得编造能力：

${body}

用户指令：
${instruction}`),
			},
		});
		const gateway = createGateway({
			version: appVersion,
			rateLimitPerMin: config.gatewayRateLimit,
			requestTimeoutMs: config.turnTimeoutMs,
			concurrency: new GatewayConcurrency(config.gatewayMaxConcurrency),
			catalog,
			a2a: {
				port: config.a2aServerPort, bind: config.a2aServerBind,
				token: config.a2aServerToken || config.gatewayToken,
				skills: config.a2aSkills, allowedOrigins: config.gatewayAllowedOrigins,
				tokenEnv: "MINIPIBOT_A2A_SERVER_TOKEN",
			},
			mcp: {
				port: config.mcpServerPort, bind: config.mcpServerBind,
				token: config.mcpServerToken || config.gatewayToken,
				skills: config.mcpSkills, allowedOrigins: config.gatewayAllowedOrigins,
				exposePrompts: config.mcpExposePrompts,
				tokenEnv: "MINIPIBOT_MCP_SERVER_TOKEN",
			},
		});
		gatewayHandle = await gateway.start(); // 非 loopback 无 token / 端口冲突 fail-closed 拒启
		gatewayClose = () => gatewayHandle!.close();
		log.info("[gateway] inbound servers on", gatewayHandle.statusLine());
	}
	// BRD-012 R6：启动看门狗协议 TS 侧（在通道启动前完成——离线模式同样生效）。
	// phase=restarting（本进程就是刚自修重启的新实例）→ 写就绪握手 + 异步验收；
	// 其余 pickup（rolled-back 告警 / 中断恢复）→ 异步处置。shell 看门狗（boot-guard.sh）
	// 在就绪窗口内等握手，超时/崩溃由它回滚——两侧以 active.json + boot-ready.json 为唯一事实源。
	const bootTx = readTransaction(config.stateDir);
	if (bootTx?.phase === "restarting") {
		writeBootReady(config, { repairId: bootTx.repairId, pid: process.pid, commit: appVersion });
		selfRepair?.beginVerify(bootTx);
		log.info("[self-repair] boot-ready 已写，重启后验收异步执行", { repairId: bootTx.repairId });
	} else {
		const pickup = surveyBootState(config);
		if (pickup) void selfRepair?.handlePickup(pickup);
	}
	const inbox = client ? createAttachmentInbox(config, runtime, {
		notify: ({ fromUserid }, text) => client.pushMarkdown(fromUserid, text),
		selectedModel: ({ chatKey }) => router.selectedModel(chatKey),
		// 图片理解模型三级优先的第一级（多模型自适应切换）：角色视觉模型。
		visionModel: () => resolveVisionModel(config, runtime.modelRuntime),
		// mixed 图文消息主会话带图轮：视觉模型已配置时 caption 消息路由进主会话
		//（视觉模型整轮处理、保留聊天上下文）；未配置返回 null 走附件流程（向后兼容）。
		visionTurn: async ({ message, file, caption, signal }) => {
			if (message.isGroup) return null;
			const vision = resolveVisionModel(config, runtime.modelRuntime);
			if (!vision || !file.imageMime) return null;
			const data = await fs.promises.readFile(file.file, { signal, encoding: "base64" });
			// 答复经 router 正常返回，由 inbox notify 统一送达（不双发；无流式进度与附件任务现有 UX 一致）。
			return await router.handle(message.chatKey, caption, { isGroup: false, fromUserid: message.fromUserid }, {
				images: [{ type: "image", mimeType: file.imageMime, data }],
			});
		},
	}) : undefined;
	await inbox?.restore();
	client?.start(async (m) => {
		if (stopping) return `${ICON.warn} 服务正在关闭，请稍后重试。`;
		if (candidateStateDir) return `${ICON.info} 更新后正在启动，请稍后重试。`;
		const started = Date.now();
		try {
			const approvalReply = await approvalGate?.handleText(m, m.text);
			if (approvalReply != null) return approvalReply;
			const scheduledReply = await workflows?.handleText(m, m.text);
			if (scheduledReply != null) return scheduledReply;
			const attachmentReply = await inbox?.handleText(m, m.text);
			if (attachmentReply != null) return attachmentReply;
			if (m.text.trim().toLowerCase() === "/stop") {
				// BRD-005 R3：/stop 先中止工作单编排（在途阶段 abort），再中止会话轮。
				// BRD-012 R3：同语义中止在途自修（analyze/fix/gating 阶段）。
				const stoppedOrder = workOrders?.stop(m.chatKey) ?? false;
				const stoppedRepair = selfRepair?.stop(m.chatKey) ?? false;
				const stoppedTurn = router.stop(m.chatKey);
				if (stoppedOrder || stoppedRepair || stoppedTurn) return `${ICON.stop} 已发送停止指令，正在结束当前处理。`;
				return `${ICON.info} 当前没有正在处理的任务。`;
			}
			// /clear：清空所有会话（内存 + <stateDir>/sessions/ JSONL；/model /thinking 选择记忆一并清）。
			// 全局操作仅单聊管理员（与 /update /restart 同门禁——pairings 并集）；群聊/非管理员拒。
			if (m.text.trim().toLowerCase() === "/clear") {
				if (m.isGroup) return `${ICON.warn} /clear 仅单聊管理员可用。`;
				const admins = new Set([...config.adminUserids, ...pairedAdmins(config.stateDir)]);
				if (!admins.has(m.fromUserid)) return `${ICON.warn} 仅管理员可执行 /clear。`;
				try {
					await router.clearAll();
					approvalGate?.clear();
					router.clearNotes();
					// BRD-014：任务信封全清（/clear 后模型上下文已失，信封滞留必误放行）。
					approvalEnvelopes?.voidAll();
					// BRD-011：候选失效 + 派生索引全清（墓碑先落，旧内容不可经重建/恢复复活）。
					memoryCandidates.invalidateChat(m.chatKey);
					try { await memoryHistory?.clearAll(); }
					catch (error) { log.warn("[ops] /clear history index cleanup failed:", error); }
					const sessionsDir = path.join(config.stateDir, "sessions");
					try {
						fs.rmSync(sessionsDir, { recursive: true, force: true });
						fs.mkdirSync(sessionsDir, { recursive: true });
					} catch { /* 盘清理失败不影响内存已清 */ }
					log.info("[ops] /clear executed", { by: m.fromUserid });
					emitHook({ event: "command", text: m.text, chatKey: m.chatKey, isGroup: m.isGroup });
					return `${ICON.ok} 已清空所有会话（在途轮已收尾、持久化记录已删除）。下一条消息将开启全新会话。`;
				} catch (error) {
					log.error("[ops] /clear failed:", error);
					return `${ICON.error} 清理会话失败：${(error as Error).message.slice(0, 200)}`;
				}
			}
			// Hooks：消息到达即广播（运营者可据此做审计 / 转发）。
			emitHook({ event: "message", text: m.text, chatKey: m.chatKey, isGroup: m.isGroup });
			// 系统 slash 命令门禁：命中（单聊管理员）即宿主直答，不进 LLM 路由；
			// 未命中/群聊返回 null 穿透。审计在 ops 内记录。
			// 管理员 = env ∪ pairings.json（配对完成后即时生效；仅命中系统命令才读文件，避免每消息一次读盘）。
			const systemCommand = parseSystemCommand(m.text);
			if (systemCommand && !m.isGroup) {
				if (stopping) return `${ICON.warn} 服务正在关闭，请稍后重试。`;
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
							if (!await restart(systemCommand === "update") && !stopping) {
								await client.pushMarkdown(m.fromUserid, `${ICON.error} 重启未完成，请查看 logs/restart.log。`);
							}
						} finally { restartQueued = false; }
					});
				}
				const sysReply = await systemCommandReply(m.text, { userid: m.fromUserid, isGroup: false }, admins, {
					...opsDeps,
					restart: () => { restartQueued = true; restartRequested = true; },
				});
				if (sysReply !== null) {
					emitHook({ event: "command", text: m.text, chatKey: m.chatKey, isGroup: false });
					emitHook({ event: "turn_end", text: m.text, answer: sysReply, chatKey: m.chatKey, isGroup: false });
					return sysReply;
				}
			}
			// 信任升级：配对完成后的旧会话（以更低档位创建）在下一条消息时自动回收重建，
			// 管理员工具随即生效（在途/排队会话不动，等本轮结束后下一条消息再试）。
			const priorTrust = lastTrust.get(m.chatKey);
			if (!m.isGroup && priorTrust && priorTrust !== "admin" && trustFor(m, config) === "admin") {
				if (router.retireIfIdle(m.chatKey)) lastTrust.delete(m.chatKey);
			}
			const answer = await router.handle(m.chatKey, m.text, m);
			emitHook({ event: "turn_end", text: m.text, answer, chatKey: m.chatKey, isGroup: m.isGroup });
			return answer;
		} finally { log.info("[chat] turn completed", { durationMs: Date.now() - started, rss: process.memoryUsage().rss }); }
	}, inbox ? async (meta, file) => stopping
		? `${ICON.warn} 服务正在关闭，请稍后重试。`
		: inbox.receive(meta, file) : undefined);
	log.info(client ? "[wecom] WebSocket connecting" : "[wecom] disabled; scheduler only");
	const tempCleaner = createTempCleaner(config);
	const codingBackend = resolveCodingBackend(config);
	// 记忆文件定时刷新（2026-12）：SOUL/corrections 全局变更 → retire 全部空闲会话；
	// per-scope MEMORY/USER.md → resource.pollExternalMemory 自检（变更且空闲 retire）。
	// 下一条消息重建会话，系统提示重新读盘（SDK 无运行时 updateSystemPrompt——retire 重建即刷新）。
	const globalMemoryChanged = createGlobalMemoryWatch(config);
	const sweeper = setInterval(() => {
		router.sweep();
		try {
			// BRD-006 R6/D6 热加载：bash.allowlist / tmp.* / limits.* / reflection.* 60s 重读
			// （env 显式设置不覆盖）；有变更时回收空闲会话——新会话按新值装配（已建的进程级单例
		// 如 bash 工具闭包仍持旧值，会话 TTL/重建后换新；文档口径：热键 ≤60s+会话重建生效）。
			const hotKeys = reloadHotConfig(config.stateDir, config);
			const changed = hotKeys.length ? router.retireAllIdle() : 0;
			const memoryChanged = globalMemoryChanged() ? router.retireAllIdle() : 0;
			void router.refreshExternalMemory().then((n) => { if (n + changed + memoryChanged) log.info("[refresh] retired idle sessions", { hot: changed, global: memoryChanged, perScope: n }); });
		} catch (err) { log.error("[refresh] memory check failed:", err); }
		void inbox?.sweep();
		void approvalGate?.sweep();
		memoryCandidates.sweep();
		void tempCleaner.maybeRun();
		void codingBackend.sweep?.();
		// 失败复盘（Postmortem.maybeRun：小时门控 + ≥2 失败会话门控——同 daily 节流模式；
		// A 基线实例未接线，随 B 批 sweeper 阻塞修复顺路补齐挂点）。
		void postmortem.maybeRun().catch((err: unknown) => log.warn("[postmortem] run failed:", err));
		void workflows?.tick();
		// BRD-012：自修流水线 tick（每日反思 + 验收超时看护）；未启用时维持 postmortem
		// behavior 车道（修复 serve 形态此前缺失的每日复盘接线——仅 cli 形态有）。
		if (config.selfRepair.enabled) { void selfRepair?.tick(); }
		else { void postmortem.maybeRun(); }
		// BRD-008：模型侧 managed 工作流的到期触发与投递恢复（同一 60s sweeper）。
		void workflowManager.tick().catch((err: unknown) => log.warn("[workflow] tick failed:", err));
		void workflowManager.deliverPendingAll().catch((err: unknown) => log.warn("[workflow] delivery sweep failed:", err));
		// BRD-008 B（R07）：任务面板到期动作（sweeper 挂点 + 持久化一次性触发；先写 firedAt 后推——
		// 重复到期 0 重放，推送失败不重置，OBSP-3 口径）。
		void runDueTaskPanelActions({
			stateDir: config.stateDir,
			push: client ? (chatKey, text) => {
				if (chatKey.includes(":u:")) return client.pushMarkdown(chatKey.slice(chatKey.indexOf(":u:") + 3), text);
				return undefined;
			} : undefined,
		}).catch((err: unknown) => log.warn("[task-panel] due sweep failed:", err));
	}, 60_000);
	// BRD-013 R2：本机控制通道（win32 命名管道 / POSIX unix socket + 共享 token）——
	// `minipibot stop`/重启器优先经它下发 shutdown（走既有优雅关停链，run-state 记 clean）。
	// 端点被占用（并发实例）只记日志不阻断启动（daemonStop 的 SIGTERM 路径仍是兜底）。
	let controlChannel: Awaited<ReturnType<typeof startControlChannel>> | undefined;
	try {
		controlChannel = await startControlChannel(config, { onShutdown: (reason) => shutdown(`control-channel${reason ? `: ${reason}` : ""}`) });
	} catch (err) {
		log.warn("[minipibot] 控制通道启动失败（stop 将走 SIGTERM 路径）:", (err as Error).message);
	}
	const shutdown = (signal: string, code = 0): void => {
		if (stopping) return;
		stopping = true;
		log.info(`[minipibot] ${signal}, shutting down`);
		scheduler.stop();
		clearInterval(sweeper);
		try { controlChannel?.close(); } catch { /* 已关 */ }
		const chatShutdown = router.disposeAll()
		.then(() => memoryCandidates.idle())
		.finally(async () => {
			try { await skillReflection.waitForBuilds(); }
			finally {
				await Promise.all(opsInFlight);
				client?.stop();
			}
		});
		void Promise.allSettled([
			chatShutdown,
			inbox?.close(),
			gatewayClose?.(),
			approvalGate?.close(),
			approvalStats?.close(),
			workOrders?.close(),
			selfRepair?.close(),
			workflows?.close(),
			workflowManager.close(),
			// 任务失败（如关停后 pushMarkdown 必败）不应把优雅退出变成 exit(1)+unclean。
			...[...jobsInFlight].map((p) => p.catch(() => {})),
		]).then((settled) => {
			const failure = settled.find((result) => result.status === "rejected");
			if (failure) log.error("[minipibot] shutdown failed:", failure.reason);
			if (failure || code) markUncleanShutdown(config, failure ? "shutdown failed" : signal);
			else markCleanShutdown(config, signal);
			log.info("[minipibot] stopped");
			log.close();
			process.exit(failure ? 1 : code);
		});
	};
	requestShutdown = shutdown;
	process.on("SIGTERM", () => shutdown("SIGTERM"));
	process.on("SIGINT", () => shutdown("SIGINT"));
	// BRD-013 R2：Windows Ctrl+Break——与 SIGTERM/SIGINT 同路优雅关停（外部强杀仍不进 handler，见控制通道）。
	process.on("SIGBREAK", () => shutdown("SIGBREAK"));

	if (candidateStateDir) {
		if (authentication) {
			const timer = setTimeout(() => authenticationFailed?.(new Error("更新后企业微信认证超时")), 25_000);
			try { await authentication; }
			finally { clearTimeout(timer); }
		}
		if (stopping) throw new Error("更新后的服务在就绪前关闭");
		if (!await confirmPendingUpdateBoot(candidateStateDir)) throw new Error("无法确认更新后启动");
		candidateStateDir = undefined;
		log.info("[ops] 更新后服务就绪");
	}

	const removed = await withRuntimeLock(config.stateDir, async () => pruneOldRuntimes(config.stateDir))
		.catch((error) => { log.warn("[sdk] 本次启动未清理旧 Pi 运行时:", error); return 0; });
	if (removed) log.info(`[sdk] 已清理 ${removed} 个旧 Pi 运行时`);
}

/** 统一的致命错误收尾：serveMain 直接调用方（index 薄壳 / cli）共用。 */
let fatalExit = false;
export async function serveFatal(err: unknown): Promise<void> {
	if (fatalExit) return;
	fatalExit = true;
	log.error("[minipibot] fatal:", err);
	if (candidateStateDir) {
		try { await rollbackPendingUpdateBoot(candidateStateDir, { onlyCurrentCandidate: true }); }
		catch (error) { log.error("[ops] 更新后启动失败，回滚失败", error); }
	}
	if (activeConfig) markUncleanShutdown(activeConfig, "fatal startup/runtime error");
	log.close();
	process.exit(1);
}
