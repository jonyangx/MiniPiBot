/**
 * scripts/reflect-digest.sh 行为测试（BRD 闭环采集改道：docs/brd/_digest/<date>.md → <stateDir>/lessons.md）：
 *  - 采集目标路径：仓库零新文件，lessons.md 出现当日小节
 *  - 每日一条幂等：同一天重跑不重复追加（小节唯一、文件内容不变）
 *  - 无素材不追加：日志/账本/git/记忆全无内容时文件保持干净
 *  - 容错路径：状态目录不存在/不可写/落在文件下 → 告警 + 退 0，不失败
 *  - 多日期追加：不同日期各一节，顺序追加
 *  - 摩擦信号（BRD-042 R6）：三种契约行聚合计数入当日节 / 无契约行零噪声 / 同日重跑幂等 /
 *    当日节先建摩擦后发时查重补入节尾 / 查重按节作用域（非末节不回插，他节 bullet 不误判）
 *  - 扫描守卫：脚本文本不得再出现 docs/brd/_digest 写路径（回归防线）
 */
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

/**
 * BRD-042 R6 摩擦信号 fixture：三种契约行 + 两类噪声行（INFO 级同 tag / 窗口外日期）+ 无关告警。
 * 契约行 = src/infra/logger.ts 实际落盘形态："<ISO UTC> [WARN] [script] <tag> <JSON>"（对象 JSON.stringify，tag 与 { 间一空格）。
 * 时间戳取 10:00–11:30 UTC：在 ±10h..+12h 时区偏移下均落在 $DATE 本地日窗口内（窗口按运行机时区换算 UTC 边界）。
 */
function frictionLogLines(day: string): string[] {
  return [
    `${day}T10:00:00.000Z [WARN] [script] sensitive-rejected {"layer":"script","pattern":".env","line":12}`,
    `${day}T10:05:00.000Z [INFO] [script] sensitive-rejected {"layer":"args","pattern":".env","line":3}`,
    `2026-12-19T10:00:00.000Z [WARN] [script] sensitive-rejected {"layer":"script","pattern":"shadow","line":1}`,
    `${day}T10:10:00.000Z [WARN] [script] sensitive-rejected {"layer":"args","pattern":"shadow","line":40}`,
    `${day}T10:15:00.000Z [WARN] [script] harddeny-rejected {"layer":"script","word":"dd"}`,
    `${day}T11:20:00.000Z [WARN] [script] wrapper-redirected {"skill":"weoa-todo"}`,
    `${day}T11:25:00.000Z [WARN] unrelated message`,
  ];
}

const FRICTION_BULLET =
  "- 摩擦信号：敏感拒绝 2 次（首个命中 pattern `.env`）/ 硬拒 1 次（词 `dd`）/ 包装改道 1 次（skill `weoa-todo`）——按判据自修或升格固化，勿逐条复卡。";

test("摩擦信号采集：三种契约行聚合计数入当日节，噪声行不计，仅摩擦亦可成节", { ...skipUnless(canBash, "需要 bash") }, () => {
  const dir = mkdtempSync(path.join(tmpdir(), "mpb-reflect-"));
  try {
    makeState(dir, { logLines: frictionLogLines(DAY1) });
    const repo = path.join(dir, "repo");
    mkdirSync(repo);
    makeRepo(repo); // 干净仓库：无 git 素材，当日素材仅摩擦 bullet
    const r = runScript(dir, repo, [DAY1]);
    assert.equal(r.code, 0, `stderr: ${r.stderr}`);
    assert.match(r.stdout, /已追加/);

    const out = path.join(dir, "lessons.md");
    assert.ok(existsSync(out), "仅摩擦素材也应创建 lessons.md");
    const body = readFileSync(out, "utf8");
    assert.ok(body.includes(`## ${DAY1}`), "应含当日小节标题");
    assert.ok(body.includes(FRICTION_BULLET), `应含逐字模板 bullet（含首个 pattern/word/skill 采样），实际：\n${body}`);
    assert.equal((body.match(/摩擦信号/g) ?? []).length, 1, "摩擦 bullet 恰一条");
    assert.ok(!body.includes("日志错误/告警聚合"), "契约行不含错误关键词，不得混入其他素材条目");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("摩擦信号零噪声：日志无契约行时不产出摩擦 bullet", { ...skipUnless(canBash, "需要 bash") }, () => {
  const dir = mkdtempSync(path.join(tmpdir(), "mpb-reflect-"));
  try {
    makeState(dir, { logLines: ["2026-12-21T10:01:00.000Z [error] boom"] });
    const repo = path.join(dir, "repo");
    mkdirSync(repo);
    makeRepo(repo, { dirty: true });
    const r = runScript(dir, repo, [DAY1]);
    assert.equal(r.code, 0);
    assert.match(r.stdout, /已追加/);
    const body = readFileSync(path.join(dir, "lessons.md"), "utf8");
    assert.ok(body.includes("日志错误/告警聚合"), "其他素材正常采集");
    assert.ok(!body.includes("摩擦信号"), "三种事件皆零时不得出现摩擦 bullet");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("摩擦信号同日重跑幂等：不重复追加，文件逐字节一致", { ...skipUnless(canBash, "需要 bash") }, () => {
  const dir = mkdtempSync(path.join(tmpdir(), "mpb-reflect-"));
  try {
    makeState(dir, { logLines: ["2026-12-21T10:01:00.000Z [error] boom", ...frictionLogLines(DAY1)] });
    const repo = path.join(dir, "repo");
    mkdirSync(repo);
    makeRepo(repo, { dirty: true });

    const r1 = runScript(dir, repo, [DAY1]);
    assert.equal(r1.code, 0);
    const first = readFileSync(path.join(dir, "lessons.md"), "utf8");
    assert.equal((first.match(/摩擦信号/g) ?? []).length, 1, "首次恰一条 bullet");

    const r2 = runScript(dir, repo, [DAY1]);
    assert.equal(r2.code, 0);
    assert.match(r2.stdout, /摩擦信号已记录，幂等跳过/);
    const second = readFileSync(path.join(dir, "lessons.md"), "utf8");
    assert.equal(second, first, "重跑后文件应逐字节一致");
    assert.equal((second.match(/^## /gm) ?? []).length, 1, "重跑后仍只有一个小节");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("摩擦信号补入：当日节先建、摩擦后发 → 追加前查重补入节尾（不新增小节）", { ...skipUnless(canBash, "需要 bash") }, () => {
  const dir = mkdtempSync(path.join(tmpdir(), "mpb-reflect-"));
  try {
    const logPath = path.join(dir, "logs/minipibot.log");
    makeState(dir, { logLines: ["2026-12-21T10:01:00.000Z [error] boom"] });
    const repo = path.join(dir, "repo");
    mkdirSync(repo);
    makeRepo(repo, { dirty: true });

    // 首跑：仅错误素材，节内无摩擦 bullet
    const r1 = runScript(dir, repo, [DAY1]);
    assert.equal(r1.code, 0);
    assert.ok(!readFileSync(path.join(dir, "lessons.md"), "utf8").includes("摩擦信号"));

    // 当日稍后发生摩擦（埋点落日志），同日重跑 → 查重后补入当日节尾
    appendFileSync(logPath, frictionLogLines(DAY1).join("\n") + "\n");
    const r2 = runScript(dir, repo, [DAY1]);
    assert.equal(r2.code, 0, `stderr: ${r2.stderr}`);
    assert.match(r2.stdout, /摩擦信号已补入/);
    const body = readFileSync(path.join(dir, "lessons.md"), "utf8");
    assert.equal((body.match(/^## /gm) ?? []).length, 1, "补入不得新增小节");
    assert.equal((body.match(/摩擦信号/g) ?? []).length, 1, "补入后恰一条 bullet");
    assert.ok(body.trimEnd().endsWith(FRICTION_BULLET), "bullet 应位于当日节末尾");

    // 第三跑：查重命中，不再补入
    const r3 = runScript(dir, repo, [DAY1]);
    assert.equal(r3.code, 0);
    assert.match(r3.stdout, /摩擦信号已记录，幂等跳过/);
    assert.equal(readFileSync(path.join(dir, "lessons.md"), "utf8"), body, "查重命中后文件不变");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("摩擦信号查重按节作用域：他节 bullet 不误判已记录，非末节当日不回插", { ...skipUnless(canBash, "需要 bash") }, () => {
  const dir = mkdtempSync(path.join(tmpdir(), "mpb-reflect-"));
  try {
    const logPath = path.join(dir, "logs/minipibot.log");
    makeState(dir, {
      logLines: [
        "2026-12-21T10:01:00.000Z [error] boom-day1",
        "2026-12-20T10:01:00.000Z [error] boom-day2",
        ...frictionLogLines(DAY2),
      ],
    });
    const repo = path.join(dir, "repo");
    mkdirSync(repo);
    makeRepo(repo);

    runScript(dir, repo, [DAY1]); // DAY1 节：仅错误素材（日志中尚无 DAY1 契约行）
    runScript(dir, repo, [DAY2]); // DAY2 节：含 DAY2 摩擦 bullet（文件末节）
    const body = readFileSync(path.join(dir, "lessons.md"), "utf8");
    assert.equal((body.match(/^## /gm) ?? []).length, 2, "两日期各一节");
    assert.equal((body.match(/摩擦信号/g) ?? []).length, 1, "仅 DAY2 节含 bullet");

    // DAY1 当日发生摩擦，重跑 DAY1：DAY1 节内无 bullet（DAY2 节的 bullet 不得误判），
    // 但 DAY1 节已非文件末节 → 不回插（当日记录已闭合）
    appendFileSync(logPath, frictionLogLines(DAY1).join("\n") + "\n");
    const r3 = runScript(dir, repo, [DAY1]);
    assert.equal(r3.code, 0);
    assert.match(r3.stdout, /非文件末节/);
    assert.equal(readFileSync(path.join(dir, "lessons.md"), "utf8"), body, "非末节当日文件保持不变");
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

/* ---------------- BRD-043 R9：当日会话活动摘要素材源 ---------------- */

function writeSessionIndex(stateDir: string, dirName: string, over: Partial<{ turns: number; tokens: number; lastActiveAt: number }> = {}): void {
	const sessionsDir = path.join(stateDir, "sessions", dirName);
	mkdirSync(sessionsDir, { recursive: true });
	// lastActiveAt 缺省 = 今天（本地时区当天）。
	writeFileSync(path.join(sessionsDir, "index.json"), JSON.stringify({
		version: 1, turns: over.turns ?? 5, tokens: over.tokens ?? 1200, costUsd: 0.01,
		lastActiveAt: over.lastActiveAt ?? Date.now(),
	}));
}

test("BRD-043 R9: 当日活跃会话产出会话摘要 bullet（脱敏 key + 轮数 + tokens）", { ...skipUnless(canBash, "需要 bash") }, () => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-reflect-r9-"));
	try {
		makeState(dir, { logLines: [] });
		writeSessionIndex(dir, "bot-u-alice-a1b2c3d4e5", { turns: 12, tokens: 45000 });
		const repo = path.join(dir, "repo");
		mkdirSync(repo);
		makeRepo(repo);
		const r = runScript(dir, repo, []);
		assert.equal(r.code, 0, `stderr: ${r.stderr}`);
		const body = readFileSync(path.join(dir, "lessons.md"), "utf8");
		assert.match(body, /- 当日活跃会话 1 个/, "会话摘要 bullet 出现");
		assert.match(body, /bot-u-alice-a1b2c3d4e5 · 12 轮 · 45\.0k tokens/, "行含脱敏 key + 轮数 + tokens");
		assert.doesNotMatch(body, /userid|:u:/, "chatKey/userid 原文不入 lessons");
		// 幂等：同日重跑不重复。
		const before = readFileSync(path.join(dir, "lessons.md"), "utf8");
		runScript(dir, repo, []);
		assert.equal(readFileSync(path.join(dir, "lessons.md"), "utf8"), before, "同日重跑幂等（会话 bullet 随节跳过）");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("BRD-043 R9: 无当日活跃会话零噪声（不产出空节）", { ...skipUnless(canBash, "需要 bash") }, () => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-reflect-r9-"));
	try {
		makeState(dir, { logLines: [] });
		// 会话存在但 lastActiveAt = 昨天。
		writeSessionIndex(dir, "bot-u-old-0000000000", { lastActiveAt: Date.now() - 26 * 3_600_000 });
		const repo = path.join(dir, "repo");
		mkdirSync(repo);
		makeRepo(repo);
		const r = runScript(dir, repo, []);
		assert.equal(r.code, 0);
		assert.match(r.stdout, /无对 MiniPiBot 有用的素材/);
		assert.ok(!existsSync(path.join(dir, "lessons.md")), "无素材不建文件");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("BRD-043 R9: 会话活跃度有界（>8 会话汇总计数仅列前 8）", { ...skipUnless(canBash, "需要 bash") }, () => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-reflect-r9-"));
	try {
		makeState(dir, { logLines: [] });
		for (let i = 0; i < 10; i++) writeSessionIndex(dir, `bot-u-s${i}-aaaaaaaa`, { turns: i + 1, tokens: 500 });
		const repo = path.join(dir, "repo");
		mkdirSync(repo);
		makeRepo(repo);
		const r = runScript(dir, repo, []);
		assert.equal(r.code, 0);
		const body = readFileSync(path.join(dir, "lessons.md"), "utf8");
		assert.match(body, /当日活跃会话 10 个/, "计数含全部");
		assert.match(body, /共 10 个活跃会话，仅列前 8/, "超限汇总");
		// 行数有界：会话行（- bot-u- 开头）≤8。
		const sessionLines = body.split("\n").filter((l) => /^  - bot-u-/.test(l));
		assert.equal(sessionLines.length, 8, "每会话一行、上限 8 行");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
