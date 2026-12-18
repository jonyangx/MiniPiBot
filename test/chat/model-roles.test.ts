import assert from "node:assert/strict";
import { test } from "node:test";
import { resolveRoleModel, resolveVisionModel } from "../../src/chat/model-roles.ts";
import { fakeConfig } from "../helpers.ts";

type FakeCatalog = Array<{ provider: string; id: string; input?: string[] }>;

function runtime(catalog: FakeCatalog) {
	return {
		getModel: (provider: string, id: string) => catalog.find((m) => m.provider === provider && m.id === id),
	};
}

test("resolveRoleModel：合法角色键 → 目录 BotModel（vision 条目须声明 input 含 image）", () => {
	const catalog: FakeCatalog = [
		{ provider: "minimax", id: "vision-1", input: ["text", "image"] },
		{ provider: "anthropic", id: "claude-haiku-4-5", input: ["text"] },
	];
	const vision = resolveRoleModel(runtime(catalog) as never, "minimax/vision-1", { requireInput: "image", label: "vision" });
	assert.ok(vision);
	assert.deepEqual({ provider: vision!.provider, id: vision!.id }, { provider: "minimax", id: "vision-1" });
	// requireInput 校验：text-only 模型过不了 image 要求
	assert.equal(resolveRoleModel(runtime(catalog) as never, "anthropic/claude-haiku-4-5", { requireInput: "image" }), undefined);
	// 无 requireInput 时 text-only 模型可解析（imageGen 等无需能力声明的角色）
	const text = resolveRoleModel(runtime(catalog) as never, "anthropic/claude-haiku-4-5");
	assert.ok(text);
});

test("resolveRoleModel：键缺失/格式非法/目录无此模型/查询抛错 → undefined 不抛（fail-open）", () => {
	const catalog: FakeCatalog = [{ provider: "minimax", id: "vision-1", input: ["text", "image"] }];
	const rt = runtime(catalog) as never;
	// 键缺失
	assert.equal(resolveRoleModel(rt, undefined), undefined);
	assert.equal(resolveRoleModel(rt, ""), undefined);
	// 格式非法（无 provider 段 / 无 id 段）
	assert.equal(resolveRoleModel(rt, "nosep"), undefined);
	assert.equal(resolveRoleModel(rt, "/no-provider"), undefined);
	// 目录无此模型
	assert.equal(resolveRoleModel(rt, "minimax/missing"), undefined);
	assert.equal(resolveRoleModel(rt, "unknown/vision-1"), undefined);
	// 目录查询抛错不外溢
	const boom = { getModel: () => { throw new Error("catalog unavailable"); } } as never;
	assert.equal(resolveRoleModel(boom, "minimax/vision-1"), undefined);
});

test("resolveVisionModel：config.visionModel 缺失 → undefined（回归钉：未配角色键行为与现状一致）", () => {
	const config = fakeConfig("/tmp/mpb-model-roles-nonexistent");
	assert.equal(config.visionModel, undefined);
	assert.equal(resolveVisionModel(config, runtime([{ provider: "a", id: "b", input: ["text", "image"] }]) as never), undefined);
	// 配置了但条目缺 image 声明 → undefined
	config.visionModel = "anthropic/claude-haiku-4-5";
	assert.equal(resolveVisionModel(config, runtime([{ provider: "anthropic", id: "claude-haiku-4-5", input: ["text"] }]) as never), undefined);
	// 配置且声明齐全 → BotModel
	config.visionModel = "minimax/vision-1";
	const model = resolveVisionModel(config, runtime([{ provider: "minimax", id: "vision-1", input: ["text", "image"] }]) as never);
	assert.ok(model);
	assert.equal(model!.input.includes("image"), true);
});
