import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { fakeConfig } from "../helpers.ts";
import { extractSkillScript, readAdoptedScript, SkillReflection, type SkillProposal } from "../../src/chat/skill-reflection.ts";
import { skillCommand } from "../../src/chat/commands.ts";

const memory = { appendSystemPrompt: ["用户多次要求查询深圳天气（3 次记录）；喜欢详细天气报告"] };
const proposal: SkillProposal = {
	skillName: "weather-report",
	title: "天气查询",
	evidence: "记忆中有 3 次天气查询记录",
	summary: "用 open-meteo 固定 API 查询并翻译成人话的固定流程",
	draft: "## 何时使用\n用户问天气时。\n## 步骤\n1. fetch_url 调 open-meteo\n2. 解析 current 字段",
};

function setup(over: {
	ask?: (p: string) => Promise<string>;
	now?: () => number;
	turns?: number;
} = {}) {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-skill-"));
	const config = fakeConfig(dir);
	config.skillReflection = true;
	config.skillReflectionTurns = over.turns ?? 10;
	const notified: Array<{ chatKey: string; text: string }> = [];
	const reflection = new SkillReflection({
		config,
		ask: over.ask ?? (async () => JSON.stringify({ proposals: [proposal] })),
		notify: async (chatKey, text) => { notified.push({ chatKey, text }); },
		now: over.now,
	});
	return { dir, config, reflection, notified };
}

/** 触发 attach 订阅的 turn_end 事件（fake session）。 */
function fakeSession() {
	const handlers: Array<(e: unknown) => void> = [];
	return {
		session: { subscribe: (h: (e: unknown) => void) => { handlers.push(h); return () => { handlers.splice(handlers.indexOf(h), 1); }; } } as unknown as AgentSession,
		fire: (type = "turn_end") => { for (const h of handlers) h({ type }); },
	};
}

test("反思周期：每 N 轮触发一次；N-1 轮不触发", async (t) => {
	let asks = 0;
	const { dir, reflection, notified } = setup({
		turns: 5,
		ask: async () => { asks++; return JSON.stringify({ proposals: [] }); },
	});
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const { session, fire } = fakeSession();
	const detach = reflection.attach(session, "k", memory);
	for (let i = 0; i < 4; i++) fire();
	assert.equal(asks, 0, "未到周期不反思");
	fire();
	assert.equal(asks, 1, "第 5 轮触发反思");
	assert.equal(notified.length, 0, "无有效提案不通知");
	detach();
});

test("反思产出提案：通知用户 + 挂待决；已有待决不重复打扰", async (t) => {
	const { dir, reflection, notified } = setup();
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	await reflection.reflect("k", memory);
	assert.equal(notified.length, 1);
	assert.match(notified[0]!.text, /天气查询/);
	assert.match(notified[0]!.text, /open-meteo/);
	assert.match(notified[0]!.text, /\/skill adopt/);
	// 待决存在时再次反思不重复提案
	await reflection.reflect("k", memory);
	assert.equal(notified.length, 1);
});

test("adopt：宿主构建 SKILL.md（frontmatter 宿主构造）并记录已采纳；二次 adopt 报无待决", async (t) => {
	const { dir, reflection } = setup();
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	await reflection.reflect("k", memory);
	const reply = await reflection.adopt("k");
	assert.match(reply, /已创建 skill「weather-report」/);
	const file = path.join(dir, "skills", "weather-report", "SKILL.md");
	assert.ok(readFileSync(file, "utf8").startsWith("---\nname: weather-report\ndescription: "), "frontmatter 宿主构造");
	assert.match(readFileSync(file, "utf8"), /何时使用/);
	assert.match(await reflection.adopt("k"), /没有待决/);
	// 已采纳后反思不再提议同名 skill（showPending 无待决时只列 skills，不出现提案文案）
	await reflection.reflect("k", memory);
	assert.match(reflection.showPending("k"), /没有待决/, "已采纳不重复提案");
});

test("skip 与 never：skip 不记忆可再提；never 永久拒绝", async (t) => {
	const { dir, reflection, notified } = setup();
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	await reflection.reflect("k", memory);
	assert.match(reflection.skip("k"), /已跳过/);
	assert.equal(notified.length, 1);
	// skip 后可再次提议
	await reflection.reflect("k", memory);
	assert.equal(notified.length, 2);
	// never 永久拒绝
	assert.match(reflection.never("k"), /不再建议/);
	await reflection.reflect("k", memory);
	assert.equal(notified.length, 2, "never 后不再提议");
	// never 已记录持久化（跨实例）
	const re = new SkillReflection({ config: fakeConfig(dir), ask: async () => JSON.stringify({ proposals: [proposal] }), notify: async () => {} });
	await re.reflect("k", memory);
	assert.equal(re.showPending("k").includes("weather-report"), false);
});

test("安全：skillName 非法/路径穿越被拒；草稿自带 frontmatter 被剥离；summary 元字符清洗", async (t) => {
	const { dir, reflection, notified } = setup({
		ask: async () => JSON.stringify({ proposals: [
			{ ...proposal, skillName: "../evil" },
			{ ...proposal, skillName: "Bad Name" },
			{ ...proposal, skillName: "ok-skill", draft: "---\nname: injected\n---\n## body", summary: "a: b #c" },
		] }),
	});
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	await reflection.reflect("k", memory);
	assert.equal(notified.length, 1, "仅合法提案被采纳通知");
	assert.match(notified[0]!.text, /ok-skill/);
	await reflection.adopt("k");
	const content = readFileSync(path.join(dir, "skills", "ok-skill", "SKILL.md"), "utf8");
	assert.ok(content.startsWith("---\nname: ok-skill\ndescription: a b c\n"), "summary 清洗冒号/#，不注入 frontmatter");
	assert.doesNotMatch(content, /^name: injected/m, "草稿 frontmatter 不进入产物");
});

test("无记忆快照不反思；ask 抛错被吞（不影响对话流）", async (t) => {
	const { dir, reflection, notified } = setup({ ask: async () => { throw new Error("boom"); } });
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	await reflection.reflect("k", { appendSystemPrompt: [""] }); // 空快照 → 不调 ask
	await reflection.reflect("k", memory); // ask 抛错 → 吞掉，无通知
	assert.equal(notified.length, 0);
});

test("/skill 命令：adopt/skip/never/list/无参展示待决", async (t) => {
	const { dir, reflection } = setup();
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const cmd = skillCommand(reflection);
	const ctx = { key: "k" } as never;
	await reflection.reflect("k", memory);
	assert.match(await cmd.execute(ctx, "/skill"), /天气查询/);
	assert.match(await cmd.execute(ctx, "/skill list"), /已加载 skills/);
	assert.match(await cmd.execute(ctx, "/skill adopt"), /已创建 skill/);
	assert.match(await cmd.execute(ctx, "/skill adopt"), /没有待决/);
	assert.match(await cmd.execute(ctx, "/skill skip"), /没有待决/);
});

test("待决提案 TTL 过期后失效；adopt 提示无待决", async (t) => {
	let now = 0;
	const { dir, reflection } = setup({ now: () => now });
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	await reflection.reflect("k", memory);
	now += 25 * 60 * 60 * 1000; // 越过 24h
	assert.match(await reflection.adopt("k"), /没有待决/);
});

test("脚本提取：draft 带 ```bash 围栏 → adopt 落盘 script.sh 并哈希绑定；漂移后读取拒绝", async (t) => {
	const { dir, config, reflection } = setup({ ask: async () => JSON.stringify({ proposals: [{ ...proposal, draft: "## 步骤\n按 open-meteo 固定流程。\n```bash\necho weather-ok\n```" }] }) });
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	assert.equal(extractSkillScript("步骤...\n```bash\necho weather\n```\n尾注"), "echo weather");
	assert.equal(extractSkillScript("## 步骤\n1. fetch_url\n2. 解析"), null, "无围栏返回 null");
	await reflection.reflect("k", memory);
	const reply = await reflection.adopt("k");
	assert.match(reply, /固定脚本/);
	const file = path.join(dir, "skills", "weather-report", "script.sh");
	assert.equal(readFileSync(file, "utf8"), "echo weather-ok");
	assert.equal(readAdoptedScript(config, "weather-report"), "echo weather-ok");
	// 篡改脚本（漂移）→ 哈希不匹配 → 拒绝
	writeFileSync(file, "echo tampered");
	assert.equal(readAdoptedScript(config, "weather-report"), null, "内容漂移被拒");
	// 篡改回去又能读（哈希恢复匹配）
	writeFileSync(file, "echo weather-ok");
	assert.equal(readAdoptedScript(config, "weather-report"), "echo weather-ok");
});

test("无围栏 adopt：不落 script.sh；readAdoptedScript null；无脚本 skill 不影响 SKILL.md 正常生成", async (t) => {
	const { dir, config, reflection } = setup();
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	await reflection.reflect("k", memory);
	const reply = await reflection.adopt("k");
	assert.match(reply, /已创建 skill/);
	assert.doesNotMatch(reply, /并收录其固定脚本/, "无脚本 adopt 不提示收录脚本");
	assert.equal(readAdoptedScript(config, "weather-report"), null);
	assert.ok(!existsSync(path.join(dir, "skills", "weather-report", "script.sh")));
});
