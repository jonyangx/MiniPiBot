import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { chatToolsFor, configuredModelList, trustFor } from "../src/assembly.ts";
import { fakeConfig } from "./helpers.ts";

const toolset = {
	bashTool: { name: "run_whitelisted_command" } as never,
	adminExtraTools: [{ name: "a2a_call" } as never, { name: "claude_code" } as never],
};
const names = (tools: readonly { name: string }[]) => tools.map((t) => t.name);

// 信任档位真值表（安全边界，AGENTS.md「记忆与权限策略」）：
// admin/operator = 全量；all-users = 仅白名单 bash（claude_code/a2a 是白名单外
// 任意执行面，子 claude 的 Bash 不经门禁，绝不全员放开）；none / 群聊 = 无工具。
test("chatToolsFor 信任档位：admin/operator 全量，all-users 仅 bash，群聊永远无工具", () => {
	const admin = { isGroup: false, fromUserid: "admin1" };
	const group = { isGroup: true, fromUserid: "admin1" };

	assert.deepEqual(names(chatToolsFor(admin, toolset, "admin")),
		["run_whitelisted_command", "a2a_call", "claude_code"]);
	assert.deepEqual(names(chatToolsFor(admin, toolset, "operator")),
		["run_whitelisted_command", "a2a_call", "claude_code"]);
	assert.deepEqual(names(chatToolsFor(admin, toolset, "all-users")), ["run_whitelisted_command"]);
	assert.deepEqual(chatToolsFor(admin, toolset, "none"), []);
	// 群聊不受任何档位影响：即使 admin 也无工具
	assert.deepEqual(chatToolsFor(group, toolset, "admin"), []);
});

test("trustFor：管理员 > TOOLS_FOR_ALL_USERS > 无；群聊恒 none", () => {
	const base = fakeConfig("/tmp/mpb-asm-nonexistent");
	const group = { isGroup: true, fromUserid: "anyone" };
	assert.equal(trustFor(group, { ...base, toolsForAllUsers: true, adminUserids: ["u1"] }), "none");

	const single = { isGroup: false, fromUserid: "u1" };
	assert.equal(trustFor(single, { ...base, adminUserids: ["u1"] }), "admin");
	// 管理员判定优先于全员放开档位
	assert.equal(trustFor(single, { ...base, adminUserids: ["u1"], toolsForAllUsers: true }), "admin");
	assert.equal(trustFor({ isGroup: false, fromUserid: "guest" }, { ...base, toolsForAllUsers: true }), "all-users");
	assert.equal(trustFor({ isGroup: false, fromUserid: "guest" }, base), "none");
});

test("configuredModelList：models.json 条目 + 默认模型去重合并", () => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-asm-"));
	try {
		const config = fakeConfig(dir);
		// 无 models.json → 仅默认模型
		assert.deepEqual(configuredModelList(config), [
			{ provider: "anthropic", id: "claude-haiku-4-5" },
		]);

		writeFileSync(path.join(dir, "models.json"), JSON.stringify({
			providers: { magpie: { models: [{ id: "minimax-cn/MiniMax-M3.1-Flash" }, "glm-5"] } },
		}));
		const list = configuredModelList(config);
		assert.ok(list.some((m) => m.provider === "magpie" && m.id === "minimax-cn/MiniMax-M3.1-Flash"));
		assert.ok(list.some((m) => m.provider === "magpie" && m.id === "glm-5"));
		// 默认模型不重复出现
		assert.equal(list.filter((m) => m.provider === "anthropic" && m.id === "claude-haiku-4-5").length, 1);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("configuredModelList：默认模型已在 models.json 中时不重复", () => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-asm-"));
	try {
		const config = fakeConfig(dir);
		writeFileSync(path.join(dir, "models.json"), JSON.stringify({
			providers: { anthropic: { models: ["claude-haiku-4-5", "claude-opus-4-6"] } },
		}));
		const list = configuredModelList(config);
		assert.equal(list.length, 2);
		assert.deepEqual(list[0], { provider: "anthropic", id: "claude-haiku-4-5" });
		assert.deepEqual(list[1], { provider: "anthropic", id: "claude-opus-4-6" });
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("configuredModelList：enabled 文件限定生效子集，默认模型永远生效（/models 修复）", () => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-asm-en-"));
	try {
		const config = fakeConfig(dir);
		writeFileSync(path.join(dir, "models.json"), JSON.stringify({
			providers: { magpie: { models: ["zhipu/glm-5.3", "zhipu/glm-5.3-flash", "minimax-cn/MiniMax-M3.1-Flash", "codex/gpt-6.2-sol"] } },
		}));
		// enabled 文件缺失 → 回退整个目录 + 默认模型（向后兼容手工维护）
		const full = configuredModelList(config);
		assert.equal(full.length, 5); // 4 条目录 + 默认 anthropic/claude-haiku-4-5

		// enabled 生效子集：只显示显式启用的 + 默认模型（copy-global 整本目录不进来）
		writeFileSync(path.join(dir, "models.enabled.json"), JSON.stringify({
			models: ["magpie/zhipu/glm-5.3-flash", "magpie/codex/gpt-6.2-sol"],
		}));
		const effective = configuredModelList(config);
		assert.deepEqual(effective, [
			{ provider: "anthropic", id: "claude-haiku-4-5" },
			{ provider: "magpie", id: "zhipu/glm-5.3-flash" },
			{ provider: "magpie", id: "codex/gpt-6.2-sol" },
		]);

		// enabled 含默认模型时不重复
		writeFileSync(path.join(dir, "models.enabled.json"), JSON.stringify({
			models: ["anthropic/claude-haiku-4-5", "magpie/zhipu/glm-5.3"],
		}));
		const withDefault = configuredModelList(config);
		assert.equal(withDefault.length, 2);
		assert.deepEqual(withDefault[0], { provider: "anthropic", id: "claude-haiku-4-5" });
		assert.deepEqual(withDefault[1], { provider: "magpie", id: "zhipu/glm-5.3" });

		// enabled 空数组 → 回退整个目录
		writeFileSync(path.join(dir, "models.enabled.json"), JSON.stringify({ models: [] }));
		assert.equal(configuredModelList(config).length, 5);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
