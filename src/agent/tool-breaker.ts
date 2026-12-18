import { AsyncLocalStorage } from "node:async_hooks";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { emitDiagnostic } from "../infra/diagnostics.ts";
import { log } from "../infra/logger.ts";

/**
 * 工具循环熔断（host 层保障 customTools）。
 *
 * 模型陷入同工具反复调用（失败重试 / 幻觉循环）时烧云 API 钱与时间——SDK 无内建
 * 熔断，宿主在 customTools 的 execute 外包一层计数：**单轮**内同一工具调用次数
 * 超过阈值，该工具本轮直接返回引导信息（不再执行），强制模型以文字收尾止损。
 *
 * 计数为「单轮」语义：runTurn 开始时 reset（src/agent/session.ts），计数随
 * execute 进入同步自增（同批并行调用各自计一次）。「同工具」按工具名区分，各工具
 * 独立计数；其他工具不受已熔断工具影响。
 */

/**
 * 熔断引导信息：明确告知工具本轮不可用 + 要求直接文字回复（模型将此文本视作
 * 工具结果，下一轮生成即按引导收敛）。
 */
export function breakerReply(toolName: string, limit: number): string {
	return [
		`工具调用熔断：${toolName} 本轮已调用 ${limit} 次，达到上限，本轮内不会再执行。`,
		"本轮无可用工具，请停止调用任何工具，直接用文字回复用户：基于已获得的信息总结结果；信息不足就如实说明，不要继续尝试工具。",
	].join("\n");
}

/**
 * BRD-008 §4.2：受管调用包装作用域——同一稳定 ID 的嵌套执行不重复扣减
 * （SDK 直调、发现后调用与受管间接调用共享同一计数实例）。
 */
const wrapScope = new AsyncLocalStorage<{ toolId: string }>();

/** 会话级熔断器：包装该会话的全部 customTools（计数每轮重置）。 */
export class TurnToolBreaker {
	readonly limit: number;
	private readonly calls = new Map<string, number>();
	private readonly tripped = new Set<string>();

	constructor(limit: number) {
		this.limit = limit;
	}

	/**
	 * 按宿主稳定 ID 记一次调用尝试（§4.2 consume 语义）。
	 * 当前执行已在同 ID 的包装作用域内（嵌套间接调用）时返回 false 且不重复扣减。
	 */
	consume(toolId: string): boolean {
		const active = wrapScope.getStore();
		if (active?.toolId === toolId) return false;
		return this.record(toolId);
	}

	/** 单轮开始：清空计数与熔断标记。 */
	reset(): void {
		this.calls.clear();
		this.tripped.clear();
	}

	/**
	 * 记录一次调用尝试。返回 true = 已超限（熔断，调用方应返回引导信息而非执行）。
	 * 计数在 execute 进入时同步自增，同批并行调用各自计一次。
	 */
	record(toolName: string): boolean {
		const calls = (this.calls.get(toolName) ?? 0) + 1;
		this.calls.set(toolName, calls);
		return calls > this.limit;
	}

	/** 包装工具数组：每个工具的 execute 前置计数，超限返回引导信息。 */
	wrap(tools: ToolDefinition[]): ToolDefinition[] {
		return tools.map((tool) => {
			const breaker = this;
			const wrapped: ToolDefinition = {
				...tool,
				execute: async (toolCallId, params, signal, onUpdate, ctx) => {
					if (breaker.consume(tool.name)) {
						// 首次熔断告警一次（重复触发不再刷屏）；后续调用计数仍记录，便于诊断。
						if (!breaker.tripped.has(tool.name)) {
							breaker.tripped.add(tool.name);
							log.warn("[session] tool loop breaker tripped", { tool: tool.name, limit: breaker.limit });
							// BRD-012 R1：熔断事件进诊断流（反思输入）。
							emitDiagnostic({ kind: "tool-breaker", summary: `工具 ${tool.name} 单轮调用超过 ${breaker.limit} 次被熔断（模型疑似循环调用）` });
						}
						return {
							content: [{ type: "text" as const, text: breakerReply(tool.name, breaker.limit) }],
							details: undefined,
						};
					}
					// 同 ID 嵌套执行（工具内部间调受管路径）不重复扣减。
					return wrapScope.run({ toolId: tool.name }, () => tool.execute(toolCallId, params, signal, onUpdate, ctx));
				},
			};
			return wrapped;
		});
	}
}
