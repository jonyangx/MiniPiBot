import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { extractSkillRefs, listInstalledSkills, runPiCodingAgent, skillWorkflowPrompt } from "../../src/chat/coding-agent.ts";
import { CodingWorkspace } from "../../src/infra/workspaces.ts";
import { fakeConfig } from "../helpers.ts";

function fixture(t: TestContext): { state: string; ext: string } {
	const ext = fs.mkdtempSync(path.join(os.tmpdir(), "coding-skill-ext-"));
	const state = fs.mkdtempSync(path.join(os.tmpdir(), "coding-skill-state-"));
	t.after(() => {
		fs.rmSync(ext, { recursive: true, force: true });
		fs.rmSync(state, { recursive: true, force: true });
	});
	return { state, ext };
}

function installSkill(state: string, name: string, body: string, frontmatter?: string): void {
	const dir = path.join(state, "skills", name);
	fs.mkdirSync(dir, { recursive: true });
	const doc = frontmatter !== undefined ? `---\n${frontmatter}\n---\n${body}` : body;
	fs.writeFileSync(path.join(dir, "SKILL.md"), doc);
}

test("listInstalledSkills：只列含 SKILL.md 的目录；目录缺失返回空", (t) => {
	const { state } = fixture(t);
	assert.deepEqual(listInstalledSkills(path.join(state, "skills")), []);
	installSkill(state, "ease-code-review", "# 评审流程");
	fs.mkdirSync(path.join(state, "skills", "empty-dir"), { recursive: true });
	fs.writeFileSync(path.join(state, "skills", "loose.txt"), "x");
	assert.deepEqual(listInstalledSkills(path.join(state, "skills")), ["ease-code-review"]);
});

test("extractSkillRefs：词边界匹配、未安装忽略、上限 3、子串不误报", (t) => {
	const refs = extractSkillRefs(
		"按 ease-code-review skill 评审 ~/x，参考 ease-code-review-notes.md（文件名不算），也用 review-helper",
		["ease-code-review", "review", "ease-code", "a", "b", "c", "d"],
	);
	assert.deepEqual(refs, ["ease-code-review"], "词边界：文件名内出现不算；review 是 ease-code-review 子串不算");
	const capped = extractSkillRefs("a b c d 全都引用", ["a", "b", "c", "d"]);
	assert.equal(capped.length, 3, "上限 3 防提示膨胀");
});

test("skillWorkflowPrompt：frontmatter 剥离、截断、未引用返回 undefined", (t) => {
	const { state } = fixture(t);
	installSkill(state, "ease-code-review", "# 评审流程正文\n1. 读 BRD\n2. 逐模块评审\n3. 写 docs/review.md",
		"name: ease-code-review\ndescription: 评审");
	installSkill(state, "huge", "长".repeat(9 * 1024));
	const prompt = skillWorkflowPrompt(fakeConfig(state), "按 ease-code-review 与 huge skill 评审");
	assert.ok(prompt);
	assert.match(prompt, /引用技能的流程指引/);
	assert.match(prompt, /### skill「ease-code-review」流程正文/);
	assert.match(prompt, /写 docs\/review\.md/, "frontmatter 已剥离、正文在提示内");
	assert.match(prompt, /超长已截断/, "超长正文截断到提示预算");
	assert.ok(!prompt.includes("description: 评审"), "frontmatter 不进提示");
	// 未引用任何 skill → undefined（委派提示保持最小）
	assert.equal(skillWorkflowPrompt(fakeConfig(state), "实现一个 TODO 应用"), undefined);
});

test("方案一链路：runPiCodingAgent 委派把 skill 正文注入子会话 extraPrompt（stub 工厂捕获）", async (t) => {
	const { state, ext } = fixture(t);
	const config = fakeConfig(state);
	installSkill(state, "ease-code-review", "# 评审流程正文\n按步骤输出到 docs/");
	void mkdirForWorkspace(ext); // scratch 工作区（不 select）：root = <stateDir>/tmp/coding/<key>
	const workspace = new CodingWorkspace(config, "bot:u:skill-e2e");
	const stubSession = (): never => ({
		sessionManager: { getSessionId: () => "s", getSessionFile: () => undefined } as never,
		getContextUsage: () => undefined,
		messages: [],
		subscribe: (() => () => {}) as never,
		prompt: (async () => {}) as never,
		abort: (async () => {}) as never,
		waitForIdle: (async () => {}) as never,
		dispose: (async () => {}) as never,
	} as never);
	let capturedPrompt: string | undefined;
	let capturedLoadSkills: boolean | undefined;
	const result = await runPiCodingAgent(
		{ config, runtime: { modelRuntime: {} as never, model: {} as never }, workspace },
		"按 ease-code-review skill 评审本工作区",
		{
			createSession: async (opts) => {
				capturedPrompt = opts.extraPrompt;
				capturedLoadSkills = opts.loadSkills;
				return stubSession();
			},
		},
	);
	assert.match(result ?? "", /工作区/, "宿主标注路径头部仍在");
	assert.equal(capturedLoadSkills, true, "委派子会话挂载技能（loadSkills: true）");
	assert.ok(capturedPrompt, "委派提示已注入");
	assert.match(capturedPrompt!, /编码执行代理/, "基础委派提示保留");
	assert.match(capturedPrompt!, /评审流程正文/, "skill 流程正文进入子会话提示");
	// 无 skill 引用的任务不注入（提示最小）
	let prompt2: string | undefined;
	await runPiCodingAgent(
		{ config, runtime: { modelRuntime: {} as never, model: {} as never }, workspace },
		"写一个 TODO 模块",
		{ createSession: async (opts) => { prompt2 = opts.extraPrompt; return stubSession(); } },
	);
	assert.ok(prompt2!.includes("编码执行代理"));
	assert.ok(!prompt2!.includes("评审流程正文"), "无引用不注入");
});

function mkdirForWorkspace(ext: string): string {
	fs.mkdirSync(path.join(ext, "ws"), { recursive: true });
	return path.join(ext, "ws");
}
