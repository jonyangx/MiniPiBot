import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { fakeConfig } from "../helpers.ts";
import { spillResult, DEFAULT_RESULT_MAX_CHARS } from "../../src/infra/spillover.ts";
import { downgradeAllowIfSideEffect, hasSideEffectPattern } from "../../tools/exec-reviewer.ts";
import { isReadOnlyCommand } from "../../tools/coding-exec.ts";
import { createGlobalMemoryWatch } from "../../src/chat/refresh.ts";
import { readFileSync, mkdirSync, writeFileSync, rmSync } from "node:fs";

function tmp(t: TestContext): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mpb-brd006-"));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	return dir;
}

/* ---------------- R4：溢出落盘 ---------------- */

test("spillover：阈值内不落盘（行为不变）；超阈值落盘+桩+首尾预览；文件内容逐字节一致", (t) => {
	const state = tmp(t);
	const config = fakeConfig(state);
	const short = "x".repeat(1000);
	assert.equal(spillResult({ stateDir: state, tool: "bash", output: short }), undefined, "阈值内不落盘");

	const head = "HEAD".repeat(300);
	const tail = "TAIL".repeat(300);
	const output = head + "MIDDLE".repeat(20_000) + tail;
	const spilled = spillResult({ stateDir: state, tool: "bash", output });
	assert.ok(spilled, "超阈值返回桩");
	assert.ok(spilled.file, "返回落盘路径");
	assert.ok(spilled.file!.includes(path.join("tmp", "spillover")), "落盘在 <stateDir>/tmp/spillover/");
	assert.match(spilled.stub, /<persisted-output>/);
	assert.match(spilled.stub, /完整输出已保存到：/);
	assert.match(spilled.stub, /用 read 工具按该路径分页读取/);
	assert.match(spilled.stub, /HEAD/);
	assert.match(spilled.stub, /TAIL/, "尾部预览可见（截断时代看不到尾部）");
	assert.equal(readFileSync(spilled.file!, "utf8"), output, "落盘内容与原始输出逐字节一致");
	// 默认阈值导出（D4：100K）
	assert.equal(DEFAULT_RESULT_MAX_CHARS, 100_000);
	void config;
});

test("spillover：写盘失败回退纯截断桩（不抛错）", (t) => {
	const state = tmp(t);
	// 令落盘目录不可写：预先放一个同名父目录为普通文件——改用 chmod 方式不可移植，直接用不存在的盘符/文件占位
	const file = path.join(state, "blocker");
	writeFileSync(file, "");
	const spilled = spillResult({ stateDir: path.join(file, "nope"), tool: "bash", output: "y".repeat(DEFAULT_RESULT_MAX_CHARS + 100) });
	assert.ok(spilled, "仍有桩");
	assert.match(spilled.stub, /truncated/);
	assert.equal(spilled.file, undefined);
});

/* ---------------- R2：reviewer allow 副作用后置校验 ---------------- */

test("副作用模式：写/删/装包/提交/网络外发命中；只读命令不命中", () => {
	assert.ok(hasSideEffectPattern("rm -rf build"));
	assert.ok(hasSideEffectPattern("npm install lodash"));
	assert.ok(hasSideEffectPattern("git push origin main"));
	assert.ok(hasSideEffectPattern("echo hi > file.txt"), "写重定向");
	assert.ok(hasSideEffectPattern("curl -o /tmp/x https://a.b"), "curl 下载");
	assert.ok(hasSideEffectPattern("first; rm x"), "多行/分号拆行后逐行判");
	assert.ok(!hasSideEffectPattern("git status"));
	assert.ok(!hasSideEffectPattern("ls -la /var/log"));
	assert.ok(!hasSideEffectPattern("curl -sS https://aihot.news/api/v1/latest"), "GET 查询不命中");
	assert.ok(!hasSideEffectPattern("cat README.md"));
	// env 追加（union）：自定义模式也命中
	assert.ok(hasSideEffectPattern("mytool run", ["mytool"]));
	assert.ok(!hasSideEffectPattern("mytool run"), "未配置时不命中");
});

test("downgradeAllowIfSideEffect：allow+副作用 → ask（附降级理由）；allow+只读 → 保持；deny/ask 原样透传", () => {
	const downgraded = downgradeAllowIfSideEffect({ verdict: "allow", reason: "只读命令" }, "npm install left-pad");
	assert.equal(downgraded.verdict, "ask");
	assert.match(downgraded.reason, /副作用/, "降级理由含副作用说明");
	assert.match(downgraded.reason, /只读命令/, "原判理由保留在降级说明");
	const kept = downgradeAllowIfSideEffect({ verdict: "allow", reason: "ok" }, "git status");
	assert.equal(kept.verdict, "allow");
	const denied = downgradeAllowIfSideEffect({ verdict: "deny", reason: "r" }, "rm -rf /");
	assert.equal(denied.verdict, "deny", "deny 原样");
	const asked = downgradeAllowIfSideEffect({ verdict: "ask", reason: "r" }, "mv a b");
	assert.equal(asked.verdict, "ask", "ask 原样");
	// BRD-014 R5 结构化判定（评审修复 2026-12）：裸 "tee"/">" 子串不再误伤只读查询
	const falsePositive = downgradeAllowIfSideEffect({ verdict: "allow", reason: "只读" }, "grep committee roster.txt");
	assert.equal(falsePositive.verdict, "allow", "含 tee 子串的只读查询不再误降级");
	const falsePositiveGt = downgradeAllowIfSideEffect({ verdict: "allow", reason: "只读" }, "git log --oneline -5");
	assert.equal(falsePositiveGt.verdict, "allow", "无副作用命令不再因清单子串误降级");
	const keptDup = downgradeAllowIfSideEffect({ verdict: "allow", reason: "只读" }, "npm test 2>&1 | head -20");
	assert.equal(keptDup.verdict, "allow", "2>&1 fd 复制不算写（结构化判定）");
	// env 追加清单保持子串 fallback（运营者显式模式不受解析器限制）
	const envExtra = downgradeAllowIfSideEffect({ verdict: "allow", reason: "r" }, "mytool run", ["mytool"]);
	assert.equal(envExtra.verdict, "ask", "env 追加模式仍命中");
});

test("R2 全链：exec-reviewer 判 allow 的副作用命令被降级（fake ask 注入）", async () => {
	const { createExecReviewer } = await import("../../tools/exec-reviewer.ts");
	const state = fs.mkdtempSync(path.join(os.tmpdir(), "mpb-brd006-r2-"));
	try {
		const config = fakeConfig(state);
		const review = createExecReviewer(config, {} as never, { ask: async () => '{"verdict":"allow","reason":"看起来无害"}' });
		const verdict = await review("apt install htop");
		assert.equal(verdict.verdict, "ask", "allow+apt → ask");
		const verdict2 = await review("grep -n TODO src/main.ts");
		assert.equal(verdict2.verdict, "allow", "只读命令 allow 保持");
	} finally {
		fs.rmSync(state, { recursive: true, force: true });
	}
});

/* ---------------- R1：编码链只读免审 ---------------- */

test("isReadOnlyCommand：只读单命令命中；重定向/管道/链接/子 shell 一律不进只读分支", () => {
	assert.ok(isReadOnlyCommand("git status"));
	assert.ok(isReadOnlyCommand("ls -la"));
	assert.ok(isReadOnlyCommand("cat README.md"));
	assert.ok(isReadOnlyCommand("grep -rn TODO ."));
	assert.ok(isReadOnlyCommand("ps aux"));
	assert.ok(isReadOnlyCommand("systemctl status nginx"));
	assert.ok(isReadOnlyCommand("df -h"));
	// 写副作用面：绝不进只读分支（回落 reviewer/审批链）
	assert.ok(!isReadOnlyCommand("cat a > b"), "写重定向");
	assert.ok(!isReadOnlyCommand("ls | xargs rm"), "管道");
	assert.ok(!isReadOnlyCommand("git status && rm x"), "命令链接");
	assert.ok(!isReadOnlyCommand("echo $(rm x)"), "命令替换");
	assert.ok(!isReadOnlyCommand("git log > out.txt"), "重定向输出");
	assert.ok(!isReadOnlyCommand("find . -delete"), "find 变异 token 不在只读清单");
	// 带 cwd 边界时，越界绝对路径与 ~ 不走只读免审。
	assert.ok(!isReadOnlyCommand("ls /root", { cwd: "/srv/ws" }));
	assert.ok(!isReadOnlyCommand("cat ~/.minipibot/config.json", { cwd: "/srv/ws" }));
	assert.ok(isReadOnlyCommand("ls /srv/ws/src", { cwd: "/srv/ws" }));
	assert.ok(isReadOnlyCommand("cat README.md", { cwd: "/srv/ws" }));
});

test("R1 链路：只读命令不调 reviewer 不出卡直接执行（fake 注入捕获）", async (t) => {
	const { runCodingCommand } = await import("../../tools/coding-exec.ts");
	const state = fs.mkdtempSync(path.join(os.tmpdir(), "mpb-brd006-r1-"));
	t.after(() => fs.rmSync(state, { recursive: true, force: true }));
	const reviewed: string[] = [];
	const approvals: string[] = [];
	const executed: string[] = [];
	const backend: import("../../tools/coding-backend.ts").CodingExecutionBackend = {
		name: "fake",
		async run(command: string) { executed.push(command); return { exitCode: 0 }; },
	};
	await runCodingCommand("git status", {
		cwd: state, timeoutMs: 5_000,
		review: async (c: string) => { const r: string[] = reviewed; r.push(c); return { verdict: "ask" as const, reason: "should not be called" }; },
		requestApproval: async (c: string) => { approvals.push(c); return "CARD"; },
		backend,
	});
	assert.deepEqual(reviewed, [] as string[], "只读命令不付 reviewer 调用");
	assert.deepEqual(approvals, [] as string[], "只读命令不出卡");
	assert.deepEqual(executed, ["git status"], "直接执行");
	// 非只读命令仍走 reviewer 链
	const reviewFn = async (c: string): Promise<{ verdict: "ask"; reason: string }> => {
		reviewed.push(c);
		return { verdict: "ask", reason: "写文件" };
	};
	const approvalFn = async (c: string): Promise<string> => {
		approvals.push(c);
		return "CARD";
	};
	await runCodingCommand("cat a > b", {
		cwd: state, timeoutMs: 5_000, review: reviewFn, requestApproval: approvalFn, backend,
	});
	assert.deepEqual(reviewed, ["cat a > b"], "副作用命令仍过 reviewer");
	assert.deepEqual(approvals, ["cat a > b"], "ask 转审批卡");
	// 开关关闭：回退旧行为（reviewer 全量）
	const reviewed2: string[] = [];
	await runCodingCommand("git status", {
		cwd: state, timeoutMs: 5_000, readOnlyBypass: false,
		review: async (c) => { reviewed2.push(c); return { verdict: "allow", reason: "" }; },
		backend,
	});
	assert.deepEqual(reviewed2, ["git status"], "readOnlyBypass=false 时 reviewer 全量（旧行为）");
	// 敏感命令先于只读判定拒绝
	const sensitive = await runCodingCommand("cat .env", {
		cwd: state, timeoutMs: 5_000,
		sensitivePatterns: [".env"],
		backend,
	});
	assert.equal(sensitive.exitCode, 1, "敏感目标先行拒绝，不进只读分支");
	assert.ok(!executed.includes("cat .env"), "敏感命令未执行");
});

/* ---------------- R3：skills 目录热发现 ---------------- */

test("createGlobalMemoryWatch：skills 目录变更（新增/修改 SKILL.md）触发；未变更不触发", (t) => {
	const state = tmp(t);
	const config = fakeConfig(state);
	const watch = createGlobalMemoryWatch(config);
	assert.equal(watch(), false, "首次建立基线");
	assert.equal(watch(), false, "无变更不触发");
	// 新增 skill
	mkdirSync(path.join(state, "skills", "new-skill"), { recursive: true });
	writeFileSync(path.join(state, "skills", "new-skill", "SKILL.md"), "---\nname: new-skill\n---\n# 新技能\n");
	assert.equal(watch(), true, "新增 SKILL.md 触发（装完即用免 /new）");
	assert.equal(watch(), false, "基线已更新，重复不触发");
	// 修改 skill 正文
	writeFileSync(path.join(state, "skills", "new-skill", "SKILL.md"), "---\nname: new-skill\n---\n# 新技能 v2\n");
	assert.equal(watch(), true, "修改 SKILL.md 触发");
	// 删除 skill
	rmSync(path.join(state, "skills", "new-skill", "SKILL.md"));
	assert.equal(watch(), true, "删除 SKILL.md 触发");
	// 无关目录变更不触发
	mkdirSync(path.join(state, "other"), { recursive: true });
	writeFileSync(path.join(state, "other", "x.txt"), "x");
	assert.equal(watch(), false, "无关目录变更不触发（只 watch skills 与记忆文件）");
	// SOUL.md 变更仍触发（既有行为不回归）
	writeFileSync(path.join(state, "SOUL.md"), "人格 v2");
	assert.equal(watch(), true, "SOUL.md 变更仍触发");
});

/* ---------------- R5：TMPDIR 提示 ---------------- */

test("R5：编码委派系统提示含临时目录指引；codingEnv TMPDIR 指向工作区", async () => {
	const { CODING_AGENT_PROMPT } = await import("../../src/chat/coding-agent.ts");
	assert.match(CODING_AGENT_PROMPT, /TMPDIR/);
	assert.match(CODING_AGENT_PROMPT, /不要写系统临时目录/);
	const { codingEnv } = await import("../../tools/coding-exec.ts");
	const env = codingEnv("/tmp/ws");
	assert.equal(env.TMPDIR, "/tmp/ws", "TMPDIR 钉工作区（local 后端）");
});
