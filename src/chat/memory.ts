import path from "node:path";
import type {
	AgentSession,
	ModelRuntime,
	ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import type { ExtractionRunner } from "@amaster.ai/pi-memory";
import { loadPiMemory } from "../infra/sdk.ts";
import { sanitizeId, type AppConfig } from "../config/config.ts";
import { memoryModelRegistry } from "../agent/session.ts";
import { log } from "../infra/logger.ts";

/**
 * 跨会话 memory —— 复用 @amaster.ai/pi-memory（AGENTS.md 复用原则，用户指定
 * memory 模块不重复开发；verdict: reuse as-is，Apache-2.0，纯 JS，<5MB）。
 *
 * Mode 2 (host-controlled)：**每个会话 scope 一个私有 MemoryStore**
 * （stateDir/memories/<scope>/，MEMORY.md + USER.md 都不跨用户共享）。
 * memory_* 工具注入该会话的 customTools；MEMORY/USER 摘要经
 * appendSystemPrompt 注入（快照语义：只在 store.loadFromDisk() 重建——
 * 写类工具成功后宿主刷新，见下方包装层）。
 *
 * 后台 extraction（派生子代理调 LLM 汇总对话）默认关闭
 * （MINIPIBOT_MEMORY_EXTRACTION=1 开启）；开启时注入本进程 ModelRegistry，
 * 不会摸到用户全局 ~/.pi/agent 凭据。
 */
export interface MemoryScope {
	tools: ToolDefinition[];
	readonly appendSystemPrompt: string[];
	/** 订阅会话 turn_end 驱动后台抽取；返回退订函数（会话释放时调用） */
	attachExtraction(session: AgentSession): () => void;
	shutdown(): void;
}

const WRITE_TOOLS = new Set(["memory_add", "memory_replace", "memory_remove"]);

export async function createMemoryScope(
	config: AppConfig,
	modelRuntime: ModelRuntime,
	scopeId: string,
): Promise<MemoryScope> {
	const { MemoryStore, createMemoryTools, createExtractionRunner } = await loadPiMemory(config.stateDir);
	const store = new MemoryStore({ dir: path.join(config.stateDir, "memories", sanitizeId(scopeId)) });
	await store.loadFromDisk();

	const tools = createMemoryTools(store).map((tool) => {
		// SAFETY: pi-memory 工具与 SDK ToolDefinition 同构（execute 五参）；仅读取 name 并按原签名转发参数。
		const def = tool as unknown as {
			name: string;
			execute: (
				id: string,
				params: unknown,
				signal: AbortSignal | undefined,
				onUpdate: unknown,
				ctx: unknown,
			) => Promise<unknown>;
		};
		if (!WRITE_TOOLS.has(def.name)) return tool;
		// SAFETY: 仅覆写 execute，其余字段原样保留，签名与 SDK ToolDefinition 一致。
		return {
			...tool,
			execute: async (
				id: string,
				params: unknown,
				signal: AbortSignal | undefined,
				onUpdate: unknown,
				ctx: unknown,
			) => {
				const result = await def.execute(id, params, signal, onUpdate, ctx);
				try {
					await store.loadFromDisk(); // 重建系统提示快照
				} catch (err) {
					log.error("[memory] snapshot refresh failed:", err);
				}
				return result;
			},
		} as unknown as ToolDefinition;
	});

	let runner: ExtractionRunner | null = null;
	if (config.memoryExtraction) {
		runner = createExtractionRunner({
			store,
			modelConfig: { provider: config.modelProvider, model: config.modelId },
			interval: 5,
			modelRegistry: await memoryModelRegistry(config.stateDir, modelRuntime),
		});
	}

	return {
		tools,
		get appendSystemPrompt() {
			return [store.formatAllForSystemPrompt()];
		},
		attachExtraction(session: AgentSession): () => void {
			if (!runner) return () => {};
			let turnIndex = 0; // pi 会话事件的 turn_end 不带 turnIndex，宿主自计
			const unsubscribe = session.subscribe((event) => {
				if (event.type === "turn_end") {
					turnIndex += 1;
					runner.onTurnEnd({
						turnIndex,
						message: event.message,
						toolResults: event.toolResults,
					});
				}
			});
			return unsubscribe;
		},
		shutdown() {
			runner?.shutdown();
		},
	};
}
