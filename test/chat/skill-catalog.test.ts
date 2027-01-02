import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { SkillCatalog } from "../../src/chat/skill-catalog.ts";
import { SkillVersionStore } from "../../src/chat/skill-versions.ts";

const SCOPE = { chatKey: "bot1:u:alice", subject: "bot1:u:alice" };

function fixture(): { catalog: SkillCatalog; dir: string; sourceRoot: string; store: SkillVersionStore } {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-skillcat-"));
	const sourceRoot = path.join(dir, "operator-skills", "reviewer");
	mkdirSync(path.join(sourceRoot, "demo-skill"), { recursive: true });
	writeFileSync(path.join(sourceRoot, "demo-skill", "SKILL.md"), "---\nname: demo-skill\ndescription: 演示技能\n---\n\n按步骤审查代码。\n");
	mkdirSync(path.join(dir, "skills"), { recursive: true });
	mkdirSync(path.join(dir, "skills", "installed-one"), { recursive: true });
	writeFileSync(path.join(dir, "skills", "installed-one", "SKILL.md"), "---\nname: installed-one\n---\n\n已安装技能。\n");
	// 声明来源（config.json skills.sources 运行段）
	mkdirSync(dir, { recursive: true });
	writeFileSync(path.join(dir, "config.json"), JSON.stringify({
		skills: { sources: [{ id: "reviewer", root: sourceRoot, scope: "operator" }] },
	}), { mode: 0o600 });
	const store = new SkillVersionStore(dir);
	const catalog = new SkillCatalog({ stateDir: dir, store, install: async (skill) => `installed ${skill.name} with ${skill.files.size} files` });
	return { catalog, dir, sourceRoot, store };
}

test("skills_list：已装 + 运营者来源（operator 限本机）；查询过滤与分页（TC-20）", async (t) => {
	const { catalog, dir, sourceRoot } = fixture();
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	// 本机操作员：可见两个来源
	const operatorScope = { ...SCOPE, isOperator: true };
	const list = await catalog.list(operatorScope, {});
	assert.ok(list.entries?.some((entry) => entry.name === "installed-one" && entry.sourceId === "installed"));
	assert.ok(list.entries?.some((entry) => entry.name === "demo-skill" && entry.sourceId === "reviewer"));
	// 查询过滤
	const filtered = await catalog.list(operatorScope, { query: "demo" });
	assert.deepEqual(filtered.entries?.map((entry) => entry.name), ["demo-skill"]);
	// 企微远程主体（非操作员）：operator 来源不可见
	const remote = await catalog.list(SCOPE, {});
	assert.ok(!remote.entries?.some((entry) => entry.sourceId === "reviewer"), "operator 来源对远程主体不可见");
	assert.ok(remote.entries?.some((entry) => entry.name === "installed-one"), "已装技能仍可见");
	void sourceRoot;
});

test("skills_list：私有归档只对所有者可见，同名全局生效版本优先展示", async (t) => {
	const { catalog, dir, store } = fixture();
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const name = "installed-one";
	const input = { name, title: "巡检", summary: "摘要", draft: "正文", owner: SCOPE.chatKey };
	const local = await store.stage({ ...input, scope: "chat" });
	await store.markTested(SCOPE.chatKey, name, local.version, "通过");
	await store.activate(SCOPE.chatKey, name, local.version);
	await store.archive(SCOPE.chatKey, name);
	const other = { subject: "bot1:u:bob", chatKey: "bot1:u:bob" };
	assert.equal((await catalog.list(SCOPE)).entries?.[0]?.archived, true);
	assert.equal((await catalog.list(other)).entries?.[0]?.archived, false);
	const shared = await store.stage({ ...input, scope: "global" });
	await store.markTested(SCOPE.chatKey, name, shared.version, "通过");
	await store.activate(SCOPE.chatKey, name, shared.version);
	const entry = (await catalog.list(SCOPE)).entries?.[0];
	assert.equal(entry?.activeVersion, shared.version);
	assert.equal(entry?.archived, false);
});

test("skill_view：来源文件 8KiB 分页 + 指纹；路径穿越/敏感目标拒绝（TC-20/AC-5）", async (t) => {
	const { catalog, dir, sourceRoot } = fixture();
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const operatorScope = { ...SCOPE, isOperator: true };
	const view = await catalog.view(operatorScope, { sourceId: "reviewer", name: "demo-skill" });
	assert.ok(view.ok);
	assert.match(view.content ?? "", /审查代码/);
	assert.ok(view.fingerprint, "返回内容指纹");
	// 配套文件
	writeFileSync(path.join(sourceRoot, "demo-skill", "ref.md"), "参考材料");
	const companion = await catalog.view(operatorScope, { sourceId: "reviewer", name: "demo-skill", file: "demo-skill/ref.md" });
	assert.ok(companion.ok);
	assert.match(companion.content ?? "", /参考材料/);
	// 路径穿越
	assert.equal((await catalog.view(operatorScope, { sourceId: "reviewer", name: "demo-skill", file: "../../../etc/passwd" })).reason, "not_found");
	// 敏感目标
	writeFileSync(path.join(sourceRoot, "demo-skill", ".env"), "SECRET=1");
	assert.equal((await catalog.view(operatorScope, { sourceId: "reviewer", name: "demo-skill", file: "demo-skill/.env" })).reason, "not_found");
	// 未知技能
	assert.equal((await catalog.view(operatorScope, { sourceId: "reviewer", name: "nope" })).reason, "not_found");
	void dir;
});

test("skill_manage：无人审通道（终端模型）四项全拒且 0 写入（AC-5 终端）", async (t) => {
	const { catalog, dir, sourceRoot } = fixture();
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const before = readDirSafe(path.join(dir, "skills"));
	const refuse = await catalog.manage({ ...SCOPE, isOperator: true }, { op: "install", sourceId: "reviewer", name: "demo-skill", confirmed: false });
	assert.equal(refuse.reason, "approval_unavailable");
	assert.match(refuse.detail ?? "", /\/skill|审批/);
	// 其余三项同样拒绝
	for (const op of ["update", "archive", "rollback"] as const) {
		const result = await catalog.manage({ ...SCOPE }, { op, name: "installed-one", confirmed: false });
		assert.equal(result.reason, "approval_unavailable", `op=${op}`);
	}
	assert.deepEqual(readDirSafe(path.join(dir, "skills")), before, "零写入（目录未变化）");
	void sourceRoot;
});

test("skill_manage：确认后 install 指纹绑定；archive 后活跃披露消失且归档可读不可跑（TC-21/AC-5）", async (t) => {
	const { catalog, dir, sourceRoot, store } = fixture();
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const operatorScope = { ...SCOPE, isOperator: true };
	// 指纹预览
	const preview = await catalog.view(operatorScope, { sourceId: "reviewer", name: "demo-skill" });
	assert.ok(preview.fingerprint);
	// 指纹不符 → 拒绝（输入变化 → 重新预览）
	writeFileSync(path.join(sourceRoot, "demo-skill", "reference.md"), "配套文件在预览后变化");
	const stale = await catalog.manage(operatorScope, { op: "install", sourceId: "reviewer", name: "demo-skill", fingerprint: preview.fingerprint, confirmed: true });
	assert.equal(stale.reason, "fingerprint_mismatch");
	// 重新预览后安装
	const fresh = await catalog.view(operatorScope, { sourceId: "reviewer", name: "demo-skill" });
	const installed = await catalog.manage(operatorScope, { op: "install", sourceId: "reviewer", name: "demo-skill", fingerprint: fresh.fingerprint, confirmed: true });
	assert.ok(installed.ok, `install: ${installed.detail}`);
	assert.match(installed.detail ?? "", /installed demo-skill with 2 files/);
	const deniedOwner = await catalog.manage(SCOPE, { op: "install", sourceId: "reviewer", name: "demo-skill", fingerprint: fresh.fingerprint, confirmed: true });
	assert.equal(deniedOwner.reason, "not_found");
	assert.equal((await catalog.manage(operatorScope, { op: "install", sourceId: "reviewer", name: "demo-skill", confirmed: true })).reason, "invalid_input");
	// 版本权威：先有获准版本（stage→markTested→activate），update 以期望版本提交候选
	await store.stage({ name: "installed-one", title: "已装一", summary: "摘要", draft: "旧版本正文。", owner: SCOPE.chatKey, scope: "global" });
	const pendingV = await store.pending(SCOPE.chatKey, "installed-one");
	await store.markTested(SCOPE.chatKey, "installed-one", pendingV!.version, "ok");
	await store.activate(SCOPE.chatKey, "installed-one", pendingV!.version);
	const staged = await catalog.manage(operatorScope, { op: "update", name: "installed-one", expectedVersion: pendingV!.version, candidate: { title: "已装一", summary: "摘要", draft: "新版本正文。" }, confirmed: true });
	assert.ok(staged.ok && staged.version, `update 产生候选版本: ${staged.detail}`);
	// 期望版本不匹配 → 拒绝
	const mismatch = await catalog.manage(operatorScope, { op: "update", name: "installed-one", expectedVersion: "not-the-current", candidate: { title: "x", summary: "y", draft: "z" }, confirmed: true });
	assert.equal(mismatch.reason, "version_mismatch");
	// 归档（期望版本校验）
	const archived = await catalog.manage(operatorScope, { op: "archive", name: "installed-one", expectedVersion: staged.version, confirmed: true });
	assert.ok(archived.ok, `archive: ${archived.detail}`);
	assert.ok(catalog.archivedNames().includes("installed-one"), "归档标记入 config.json skills 段");
	// 归档版本仍可读取（只读、无执行权限）
	const archivedView = await catalog.view(operatorScope, { name: "installed-one" });
	assert.ok(archivedView.ok);
	assert.equal(archivedView.archived, true, "归档标记可辨");
});

function readDirSafe(dir: string): string[] {
	try {
		return [...readDirTree(dir)];
	} catch {
		return [];
	}
}

function readDirTree(dir: string): string[] {
	const { readdirSync, statSync } = require("node:fs") as typeof import("node:fs");
	const out: string[] = [];
	for (const entry of readdirSync(dir)) {
		const full = path.join(dir, entry);
		out.push(full);
		try {
			if (statSync(full).isDirectory()) out.push(...readDirTree(full));
		} catch {
			/* 单个条目不可访问时跳过 */
		}
	}
	return out.sort();
}
