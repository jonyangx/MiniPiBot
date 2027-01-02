import assert from "node:assert/strict";
import { test } from "node:test";
import { chargeRunBudget, checkRunBudget, resetRunBudget, runBudgetLimits, runBudgetUsage } from "../../src/ops/run-budget.ts";

test("Run 预算：未配置 env → 面整体关闭（零行为变化）", () => {
	assert.equal(runBudgetLimits({} as NodeJS.ProcessEnv), undefined);
	const limits = runBudgetLimits({} as NodeJS.ProcessEnv);
	chargeRunBudget("run-a", { tokens: 10_000_000, cost: 100 });
	assert.deepEqual(checkRunBudget("run-a", limits), { allowed: true }, "无上限时恒放行");
	resetRunBudget("run-a");
});

test("Run 预算：同一 runId 跨步骤累加（子步骤不另开配额），超限只拦新一步", () => {
	const limits = runBudgetLimits({ MINIPIBOT_RUN_BUDGET_USD: "0.5", MINIPIBOT_RUN_BUDGET_TOKENS: "1000" } as NodeJS.ProcessEnv)!;
	assert.deepEqual(limits, { usd: 0.5, tokens: 1000 });
	chargeRunBudget("run-b", { tokens: 600, cost: 0.2 });
	assert.deepEqual(checkRunBudget("run-b", limits), { allowed: true });
	chargeRunBudget("run-b", { tokens: 400, cost: 0.3 });
	const verdict = checkRunBudget("run-b", limits);
	assert.equal(verdict.allowed, false, "累计到上限即拒绝下一步");
	if (!verdict.allowed) assert.match(verdict.detail, /token 上限|成本上限/, "拒绝文案要指明撞了哪条线");
	assert.equal(runBudgetUsage("run-b").tokens, 1000);
	resetRunBudget("run-b");
	assert.deepEqual(checkRunBudget("run-b", limits), { allowed: true }, "结算后记账释放");
});

test("Run 预算：墙钟上限从首次记账起算；非法值按未配置处理", () => {
	const limits = runBudgetLimits({ MINIPIBOT_RUN_BUDGET_MS: "1000", MINIPIBOT_RUN_BUDGET_USD: "-1" } as NodeJS.ProcessEnv)!;
	assert.deepEqual(limits, { ms: 1000 }, "负值/0 视为未配置");
	chargeRunBudget("run-c", { tokens: 1 }, 1_000);
	assert.deepEqual(checkRunBudget("run-c", limits, 1_500), { allowed: true });
	const late = checkRunBudget("run-c", limits, 2_500);
	assert.equal(late.allowed, false);
	if (!late.allowed) assert.match(late.detail, /时长上限/);
	resetRunBudget("run-c");
});

test("Run 预算：上下文继承——嵌套保留最外层 runId（子任务并进根池）", async () => {
	const { withRunBudgetContext, currentRunBudgetId } = await import("../../src/ops/run-budget.ts");
	assert.equal(currentRunBudgetId(), undefined, "无上下文时为 undefined");
	const seen: Array<string | undefined> = [];
	await withRunBudgetContext("root-run", async () => {
		seen.push(currentRunBudgetId());
		await withRunBudgetContext("child-run", async () => {
			seen.push(currentRunBudgetId());
			await Promise.resolve();
			seen.push(currentRunBudgetId());
		});
		seen.push(currentRunBudgetId());
	});
	assert.deepEqual(seen, ["root-run", "root-run", "root-run", "root-run"], "嵌套不得改写根 runId");
	assert.equal(currentRunBudgetId(), undefined, "退出上下文后归位");
	// 无 runId 时直接执行（不建上下文）
	assert.equal(withRunBudgetContext(undefined, () => currentRunBudgetId()), undefined);
});

test("Run 预算：无 runId 或无 usage 一律放行（fail-open）", () => {
	const limits = runBudgetLimits({ MINIPIBOT_RUN_BUDGET_USD: "0.01" } as NodeJS.ProcessEnv)!;
	assert.deepEqual(checkRunBudget(undefined, limits), { allowed: true });
	chargeRunBudget(undefined, { tokens: 1, cost: 1 });
	assert.deepEqual(checkRunBudget("run-missing", limits), { allowed: true }, "该 run 无记账 → 放行");
	assert.doesNotThrow(() => chargeRunBudget("run-d", undefined));
});
