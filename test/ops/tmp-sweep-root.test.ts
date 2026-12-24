import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { cleanTempDir, collectRootScatter, sweepRootScatter } from "../../src/ops/tmp-cleanup.ts";

/** 新建 stateDir 骨架 + 已知散落模式 fixture（old = 超 24h 保留期 / young = 保留期内）。 */
function makeState(): string {
	const state = fs.mkdtempSync(path.join(os.tmpdir(), "mpb-sweep-"));
	fs.mkdirSync(path.join(state, "skills"), { recursive: true });
	fs.mkdirSync(path.join(state, "bin"), { recursive: true });
	fs.mkdirSync(path.join(state, "tmp"), { recursive: true });

	// 原子写残留（writeJsonAtomic / writeJsonDurable 命名）
	fs.writeFileSync(path.join(state, "config.json.0f0e0d0c-1111-2222-3333-444455556666.tmp"), "{}");
	fs.writeFileSync(path.join(state, ".env.0f0e0d0c-1111-2222-3333-444455556667.tmp"), "K=V");
	// 目录锁暂存残留（acquireDirectoryLock 旧式 `${lock}-XXXX`）
	fs.mkdirSync(path.join(state, ".config-json.lock-Ab12xY"));
	fs.mkdirSync(path.join(state, ".pi-runtime.lock-Cd34zW"));
	// skill 安装暂存残留（伪 skill 目录）
	fs.mkdirSync(path.join(state, "skills", ".install-Ef56vU"));
	fs.writeFileSync(path.join(state, "skills", ".install-Ef56vU", "SKILL.md"), "---\nname: x\n---");
	// 更新暂存残留
	fs.mkdirSync(path.join(state, "bin", ".minipibot-scripts-Gh78tS"));
	fs.writeFileSync(path.join(state, "bin", ".minipibot-update-bin-9a1b2c3d-1111-2222-3333-444455556666"), "bin");

	// 年轻散落（保留期内，绝不能动）
	fs.writeFileSync(path.join(state, "config.json.0f0e0d0c-1111-2222-3333-444455556668.tmp"), "{}");

	// 必须保留的状态/配置/凭据（同名前缀试探）
	fs.writeFileSync(path.join(state, "config.json"), "{}");
	fs.writeFileSync(path.join(state, "pairings.json"), "[]");
	fs.writeFileSync(path.join(state, ".env"), "BOT=1");
	fs.writeFileSync(path.join(state, "models.json"), "{}");
	fs.writeFileSync(path.join(state, "update-transaction.json"), "{}");
	fs.mkdirSync(path.join(state, ".config-json.lock")); // 在持锁目录（无 -XXXX 后缀）
	fs.mkdirSync(path.join(state, "skills", "real-skill"));
	fs.writeFileSync(path.join(state, "skills", "real-skill", "SKILL.md"), "---\nname: real-skill\n---");
	fs.writeFileSync(path.join(state, "bin", "start.sh"), "#!/bin/sh\n");

	// 把 old 条目 mtime 拨回 3 天前
	const old = Date.now() - 3 * 86400_000;
	for (const p of [
		path.join(state, "config.json.0f0e0d0c-1111-2222-3333-444455556666.tmp"),
		path.join(state, ".env.0f0e0d0c-1111-2222-3333-444455556667.tmp"),
		path.join(state, ".config-json.lock-Ab12xY"),
		path.join(state, ".pi-runtime.lock-Cd34zW"),
		path.join(state, "skills", ".install-Ef56vU"),
		path.join(state, "bin", ".minipibot-scripts-Gh78tS"),
		path.join(state, "bin", ".minipibot-update-bin-9a1b2c3d-1111-2222-3333-444455556666"),
	]) fs.utimesSync(p, new Date(old), new Date(old));
	return state;
}

test("collectRootScatter: 只认已知散落模式且超保留期；状态/配置/凭据与年轻条目不报", () => {
	const state = makeState();
	const found = collectRootScatter(state);
	const names = found.map((e) => path.basename(e.path));
	// 命中：7 个 old 散落条目
	for (const expect of [
		"config.json.0f0e0d0c-1111-2222-3333-444455556666.tmp",
		".env.0f0e0d0c-1111-2222-3333-444455556667.tmp",
		".config-json.lock-Ab12xY",
		".pi-runtime.lock-Cd34zW",
		".install-Ef56vU",
		".minipibot-scripts-Gh78tS",
		".minipibot-update-bin-9a1b2c3d-1111-2222-3333-444455556666",
	]) assert.ok(names.includes(expect), `${expect} 应被判定为散落临时产物`);
	assert.equal(found.length, 7);
	// 不命中：状态文件、在持锁目录、年轻条目
	for (const keep of ["config.json", "pairings.json", ".env", "models.json", "update-transaction.json", ".config-json.lock", "start.sh"]) {
		assert.ok(!names.includes(keep), `${keep} 绝不能被判定为散落临时产物`);
	}
	assert.ok(!names.includes("config.json.0f0e0d0c-1111-2222-3333-444455556668.tmp"), "年轻原子写残留不能上报");
	fs.rmSync(state, { recursive: true, force: true });
});

test("sweepRootScatter: dry-run 只报清单不动盘", async () => {
	const state = makeState();
	const before = fs.readdirSync(state);
	const result = await sweepRootScatter(state, path.join(state, "tmp"), { dryRun: true });
	assert.equal(result.scanned.length, 7);
	assert.equal(result.moved, 0);
	assert.equal(result.sweepDir, undefined);
	assert.deepEqual(fs.readdirSync(state).sort(), before.sort(), "dry-run 不得改动任何条目");
	fs.rmSync(state, { recursive: true, force: true });
});

test("sweepRootScatter: 执行后散落条目移动到 tmp/root-swept/，状态文件与年轻条目原样保留", async () => {
	const state = makeState();
	const tmpDir = path.join(state, "tmp");
	const result = await sweepRootScatter(state, tmpDir, { dryRun: false });
	assert.equal(result.moved, 7);
	assert.equal(result.failed, 0);
	assert.ok(result.sweepDir?.startsWith(path.join(tmpDir, "root-swept")), "落点必须在 tmp/root-swept/ 下");
	// 原位置已无散落条目
	assert.deepEqual(collectRootScatter(state), []);
	// 移动后的内容可检查（保留原始内容）
	const batch = fs.readdirSync(path.join(tmpDir, "root-swept"))[0];
	const movedNames = fs.readdirSync(path.join(tmpDir, "root-swept", batch));
	assert.ok(movedNames.includes("config.json.0f0e0d0c-1111-2222-3333-444455556666.tmp"));
	assert.ok(movedNames.includes(".config-json.lock-Ab12xY"));
	assert.ok(movedNames.includes(".install-Ef56vU"));
	// 状态/配置/凭据原样保留
	assert.equal(fs.readFileSync(path.join(state, "config.json"), "utf8"), "{}");
	assert.equal(fs.readFileSync(path.join(state, ".env"), "utf8"), "BOT=1");
	assert.equal(fs.existsSync(path.join(state, ".config-json.lock")), true);
	assert.equal(fs.readFileSync(path.join(state, "skills", "real-skill", "SKILL.md"), "utf8"), "---\nname: real-skill\n---");
	assert.equal(fs.existsSync(path.join(state, "bin", "start.sh")), true);
	// 年轻散落条目保留（可能在途）
	assert.equal(fs.existsSync(path.join(state, "config.json.0f0e0d0c-1111-2222-3333-444455556668.tmp")), true);
	fs.rmSync(state, { recursive: true, force: true });
});

test("sweepRootScatter: root-swept 落在 tmp/ 下——收敛内容随常规 cleanTempDir 按保留期回收", async () => {
	const state = makeState();
	const tmpDir = path.join(state, "tmp");
	const result = await sweepRootScatter(state, tmpDir, { dryRun: false });
	assert.equal(result.moved, 7);
	// rename 保留原 mtime（3 天前）→ 全部过期。root-swept 是 tmp/ 普通子目录，无需任何特判：
	// 7 个收敛条目删除后，空批次目录与 root-swept 自身自底向上移除（+2）。
	// cutoff 取 2 天前（而非 now-1）：刚创建的容器目录 mtime 与时钟存在毫秒级粒度差，
	// now-1 会把新鲜容器误判为 old（测试自身边界，非产品缺陷——产品 cutoff 为天级）。
	const stats = await cleanTempDir(tmpDir, Date.now() - 2 * 86400_000);
	assert.equal(stats.removed, 9);
	assert.equal(fs.readdirSync(tmpDir).length, 0);
	fs.rmSync(state, { recursive: true, force: true });
});
