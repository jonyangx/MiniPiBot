import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { CodingWorkspace } from "../../src/infra/workspaces.ts";
import { fakeConfig } from "../helpers.ts";

function fixture(t: TestContext): string {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-coding-test-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

test("a selected workspace is locked for the complete turn and released on failure", async (t) => {
	const dir = fixture(t);
	const state = path.join(dir, "state");
	const project = path.join(dir, "project");
	mkdirSync(state);
	mkdirSync(project);
	writeFileSync(path.join(state, "workspaces.json"), JSON.stringify({ workspaces: { project, state } }));
	const first = new CodingWorkspace(fakeConfig(state), "first");
	const second = new CodingWorkspace(fakeConfig(state), "second");
	assert.throws(() => first.select("state"), /状态目录/);
	assert.throws(() => first.select("unknown"), /未配置/);
	first.select("project");
	second.select("project");
	await assert.rejects(first.run(async () => {
		await assert.rejects(second.run(async () => assert.fail("second owner")), /已有任务运行/);
		throw new Error("test failure");
	}), /test failure/);
	assert.equal(await second.run(async () => "available"), "available");
});
