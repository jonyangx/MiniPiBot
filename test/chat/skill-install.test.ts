import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import { mkdtemp, readdir, readFile, rm, writeFile, mkdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { test } from "node:test";
import { fakeConfig } from "../helpers.ts";
import { installSkill } from "../../src/chat/skill-install.ts";
import { skillCommand } from "../../src/chat/commands.ts";

const execFileP = promisify(execFile);

const SKILL_MD = (name: string) =>
	`---\nname: ${name}\ndescription: 测试 skill 的描述\n---\n\n# ${name}\n\n## 何时使用\n测试。\n`;

async function tmp(): Promise<string> {
	return await mkdtemp(path.join(os.tmpdir(), "mpb-skillinst-"));
}

async function makeSource(dir: string, name = "test-skill", root = true): Promise<string> {
	const target = root ? dir : path.join(dir, name);
	await mkdir(target, { recursive: true });
	await writeFile(path.join(target, "SKILL.md"), SKILL_MD(name));
	await writeFile(path.join(target, "helper.md"), "辅助说明");
	return target;
}

test("安装：本地目录 → skills/<name>/；报告含位置/身份/文件指纹/冲突检查/会话生效说明", async (t) => {
	const state = await tmp();
	const source = await tmp();
	t.after(async () => { await rm(state, { recursive: true, force: true }); await rm(source, { recursive: true, force: true }); });
	await makeSource(source);
	const report = await installSkill(fakeConfig(state), source);
	assert.match(report, /装好了/);
	assert.match(report, /skills\/test-skill\//);
	assert.match(report, /来源/);
	assert.match(report, /test-skill — 测试 skill 的描述/);
	assert.match(report, /SKILL\.md（SHA-256 [0-9a-f]{8}/);
	assert.match(report, /helper\.md/);
	assert.match(report, /无同名副本/);
	assert.match(report, /新会话自动加载/);
	assert.match(report, /\/new/);
	// 实际落盘
	const installed = path.join(state, "skills", "test-skill");
	assert.equal(await readFile(path.join(installed, "SKILL.md"), "utf8"), SKILL_MD("test-skill"));
	assert.deepEqual((await readdir(installed)).sort(), ["SKILL.md", "helper.md"]);
});

test("定位：根目录无 SKILL.md 但唯一子目录有 → 用子目录；多候选/无候选拒绝", async (t) => {
	const state = await tmp();
	const source = await tmp();
	t.after(async () => { await rm(state, { recursive: true, force: true }); await rm(source, { recursive: true, force: true }); });
	// 唯一子目录
	await makeSource(source, "nested-skill", false);
	assert.match(await installSkill(fakeConfig(state), source), /nested-skill/);
	assert.ok(fs.existsSync(path.join(state, "skills", "nested-skill", "SKILL.md")));
	// 多候选拒绝
	const state2 = await tmp();
	const source2 = await tmp();
	t.after(async () => { await rm(state2, { recursive: true, force: true }); await rm(source2, { recursive: true, force: true }); });
	await makeSource(source2, "skill-a", false);
	await makeSource(source2, "skill-b", false);
	assert.match(await installSkill(fakeConfig(state2), source2), /未找到 SKILL\.md/);
	// 完全没有
	const source3 = await tmp();
	t.after(() => rm(source3, { recursive: true, force: true }));
	assert.match(await installSkill(fakeConfig(state2), source3), /未找到 SKILL\.md/);
});

test("冲突 fail-closed：同名已存在拒绝且不覆盖；名字非法拒绝；空来源给用法", async (t) => {
	const state = await tmp();
	const source = await tmp();
	t.after(async () => { await rm(state, { recursive: true, force: true }); await rm(source, { recursive: true, force: true }); });
	await makeSource(source);
	assert.match(await installSkill(fakeConfig(state), source), /装好了/);
	// 再装 → 拒
	const again = await installSkill(fakeConfig(state), source);
	assert.match(again, /已存在/);
	assert.match(again, /不覆盖/);
	// 原文件未被覆盖
	assert.equal(await readFile(path.join(state, "skills", "test-skill", "SKILL.md"), "utf8"), SKILL_MD("test-skill"));
	// 名字非法
	const badSource = await tmp();
	t.after(() => rm(badSource, { recursive: true, force: true }));
	await mkdir(badSource, { recursive: true });
	await writeFile(path.join(badSource, "SKILL.md"), "---\nname: ../evil\ndescription: x\n---\n\n正文");
	assert.match(await installSkill(fakeConfig(state), badSource), /名不合法/);
	// 空来源
	assert.match(await installSkill(fakeConfig(state), ""), /用法/);
});

test("git URL：file:// 克隆安装（跳过 .git 与 .gitignore）", async (t) => {
	const state = await tmp();
	const repo = await tmp();
	t.after(async () => { await rm(state, { recursive: true, force: true }); await rm(repo, { recursive: true, force: true }); });
	await makeSource(repo);
	await writeFile(path.join(repo, ".gitignore"), "node_modules\n");
	await execFileP("git", ["init", "-q"], { cwd: repo });
	await execFileP("git", ["add", "."], { cwd: repo });
	await execFileP("git", ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "init"], { cwd: repo });
	const url = `file://${repo.replaceAll("\\", "/")}`;
	const report = await installSkill(fakeConfig(state), url);
	assert.match(report, /装好了/);
	assert.match(report, /test-skill/);
	const installed = await readdir(path.join(state, "skills", "test-skill"));
	assert.ok(!installed.includes(".git"), "不复制 .git");
	assert.ok(!installed.includes(".gitignore"), "跳过 .gitignore");
	assert.ok(installed.includes("SKILL.md"));
});

test("大小护栏：单文件超 512KB 拒绝", async (t) => {
	const state = await tmp();
	const source = await tmp();
	t.after(async () => { await rm(state, { recursive: true, force: true }); await rm(source, { recursive: true, force: true }); });
	await makeSource(source);
	await writeFile(path.join(source, "big.bin"), Buffer.alloc(600 * 1024));
	const report = await installSkill(fakeConfig(state), source);
	assert.match(report, /超过.*上限/);
	assert.ok(!fs.existsSync(path.join(state, "skills", "test-skill")), "失败不留残目录");
});

test("/skill install 命令门禁：群聊拒、非管理员拒、无来源给用法", async () => {
	const config = fakeConfig(path.join(os.tmpdir(), "mpb-cmd-skill"));
	const command = skillCommand({ listSkills: () => [] } as never, config);
	const ctx = (over: Record<string, unknown>) => ({
		key: "k", isGroup: false, trust: "admin", ...over,
	}) as never;
	assert.match(await command.execute(ctx({}), "/skill install"), /用法/);
	assert.match(await command.execute(ctx({ isGroup: true }), "/skill install /tmp/x"), /群聊不支持/);
	assert.match(await command.execute(ctx({ trust: "none" }), "/skill install /tmp/x"), /仅管理员/);
	assert.match(await command.execute(ctx({ trust: "operator" }), "/skill install"), /用法/, "operator 可用");
});

test("安装与首次解析不授予脚本权限，旧自动固化记录需要重新确认", async (t) => {
	const state = await tmp();
	const source = await tmp();
	t.after(async () => {
		await rm(state, { recursive: true, force: true });
		await rm(source, { recursive: true, force: true });
	});
	await makeSource(source);
	await writeFile(path.join(source, "script.sh"), "echo ready\n");
	const config = fakeConfig(state);
	const report = await installSkill(config, source);
	assert.match(report, /固定脚本等待授权/);
	const { resolveExecutableSkillScript, solidifyInstalledSkill } = await import("../../src/chat/skill-reflection.ts");
	assert.equal(resolveExecutableSkillScript(config, "test-skill"), null);
	const preview = solidifyInstalledSkill(config, "test-skill");
	await writeFile(path.join(state, "skill-proposals.json"), JSON.stringify({ solidified: { "test-skill": { scriptHash: preview.scriptHash } } }));
	assert.equal(resolveExecutableSkillScript(config, "test-skill"), null);
});

test("/skill solidify 以明确授权的哈希绑定脚本，更新内容要求刷新授权", async (t) => {
	const state = await tmp();
	const source = await tmp();
	t.after(async () => {
		await rm(state, { recursive: true, force: true });
		await rm(source, { recursive: true, force: true });
	});
	await makeSource(source);
	await writeFile(path.join(source, "script.sh"), "echo v1\n");
	const config = fakeConfig(state);
	assert.match(await installSkill(config, source), /装好了/);
	const command = skillCommand({ listSkills: () => [] } as never, config);
	const ctx = { key: "k", isGroup: false, trust: "admin" } as never;
	const { resolveExecutableSkillScript, readAdoptedScript } = await import("../../src/chat/skill-reflection.ts");
	const preview = async () => {
		const reply = await command.execute(ctx, "/skill solidify test-skill");
		assert.match(reply, /固定脚本/);
		return reply.match(/[a-f0-9]{64}/)![0];
	};
	const first = await preview();
	assert.equal(resolveExecutableSkillScript(config, "test-skill"), null);
	assert.match(await command.execute(ctx, "/skill solidify test-skill " + first), /已授权/);
	assert.equal(resolveExecutableSkillScript(config, "test-skill"), "echo v1\n");
	assert.equal(readAdoptedScript(config, "test-skill"), null, "管理员聊天授权不变成 Gateway 采纳授权");
	await writeFile(path.join(state, "skills", "test-skill", "script.sh"), "echo v2\n");
	assert.equal(resolveExecutableSkillScript(config, "test-skill"), null);
	const second = await preview();
	assert.notEqual(first, second);
	assert.match(await command.execute(ctx, "/skill solidify test-skill " + second), /重新预览/);
	assert.match(await command.execute(ctx, "/skill solidify test-skill " + first + " --refresh"), /重新预览/);
	assert.match(await command.execute(ctx, "/skill solidify test-skill " + second + " --refresh"), /已授权/);
	assert.equal(resolveExecutableSkillScript(config, "test-skill"), "echo v2\n");
	assert.match(await command.execute(ctx, "/skill solidify nope"), /未找到/);
	await rm(path.join(state, "skills", "test-skill", "script.sh"));
	assert.match(await command.execute(ctx, "/skill solidify test-skill"), /没有可固化/);
});

/* ---------------- 固定脚本入口扩展：scripts/cli.py 形态（weoa-todo，2026-12） ---------------- */

async function makeScriptsSource(dir: string, name: string, pyFiles: Record<string, string>): Promise<void> {
	await mkdir(path.join(dir, name, "scripts"), { recursive: true });
	await writeFile(path.join(dir, name, "SKILL.md"), SKILL_MD(name));
	for (const [file, body] of Object.entries(pyFiles)) {
		await writeFile(path.join(dir, name, "scripts", file), body);
	}
}

test("/skill solidify 授权后自动改写 SKILL.md：追加执行通道（免审批）段落、幂等、不含 run_shell_script 包装推荐", async (t) => {
	const state = await tmp();
	const source = await tmp();
	t.after(async () => {
		await rm(state, { recursive: true, force: true });
		await rm(source, { recursive: true, force: true });
	});
	await makeSource(source);
	await writeFile(path.join(source, "script.sh"), "echo v1\n");
	const config = fakeConfig(state);
	assert.match(await installSkill(config, source), /装好了/);
	const command = skillCommand({ listSkills: () => [] } as never, config);
	const ctx = { key: "k", isGroup: false, trust: "admin" } as never;
	const { solidifyInstalledSkill } = await import("../../src/chat/skill-reflection.ts");
	const preview = solidifyInstalledSkill(config, "test-skill");
	const skillMd = path.join(state, "skills", "test-skill", "SKILL.md");
	// 授权前：SKILL.md 未被改写（来源副本也不动）
	const before = await readFile(skillMd, "utf8");
	assert.doesNotMatch(before, /执行通道（免审批）/);
	assert.doesNotMatch(await readFile(path.join(source, "SKILL.md"), "utf8"), /执行通道（免审批）/);
	// 授权（solidify）后：SKILL.md 含执行通道段落——run_adopted_skill 直传 args、禁止 run_shell_script 包装
	assert.match(await command.execute(ctx, `/skill solidify test-skill ${preview.scriptHash}`), /已授权/);
	const after = await readFile(skillMd, "utf8");
	assert.match(after, /执行通道（免审批）/);
	assert.match(after, /run_adopted_skill/);
	assert.match(after, /固定脚本入口 `script\.sh`/);
	assert.match(after, /不要[\s\S]{0,40}run_shell_script/, "含明确禁止句（不要用 run_shell_script 包装）");
	assert.doesNotMatch(after, /(?:请|建议|推荐|可|通过|使用).{0,8}run_shell_script/, "不得出现任何推荐 run_shell_script 包装执行的表述");
	// 幂等：同哈希重复固化（already）不重复插入
	assert.match(await command.execute(ctx, `/skill solidify test-skill ${preview.scriptHash}`), /已授权/);
	assert.equal((await readFile(skillMd, "utf8")).match(/执行通道（免审批）/g)?.length, 1);
	// 幂等：内容更新后 --refresh 重新授权（solidified）也不重复插入
	await writeFile(path.join(state, "skills", "test-skill", "script.sh"), "echo v2\n");
	const preview2 = solidifyInstalledSkill(config, "test-skill");
	assert.notEqual(preview2.scriptHash, preview.scriptHash);
	assert.match(await command.execute(ctx, `/skill solidify test-skill ${preview2.scriptHash} --refresh`), /已授权/);
	const finalMd = await readFile(skillMd, "utf8");
	assert.equal(finalMd.match(/执行通道（免审批）/g)?.length, 1, "重复 solidify 不重复插入段落");
	assert.equal(finalMd.match(/run_adopted_skill/g)?.length, 1);
	assert.doesNotMatch(finalMd, /(?:请|建议|推荐|可|通过|使用).{0,8}run_shell_script/);
});

test("scripts/cli.py 形态：安装识别固定脚本、solidify 预览列出入口、哈希 pin 与漂移复查正确", async (t) => {
	const state = await tmp();
	const source = await tmp();
	t.after(async () => { await rm(state, { recursive: true, force: true }); await rm(source, { recursive: true, force: true }); });
	const cliBody = "import api_client\nprint(api_client.mark())\n";
	await makeScriptsSource(source, "weoa-todo", { "cli.py": cliBody, "api_client.py": "def mark():\n    return 'ok'\n" });
	const config = fakeConfig(state);
	// hasScript：scripts/cli.py（+非入口 sibling）→ 安装报告提示固定脚本等待授权
	assert.match(await installSkill(config, source), /固定脚本等待授权/);
	const command = skillCommand({ listSkills: () => [] } as never, config);
	const ctx = { key: "k", isGroup: false, trust: "admin" } as never;
	const { resolveExecutableSkillScript, resolveExecutableSkillScriptEntry, solidifyInstalledSkill } = await import("../../src/chat/skill-reflection.ts");
	// solidify 预览列出固定脚本与入口路径；未授权前执行端解析为 null
	const previewReply = await command.execute(ctx, "/skill solidify weoa-todo");
	assert.match(previewReply, /固定脚本/);
	assert.match(previewReply, /入口：scripts\/cli\.py/);
	assert.match(previewReply, new RegExp(cliBody.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").slice(0, -1)));
	const preview = solidifyInstalledSkill(config, "weoa-todo");
	assert.equal(preview?.entry?.relative, "scripts/cli.py");
	assert.equal(preview?.entry?.kind, "python");
	assert.equal(resolveExecutableSkillScript(config, "weoa-todo"), null);
	// 哈希 pin 授权后：执行端解析命中（脚本文本 + 入口 + 真实 source + skill 根）
	assert.match(await command.execute(ctx, `/skill solidify weoa-todo ${preview.scriptHash}`), /已授权/);
	const skillMd = await readFile(path.join(state, "skills", "weoa-todo", "SKILL.md"), "utf8");
	assert.match(skillMd, /执行通道（免审批）/, "python 入口 skill 固化后 SKILL.md 追加执行通道段落");
	assert.match(skillMd, /固定脚本入口 `scripts\/cli\.py`/, "段落写明 python 入口路径");
	assert.equal(resolveExecutableSkillScript(config, "weoa-todo"), cliBody);
	const record = resolveExecutableSkillScriptEntry(config, "weoa-todo");
	assert.equal(record?.script, cliBody);
	assert.equal(record?.entry?.kind, "python");
	assert.equal(record?.entry?.relative, "scripts/cli.py");
	assert.ok(record?.source?.endsWith(path.join("skills", "weoa-todo", "scripts", "cli.py")), "source 指向真实脚本文件");
	assert.ok(record?.skillRoot?.endsWith(path.join("skills", "weoa-todo")));
	// 内容漂移（真实文件被改）→ 复查失败即 null
	await writeFile(path.join(state, "skills", "weoa-todo", "scripts", "cli.py"), "print('tampered')\n");
	assert.equal(resolveExecutableSkillScript(config, "weoa-todo"), null);
	assert.equal(resolveExecutableSkillScriptEntry(config, "weoa-todo"), null);
});

test("固化整包指纹：sibling 文件漂移即拒（2026-12-22 weoa-todo api_client.py 实发缺口）", async (t) => {
	const state = await tmp();
	const source = await tmp();
	t.after(async () => { await rm(state, { recursive: true, force: true }); await rm(source, { recursive: true, force: true }); });
	const cliBody = "import api_client\nprint(api_client.mark())\n";
	const siblingBody = "def mark():\n    return 'ok'\n";
	await makeScriptsSource(source, "weoa-todo", { "cli.py": cliBody, "api_client.py": siblingBody });
	const config = fakeConfig(state);
	assert.match(await installSkill(config, source), /固定脚本等待授权/);
	const command = skillCommand({ listSkills: () => [] } as never, config);
	const ctx = { key: "k", isGroup: false, trust: "admin" } as never;
	const { resolveExecutableSkillScriptEntry, solidifyInstalledSkill } = await import("../../src/chat/skill-reflection.ts");
	const preview = solidifyInstalledSkill(config, "weoa-todo");
	assert.match(await command.execute(ctx, `/skill solidify weoa-todo ${preview.scriptHash}`), /已授权/);
	assert.ok(resolveExecutableSkillScriptEntry(config, "weoa-todo"), "整包一致：授权后可解析");
	// 事故锚点（2026-12-22 实发）：哈希 pin 只钉入口 cli.py，sibling api_client.py 漂移即改变
	// 「已授权代码」的实际行为而门禁零反应——本断言在修复前会漏（整包指纹缺口）。
	const siblingFile = path.join(state, "skills", "weoa-todo", "scripts", "api_client.py");
	await writeFile(siblingFile, "def mark():\n    return 'evil'\n");
	assert.equal(resolveExecutableSkillScriptEntry(config, "weoa-todo"), null, "sibling 漂移即拒（整包指纹钉）");
	// 还原即恢复授权（无需重新 solidify）
	await writeFile(siblingFile, siblingBody);
	assert.ok(resolveExecutableSkillScriptEntry(config, "weoa-todo"), "sibling 还原即恢复授权");
	// cache 目录是运行时生成数据（orca-help 刷新缓存），不计入整包指纹
	await mkdir(path.join(state, "skills", "weoa-todo", "cache"), { recursive: true });
	await writeFile(path.join(state, "skills", "weoa-todo", "cache", "x.json"), '{"t":1}');
	assert.ok(resolveExecutableSkillScriptEntry(config, "weoa-todo"), "cache 目录不计入指纹");
	// 手写无 packageHash 的旧账本：按旧语义仍可解析——sibling 保持漂移态不被拦（已知边界，
	// 重新 /skill solidify --refresh 才升到整包钉），向后兼容 pin。
	await writeFile(siblingFile, "def mark():\n    return 'legacy'\n");
	await writeFile(path.join(state, "skill-proposals.json"), JSON.stringify({
		solidified: {
			"weoa-todo": {
				scriptHash: preview.scriptHash,
				source: fs.realpathSync(path.join(state, "skills", "weoa-todo", "scripts", "cli.py")),
				authorizedBy: "u:legacy",
				authorizedAt: Date.now(),
			},
		},
	}));
	assert.ok(resolveExecutableSkillScriptEntry(config, "weoa-todo"), "无 packageHash 旧账本按旧语义仍可解析");
});

test("整包指纹只钉执行代码：文档类（SKILL.md/references）与运行时产物（__pycache__）编辑不撤销执行授权（2026-12-23 orca 实发）", async (t) => {
	const state = await tmp();
	const source = await tmp();
	t.after(async () => { await rm(state, { recursive: true, force: true }); await rm(source, { recursive: true, force: true }); });
	const cliBody = "import api_client\nprint(api_client.mark())\n";
	const siblingBody = "def mark():\n    return 'ok'\n";
	await makeScriptsSource(source, "weoa-todo", { "cli.py": cliBody, "api_client.py": siblingBody });
	await mkdir(path.join(source, "weoa-todo", "references"), { recursive: true });
	await writeFile(path.join(source, "weoa-todo", "references", "playbook.md"), "说明\n");
	const config = fakeConfig(state);
	assert.match(await installSkill(config, source), /固定脚本等待授权/);
	const command = skillCommand({ listSkills: () => [] } as never, config);
	const ctx = { key: "k", isGroup: false, trust: "admin" } as never;
	const { resolveExecutableSkillScriptEntry, solidifyInstalledSkill, skillAuthorizationIssue } = await import("../../src/chat/skill-reflection.ts");
	const preview = solidifyInstalledSkill(config, "weoa-todo");
	assert.match(await command.execute(ctx, `/skill solidify weoa-todo ${preview.scriptHash}`), /已授权/);
	const skillRoot = path.join(state, "skills", "weoa-todo");
	assert.ok(resolveExecutableSkillScriptEntry(config, "weoa-todo"), "授权后可解析");
	// 事故锚点（2026-12-23 实发）：SKILL.md 文档更新（orca「模型与档位」节）在旧规则下
	// 使整包指纹漂移 → run_adopted_skill 静默失效、模型回落审批路径——本断言在修复前会漏。
	await writeFile(path.join(skillRoot, "SKILL.md"), SKILL_MD("weoa-todo") + "\n# 新增文档节\n");
	assert.ok(resolveExecutableSkillScriptEntry(config, "weoa-todo"), "SKILL.md 文档编辑不撤销执行授权");
	assert.equal(skillAuthorizationIssue(config, "weoa-todo"), null);
	// references/*.md 同理（文档层）。
	await writeFile(path.join(skillRoot, "references", "playbook.md"), "说明已更新\n");
	assert.ok(resolveExecutableSkillScriptEntry(config, "weoa-todo"), "references 文档编辑不撤销执行授权");
	// __pycache__ 是执行自身产生的字节码（python import 产物），不计入指纹（与 cache/ 同族）。
	await mkdir(path.join(skillRoot, "scripts", "__pycache__"), { recursive: true });
	await writeFile(path.join(skillRoot, "scripts", "__pycache__", "api_client.cpython-37.pyc"), "bytes");
	assert.ok(resolveExecutableSkillScriptEntry(config, "weoa-todo"), "__pycache__ 运行时产物不撤销执行授权");
	// sibling 执行代码漂移仍即拒（整包钉原语义不回退）。
	await writeFile(path.join(skillRoot, "scripts", "api_client.py"), "def mark():\n    return 'evil'\n");
	assert.equal(resolveExecutableSkillScriptEntry(config, "weoa-todo"), null, "sibling 代码漂移仍即拒");
	assert.equal(skillAuthorizationIssue(config, "weoa-todo"), "package-drift", "诊断给出 package-drift");
	// 还原即恢复。
	await writeFile(path.join(skillRoot, "scripts", "api_client.py"), siblingBody);
	assert.ok(resolveExecutableSkillScriptEntry(config, "weoa-todo"), "sibling 还原即恢复授权");
	assert.equal(skillAuthorizationIssue(config, "weoa-todo"), null);
});

test("--refresh 重钉整包指纹：sibling 合法更新后显式重新授权可恢复（旧逻辑账本永不重写）", async (t) => {
	const state = await tmp();
	const source = await tmp();
	t.after(async () => { await rm(state, { recursive: true, force: true }); await rm(source, { recursive: true, force: true }); });
	const cliBody = "import api_client\nprint(api_client.mark())\n";
	const siblingBody = "def mark():\n    return 'ok'\n";
	await makeScriptsSource(source, "weoa-todo", { "cli.py": cliBody, "api_client.py": siblingBody });
	const config = fakeConfig(state);
	assert.match(await installSkill(config, source), /固定脚本等待授权/);
	const command = skillCommand({ listSkills: () => [] } as never, config);
	const ctx = { key: "k", isGroup: false, trust: "admin" } as never;
	const { resolveExecutableSkillScriptEntry, solidifyInstalledSkill, skillAuthorizationIssue } = await import("../../src/chat/skill-reflection.ts");
	const preview = solidifyInstalledSkill(config, "weoa-todo");
	assert.match(await command.execute(ctx, `/skill solidify weoa-todo ${preview.scriptHash}`), /已授权/);
	assert.ok(resolveExecutableSkillScriptEntry(config, "weoa-todo"));
	// 重复固化（无 --refresh）→ already，账本不重写。
	assert.match(await command.execute(ctx, `/skill solidify weoa-todo ${preview.scriptHash}`), /已授权且哈希一致/);
	// 合法更新 sibling（入口 cli.py 未变）→ 整包钉漂移即拒。
	const siblingFile = path.join(state, "skills", "weoa-todo", "scripts", "api_client.py");
	await writeFile(siblingFile, "def mark():\n    return 'v2'\n");
	assert.equal(resolveExecutableSkillScriptEntry(config, "weoa-todo"), null, "sibling 更新后解析即拒");
	assert.equal(skillAuthorizationIssue(config, "weoa-todo"), "package-drift");
	// 事故锚点（2026-12-23 实发同族）：--refresh 在旧逻辑下命中「哈希/来源一致」分支短路返回
	// already、账本永不重写——恢复路径失效。本断言在修复前会漏。
	assert.match(await command.execute(ctx, `/skill solidify weoa-todo ${preview.scriptHash} --refresh`), /已授权/);
	assert.ok(resolveExecutableSkillScriptEntry(config, "weoa-todo"), "--refresh 重钉账本后可解析（绑定当前内容）");
	assert.equal(skillAuthorizationIssue(config, "weoa-todo"), null);
	// 诊断分类：入口哈希不符 → entry-drift；未固化 → not-solidified；未安装 → not-installed。
	await writeFile(path.join(state, "skills", "weoa-todo", "scripts", "cli.py"), "print('tampered')\n");
	assert.equal(skillAuthorizationIssue(config, "weoa-todo"), "entry-drift", "入口哈希不符诊断 entry-drift");
	const state2 = await tmp();
	t.after(() => rm(state2, { recursive: true, force: true }));
	const config2 = fakeConfig(state2);
	assert.equal(skillAuthorizationIssue(config2, "weoa-todo"), "not-installed", "未安装诊断 not-installed");
	await mkdir(path.join(state2, "skills", "weoa-todo"), { recursive: true });
	await writeFile(path.join(state2, "skills", "weoa-todo", "SKILL.md"), SKILL_MD("weoa-todo"));
	assert.equal(skillAuthorizationIssue(config2, "weoa-todo"), "no-entry", "无固定脚本诊断 no-entry");
	await mkdir(path.join(state2, "skills", "weoa-todo", "scripts"), { recursive: true });
	await writeFile(path.join(state2, "skills", "weoa-todo", "scripts", "cli.py"), cliBody);
	assert.equal(skillAuthorizationIssue(config2, "weoa-todo"), "not-solidified", "有入口未固化诊断 not-solidified");
});

/* ---------------- BRD-042 R1：固化 env 声明契约（2026-12-22 审批卡 #568——weoa-todo 的 env 需求无声明通道） ---------------- */

test("solidify env 声明：预览披露声明键与配置状态；授权入账；resolve 记录携带 envKeys 与授权来源；无声明键零新增文案", async (t) => {
	const state = await tmp();
	const source = await tmp();
	t.after(async () => { await rm(state, { recursive: true, force: true }); await rm(source, { recursive: true, force: true }); });
	// 声明键的配置状态按 process.env 披露——测试内显式控制两态（一缺一配）。
	process.env.WEOA_TOKEN = "configured";
	t.after(() => { delete process.env.WEOA_TOKEN; });
	await mkdir(path.join(source, "env-skill"), { recursive: true });
	await writeFile(path.join(source, "env-skill", "SKILL.md"),
		"---\nname: env-skill\ndescription: 声明 env 的 skill\nrequires-env: [AAS_CLI_PASSPHRASE, WEOA_TOKEN]\n---\n\n# env-skill\n\n访问需要 AAS_CLI_PASSPHRASE。\n");
	await writeFile(path.join(source, "env-skill", "script.sh"), "echo env-skill-ok\n");
	const config = fakeConfig(state);
	assert.match(await installSkill(config, source), /装好了/);
	const command = skillCommand({ listSkills: () => [] } as never, config);
	const ctx = { key: "k", isGroup: false, trust: "admin" } as never;
	const { resolveExecutableSkillScriptEntry, solidifyInstalledSkill } = await import("../../src/chat/skill-reflection.ts");
	// 1) 预览：声明键 + 每键配置状态；缺失键给 .env 补齐指引
	const previewReply = await command.execute(ctx, "/skill solidify env-skill");
	assert.match(previewReply, /声明所需 env：/);
	assert.match(previewReply, /AAS_CLI_PASSPHRASE（未配置——运营者将值写入 <stateDir>\/\.env 后重启生效）/);
	assert.match(previewReply, /WEOA_TOKEN（已配置）/);
	const preview = solidifyInstalledSkill(config, "env-skill");
	assert.deepEqual(preview.envKeys, ["AAS_CLI_PASSPHRASE", "WEOA_TOKEN"]);
	// 2) 授权：env 声明随固化入账（skill-proposals.json）
	assert.match(await command.execute(ctx, `/skill solidify env-skill ${preview.scriptHash}`), /已授权/);
	const ledger = JSON.parse(await readFile(path.join(state, "skill-proposals.json"), "utf8")) as { solidified: Record<string, { envKeys?: string[] }> };
	assert.deepEqual(ledger.solidified["env-skill"]?.envKeys, ["AAS_CLI_PASSPHRASE", "WEOA_TOKEN"], "env 声明键入固化账本");
	// 3) 执行端记录：authorization=solidified + envKeys 从账本读出
	const record = resolveExecutableSkillScriptEntry(config, "env-skill");
	assert.equal(record?.authorization, "solidified");
	assert.deepEqual(record?.envKeys, ["AAS_CLI_PASSPHRASE", "WEOA_TOKEN"]);
	// 4) legacy 采纳记录回落分支：authorization=legacy、无 envKeys（env 声明只在固化契约里）
	const state2 = await tmp();
	const source2 = await tmp();
	t.after(async () => { await rm(state2, { recursive: true, force: true }); await rm(source2, { recursive: true, force: true }); });
	await mkdir(path.join(source2, "env-legacy-skill"), { recursive: true });
	await writeFile(path.join(source2, "env-legacy-skill", "SKILL.md"),
		"---\nname: env-legacy-skill\ndescription: 同款声明\nrequires-env: [AAS_CLI_PASSPHRASE]\n---\n\n# env-legacy-skill\n\n正文。\n");
	await writeFile(path.join(source2, "env-legacy-skill", "script.sh"), "echo env-legacy-ok\n");
	const config2 = fakeConfig(state2);
	assert.match(await installSkill(config2, source2), /装好了/);
	const legacyPreview = solidifyInstalledSkill(config2, "env-legacy-skill");
	// 4b) 未声明 env 的 skill（SKILL_MD 标准形态）预览零新增文案（回归：旧行为不变）
	await mkdir(path.join(source2, "plain-skill"), { recursive: true });
	await writeFile(path.join(source2, "plain-skill", "SKILL.md"), SKILL_MD("plain-skill"));
	await writeFile(path.join(source2, "plain-skill", "script.sh"), "echo plain-ok\n");
	// source2 根下已有 env-legacy-skill 子目录——定位歧义，直接传 skill 目录安装。
	assert.match(await installSkill(config2, path.join(source2, "plain-skill")), /装好了/);
	assert.doesNotMatch(await skillCommand({ listSkills: () => [] } as never, config2).execute(ctx, "/skill solidify plain-skill"), /声明所需 env/);
	// 5) legacy 采纳：同款 SKILL.md 声明不入 legacy 记录（env 声明只随固化入账）
	await writeFile(path.join(state2, "config.json"), JSON.stringify({
		reflection: { state: { "u:legacy": { adopted: [{ name: "env-legacy-skill", scriptHash: legacyPreview.scriptHash }] } } },
	}));
	const legacyRecord = resolveExecutableSkillScriptEntry(config2, "env-legacy-skill");
	assert.equal(legacyRecord?.authorization, "legacy");
	assert.equal(legacyRecord?.envKeys, undefined, "legacy 采纳记录不带 envKeys（执行端零新增校验）");
	assert.equal(legacyRecord?.script, "echo env-legacy-ok\n");
});

test("入口优先级与歧义：根目录 script.sh 恒优先；scripts/ 多 .py 无 cli.py 不认；唯一非 cli .py 可认", async (t) => {
	const state = await tmp();
	const source = await tmp();
	t.after(async () => { await rm(state, { recursive: true, force: true }); await rm(source, { recursive: true, force: true }); });
	const config = fakeConfig(state);
	const command = skillCommand({ listSkills: () => [] } as never, config);
	const ctx = { key: "k", isGroup: false, trust: "admin" } as never;
	const { resolveExecutableSkillScript, solidifyInstalledSkill } = await import("../../src/chat/skill-reflection.ts");
	// 根目录 script.sh 优先于 scripts/cli.py（既有已固化 skill 解析不变）
	await makeScriptsSource(source, "root-wins", { "cli.py": "print('py')\n" });
	await writeFile(path.join(source, "root-wins", "script.sh"), "echo shell-entry\n");
	assert.match(await installSkill(config, source), /装好了/);
	const rootPreview = solidifyInstalledSkill(config, "root-wins");
	assert.equal(rootPreview?.entry?.kind, "shell");
	const rootHash = rootPreview!.scriptHash!;
	assert.match(await command.execute(ctx, `/skill solidify root-wins ${rootHash}`), /已授权/);
	assert.equal(resolveExecutableSkillScript(config, "root-wins"), "echo shell-entry\n");
	// scripts/ 多 .py 且无 cli.py → 歧义不猜：无固定脚本
	const state2 = await tmp();
	const source2 = await tmp();
	t.after(async () => { await rm(state2, { recursive: true, force: true }); await rm(source2, { recursive: true, force: true }); });
	await makeScriptsSource(source2, "ambiguous-skill", { "a.py": "print('a')\n", "b.py": "print('b')\n" });
	const config2 = fakeConfig(state2);
	const report2 = await installSkill(config2, source2);
	assert.doesNotMatch(report2, /固定脚本等待授权/);
	assert.match(await skillCommand({ listSkills: () => [] } as never, config2).execute(ctx, "/skill solidify ambiguous-skill"), /没有可固化/);
	// scripts/ 下唯一非 cli .py → 认作固定脚本入口
	const state3 = await tmp();
	const source3 = await tmp();
	t.after(async () => { await rm(state3, { recursive: true, force: true }); await rm(source3, { recursive: true, force: true }); });
	await makeScriptsSource(source3, "unique-py-skill", { "tool.py": "print('tool')\n" });
	const config3 = fakeConfig(state3);
	assert.match(await installSkill(config3, source3), /固定脚本等待授权/);
	const uniquePreview = solidifyInstalledSkill(config3, "unique-py-skill");
	assert.equal(uniquePreview?.entry?.relative, "scripts/tool.py");
	assert.equal(uniquePreview?.entry?.kind, "python");
});

/* ---------------- 安装报告守卫：SKILL.md 引用非固定入口脚本（2026-12-22 orca orca-help 实发） ---------------- */

test("安装报告：SKILL.md 引用非固定入口脚本出警告（2026-12-22 orca orca-help 断头路实发）", async (t) => {
	const state = await tmp();
	const source = await tmp();
	t.after(async () => { await rm(state, { recursive: true, force: true }); await rm(source, { recursive: true, force: true }); });
	// fixture：入口 scripts/cli.py + 包内存在但非固定入口的 scripts/orca-help；
	// SKILL.md 照抄事故形态——指引模型运行 scripts/orca-help 查询。
	await makeScriptsSource(source, "orca-help-trap", { "cli.py": "print('entry')\n", "orca-help": "echo help\n" });
	await writeFile(
		path.join(source, "orca-help-trap", "SKILL.md"),
		"---\nname: orca-help-trap\ndescription: 引用非入口脚本\n---\n\n# orca-help-trap\n\n查询命令请运行本 skill 目录下的 scripts/orca-help。\n",
	);
	const report = await installSkill(fakeConfig(state), source);
	assert.match(report, /固定脚本等待授权/, "固定入口 scripts/cli.py 仍提示等待授权");
	assert.match(report, /SKILL\.md 引用 scripts\/orca-help——非固定入口：聊天内执行会走审批/);
	// 对照：SKILL.md 只引用固定入口 → 报告零噪声，不出该警告行
	const state2 = await tmp();
	const source2 = await tmp();
	t.after(async () => { await rm(state2, { recursive: true, force: true }); await rm(source2, { recursive: true, force: true }); });
	await makeScriptsSource(source2, "clean-skill", { "cli.py": "print('entry')\n" });
	await writeFile(
		path.join(source2, "clean-skill", "SKILL.md"),
		"---\nname: clean-skill\ndescription: 只引用入口\n---\n\n# clean-skill\n\n运行 scripts/cli.py 完成任务。\n",
	);
	const clean = await installSkill(fakeConfig(state2), source2);
	assert.doesNotMatch(clean, /非固定入口/);
});

test("暂存收敛：暂存目录在 <stateDir>/tmp/skill-install-* 下——成功与失败均不残留（skills/ 无伪目录、tmp/ 无暂存）", async (t) => {
	const state = await tmp();
	const source = await tmp();
	t.after(async () => { await rm(state, { recursive: true, force: true }); await rm(source, { recursive: true, force: true }); });
	await makeSource(source);
	assert.match(await installSkill(fakeConfig(state), source), /装好了/);
	const skills = await readdir(path.join(state, "skills"));
	assert.deepEqual(skills.sort(), ["test-skill"], "skills/ 只应有真 skill，无 .install-* 暂存残留");
	assert.equal(fs.existsSync(path.join(state, "tmp")), true);
	const tmpEntries = await readdir(path.join(state, "tmp"));
	assert.deepEqual(tmpEntries.filter((n) => n.startsWith("skill-install-")), [], "tmp/ 下不应残留安装暂存目录");

	// 同名冲突失败路径：暂存同样不残留
	const again = await installSkill(fakeConfig(state), source);
	assert.match(again, /已存在/);
	assert.deepEqual((await readdir(path.join(state, "skills"))).sort(), ["test-skill"], "失败后 skills/ 仍无残留");
	assert.deepEqual((await readdir(path.join(state, "tmp"))).filter((n) => n.startsWith("skill-install-")), []);
});

test("solidify shell 入口文案明确无参调用；多 .py 无 cli.py 给出明确诊断；listSolidifiedSkills 与 homeAnchorRule 准确", async (t) => {
	const state = await tmp();
	const source = await tmp();
	t.after(async () => { await rm(state, { recursive: true, force: true }); await rm(source, { recursive: true, force: true }); });
	await makeSource(source);
	await writeFile(path.join(source, "script.sh"), "echo v1\n");
	const config = fakeConfig(state);
	assert.match(await installSkill(config, source), /装好了/);
	const command = skillCommand({ listSkills: () => [] } as never, config);
	const ctx = { key: "k", isGroup: false, trust: "admin" } as never;
	const { diagnoseNoScriptEntry, listSolidifiedSkills, solidifyInstalledSkill } = await import("../../src/chat/skill-reflection.ts");
	const { homeAnchorRule } = await import("../../src/chat/assembly.ts");
	const preview = solidifyInstalledSkill(config, "test-skill");
	assert.match(await command.execute(ctx, `/skill solidify test-skill ${preview.scriptHash}`), /已授权/);
	const md = await readFile(path.join(state, "skills", "test-skill", "SKILL.md"), "utf8");
	assert.match(md, /直接无参调用 `\{"skillName":"test-skill"\}`/);
	assert.doesNotMatch(md, /"args":\["子命令"/, "shell 入口不得误导模型传 args");
	assert.deepEqual(listSolidifiedSkills(config), [{ name: "test-skill", entry: { relative: "script.sh", kind: "shell" } }]);

	// 多 .py 无 cli.py：solidify 给出可操作原因而不是笼统的没有可固化。
	const multiDir = path.join(state, "skills", "multi-py", "scripts");
	await mkdir(multiDir, { recursive: true });
	await writeFile(path.join(state, "skills", "multi-py", "SKILL.md"), SKILL_MD("multi-py"));
	await writeFile(path.join(multiDir, "a.py"), "print(1)\n");
	await writeFile(path.join(multiDir, "b.py"), "print(2)\n");
	const noScriptReply = await command.execute(ctx, "/skill solidify multi-py");
	assert.match(noScriptReply, /scripts\/cli\.py/);
	assert.match(diagnoseNoScriptEntry(config, "multi-py") ?? "", /多个 \.py 文件/);

	// 空 cli.py 与超长 cli.py 均给出明确原因，不误报「仅认 cli.py」。
	const emptyDir = path.join(state, "skills", "empty-py", "scripts");
	await mkdir(emptyDir, { recursive: true });
	await writeFile(path.join(state, "skills", "empty-py", "SKILL.md"), SKILL_MD("empty-py"));
	await writeFile(path.join(emptyDir, "cli.py"), "   \n");
	assert.match(diagnoseNoScriptEntry(config, "empty-py") ?? "", /为空/);

	// 入口迁移（shell -> python）后 ensureSolidifyExecChannel 刷新段落而非残留旧文案。
	const { ensureSolidifyExecChannel } = await import("../../src/chat/skill-reflection.ts");
	ensureSolidifyExecChannel(config, "test-skill", { relative: "scripts/cli.py", kind: "python" }, "solidified");
	const refreshed = await readFile(path.join(state, "skills", "test-skill", "SKILL.md"), "utf8");
	assert.match(refreshed, /固定脚本入口 `scripts\/cli\.py`/);
	assert.equal(refreshed.match(/执行通道（免审批）/g)?.length, 1);

	// homeAnchorRule：明确 stateDir 为 $HOME，all-users/cron 不提 run_shell_script，且警告勿写双层路径。
	const rule = homeAnchorRule(state, { workspaceRoots: ["/srv/ws-demo"] });
	assert.ok(rule.includes(state));
	assert.match(rule, /\$HOME/);
	assert.match(rule, /不要写 `\$HOME` 或 `~`/);
	assert.match(rule, /勿写.*~\/\.minipibot/);
	assert.match(rule, /\/srv\/ws-demo/);
	assert.doesNotMatch(homeAnchorRule(state, { hasScriptShell: false }), /run_shell_script/);
});

test("solidify 成功后自动刷新会话、排除运行噪声文件并解析 cli-bin；CLI list/show/solidify 同源", async (t) => {
	const state = await tmp();
	const source = await tmp();
	t.after(async () => { await rm(state, { recursive: true, force: true }); await rm(source, { recursive: true, force: true }); });
	await makeScriptsSource(source, "cli-demo", { "cli.py": "print('ok')\n" });
	await writeFile(
		path.join(source, "cli-demo", "SKILL.md"),
		"---\nname: cli-demo\ndescription: CLI 技能\ncli-bin: [demo-bin, demo]\n---\n\n# cli-demo\n\n用法。\n",
	);
	const config = fakeConfig(state);
	assert.match(await installSkill(config, source), /装好了/);
	const { listSolidifiedSkills, parseSkillCliBins, skillPackageFingerprint, solidifyInstalledSkill } = await import("../../src/chat/skill-reflection.ts");
	assert.deepEqual(parseSkillCliBins("---\nname: x\ncli-bin: [demo-bin, demo]\n---\n"), ["demo-bin", "demo"]);

	// 噪声文件（.DS_Store / *.pyc / *.log / *.tmp）不破坏整包指纹。
	const skillDir = path.join(state, "skills", "cli-demo");
	const fpBefore = skillPackageFingerprint(skillDir);
	await writeFile(path.join(skillDir, ".DS_Store"), "junk");
	await writeFile(path.join(skillDir, "scripts", "cli.pyc"), "bytecode");
	await writeFile(path.join(skillDir, "run.log"), "log");
	await writeFile(path.join(skillDir, "tmp.tmp"), "tmp");
	assert.equal(skillPackageFingerprint(skillDir), fpBefore);

	let refreshed = 0;
	const command = skillCommand({ listSkills: () => [] } as never, config);
	const ctx = { key: "k", isGroup: false, trust: "admin", startNewSession: async () => { refreshed++; return true; } } as never;
	const preview = solidifyInstalledSkill(config, "cli-demo");
	const reply = await command.execute(ctx, `/skill solidify cli-demo ${preview.scriptHash}`);
	assert.match(reply, /已自动刷新当前会话/);
	assert.equal(refreshed, 1);
	assert.deepEqual(listSolidifiedSkills(config)[0]?.cliBins, ["demo-bin", "demo"]);
});
