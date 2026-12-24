/** orca 集成面（BRD-037）装配级 e2e：orca_exec 会话注入、仓库 skill 目录形态、SkillCatalog 发现。真实 SDK 装配，无真实 orca 运行时/网络。 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { buildChatToolset, createChatResource, trustFor } from "../src/chat/assembly.ts";
import { ApprovalGate } from "../src/chat/approval.ts";
import { ApprovalEnvelopes } from "../src/chat/approval-envelope.ts";
import { createBotRuntime } from "../src/agent/session.ts";
import { SkillCatalog } from "../src/chat/skill-catalog.ts";
import { SkillVersionStore } from "../src/chat/skill-versions.ts";
import { resolveSkillScriptEntry } from "../src/chat/skill-reflection.ts";
import { fakeConfig } from "./helpers.ts";

/** 仓库内 orca skill 目录（git 自 orca-ide 改名后的权威形态）。 */
const repoOrca = fileURLToPath(new URL("../skills/orca", import.meta.url));
const repoSkillsRoot = fileURLToPath(new URL("../skills", import.meta.url));

/** 与运营者安装形态一致：整目录复制到 <stateDir>/skills/orca（SKILL.md + scripts + references + cache）。 */
function installRepoOrcaSkill(stateDir: string): void {
	mkdirSync(path.join(stateDir, "skills"), { recursive: true });
	cpSync(repoOrca, path.join(stateDir, "skills", "orca"), { recursive: true });
}

test("e2e: 审批模式管理员会话注入 orca_exec 与 skills_list；系统提示披露已装 orca 技能", async (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-e2e-orca-admin-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	installRepoOrcaSkill(dir);
	const config = fakeConfig(dir);
	config.adminUserids = ["orca-admin"];
	const runtime = await createBotRuntime(config, "test-key-no-network");
	const toolset = buildChatToolset(config);
	const meta = { isGroup: false, fromUserid: "orca-admin" };
	assert.equal(trustFor(meta, config), "admin");
	const gate = new ApprovalGate({
		stateDir: dir,
		isAllowed: (m) => trustFor(m, config) === "admin",
		execute: async (c) => `ran:${c}`,
	});
	const admin = await createChatResource(config, runtime, {
		key: "bot:u:orca-admin", meta, trust: "admin", toolset, approvalGate: gate,
	});
	try {
		const session = admin.session as AgentSession;
		const names = session.getActiveToolNames();
		// BRD-037 根治层：orca_exec 恒注入 privileged 面（审批模式管理员替换为审批版）。
		assert.ok(names.includes("orca_exec"), `管理员会话应有 orca_exec（BRD-037 受管入口）: ${names}`);
		// BRD-008 §4.5：技能目录列举（direct）同面注入——skills_list 是 orca 技能的模型侧发现入口。
		assert.ok(names.includes("skills_list"), `管理员会话应有 skills_list: ${names}`);
		assert.ok(names.includes("run_whitelisted_command"), `管理员会话应有白名单 bash: ${names}`);
		// 已装技能披露：无 read/bash 的 privileged 会话由宿主渲染技能段（formatSkillsForPrompt 同款格式）。
		const prompt = session.systemPrompt ?? "";
		assert.ok(prompt.includes("<name>orca</name>"), `系统提示应披露已装 orca 技能: ${prompt.slice(-400)}`);
		assert.ok(prompt.includes("orca-help"), `系统提示应含技能描述的 orca-help 查询入口: ${prompt.slice(-400)}`);
	} finally {
		admin.detach?.();
		await admin.session.dispose();
		admin.shutdown?.();
	}
});

test("e2e: 无审批门禁的 privileged 会话恒有 orca_exec（只读版 fail-closed）；审批面工具不注入", async (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-e2e-orca-nogate-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const config = fakeConfig(dir);
	config.adminUserids = ["orca-admin"];
	const runtime = await createBotRuntime(config, "test-key-no-network");
	const toolset = buildChatToolset(config);
	const meta = { isGroup: false, fromUserid: "orca-admin" };
	const noGate = await createChatResource(config, runtime, { key: "bot:u:orca-admin", meta, trust: "admin", toolset });
	try {
		const session = noGate.session as AgentSession;
		const names = session.getActiveToolNames();
		assert.ok(names.includes("orca_exec"), `无门禁 privileged 会话仍恒有 orca_exec（只读版）: ${names}`);
		assert.ok(!names.includes("run_shell_script"), `无门禁不应注入脚本审批工具: ${names}`);
		// 只读版与审批版的行为差异（变更类 fail-closed / 提交审批卡）由 test/tools/orca-cli.test.ts
		// 行为级覆盖；本文件保持装配级纪律（getAllTools 返回 ToolInfo 元数据、不可执行）。
	} finally {
		noGate.detach?.();
		await noGate.session.dispose();
		noGate.shutdown?.();
	}
});

test("e2e: 未配对用户与群聊不见 orca_exec/skills_list；技能不向无工具会话披露", async (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-e2e-orca-unpaired-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	installRepoOrcaSkill(dir); // 已装技能在无工具会话也不得披露正文/查询入口
	const config = fakeConfig(dir); // adminUserids 空、toolsForAllUsers=false → 未配对 = none
	const runtime = await createBotRuntime(config, "test-key-no-network");
	const toolset = buildChatToolset(config);

	const meta = { isGroup: false, fromUserid: "stranger" };
	assert.equal(trustFor(meta, config), "none", "fixture 前置：未配对单聊信任档位应为 none");
	const single = await createChatResource(config, runtime, { key: "bot:u:stranger", meta, trust: "none", toolset });
	try {
		const session = single.session as AgentSession;
		const names = session.getActiveToolNames();
		assert.ok(!names.includes("orca_exec"), `未配对单聊不应有 orca_exec: ${names}`);
		assert.ok(!names.includes("skills_list"), `未配对单聊不应有 skills_list: ${names}`);
		const allNames = session.getAllTools().map((tool) => tool.name);
		assert.ok(!allNames.includes("orca_exec"), "未配对单聊连 deferred 注册也不应有 orca_exec");
		assert.ok(!(session.systemPrompt ?? "").includes("orca-help"), "无工具会话不应披露技能正文/查询入口");
	} finally {
		single.detach?.();
		await single.session.dispose();
		single.shutdown?.();
	}

	const groupMeta = { isGroup: true, fromUserid: "group-member" };
	assert.equal(trustFor(groupMeta, config), "none", "群聊恒无工具（不受任何开关影响）");
	const group = await createChatResource(config, runtime, { key: "bot:g:room", meta: groupMeta, trust: "none", toolset });
	try {
		const names = (group.session as AgentSession).getActiveToolNames();
		assert.ok(!names.includes("orca_exec"), `群聊不应有 orca_exec: ${names}`);
		assert.ok(!names.includes("skills_list"), `群聊不应有 skills_list: ${names}`);
	} finally {
		group.detach?.();
		await group.session.dispose();
		group.shutdown?.();
	}
});

test("e2e: 仓库 orca skill 目录形态一致（name=orca、orca-help 可执行、playbook 在、无 orca-ide 残留）", () => {
	const skillMd = readFileSync(path.join(repoOrca, "SKILL.md"), "utf8");
	const frontmatter = skillMd.match(/^---\r?\n([\s\S]*?)\r?\n---/);
	assert.ok(frontmatter, "SKILL.md 应有 frontmatter");
	assert.match(frontmatter[1], /^name:\s*orca\s*$/m, "frontmatter name 应为 orca（目录自 orca-ide 改名后的权威名）");
	// 配套形态：SKILL.md 明文引用的查询脚本与跨命令模式参考必须实际存在。
	const help = statSync(path.join(repoOrca, "scripts", "orca-help"));
	assert.ok(help.isFile(), "scripts/orca-help 应为常规文件");
	assert.ok((help.mode & 0o111) !== 0, "scripts/orca-help 应带可执行位（宿主 bash 白名单直跑前提）");
	assert.ok(existsSync(path.join(repoOrca, "references", "playbook.md")), "references/playbook.md 应存在");
	// 改名残留：skills 根下无 orca-ide 旧目录；skill 文件内无旧目录路径引用（orca-ide 仅作为 CLI 二进制名合法）。
	assert.ok(!readdirSync(repoSkillsRoot).includes("orca-ide"), "skills/ 不应残留 orca-ide 旧目录");
	for (const rel of ["SKILL.md", "references/playbook.md", "scripts/orca-help", "scripts/cli.py"]) {
		assert.doesNotMatch(
			readFileSync(path.join(repoOrca, rel), "utf8"),
			/skills\/orca-ide/,
			`${rel} 不应残留旧目录路径引用（skills/orca-ide → skills/orca）`,
		);
	}
});

test("e2e: orca skill 具备固定脚本入口 scripts/cli.py（run_adopted_skill 可达性守卫）", () => {
	// 2026-12-22 em065 事故锚：此前 orca 无固定入口（resolveSkillScriptEntry → undefined），
	// /skill solidify「没有可固化的脚本」断头路，模型为查任务进度手写 orca-ide 诊断脚本
	// 经 run_shell_script 弹审批卡。本守卫钉死：仓库 orca skill 必须解析出 cli.py python
	// 入口（solidify → run_adopted_skill 免审批链路可达），派发目标 sibling 必须在包内。
	const entry = resolveSkillScriptEntry(
		(rel) => existsSync(path.join(repoOrca, rel)),
		() => readdirSync(path.join(repoOrca, "scripts")),
	);
	assert.deepEqual(entry, { relative: "scripts/cli.py", kind: "python" }, "orca 应解析出 scripts/cli.py 固定入口");
	assert.ok(existsSync(path.join(repoOrca, "scripts", "orca-tasks")), "scripts/orca-tasks 应存在（cli.py tasks 派发目标）");
	assert.ok(existsSync(path.join(repoOrca, "scripts", "orca-help")), "scripts/orca-help 应存在（cli.py help 派发目标）");
	// BRD-044 B1：scripts/orca-status 新 sibling（cli.py status 派发目标）必须在包内且可执行。
	assert.ok(existsSync(path.join(repoOrca, "scripts", "orca-status")), "scripts/orca-status 应存在（cli.py status 派发目标，BRD-044 B1）");
	const st = statSync(path.join(repoOrca, "scripts", "orca-status"));
	assert.ok((st.mode & 0o111) !== 0, "scripts/orca-status 应带可执行位");
	// 入口可执行位（run_adopted_skill 以 python3 真实路径直跑；终端直调同款前提）。
	const cli = statSync(path.join(repoOrca, "scripts", "cli.py"));
	assert.ok((cli.mode & 0o111) !== 0, "scripts/cli.py 应带可执行位");
});

const hasPython3 = spawnSync("python3", ["--version"], { encoding: "utf8" }).status === 0;

test("e2e: orca cli.py 派发器——用法/未知子命令退出码与参数透传（不经真实 orca 运行时）", { skip: !hasPython3 && "python3 不可用" }, () => {
	const cli = path.join(repoOrca, "scripts", "cli.py");
	const run = (args: string[]) => spawnSync("python3", [cli, ...args], { encoding: "utf8" });
	// 无参 → 用法 + exit 0。
	const usage = run([]);
	assert.equal(usage.status, 0);
	assert.match(usage.stdout, /orca cli\.py/, "无参应打印派发器用法");
	// 未知子命令 → exit 2（与 sibling 用法错同口径）。
	const bogus = run(["bogus"]);
	assert.equal(bogus.status, 2);
	assert.match(bogus.stderr, /未知子命令/, "未知子命令应有可读错误");
	// 参数透传：sibling 参数解析器收到未知 flag → UsageError exit 2（argv 直达证明）。
	const badFlag = run(["tasks", "--no-such-flag"]);
	assert.equal(badFlag.status, 2);
	assert.match(`${badFlag.stdout}\n${badFlag.stderr}`, /未知参数/, "tasks 未知 flag 应由 orca-tasks 报用法错");
	// 子命令 --help 转发到 sibling USAGE（不触真实二进制）。
	const tasksHelp = run(["tasks", "--help"]);
	assert.equal(tasksHelp.status, 0);
	assert.match(tasksHelp.stdout, /orca-tasks/, "tasks --help 应打印 orca-tasks 用法");
	// BRD-044 B1：status 子命令派发面——--help 转发 orca-status 用法（不触真实二进制/CLI）。
	const statusHelp = run(["status", "--help"]);
	assert.equal(statusHelp.status, 0);
	assert.match(statusHelp.stdout, /orca-status — Orca 全景一键只读查询/, "status --help 应打印 orca-status 用法");
});

test("e2e: SkillCatalog 从 <stateDir>/skills 发现 orca（skills_list 数据面）", async (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-e2e-orca-catalog-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	// 最小 fixture：仅 SKILL.md（installedSkillNames 的发现契约——真实装配同款 store）。
	const skillDir = path.join(dir, "skills", "orca");
	mkdirSync(skillDir, { recursive: true });
	writeFileSync(path.join(skillDir, "SKILL.md"), readFileSync(path.join(repoOrca, "SKILL.md"), "utf8"));
	const catalog = new SkillCatalog({ stateDir: dir, store: new SkillVersionStore(dir) });
	const scope = { chatKey: "bot:u:orca-catalog", subject: "bot:u:orca-catalog" };
	const list = await catalog.list(scope, {});
	assert.ok(list.ok);
	assert.ok(
		list.entries?.some((entry) => entry.name === "orca" && entry.sourceId === "installed"),
		`已装目录应列出 orca: ${JSON.stringify(list.entries)}`,
	);
	const view = await catalog.view(scope, { name: "orca" });
	assert.ok(view.ok, `skill_view 应能读已装 orca 正文: ${view.reason ?? ""}`);
	assert.match(view.content ?? "", /^name:\s*orca$/m, "view 正文应含 frontmatter name: orca");
	assert.ok(view.fingerprint, "view 应返回内容指纹");
});


test("e2e: BRD-043 R8②「状态先查」纪律注入 orca_exec promptGuidelines（装配级断言钉死）", async (t) => {
	// AGENTS.md 集成判断方法：提示层规则必须装配级断言——本断言钉死「回答 orca 任务状态前
	// 必须先查实时数据、禁止凭会话记忆作答」的纪律原文进 promptGuidelines（X4 实发锚：
	// 用户问「为什么记忆中还在进行中」，模型按会话记忆答「进行中」而实际已完成）。
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-e2e-orca-stq-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const config = fakeConfig(dir);
	config.adminUserids = ["orca-admin"];
	const runtime = await createBotRuntime(config, "test-key-no-network");
	const toolset = buildChatToolset(config);
	const meta = { isGroup: false, fromUserid: "orca-admin" };
	const admin = await createChatResource(config, runtime, {
		key: "bot:u:orca-admin", meta, trust: "admin", toolset,
	});
	try {
		const session = admin.session as AgentSession;
		// SDK 把工具 promptGuidelines 并入 system prompt 的 rules 段——装配级断言钉系统提示原文。
		const prompt = session.systemPrompt ?? "";
		assert.ok(
			prompt.includes("状态先查") && prompt.includes("禁止凭会话记忆") && prompt.includes("worker-list"),
			`系统提示应含「状态先查」纪律原文（promptGuidelines 经 buildRules 并入）: ${prompt.slice(-400)}`,
		);
	} finally {
		admin.detach?.();
		await admin.session.dispose();
		admin.shutdown?.();
	}
});

test("e2e: BRD-044 B4「有界等待」纪律注入 orca_exec promptGuidelines（装配级断言钉死）", async (t) => {
	// AGENTS.md 集成判断方法：提示层规则必须装配级断言——有界等待模板（窗口 ≤96s + 心跳 +
	// 到期退出报现状）进 promptGuidelines（#114 实发锚：自写轮询脚本被 120s 预算强杀）。
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-e2e-orca-bw-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const config = fakeConfig(dir);
	config.adminUserids = ["orca-admin"];
	const runtime = await createBotRuntime(config, "test-key-no-network");
	const toolset = buildChatToolset(config);
	const meta = { isGroup: false, fromUserid: "orca-admin" };
	const admin = await createChatResource(config, runtime, {
		key: "bot:u:orca-admin", meta, trust: "admin", toolset,
	});
	try {
		const session = admin.session as AgentSession;
		const prompt = session.systemPrompt ?? "";
		assert.ok(
			prompt.includes("有界等待") && prompt.includes("96s") && prompt.includes("心跳") && prompt.includes("勿自写无界轮询"),
			`系统提示应含有界等待纪律原文（promptGuidelines 经 buildRules 并入）: ${prompt.slice(-500)}`,
		);
	} finally {
		admin.detach?.();
		await admin.session.dispose();
		admin.shutdown?.();
	}
	// 模板正文落盘 SKILL.md（单点——有界等待节含窗口/心跳/到期退出三要素）。
	const skillMd = readFileSync(path.join(repoOrca, "SKILL.md"), "utf8");
	assert.ok(skillMd.includes("有界等待"), "SKILL.md 应有「有界等待」节");
	assert.match(skillMd, /窗口 \*\*≤96s\*\*/, "节内钉死窗口数值");
	assert.ok(skillMd.includes("心跳输出"), "节内含心跳要求");
	assert.ok(skillMd.includes("到期未达终态即退出"), "节内含到期退出要求");
	assert.ok(skillMd.includes("执行预算缺省 120s") && skillMd.includes("120s 预算强杀"), "节内明示 120s 预算约束（勿自写无界轮询）");
});

test("e2e: BRD-044 C1/C2 派发 spec 约定落盘 playbook + SKILL.md 互链（装配可见）", () => {
	// C1 网络可达性预检 + C2 换行符噪音判别：模板单点成文于 playbook「派发 spec 约定」节，
	// SKILL.md「编排领域要点」互链提示（同一事实只写一处纪律）；skill_view 可见即装配可见。
	const playbook = readFileSync(path.join(repoOrca, "references", "playbook.md"), "utf8");
	assert.ok(playbook.includes("派发 spec 约定"), "playbook 应有「派发 spec 约定」节");
	assert.ok(playbook.includes("git ls-remote"), "网络预检浅探测约定（带超时上限）");
	assert.ok(playbook.includes("unreachable"), "不可达标注约定");
	assert.ok(playbook.includes("不中途提问"), "环境类不可达不中途提问（防网络半途死）");
	assert.ok(playbook.includes("--ignore-all-space"), "换行符噪音判别步骤（正例固化）");
	assert.ok(playbook.includes("环境类不可达 = 降级标注跳过"), "环境类与决策类拆开成文");
	const skillMd = readFileSync(path.join(repoOrca, "SKILL.md"), "utf8");
	assert.ok(skillMd.includes("派发 spec 模板约定"), "SKILL.md 应互链提示派发 spec 约定");
	assert.ok(skillMd.includes("网络可达性预检"), "SKILL.md 提示含网络预检关键词");
	assert.ok(skillMd.includes("--ignore-all-space"), "SKILL.md 提示含 CRLF 判别关键词");
});

test("e2e: BRD-043 R6 propose_orca_plan 按审批模式注入（装配级断言）", async (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-e2e-orca-r6-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const config = fakeConfig(dir);
	config.adminUserids = ["orca-admin"];
	const runtime = await createBotRuntime(config, "test-key-no-network");
	const toolset = buildChatToolset(config);
	const meta = { isGroup: false, fromUserid: "orca-admin" };
	const gate = new ApprovalGate({
		stateDir: dir,
		isAllowed: (m) => trustFor(m, config) === "admin",
		execute: async (c) => `ran:${c}`,
	});
	const envelopes = new ApprovalEnvelopes();
	const admin = await createChatResource(config, runtime, {
		key: "bot:u:orca-admin", meta, trust: "admin", toolset, approvalGate: gate, envelopes,
	});
	try {
		const session = admin.session as AgentSession;
		const names = session.getActiveToolNames();
		assert.ok(names.includes("propose_orca_plan"), `审批模式管理员会话应有 propose_orca_plan（R6 信封入口）: ${names}`);
	} finally {
		admin.detach?.();
		await admin.session.dispose();
		admin.shutdown?.();
	}

	// 无审批门禁：propose_orca_plan 不注入（与 propose_plan 同口径）。
	const noGate = await createChatResource(config, runtime, { key: "bot:u:orca-admin", meta, trust: "admin", toolset });
	try {
		const names = (noGate.session as AgentSession).getActiveToolNames();
		assert.ok(!names.includes("propose_orca_plan"), `无门禁不应注入 propose_orca_plan: ${names}`);
	} finally {
		noGate.detach?.();
		await noGate.session.dispose();
		noGate.shutdown?.();
	}
});
