import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { devNull, tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { createProjectTools } from "../../tools/project-inspection.ts";
import { canSymlink, hasUnixShell } from "../helpers.ts";

async function fixture(t: TestContext) {
	const home = await mkdtemp(path.join(tmpdir(), "minipibot-project-"));
	t.after(() => rm(home, { recursive: true, force: true }));
	const project = path.join(home, "project");
	await mkdir(project);
	let root = project;
	let allowed = true;
	const tools = createProjectTools(() => root, [".env", "credential"], () => allowed);
	async function add(file: string, text: string) {
		const full = path.join(root, file);
		await mkdir(path.dirname(full), { recursive: true });
		await writeFile(full, text);
	}
	async function call(name: string, args: Record<string, unknown> = {}, signal?: AbortSignal) {
		const result = await tools.find((tool) => tool.name === name)!.execute("inspection", args, signal, undefined, {} as never);
		const text = result.content[0]?.type === "text" ? result.content[0].text : "";
		return result.isError ? { error: text } : JSON.parse(text);
	}
	function git(...args: string[]): string {
		return execFileSync("git", args, {
			cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
			env: { ...process.env, GIT_CONFIG_GLOBAL: devNull, GIT_CONFIG_NOSYSTEM: "1" },
		}).trim();
	}
	return { home, project, add, call, git, setRoot: (value: string) => { root = value; }, revoke: () => { allowed = false; } };
}

test("project_inspect reports candidates and rule scope and refreshes manifest", async (t) => {
	const project = await fixture(t);
	await project.add("package.json", JSON.stringify({ main: "src/app.ts", packageManager: "pnpm@10", scripts: { test: "echo unused" } }));
	await project.add("pnpm-lock.yaml", "");
	await project.add("package-lock.json", "{}");
	await project.add("packages/web/package.json", JSON.stringify({ main: "index.ts", scripts: { build: "false" } }));
	await project.add("packages/web/yarn.lock", "");
	await project.add("packages/web/AGENTS.md", "Web conventions");
	await project.add("AGENTS.md", "Root conventions");
	await project.add("README.md", "# Example");
	const first = await project.call("project_inspect", { limit: 50 });
	assert.deepEqual(first.results.filter((row: { kind: string }) => row.kind === "packageManager")
		.map((row: { source: string; value: string }) => [row.source, row.value]).sort(), [
		["package-lock.json", "npm"], ["package.json", "pnpm@10"], ["packages/web/yarn.lock", "yarn"], ["pnpm-lock.yaml", "pnpm"],
	]);
	const scoped = await project.call("project_inspect", { path: "packages/web" });
	assert.deepEqual(scoped.results.filter((row: { kind: string }) => row.kind === "instructions")
		.map((row: { directory: string }) => row.directory), [".", "packages/web"]);
	assert.ok(first.results.some((row: { kind: string; source: string }) => row.kind === "projectDocument" && row.source === "README.md"));
	await project.add("package.json", '{"main":"new.ts"}');
	const after = await project.call("project_inspect");
	assert.ok(after.results.some((row: { value: { value?: string } }) => row.value?.value === "new.ts"));
	assert.doesNotMatch(JSON.stringify(after), /src\/app\.ts/);
});

test("repo_map and symbol_search paginate textual evidence and enforce the current workspace", async (t) => {
	const project = await fixture(t);
	await project.add("src/index.ts", 'import { key } from "./helper.ts";\nexport function item() {}\n');
	await project.add("test/item.test.ts", 'import { item } from "../src/index.ts";\nitem();\n');
	await project.add("node_modules/ignored.ts", "function item() {}");
	await project.add(".env.ts", "function item() {}");
	await writeFile(path.join(project.home, "outside.ts"), "function item() {}");
	if (canSymlink) await symlink(path.join(project.home, "outside.ts"), path.join(project.project, "linked.ts"));
	const map = await project.call("repo_map", { limit: 50 });
	assert.ok(map.results.some((row: { kind: string; value: { dependency?: string } }) => row.kind === "dependencyTextMatch" && row.value.dependency === "./helper.ts"));
	const first = await project.call("symbol_search", { symbol: "item", limit: 1 });
	assert.equal(first.results[0].kind, "definitionCandidate");
	assert.equal(first.results[0].value.line, 2);
	const next = await project.call("symbol_search", { symbol: "item", offset: first.nextOffset });
	assert.ok(next.results.every((row: { kind: string; source: string }) => row.kind === "relatedTestCandidate" && row.source === "test/item.test.ts"));
	assert.equal(next.nextOffset, null);
	for (const requested of ["../outside.ts", ".env.ts", "linked.ts", "node_modules", "C:/temp"]) {
		assert.ok((await project.call("symbol_search", { symbol: "item", path: requested })).error, requested);
	}
	await rm(path.join(project.project, "src/index.ts"));
	assert.equal((await project.call("symbol_search", { symbol: "item" })).results.some((row: { kind: string }) => row.kind === "definitionCandidate"), false);
	await project.add("big.ts", "a".repeat(300_000));
	assert.equal((await project.call("symbol_search", { symbol: "item" })).coverage.partial, true);
	project.revoke();
	assert.match((await project.call("repo_map")).error, /权限/);
	assert.match((await project.call("repo_map", {}, AbortSignal.abort())).error, /取消/);
});

test("git_inspect reports current branch, staged, worktree, path-filtered history, base and linked worktrees", async (t) => {
	const project = await fixture(t);
	assert.equal((await project.call("git_inspect")).coverage.partial, true);
	project.git("init");
	try { project.git("symbolic-ref", "HEAD", "refs/heads/main"); } catch {} // 兼容 git < 2.28
	project.git("config", "user.name", "Fixture");
	project.git("config", "user.email", "fixture@example.test");
	await project.add("app.ts", "const first = true;\n");
	await project.add("remove.ts", "");
	await project.add("mode.ts", "");
	await project.add("private.env", "ignored secret");
	project.git("add", ".");
	project.git("commit", "-m", "first");
	await project.add("src/new.ts", "new");
	project.git("add", "src");
	project.git("commit", "-m", "second");
	await project.add("app.ts", "const first = false;\n");
	await rm(path.join(project.project, "remove.ts"));
	if (hasUnixShell) {
		project.git("config", "core.filemode", "true");
		await chmod(path.join(project.project, "mode.ts"), 0o755);
	}
	await project.add("private.env", "changed");
	await project.add("staged.ts", "staged");
	await project.add("untracked.ts", "untracked");
	project.git("add", "staged.ts");
	const summary = await project.call("git_inspect");
	assert.equal(summary.results[0].branch, "main");
	for (const [kind, file] of [["worktree", "app.ts"], ["staged", "staged.ts"], ["untracked", "untracked.ts"]]) {
		assert.ok(summary.results.some((row: { kind: string; file: string }) => row.kind === kind && row.file === file), kind);
	}
	assert.doesNotMatch(JSON.stringify(summary), /private\.env/);
	assert.ok(summary.results.some((row: { file: string; status: string }) => row.file === "remove.ts" && row.status === "D"));
	if (hasUnixShell) assert.ok(summary.results.some((row: { file: string; status: string }) => row.file === "mode.ts" && row.status === "mode_changed"));
	const history = await project.call("git_inspect", { view: "history", path: "src" });
	assert.equal(history.results.length, 1);
	const diff = await project.call("git_inspect", { view: "diff", base: "HEAD~1", path: "src" });
	assert.deepEqual(diff.results.map((row: { file: string }) => row.file), ["src/new.ts"]);
	assert.ok((await project.call("git_inspect", { view: "diff", base: "--help" })).error);
	assert.ok((await project.call("git_inspect", { view: "diff", base: "missing" })).error);
	const other = path.join(project.home, "worktree");
	project.git("worktree", "add", "-b", "other", other, "HEAD~1");
	project.setRoot(other);
	const switched = await project.call("git_inspect");
	assert.equal(switched.results[0].branch, "other");
	assert.ok(!switched.results.some((row: { file?: string }) => row.file === "staged.ts"));
});

test("git conflict stages and untracked pagination stay bounded", async (t) => {
	const project = await fixture(t);
	project.git("init");
	try { project.git("symbolic-ref", "HEAD", "refs/heads/main"); } catch {} // 兼容 git < 2.28
	project.git("config", "user.name", "Fixture");
	project.git("config", "user.email", "fixture@example.test");
	await project.add("conflict.ts", "base\n");
	project.git("add", ".");
	project.git("commit", "-m", "base");
	project.git("checkout", "-b", "other"); // checkout 代替 switch（兼容 git < 2.23）
	await project.add("conflict.ts", "other\n");
	project.git("commit", "-am", "other");
	project.git("checkout", "main");
	await project.add("conflict.ts", "main\n");
	project.git("commit", "-am", "main");
	assert.throws(() => project.git("merge", "other"));
	const conflicts = await project.call("git_inspect", { view: "conflicts" });
	assert.deepEqual(conflicts.results[0].stages, [1, 2, 3]);
	await Promise.all(Array.from({ length: 60 }, (_, index) => project.add(`many/file-${index}.ts`, "const value = 1;")));
	const first = await project.call("git_inspect", { path: "many", view: "status", limit: 50 });
	assert.equal(first.results.length, 50);
	assert.equal(first.nextOffset, 50);
	assert.equal((await project.call("git_inspect", { path: "many", view: "status", offset: first.nextOffset })).results.length, 10);
});

test("large symbol scans report partial coverage and stop at the file budget", async (t) => {
	const project = await fixture(t);
	for (let start = 0; start < 430; start += 30) {
		await Promise.all(Array.from({ length: 30 }, (_, batch) =>
			project.add(`lib/file-${start + batch}.ts`, "const probe = true;")));
	}
	const page = await project.call("symbol_search", { symbol: "probe", limit: 10 });
	assert.equal(page.results.length, 10);
	assert.equal(page.coverage.partial, true);
	assert.ok(page.coverage.filesRead <= 400);
	assert.ok(page.total > 10 && page.total <= 400);
	assert.equal(page.nextOffset, 10);
});

test("git_inspect gives partial branch evidence when Git is unavailable", async (t) => {
	const project = await fixture(t);
	project.git("init");
	try { project.git("symbolic-ref", "HEAD", "refs/heads/main"); } catch {} // 兼容 git < 2.28
	const previous = process.env.PATH;
	process.env.PATH = project.home;
	try {
		const result = await project.call("git_inspect");
		assert.equal(result.coverage.partial, true);
		assert.ok(result.coverage.notes.includes("Git 不可用"));
		assert.equal(result.results[0].branch, "main");
		assert.equal(result.results[0].source, ".git/HEAD");
	} finally {
		if (previous === undefined) delete process.env.PATH;
		else process.env.PATH = previous;
	}
});
