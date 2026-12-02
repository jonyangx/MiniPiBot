import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { chatToolsFor, configuredModelList, trustFor } from "../src/chat/assembly.ts";
import { fakeConfig } from "./helpers.ts";

const toolset = {
	bashTool: { name: "run_whitelisted_command" } as never,
	adminExtraTools: [{ name: "a2a_call" } as never],
	// BRD-008 B：web 组工具（webReady 门控声明；fake 配置 provider=none → 不声明）。
	webTools: [{ name: "web_search" } as never, { name: "web_extract" } as never],
	webReady: () => false,
};
const names = (tools: readonly { name: string }[]) => tools.map((t) => t.name);

// Coding tools have a separate per-chat workspace; groups never get host tools.
test("chatToolsFor：管理员可用白名单运维和 A2A，群聊始终无工具", () => {
	const admin = { isGroup: false, fromUserid: "admin1" };
	const group = { isGroup: true, fromUserid: "admin1" };

	assert.deepEqual(names(chatToolsFor(admin, toolset, "admin")),
		["run_whitelisted_command", "a2a_call"]);
	assert.deepEqual(names(chatToolsFor(admin, toolset, "operator")),
		["run_whitelisted_command", "a2a_call"]);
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

		// enabled 生效子集：只显示显式启用的 + 默认模型（BRD-006 R6：config.json models.enabled）
		writeFileSync(path.join(dir, "config.json"), JSON.stringify({
			models: { enabled: ["magpie/zhipu/glm-5.3-flash", "magpie/codex/gpt-6.2-sol"] },
		}));
		const effective = configuredModelList(config);
		assert.deepEqual(effective, [
			{ provider: "anthropic", id: "claude-haiku-4-5" },
			{ provider: "magpie", id: "zhipu/glm-5.3-flash" },
			{ provider: "magpie", id: "codex/gpt-6.2-sol" },
		]);

		// enabled 含默认模型时不重复
		writeFileSync(path.join(dir, "config.json"), JSON.stringify({
			models: { enabled: ["anthropic/claude-haiku-4-5", "magpie/zhipu/glm-5.3"] },
		}));
		const withDefault = configuredModelList(config);
		assert.equal(withDefault.length, 2);
		assert.deepEqual(withDefault[0], { provider: "anthropic", id: "claude-haiku-4-5" });
		assert.deepEqual(withDefault[1], { provider: "magpie", id: "zhipu/glm-5.3" });

		// enabled 空数组 → 回退整个目录
		writeFileSync(path.join(dir, "config.json"), JSON.stringify({ models: { enabled: [] } }));
		assert.equal(configuredModelList(config).length, 5);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("trustFor：配对管理员（pairings.json）与 env 管理员并集，群聊恒无工具", (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-trust-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const config = fakeConfig(dir);
	const meta = { isGroup: false, fromUserid: "paired" };

	// 配对前：普通用户（无 toolsForAllUsers）
	assert.equal(trustFor(meta, config), "none");
	// 后台完成配对（BRD-006 R6：config.json pairing 段写入 admins）→ 动态识别为 admin（无需重启）
	writeFileSync(path.join(dir, "config.json"), JSON.stringify({ pairing: { pending: [], admins: ["paired"] } }));
	assert.equal(trustFor(meta, config), "admin");
	// env 管理员依旧有效（并集）
	config.adminUserids = ["env-admin"];
	assert.equal(trustFor({ isGroup: false, fromUserid: "env-admin" }, config), "admin");
	// 群聊不受任何管理员身份影响
	assert.equal(trustFor({ isGroup: true, fromUserid: "paired" }, config), "none");
});
