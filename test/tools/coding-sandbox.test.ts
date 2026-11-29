import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { hasCodingSandbox, runInCodingSandbox } from "../../tools/coding-sandbox.ts";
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

test("isolated Bash can run a build command, rejects outside data, clears env, and times out", async (t) => {
	if (!hasCodingSandbox()) return t.skip("sandbox program is unavailable");
	const dir = fixture(t);
	const root = path.join(dir, "workspace");
	mkdirSync(root);
	writeFileSync(path.join(dir, "private.txt"), "private-content");
	const key = "MINIPIBOT_CODING_TEST_SECRET";
	process.env[key] = "private-env-value";
	t.after(() => { delete process.env[key]; });
	const output = await runInCodingSandbox(
		`test -z "\${${key}-}" && if cat ../private.txt 2>/dev/null; then exit 8; fi; printf 'passed' > result.txt && cat result.txt`,
		{ root: realpathSync(root), timeoutMs: 3000 },
	);
	assert.equal(output.code, 0, output.stderr);
	assert.equal(output.stdout, "passed");
	assert.equal(readFileSync(path.join(root, "result.txt"), "utf8"), "passed");
	await assert.rejects(runInCodingSandbox("sleep 20 & wait", { root: realpathSync(root), timeoutMs: 150 }), /超时/);
});
