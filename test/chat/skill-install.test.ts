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

test("安装自动固化：skill 自带 script.sh → 哈希登记、免审批可执行；无 script.sh 则仅提示流程", async (t) => {
	const state = await tmp();
	const source = await tmp();
	const source2 = await tmp();
	t.after(async () => {
		await rm(state, { recursive: true, force: true });
		await rm(source, { recursive: true, force: true });
		await rm(source2, { recursive: true, force: true });
	});
	await makeSource(source);
	await writeFile(path.join(source, "script.sh"), "echo installed-autosolid-ok\n");
	const config = fakeConfig(state);
	const report = await installSkill(config, source);
	assert.match(report, /已自动固化/);
	assert.match(report, /内容漂移即拒/);
	// 登记在 skill-proposals.json 的 solidified 表，readAdoptedScript 可直接读回（免审批执行前提）
	const doc = JSON.parse(await readFile(path.join(state, "skill-proposals.json"), "utf8")) as { solidified?: Record<string, { scriptHash?: string }> };
	assert.match(doc.solidified?.["test-skill"]?.scriptHash ?? "", /^[0-9a-f]{64}$/);
	const { readAdoptedScript } = await import("../../src/chat/skill-reflection.ts");
	assert.equal(readAdoptedScript(config, "test-skill"), "echo installed-autosolid-ok\n");
	// 无 script.sh 的 skill：不登记、无执行面
	await makeSource(source2, "plain-skill");
	const plainReport = await installSkill(config, source2);
	assert.doesNotMatch(plainReport, /已自动固化/);
	assert.match(plainReport, /没有固定脚本执行面/);
	assert.equal(readAdoptedScript(config, "plain-skill"), null);
});

test("/skill solidify：未登记按需登记；漂移拒绝覆盖；--refresh 显式更新；无脚本给说明", async (t) => {
	const state = await tmp();
	const source = await tmp();
	t.after(async () => {
		await rm(state, { recursive: true, force: true });
		await rm(source, { recursive: true, force: true });
	});
	await makeSource(source);
	await writeFile(path.join(source, "script.sh"), "echo v1\n");
	const config = fakeConfig(state);
	const command = skillCommand({ listSkills: () => [] } as never, config);
	const ctx = { key: "k", isGroup: false, trust: "admin" } as never;
	// 直接放置（模拟用户手动放入 skills/ 而未走 /skill install）
	await mkdir(path.join(state, "skills", "test-skill"), { recursive: true });
	await writeFile(path.join(state, "skills", "test-skill", "SKILL.md"), SKILL_MD("test-skill"));
	await writeFile(path.join(state, "skills", "test-skill", "script.sh"), "echo v1\n");
	const { readAdoptedScript } = await import("../../src/chat/skill-reflection.ts");
	assert.equal(readAdoptedScript(config, "test-skill"), null, "未固化前不可免审批执行");
	assert.match(await command.execute(ctx, "/skill solidify test-skill"), /已固化/);
	assert.equal(readAdoptedScript(config, "test-skill"), "echo v1\n");
	assert.match(await command.execute(ctx, "/skill solidify test-skill"), /已固化且哈希一致/);
	// 篡改 script.sh：漂移 → 拒绝执行，且 solidify 不自动覆盖
	await writeFile(path.join(state, "skills", "test-skill", "script.sh"), "echo v2\n");
	assert.equal(readAdoptedScript(config, "test-skill"), null, "漂移被拒");
	assert.match(await command.execute(ctx, "/skill solidify test-skill"), /哈希不一致/);
	assert.equal(readAdoptedScript(config, "test-skill"), null, "未 refresh 不改登记");
	// --refresh 显式更新登记后恢复可执行
	assert.match(await command.execute(ctx, "/skill solidify test-skill --refresh"), /已固化/);
	assert.equal(readAdoptedScript(config, "test-skill"), "echo v2\n");
	// 缺失 skill / 无脚本
	assert.match(await command.execute(ctx, "/skill solidify nope"), /未找到/);
	await rm(path.join(state, "skills", "test-skill", "script.sh"));
	assert.match(await command.execute(ctx, "/skill solidify test-skill"), /没有 script\.sh/);
});
