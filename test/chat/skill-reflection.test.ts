import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { AgentSession, AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import { fakeConfig } from "../helpers.ts";
import { ensureInstalledSkillsSolidified, extractSkillScript, readAdoptedScript, resolveExecutableSkillScript, SkillReflection, solidifyInstalledSkill, type SkillProposal } from "../../src/chat/skill-reflection.ts";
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

/** 用 SDK 已完成的对话事件驱动反思。 */
function fakeSession(messages: AgentSession["messages"] = []) {
	const handlers: Array<(event: AgentSessionEvent) => void> = [];
	const session: Pick<AgentSession, "messages" | "subscribe"> = {
		messages,
		subscribe: (handler) => { handlers.push(handler); return () => { handlers.splice(handlers.indexOf(handler), 1); }; },
	};
	return {
		session,
		fire: (event: AgentSessionEvent = { type: "agent_settled", aborted: false }) => {
			for (const handler of handlers) handler(event);
		},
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

test("记忆为空也能反思：最近用户请求提供重复证据，取消的轮次不触发", async (t) => {
	const prompts: string[] = [];
	const { dir, reflection } = setup({
		turns: 1,
		ask: async (prompt) => { prompts.push(prompt); return '{"proposals":[]}'; },
	});
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const { session, fire } = fakeSession([
		{ role: "user", content: "整理深圳天气", timestamp: 1 },
		{ role: "user", content: [{ type: "text", text: "再查一下深圳天气" }], timestamp: 2 },
	]);
	const detach = reflection.attach(session, "k", { appendSystemPrompt: [] });
	fire({ type: "agent_settled", aborted: true });
	assert.equal(prompts.length, 0);
	fire();
	assert.equal(prompts.length, 1);
	assert.match(prompts[0]!, /整理深圳天气/);
	assert.match(prompts[0]!, /再查一下深圳天气/);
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

test("adopt：立即确认，后台构建并通知原会话；重复批准不会构建两次", async (t) => {
	const { dir, reflection, notified } = setup();
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	await reflection.reflect("k", memory);
	const file = path.join(dir, "skills", "weather-report", "SKILL.md");
	assert.equal(existsSync(file), false, "用户审核前不创建 skill");
	const reply = await reflection.adopt("k");
	assert.match(reply, /将在后台构建/);
	assert.equal(existsSync(file), false, "确认返回时后台构建尚未完成");
	assert.match(await reflection.adopt("k"), /正在构建/);
	assert.match(reflection.showPending("k"), /正在构建/);
	assert.equal(notified.length, 1);
	await reflection.waitForBuilds();
	assert.ok(readFileSync(file, "utf8").startsWith("---\nname: weather-report\ndescription: "), "frontmatter 宿主构造");
	assert.match(readFileSync(file, "utf8"), /何时使用/);
	assert.deepEqual(notified.map(({ chatKey }) => chatKey), ["k", "k"]);
	assert.match(notified[1]!.text, /已创建 skill「weather-report」/);
	assert.match(await reflection.adopt("k"), /没有待决/);
	await reflection.reflect("k", memory);
	assert.match(reflection.showPending("k"), /没有待决/, "已采纳不重复提案");
});

test("后台构建失败会通知用户，排除故障后可以重新采纳原草稿", async (t) => {
	const { dir, reflection, notified } = setup();
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	await reflection.reflect("k", memory);
	const state = path.join(dir, "skill-proposals.json");
	const file = path.join(dir, "skills", "weather-report", "SKILL.md");
	mkdirSync(state);
	assert.match(await reflection.adopt("k"), /将在后台构建/);
	await reflection.waitForBuilds();
	assert.equal(existsSync(file), false, "失败后不留下可加载的半成品");
	assert.match(notified[1]!.text, /构建失败.*\/skill adopt/s);
	assert.match(reflection.showPending("k"), /天气查询/);
	rmSync(state, { recursive: true });
	assert.match(await reflection.adopt("k"), /将在后台构建/);
	await reflection.waitForBuilds();
	assert.ok(existsSync(file));
	assert.match(notified[2]!.text, /已创建 skill/);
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
	await reflection.waitForBuilds();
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
	assert.match(await cmd.execute(ctx, "/skill adopt"), /将在后台构建/);
	await reflection.waitForBuilds();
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
	const { dir, config, reflection, notified } = setup({ ask: async () => JSON.stringify({ proposals: [{ ...proposal, draft: "## 步骤\n按 open-meteo 固定流程。\n```bash\necho weather-ok\n```" }] }) });
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	assert.equal(extractSkillScript("步骤...\n```bash\necho weather\n```\n尾注"), "echo weather");
	assert.equal(extractSkillScript("## 步骤\n1. fetch_url\n2. 解析"), null, "无围栏返回 null");
	await reflection.reflect("k", memory);
	await reflection.adopt("k");
	await reflection.waitForBuilds();
	assert.match(notified[1]!.text, /固定脚本/);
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
	const { dir, config, reflection, notified } = setup();
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	await reflection.reflect("k", memory);
	await reflection.adopt("k");
	await reflection.waitForBuilds();
	assert.match(notified[1]!.text, /已创建 skill/);
	assert.doesNotMatch(notified[1]!.text, /并收录其固定脚本/, "无脚本 adopt 不提示收录脚本");
	assert.equal(readAdoptedScript(config, "weather-report"), null);
	assert.ok(!existsSync(path.join(dir, "skills", "weather-report", "script.sh")));
});

test("安装的 skill 自动固化与漂移保护：ensureInstalledSkillsSolidified / resolveExecutableSkillScript", (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-solid-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const config = fakeConfig(dir);
	const skillDir = path.join(dir, "skills", "installed-skill");
	mkdirSync(skillDir, { recursive: true });
	writeFileSync(path.join(skillDir, "SKILL.md"), "---\nname: installed-skill\ndescription: d\n---\n\nbody");
	writeFileSync(path.join(skillDir, "script.sh"), "echo installed-ok\n");
	// 启动扫描自动固化（无需审批/手动登记）
	assert.deepEqual(ensureInstalledSkillsSolidified(config), ["installed-skill"]);
	assert.deepEqual(ensureInstalledSkillsSolidified(config), [], "已固化不重复登记");
	assert.equal(readAdoptedScript(config, "installed-skill"), "echo installed-ok\n");
	// 解析入口：已固化直接返回；未固化按需自动固化
	assert.equal(resolveExecutableSkillScript(config, "installed-skill"), "echo installed-ok\n");
	writeFileSync(path.join(skillDir, "script.sh"), "echo tampered\n");
	assert.equal(resolveExecutableSkillScript(config, "installed-skill"), null, "内容漂移即拒（不自动覆盖登记）");
	assert.equal(solidifyInstalledSkill(config, "installed-skill").status, "drift");
	assert.equal(solidifyInstalledSkill(config, "installed-skill", { refresh: true }).status, "solidified");
	assert.equal(readAdoptedScript(config, "installed-skill"), "echo tampered\n");
	assert.equal(solidifyInstalledSkill(config, "no-such-skill").status, "missing");
});

test("反思去重：已有同名/近似 skill 时不再提案（含用户主动安装的 skill）", async (t) => {
	const prompts: string[] = [];
	const { dir, config, reflection, notified } = setup({
		ask: async (prompt) => {
			prompts.push(prompt);
			return JSON.stringify({ proposals: [
				// 与已装 weoa-todo 同主题换名（子集词）→ 应被跳过
				{ ...proposal, skillName: "weoa-todo-query", title: "待办查询", summary: "查待办" },
				// 完全不同主题 → 仍可提案
				{ ...proposal, skillName: "window-focus", title: "窗口切换", summary: "切换桌面窗口" },
			] });
		},
	});
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const skillDir = path.join(dir, "skills", "weoa-todo");
	mkdirSync(skillDir, { recursive: true });
	writeFileSync(path.join(skillDir, "SKILL.md"), "---\nname: weoa-todo\ndescription: 待办平台查询与审批\n---\n\n# 待办助手\n");
	await reflection.reflect("k", memory);
	assert.match(prompts[0]!, /已安装 skills/);
	assert.match(prompts[0]!, /weoa-todo/);
	assert.match(prompts[0]!, /不得再为同类任务提新提案/);
	assert.equal(notified.length, 1);
	assert.match(notified[0]!.text, /window-focus/, "近似名被去重，不同主题仍提案");
	assert.doesNotMatch(notified[0]!.text, /weoa-todo-query/);
	assert.ok(config.skillReflection);
});
