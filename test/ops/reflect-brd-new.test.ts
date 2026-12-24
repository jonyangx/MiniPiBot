/**
 * F1（BRD-046）回归：scripts/reflect-brd-new.sh 行为测试（stub 临时仓实跑）。
 *
 * 缺陷（审查报告 §3.1 F1）：TEMPLATE.md/INDEX.md 双缺失时 sed 报错、`$F` 被创建为
 * 空文件而脚本无 set -e 继续执行 → 「索引有记录、BRD 正文为空」的静默损坏；sed 替换链
 * 顺序缺陷（slug 先改写使标题替换落空）与 $TITLE 未转义（含 / & 破坏表达式）。
 *
 * 修复契约：set -eu；模板缺失用脚本内置 heredoc 兜底；标题/优先级等替换串 sed 转义；
 * 正文先算后写（失败不落盘）；INDEX 首次注册带表头；正文写成功后才登记索引。
 *
 * 测试形态：仓库根经 MINIPIBOT_REFLECT_REPO 覆写（与 reflect-digest.sh 同口径），
 * stub 临时目录实跑脚本断言产物完整。
 */
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { isWindows, skipUnless } from "../helpers.ts";

const SCRIPT = path.resolve(import.meta.dirname, "../../scripts/reflect-brd-new.sh");

let bash = "/bin/bash";
try {
	execFileSync(bash, ["-c", "exit 0"], { stdio: "ignore" });
} catch {
	bash = "";
}
const canBash = Boolean(bash) && !isWindows;

function runScript(repo: string, args: string[]): { stdout: string; stderr: string; code: number } {
	const r = spawnSync(bash, [SCRIPT, ...args], {
		cwd: repo, encoding: "utf8", timeout: 30_000,
		env: { ...process.env, MINIPIBOT_REFLECT_REPO: repo },
	});
	return { stdout: r.stdout ?? "", stderr: r.stderr ?? "", code: r.status ?? -1 };
}

function makeStubRepo({ template }: { template?: string } = {}): string {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-brd-new-"));
	mkdirSync(path.join(dir, "docs", "brd"), { recursive: true });
	if (template !== undefined) writeFileSync(path.join(dir, "docs", "brd", "TEMPLATE.md"), template);
	return dir;
}

/** 与脚本同口径的期望编号（本地时区当日）。 */
function expectedId(slug: string): string {
	const d = new Date();
	const p = (n: number): string => String(n).padStart(2, "0");
	return `BRD-${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${slug}`;
}

test("F1：TEMPLATE/INDEX 双缺失 → 内置模板兜底，产物完整非空、索引带表头登记（不再空文件静默登记）", { ...skipUnless(canBash, "需要 bash") }, () => {
	const repo = makeStubRepo();
	try {
		const id = expectedId("demo-slug");
		const r = runScript(repo, ["demo-slug", "演示标题", "P2"]);
		assert.equal(r.code, 0, `stderr: ${r.stderr}`);
		const file = path.join(repo, "docs", "brd", `${id}.md`);
		assert.ok(existsSync(file), "草稿文件应创建");
		const body = readFileSync(file, "utf8");
		assert.ok(body.trim().length > 0, "正文非空（缺陷形态：模板缺失 → 空文件静默登记）");
		assert.ok(body.includes(`# ${id}：演示标题`), `H1 应含编号与标题，实际：\n${body}`);
		assert.ok(body.includes("| 优先级 | P2 |"), "优先级替换生效");
		assert.ok(body.includes("需求一句话"), "内置模板正文段落齐全");
		assert.ok(!body.includes("BRD-YYYYMMDD-slug"), "无 slug 占位符残留");
		assert.ok(!body.includes("提出的标题"), "无标题占位符残留");
		assert.ok(!body.includes("P0 / P1 / P2"), "无优先级占位符残留");
		assert.ok(!/YYYY-MM-DD/.test(body), "无日期占位符残留");
		// 索引：首次注册带表头 + 本行
		const index = path.join(repo, "docs", "brd", "INDEX.md");
		assert.ok(existsSync(index), "INDEX.md 应创建");
		const indexBody = readFileSync(index, "utf8");
		assert.ok(indexBody.includes("| 编号 | 主题 | 状态 | 日期 | 优先级 |"), "索引表头");
		assert.ok(indexBody.includes(`| ${id} | 演示标题 | draft |`), "索引登记行");
	} finally {
		rmSync(repo, { recursive: true, force: true });
	}
});

test("F1：标题含 sed 特殊字符（/ 与 &）→ 逐字入文不破坏表达式", { ...skipUnless(canBash, "需要 bash") }, () => {
	const repo = makeStubRepo();
	try {
		const id = expectedId("sed-safe");
		const title = "修/复 & 完善审批粒度";
		const r = runScript(repo, ["sed-safe", title]);
		assert.equal(r.code, 0, `stderr: ${r.stderr}`);
		const body = readFileSync(path.join(repo, "docs", "brd", `${id}.md`), "utf8");
		assert.ok(body.trim().length > 0, "正文非空");
		assert.ok(body.includes(title), `标题应逐字出现在正文（H1），实际：\n${body.slice(0, 200)}`);
		const indexBody = readFileSync(path.join(repo, "docs", "brd", "INDEX.md"), "utf8");
		assert.ok(indexBody.includes(`| ${id} | ${title} |`), "索引行标题逐字保留");
	} finally {
		rmSync(repo, { recursive: true, force: true });
	}
});

test("F1：TEMPLATE.md 存在 → 全部占位符替换生效（顺序缺陷不再使标题/优先级替换落空）", { ...skipUnless(canBash, "需要 bash") }, () => {
	const repo = makeStubRepo({
		template: [
			"# BRD-YYYYMMDD-slug：提出的标题",
			"",
			"本草案编号 BRD-YYYYMMDD-slug，标题为「提出的标题」。",
			"优先级定为 P0 / P1 / P2，日期 YYYY-MM-DD。",
			"",
		].join("\n"),
	});
	try {
		const id = expectedId("tpl-case");
		const r = runScript(repo, ["tpl-case", "模板场景", "P0"]);
		assert.equal(r.code, 0, `stderr: ${r.stderr}`);
		const body = readFileSync(path.join(repo, "docs", "brd", `${id}.md`), "utf8");
		assert.ok(body.includes(`# ${id}：模板场景`), "H1 双占位符替换");
		assert.ok(body.includes(`本草案编号 ${id}，标题为「模板场景」。`), "正文内标题替换生效（顺序缺陷修复）");
		assert.ok(body.includes("优先级定为 P0，日期"), `优先级替换生效（实际：\n${body}`);
		assert.ok(!body.includes("提出的标题") && !body.includes("BRD-YYYYMMDD-slug") && !/YYYY-MM-DD|P0 \/ P1 \/ P2/.test(body), "零占位符残留");
	} finally {
		rmSync(repo, { recursive: true, force: true });
	}
});

test("F1：同 slug 重跑 → exists 拒绝退出 1，索引不重复登记", { ...skipUnless(canBash, "需要 bash") }, () => {
	const repo = makeStubRepo();
	try {
		const id = expectedId("dup-slug");
		const r1 = runScript(repo, ["dup-slug", "首次"]);
		assert.equal(r1.code, 0, `stderr: ${r1.stderr}`);
		const r2 = runScript(repo, ["dup-slug", "再次"]);
		assert.equal(r2.code, 1, "重复创建应退出 1");
		assert.match(r2.stderr, /exists/);
		const indexBody = readFileSync(path.join(repo, "docs", "brd", "INDEX.md"), "utf8");
		assert.equal((indexBody.match(new RegExp(`\\| ${id} \\|`, "g")) ?? []).length, 1, "索引恰一行");
	} finally {
		rmSync(repo, { recursive: true, force: true });
	}
});
