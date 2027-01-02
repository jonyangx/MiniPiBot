import assert from "node:assert/strict";
import { test } from "node:test";
import { computeHarnessFingerprint, sameFingerprint } from "../../src/chat/harness-fingerprint.ts";
import { fakeConfig } from "../helpers.ts";

const TOOLS = [
	{ name: "b", parameters: { type: "object" } },
	{ name: "a", parameters: { type: "object", required: ["x"] } },
];

test("harness 指纹：同输入稳定，工具顺序无关（按名排序）", () => {
	const config = fakeConfig("/tmp/mpb-fp");
	const a = computeHarnessFingerprint({ config, promptSections: ["## A", "## B"], tools: TOOLS, trust: "admin" })!;
	const b = computeHarnessFingerprint({ config, promptSections: ["## A", "## B"], tools: [...TOOLS].reverse(), trust: "admin" })!;
	assert.equal(a.promptHash, b.promptHash);
	assert.equal(a.toolsHash, b.toolsHash, "工具顺序不影响指纹");
	assert.equal(a.rulesHash, b.rulesHash);
	assert.ok(sameFingerprint(a, b));
});

test("harness 指纹：四要素任一变化都会改变对应摘要（归因前提）", () => {
	const config = fakeConfig("/tmp/mpb-fp");
	const base = computeHarnessFingerprint({ config, promptSections: ["## A"], tools: TOOLS, trust: "admin" })!;
	const promptChanged = computeHarnessFingerprint({ config, promptSections: ["## A 改"], tools: TOOLS, trust: "admin" })!;
	assert.notEqual(base.promptHash, promptChanged.promptHash);
	assert.equal(base.toolsHash, promptChanged.toolsHash, "只改 prompt 不动工具摘要");

	const toolChanged = computeHarnessFingerprint({ config, promptSections: ["## A"], tools: [...TOOLS, { name: "c", parameters: {} }], trust: "admin" })!;
	assert.notEqual(base.toolsHash, toolChanged.toolsHash);

	const ruleChanged = computeHarnessFingerprint({
		config: { ...config, approvalMode: "off" },
		promptSections: ["## A"],
		tools: TOOLS,
		trust: "admin",
	})!;
	assert.notEqual(base.rulesHash, ruleChanged.rulesHash, "审批模式属业务规则面");
	assert.equal(base.promptHash, ruleChanged.promptHash);

	const trustChanged = computeHarnessFingerprint({ config, promptSections: ["## A"], tools: TOOLS, trust: "all-users" })!;
	assert.notEqual(base.rulesHash, trustChanged.rulesHash, "信任档位属业务规则面");
});

test("harness 指纹：空注入段/空工具也产出稳定摘要（fail-open 不抛错）", () => {
	const config = fakeConfig("/tmp/mpb-fp");
	const fp = computeHarnessFingerprint({ config, promptSections: [undefined, ""], tools: [], trust: "none" });
	assert.ok(fp);
	assert.equal(fp!.promptHash.length, 16);
	assert.equal(sameFingerprint(undefined, undefined), true);
	assert.equal(sameFingerprint(fp, undefined), false);
});
