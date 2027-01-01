/**
 * CapabilityCatalog（BRD-015 R3）：白名单门禁 fail-closed、两类执行形态分流、
 * 描述提取、跨协议一致性（同一 skill 经 A2A 与 MCP 的解析/执行/拒绝行为完全一致）。
 */
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { CapabilityCatalog, createFileSkillResolver, exportSwarmCapabilities, fileSkillDescription, resolveCapabilityOutcome } from "../../src/gateway/catalog.ts";
import { solidifyInstalledSkill } from "../../src/chat/skill-reflection.ts";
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

test("BRD-053 R1：catalog 对齐 solidified 信任源、漂移返回 drift_detected、导出 Swarm 能力清单", async (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-cat-sol-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const config = fakeConfig(dir);
	const skillDir = path.join(dir, "skills", "ease-cli");
	mkdirSync(path.join(skillDir, "scripts"), { recursive: true });
	writeFileSync(
		path.join(skillDir, "SKILL.md"),
		"---\nname: ease-cli\ndescription: Ease 只读查询\ncli-bin: ease-cli\n---\n\n正文\n",
	);
	writeFileSync(path.join(skillDir, "scripts", "cli.py"), "print('ok')\n");
	writeFileSync(path.join(skillDir, "scripts", "helper.py"), "X = 1\n");

	// 固化并验证解析 + 导出能力快照。
	const preview = solidifyInstalledSkill(config, "ease-cli");
	assert.equal(preview.status, "preview");
	const done = solidifyInstalledSkill(config, "ease-cli", { expectedHash: preview.scriptHash, authorizedBy: "bot:u:admin" });
	assert.equal(done.status, "solidified");

	const resolved = createFileSkillResolver(config)("ease-cli");
	assert.equal(resolved?.kind, "script");
	assert.equal(resolved?.authorization, "solidified");
	assert.equal(resolved?.entry?.kind, "python");
	assert.equal(resolved?.entry?.relative, "scripts/cli.py");

	const snap = exportSwarmCapabilities(config, { skills: ["ease-cli", "missing"], agentVersion: "1.1.5", maxConcurrent: 2 });
	assert.equal(snap.agentKind, "minipibot");
	assert.equal(snap.maxConcurrent, 2);
	assert.equal(snap.trustMode, "solidified-only");
	assert.equal(snap.skills.length, 1);
	assert.equal(snap.skills[0]?.argsSupported, true);
	assert.deepEqual(snap.skills[0]?.cliBins, ["ease-cli"]);
	assert.ok(snap.skills[0]?.packageHash);

	// BRD-053（2026-12-28）：agent-session 信任档透传 + readonly-diag 模式恒开放。
	const agentSnap = exportSwarmCapabilities(config, { skills: ["ease-cli"], agentVersion: "1.1.5", trustMode: "agent-session" });
	assert.equal(agentSnap.trustMode, "agent-session");
	assert.ok(agentSnap.modes.includes("readonly-diag"));

	// 名单外返回 rejected_policy；sibling 漂移返回 drift_detected 且绝不降级 prompt。
	assert.equal(resolveCapabilityOutcome(config, [], "ease-cli").ok, false);
	const denied = resolveCapabilityOutcome(config, [], "ease-cli");
	assert.equal(!denied.ok && denied.errorCode, "rejected_policy");

	writeFileSync(path.join(skillDir, "scripts", "helper.py"), "X = 2\n");
	assert.equal(createFileSkillResolver(config)("ease-cli"), null, "整包指纹漂移绝不降级 prompt");
	const drifted = resolveCapabilityOutcome(config, ["ease-cli"], "ease-cli");
	assert.equal(!drifted.ok && drifted.errorCode, "drift_detected");
});
