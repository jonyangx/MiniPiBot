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
