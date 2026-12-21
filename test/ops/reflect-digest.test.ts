/**
 * scripts/reflect-digest.sh 行为测试（BRD 闭环采集改道：docs/brd/_digest/<date>.md → <stateDir>/lessons.md）：
 *  - 采集目标路径：仓库零新文件，lessons.md 出现当日小节
 *  - 每日一条幂等：同一天重跑不重复追加（小节唯一、文件内容不变）
 *  - 无素材不追加：日志/账本/git/记忆全无内容时文件保持干净
 *  - 容错路径：状态目录不存在/不可写/落在文件下 → 告警 + 退 0，不失败
 *  - 多日期追加：不同日期各一节，顺序追加
 *  - 扫描守卫：脚本文本不得再出现 docs/brd/_digest 写路径（回归防线）
 */
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { isWindows, skipUnless } from "../helpers.ts";

const SCRIPT = path.resolve(import.meta.dirname, "../../scripts/reflect-digest.sh");
const REPO = path.resolve(import.meta.dirname, "../..");

let bash = "/bin/bash";
try {
	execFileSync(bash, ["-c", "exit 0"], { stdio: "ignore" });
} catch {
	bash = "";
}
const canBash = Boolean(bash) && !isWindows;

function runScript(stateDir: string, repo: string, args: string[] = []): { stdout: string; stderr: string; code: number } {
	const r = spawnSync(bash, [SCRIPT, ...args], {
		cwd: REPO, encoding: "utf8", timeout: 30_000,
		env: { ...process.env, MINIPIBOT_STATE_DIR: stateDir, MINIPIBOT_REFLECT_REPO: repo },
	});
	return { stdout: r.stdout ?? "", stderr: r.stderr ?? "", code: r.status ?? -1 };
}

function makeState(dir: string, { logLines = [] as string[], ledger = [] as string[] } = {}): void {
	mkdirSync(path.join(dir, "logs"), { recursive: true });
	mkdirSync(path.join(dir, "memories"), { recursive: true });
	if (logLines.length) writeFileSync(path.join(dir, "logs/minipibot.log"), logLines.join("\n") + "\n");
	if (ledger.length) writeFileSync(path.join(dir, "evolution.jsonl"), ledger.join("\n") + "\n");
}

/** 临时 git 仓库：一个有提交、无远端；dirty=true 时追加一个未提交变更。 */
function makeRepo(dir: string, { dirty = false } = {}): void {
	execFileSync("git", ["init", "-q"], { cwd: dir, stdio: "ignore" });
	execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir, stdio: "ignore" });
	execFileSync("git", ["config", "user.name", "test"], { cwd: dir, stdio: "ignore" });
	writeFileSync(path.join(dir, "base.txt"), "base\n");
	execFileSync("git", ["add", "base.txt"], { cwd: dir, stdio: "ignore" });
	execFileSync("git", ["commit", "-qm", "init"], { cwd: dir, stdio: "ignore" });
	if (dirty) writeFileSync(path.join(dir, "base.txt"), "base\nmodified\n");
}

/** 仓库文件清单（不含 .git），用于断言「仓库零新文件」。 */
function repoFiles(repo: string): string[] {
	const out: string[] = [];
	const walk = (dir: string, prefix: string): void => {
		for (const entry of execFileSync("ls", ["-A", dir], { encoding: "utf8" }).split("\n").filter(Boolean)) {
			const full = path.join(dir, entry);
			if (entry === ".git") continue;
			const rel = prefix ? `${prefix}/${entry}` : entry;
			if (execFileSync("stat", ["-c", "%F", full], { encoding: "utf8" }).trim() === "directory") walk(full, rel);
			else out.push(rel);
		}
	};
	walk(repo, "");
	return out.sort();
}

const DAY1 = "2026-12-21";
const DAY2 = "2026-12-20";

test("采集目标改道：仓库零新文件，素材追加到 <stateDir>/lessons.md 当日小节", { ...skipUnless(canBash, "需要 bash") }, () => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-reflect-"));
	try {
		makeState(dir, {
			logLines: ["2026-12-21T10:01:00.000Z [error] ECONNREFUSED connect 127.0.0.1:8080"],
			ledger: ['{"kind":"correction","note":"x","at":"2026-12-21T09:00:00Z"}'],
		});
		const repo = path.join(dir, "repo");
		mkdirSync(repo);
		makeRepo(repo, { dirty: true });
		const before = repoFiles(repo);

		const r = runScript(dir, repo, [DAY1]);
		assert.equal(r.code, 0, `stderr: ${r.stderr}`);
		assert.match(r.stdout, /已追加/);

		// lessons.md 在状态目录，且含当日小节
		const out = path.join(dir, "lessons.md");
		assert.ok(existsSync(out), "lessons.md 应创建于状态目录");
		const body = readFileSync(out, "utf8");
		assert.ok(body.includes(`## ${DAY1}`), "应含当日小节标题");
		assert.ok(body.includes("日志错误/告警聚合"), "应含日志素材条目");
		assert.ok(body.includes("Git 状态异常"), "应含 git 素材条目");

		// 仓库零新文件
		assert.deepEqual(repoFiles(repo), before, "仓库不应出现任何新文件（含 docs/brd/_digest）");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("每日一条幂等：同一天重跑不重复追加", { ...skipUnless(canBash, "需要 bash") }, () => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-reflect-"));
	try {
		makeState(dir, { logLines: ["2026-12-21T10:01:00.000Z [error] boom"] });
		const repo = path.join(dir, "repo");
		mkdirSync(repo);
		makeRepo(repo, { dirty: true });

		const r1 = runScript(dir, repo, [DAY1]);
		assert.equal(r1.code, 0);
		const first = readFileSync(path.join(dir, "lessons.md"), "utf8");
		assert.equal((first.match(/^## /gm) ?? []).length, 1, "首次应只有一个小节");

		const r2 = runScript(dir, repo, [DAY1]);
		assert.equal(r2.code, 0);
		assert.match(r2.stdout, /幂等跳过/);
		const second = readFileSync(path.join(dir, "lessons.md"), "utf8");
		assert.equal(second, first, "重跑后文件内容应逐字节一致");
		assert.equal((second.match(/^## /gm) ?? []).length, 1, "重跑后仍只有一个当日小节");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("无素材不追加：日志/账本/git/记忆全无内容时文件保持干净", { ...skipUnless(canBash, "需要 bash") }, () => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-reflect-"));
	try {
		mkdirSync(path.join(dir, "state"));
		// 无日志、无账本、无记忆变更；仓库干净（有提交、无变更、无远端）
		const repo = path.join(dir, "repo");
		mkdirSync(repo);
		makeRepo(repo);

		const r = runScript(path.join(dir, "state"), repo, [DAY1]);
		assert.equal(r.code, 0);
		assert.match(r.stdout, /无对 MiniPiBot 有用的素材/);
		assert.ok(!existsSync(path.join(dir, "state/lessons.md")), "无素材时不应创建 lessons.md");

		// 预置已有文件（含其他日期小节）也不应被改动
		const out = path.join(dir, "state/lessons.md");
		writeFileSync(out, `## ${DAY2}\n\n- 旧素材\n`);
		const before = readFileSync(out, "utf8");
		const r2 = runScript(path.join(dir, "state"), repo, [DAY1]);
		assert.equal(r2.code, 0);
		assert.equal(readFileSync(out, "utf8"), before, "无素材时已有文件应原样保留");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("容错路径：状态目录不存在/不可写/落在文件下 → 告警 + 退 0", { ...skipUnless(canBash, "需要 bash") }, () => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-reflect-"));
	try {
		const repo = path.join(dir, "repo");
		mkdirSync(repo);
		makeRepo(repo, { dirty: true });

		// 不存在
		const r1 = runScript(path.join(dir, "no-such-state"), repo, [DAY1]);
		assert.equal(r1.code, 0, "状态目录不存在时不得失败");
		assert.match(r1.stderr, /状态目录不存在/);

		// 路径落在文件下
		const file = path.join(dir, "afile");
		writeFileSync(file, "x");
		const r2 = runScript(path.join(file, "sub"), repo, [DAY1]);
		assert.equal(r2.code, 0);
		assert.match(r2.stderr, /状态目录不存在/);

		// 目录只读
		const ro = path.join(dir, "ro");
		mkdirSync(ro);
		chmodSync(ro, 0o500);
		try {
			const r3 = runScript(ro, repo, [DAY1]);
			assert.equal(r3.code, 0, "状态目录不可写时不得失败");
			assert.match(r3.stderr, /状态目录不可写/);
		} finally {
			chmodSync(ro, 0o700);
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("多日期追加：不同日期各一节、顺序追加、互不干扰", { ...skipUnless(canBash, "需要 bash") }, () => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-reflect-"));
	try {
		makeState(dir, { logLines: ["2026-12-21T10:01:00.000Z [error] boom"] });
		const repo = path.join(dir, "repo");
		mkdirSync(repo);
		makeRepo(repo, { dirty: true });

		// 先追加更晚日期、再追加更早日期，两节都应存在
		runScript(dir, repo, [DAY1]);
		runScript(dir, repo, [DAY2]);
		const body = readFileSync(path.join(dir, "lessons.md"), "utf8");
		const sections = body.match(/^## /gm) ?? [];
		assert.deepEqual(sections, ["## ", "## "]);
		assert.ok(body.indexOf(`## ${DAY1}`) < body.indexOf(`## ${DAY2}`), "按追加顺序排列");
		// 补跑 DAY1 不影响 DAY2 小节
		runScript(dir, repo, [DAY1]);
		const after = readFileSync(path.join(dir, "lessons.md"), "utf8");
		assert.equal((after.match(/^## /gm) ?? []).length, 2);
		assert.equal(after, body);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("扫描守卫：采集脚本不再写 docs/brd/_digest（改道后零残留）", { ...skipUnless(canBash, "需要 bash") }, () => {
	const script = readFileSync(SCRIPT, "utf8");
	assert.ok(!script.includes("_digest"), "脚本不得再引用 docs/brd/_digest 写路径");
	assert.ok(!script.includes("docs/brd"), "脚本不得再写仓库 docs/brd 目录");
	assert.ok(script.includes("lessons.md"), "脚本应以 <stateDir>/lessons.md 为目标");
	assert.ok(script.includes('${MINIPIBOT_STATE_DIR:-$HOME/.minipibot}'), "stateDir 必须走运行时配置解析，不得硬编码");
});
