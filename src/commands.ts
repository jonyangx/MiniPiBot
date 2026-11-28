import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { BotModel, TurnSession } from "./agent/session.ts";

/**
 * 命令注册表：宿主直答的斜杠命令（不经 LLM、单独成轮）。
 *
 * ChatRouter 只保留生命周期（串行/排队/屏障/TTL），命令的匹配与执行在此扩展——
 * 新增命令 = 实现 BotCommand 并注入 RouterOptions.commands，不再改 router 本体。
 *
 * 不进注册表的命令（各归其位，勿混）：
 * - `/update`、`/restart`：ops.ts 的 stage-0 门禁（连 SDK 会话都不建、不受轮超时约束），
 *   在 router.handle 之前由宿主拦截；
 * - `/exit`、`/quit`：终端 REPL 本地命令（src/cli.ts TerminalChat）。
 */

/** 命令执行上下文：router 提供会话与状态访问，命令实现保持无内部状态、可独立单测。 */
export interface CommandContext {
	key: string;
	/** 本轮的会话（命令直答不经 LLM，但 /model 切换要改会话模型）。 */
	session: TurnSession;
	/** 会话形态：群聊共享会话，/model 切换影响全群——命令须自行门禁。 */
	isGroup: boolean;
	/** 共享模型目录（进程级 ModelRuntime；命令不另建 SDK runtime）。 */
	runtime?: Pick<ModelRuntime, "getModels" | "getModel">;
	/** minipibot 自己配置的模型列表；注入后 /models 只列配置、/model 只允许列表内切换。 */
	configuredModels?: () => Array<{ provider: string; id: string }>;
	/** per-key 已选模型（TTL 重建后 router 据此在重开的会话上恢复）。 */
	getSelectedModel(): BotModel | undefined;
	setSelectedModel(model: BotModel): void;
	/** 会话当前模型（未切换过时来自 session 本身）。 */
	currentModel(): BotModel | undefined;
	/** 会话切换模型（含能力探测与 persist:false）。 */
	switchModel(model: BotModel): Promise<void>;
}

export interface BotCommand {
	/** 是否命中本命令（对 trim 后文本判定；调用方按注册顺序取第一个命中）。 */
	matches(text: string): boolean;
	/** true = 排序屏障：忙时排队不与普通消息合并成批，单独成轮直答。 */
	barrier: boolean;
	/** 命中后的宿主直答；返回文本作为本轮回复。 */
	execute(ctx: CommandContext, text: string): Promise<string>;
}

const CONFIG_HINT = "（配置：<stateDir>/models.json 或 minipibot setup）";
const GROUP_DENY = "群聊不支持模型命令；请在与 bot 的单聊中使用 /models、/model。";

function markCurrent(models: readonly { provider: string; id: string }[], current?: BotModel): string {
	return models
		.map((m) => `${m.provider}/${m.id}${current?.provider === m.provider && current.id === m.id ? " （当前）" : ""}`)
		.join("\n");
}

/** /models、/model：查看/切换 minipibot 自己配置的模型（默认注册表）。 */
export function modelCommands(): BotCommand[] {
	return [
		{
			matches: (text) => /^\/models(?:\s|$)/.test(text.trim()),
			barrier: true,
			execute: async (ctx) => {
				if (ctx.isGroup) return GROUP_DENY;
				const runtime = ctx.runtime;
				if (!runtime) return "模型命令未启用。";
				const current = ctx.getSelectedModel() ?? ctx.currentModel();
				if (ctx.configuredModels) {
					const configured = ctx.configuredModels();
					return `已配置模型：\n${markCurrent(configured, current) || "（无）"}\n切换：/model <provider>/<model-id>${CONFIG_HINT}`;
				}
				const models = runtime.getModels();
				return `模型目录：\n${markCurrent(models, current) || "（无模型）"}\n切换：/model <provider>/<model-id>`;
			},
		},
		{
			matches: (text) => /^\/model(?:\s|$)/.test(text.trim()),
			barrier: true,
			execute: async (ctx, text) => {
				if (ctx.isGroup) return GROUP_DENY;
				const runtime = ctx.runtime;
				if (!runtime) return "模型命令未启用。";
				const input = text.trim();
				const current = ctx.getSelectedModel() ?? ctx.currentModel();
				if (input === "/model") {
					return `当前模型：${current ? `${current.provider}/${current.id}` : "未选择"}\n用法：/model <provider>/<model-id>；/models 查看配置列表。`;
				}
				const match = /^\/model\s+([^/\s]+)\/(\S+)$/.exec(input);
				if (!match) return "用法：/models 或 /model <provider>/<model-id>";
				const [, provider, modelId] = match;
				// 只允许切换 minipibot 自己配置的模型；目录里其他模型一律拒绝。
				const configured = ctx.configuredModels?.();
				if (configured && !configured.some((m) => m.provider === provider && m.id === modelId)) {
					return `模型 ${provider}/${modelId} 不在 minipibot 配置列表中；可用：\n${configured.map((m) => `${m.provider}/${m.id}`).join("\n") || "（无）"}\n${CONFIG_HINT}`;
				}
				const model = runtime.getModel(provider, modelId);
				if (!model) return `模型不存在：${provider}/${modelId}；用 /models 查看配置列表。`;
				try {
					await ctx.switchModel(model);
					ctx.setSelectedModel(model);
					return `已切换模型：${model.provider}/${model.id}`;
				} catch (err) {
					return `模型切换失败：${(err as Error).message}`;
				}
			},
		},
	];
}
