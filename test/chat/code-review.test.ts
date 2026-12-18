/** BRD-026 独立代码评审：目标消歧、范围采集（宿主单点）、报告头、回执与提示契约。 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fakeConfig } from "../helpers.ts";
import {
	buildReviewPrompt,
	collectReviewDiff,
	reviewEvidenceDeclaration,
	runCodeReview,
	saveReceipt,
} from "../../src/chat/code-review.ts";
import { captureReviewBaseline, readVerificationReceipt, saveVerificationEvidence } from "../../src/chat/project-verify-evidence.ts";
import { computeChangeDigest } from "../../src/chat/project-verify.ts";
import type { CodingSessionFactory } from "../../src/chat/coding-agent.ts";
import type { TurnSession } from "../../src/agent/session.ts";

/** 建临时 git 仓库：base 提交 + 每测试自组变更。 */
function setupRepo(t: { after: (fn: () => void) => void }): string {
	const root = mkdtempSync(path.join(tmpdir(), "mpb-review-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const git = (args: string[]) => execFileSync("git", ["-c", "init.defaultBranch=main", "-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd: root, encoding: "utf8" });
	git(["init"]);
	git(["checkout", "-b", "main"]);
	writeFileSync(path.join(root, "base.txt"), "base line\n");
	execFileSync("git", ["add", "."], { cwd: root });
	execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-m", "base"], { cwd: root });
	return root;
}

function commitAll(root: string, message: string): string {
	execFileSync("git", ["add", "."], { cwd: root });
	execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-m", message], { cwd: root });
	return execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
}

test("默认当前变更：暂存+未暂存+未跟踪全部入范围，报告头注明基线与三类计数", (t) => {
	const root = setupRepo(t);
	writeFileSync(path.join(root, "staged.txt"), "staged content\n");
	execFileSync("git", ["add", "staged.txt"], { cwd: root });
	writeFileSync(path.join(root, "base.txt"), "base line\nedited\n");
	writeFileSync(path.join(root, "new.txt"), "untracked\n");
	const scope = collectReviewDiff(root, "");
	assert.match(scope.header, /基线 HEAD@[0-9a-f]/);
	assert.match(scope.header, /含暂存 1 文件 \+ 未暂存 1 文件 \+ 未跟踪 1 文件/);
	assert.match(scope.header, /无截断/);
	assert.ok(scope.includeStaged && scope.includeUnstaged && scope.includeUntracked);
	assert.deepEqual(scope.changedFiles.sort(), ["base.txt", "staged.txt"]);
	assert.deepEqual(scope.untrackedFiles, ["new.txt"]);
	assert.match(scope.diffText, /staged content/);
	assert.match(scope.diffText, /edited/);
	assert.match(scope.diffText, /新文件（未跟踪）/);
	assert.ok(!scope.truncated);
});

test("--staged：仅暂存差异，未暂存与未跟踪不入范围（读取范围与请求一致）", (t) => {
	const root = setupRepo(t);
	writeFileSync(path.join(root, "staged.txt"), "staged content\n");
	execFileSync("git", ["add", "staged.txt"], { cwd: root });
	writeFileSync(path.join(root, "base.txt"), "base line\nedited\n");
	writeFileSync(path.join(root, "new.txt"), "untracked\n");
	const scope = collectReviewDiff(root, "--staged");
	assert.match(scope.header, /仅暂存 1 文件（不含未暂存与未跟踪）/);
	assert.ok(scope.includeStaged && !scope.includeUnstaged && !scope.includeUntracked);
	assert.deepEqual(scope.changedFiles, ["staged.txt"]);
	assert.match(scope.diffText, /staged content/);
	assert.ok(!scope.diffText.includes("edited"));
	assert.ok(!scope.diffText.includes("untracked"));
});

test("--base <引用>：以指定引用为基线的已跟踪变更，不含未跟踪", (t) => {
	const root = setupRepo(t);
	writeFileSync(path.join(root, "second.txt"), "second\n");
	const base = commitAll(root, "second");
	writeFileSync(path.join(root, "base.txt"), "base line\nchanged after base\n");
	writeFileSync(path.join(root, "untracked.txt"), "x\n");
	const scope = collectReviewDiff(root, `--base ${base.slice(0, 10)}`);
	assert.match(scope.header, new RegExp(`差异基线 ${base.slice(0, 10)}@${base.slice(0, 10)}`));
	assert.match(scope.header, /不含未跟踪/);
	assert.deepEqual(scope.changedFiles, ["base.txt"]);
	assert.match(scope.diffText, /changed after base/);
	assert.ok(!scope.diffText.includes("untracked"));
});

test("<提交引用>：仅该提交自身变更，不含工作区", (t) => {
	const root = setupRepo(t);
	writeFileSync(path.join(root, "commit-file.txt"), "from commit\n");
	const sha = commitAll(root, "add commit-file");
	writeFileSync(path.join(root, "base.txt"), "base line\nworking tree edit\n");
	const scope = collectReviewDiff(root, sha);
	assert.match(scope.header, /指定提交/);
	assert.match(scope.header, /仅该提交自身变更，不含工作区/);
	assert.deepEqual(scope.changedFiles, ["commit-file.txt"]);
	assert.match(scope.diffText, /from commit/);
	assert.ok(!scope.diffText.includes("working tree edit"));
});

test("<单文件>：已跟踪文件只含该文件差异；未跟踪单文件给全量内容", (t) => {
	const root = setupRepo(t);
	writeFileSync(path.join(root, "base.txt"), "base line\nedited\n");
	writeFileSync(path.join(root, "other.txt"), "other edit\n");
	execFileSync("git", ["add", "other.txt"], { cwd: root });
	const tracked = collectReviewDiff(root, "base.txt");
	assert.match(tracked.header, /单文件 base\.txt（暂存\+未暂存）/);
	assert.deepEqual(tracked.changedFiles, ["base.txt"]);
	assert.match(tracked.diffText, /edited/);
	assert.ok(!tracked.diffText.includes("other edit"));
	writeFileSync(path.join(root, "fresh.txt"), "brand new\n");
	const untracked = collectReviewDiff(root, "fresh.txt");
	assert.match(untracked.header, /单文件（未跟踪新文件）fresh\.txt/);
	assert.match(untracked.diffText, /brand new/);
});

test("可读错误：非 git 仓库 / 空变更 / 越界路径 / 非法引用 / 目录 / 不存在的文件与引用", (t) => {
	const plain = mkdtempSync(path.join(tmpdir(), "mpb-review-plain-"));
	try {
		assert.throws(() => collectReviewDiff(plain, ""), /不是 git 仓库/);
	} finally {
		rmSync(plain, { recursive: true, force: true });
	}
	const root = setupRepo(t);
	assert.throws(() => collectReviewDiff(root, ""), /当前没有可评审的变更/);
	assert.throws(() => collectReviewDiff(root, "--staged"), /暂存区为空/);
	assert.throws(() => collectReviewDiff(root, "../outside.txt"), /越出工作区/);
	assert.throws(() => collectReviewDiff(root, "--base no-such-ref"), /不是有效引用/);
	mkdirSync(path.join(root, "subdir"));
	assert.throws(() => collectReviewDiff(root, "subdir"), /是目录/);
	assert.throws(() => collectReviewDiff(root, "ghost.txt"), /工作区内无此文件|不是有效提交引用|无法解析/);
});

test("大差异按文件粒度截断：报告已审阅范围与未读文件（验收：截断时报告范围）", (t) => {
	const root = setupRepo(t);
	// 5 个未跟踪文件 × 18K：单文件在 20K 上限内不截断，总量 90K 超 80K 上限 → 最后一个被拒装
	for (const name of ["f1.txt", "f2.txt", "f3.txt", "f4.txt", "f5.txt"]) {
		writeFileSync(path.join(root, name), `${name} ${"x".repeat(18_000)}\n`);
	}
	const scope = collectReviewDiff(root, "");
	assert.ok(scope.truncated);
	assert.match(scope.header, /截断/);
	assert.match(scope.header, /f5\.txt/);
	assert.ok(scope.diffText.length <= 80_000 + 2000, `diffText 应被截断（实际 ${scope.diffText.length}）`);
	assert.deepEqual(scope.omittedFiles, ["f5.txt"]);
});

test("buildReviewPrompt：范围头 + 差异 + R3 输出契约 + 证据等级要求 + 无回执时明示未验证", (t) => {
	const root = setupRepo(t);
	writeFileSync(path.join(root, "base.txt"), "base line\nedited\n");
	const scope = collectReviewDiff(root, "");
	const prompt = buildReviewPrompt(scope);
	assert.match(prompt, /评审范围：基线 HEAD@[0-9a-f]/);
	assert.match(prompt, /```diff/);
	assert.match(prompt, /edited/);
	assert.match(prompt, /高→中→低/);
	assert.match(prompt, /文件:行号/);
	assert.match(prompt, /未验证/);
	assert.match(prompt, /业务逻辑、异常处理、并发与资源释放/);
	assert.match(prompt, /评审结论：/);
	// BRD-031 R1：证据等级三档 + 证据声明 + 猜测不进发现列表。
	assert.match(prompt, /run-proven/);
	assert.match(prompt, /code-pointed/);
	assert.match(prompt, /inferred/);
	assert.match(prompt, /评审方式声明：本次评审为只读评审，评审过程未运行任何代码/);
	assert.match(prompt, /无证据等级标注的发现视为报告缺陷/);
	assert.match(prompt, /不进发现列表/);
	assert.match(prompt, /本次无回执/, "无回执时证据声明应明示未验证");
	// BRD-035 R3：首行三值终态 + 证据正面标准 + Dropped 清单；R8：失败前证据声明。
	assert.match(prompt, /结论：PASS/, "首行三值终态（宿主与自动化按此消费）");
	assert.match(prompt, /结论：ISSUES/);
	assert.match(prompt, /结论：BLOCKED/);
	assert.match(prompt, /「核实过」= 你亲自读过该 file:line 的上下文/, "证据正面标准");
	assert.match(prompt, /Dropped 清单（必给）/, "未审面逐项列出");
	assert.match(prompt, /无遗漏/, "无遗漏时的确定表述");
	assert.match(prompt, /「修复前失败」证据/, "R8 failingBefore 声明");
	assert.match(prompt, /无失败前证据/, "缺失时明示，不推断修复有效");
});

test("评审只接收当前主体、工作区、HEAD、索引和内容匹配的宿主验证回执", async (t) => {
	const root = setupRepo(t);
	const state = mkdtempSync(path.join(tmpdir(), "mpb-review-receipt-"));
	t.after(() => rmSync(state, { recursive: true, force: true }));
	const chatKey = "bot:u:alice";
	mkdirSync(path.join(state, "tmp"), { recursive: true });
	writeFileSync(path.join(state, "tmp", "verify-receipt.md"), "tests: 47 pass 0 fail");
	assert.equal(await readVerificationReceipt(state, root, chatKey), undefined);
	assert.match(reviewEvidenceDeclaration(), /本次无回执/);

	const baseline = await captureReviewBaseline(root);
	const { digest } = await computeChangeDigest(root);
	await saveVerificationEvidence(state, chatKey, {
		workspaceRoot: root, source: "config", callId: "verify-fixture",
		candidates: [], checks: [{ specId: "check", scope: "test", cmd: "npm test", terminal: "pass", exitCode: 0, workspaceRoot: root, durationMs: 1, digest }],
		acceptance: "verified", rule: "A1", digest, digestTruncated: false, setDigest: "checks",
		startedAt: 0, endedAt: 1, reasons: [],
	}, baseline);
	const receipt = await readVerificationReceipt(state, root, chatKey);
	assert.match(receipt ?? "", /verify-fixture.*verified/);
	assert.match(reviewEvidenceDeclaration(receipt), /本次已附回执/);
	assert.equal(await readVerificationReceipt(state, root, "bot:u:bob"), undefined);
	assert.equal(await readVerificationReceipt(state, setupRepo(t), chatKey), undefined);
	writeFileSync(path.join(root, "untracked.txt"), "changed after verification");
	assert.equal(await readVerificationReceipt(state, root, chatKey), undefined);
});

test("评审回执落盘 tmp/reviews（后续任务可引用；fail-open 不阻断）", () => {
	const state = mkdtempSync(path.join(tmpdir(), "mpb-review-save-"));
	try {
		const config = fakeConfig(state);
		const file = saveReceipt(config, "# 报告\n评审结论：通过");
		assert.ok(file);
		assert.ok(existsSync(file!));
		assert.match(readFileSync(file!, "utf8"), /评审结论：通过/);
	} finally {
		rmSync(state, { recursive: true, force: true });
	}
});

test("runCodeReview：范围采集失败直答可读原因，不建子会话", async (t) => {
	const root = setupRepo(t);
	const config = fakeConfig(root);
	let sessionCreated = 0;
	const createSession: CodingSessionFactory = async () => {
		sessionCreated += 1;
		return { dispose: async () => {} } as unknown as TurnSession;
	};
	const report = await runCodeReview({
		config,
		runtime: { modelRuntime: {} as never, model: undefined as never },
		workspace: { run: async <T,>(fn: (r: string) => T) => fn(root) } as never,
	} as never, "", { createSession });
	assert.match(report, /当前没有可评审的变更/);
	assert.equal(sessionCreated, 0);
});

test("runCodeReview：只读子会话轮入=评审提示，宪法块随 readOnly 注入（BRD-035 R1/R3）", async (t) => {
	const root = setupRepo(t);
	writeFileSync(path.join(root, "base.txt"), "base line\nedited\n");
	const captured: { extraPrompt?: string; turnInput?: string } = {};
	const createSession: CodingSessionFactory = async (opts) => {
		captured.extraPrompt = opts.extraPrompt;
		return {
			sessionManager: { getSessionId: () => "s", getSessionFile: () => undefined } as never,
			getContextUsage: () => undefined,
			messages: [],
			subscribe: (() => () => {}) as never,
			prompt: (async (input: string) => { captured.turnInput = String(input); }) as never,
			abort: (async () => {}) as never,
			waitForIdle: (async () => {}) as never,
			dispose: (async () => {}) as never,
		} as never;
	};
	const report = await runCodeReview({
		config: fakeConfig(root),
		runtime: { modelRuntime: {} as never, model: undefined as never },
		workspace: { run: async <T,>(fn: (r: string) => T) => fn(root) } as never,
	} as never, "", { createSession });
	// stub 无输出 → 委派层返回「未返回有效结果」明示文本（报告仍带范围头与证据声明）。
	assert.match(report, /编码任务未返回有效结果/);
	assert.match(report, /评审方式声明/);
	// 只读评审：轮入是评审提示（R3 输出契约随轮下发）；子会话系统提示含宪法块（readOnly 也有）。
	assert.match(captured.turnInput ?? "", /三值终态/);
	assert.match(captured.turnInput ?? "", /Dropped 清单/);
	assert.ok(captured.extraPrompt?.includes("子代理宪法"), "readOnly 评审子会话提示含宪法块（BRD-035 R1）");
});

test("报告契约：三值终态随回执落盘，机器可检索（BRD-035 R3）", () => {
	const state = mkdtempSync(path.join(tmpdir(), "mpb-review-verdict-"));
	try {
		const config = fakeConfig(state);
		const sample = "结论：PASS\n\n实际审阅范围…\nDropped 清单：无遗漏\n评审结论：通过";
		const file = saveReceipt(config, sample);
		assert.ok(file);
		assert.match(readFileSync(file!, "utf8"), /^结论：PASS$/m, "三值终态行可被自动化消费");
	} finally {
		rmSync(state, { recursive: true, force: true });
	}
});
