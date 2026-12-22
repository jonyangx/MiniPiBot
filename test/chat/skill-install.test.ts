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
