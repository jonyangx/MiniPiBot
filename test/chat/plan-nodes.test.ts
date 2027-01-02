import assert from "node:assert/strict";
import { test } from "node:test";
import { PLAN_NODES_MAX, describePlanNodes, validatePlanNodes } from "../../src/chat/plan-nodes.ts";

const TOOLS = ["read", "edit", "bash", "pi_code_agent"];

test("计划节点：合法 DAG 通过，保留依赖/判据/工具/输入引用", () => {
	const verdict = validatePlanNodes([
		{ id: "scan", goal: "找出所有 charge() 调用点", tool: "read", done_condition: "grep 结果含 checkout.py" },
		{ id: "edit", goal: "替换 checkout.py 的旧 charge 调用", tool: "edit", done_condition: "pytest tests/test_checkout.py exit_code == 0", depends_on: ["scan"], input_ref: "scan.json" },
	], TOOLS);
	assert.equal(verdict.ok, true);
	if (!verdict.ok) return;
	assert.equal(verdict.nodes.length, 2);
	assert.deepEqual(verdict.nodes[1]!.depends_on, ["scan"]);
	assert.match(describePlanNodes(verdict.nodes), /2 节点（无依赖起始 1 个、落工具 2 个/);
});

test("计划节点：fail-closed 四类——重复 id / 引用后文 / 工具不在白名单 / 落工具缺判据", () => {
	const dup = validatePlanNodes([{ id: "a", goal: "x" }, { id: "a", goal: "y" }], TOOLS);
	assert.equal(dup.ok, false);
	if (!dup.ok) assert.match(dup.reason, /重复/);

	const forward = validatePlanNodes([{ id: "b", goal: "y", depends_on: ["a"] }, { id: "a", goal: "x" }], TOOLS);
	assert.equal(forward.ok, false, "只允许引用更早节点（同时排除环与引用后文）");
	if (!forward.ok) assert.match(forward.reason, /更早/);

	const unknownTool = validatePlanNodes([{ id: "a", goal: "x", tool: "rm_rf", done_condition: "ok" }], TOOLS);
	assert.equal(unknownTool.ok, false);
	if (!unknownTool.ok) assert.match(unknownTool.reason, /不在本会话可用工具内/);

	const noCondition = validatePlanNodes([{ id: "a", goal: "x", tool: "edit" }], TOOLS);
	assert.equal(noCondition.ok, false, "落工具的节点没有完成判据 ⇒ 只能靠感觉收工");
	if (!noCondition.ok) assert.match(noCondition.reason, /done_condition/);
});

test("计划节点：边界——空/超上限/坏形态都被拒；未给工具白名单时不校验工具名", () => {
	assert.equal(validatePlanNodes([]).ok, false);
	assert.equal(validatePlanNodes(undefined).ok, false);
	const tooMany = Array.from({ length: PLAN_NODES_MAX + 1 }, (_, i) => ({ id: `n${i}`, goal: "x" }));
	assert.equal(validatePlanNodes(tooMany).ok, false);
	assert.equal(validatePlanNodes([{ id: "A", goal: "x" }]).ok, false, "id 必须小写");
	assert.equal(validatePlanNodes([{ id: "a", goal: "" }]).ok, false);
	// 无白名单（未注入 allowedTools）→ 只校验结构，不校验工具名（既有调用方零改动）
	assert.equal(validatePlanNodes([{ id: "a", goal: "x", tool: "any_tool", done_condition: "ok" }]).ok, true);
});

test("波次计算：链式依赖 → 逐波串行；并列只读 → 同波并行；变更节点恒独占一波", async () => {
	const { planWaves, describeWaves } = await import("../../src/chat/plan-nodes.ts");
	const readOnly = ["read", "grep"];
	// 链：a → b → c 全读：三波，各 1 个（依赖强制串行）
	const chain = [
		{ id: "a", goal: "x", tool: "read", done_condition: "ok" },
		{ id: "b", goal: "x", tool: "read", done_condition: "ok", depends_on: ["a"] },
		{ id: "c", goal: "x", tool: "grep", done_condition: "ok", depends_on: ["b"] },
	];
	const wavesChain = planWaves(chain, { readOnlyTools: readOnly });
	assert.deepEqual(wavesChain.map((w) => w.nodes), [["a"], ["b"], ["c"]]);
	assert.ok(wavesChain.every((w) => !w.parallel), "单节点波不算并行");

	// 并列只读：三波合一，可并行
	const fan = [
		{ id: "a", goal: "x", tool: "read", done_condition: "ok" },
		{ id: "b", goal: "x", tool: "read", done_condition: "ok" },
		{ id: "c", goal: "x", tool: "grep", done_condition: "ok" },
	];
	const wavesFan = planWaves(fan, { readOnlyTools: readOnly });
	assert.deepEqual(wavesFan.map((w) => w.nodes), [["a", "b", "c"]]);
	assert.equal(wavesFan[0]!.parallel, true);
	assert.match(describeWaves(wavesFan), /1 波（可并行 1 波）/);

	// 读 + 写混合：写节点独占一波，后续读不得与写同波
	const mixed = [
		{ id: "r1", goal: "x", tool: "read", done_condition: "ok" },
		{ id: "w1", goal: "x", tool: "edit", done_condition: "ok" },
		{ id: "r2", goal: "x", tool: "grep", done_condition: "ok" },
	];
	const wavesMixed = planWaves(mixed, { readOnlyTools: readOnly });
	// r1/r2 无依赖且都是只读 ⇒ 同波可并行；w1 是变更节点 ⇒ 独占一波（不与任何读同波）
	assert.deepEqual(wavesMixed[0]!.nodes, ["r1", "r2"], "无依赖只读节点同波");
	assert.equal(wavesMixed[0]!.parallel, true);
	assert.deepEqual(wavesMixed[1]!.nodes, ["w1"], "变更节点独占一波");
	assert.equal(wavesMixed[1]!.parallel, false, "写波绝不标并行");

	// 缺省（不给只读集）：声明 tool 的节点一律按变更处理（fail-safe，不谎报可并行）
	const wavesStrict = planWaves(fan);
	assert.ok(wavesStrict.every((wave) => !wave.parallel), "未知只读集时不得宣称可并行");
});
