import type { AgentSession } from "@earendil-works/pi-coding-agent";
import type { InlineExtension, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { log } from "../infra/logger.ts";

/**
 * BRD-008 §4.1：SDK 1.7.0 发现接缝（tool_search 工厂 + 宿主守卫）。
 *
 * - 经 `extensionFactories` 显式挂载 SDK 原厂 `createToolSearchExtension()`；
 *   用受限 ExtensionAPI 转发该工厂所需的 registerTool/getAllTools/getActiveTools/
 *   setActiveTools/on，其余宿主能力（exec/sendMessage/exec 等）不暴露。
 * - 只把当前有权受管 deferred 元数据传给工厂（过滤在宿主）；注册的搜索工具包同一执行守卫。
 * - 过滤激活请求为当前可见集合（setActiveTools 过滤），并保留仍获权的已激活工具。
 * - 最终执行守卫：deferred 工具即使经 ctx.executeTool 到达，也要实时复查目录资格。
 * - 保持 noTools: "builtin"，省略空 tools allowlist（装配不变量不回退）。
 */

/** 实时资格判定（目录投影单点；宿主在每轮/每次执行时提供当前 scope）。 */
export type DiscoveryGuard = (toolName: string) => boolean;

/** 执行守卫包装：不可用即拒绝并返回可定位回执（后端执行 0 次）。 */
export function wrapWithExecutionGuard(tool: ToolDefinition, guard: DiscoveryGuard): ToolDefinition {
	const wrapped: ToolDefinition = {
		...tool,
		execute: async (toolCallId, params, signal, onUpdate, ctx) => {
			if (!guard(tool.name)) {
				return {
					content: [{ type: "text" as const, text: `工具 ${tool.name} 当前不可用（授权或配置已变化）。请重新确认能力来源，不要重试旧引用。` }],
					details: undefined,
				};
			}
			return tool.execute(toolCallId, params, signal, onUpdate, ctx);
		},
	};
	return wrapped;
}

/** 搜索入参校验（§4.1：query 1..200 字符、limit 1..8 缺省 8）。 */
export function normalizeSearchInput(input: { query?: unknown; limit?: unknown }): { query: string; limit: number } | { error: string } {
	const query = typeof input.query === "string" ? input.query.trim() : "";
	if (query.length < 1 || query.length > 200) return { error: "query 必须是 1~200 字符" };
	let limit = 8;
	if (input.limit !== undefined && input.limit !== null) {
		if (typeof input.limit !== "number" || !Number.isInteger(input.limit) || input.limit < 1 || input.limit > 8) {
			return { error: "limit 必须是 1~8 的整数" };
		}
		limit = input.limit;
	}
	return { query, limit };
}

/** 宿主侧发现选项（SDK 工厂函数由 createBotSession 在 loadSdk 后补齐）。 */
export interface DiscoveryHostOptions {
	/** 当前可见工具名（deferred 有权候选）。 */
	deferredNames: () => string[];
	/** 执行守卫（实时资格）。 */
	guard: DiscoveryGuard;
	/** 收窄后的活动集合（direct + 已激活 deferred）。 */
	activeNames: () => string[];
	/** BRD-008 B（FR-5）：MCP 工具激活谓词（tool_search 激活请求里的 mcp__ 名按当前配置实时判定——
	 * MCP 工具清单不可预枚举（R5），声明集合之外按谓词放行；执行安全仍由守卫 tool_call 即时校验）。 */
	activationAllowed?: (toolName: string) => boolean;
}

export interface DiscoveryOptions extends DiscoveryHostOptions {
	/** SDK 模块（loadSdk 产物；createToolSearchExtension 由此取得）。 */
	createToolSearchExtension: () => InlineExtension;
}

export interface DiscoveryHandle {
	/** 经 DefaultResourceLoader.extensionFactories 挂载。 */
	factory: InlineExtension;
	/** 会话构造后收窄活动集合（direct ∪ tool_search）。 */
	narrowAfterCreate: (session: AgentSession) => void;
}

/**
 * 构造受限发现工厂。工厂注册本身不依赖 session_start（§4.1：不为发现启动旧扩展生命周期）。
 * setActiveTools 过滤：只保留当前可见集合内的名字（SDK 忽略 unknown/hidden，宿主再过滤一层）。
 */
export function createDiscoveryFactory(options: DiscoveryOptions): DiscoveryHandle {
	const wrapped = (pi: unknown): void => {
		const api = pi as {
			registerTool: (tool: ToolDefinition) => void;
			getAllTools: () => Array<{ name: string }>;
			getActiveTools: () => string[];
			setActiveTools: (names: string[]) => void;
			on: (event: string, handler: unknown) => () => void;
		};
		const restricted = {
			// 事件订阅转发（工厂可能订阅 session_start 等生命周期；宿主不额外注入事件）。
			on: (event: string, handler: unknown) => api.on(event, handler),
			registerTool: (tool: ToolDefinition) => {
				// 搜索工具（及工厂注册的其它工具）包同一执行守卫：实时资格。
				api.registerTool(wrapWithExecutionGuard(tool, options.guard));
			},
			getAllTools: () => api.getAllTools(),
			getActiveTools: () => api.getActiveTools(),
			// 激活请求过滤为当前可见集合（含仍获权的已激活工具）；mcp__ 名经 activationAllowed 实时判定。
			setActiveTools: (names: string[]) => {
				const visible = new Set([...options.deferredNames(), ...options.activeNames()]);
				const filtered = names.filter((name) => visible.has(name)
					|| (name.startsWith("mcp__") && options.activationAllowed?.(name) === true));
				const dropped = names.length - filtered.length;
				if (dropped > 0) log.info("[discovery] filtered activation requests", { dropped, requested: names.length });
				api.setActiveTools(filtered);
			},
		};
		const factory = options.createToolSearchExtension();
		void (factory as (pi: unknown) => void | Promise<void>)(restricted);
	};
	return {
		factory: wrapped as InlineExtension,
		narrowAfterCreate: (session: AgentSession) => {
			// 收窄活动集合：direct 工具保持声明，搜索工具激活（SDK 默认 inactive）。
			try {
				const names = [...options.activeNames(), "tool_search"];
				session.setActiveToolsByName(names);
			} catch (err) {
				log.warn("[discovery] narrow active tools failed:", (err as Error).message);
			}
		},
	};
}
