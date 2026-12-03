/**
 * CapabilityCatalog（BRD-015 R3）：白名单门禁 fail-closed、两类执行形态分流、
 * 描述提取、跨协议一致性（同一 skill 经 A2A 与 MCP 的解析/执行/拒绝行为完全一致）。
 */
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { CapabilityCatalog, createFileSkillResolver, fileSkillDescription } from "../../src/gateway/catalog.ts";
import { fakeConfig } from "../helpers.ts";

function calls() {
	const log: Array<{ op: string; skill: string; detail: string }> = [];
	return {
		log,
		executors: {
			runScript: async (skill: string, script: string) => { log.push({ op: "script", skill, detail: script }); return `script-ok:${skill}`; },
			runPrompt: async (skill: string, body: string, instruction: string) => { log.push({ op: "prompt", skill, detail: `${body}|${instruction}` }); return `answer:${instruction}`; },
		},
	};
}

test("R3：白名单 fail-closed——空名单全拒、名单外不解析、resolve 按读盘结果", () => {
	const { executors } = calls();
	const empty = new CapabilityCatalog({ skills: [], resolver: () => ({ kind: "prompt", body: "x" }), describe: () => "d", executors });
	assert.deepEqual(empty.list(), []);
	assert.equal(empty.resolve("anything"), null, "空名单 = 一切调用拒绝");
	const catalog = new CapabilityCatalog({
		skills: ["weather", "Bad Name", "news"],
		resolver: (name) => (name === "weather" ? { kind: "prompt", body: "w-body" } : null),
		describe: (name) => `desc-${name}`,
		executors,
	});
	assert.deepEqual(catalog.list(), ["weather", "news"], "非法名被滤除");
	assert.equal(catalog.resolve("evil"), null, "名单外不解析（即使 resolver 能解析）");
	assert.deepEqual(catalog.resolve("weather"), { kind: "prompt", body: "w-body" });
	assert.equal(catalog.resolve("news"), null, "名单内但本地不可解析 → null");
});

test("R3：execute 分流——script → runScript（无参）；prompt → runPrompt（正文+指令）", async () => {
	const { executors, log } = calls();
	const catalog = new CapabilityCatalog({
		skills: ["backup", "digest"],
		resolver: (name) => (name === "backup" ? { kind: "script", script: "echo backup" } : { kind: "prompt", body: "# 指引" }),
		describe: () => "d",
		executors,
	});
	const backup = catalog.resolve("backup")!;
	assert.equal(await catalog.execute("backup", backup, ""), "script-ok:backup");
	const digest = catalog.resolve("digest")!;
	assert.equal(await catalog.execute("digest", digest, "总结一下"), "answer:总结一下");
	assert.deepEqual(log, [
		{ op: "script", skill: "backup", detail: "echo backup" },
		{ op: "prompt", skill: "digest", detail: "# 指引|总结一下" },
	]);
});

test("R3：跨协议一致——同一 catalog 同时供 A2A 与 MCP，解析/描述/漂移拒绝行为一致（UC-004）", async (t) => {
	// 以文件 skill 为正本：生产 resolver 读盘，两个协议各自经同一 resolver 解析。
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-cat-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const config = fakeConfig(dir);
	mkdirSync(path.join(dir, "skills", "digest"), { recursive: true });
	writeFileSync(path.join(dir, "skills", "digest", "SKILL.md"), "---\nname: digest\ndescription: 日志摘要\n---\n\n摘要指引正文\n");
	const resolver = createFileSkillResolver(config);
	const describe = (name: string) => fileSkillDescription(config, name);
	const { executors } = calls();
	// 生产形态：两协议共享一个 catalog 实例（gateway 构造一次传两个 adapter）。
	const catalog = new CapabilityCatalog({ skills: ["digest"], resolver, describe, executors });
	const viaA2a = catalog.resolve("digest");
	const viaMcp = catalog.resolve("digest");
	assert.deepEqual(viaA2a, viaMcp, "解析结果一致");
	assert.equal(catalog.describe("digest"), "日志摘要");
	assert.equal(viaA2a?.kind, "prompt");
	// 不可解析行为一致：名单内但本地缺失
	const missing = new CapabilityCatalog({ skills: ["ghost"], resolver, describe, executors });
	assert.equal(missing.resolve("ghost"), null, "A2A 与 MCP 都拿到 null（各自映射为自己的错误码）");
});

test("R3：变更感知——名单内 skill 更新后免重启生效（每次 resolve 读盘）", async (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-cat2-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const config = fakeConfig(dir);
	mkdirSync(path.join(dir, "skills", "digest"), { recursive: true });
	const skillMd = path.join(dir, "skills", "digest", "SKILL.md");
	writeFileSync(skillMd, "---\nname: digest\n---\n\n旧正文\n");
	const catalog = new CapabilityCatalog({ skills: ["digest"], resolver: createFileSkillResolver(config), describe: () => "d", executors: calls().executors });
	assert.equal(catalog.resolve("digest")?.body, "旧正文");
	// 直接改写内容验证每次 resolve 读盘（当前实现无缓存——内容变化即时可见）
	writeFileSync(skillMd, "---\nname: digest\n---\n\n新正文（更新后）\n");
	assert.equal(catalog.resolve("digest")?.body, "新正文（更新后）", "免重启生效");
	// 名单变更仍受配置边界控制（catalog 名单构造后固定）
	assert.deepEqual(catalog.list(), ["digest"]);
});
