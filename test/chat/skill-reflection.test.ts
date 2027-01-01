import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { AgentSession, AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import { fakeConfig } from "../helpers.ts";
import { extractSkillScript, lastTurnTrace, parseSkillEnvKeys, readAdoptedScript, SkillReflection, type SkillProposal, type TurnTrace } from "../../src/chat/skill-reflection.ts";
import { updateRuntimeSection } from "../../src/config/runtime-config.ts";
import { platformId, scriptFileExt } from "../../src/infra/platform.ts";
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
	toolCalls?: number;
	traceCooldownMin?: number;
	dailyProposals?: number;
	skipCooldownHours?: number;
} = {}) {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-skill-"));
	const config = fakeConfig(dir);
	config.skillReflection = true;
	config.skillReflectionTurns = over.turns ?? 10;
	config.skillReflectionToolCalls = over.toolCalls ?? 10;
	config.skillReflectionTraceCooldownMin = over.traceCooldownMin ?? 120;
	config.skillReflectionDailyProposals = over.dailyProposals ?? 2;
	config.skillReflectionSkipCooldownHours = over.skipCooldownHours ?? 24;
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
	// BRD-006 R6：状态在 config.json 运行段——用「config.json 是目录」迫使写入失败（模拟构建故障）。
	// 注：提案计数（2026-12 提频治理）已在 reflect 阶段写出 config.json 文件，先删除再换成目录。
	const state = path.join(dir, "config.json");
	const file = path.join(dir, "skills", "weather-report", "SKILL.md");
	rmSync(state, { force: true });
	mkdirSync(state, { recursive: true });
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

test("skip 与 never：冷却关闭（0）时 skip 不记忆可再提；never 永久拒绝", async (t) => {
	const { dir, reflection, notified } = setup({ skipCooldownHours: 0 });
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

test("脚本提取：draft 带 ```bash 围栏 → adopt 落盘 script.<ext> 并哈希绑定；漂移后读取拒绝", async (t) => {
	const { dir, config, reflection, notified } = setup({ ask: async () => JSON.stringify({ proposals: [{ ...proposal, draft: "## 步骤\n按 open-meteo 固定流程。\n```bash\necho weather-ok\n```" }] }) });
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	assert.equal(extractSkillScript("步骤...\n```bash\necho weather\n```\n尾注"), "echo weather");
	assert.equal(extractSkillScript("## 步骤\n1. fetch_url\n2. 解析"), null, "无围栏返回 null");
	await reflection.reflect("k", memory);
	await reflection.adopt("k");
	await reflection.waitForBuilds();
	assert.match(notified[1]!.text, /固定脚本/);
	const file = path.join(dir, "skills", "weather-report", `script.${scriptFileExt()}`);
	assert.equal(readFileSync(file, "utf8"), "echo weather-ok");
	assert.equal(readAdoptedScript(config, "weather-report"), "echo weather-ok");
	// 篡改脚本（漂移）→ 哈希不匹配 → 拒绝
	writeFileSync(file, "echo tampered");
	assert.equal(readAdoptedScript(config, "weather-report"), null, "内容漂移被拒");
	// 篡改回去又能读（哈希恢复匹配）
	writeFileSync(file, "echo weather-ok");
	assert.equal(readAdoptedScript(config, "weather-report"), "echo weather-ok");
});

test("无围栏 adopt：不落 script.<ext>；readAdoptedScript null；无脚本 skill 不影响 SKILL.md 正常生成", async (t) => {
	const { dir, config, reflection, notified } = setup();
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	await reflection.reflect("k", memory);
	await reflection.adopt("k");
	await reflection.waitForBuilds();
	assert.match(notified[1]!.text, /已创建 skill/);
	assert.doesNotMatch(notified[1]!.text, /并收录其固定脚本/, "无脚本 adopt 不提示收录脚本");
	assert.equal(readAdoptedScript(config, "weather-report"), null);
	assert.ok(!existsSync(path.join(dir, "skills", "weather-report", `script.${scriptFileExt()}`)));
});

/* ---------------- BRD-013 R3：CRLF 归一与哈希双算 ---------------- */

test("extractSkillScript: CRLF 草稿归一为 LF（采纳哈希随之稳定）", () => {
	assert.equal(extractSkillScript("```bash\r\necho hi\r\n```"), "echo hi");
	assert.equal(extractSkillScript("```bash\r\nline1\r\nline2\r\n```"), "line1\nline2");
	assert.equal(extractSkillScript("```sh\r\nuptime\r\n```"), "uptime");
});

/* ---------------- BRD-042 R1：固化 env 声明契约（SKILL.md frontmatter requires-env） ---------------- */

test("parseSkillEnvKeys：两种形态/非法键忽略/至多 8 键/无 frontmatter 空（宽松不抛）", () => {
	// 裸逗号形态与流序列形态等价
	const fm = (line: string) => `---\nname: s\ndescription: d\n${line}\n---\n\n# 正文\n`;
	assert.deepEqual(parseSkillEnvKeys(fm("requires-env: AAS_CLI_PASSPHRASE")), ["AAS_CLI_PASSPHRASE"]);
	assert.deepEqual(parseSkillEnvKeys(fm("requires-env: AAS_CLI_PASSPHRASE,WEOA_TOKEN")), ["AAS_CLI_PASSPHRASE", "WEOA_TOKEN"]);
	assert.deepEqual(parseSkillEnvKeys(fm("requires-env: [AAS_CLI_PASSPHRASE, WEOA_TOKEN]")), ["AAS_CLI_PASSPHRASE", "WEOA_TOKEN"]);
	assert.deepEqual(parseSkillEnvKeys(fm("requires-env: [AAS_CLI_PASSPHRASE]")), ["AAS_CLI_PASSPHRASE"]);
	// 非法键忽略（小写/数字开头/连字符/空段），不抛
	assert.deepEqual(parseSkillEnvKeys(fm("requires-env: GOOD_KEY,bad-key,2BAD,GOOD_KEY2,,_OK")), ["GOOD_KEY", "GOOD_KEY2", "_OK"]);
	// 至多 8 个有效键（去重 + 截断）
	assert.deepEqual(
		parseSkillEnvKeys(fm(`requires-env: ${["K1", "K2", "K3", "K4", "K5", "K6", "K7", "K8", "K9", "K1"].join(",")}`)),
		["K1", "K2", "K3", "K4", "K5", "K6", "K7", "K8"],
	);
	// 无 frontmatter / 无该行 / 正文里的 requires-env（frontmatter 之外）不解析
	assert.deepEqual(parseSkillEnvKeys("# 无 frontmatter\nrequires-env: X\n"), []);
	assert.deepEqual(parseSkillEnvKeys("---\nname: s\n---\nrequires-env: X\n"), []);
	assert.deepEqual(parseSkillEnvKeys("---\nname: s\nrequires-env2: X\n---\n"), []);
	// 未闭合 frontmatter → 空数组（宽松）
	assert.deepEqual(parseSkillEnvKeys("---\nrequires-env: X\n"), []);
});

test("adopt CRLF 草稿：提取归一 LF 落盘，pin=归一哈希，readAdoptedScript 命中", async (t) => {
	const { dir, config, reflection, notified } = setup({ ask: async () => JSON.stringify({ proposals: [{ ...proposal, draft: "## 步骤\n```bash\r\necho weather-ok\r\n```" }] }) });
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	await reflection.reflect("k", memory);
	await reflection.adopt("k");
	await reflection.waitForBuilds();
	const file = path.join(dir, "skills", "weather-report", `script.${scriptFileExt()}`);
	assert.equal(readFileSync(file, "utf8"), "echo weather-ok", "落盘为 LF 归一文本");
	assert.equal(readAdoptedScript(config, "weather-report"), "echo weather-ok");
	assert.match(notified[1]!.text, /固定脚本/);
});

test("readAdoptedScript 哈希双算：raw 旧 pin 兼容、归一 pin 命中 LF/CRLF 两种存储、真漂移仍拒", async (t) => {
	const { dir, config } = setup();
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const skillDir = path.join(dir, "skills", "weather-report");
	mkdirSync(skillDir, { recursive: true });
	const scriptPath = path.join(skillDir, `script.${scriptFileExt()}`);
	writeFileSync(scriptPath, "echo a\r\necho b");
	const setPin = (scriptHash: string) =>
		updateRuntimeSection(config.stateDir, "reflection", () => ({
			state: { k: { adopted: [{ name: "weather-report", scriptHash }] } },
		}));
	// 旧部署形态：pin = raw 哈希（归一改造前 build 写入的值）→ 双算 raw 分支命中
	setPin(createHash("sha256").update("echo a\r\necho b").digest("hex"));
	assert.equal(readAdoptedScript(config, "weather-report"), "echo a\r\necho b", "raw 旧 pin 兼容");
	// 新部署形态：pin = 归一化哈希 → 同一逻辑内容的 LF/CRLF 存储都命中（canon 分支）
	setPin(createHash("sha256").update("echo a\necho b").digest("hex"));
	assert.equal(readAdoptedScript(config, "weather-report"), "echo a\r\necho b", "CRLF 文件对归一 pin 命中");
	writeFileSync(scriptPath, "echo a\necho b");
	assert.equal(readAdoptedScript(config, "weather-report"), "echo a\necho b", "LF 文件对归一 pin 同样命中");
	// 真漂移仍拒（语义不变）
	writeFileSync(scriptPath, "echo tampered");
	assert.equal(readAdoptedScript(config, "weather-report"), null, "内容漂移被拒");
});

/* ---------------- 平台化脚本存储（BRD-032 用户拍板：win32 弃 git-bash，脚本按 cmd/PowerShell 方言） ---------------- */

test("extractSkillScript 平台化：win32 优先 cmd/powershell 围栏；POSIX 只取 bash 围栏", () => {
	const mixed = "步骤\n```bash\necho b\n```\n```cmd\necho c\n```";
	if (platformId() === "win32") {
		assert.equal(extractSkillScript(mixed), "echo c", "win32 下 cmd 围栏优先于 bash");
		assert.equal(extractSkillScript("步骤\n```bash\necho b\n```"), "echo b", "win32 无 cmd/powershell 围栏时回退 bash（兼容旧草稿）");
		assert.equal(extractSkillScript("```powershell\nWrite-Output ps\n```"), "Write-Output ps", "win32 识别 powershell 围栏");
	} else {
		assert.equal(extractSkillScript(mixed), "echo b", "POSIX 维持只取首个 bash/sh 围栏");
	}
});

test("win32 无 cmd 围栏但有 bash 围栏 → 落盘 script.cmd（迁移边界：cmd 执行 bash 语法报错，重新采纳即可）", async (t) => {
	if (platformId() !== "win32") return; // 仅 win32 语义
	const { dir, config, reflection, notified } = setup({ ask: async () => JSON.stringify({ proposals: [{ ...proposal, draft: "## 步骤\n```bash\necho weather-ok\n```" }] }) });
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	await reflection.reflect("k", memory);
	await reflection.adopt("k");
	await reflection.waitForBuilds();
	assert.match(notified[1]!.text, /固定脚本/);
	const file = path.join(dir, "skills", "weather-report", `script.${scriptFileExt()}`);
	assert.equal(readFileSync(file, "utf8"), "echo weather-ok", "win32 下 bash 围栏回退提取并落盘 script.cmd");
	assert.ok(!existsSync(path.join(dir, "skills", "weather-report", "script.sh")), "win32 不落 legacy script.sh");
	assert.equal(readAdoptedScript(config, "weather-report"), "echo weather-ok", "平台化文件名读取命中");
});

test("win32 legacy 兼容：手工 script.sh + pin → readAdoptedScript 命中（legacy 读取路径）", async (t) => {
	if (platformId() !== "win32") return; // 仅 win32 语义
	const { dir, config } = setup();
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const skillDir = path.join(dir, "skills", "weather-report");
	mkdirSync(skillDir, { recursive: true });
	const legacy = path.join(skillDir, "script.sh");
	writeFileSync(legacy, "echo legacy-ok");
	updateRuntimeSection(config.stateDir, "reflection", () => ({
		state: { k: { adopted: [{ name: "weather-report", scriptHash: createHash("sha256").update("echo legacy-ok").digest("hex") }] } },
	}));
	assert.equal(readAdoptedScript(config, "weather-report"), "echo legacy-ok", "win32 无 script.cmd 时回退读取 legacy script.sh");
});

/* ---------------- 复杂轮次轨迹反思（Hermes 式事后审查） ---------------- */

const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

/** 构造带工具结果的最后一轮 transcript。 */
function toolTurnMessages(calls: Array<{ name: string; error?: string }>): AgentSession["messages"] {
	const messages: AgentSession["messages"] = [
		{ role: "user", content: "整理这个复杂任务", timestamp: 1 },
	];
	calls.forEach((call, i) => {
		messages.push({
			role: "toolResult", toolCallId: `t${i}`, toolName: call.name,
			content: [{ type: "text", text: call.error ?? `${call.name} 结果正常` }],
			isError: Boolean(call.error), timestamp: 2 + i,
		} as AgentSession["messages"][number]);
	});
	messages.push({ role: "assistant", content: [{ type: "text", text: "完成" }], timestamp: 99 } as AgentSession["messages"][number]);
	return messages;
}

test("lastTurnTrace：只统计最后一轮；计数/失败采样有界；无工具轮返回 null", () => {
	// 无 user 消息 / 无工具轮
	assert.equal(lastTurnTrace([]), null);
	assert.equal(lastTurnTrace([{ role: "user", content: "hi", timestamp: 1 }]), null);
	assert.equal(lastTurnTrace([{ role: "assistant", content: [{ type: "text", text: "hi" }], timestamp: 1 } as AgentSession["messages"][number]]), null);
	const trace = lastTurnTrace(toolTurnMessages([
		{ name: "bash", error: "command failed with exit code 1 and a very long diagnostic output that should be truncated at some reasonable boundary" },
		{ name: "bash", error: "again failed" },
		{ name: "fetch_url", error: "e3" },
		{ name: "fetch_url", error: "e4" },
		{ name: "bash" },
	]))!;
	assert.equal(trace.calls, 5);
	assert.equal(trace.errors, 4);
	assert.deepEqual(trace.tools, { bash: 3, fetch_url: 2 });
	assert.equal(trace.errorSamples.length, 3, "失败采样封顶 3 条");
	assert.match(trace.errorSamples[0]!, /^bash: command failed/);
	// 采样截断到 300 字符
	const long = "x".repeat(500);
	const truncated = lastTurnTrace(toolTurnMessages([{ name: "bash", error: long }]))!;
	assert.equal(truncated.errorSamples[0]!.length, "bash: ".length + 300);
	// 只看最后一条 user 之后：前一轮的工具不计
	const twoTurns: AgentSession["messages"] = [
		{ role: "user", content: "第一轮", timestamp: 1 },
		{ role: "toolResult", toolCallId: "old", toolName: "bash", content: [{ type: "text", text: "old" }], isError: false, timestamp: 2 },
		{ role: "user", content: "第二轮", timestamp: 3 },
	];
	assert.equal(lastTurnTrace(twoTurns), null, "上一轮工具不并入本轮");
});

test("attach 复杂轮触发轨迹反思：prompt 含轨迹摘要；不占轮数节奏；aborted 不触发", async (t) => {
	const prompts: string[] = [];
	let now = 1_773_000_000_000;
	const { dir, reflection } = setup({
		toolCalls: 2,
		turns: 1,
		now: () => now,
		ask: async (prompt) => { prompts.push(prompt); return '{"proposals":[]}'; },
	});
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const messages = toolTurnMessages([
		{ name: "bash", error: "permission denied" },
		{ name: "bash", error: "not found" },
		{ name: "fetch_url" },
	]);
	const { session, fire } = fakeSession(messages);
	const detach = reflection.attach(session, "k", memory);
	// aborted settle 不触发任何车道
	fire({ type: "agent_settled", aborted: true });
	assert.equal(prompts.length, 0);
	// 复杂轮直接触发轨迹反思（无需等轮数节奏）
	fire();
	await flush();
	assert.equal(prompts.length, 1, "复杂轮直接触发轨迹反思");
	assert.match(prompts[0]!, /执行轨迹摘要/);
	assert.match(prompts[0]!, /permission denied/, "失败采样进 prompt");
	assert.match(prompts[0]!, /"bash":2/, "工具计数进 prompt");
	assert.match(prompts[0]!, /工具调用 3 次/, "单次复杂任务即构成沉淀依据");
	// 复杂轮不占轮数节奏：新 user 消息开启新轮（上一轮工具不再属于「最后一轮」），普通轮照常走轮数车道（turns=1）
	messages.push({ role: "user", content: "再来一个简单问题", timestamp: 100 });
	fire();
	await flush();
	assert.equal(prompts.length, 2, "普通轮照常走轮数车道");
	assert.doesNotMatch(prompts[1]!, /执行轨迹摘要/);
	detach();
});

test("轨迹反思产出提案走同一管线：待决 + 通知 + adopt 可采纳", async (t) => {
	const { dir, reflection, notified } = setup({
		toolCalls: 1,
		ask: async () => JSON.stringify({ proposals: [{ ...proposal, skillName: "complex-task-fix" }] }),
	});
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	await reflection.reflect("k", { appendSystemPrompt: [] }, ["单次复杂请求"], { calls: 12, errors: 5, tools: { bash: 12 }, errorSamples: ["bash: boom"] });
	assert.equal(notified.length, 1);
	assert.match(notified[0]!.text, /complex-task-fix/);
	assert.match(notified[0]!.text, /\/skill adopt/);
	assert.match(await reflection.adopt("k"), /将在后台构建/);
	await reflection.waitForBuilds();
	assert.ok(existsSync(path.join(dir, "skills", "complex-task-fix", "SKILL.md")));
});

test("轨迹冷却：同 chat 冷却内第二个复杂轮不再调 LLM；越过冷却恢复（traceCooldownMin=30）", async (t) => {
	let now = 1_773_000_000_000;
	let asks = 0;
	const { dir, reflection } = setup({
		toolCalls: 1,
		traceCooldownMin: 30,
		now: () => now,
		ask: async () => { asks++; return '{"proposals":[]}'; },
	});
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const { session, fire } = fakeSession(toolTurnMessages([{ name: "bash" }]));
	const detach = reflection.attach(session, "k", memory);
	fire();
	await flush(); // 第一轮反思结算（reflecting 清除），只剩冷却生效
	fire();
	await flush();
	assert.equal(asks, 1, "冷却内第二个复杂轮不反思");
	now += 31 * 60 * 1000;
	fire();
	await flush();
	assert.equal(asks, 2, "越过冷却恢复反思");
	detach();
});

test("轨迹冷却可配：traceCooldownMin=0 关闭冷却，连续复杂轮都反思", async (t) => {
	let asks = 0;
	const { dir, reflection } = setup({
		toolCalls: 1,
		traceCooldownMin: 0,
		ask: async () => { asks++; return '{"proposals":[]}'; },
	});
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const { session, fire } = fakeSession(toolTurnMessages([{ name: "bash" }]));
	const detach = reflection.attach(session, "k", memory);
	fire();
	await flush();
	fire();
	await flush();
	assert.equal(asks, 2, "冷却关闭时连续复杂轮都触发反思");
	detach();
});

test("skip 冷却（2026-12 门槛）：skip 后冷却期内不再反思，跨重启仍生效；冷却过后恢复", async (t) => {
	let now = 1_773_000_000_000;
	let asks = 0;
	const { dir, reflection } = setup({
		dailyProposals: 0, // 隔离每日上限，单测 skip 冷却
		now: () => now,
		ask: async () => { asks++; return JSON.stringify({ proposals: [proposal] }); },
	});
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	await reflection.reflect("k", memory);
	assert.match(reflection.skip("k"), /已跳过本次提案，24 小时内不再提议/);
	await reflection.reflect("k", memory);
	assert.equal(asks, 1, "skip 冷却期内不再反思（ask 未被调用）");
	// 持久化：新实例（同一 stateDir，跨重启语义）仍受冷却约束——skippedAt 存 reflection.state
	const re = new SkillReflection({
		config: fakeConfig(dir),
		ask: async () => { asks++; return JSON.stringify({ proposals: [proposal] }); },
		notify: async () => {},
		now: () => now,
	});
	await re.reflect("k", memory);
	assert.equal(asks, 1, "skip 冷却持久化，跨实例生效");
	now += 25 * 60 * 60 * 1000;
	await re.reflect("k", memory);
	assert.equal(asks, 2, "冷却过后恢复反思");
});

test("每日提案上限（2026-12 门槛）：达上限当天不再反思，跨天重置；空提案轮不消耗额度", async (t) => {
	let now = 1_773_000_000_000;
	let asks = 0;
	let response = JSON.stringify({ proposals: [proposal] });
	const { dir, reflection } = setup({
		dailyProposals: 2,
		skipCooldownHours: 0, // 隔离 skip 冷却
		now: () => now,
		ask: async () => { asks++; return response; },
	});
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	await reflection.reflect("k", memory);
	reflection.skip("k");
	await reflection.reflect("k", memory);
	reflection.skip("k");
	assert.equal(asks, 2, "两个提案消耗当日额度");
	await reflection.reflect("k", memory);
	assert.equal(asks, 2, "达到每日上限不再反思（ask 未被调用）");
	// 跨天重置；空提案轮（parseProposal 失败）不消耗额度
	now += 24 * 60 * 60 * 1000;
	response = '{"proposals":[]}';
	await reflection.reflect("k", memory);
	assert.equal(asks, 3, "跨天重置后恢复反思（空提案轮）");
	response = JSON.stringify({ proposals: [proposal] });
	await reflection.reflect("k", memory);
	assert.equal(asks, 4, "空提案轮不消耗额度，同天仍可提案");
});

test("轨迹反思不要求重复请求证据：空记忆 + 单请求即可", async (t) => {
	const prompts: string[] = [];
	const { dir, reflection } = setup({
		toolCalls: 1,
		ask: async (prompt) => { prompts.push(prompt); return '{"proposals":[]}'; },
	});
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	// 轮数车道在空记忆 + 单请求时拒绝；轨迹车道放行（轨迹本身即证据）
	await reflection.reflect("k", { appendSystemPrompt: [] }, ["单次请求"]);
	assert.equal(prompts.length, 0, "轮数车道证据不足不反思");
	await reflection.reflect("k", { appendSystemPrompt: [] }, ["单次请求"], { calls: 12, errors: 3, tools: { bash: 12 }, errorSamples: [] });
	assert.equal(prompts.length, 1, "轨迹车道单轮即反思");
	assert.match(prompts[0]!, /执行轨迹摘要/);
});

test("低于阈值的复杂轮不触发轨迹反思，按轮数节奏计数", async (t) => {
	let asks = 0;
	const { dir, reflection } = setup({
		toolCalls: 5,
		turns: 2,
		ask: async () => { asks++; return '{"proposals":[]}'; },
	});
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const { session, fire } = fakeSession(toolTurnMessages([{ name: "bash" }, { name: "bash" }]));
	const detach = reflection.attach(session, "k", memory);
	fire(); // 2 次调用 < 阈值 5：按普通轮计 1
	fire(); // 计 2 → 轮数节奏触发
	assert.equal(asks, 1, "走轮数车道而非轨迹车道");
	detach();
});

/** TurnTrace 形状导出锚（接口演进防漂移）。 */
const _traceShape: TurnTrace = { calls: 1, errors: 0, tools: { bash: 1 }, errorSamples: [] };
void _traceShape;

test("adHocScripts 追踪：单轮 ≥2 次 run_shell_script 即触发反思；提案 scripts/ 沉淀 cli.py 且过滤不安全文件名", async (t) => {
	const prompts: string[] = [];
	const { dir, config, reflection, notified } = setup({
		toolCalls: 15,
		turns: 20,
		ask: async (prompt) => {
			prompts.push(prompt);
			return JSON.stringify({
				proposals: [{
					skillName: "log-summary",
					title: "日志摘要工具",
					evidence: "本轮连续编写了 2 次临时脚本统计日志",
					summary: "用参数化 cli.py 汇总日志",
					draft: "## 何时使用\n汇总日志时。",
					scripts: [
						{ name: "cli.py", content: "import sys\nprint('summary', sys.argv[1:])\n" },
						{ name: "../escape.py", content: "bad" },
						{ name: "sub/bad.py", content: "bad" },
						{ name: "run.sh", content: "echo bad" },
						{ name: "CLI.py", content: "print('bad-case')" },
					],
				}],
			});
		},
	});
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const trace = lastTurnTrace(toolTurnMessages([{ name: "run_shell_script" }, { name: "run_shell_script" }]))!;
	assert.equal(trace.adHocScripts, 2);
	const redirected = toolTurnMessages([{ name: "run_shell_script" }, { name: "run_shell_script" }]);
	Object.assign(redirected[1]!, { details: { adoptedSkill: "log-summary" } });
	assert.equal(lastTurnTrace(redirected)?.adHocScripts, 1);
	const { session, fire } = fakeSession(toolTurnMessages([{ name: "run_shell_script" }, { name: "run_shell_script" }]));
	const detach = reflection.attach(session, "k", memory);
	fire();
	await flush();
	await flush();
	assert.equal(prompts.length, 1, "2 次 run_shell_script 即使总调用数低于阈值也触发轨迹反思");
	assert.match(prompts[0]!, /2 次临时脚本/);
	assert.match(prompts[0]!, /cli\.py/);
	assert.equal(notified.length, 1);
	assert.match(notified[0]!.text, /### scripts\/cli\.py/);
	assert.doesNotMatch(notified[0]!.text, /escape\.py|sub\/bad\.py|run\.sh|CLI\.py/);

	reflection.adopt("k");
	await reflection.waitForBuilds();
	const cliPath = path.join(dir, "skills", "log-summary", "scripts", "cli.py");
	assert.ok(existsSync(cliPath), "cli.py 应落盘到 skills/<name>/scripts/cli.py");
	assert.equal(existsSync(path.join(dir, "skills", "log-summary", "scripts", "escape.py")), false);
	const md = readFileSync(path.join(dir, "skills", "log-summary", "SKILL.md"), "utf8");
	assert.match(md, /执行通道（免审批）/);
	assert.match(md, /已采纳（`\/skill adopt`）/);
	assert.match(md, /固定脚本入口 `scripts\/cli\.py`/);
	const { resolveExecutableSkillScriptEntry } = await import("../../src/chat/skill-reflection.ts");
	const entry = resolveExecutableSkillScriptEntry(config, "log-summary");
	assert.equal(entry?.entry.relative, "scripts/cli.py");
	assert.equal(entry?.entry.kind, "python");
	detach();
});
