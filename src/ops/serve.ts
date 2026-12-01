import { exec } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";
import { createAttachmentInbox } from "../channel/attachment-service.ts";
import { ApprovalGate } from "../chat/approval.ts";
import { buildChatToolset, configuredModelList, createChatResource, trustFor } from "../chat/assembly.ts";
import { createBotRuntime, createBotSession, createOneShotAsk, runTurn } from "../agent/session.ts";
import { WeComBotClient } from "../channel/wecom.ts";
import { loadConfig, type AppConfig } from "../config/config.ts";
import { triggerRestartScript } from "./service.ts";
import { pairedAdmins } from "../config/pairing.ts";
import { createTempCleaner } from "./tmp-cleanup.ts";
import { beginRun, markCleanShutdown, markUncleanShutdown } from "./recovery.ts";
import { log, type LogLevel } from "../infra/logger.ts";
import { fireHooks, hooksPath, loadHooks, type HookPayload } from "./hooks.ts";
import { parseSystemCommand, readAppVersion, sourceUpdateDeps, systemCommandReply, type OpsDeps } from "./ops.ts";
import { withRuntimeLock } from "./pi-runtime.ts";
import { ChatRouter } from "../chat/router.ts";
import { defaultCommands, pairingCommand, skillCommand } from "../chat/commands.ts";
import { reflectionAsk, SkillReflection } from "../chat/skill-reflection.ts";
import { CorrectionLearning, correctionAsk } from "../chat/correction-learning.ts";
import { CommitmentTracker } from "../chat/commitments.ts";
import { Postmortem, recordFailure } from "../chat/postmortem.ts";
import { correctionCommand, commitmentCommand, evolutionCommand } from "../chat/commands.ts";
import { ensureSoul } from "../chat/soul.ts";
import { loadJobs, Scheduler } from "./scheduler.ts";
import { createWorkflowRunner } from "./workflow-runner.ts";
import { WorkflowScheduler } from "./workflow-scheduler.ts";
import { pruneOldRuntimes } from "../infra/sdk.ts";
import { ICON } from "../chat/ui.ts";
import { createScriptRepair, executeShellScript } from "../../tools/script-shell.ts";
const execP = promisify(exec);

let activeConfig: AppConfig | undefined;

/**
 * 服务主循环（前台运行直到 shutdown 退出）。src/index.ts 是自动运行薄壳，
 * cli 的 `run` 命令与编译二进制的 start 前台回退也走这里。
 */
export async function serveMain(): Promise<void> {
	const config = loadConfig();
	// /status 的 Version 行：repoDir 是 git 检出时读短哈希（非 git 部署回落「未知」）。
	const appVersion = readAppVersion(config.repoDir);
	const level = process.env.MINIPIBOT_LOG_LEVEL ?? "info";
	if (!["debug", "info", "warn", "error"].includes(level)) throw new Error("invalid MINIPIBOT_LOG_LEVEL");
	log.init({ dir: path.join(config.stateDir, "logs"), level: level as LogLevel, maxBytes: config.logMaxBytes, maxFiles: config.logFiles });
	const run = beginRun(config, { refuseLive: () => 3 });
	if (run.prior?.kind === "live") throw new Error("另一个服务进程仍存活，请先检查 minipibot status");
	activeConfig = config;
	if (run.prior?.kind === "stale-unclean" || run.prior?.kind === "unclean") {
		log.warn("[recovery] 上次运行未正常收尾，原因需结合系统日志确认", run.prior.kind);
	}
	log.info("[minipibot] starting", { node: process.version, rss: process.memoryUsage().rss });
	const { enabled, botId, secret, notifyChatid } = config.wecom;
	if (enabled && (!botId || !secret)) throw new Error("WECOM_BOT_ID / WECOM_BOT_SECRET required");
	const runtime = await createBotRuntime(config, process.env[`${config.modelProvider.toUpperCase()}_API_KEY`]);
	log.info("[model] selected", `${runtime.model.provider}/${runtime.model.id}`);
	// 聊天工具集每进程一份（claude_code 的 busy 锁是进程级单并发语义，必须保持单例）。
	const toolset = buildChatToolset(config);
	const client = enabled ? new WeComBotClient({ botId, secret }) : null;
	const inbox = client ? createAttachmentInbox(config, runtime, {
		notify: ({ fromUserid }, text) => client.pushMarkdown(fromUserid, text),
	}) : undefined;
	await inbox?.restore();
	const scriptGuards = { sensitivePatterns: config.sensitivePatterns, hardDeny: config.shellHardDeny };
	// 命令审批（Hermes 式三级）：管理员单聊白名单外命令转审批卡，跨轮 /approve 执行。
	const approvalGate = client && config.approvalMode === "admin"
		? new ApprovalGate({
			stateDir: config.stateDir,
			isAllowed: (meta) => trustFor(meta, config) === "admin",
			pendingTtlMs: config.approvalTtlMs,
			// 审批通过的 shell 脚本（run_shell_script 路径）：宿主创建临时脚本文件并以 bash 执行
			// （工具层请求审批前已扫描，执行前 runShellScript 再查一次——纵深防御）。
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
					const output = `${stdout}${stderr}`.trimEnd();
					return `${ICON.ok} 已执行：${command}\n\n${output ? output.slice(0, 20_000) : "（无输出）"}`;
				} catch (error) {
					const err = error as { stdout?: string; stderr?: string; code?: string | number; killed?: boolean; message?: string };
					if (err.killed) return `${ICON.error} 命令执行超时已终止。`;
					const output = `${err.stdout ?? ""}${err.stderr ?? ""}`.trimEnd();
					const reason = err.code !== undefined && err.code !== "" ? `退出码 ${err.code}` : (err.message ?? "未知错误").slice(0, 200);
					return `${ICON.error} 命令执行失败（${reason}）：\n\n${output ? output.slice(0, 20_000) : "（无输出）"}`;
				}
			},
		})
		: undefined;
	// Hooks：运营者配置的外部动作（命令 / webhook），每次触发重新读配置——改完即生效。
	const hookFile = hooksPath(config.stateDir);
	const emitHook = (payload: HookPayload): void => {
		void fireHooks(loadHooks(hookFile), payload).catch((err: unknown) =>
			log.warn("[hooks] 触发失败:", (err as Error).message));
	};
	// 系统 slash 命令（/update、/restart）依赖：restart 延迟 2s 触发——先让回复经
	// replyStream 送达，再走优雅关停（停通道/调度器、disposeAll、markCleanShutdown）
	// → exit(0) → systemd Restart=always 拉起（Pi）。shutdown 声明在下方，调用发生在消息期。
	const opsDeps: OpsDeps = {
		...sourceUpdateDeps(config, process.env.MINIPIBOT_COMPILED_EXECUTABLE),
		// /restart 修复（2026-12，用户拍板：依赖 scripts/restart.sh，不依赖 systemd）：脚本 stop 段
		// SIGTERM 本进程 → 既有优雅关停；脚本等退出后 nohup 拉起新实例 + pid 文件。脚本不可用
		//（无 scripts/ 或无 /bin/sh）回退 exit(0) 语义（systemd Restart=always 兜底）。
		restart: () => setTimeout(() => {
			if (triggerRestartScript(config)) {
				log.info("[ops] restart via scripts/restart.sh（stop→SIGTERM 本进程→优雅退出→start 拉起）");
				// 兜底：脚本异常未能在 8s 内发 SIGTERM 时自行退出，避免重启悬挂。
				setTimeout(() => { if (!stopping) shutdown("restart"); }, 8_000);
				return;
			}
			shutdown("restart");
		}, 2_000),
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
	// 信任升级追踪：create 回调记录会话创建时的信任档位；配对完成后下一条消息发现提升
	// （none/all-users → admin）即回收空闲会话重建（免 /new；在途会话等本轮结束后下一条消息）。
	const lastTrust = new Map<string, string>();
	const router = new ChatRouter({
		ttlMs: config.sessionIdleTtlMs,
		maxActiveSessions: config.maxActiveSessions,
		queueMax: config.queueMax,
		timeoutMs: config.turnTimeoutMs,
		codingTimeoutMs: config.codingTimeoutMs,
		modelRuntime: runtime.modelRuntime,
		configuredModels: () => configuredModelList(config),
		// 命令注册表：默认命令 + WeCom 配对指令 + skill 反思处理（配对仅通道形态注入）。
		commands: [...defaultCommands(), pairingCommand(config), skillCommand(skillReflection, config)],
		// 活跃会话 JSONL 增长护栏（永不闲置的群聊靠 sweep 超限 retire，重开时轮转）。
		sessionMaxBytes: config.sessionMaxBytes,
		// /status 的 Connected Platforms 行：wecom 连接状态实时可查。
		platformStatus: () => (client ? client.statusLabel() : "无（离线模式 MINIPIBOT_WECOM_ENABLED=0）"),
		// /status 的 Version 行：启动时读一次 git 短哈希（非 git 部署为「未知」）。
		appVersion: () => appVersion,
		// 命令事件钩子：注册表命令（/models、/model、/status）命中即回调。
		onCommand: (text, isGroup, key) => emitHook({ event: "command", text, chatKey: key, isGroup }),
		// 失败采集（复盘输入）：超时/空回复记入样本队列。
		onTurnResult: (chatKey, input, reason) => { if (reason !== "ok") recordFailure(config, chatKey, input, reason); },
		create: (key, meta) => {
			const trust = trustFor(meta, config);
			lastTrust.set(key, trust);
			return createChatResource(config, runtime, {
				key,
				meta,
				// 信任档位在 assembly：admin=全量工具；TOOLS_FOR_ALL_USERS=仅白名单 bash
				// （claude_code/a2a 是白名单外执行面，只给管理员）；群聊=无。
				trust,
				toolset,
				approvalGate,
				skillReflection,
			});
		},
	});
	const jobsInFlight = new Set<Promise<void>>();
	const scheduler = new Scheduler((job) => {
		const work = (async () => {
			const session = await createBotSession({ config, ...runtime,
				loadExtensions: false, customTools: [toolset.bashTool] });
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
	let stopping = false;
	client?.start(async (m) => {
		if (stopping) return `${ICON.warn} 服务正在关闭，请稍后重试。`;
		const started = Date.now();
		try {
			const approvalReply = await approvalGate?.handleText(m, m.text);
			if (approvalReply != null) return approvalReply;
			const scheduledReply = await workflows?.handleText(m, m.text);
			if (scheduledReply != null) return scheduledReply;
			const attachmentReply = await inbox?.handleText(m, m.text);
			if (attachmentReply != null) return attachmentReply;
			if (m.text.trim().toLowerCase() === "/stop") {
				return router.stop(m.chatKey)
					? `${ICON.stop} 已发送停止指令，正在结束当前处理。`
					: `${ICON.info} 当前没有正在处理的任务。`;
			}
			// Hooks：消息到达即广播（运营者可据此做审计 / 转发）。
			emitHook({ event: "message", text: m.text, chatKey: m.chatKey, isGroup: m.isGroup });
			// 系统 slash 命令门禁：命中（单聊管理员）即宿主直答，不进 LLM 路由；
			// 未命中/群聊返回 null 穿透。审计在 ops 内记录。
			// 管理员 = env ∪ pairings.json（配对完成后即时生效；仅命中系统命令才读文件，避免每消息一次读盘）。
			const sysReply = await systemCommandReply(
				m.text,
				{ userid: m.fromUserid, isGroup: m.isGroup },
				parseSystemCommand(m.text)
					? [...new Set([...config.adminUserids, ...pairedAdmins(config.stateDir)])]
					: config.adminUserids,
				opsDeps,
			);
			if (sysReply !== null) {
				emitHook({ event: "command", text: m.text, chatKey: m.chatKey, isGroup: m.isGroup });
				emitHook({ event: "turn_end", text: m.text, answer: sysReply, chatKey: m.chatKey, isGroup: m.isGroup });
				return sysReply;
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
	const sweeper = setInterval(() => {
		router.sweep();
		void inbox?.sweep();
		void approvalGate?.sweep();
		void tempCleaner.maybeRun();
		void workflows?.tick();
	}, 60_000);
	const shutdown = (signal: string): void => {
		if (stopping) return;
		stopping = true;
		log.info(`[minipibot] ${signal}, shutting down`);
		scheduler.stop();
		clearInterval(sweeper);
		const chatShutdown = router.disposeAll().finally(async () => {
			try { await skillReflection.waitForBuilds(); }
			finally { client?.stop(); }
		});
		void Promise.all([
			chatShutdown,
			inbox?.close(),
			approvalGate?.close(),
			workflows?.close(),
			// 任务失败（如关停后 pushMarkdown 必败）不应把优雅退出变成 exit(1)+unclean。
			...[...jobsInFlight].map((p) => p.catch(() => {})),
		]).then(() => {
			log.info("[minipibot] stopped");
			markCleanShutdown(config, signal);
			log.close();
			process.exit(0);
		}, (err: unknown) => {
			log.error("[minipibot] shutdown failed:", err);
			markUncleanShutdown(config, "shutdown failed");
			log.close();
			process.exit(1);
		});
	};
	process.on("SIGTERM", () => shutdown("SIGTERM"));
	process.on("SIGINT", () => shutdown("SIGINT"));

	const removed = await withRuntimeLock(config.stateDir, async () => pruneOldRuntimes(config.stateDir))
		.catch((error) => { log.warn("[sdk] 本次启动未清理旧 Pi 运行时:", error); return 0; });
	if (removed) log.info(`[sdk] 已清理 ${removed} 个旧 Pi 运行时`);
}

/** 统一的致命错误收尾：serveMain 直接调用方（index 薄壳 / cli）共用。 */
export function serveFatal(err: unknown): void {
	if (activeConfig) markUncleanShutdown(activeConfig, "fatal startup/runtime error");
	log.error("[minipibot] fatal:", err);
	log.close();
	process.exit(1);
}
