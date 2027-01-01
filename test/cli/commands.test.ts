import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { test, type TestContext } from "node:test";
import { EXIT, type CliIo } from "../../src/cli/framework.ts";
import { main } from "../../src/cli/index.ts";
import { resolveOperatorExecutable } from "../../src/cli/commands/service.ts";
import { sanitizeId } from "../../src/config/config.ts";
import { fakeConfig } from "../helpers.ts";

interface RunResult {
	code: number;
	stdout: string;
	stderr: string;
}

interface JsonEnvelope {
	ok: boolean;
	data?: unknown;
	error?: string;
}

interface JsonRunResult extends RunResult {
	json: JsonEnvelope;
}

const ISOLATED_ENV_KEYS = [
	"MINIPIBOT_STATE_DIR",
	"MINIPIBOT_REPO_DIR",
	"MINIPIBOT_UPDATE_REF",
	"MINIPIBOT_ADMIN_USERIDS",
	"MINIPIBOT_WECOM_ENABLED",
	"WECOM_BOT_ID",
	"WECOM_BOT_SECRET",
	"WECOM_NOTIFY_CHATID",
] as const;

function makeMemoryIo(): { io: CliIo; stdoutText: () => string; stderrText: () => string } {
	const stdin = new PassThrough();
	stdin.end();
	const stdout = new PassThrough();
	const stderr = new PassThrough();
	const outChunks: Buffer[] = [];
	const errChunks: Buffer[] = [];
	stdout.on("data", (chunk: Buffer | string) => outChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
	stderr.on("data", (chunk: Buffer | string) => errChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
	return {
		io: { stdin, stdout, stderr, isTTY: false },
		stdoutText: () => Buffer.concat(outChunks).toString("utf8"),
		stderrText: () => Buffer.concat(errChunks).toString("utf8"),
	};
}

function createHarness(t: TestContext): {
	stateDir: string;
	run: (args: string[]) => Promise<RunResult>;
	runJson: (args: string[]) => Promise<JsonRunResult>;
} {
	const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "mpb-cli-"));
	const savedEnv = new Map<string, string | undefined>();
	for (const key of ISOLATED_ENV_KEYS) {
		savedEnv.set(key, process.env[key]);
		delete process.env[key];
	}

	t.after(() => {
		for (const [key, val] of savedEnv.entries()) {
			if (val === undefined) delete process.env[key];
			else process.env[key] = val;
		}
		fs.rmSync(stateDir, { recursive: true, force: true });
	});

	const run = async (args: string[]): Promise<RunResult> => {
		const { io, stdoutText, stderrText } = makeMemoryIo();
		const code = await main(["--state-dir", stateDir, ...args], io);
		return { code, stdout: stdoutText(), stderr: stderrText() };
	};

	const runJson = async (args: string[]): Promise<JsonRunResult> => {
		const res = await run(["--json", ...args]);
		const json = JSON.parse(res.stdout) as JsonEnvelope;
		return { ...res, json };
	};

	return { stateDir, run, runJson };
}

test("model：--json model 返回 {ok:true} 且 data.summary 为字符串", async (t) => {
	const { runJson } = createHarness(t);
	const res = await runJson(["model"]);
	assert.equal(res.code, EXIT.ok);
	assert.equal(res.json.ok, true);
	const data = res.json.data as { summary?: unknown };
	assert.equal(typeof data.summary, "string");
	assert.ok((data.summary as string).length > 0);
});

test("update: --json 报告更新失败，未知参数不执行更新", async (t) => {
	const { stateDir, runJson } = createHarness(t);
	process.env.MINIPIBOT_REPO_DIR = stateDir;
	const refused = await runJson(["update"]);
	assert.equal(refused.code, EXIT.error);
	assert.equal(refused.json.ok, false);
	assert.match(refused.json.error ?? "", /不是 git 仓库/);
	const invalid = await runJson(["update", "--dry-rnu"]);
	assert.equal(invalid.code, EXIT.usage);
	assert.equal(invalid.json.ok, false);
});

test("update --dry-run: 精确计算新提交差异，原仓库的引用和对象不写入", async (t) => {
	const { stateDir, runJson } = createHarness(t);
	const remote = path.join(stateDir, "remote");
	const repo = path.join(stateDir, "checkout");
	fs.mkdirSync(remote);
	const git = (cwd: string, ...args: string[]) => {
		const result = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8" });
		assert.equal(result.status, 0, result.stderr);
		return result.stdout.trim();
	};
	const commit = (message: string) => git(remote, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--allow-empty", "-m", message);
	git(remote, "init");
	try { git(remote, "symbolic-ref", "HEAD", "refs/heads/main"); } catch {} // 兼容 git < 2.28（无 init -b）
	commit("baseline");
	git(stateDir, "clone", "--no-local", remote, repo);
	git(repo, "fetch", "origin");
	const fetchHead = path.join(repo, ".git", "FETCH_HEAD");
	const fetchHeadBefore = fs.readFileSync(fetchHead, "utf8");
	const originalRef = git(repo, "rev-parse", "origin/main");
	commit("new release");
	const remoteRef = git(remote, "rev-parse", "HEAD");
	process.env.MINIPIBOT_REPO_DIR = repo;
	const preview = await runJson(["update", "--dry-run"]);
	assert.equal(preview.code, EXIT.ok);
	assert.equal(preview.json.ok, true);
	assert.deepEqual(preview.json.data, {
		dryRun: true, head: originalRef.slice(0, 7), remote: remoteRef.slice(0, 7),
		upToDate: false, behind: 1, unpushed: 0, dirty: false,
		commits: git(remote, "log", "--oneline", "-1"),
	});
	assert.equal(git(repo, "rev-parse", "origin/main"), originalRef);
	assert.equal(fs.readFileSync(fetchHead, "utf8"), fetchHeadBefore);
	assert.notEqual(spawnSync("git", ["-C", repo, "cat-file", "-e", remoteRef]).status, 0);
});

test("model 角色键：set-vision/set-image 写 config.json models 段；clear 幂等；校验失败退出码 1", async (t) => {
	const { stateDir, run } = createHarness(t);
	// models.json 提供合法目录（vision 条目声明 image）
	fs.writeFileSync(path.join(stateDir, "models.json"), JSON.stringify({
		providers: { minimax: { baseUrl: "https://api.minimaxi.com/v1", api: "openai-completions", apiKey: "sk-x", models: [
			{ id: "MiniMax-H3-Image", input: ["text", "image"] },
			{ id: "text-only", input: ["text"] },
		] } },
	}));
	const setVision = await run(["model", "set-vision", "minimax/MiniMax-H3-Image"]);
	assert.equal(setVision.code, EXIT.ok);
	const config1 = JSON.parse(fs.readFileSync(path.join(stateDir, "config.json"), "utf8")) as { models?: Record<string, string> };
	assert.equal(config1.models?.vision, "minimax/MiniMax-H3-Image");

	const setImage = await run(["model", "set-image", "minimax/MiniMax-H3-Image"]);
	assert.equal(setImage.code, EXIT.ok);
	const config2 = JSON.parse(fs.readFileSync(path.join(stateDir, "config.json"), "utf8")) as { models?: Record<string, string> };
	assert.equal(config2.models?.imageGen, "minimax/MiniMax-H3-Image");
	assert.equal(config2.models?.vision, "minimax/MiniMax-H3-Image", "兄弟键保留");

	// vision 硬拒：声明不含 image → 运行时错误退出码 1，段不写入
	const badVision = await run(["model", "set-vision", "minimax/text-only"]);
	assert.equal(badVision.code, EXIT.error);
	assert.match(badVision.stderr + badVision.stdout, /不含 "image"/);

	// 用法错误：缺 provider/id → 退出码 2
	const badUsage = await run(["model", "set-vision", "nosep"]);
	assert.equal(badUsage.code, EXIT.usage);

	// clear 幂等
	const clearVision = await run(["model", "clear-vision"]);
	assert.equal(clearVision.code, EXIT.ok);
	const again = await run(["model", "clear-vision"]);
	assert.equal(again.code, EXIT.ok);
	const config3 = JSON.parse(fs.readFileSync(path.join(stateDir, "config.json"), "utf8")) as { models?: Record<string, string> };
	assert.equal(config3.models?.vision, undefined);
	assert.equal(config3.models?.imageGen, "minimax/MiniMax-H3-Image", "clear-vision 不动 imageGen");
	const clearImage = await run(["model", "clear-image"]);
	assert.equal(clearImage.code, EXIT.ok);

	// fallback 角色键（故障转移）：写 models.fallback，不要求 image 声明（text-only 亦可）；clear 幂等、兄弟键保留
	const setFallback = await run(["model", "set-fallback", "minimax/text-only"]);
	assert.equal(setFallback.code, EXIT.ok);
	const config4 = JSON.parse(fs.readFileSync(path.join(stateDir, "config.json"), "utf8")) as { models?: Record<string, string> };
	assert.equal(config4.models?.fallback, "minimax/text-only");
	assert.equal(config4.models?.vision, undefined, "set-fallback 不动 vision");
	assert.equal(config4.models?.imageGen, undefined, "set-fallback 不复活已清除的 imageGen");
	const clearFallback = await run(["model", "clear-fallback"]);
	assert.equal(clearFallback.code, EXIT.ok);
	const againFallback = await run(["model", "clear-fallback"]);
	assert.equal(againFallback.code, EXIT.ok);
	const config5 = JSON.parse(fs.readFileSync(path.join(stateDir, "config.json"), "utf8")) as { models?: Record<string, string> };
	assert.equal(config5.models?.fallback, undefined);
	assert.equal(config5.models?.vision, undefined, "clear-fallback 不动 vision");
});

test("job 生命周期：add 落盘 jobs.json → --json list 含任务 → remove 后清空", async (t) => {
	const { stateDir, run, runJson } = createHarness(t);

	const added = await run(["job", "add", "t1", "--every", "30m", "--prompt", "测试"]);
	assert.equal(added.code, EXIT.ok);

	const jobsFile = path.join(stateDir, "jobs.json");
	assert.ok(fs.existsSync(jobsFile));
	const persisted = JSON.parse(fs.readFileSync(jobsFile, "utf8")) as {
		jobs?: Array<{ name: string; intervalMs: number; prompt: string }>;
	};
	assert.ok(Array.isArray(persisted.jobs));
	assert.equal(persisted.jobs.length, 1);
	assert.deepEqual(persisted.jobs[0], { name: "t1", intervalMs: 30 * 60_000, prompt: "测试" });

	const listed = await runJson(["job", "list"]);
	assert.equal(listed.code, EXIT.ok);
	assert.equal(listed.json.ok, true);
	const listData = listed.json.data as { summary: string };
	assert.ok(listData.summary.includes("t1"));

	const removed = await run(["job", "remove", "t1"]);
	assert.equal(removed.code, EXIT.ok);

	const afterRemove = await runJson(["job", "list"]);
	assert.equal(afterRemove.code, EXIT.ok);
	assert.ok(!(afterRemove.json.data as { summary: string }).summary.includes("t1"));
});

test("job add 缺 --every：返回退出码 2（用法错误）", async (t) => {
	const { run } = createHarness(t);
	const res = await run(["job", "add", "t-missing", "--prompt", "只有提示"]);
	assert.equal(res.code, EXIT.usage);
	assert.match(res.stderr, /用法:/);
});

test("setup 兼容语法：setup job add 写入同一 jobs.json", async (t) => {
	const { stateDir, run } = createHarness(t);

	const first = await run(["job", "add", "t1", "--every", "30m", "--prompt", "p1"]);
	assert.equal(first.code, EXIT.ok);

	const compat = await run(["setup", "job", "add", "t2", "--every", "1h", "--prompt", "p2"]);
	assert.equal(compat.code, EXIT.ok);

	const jobsFile = path.join(stateDir, "jobs.json");
	const persisted = JSON.parse(fs.readFileSync(jobsFile, "utf8")) as {
		jobs: Array<{ name: string; intervalMs: number; prompt: string }>;
	};
	const names = persisted.jobs.map((j) => j.name);
	assert.deepEqual(names, ["t1", "t2"]);
	const t2 = persisted.jobs.find((j) => j.name === "t2");
	assert.deepEqual(t2, { name: "t2", intervalMs: 3_600_000, prompt: "p2" });
});

test("hook 生命周期：add/list/remove 读写 hooks.json", async (t) => {
	const { stateDir, run, runJson } = createHarness(t);

	const added = await run(["hook", "add", "h1", "--event", "message", "--cmd", "/bin/echo", "hello"]);
	assert.equal(added.code, EXIT.ok);

	const hooksFile = path.join(stateDir, "hooks.json");
	assert.ok(fs.existsSync(hooksFile));
	const doc = JSON.parse(fs.readFileSync(hooksFile, "utf8")) as {
		hooks: Array<{ id: string; event: string; type: string; argv: string[] }>;
	};
	assert.equal(doc.hooks.length, 1);
	assert.deepEqual(doc.hooks[0], { id: "h1", event: "message", type: "command", argv: ["/bin/echo", "hello"] });

	const listed = await runJson(["hook", "list"]);
	assert.equal(listed.code, EXIT.ok);
	assert.equal(listed.json.ok, true);
	assert.ok((listed.json.data as { summary: string }).summary.includes("h1"));

	const removed = await run(["hook", "remove", "h1"]);
	assert.equal(removed.code, EXIT.ok);

	const afterRemove = await runJson(["hook", "list"]);
	assert.equal(afterRemove.code, EXIT.ok);
	assert.ok(!(afterRemove.json.data as { summary: string }).summary.includes("h1"));
});

test("workspace 管理：add 合法绝对路径、拒绝相对路径与 $HOME、list 与 remove", async (t) => {
	const { run, runJson } = createHarness(t);
	const wsDir = fs.mkdtempSync(path.join(os.tmpdir(), "mpb-ws-"));
	t.after(() => fs.rmSync(wsDir, { recursive: true, force: true }));

	const added = await run(["workspace", "add", "w1", wsDir]);
	assert.equal(added.code, EXIT.ok);

	const rel = await run(["workspace", "add", "bad", "relative/workspace"]);
	assert.equal(rel.code, EXIT.error);
	assert.match(rel.stderr, /绝对路径/);

	const home = await run(["workspace", "add", "home", os.homedir()]);
	assert.equal(home.code, EXIT.error);
	assert.match(home.stderr, /\$HOME/);

	const listed = await runJson(["workspace", "list"]);
	assert.equal(listed.code, EXIT.ok);
	assert.equal(listed.json.ok, true);
	const rows = listed.json.data as Array<{ alias: string; path: string }>;
	assert.ok(Array.isArray(rows));
	assert.ok(rows.some((r) => r.alias === "w1" && r.path === fs.realpathSync(wsDir)));

	const removed = await run(["workspace", "remove", "w1"]);
	assert.equal(removed.code, EXIT.ok);

	const afterRemove = await runJson(["workspace", "list"]);
	assert.equal(afterRemove.code, EXIT.ok);
	const remaining = (afterRemove.json.data as Array<{ alias: string }>).filter((r) => r.alias !== "scratch");
	assert.deepEqual(remaining, []);
});

test("admin list（空）返回 0；--json memory status 返回 data.scopes 数组", async (t) => {
	const { run, runJson } = createHarness(t);

	const adminText = await run(["admin", "list"]);
	assert.equal(adminText.code, EXIT.ok);

	const adminJson = await runJson(["admin", "list"]);
	assert.equal(adminJson.code, EXIT.ok);
	assert.equal(adminJson.json.ok, true);
	assert.deepEqual((adminJson.json.data as { admins: unknown[] }).admins, []);

	const mem = await runJson(["memory", "status"]);
	assert.equal(mem.code, EXIT.ok);
	assert.equal(mem.json.ok, true);
	const memData = mem.json.data as { scopes?: unknown };
	assert.ok(Array.isArray(memData.scopes));
});

test("session prune：dry-run 只列候选不动盘；--yes 删除；--days 非法退出码 2", async (t) => {
	const { stateDir, run, runJson } = createHarness(t);
	const { sanitizeId } = await import("../../src/config/config.ts");

	const dir = path.join(stateDir, "sessions", sanitizeId("bot:u:expired"));
	fs.mkdirSync(dir, { recursive: true });
	const jsonl = path.join(dir, "old-session.jsonl");
	fs.writeFileSync(jsonl, '{"role":"user"}\n');
	const old = new Date(Date.now() - 100 * 24 * 60 * 60 * 1000);
	fs.utimesSync(jsonl, old, old);

	// 默认 dry-run：列出候选、保留目录
	const dry = await runJson(["session", "prune"]);
	assert.equal(dry.code, EXIT.ok);
	assert.ok(fs.existsSync(dir));
	const dryData = dry.json.data as { dryRun?: boolean; candidates: unknown[] };
	assert.equal(dryData.dryRun, true);
	assert.equal(dryData.candidates.length, 1);

	// --yes：删除
	const pruned = await run(["--yes", "session", "prune"]);
	assert.equal(pruned.code, EXIT.ok);
	assert.ok(!fs.existsSync(dir));

	// --days 非法：usage 退出码
	const bad = await run(["session", "prune", "--days", "abc"]);
	assert.equal(bad.code, EXIT.usage);
});

test("tmp status：占用披露（总量/顶层分解/最老条目/配置）；tmp clean 默认 dry-run，--yes 执行，--days 0 拒绝", async (t) => {
	const { stateDir, run, runJson } = createHarness(t);

	// 造两个生产者目录 + 一个过期散文件
	fs.mkdirSync(path.join(stateDir, "tmp", "spillover"), { recursive: true });
	fs.writeFileSync(path.join(stateDir, "tmp", "spillover", "old.txt"), "12345");
	fs.mkdirSync(path.join(stateDir, "tmp", "media"), { recursive: true });
	fs.writeFileSync(path.join(stateDir, "tmp", "media", "new.bin"), "1234567890");
	const stale = path.join(stateDir, "tmp", "stale.log");
	fs.writeFileSync(stale, "123");
	const staleInner = path.join(stateDir, "tmp", "spillover", "old.txt");
	const old = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000);
	for (const p of [stale, staleInner]) fs.utimesSync(p, old, old);

	// status：json 载荷 + 人读文本
	const status = await runJson(["tmp", "status"]);
	assert.equal(status.code, EXIT.ok);
	const statusData = status.json.data as {
		totalBytes: number; leafCount: number; oldestAgeDays: number;
		top: Array<{ name: string; bytes: number }>;
		config: { enabled: boolean; olderThanDays: number; hour: number; maxTotalMiB: number };
	};
	assert.equal(statusData.totalBytes, 5 + 10 + 3);
	assert.equal(statusData.leafCount, 3);
	assert.ok(statusData.oldestAgeDays >= 10);
	assert.deepEqual(statusData.config, { enabled: true, olderThanDays: 3, hour: 4, maxTotalMiB: 0 });
	assert.ok(statusData.top.some((e) => e.name === "spillover" && e.bytes === 5));
	const plain = await run(["tmp"]);
	assert.match(plain.stdout, /占用/);
	assert.match(plain.stdout, /顶层分解/);
	assert.match(plain.stdout, /容量护栏未启用/);

	// clean 默认 dry-run：只预告不动盘（过期 = stale.log + 清空后的 spillover 目录）
	const dry = await runJson(["tmp", "clean"]);
	assert.equal(dry.code, EXIT.ok);
	const dryData = dry.json.data as { dryRun: boolean; days: number; age: { removed: number; bytes: number } };
	assert.equal(dryData.dryRun, true);
	assert.equal(dryData.days, 3);
	assert.equal(dryData.age.removed, 3, "stale.log + spillover/old.txt + 清空后移除的 spillover/ 目录");
	assert.equal(dryData.age.bytes, 8);
	assert.ok(fs.existsSync(stale));
	assert.ok(fs.existsSync(path.join(stateDir, "tmp", "spillover", "old.txt")));
	assert.ok(fs.existsSync(path.join(stateDir, "tmp", "media", "new.bin")), "新鲜文件 dry-run 不动");

	// --yes：执行（--days 覆盖保留期，语义与 sweeper 一致）
	const cleaned = await run(["--yes", "tmp", "clean", "--days", "5"]);
	assert.equal(cleaned.code, EXIT.ok);
	assert.ok(!fs.existsSync(stale), "过期散文件删除");
	assert.ok(!fs.existsSync(path.join(stateDir, "tmp", "spillover")), "清空的 spillover 目录移除");
	assert.ok(fs.existsSync(path.join(stateDir, "tmp", "media", "new.bin")), "新鲜文件保留");
	assert.match(cleaned.stdout, /^已清理/);
	assert.match(cleaned.stdout, /保留期 5 天/);

	// --days 0/负数：usage 拒绝（会删在途附件/检查点）
	for (const bad of ["0", "-1", "abc"]) {
		const refused = await run(["--yes", "tmp", "clean", "--days", bad]);
		assert.equal(refused.code, EXIT.usage, `--days ${bad} 应拒绝`);
		assert.ok(fs.existsSync(path.join(stateDir, "tmp", "media", "new.bin")));
	}

	// 未知子命令：usage 退出码
	const unknown = await run(["tmp", "rebuild"]);
	assert.equal(unknown.code, EXIT.usage);
});

test("session：--json list 返回数组；clear --all 非 TTY 无 --yes 拒绝，带 --yes 放行", async (t) => {
	const { stateDir, run, runJson } = createHarness(t);

	const sampleDir = path.join(stateDir, "sessions", "bot_u_alice");
	fs.mkdirSync(sampleDir, { recursive: true });
	fs.writeFileSync(path.join(sampleDir, "s1.jsonl"), '{"role":"user"}\n');

	const listed = await runJson(["session", "list"]);
	assert.equal(listed.code, EXIT.ok);
	assert.equal(listed.json.ok, true);
	assert.ok(Array.isArray(listed.json.data));
	assert.equal((listed.json.data as Array<{ key: string }>).length, 1);

	const refused = await run(["session", "clear", "--all"]);
	assert.equal(refused.code, EXIT.usage);
	assert.match(refused.stderr, /refusal/);
	assert.ok(fs.existsSync(sampleDir));

	const cleared = await run(["--yes", "session", "clear", "--all"]);
	assert.equal(cleared.code, EXIT.ok);
	assert.ok(!fs.existsSync(sampleDir));
});

test("approval list 与 --json task list：空态返回退出码 0", async (t) => {
	const { run, runJson } = createHarness(t);

	const approval = await run(["approval", "list"]);
	assert.equal(approval.code, EXIT.ok);

	const tasks = await runJson(["task", "list"]);
	assert.equal(tasks.code, EXIT.ok);
	assert.equal(tasks.json.ok, true);
	assert.deepEqual(tasks.json.data, []);
});

test("evolution list 与 --json reflect status：空态返回退出码 0", async (t) => {
	const { run, runJson } = createHarness(t);

	const evo = await run(["evolution", "list"]);
	assert.equal(evo.code, EXIT.ok);

	const reflect = await runJson(["reflect", "status"]);
	assert.equal(reflect.code, EXIT.ok);
	assert.equal(reflect.json.ok, true);
	const data = reflect.json.data as { transaction: unknown; issueCount: number };
	assert.equal(data.transaction, null);
	assert.equal(data.issueCount, 0);
});

test("config：set/get/show 运营键，未知键返回非 0", async (t) => {
	const { run } = createHarness(t);

	const setOk = await run(["config", "set", "bash.allowlist", '["uptime","date"]']);
	assert.equal(setOk.code, EXIT.ok);

	const got = await run(["config", "get", "bash.allowlist"]);
	assert.equal(got.code, EXIT.ok);
	assert.ok(got.stdout.includes('["uptime","date"]'));

	const shown = await run(["config", "show"]);
	assert.equal(shown.code, EXIT.ok);
	assert.ok(shown.stdout.includes("allowlist"));
	assert.ok(shown.stdout.includes("uptime"));

	const badKey = await run(["config", "set", "nope.key", "1"]);
	assert.notEqual(badKey.code, EXIT.ok);
	assert.equal(badKey.code, EXIT.error);
});

test("config check：预检多键组合，脱敏展示覆盖与未知键，跳过启动写盘和旧配置迁移", async (t) => {
	const { stateDir, run, runJson } = createHarness(t);
	const file = path.join(stateDir, "config.json");
	const fixture = JSON.stringify({ memory: { warnMib: 300, maxMib: 400, typo: "private-check-value" }, extra: { value: "hidden" } });
	fs.writeFileSync(file, fixture);
	fs.writeFileSync(path.join(stateDir, ".env"), "MINIPIBOT_EASE_BRIDGE=0\nMINIPIBOT_MEMORY_WARN_MIB=300\n");
	fs.writeFileSync(path.join(stateDir, "pairings.json"), '{"admins":["admin"]}');
	const files = fs.readdirSync(stateDir);
	const preview = await runJson(["config", "check", "--set", "memory.warnMib", "410", "--set", "memory.maxMib", "450", "--set", "ease.bridgeEnabled", "1"]);
	assert.equal(preview.code, EXIT.ok);
	assert.match(preview.stdout, /memory\.warnMib/);
	assert.match(preview.stdout, /MINIPIBOT_EASE_BRIDGE/);
	assert.match(preview.stdout, /MINIPIBOT_MEMORY_WARN_MIB/);
	assert.match(preview.stdout, /memory\.typo/);
	assert.match(preview.stdout, /pairings\.json/);
	assert.doesNotMatch(preview.stdout, /private-check-value|hidden/);
	assert.equal(fs.readFileSync(file, "utf8"), fixture);
	assert.deepEqual(fs.readdirSync(stateDir), files);
	assert.equal(process.env.MINIPIBOT_EASE_BRIDGE, undefined);
	const conflict = await run(["config", "check", "--set", "memory.maxMib", "310"]);
	assert.equal(conflict.code, EXIT.error);
	assert.match(conflict.stderr, /memory.maxMib/);
	const unset = await run(["config", "check", "--unset", "memory.warnMib"]);
	assert.match(unset.stdout, /memory.warnMib.*未设置/);
	assert.match(unset.stdout, /MINIPIBOT_MEMORY_WARN_MIB/);
	const trailing = await run(["config", "check", "--json"]);
	assert.equal(JSON.parse(trailing.stdout).ok, true);
	assert.equal((await run(["config", "check", "--set", "pairing.admins", "[]"])).code, EXIT.error);
	fs.writeFileSync(file, '{"memory":{"guardEnabled":"private-check-value"}');
	const invalid = await runJson(["config", "check"]);
	assert.equal(invalid.code, EXIT.error);
	assert.match(invalid.stdout, /config\.json/);
	assert.doesNotMatch(invalid.stdout, /private-check-value/);
	assert.deepEqual(fs.readdirSync(stateDir), files);
});

test("config check --jobs：只读迁移预演保留原任务和运营参数，阻断重名和目标冲突", async (t) => {
	const { stateDir, run } = createHarness(t);
	const jobs = path.join(stateDir, "jobs.json");
	const config = path.join(stateDir, "config.json");
	const task = { name: "daily", intervalMs: 60_000, prompt: "private-job-prompt" };
	const original = JSON.stringify({ jobs: { maxActive: 2 } });
	fs.writeFileSync(config, original);
	fs.writeFileSync(jobs, JSON.stringify({ jobs: [task] }));
	const result = await run(["config", "check", "--jobs"]);
	assert.equal(result.code, EXIT.ok);
	assert.match(result.stdout, /jobs\.list/);
	assert.doesNotMatch(result.stdout, /private-job-prompt/);
	assert.equal((await run(["config", "check", "--jobs"])).stdout, result.stdout);
	assert.equal(fs.readFileSync(config, "utf8"), original);
	assert.equal(fs.readFileSync(jobs, "utf8"), JSON.stringify({ jobs: [task] }));
	fs.writeFileSync(jobs, JSON.stringify({ jobs: [task, task] }));
	assert.match((await run(["config", "check", "--jobs"])).stderr, /重名/);
	fs.writeFileSync(jobs, JSON.stringify({ jobs: [task] }));
	fs.writeFileSync(config, JSON.stringify({ jobs: { list: [{ ...task, intervalMs: 90_000 }] } }));
	assert.match((await run(["config", "check", "--jobs"])).stderr, /冲突/);
});

test("配置清单与开关：来源、跨文件覆盖、密钥隐藏和写入校验", async (t) => {
	const { stateDir, run } = createHarness(t);
	const envKey = "MINIPIBOT_MEMORY_GUARD";
	const old = process.env[envKey];
	t.after(() => { if (old === undefined) delete process.env[envKey]; else process.env[envKey] = old; });
	delete process.env[envKey];
	fs.writeFileSync(path.join(stateDir, ".env"), `${envKey}=0\nWECOM_BOT_SECRET=private-test-secret\n`);
	fs.writeFileSync(path.join(stateDir, "channels.json"), JSON.stringify({ channels: { wecom: { secret: "other-secret" } } }));
	fs.writeFileSync(path.join(stateDir, "config.json"), JSON.stringify({ memory: { guardEnabled: true }, pairing: { admins: ["admin"] } }));
	const files = await run(["config", "files"]);
	assert.equal(files.code, EXIT.ok);
	assert.match(files.stdout, /channels\.json/);
	assert.match(files.stdout, /WECOM_BOT_SECRET/);
	assert.doesNotMatch(files.stdout, /private-test-secret|other-secret/);
	const switches = await run(["config", "switches", "memory.guardEnabled"]);
	assert.equal(switches.code, EXIT.ok);
	assert.match(switches.stdout, /memory.guardEnabled.*false.*\.env.*MINIPIBOT_MEMORY_GUARD/);
	const channel = await run(["channel", "wecom"]);
	assert.match(channel.stdout, /priv\*\*\*/);
	assert.doesNotMatch(channel.stdout, /othe\*\*\*|private-test-secret/);
	assert.equal((await run(["config", "set", "ease.bridgeEnabled", "true"])).code, EXIT.ok);
	assert.equal((await run(["config", "set", "memory.shedCoding", "1"])).code, EXIT.ok);
	assert.equal((await run(["config", "set", "swarm.enabled", "true"])).code, EXIT.error);
	assert.equal((await run(["config", "set", "ease.bridgePollMs", "1"])).code, EXIT.error);
	assert.equal((await run(["config", "set", "memory.candidates", "true"])).code, EXIT.error);
	assert.equal((await run(["config", "set", "pairing.admins", "[]"])).code, EXIT.error);
	assert.match((await run(["config", "switches", "MINIPIBOT_EASE_BRIDGE"])).stdout, /ease.bridgeEnabled.*true.*config\.json/);
	const doc = JSON.parse(fs.readFileSync(path.join(stateDir, "config.json"), "utf8"));
	assert.equal(doc.ease.bridgeEnabled, true);
	assert.equal(doc.memory.shedCoding, true);
	assert.deepEqual(doc.pairing.admins, ["admin"]);
	assert.equal(doc.swarm, undefined);
	delete process.env[envKey];
	fs.writeFileSync(path.join(stateDir, ".env"), "");
	assert.equal((await run(["config", "set", "memory.warnMib", "395"])).code, EXIT.error);
	assert.equal(JSON.parse(fs.readFileSync(path.join(stateDir, "config.json"), "utf8")).memory.warnMib, undefined);
});

test("config set media.*：生图计费门与额度键可经 CLI 设置（多模型自适应切换）", async (t) => {
	const { stateDir, run } = createHarness(t);

	const enabled = await run(["config", "set", "media.enabled", "true"]);
	assert.equal(enabled.code, EXIT.ok);

	const quota = await run(["config", "set", "media.maxActionsPerDay", "20"]);
	assert.equal(quota.code, EXIT.ok);

	const approval = await run(["config", "set", "media.generateApproval", "true"]);
	assert.equal(approval.code, EXIT.ok);

	const doc = JSON.parse(fs.readFileSync(path.join(stateDir, "config.json"), "utf8")) as {
		media?: Record<string, unknown>;
	};
	assert.equal(doc.media?.enabled, true);
	assert.equal(doc.media?.maxActionsPerDay, 20);
	assert.equal(doc.media?.generateApproval, true);
});

test("未知命令：bogus-cmd 返回退出码 2 且 stderr 含「未知命令」", async (t) => {
	const { run } = createHarness(t);
	const res = await run(["bogus-cmd"]);
	assert.equal(res.code, EXIT.usage);
	assert.ok(res.stderr.includes("未知命令"));
});

test("帮助渲染：--help 返回 2、help 返回 0、--help job 返回 0 且含 minipibot job", async (t) => {
	const { run } = createHarness(t);

	const flagHelp = await run(["--help"]);
	assert.equal(flagHelp.code, EXIT.usage);
	assert.ok(flagHelp.stdout.includes("MiniPiBot CLI"));

	const verbHelp = await run(["help"]);
	assert.equal(verbHelp.code, EXIT.ok);
	assert.ok(verbHelp.stdout.includes("MiniPiBot CLI"));

	const jobHelp = await run(["--help", "job"]);
	assert.equal(jobHelp.code, EXIT.ok);
	assert.ok(jobHelp.stdout.includes("minipibot job"));
});

test("脱敏与权限：setup channel wecom 写 0600，--json channel wecom 不含明文 secret", async (t) => {
	const { stateDir, run, runJson } = createHarness(t);

	const setRes = await run([
		"setup",
		"channel",
		"wecom",
		"--bot-id",
		"bid",
		"--secret",
		"supersecret123",
		"--notify-chatid",
		"cx",
	]);
	assert.equal(setRes.code, EXIT.ok);

	const channelsFile = path.join(stateDir, "channels.json");
	assert.ok(fs.existsSync(channelsFile));
	assert.equal(fs.statSync(channelsFile).mode & 0o777, 0o600);

	const shown = await runJson(["channel", "wecom"]);
	assert.equal(shown.code, EXIT.ok);
	assert.equal(shown.json.ok, true);
	assert.ok(!shown.stdout.includes("supersecret123"), "stdout 不得包含明文 secret");
	assert.match(shown.stdout, /\*\*\*/);
});

test("顶层 --version：返回退出码 0 且 stdout 含 minipibot", async (t) => {
	const { run } = createHarness(t);
	const res = await run(["--version"]);
	assert.equal(res.code, EXIT.ok);
	assert.ok(res.stdout.includes("minipibot"));
});

test("未知全局选项与未知子命令均返回退出码 2（R1.3/R1.4）", async (t) => {
	const { run } = createHarness(t);
	const badGlobal = await run(["--bogus-global", "model"]);
	assert.equal(badGlobal.code, EXIT.usage);
	assert.ok(badGlobal.stderr.includes("未知全局选项"));

	const badSub = await run(["model", "nonexistent-sub"]);
	assert.equal(badSub.code, EXIT.usage);
	assert.ok(badSub.stderr.includes("未知"));
});

test("session clear --scope：按真实 sanitizeId(chatKey) 定位并清理对应目录", async (t) => {
	const { stateDir, run } = createHarness(t);
	const chatKey = "bot1:u:alice";
	const realDir = path.join(stateDir, "sessions", sanitizeId(chatKey));
	fs.mkdirSync(realDir, { recursive: true });
	fs.writeFileSync(path.join(realDir, "s1.jsonl"), '{"role":"user"}\n');

	const res = await run(["--yes", "session", "clear", "--scope", chatKey]);
	assert.equal(res.code, EXIT.ok);
	assert.ok(!fs.existsSync(realDir));
});

test("status：launcher.pid（start.sh 脚本托管）存活进程应报运行中，无存活 pid 记录才报已停止", async (t) => {
	const { stateDir, run, runJson } = createHarness(t);

	// 无任何 pid 记录 → 已停止（LSB 退出码 3）
	const stopped = await run(["status"]);
	assert.equal(stopped.code, EXIT.notRunning);
	assert.match(stopped.stdout, /已停止/);

	// 脚本托管形态：launcher.pid 指向存活进程（用测试进程自身）→ 运行中（退出码 0）
	fs.writeFileSync(path.join(stateDir, "launcher.pid"), `${process.pid} Mon_Dec_7_21:11:58_2026_test`);
	const live = await runJson(["status"]);
	assert.equal(live.code, EXIT.ok);
	assert.equal(live.json.ok, true);
	const data = live.json.data as { running: boolean; pid?: number; backend: string };
	assert.equal(data.running, true);
	assert.equal(data.pid, process.pid);
	const liveText = await run(["status"]);
	assert.match(liveText.stdout, /运行中/);

	// 服务 pid 文件（死 pid）不遮蔽 launcher 判定：minipibot.pid 失效仍回退 launcher.pid
	const exited = spawnSync(process.execPath, ["-e", ""]);
	const deadPid = exited.pid ?? 0;
	assert.ok(deadPid > 0);
	fs.writeFileSync(path.join(stateDir, "minipibot.pid"), String(deadPid));
	const fallback = await runJson(["status"]);
	assert.equal(fallback.code, EXIT.ok);
	assert.equal((fallback.json.data as { running: boolean; pid?: number }).pid, process.pid);
});

test("resolveOperatorExecutable: 解析链 = 运行记录 → 显式 env → 落盘记录 → stateDir/bin → repo dist", (t) => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mpb-opexe-"));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	const savedEnv = process.env.MINIPIBOT_COMPILED_EXECUTABLE;
	t.after(() => {
		if (savedEnv === undefined) delete process.env.MINIPIBOT_COMPILED_EXECUTABLE;
		else process.env.MINIPIBOT_COMPILED_EXECUTABLE = savedEnv;
	});
	delete process.env.MINIPIBOT_COMPILED_EXECUTABLE;

	const base = fakeConfig(path.join(dir, "state"));
	const repo = path.join(dir, "repo");
	fs.mkdirSync(repo, { recursive: true });
	const config = { ...base, repoDir: repo };

	// 1) 全链落空（源码部署形态）→ undefined
	assert.equal(resolveOperatorExecutable(config), undefined);

	// 2) repo dist 兜底（scripts/build.sh 产物）
	const distBin = path.join(repo, "dist", "minipibot");
	fs.mkdirSync(path.dirname(distBin), { recursive: true });
	fs.writeFileSync(distBin, "#!/bin/sh\n");
	fs.chmodSync(distBin, 0o755);
	assert.equal(resolveOperatorExecutable(config), distBin);

	// 3) stateDir/bin 优先于 repo dist
	const binBin = path.join(config.stateDir, "bin", "minipibot");
	fs.mkdirSync(path.dirname(binBin), { recursive: true });
	fs.writeFileSync(binBin, "#!/bin/sh\n");
	fs.chmodSync(binBin, 0o755);
	assert.equal(resolveOperatorExecutable(config), binBin);

	// 4) 落盘部署记录优先于已知安装位置（服务已停的安装面）
	const installedBin = path.join(dir, "installed", "minipibot");
	fs.mkdirSync(path.dirname(installedBin), { recursive: true });
	fs.writeFileSync(installedBin, "#!/bin/sh\n");
	fs.chmodSync(installedBin, 0o755);
	fs.mkdirSync(config.stateDir, { recursive: true });
	fs.writeFileSync(
		path.join(config.stateDir, "service-deployment.json"),
		JSON.stringify({ pid: 123, identity: "x", executable: installedBin }),
	);
	assert.equal(resolveOperatorExecutable(config), installedBin);

	// 5) 显式 env 权威：压过落盘记录与发现位置；指向不存在的文件也如实返回（后续步骤报具体错）
	const envBin = path.join(dir, "custom", "minipibot");
	process.env.MINIPIBOT_COMPILED_EXECUTABLE = envBin;
	assert.equal(resolveOperatorExecutable(config), envBin);
});
