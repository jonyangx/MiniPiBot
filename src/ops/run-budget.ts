import { AsyncLocalStorage } from "node:async_hooks";
import { log } from "../infra/logger.ts";

/**
 * BRD-059 R3：Run 级预算池（缺省关，env-only）。
 *
 * 材料里的判据：主任务限额 $5，若派出去 10 个子 Agent 各自初始化一份 $5 配额，单任务上限会瞬间
 * 膨胀到 $50+——预算令牌必须**从根 run 原子扣减**。本模块以进程内单点计数实现该语义：
 * 同一 runId 的每次 charge 都在同一处累加（JS 单线程无竞态），子步骤不会各自开新配额。
 *
 * 三条纪律：
 * - **缺省关**：三个 env 都未设置时 `limits()` 返回 undefined，所有调用点零行为变化。
 * - **fail-open**：读不到 usage / 登记表异常一律放行（宁可超支也不误杀正常任务），只记日志。
 * - **只拦新一步，不杀在途**：超限只在「进入下一步」时给可读拒绝文案，绝不在工具/模型调用中打断
 *   （与 BRD-049 红线一致）。
 *
 * env（不进 config.json，重启生效）：
 * - `MINIPIBOT_RUN_BUDGET_USD`：单 run 成本上限（正浮点）
 * - `MINIPIBOT_RUN_BUDGET_TOKENS`：单 run token 上限（正整数）
 * - `MINIPIBOT_RUN_BUDGET_MS`：单 run 墙钟上限（正整数，从首次 charge 起算；与轮超时互补）
 */
export interface RunBudgetLimits {
	usd?: number;
	tokens?: number;
	ms?: number;
}

interface RunLedger {
	tokens: number;
	costUsd: number;
	startedAt: number;
}

/** 根 run 上下文（BRD-059 R3 继承面）：子任务/委派在根 run 的上下文里执行，记账归到同一池。 */
const runContext = new AsyncLocalStorage<string>();

/** 在指定 run 的预算上下文里执行（嵌套时**保留最外层** runId——子步骤不另开配额）。 */
export function withRunBudgetContext<T>(runId: string | undefined, fn: () => T): T {
	const inherited = runContext.getStore();
	const id = inherited ?? runId;
	return id ? runContext.run(id, fn) : fn();
}

/** 当前上下文的根 runId（无上下文 = undefined：调用方回退到自己的 id）。 */
export function currentRunBudgetId(): string | undefined {
	return runContext.getStore();
}

/** 记账表（有界：run 结束后调用 reset；溢出整体清空，绝不无界增长）。 */
const ledgers = new Map<string, RunLedger>();
const MAX_LEDGERS = 256;

function positive(raw: string | undefined): number | undefined {
	if (raw === undefined || raw.trim() === "") return undefined;
	const value = Number(raw);
	return Number.isFinite(value) && value > 0 ? value : undefined;
}

/** 读取 env 限额（三个都没配 → undefined：预算面整体关闭）。 */
export function runBudgetLimits(env: NodeJS.ProcessEnv = process.env): RunBudgetLimits | undefined {
	const usd = positive(env.MINIPIBOT_RUN_BUDGET_USD);
	const tokens = positive(env.MINIPIBOT_RUN_BUDGET_TOKENS);
	const ms = positive(env.MINIPIBOT_RUN_BUDGET_MS);
	if (usd === undefined && tokens === undefined && ms === undefined) return undefined;
	return { ...(usd === undefined ? {} : { usd }), ...(tokens === undefined ? {} : { tokens }), ...(ms === undefined ? {} : { ms }) };
}

/** 当前用量（诊断/测试用；未记账返回全 0）。 */
export function runBudgetUsage(runId: string, now: number = Date.now()): { tokens: number; costUsd: number; elapsedMs: number } {
	const ledger = ledgers.get(runId);
	if (!ledger) return { tokens: 0, costUsd: 0, elapsedMs: 0 };
	return { tokens: ledger.tokens, costUsd: ledger.costUsd, elapsedMs: Math.max(0, now - ledger.startedAt) };
}

/**
 * 是否允许进入下一步：超限返回 `{ allowed: false, detail }`（detail 是可读拒绝文案，直给用户/模型）。
 * 未配置上限、或该 run 尚无记账 → 一律放行。
 */
export function checkRunBudget(
	runId: string | undefined,
	limits: RunBudgetLimits | undefined,
	now: number = Date.now(),
): { allowed: true } | { allowed: false; detail: string } {
	if (!limits || !runId) return { allowed: true };
	const usage = runBudgetUsage(runId, now);
	if (limits.usd !== undefined && usage.costUsd >= limits.usd) {
		return { allowed: false, detail: `本次运行已达成本上限 $${limits.usd}（已用 $${usage.costUsd.toFixed(4)}），已停止后续步骤。可提高 MINIPIBOT_RUN_BUDGET_USD 后重新委派。` };
	}
	if (limits.tokens !== undefined && usage.tokens >= limits.tokens) {
		return { allowed: false, detail: `本次运行已达 token 上限 ${limits.tokens}（已用 ${usage.tokens}），已停止后续步骤。可提高 MINIPIBOT_RUN_BUDGET_TOKENS 后重新委派。` };
	}
	if (limits.ms !== undefined && usage.elapsedMs >= limits.ms) {
		return { allowed: false, detail: `本次运行已达时长上限 ${Math.round(limits.ms / 1000)}s（已用 ${Math.round(usage.elapsedMs / 1000)}s），已停止后续步骤。可提高 MINIPIBOT_RUN_BUDGET_MS 后重新委派。` };
	}
	return { allowed: true };
}

/** 记账（每次模型轮结束调用）：同一 runId 累加，子步骤不另开配额。 */
export function chargeRunBudget(
	runId: string | undefined,
	usage: { tokens?: number; cost?: number } | undefined,
	now: number = Date.now(),
): void {
	if (!runId || !usage) return;
	try {
		const ledger = ledgers.get(runId) ?? { tokens: 0, costUsd: 0, startedAt: now };
		ledger.tokens += Math.max(0, Number(usage.tokens) || 0);
		ledger.costUsd += Math.max(0, Number(usage.cost) || 0);
		if (ledgers.size >= MAX_LEDGERS && !ledgers.has(runId)) ledgers.clear();
		ledgers.set(runId, ledger);
	} catch (err) {
		log.warn("[run-budget] 记账失败（fail-open，不拦截）", (err as Error).message);
	}
}

/** run 结算：释放记账（防无界增长）。 */
export function resetRunBudget(runId: string | undefined): void {
	if (runId) ledgers.delete(runId);
}
