/**
 * F7（BRD-048）回归：reflect-digest.sh 日志错误聚合的 SECRET 打码层（stub 环境实跑）。
 *
 * 缺陷（审查报告 §3.1 F7）：错误行仅做时间戳/UUID/长数字归一后【原样】写入 lessons.md——
 * 错误文本含 URL query token / secret 片段时随反思素材留存（lessons.md 与日志同在 0600
 * state dir，泄漏面虽限本机，但反思素材会被 LLM 消费、可能被复制外带）。项目在
 * src/chat/memory-history.ts:26 已有 SECRET 正则（私钥块 / key=value / Bearer / 知名 token
 * 形态四家族），日志聚合面未复用。
 *
 * 修复契约：聚合管道在归一化【之前】追加打码层（shell 侧 sed -E，家族与 src SECRET 对齐）：
 *   - key=value / key: value（api key / client secret / token / password / passwd / secret /
 *     credential，大小写变体）→ 保留键名打码值（任务口径：打码后仍保留聚合可读性——
 *     同型不同值聚合为一行；src 侧为整段替换〔已屏蔽〕，shell 侧刻意保留键名）；
 *   - Bearer <token> → 打码 token；
 *   - sk-* / AKIA* / gh[pousr]_* / github_pat_* / xox[baprs]-* → 整体打码；
 *   - 私钥块（BEGIN..END 范围）整行打码（src 侧整块打码的逐行形态，fail-safe 同向）。
 * 占位符与 src 侧一致（〔已屏蔽〕）；聚合段 bullet 标注「敏感值已打码」。
 */
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { isWindows, skipUnless } from "../helpers.ts";

const SCRIPT = path.resolve(import.meta.dirname, "../../scripts/reflect-digest.sh");
const DAY = "2026-12-21";

let bash = "/bin/bash";
try {
	execFileSync(bash, ["-c", "exit 0"], { stdio: "ignore" });
} catch {
	bash = "";
}
const canBash = Boolean(bash) && !isWindows;

/** 含 secret 的错误日志 + 一条良性错误行（聚合可读性对照）。 */
const SECRET_LOG_LINES = [
	"2026-12-21T10:01:00.000Z [error] auth failed api_key=sk-abcdefghijklmnop1234 url=https://api.example.com/v1?token=supersecrettoken99",
	"2026-12-21T10:02:00.000Z [error] upstream 401 with Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.abc retry",
	"2026-12-21T10:03:00.000Z [error] db connect failed password: hunter2doctor",
	"2026-12-21T10:03:30.000Z [error] db connect failed TOKEN=\"vault-token-9876543210\" again",
	"2026-12-21T10:04:00.000Z [error] ECONNREFUSED 127.0.0.1:8080 retry now",
];
const SECRET_VALUES = [
	"sk-abcdefghijklmnop1234",
	"supersecrettoken99",
	"eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9",
	"hunter2doctor",
	"vault-token-9876543210",
];

function runScript(stateDir: string, repo: string): { stdout: string; stderr: string; code: number } {
	const r = spawnSync(bash, [SCRIPT, DAY], {
		cwd: repo, encoding: "utf8", timeout: 30_000,
		env: { ...process.env, MINIPIBOT_STATE_DIR: stateDir, MINIPIBOT_REFLECT_REPO: repo },
	});
	return { stdout: r.stdout ?? "", stderr: r.stderr ?? "", code: r.status ?? -1 };
}

function makeFixture(t: import("node:test").TestContext): string {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-reflect-secret-"));
	t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
	mkdirSync(path.join(dir, "logs"), { recursive: true });
	writeFileSync(path.join(dir, "logs/minipibot.log"), SECRET_LOG_LINES.join("\n") + "\n");
	return dir;
}

test("F7：错误聚合先过 SECRET 打码——lessons.md 不含任何 secret 原文，键名与良性主体保留（聚合可读性）", { ...skipUnless(canBash, "需要 bash") }, (t) => {
	const dir = makeFixture(t);
	const r = runScript(dir, dir);
	assert.equal(r.code, 0, `stderr: ${r.stderr}`);
	assert.match(r.stdout, /已追加/, `stdout: ${r.stdout}`);

	const body = readFileSync(path.join(dir, "lessons.md"), "utf8");
	assert.ok(body.includes("## " + DAY), "应含当日小节");
	assert.ok(body.includes("日志错误/告警聚合"), "应含日志素材条目");

	for (const secret of SECRET_VALUES) {
		assert.ok(!body.includes(secret), `lessons.md 不得含 secret 原文: ${secret}`);
	}

	// 打码后仍保留聚合可读性：键名、错误主体、良性行都在；占位符与 src 侧一致。
	assert.ok(body.includes("api_key=〔已屏蔽〕"), "key=value 应保留键名只打码值");
	assert.ok(body.includes("token=〔已屏蔽〕"), "URL query token 应打码且键名保留");
	assert.ok(body.includes("Bearer 〔已屏蔽〕"), "Bearer token 应打码");
	assert.ok(body.includes("password: 〔已屏蔽〕"), "password: value 应打码");
	assert.ok(body.includes("TOKEN=〔已屏蔽〕"), "大写 TOKEN 键名应保留（大小写变体覆盖）");
	assert.ok(body.includes("auth failed"), "错误主体文本应保留");
	assert.ok(body.includes("ECONNREFUSED"), "良性错误行应原样保留");
	assert.ok(body.includes("敏感值已打码"), "聚合 bullet 应标注脱敏事实");

	// 聚合计数不受打码层影响（5 行错误全计入）。
	assert.ok(body.includes("共 5 条"), `计数行应保留 5 条，实际：${body.slice(0, 600)}`);
});

test("F7：打码先于数字归一化——secret 值不被 <n> 洗成归一形态（打码层在归一化之前）", { ...skipUnless(canBash, "需要 bash") }, (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-reflect-secret2-"));
	t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
	mkdirSync(path.join(dir, "logs"), { recursive: true });
	// secret 全数字形态：若归一化先跑，token=12345678901234 会被 <n> 洗掉形态（仍旧泄漏键值关联）；
	// 打码先跑则键值直接断链。
	writeFileSync(path.join(dir, "logs/minipibot.log"), "2026-12-21T10:01:00.000Z [error] otp failed token=1234567890123456\n");
	const r = runScript(dir, dir);
	assert.equal(r.code, 0, `stderr: ${r.stderr}`);
	const body = readFileSync(path.join(dir, "lessons.md"), "utf8");
	assert.ok(!body.includes("1234567890123456"), "全数字 secret 不得原样出现");
	assert.ok(!body.includes("token=<n>"), "全数字 secret 不得借数字归一化变相泄漏");
	assert.ok(body.includes("token=〔已屏蔽〕"), "应打码为占位符（键名保留）");
});
