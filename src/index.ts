import path from "node:path";
import { SessionManager, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { createBotRuntime, createBotSession, openChatSessionManager, runTurn } from "./agent/session.ts";
import { WeComBotClient } from "./channel/wecom.ts";
import { loadConfig, type AppConfig } from "./config.ts";
import { beginRun, markCleanShutdown, markUncleanShutdown } from "./recovery.ts";
import { createMemoryScope } from "./memory.ts";
import { log, type LogLevel } from "./logger.ts";
import { ChatRouter } from "./router.ts";
import { loadJobs, Scheduler } from "./scheduler.ts";
import { createA2ATool, createClaudeCodeTool } from "./tools/agent-calls.ts";
import { createBashTool } from "./tools/bash.ts";

let activeConfig: AppConfig | undefined;

async function main(): Promise<void> {
	const config = loadConfig();
	const level = process.env.MINIPIBOT_LOG_LEVEL ?? "info";
	if (!["debug", "info", "warn", "error"].includes(level)) throw new Error("invalid MINIPIBOT_LOG_LEVEL");
	log.init({ dir: path.join(config.stateDir, "logs"), level: level as LogLevel });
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
	const bashTool = createBashTool({ allowlist: config.bashAllowlist, cwd: config.stateDir });
	// 管理员扩展工具：A2A 远端 agent 与本地 claude cli（均白名单化，见 config）。
	const adminExtraTools: ToolDefinition[] = [
		...(config.a2aAgents.length ? [createA2ATool(config.a2aAgents)] : []),
		...(config.claudeWorkdirs.length ? [createClaudeCodeTool({ workdirs: config.claudeWorkdirs, taskWorkspace: config.tmpDir, allowedTools: config.claudeAllowedTools })] : []),
	];
	const client = enabled ? new WeComBotClient({ botId, secret }) : null;
	const router = new ChatRouter({
		ttlMs: config.sessionIdleTtlMs,
		maxActiveSessions: config.maxActiveSessions,
		queueMax: config.queueMax,
		timeoutMs: config.turnTimeoutMs,
		modelRuntime: runtime.modelRuntime,
		create: async (key, meta) => {
			// 群聊不加载任何私有记忆或运维权限。
			const memory = meta.isGroup ? undefined : await createMemoryScope(config, runtime.modelRuntime, key);
			try {
				const session = await createBotSession({
					config, ...runtime,
					sessionManager: openChatSessionManager(config, key),
					customTools: !meta.isGroup && config.adminUserids.includes(meta.fromUserid) ? [bashTool, ...adminExtraTools] : [],
					memory,
				});
				return { session, detach: memory?.attachExtraction(session), shutdown: () => memory?.shutdown() };
			} catch (err) {
				memory?.shutdown();
				throw err;
			}
		},
	});
	const jobsInFlight = new Set<Promise<void>>();
	const scheduler = new Scheduler((job) => {
		const work = (async () => {
			const session = await createBotSession({ config, ...runtime,
				sessionManager: SessionManager.inMemory(), customTools: [bashTool] });
			try {
				const result = await runTurn(session, job.prompt, { timeoutMs: config.turnTimeoutMs });
				const text = result.text || (result.timedOut ? "任务超时" : "未得到有效回复");
				if (client && notifyChatid) await client.pushMarkdown(notifyChatid, `[${job.name}] ${text}`);
				else log.info(`[job:${job.name}]`, text);
			} finally { await session.dispose(); }
		})();
		jobsInFlight.add(work);
		void work.then(() => jobsInFlight.delete(work), () => jobsInFlight.delete(work));
		return work;
	}, (job, err) => log.error(`[scheduler] ${job.name} failed:`, err));

	scheduler.start(loadJobs(path.join(config.stateDir, "jobs.json")));
	client?.start(async (m) => {
		const started = Date.now();
		try { return await router.handle(m.chatKey, m.text, m); }
		finally { log.info("[chat] turn completed", { durationMs: Date.now() - started, rss: process.memoryUsage().rss }); }
	});
	log.info(client ? "[wecom] WebSocket connecting" : "[wecom] disabled; scheduler only");
	const sweeper = setInterval(() => router.sweep(), 60_000);
	let stopping = false;
	const shutdown = (signal: string): void => {
		if (stopping) return;
		stopping = true;
		log.info(`[minipibot] ${signal}, shutting down`);
		client?.stop();
		scheduler.stop();
		clearInterval(sweeper);
		void Promise.all([router.disposeAll(), ...jobsInFlight]).then(() => {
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
}

main().catch((err: unknown) => {
	if (activeConfig) markUncleanShutdown(activeConfig, "fatal startup/runtime error");
	log.error("[minipibot] fatal:", err);
	log.close();
	process.exit(1);
});
