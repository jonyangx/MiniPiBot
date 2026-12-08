import type { Api, AssistantMessage, Model, ModelThinkingLevel } from "@earendil-works/pi-ai";
import type { ModelRoute, ModelRouteRequest } from "@earendil-works/pi-coding-agent";

/**
 * 模型故障转移路由（BRD-020：正常模型 + fallback 模型）。
 *
 * pi SDK 原生 virtual model 路由缝：registerVirtualModel 的 route() 在每次请求前执行，
 * `reason: "retry"` 携带上一次失败（failed.message.stopReason/errorMessage），路由状态
 * （state）持久化在会话分支上（跨 TTL/重启随 JSONL 恢复）——「会话与模型黏贴」由
 * SDK 状态原语直接承接，宿主零自建会话表。
 *
 * 黏贴语义（用户定则）：
 * - 轮内（continuation）：黏贴本轮已在处理的模型（previous）——prompt cache 与 thinking
 *   签名不失效（SDK 指引）。
 * - 轮间：主模型失败转 fallback 后，同一会话后续轮继续用 fallback（state.active），
 *   不来回抖动；超过恢复冷却（5min）后的下一个用户轮试回主模型——失败则再次黏贴
 *   fallback（自愈探测的代价 = 每 5min 最多一次失败请求）。
 */

/** 故障转移路由状态（JSON 持久化在会话分支）。 */
export interface FailoverState {
	active: "primary" | "fallback";
	/** 转入 fallback 的时刻（ms）；恢复冷却判定用。 */
	fallbackSince?: number;
}

/** 恢复探测冷却：fallback 黏贴期内不试主模型；到期后下一个用户轮恢复探测。 */
export const FALLBACK_RECOVERY_MS = 5 * 60 * 1000;

/** 模型目录键（provider/id）。 */
const modelKey = (model: Model<Api>): string => `${model.provider}/${model.id}`;

const sameModel = (a: Model<Api>, b: Model<Api>): boolean => a.provider === b.provider && a.id === b.id;

/**
 * 失败分类：是否值得故障转移。
 * - aborted：用户主动中止——换模型违背意图，不转移。
 * - 上下文溢出：compaction 车道负责（换窗口更小的 fallback 只会更糟），不转移。
 * - 其余（overloaded/429/5xx/网络/认证/计费/未知错误）广谱转移——换一家重试只有帮助，
 *   两个 provider 都挂时结局与单模型一致（轮失败）。
 */
export function isFailoverableError(message: Pick<AssistantMessage, "stopReason" | "errorMessage">): boolean {
	if (message.stopReason === "aborted") return false;
	const text = message.errorMessage ?? "";
	if (!text) return true;
	// 上下文溢出交给 compaction（SDK 在 compaction 后以 retry 理由重路由）——不换模型。
	if (/(context\s*(window|length|limit)|prompt is too long|maximum context|too many tokens|exceeds?.{0,24}context|input.{0,24}too.{0,24}long)/i.test(text)) {
		return false;
	}
	return true;
}

export type FailoverEventKind = "engage" | "recover-attempt";

export interface FailoverEvent {
	kind: FailoverEventKind;
	/** engage：from=主模型键 to=fallback 键（error=失败摘要）；recover-attempt：to=主模型键。 */
	from?: string;
	to: string;
	/** 主模型失败摘要（engage 专用，已截断）。 */
	error?: string;
}

export interface FailoverRouteDeps {
	primary: Model<Api>;
	fallback: Model<Api>;
	now?: () => number;
	/** 宿主可观测钩子（engage=warn / recover-attempt=info，由调用方决定记法）。 */
	onEvent?: (event: FailoverEvent) => void;
}

/**
 * 故障转移路由（registerVirtualModel 的 route 实现）。
 * 主模型请求失败（retry 理由 + 可转移错误）→ 切 fallback 并记黏贴状态；
 * fallback 自己再失败继续 fallback（单级链，无级联）；冷却到期恢复探测主模型。
 *
 * state 参数按 SDK 泛型默认是 unknown（VirtualModelDefinition 非 TState 泛型）——
 * 这里收窄为 FailoverState；损坏的 state 纯函数天然 fail-open：
 * active !== "fallback" → 走主模型路径，fallbackSince 非数字 → 视为冷却已到（恢复探测）。
 */
export function routeFailover(
	request: ModelRouteRequest,
	deps: FailoverRouteDeps,
): ModelRoute {
	const { primary, fallback } = deps;
	const now = deps.now?.() ?? Date.now();
	const state = request.state as FailoverState | undefined;
	const thinkingLevel: ModelThinkingLevel = request.thinkingLevel;

	// retry：SDK 自动重试（含 compaction 后的上下文溢出重试）——只有可转移错误才换模型。
	if (request.reason === "retry" && request.failed) {
		if (!isFailoverableError(request.failed.message)) {
			return { model: request.failed.model, thinkingLevel, state };
		}
		if (sameModel(request.failed.model, primary)) {
			deps.onEvent?.({
				kind: "engage",
				from: modelKey(primary),
				to: modelKey(fallback),
				error: (request.failed.message.errorMessage ?? "").slice(0, 160),
			});
			return { model: fallback, thinkingLevel, state: { active: "fallback", fallbackSince: now } };
		}
		// fallback 自己失败：单级链，继续黏贴 fallback 重试（不级联到第三模型）。
		return { model: fallback, thinkingLevel, state };
	}

	// 用户轮：黏贴期内继续 fallback；冷却到期恢复探测主模型。
	if (request.reason === "user") {
		if (state?.active === "fallback") {
			const since = typeof state.fallbackSince === "number" ? state.fallbackSince : 0;
			if (now - since < FALLBACK_RECOVERY_MS) {
				return { model: fallback, thinkingLevel, state };
			}
			deps.onEvent?.({ kind: "recover-attempt", from: modelKey(fallback), to: modelKey(primary) });
		}
		return {
			model: primary,
			thinkingLevel,
			state: state?.active === "primary" ? state : { active: "primary" },
		};
	}

	// continuation / direct：黏贴上一成功模型（无 previous 时按黏贴状态）。
	const sticky = request.previous?.model ?? (state?.active === "fallback" ? fallback : primary);
	return { model: sticky, thinkingLevel, state };
}
