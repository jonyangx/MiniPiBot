import type { ModelRuntime, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { createBotSession, openChatSessionManager, type BotModel } from "./agent/session.ts";
import type { AppConfig } from "./config.ts";
import path from "node:path";
import { createMemoryScope } from "./memory.ts";
import type { ChatMeta, ChatResource } from "./router.ts";
import { enabledModelsPath, providerModelIds, readEnabledModels, readModelsJson } from "./setup.ts";
import { createA2ATool, createClaudeCodeTool } from "./tools/agent-calls.ts";
import { createBashTool } from "./tools/bash.ts";

/**
 * 共享装配（src/index.ts 服务形态与 src/cli.ts 终端形态的唯一来源）。
 *
 * 装配去重是插件化的最小有收益子集（第一性原理分析结论）：加一个新工具
 * 今天要改 config + index + cli 三处，收敛到这里后只改 config 与本文件。
 * 纯代码移动，无新抽象、无运行时依赖；工具集每进程构造一次
 * （claude_code 的 busy 锁是进程级单并发语义，必须保持单例）。
 */

/** 每进程一份的聊天工具集：白名单 bash + 管理员扩展工具（A2A / claude_code）。 */
export interface ChatToolset {
	bashTool: ToolDefinition;
	adminExtraTools: ToolDefinition[];
}

export function buildChatToolset(config: AppConfig): ChatToolset {
	return {
		bashTool: createBashTool({
			allowlist: config.bashAllowlist,
			cwd: config.stateDir,
			sensitivePatterns: config.sensitivePatterns,
			hardDeny: config.shellHardDeny,
		}),
		// 管理员扩展工具：A2A 远端 agent 与本地 claude cli（均白名单化，见 config）。
		adminExtraTools: [
			...(config.a2aAgents.length ? [createA2ATool(config.a2aAgents)] : []),
			...(config.claudeWorkdirs.length
				? [createClaudeCodeTool({ workdirs: config.claudeWorkdirs, taskWorkspace: config.tmpDir, allowedTools: config.claudeAllowedTools })]
				: []),
		],
	};
}

/**
 * /models、/model 只看 minipibot 生效模型列表，不暴露 pi 内建目录。
 * 生效 = models.enabled.json（运营者经 setup --set / --add-model 显式启用）∪ 默认模型；
 * enabled 文件缺失/为空时回退整个 models.json 目录（向后兼容手工维护的配置，
 * copy-global 复制的整本目录在运营者显式启用前不进入列表）。
 * models.json 启动时加载一次，改配置需重启。
 */
export function configuredModelList(config: AppConfig): Array<{ provider: string; id: string }> {
	const models = readModelsJson(config.modelsJsonPath);
	const catalog: Array<{ provider: string; id: string }> = [];
	for (const [name, entry] of Object.entries(models?.providers ?? {})) {
		for (const id of providerModelIds(entry)) catalog.push({ provider: name, id });
	}
	const enabled = readEnabledModels(enabledModelsPath(config.stateDir));
	let list = catalog;
	if (enabled.length) {
		const keys = new Set(enabled);
		list = catalog.filter((m) => keys.has(`${m.provider}/${m.id}`));
	}
	if (!list.some((m) => m.provider === config.modelProvider && m.id === config.modelId)) {
		list = [{ provider: config.modelProvider, id: config.modelId }, ...list];
	}
	return list;
}

/**
 * 单聊信任档位（安全边界单点，勿散落复制）：
 * - admin（MINIPIBOT_ADMIN_USERIDS）/ operator（终端形态）：白名单 bash + a2a + claude_code。
 *   claude_code 子 claude 的 Bash 不经白名单门禁（`--allowedTools` 预授权），等价于
 *   白名单外任意执行面——只给管理员与终端操作员。
 * - all-users（MINIPIBOT_TOOLS_FOR_ALL_USERS=1）：仅白名单 bash——零风险 shell 全员放开，
 *   任意执行面不放。
 * - none / 群聊：无工具（群聊不受任何开关影响）。
 */
export type ChatTrust = "admin" | "operator" | "all-users" | "none";

export function trustFor(meta: ChatMeta, config: AppConfig): ChatTrust {
	if (meta.isGroup) return "none";
	if (config.adminUserids.includes(meta.fromUserid)) return "admin";
	return config.toolsForAllUsers ? "all-users" : "none";
}

export function chatToolsFor(meta: ChatMeta, toolset: ChatToolset, trust: ChatTrust): ToolDefinition[] {
	if (meta.isGroup || trust === "none") return [];
	if (trust === "admin" || trust === "operator") return [toolset.bashTool, ...toolset.adminExtraTools];
	return [toolset.bashTool];
}

/**
 * ChatRouter create 回调主体：私有 memory（群聊无）+ 持久 JSONL 会话 + 按信任档位注入工具。
 * 错误路径逐字保留：memory 创建成功但会话创建失败时必须回收 memory 资源再抛出。
 * transcriptFile 供 ChatRouter sweep 检查活跃会话的 JSONL 增长（超限 retire → 重开轮转）。
 */
export async function createChatResource(
	config: AppConfig,
	runtime: { modelRuntime: ModelRuntime; model: BotModel },
	opts: { key: string; meta: ChatMeta; trust: ChatTrust; toolset: ChatToolset },
): Promise<ChatResource> {
	// 群聊不加载任何私有记忆或运维权限。
	const memory = opts.meta.isGroup ? undefined : await createMemoryScope(config, runtime.modelRuntime, opts.key);
	try {
		// sessionManager 创建（mkdir/rename，SD 满会抛）必须在 try 内：失败时回收 memory 再抛，
		// 否则每次失败的 create 泄漏一份 MemoryStore + extraction runner（评审 delta 复核）。
		const sessionManager = await openChatSessionManager(config, opts.key);
		const session = await createBotSession({
			config,
			modelRuntime: runtime.modelRuntime,
			model: runtime.model,
			sessionManager,
			loadExtensions: opts.trust === "admin" || opts.trust === "operator",
			customTools: chatToolsFor(opts.meta, opts.toolset, opts.trust),
			memory,
		});
		return {
			session,
			detach: memory?.attachExtraction(session),
			shutdown: () => memory?.shutdown(),
			transcriptFile: () => sessionManager.getSessionFile(),
		};
	} catch (err) {
		memory?.shutdown();
		throw err;
	}
}
