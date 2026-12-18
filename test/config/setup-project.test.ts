import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { fakeConfig } from "../helpers.ts";
import { setupProject } from "../../src/config/setup-project.ts";
import { loadProjects } from "../../src/ops/self-repair-store.ts";

function fixture(t: TestContext): { stateDir: string; repo: string; config: ReturnType<typeof fakeConfig> } {
	const root = mkdtempSync(path.join(tmpdir(), "mpb-setupproj-test-"));
	t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
	const stateDir = path.join(root, "state");
	const repo = path.join(root, "repo");
	mkdirSync(stateDir, { recursive: true });
	const git = (args: string[]) => execFileSync("git", args, { cwd: repo, stdio: "ignore" });
	mkdirSync(repo, { recursive: true });
	git(["init", "-q"]);
	git(["config", "user.email", "t@example.invalid"]);
	git(["config", "user.name", "t"]);
	return { stateDir, repo, config: { ...fakeConfig(stateDir) } };
}

test("setup project add/list/show/remove：合法往返与展示", (t) => {
	const { stateDir, repo, config } = fixture(t);
	const added = setupProject(config, ["add", "demo", "--repo", repo, "--test-cmd", "make check", "--apply-mode", "patch-only", "--protected", "server/,docs/"]);
	assert.match(added.summary, /已注册项目 demo/);
	assert.match(added.summary, /patch-only/);
	const projects = loadProjects(stateDir);
	assert.equal(projects.length, 1);
	assert.equal(projects[0]!.name, "demo");
	assert.equal(projects[0]!.testCmd, "make check");
	assert.equal(projects[0]!.applyMode, "patch-only");
	assert.deepEqual(projects[0]!.protectedPaths, ["server/", "docs/"]);
	const list = setupProject(config, ["list"]);
	assert.match(list.summary, /demo/);
	assert.match(list.summary, /self（内置/);
	const show = setupProject(config, ["show", "demo"]);
	assert.match(show.summary, /"name": "demo"/);
	const removed = setupProject(config, ["remove", "demo"]);
	assert.match(removed.summary, /已移除项目 demo/);
	assert.equal(loadProjects(stateDir).length, 0);
	// show self 内置
	assert.match(setupProject(config, ["show", "self"]).summary, /self（内置）/);
});

test("setup project 校验 fail-closed：保留名/命名/非 git/元字符/枚举/重复", (t) => {
	const { stateDir, repo, config } = fixture(t);
	assert.throws(() => setupProject(config, ["add", "self", "--repo", repo]), /保留名 self/);
	assert.throws(() => setupProject(config, ["add", "Bad_Name", "--repo", repo]), /kebab-case/);
	assert.throws(() => setupProject(config, ["add", "demo"]), /用法/);
	assert.throws(() => setupProject(config, ["add", "demo", "--repo", "/nonexistent/nope"]), /不存在或不可解析/);
	const plain = path.join(path.dirname(repo), "plain");
	mkdirSync(plain);
	assert.throws(() => setupProject(config, ["add", "demo", "--repo", plain]), /git 仓库/);
	assert.throws(() => setupProject(config, ["add", "demo", "--repo", repo, "--build-cmd", "make && echo"]), /shell 元字符/);
	assert.throws(() => setupProject(config, ["add", "demo", "--repo", repo, "--apply-mode", "auto"]), /apply-mode/);
	assert.throws(() => setupProject(config, ["add", "demo", "--repo", repo, "--engine", "bogus"]), /engine/);
	setupProject(config, ["add", "demo", "--repo", repo]);
	assert.throws(() => setupProject(config, ["add", "demo", "--repo", repo]), /已存在/);
	// 无参数 = list；未知子命令/缺名
	assert.match(setupProject(config, ["bogus-sub"]).summary, /用法/);
	assert.throws(() => setupProject(config, ["show", "ghost"]), /未注册的项目/);
	assert.throws(() => setupProject(config, ["remove", "ghost"]), /未注册的项目/);
	void stateDir;
});
