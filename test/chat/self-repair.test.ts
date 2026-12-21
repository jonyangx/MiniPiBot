import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import type { ApprovalGate } from "../../src/chat/approval.ts";
import { ChatRouter } from "../../src/chat/router.ts";
import { defaultCommands, type CommandContext } from "../../src/chat/commands.ts";
import { SelfRepairManager, type RepairPhaseRunner } from "../../src/chat/self-repair/repair.ts";
import { hostExec, type HostRun } from "../../src/ops/self-repair-git.ts";
import {
	fingerprintOf, GovernanceStore, IssueStore, readHistory, readTransaction,
	saveProjects, selfRepairPath, writeTransaction,
} from "../../src/ops/self-repair-store.ts";
import { fakeConfig } from "../helpers.ts";

/* ---------------- fixtures ---------------- */

class FakeGate {
	calls: Array<{ command: string; opts?: Record<string, unknown> }> = [];
	async request(_meta: unknown, command: string, opts?: Record<string, unknown>): Promise<string | null> {
		this.calls.push({ command, opts });
		return "审批卡已直推（fake）";
	}
}

interface Harness {
	stateDir: string; repo: string; extRepo?: string;
	config: ReturnType<typeof fakeConfig>;
	manager: SelfRepairManager; gate: FakeGate; stages: string[];
	pushes: string[]; restarts: number; notes: string[];
	setFixTarget: (file: string) => void;
}

/** 建一个带初始提交的真实 git 仓库（含受保护路径样例 tools/bash.ts）。 */
function makeRepo(t: TestContext, name: string): string {
	const root = mkdtempSync(path.join(tmpdir(), `mpb-srrep-${name}-`));
	t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
	const repo = path.join(root, "repo");
	mkdirSync(repo, { recursive: true });
	const git = (args: string[]) => execFileSync("git", args, { cwd: repo, stdio: "ignore" });
	git(["init", "-q"]);
	try { git(["symbolic-ref", "HEAD", "refs/heads/main"]); } catch {} // 兼容 git < 2.28
	git(["config", "user.email", "t@example.invalid"]);
	git(["config", "user.name", "tester"]);
	writeFileSync(path.join(repo, ".gitignore"), "node_modules\n");
	writeFileSync(path.join(repo, "README.md"), "base\n");
	writeFileSync(path.join(repo, "package.json"), JSON.stringify({ name, version: "1.0.0" }));
	writeFileSync(path.join(repo, "package-lock.json"), "{}\n");
	mkdirSync(path.join(repo, "tools"), { recursive: true });
	writeFileSync(path.join(repo, "tools", "bash.ts"), "export const x = 1;\n");
	git(["add", "-A"]);
	git(["commit", "-q", "-m", "init"]);
	return repo;
}

/** 一次性搭建 manager 全套依赖（真实 git + 注入 runPhase/run/审批门/路由）。 */
function setup(t: TestContext, opts: {
	failNpmTestTimes?: number;
	strictProtectedDeny?: boolean;
	platformHealth?: string;
	selfApplyMode?: "full" | "patch-only";
	restartDelayMs?: number;
} = {}): Harness {
	const stateDir = mkdtempSync(path.join(tmpdir(), "mpb-srmgr-state-"));
	t.after(() => rmSync(stateDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
	const config = { ...fakeConfig(stateDir), repoDir: "/placeholder" } as ReturnType<typeof fakeConfig>;
	// models.json：doctor 验收不因缺凭据报 error
	writeFileSync(path.join(stateDir, "models.json"), JSON.stringify({
		providers: { anthropic: { baseUrl: "https://api.example.com", api: "anthropic-messages", models: [{ id: "claude-haiku-4-5" }] } },
	}));
	const repo = makeRepo(t, "self");
	config.repoDir = repo;
	config.selfRepair = {
		...config.selfRepair,
		enabled: true,
		strictProtectedDeny: opts.strictProtectedDeny ?? false,
		...(opts.selfApplyMode ? { selfApplyMode: opts.selfApplyMode } : {}),
	};
	let testFailures = opts.failNpmTestTimes ?? 0;
	const run: HostRun = async (cmd, args, timeoutMs, cwd) => {
		if (cmd === "git") return hostExec(cmd, args, timeoutMs, cwd);
		if (cmd === "npm") {
			if (args[0] === "test" && testFailures > 0) {
				testFailures--;
				throw Object.assign(new Error("exited 1"), { stdout: "", stderr: "1 test failing (npm test failure marker)" });
			}
			return { stdout: "ok\n", stderr: "" };
		}
		throw new Error(`harness 不支持的命令：${cmd}`);
	};
	let fixTarget = "README.md";
	const stages: string[] = [];
	const runPhase: RepairPhaseRunner = async (stage, ctx) => {
		stages.push(stage);
		if (stage === "analyze") return { text: "根因：README 描述缺失。计划：在 README 追加修复说明，保持改动最小。" };
		appendFileSync(path.join(ctx.record.worktreeDir, fixTarget), `fix ${ctx.record.id} ${stage}\n`);
		return { text: "已完成修复并补充回归说明" };
	};
	const h: Harness = {
		stateDir, repo, config,
		gate: new FakeGate(), stages,
		pushes: [], restarts: 0, notes: [],
		setFixTarget: (file) => { fixTarget = file; },
		manager: undefined as unknown as SelfRepairManager,
	};
	h.manager = new SelfRepairManager({
		config,
		runtime: {} as never,
		approvalGate: h.gate as unknown as ApprovalGate,
		getRouter: (() => ({ note: (_k: string, n: string) => h.notes.push(n) })) as unknown as () => ChatRouter,
		push: async (_key, text) => { h.pushes.push(text); },
		restart: () => { h.restarts++; },
		restartDelayMs: opts.restartDelayMs ?? 0,
		platformHealth: () => opts.platformHealth ?? "wecom: 已连接",
		runPhase,
		run,
	});
	return h;
}

const adminCtx = { key: "b:u:admin", isGroup: false, trust: "admin", fromUserid: "admin" } as unknown as CommandContext;

async function waitFor(fn: () => boolean, timeoutMs = 20_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (fn()) return;
		await new Promise((r) => setTimeout(r, 25));
	}
	throw new Error("waitFor 超时");
}

function recordOf(stateDir: string, repairId: string): Record<string, unknown> {
	return JSON.parse(readFileSync(selfRepairPath(stateDir, "repairs", `${repairId}.json`), "utf8")) as Record<string, unknown>;
}

function repairIds(stateDir: string): string[] {
	try {
		return readdirSync(selfRepairPath(stateDir, "repairs")).filter((f) => f.endsWith(".json")).map((f) => f.replace(/\.json$/, ""));
	} catch {
		return [];
	}
}

function headOf(repo: string): string {
	return execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).trim();
}

/* ---------------- 命令门禁 ---------------- */

test("/reflect 门禁：群聊与非管理员拒绝；无参用法列表", async (t) => {
	const h = setup(t);
	const cmd = h.manager.command();
	assert.match(await cmd.execute({ key: "b:g:1", isGroup: true, trust: "admin" } as unknown as CommandContext, "/reflect"), /仅在单聊可用/);
	assert.match(await cmd.execute({ key: "b:u:nobody", isGroup: false, trust: "none" } as unknown as CommandContext, "/reflect fix xxx"), /仅管理员可用/);
	assert.match(await cmd.execute(adminCtx, "/reflect help"), /\/reflect fix/);
	assert.match(await cmd.execute(adminCtx, "/reflect now"), /反思引擎未启用|正在聚合|反思完成/);
});

test("命令注册表：selfRepair.command() 注入 ChatRouter——/reflect 宿主直答不进 LLM 轮", async (t) => {
	const h = setup(t);
	// 默认注册表不含 /reflect（serve 经 commands 数组追加注入）
	assert.ok(!defaultCommands().some((c) => c.matches("/reflect")), "defaultCommands 不应内置 /reflect");
	const session = {
		prompt: async () => { throw new Error("/reflect 应宿主直答，不应进入 LLM 轮"); },
		waitForIdle: async () => {},
		dispose: () => {},
	} as never;
	const router = new ChatRouter({
		// 两个 key（admin 单聊 + 群聊）：上一 slot 的 running=false 在下游 .finally 微任务里
		// 才清位，容量 1 会在连续 handle 间误判繁忙——生产默认 16 槽，2 槽即忠实还原。
		ttlMs: 100, maxActiveSessions: 2, timeoutMs: 1000,
		commands: [h.manager.command()],
		create: async () => ({ session, key: "a", trust: "admin" }),
	});
	try {
		// 管理员单聊：宿主直答（Issue 列表/用法），session.prompt 不被调用
		const out = await router.handle("b:u:admin", "/reflect", { isGroup: false, fromUserid: "admin" });
		assert.match(out, /自我反思|Issue|用法/);
		// 群聊：命令门禁拒绝，同样不进 LLM 轮
		const denied = await router.handle("b:g:1", "/reflect", { isGroup: true, fromUserid: "someone" });
		assert.match(denied, /仅在单聊可用/);
	} finally {
		await router.disposeAll();
	}
});

/* ---------------- 全流程（self 源码模式） ---------------- */

test("全流程：/reflect fix → 审阅卡 → 安装 → 重启 → 验收通过归档", async (t) => {
	const h = setup(t, { selfApplyMode: "full" });
	const cmd = h.manager.command();
	const ack = await cmd.execute(adminCtx, "/reflect fix README 描述缺失导致回归说明不足");
	assert.match(ack, /已启动受控修复 rep-/);
	await waitFor(() => h.gate.calls.length > 0);
	const repairId = h.gate.calls[0]!.command;
	assert.match(repairId, /^rep-/);
	const req = h.gate.calls[0]!;
	assert.equal(req.opts?.kind, "repair");
	assert.ok((req.opts?.card as string).includes("diff --stat"));
	assert.match(req.opts?.card as string, /npm run build/);
	assert.match(req.opts?.card as string, /自动回滚/);
	assert.deepEqual(h.stages, ["analyze", "fix"]);
	const rec = recordOf(h.stateDir, repairId);
	assert.equal(rec.status, "pending-approval");
	assert.equal(rec.worktreeDir, path.join(h.stateDir, "tmp", "self-repair", repairId), "worktree 落在 <stateDir>/tmp/self-repair/<repairId>");
	assert.ok(existsSync(rec.worktreeDir as string), "待审批时 worktree 存在");
	const gov = new GovernanceStore(h.stateDir);
	assert.equal(gov.snapshot().dailyCount.count, 0, "未发布前不扣每日配额");
	assert.match(h.manager.statusLine(), /pending-approval/);
	// 单飞：在途时再发起被拒
	assert.match(await cmd.execute(adminCtx, "/reflect fix 又一个问题"), /已有修复在途/);
	// 批准 → 安装（ff 合入 + 受控重启）
	assert.match(await h.manager.executeTask(repairId), /重启指令已发出/);
	await waitFor(() => readTransaction(h.stateDir)?.phase === "restarting");
	assert.equal(h.restarts, 1);
	assert.equal(gov.snapshot().dailyCount.count, 1, "安装发布后计入每日配额");
	const tx = readTransaction(h.stateDir)!;
	assert.equal(tx.deployMode, "source");
	assert.equal(headOf(h.repo), tx.toCommit, "主仓已前进到修复提交");
	// 新进程就绪 → 验收（doctor + 通道健康；无目标测试文件）
	h.manager.beginVerify({ repairId });
	await waitFor(() => readTransaction(h.stateDir) === undefined, 30_000);
	const history = readHistory(h.stateDir, repairId);
	assert.equal(history.length, 1);
	assert.equal(history[0]!.phase, "verified");
	await waitFor(() => recordOf(h.stateDir, repairId).status === "delivered", 30_000);
	assert.equal(gov.snapshot().consecutiveRollbacks, 0);
	assert.ok(gov.snapshot().lastPublishedAt !== undefined);
	assert.ok(h.notes.some((n) => n.includes("已发布并验收通过")), "router.note 回注");
	assert.ok(h.pushes.some((p) => p.includes("验收通过")));
});

test("self 默认 patch-only：交付分支与补丁，不出审阅卡不重启，并扣每日配额", async (t) => {
	const h = setup(t);
	assert.equal(h.config.selfRepair.selfApplyMode, "patch-only");
	const cmd = h.manager.command();
	const ack = await cmd.execute(adminCtx, "/reflect fix self 默认 patch-only 验证");
	assert.match(ack, /patch-only 模式/);
	await waitFor(() => h.pushes.some((p) => p.includes("patch-only 修复完成")));
	assert.equal(h.gate.calls.length, 0, "默认 patch-only 不出审阅卡");
	assert.equal(h.restarts, 0, "默认 patch-only 不触发重启");
	const ids = repairIds(h.stateDir);
	assert.equal(ids.length, 1);
	const repairId = ids[0]!;
	const rec = recordOf(h.stateDir, repairId);
	assert.equal(rec.status, "delivered");
	assert.equal(rec.worktreeDir, path.join(h.stateDir, "tmp", "self-repair", repairId));
	const patchFile = selfRepairPath(h.stateDir, "patches", `${repairId}.patch`);
	assert.ok(existsSync(patchFile), "补丁文件已落盘");
	assert.match(readFileSync(patchFile, "utf8"), /diff --git/);
	assert.equal(new GovernanceStore(h.stateDir).snapshot().dailyCount.count, 1, "补丁交付计入每日配额");
});

/* ---------------- 红线（R3.3） ---------------- */

test("红线 strictProtectedDeny：触碰受保护文件 → fail-closed 拦截不出卡", async (t) => {
	const h = setup(t, { strictProtectedDeny: true });
	h.setFixTarget("tools/bash.ts");
	const cmd = h.manager.command();
	await cmd.execute(adminCtx, "/reflect fix bash 工具缺陷");
	await waitFor(() => repairIds(h.stateDir).some((id) => recordOf(h.stateDir, id).status === "failed"));
	const failed = repairIds(h.stateDir).map((id) => recordOf(h.stateDir, id)).find((r) => r.status === "failed")!;
	assert.match(failed.reason as string, /红线拦截/);
	assert.equal(h.gate.calls.length, 0);
});

test("红线标红：strict 关闭时进审阅卡标红；/deny 后取消不安装且不扣每日配额", async (t) => {
	const h = setup(t, { selfApplyMode: "full" });
	h.setFixTarget("tools/bash.ts");
	const cmd = h.manager.command();
	await cmd.execute(adminCtx, "/reflect fix bash 工具缺陷");
	await waitFor(() => h.gate.calls.length > 0);
	const repairId = h.gate.calls[0]!.command;
	assert.equal(h.gate.calls[0]!.opts?.kind, "repair");
	const card = h.gate.calls[0]!.opts?.card as string;
	assert.match(card, /高风险触碰/);
	assert.match(card, /tools\/bash\.ts/);
	h.manager.handleApprovalOutcome({ chatKey: "b:u:admin", kind: "denied", command: repairId });
	assert.equal(recordOf(h.stateDir, repairId).status, "cancelled");
	assert.ok(h.pushes.some((p) => p.includes("未获批准")));
	assert.equal(readTransaction(h.stateDir), undefined);
	assert.equal(new GovernanceStore(h.stateDir).snapshot().dailyCount.count, 0, "取消修复不消耗每日配额");
});

/* ---------------- 门禁循环（R4） ---------------- */

test("门禁失败 → 摘录回喂 fix-retry（1 次）→ 通过后进审阅卡", async (t) => {
	// BRD-035 R8：失败前探针在 fix 前跑一次 test——消耗第 1 个失败配额，首个门禁消耗第 2 个。
	const h = setup(t, { failNpmTestTimes: 2, selfApplyMode: "full" });
	const cmd = h.manager.command();
	await cmd.execute(adminCtx, "/reflect fix 门禁重试场景");
	await waitFor(() => h.gate.calls.length > 0);
	assert.deepEqual(h.stages, ["analyze", "fix", "fix-retry"]);
	assert.match(h.pushes.join("\n"), /门禁失败（第 1\/2 次自修重试）/);
	const repairId = h.gate.calls[0]!.command;
	const record = recordOf(h.stateDir, repairId);
	assert.equal(record.status, "pending-approval");
	assert.match(String(record.failingBefore ?? ""), /npm test/, "失败前证据已随探针采集（BRD-035 R8）");
});

test("门禁持续失败 → 两次重试后终止不安装且不扣每日配额", async (t) => {
	const h = setup(t, { failNpmTestTimes: 99, selfApplyMode: "full" });
	const cmd = h.manager.command();
	await cmd.execute(adminCtx, "/reflect fix 持续失败场景");
	await waitFor(() => repairIds(h.stateDir).length > 0 && recordOf(h.stateDir, repairIds(h.stateDir)[0]!).status === "failed", 30_000);
	const failed = recordOf(h.stateDir, repairIds(h.stateDir)[0]!) as { status: string; reason?: string };
	assert.match(failed.reason ?? "", /门禁持续失败/);
	assert.deepEqual(h.stages, ["analyze", "fix", "fix-retry", "fix-retry"]);
	assert.equal(h.gate.calls.length, 0);
	assert.equal(new GovernanceStore(h.stateDir).snapshot().dailyCount.count, 0, "失败修复不消耗每日配额");
});

/* ---------------- patch-only（R8） ---------------- */

test("patch-only 项目：交付补丁与分支，不出审阅卡不安装", async (t) => {
	const h = setup(t);
	h.extRepo = makeRepo(t, "ext");
	saveProjects(h.stateDir, [{ name: "demo", repoDir: h.extRepo, applyMode: "patch-only" }]);
	const cmd = h.manager.command();
	assert.match(await cmd.execute(adminCtx, "/reflect fix --project demo 外部项目缺陷"), /patch-only 模式/);
	await waitFor(() => h.pushes.some((p) => p.includes("patch-only 修复完成")));
	assert.equal(h.gate.calls.length, 0, "patch-only 不出审阅卡");
	const ids = repairIds(h.stateDir);
	assert.equal(ids.length, 1);
	const patchFile = selfRepairPath(h.stateDir, "patches", `${ids[0]}.patch`);
	assert.ok(existsSync(patchFile), "补丁文件已落盘");
	assert.match(readFileSync(patchFile, "utf8"), /diff --git/);
	assert.equal(recordOf(h.stateDir, ids[0]!).status, "delivered");
});

/* ---------------- 验收失败 → 自动回滚 → pickup 告警（R6/R7） ---------------- */

test("验收失败 → 回滚基线 + pickup 告警计数 + 冻结 + resume 解冻", async (t) => {
	const h = setup(t, { selfApplyMode: "full", platformHealth: "fatal: 通道连接失败" });
	const cmd = h.manager.command();
	await cmd.execute(adminCtx, "/reflect fix 验收失败场景");
	await waitFor(() => h.gate.calls.length > 0);
	const repairId = h.gate.calls[0]!.command;
	await h.manager.executeTask(repairId);
	await waitFor(() => readTransaction(h.stateDir)?.phase === "restarting");
	const txBefore = readTransaction(h.stateDir)!;
	h.manager.beginVerify({ repairId });
	await waitFor(() => readTransaction(h.stateDir)?.phase === "rolled-back", 30_000);
	assert.equal(headOf(h.repo), txBefore.fromCommit, "git 已回基线");
	assert.ok(h.restarts >= 1, "回滚触发重启");
	// 旧进程 pickup：告警 + 治理计数 + 归档
	await h.manager.handlePickup({ kind: "rolled-back-alarm", tx: readTransaction(h.stateDir)! });
	assert.equal(readTransaction(h.stateDir), undefined);
	const gov = new GovernanceStore(h.stateDir);
	assert.equal(gov.snapshot().consecutiveRollbacks, 1);
	assert.ok(h.pushes.some((p) => p.includes("防变砖护栏")));
	// 第二次回滚 → 冻结；冻结期间 fix 被拒
	gov.recordRollback("再败一次");
	assert.match(h.manager.statusLine(), /冻结/);
	assert.match(await cmd.execute(adminCtx, "/reflect fix 冻结后尝试"), /冻结/);
	// resume 解冻 → statusLine 不再冻结
	assert.match(await cmd.execute(adminCtx, "/reflect resume"), /解冻/);
	assert.ok(!/冻结/.test(h.manager.statusLine()));
});

test("人工回滚：manualRollback + handlePickup 不增加连续回滚计数、不冻结流水线、不重复记自动回滚事件", async (t) => {
	const h = setup(t, { selfApplyMode: "full" });
	const cmd = h.manager.command();
	await cmd.execute(adminCtx, "/reflect fix 人工回滚验证场景");
	await waitFor(() => h.gate.calls.length > 0);
	const repairId = h.gate.calls[0]!.command;
	await h.manager.executeTask(repairId);
	await waitFor(() => readTransaction(h.stateDir)?.phase === "restarting");
	const txBefore = readTransaction(h.stateDir)!;
	h.manager.beginVerify({ repairId });
	await waitFor(() => readTransaction(h.stateDir) === undefined, 30_000);
	// 预置 1 次历史自动回滚——若人工回滚误计入 consecutiveRollbacks 将立即触发 ≥2 冻结
	const gov = new GovernanceStore(h.stateDir);
	gov.recordRollback("历史自动回滚");
	assert.equal(gov.snapshot().consecutiveRollbacks, 1);
	assert.equal(gov.snapshot().paused, false);
	// 管理员执行 /reflect rollback
	const reply = await cmd.execute(adminCtx, `/reflect rollback ${repairId}`);
	assert.match(reply, /回滚完成，服务重启中/);
	assert.equal(headOf(h.repo), txBefore.fromCommit, "主仓已恢复到基线提交");
	const rolledTx = readTransaction(h.stateDir)!;
	assert.equal(rolledTx.phase, "rolled-back");
	assert.equal(rolledTx.manualRollback, true);
	// 重启后 pickup 接管人工回滚事务
	await h.manager.handlePickup({ kind: "rolled-back-alarm", tx: rolledTx });
	assert.equal(readTransaction(h.stateDir), undefined, "人工回滚事务已归档清理");
	assert.equal(gov.snapshot().consecutiveRollbacks, 1, "人工回滚不得累加连续回滚计数");
	assert.equal(gov.snapshot().paused, false, "人工回滚不得冻结流水线");
	assert.ok(h.pushes.some((p) => p.includes(`人工回滚 ${repairId} 已重启生效`)));
	const evoFile = path.join(h.stateDir, "evolution.jsonl");
	if (existsSync(evoFile)) {
		const evo = readFileSync(evoFile, "utf8");
		assert.match(evo, /self-repair-manual-rollback/);
		assert.ok(!evo.includes("self-repair-rolled-back"), "不得重复写入自动回滚事件");
	}
});

test("验收 HEAD 校验：主仓 HEAD 与 tx.toCommit 不一致时 fail-closed 回滚", async (t) => {
	const h = setup(t, { selfApplyMode: "full" });
	const cmd = h.manager.command();
	await cmd.execute(adminCtx, "/reflect fix HEAD 校验场景");
	await waitFor(() => h.gate.calls.length > 0);
	const repairId = h.gate.calls[0]!.command;
	await h.manager.executeTask(repairId);
	await waitFor(() => readTransaction(h.stateDir)?.phase === "restarting");
	const tx = readTransaction(h.stateDir)!;
	// 篡改事务单目标提交，模拟重启后主仓未落到预期提交
	writeTransaction(h.stateDir, { ...tx, toCommit: "0000000000000000000000000000000000000000" });
	h.manager.beginVerify({ repairId });
	await waitFor(() => readTransaction(h.stateDir)?.phase === "rolled-back", 30_000);
	assert.match(readTransaction(h.stateDir)!.rollbackReason ?? "", /HEAD 校验失败/);
	assert.equal(headOf(h.repo), tx.fromCommit);
});

/* ---------------- 治理与命令辅助 ---------------- */

test("治理：每日配额耗尽拦截 startRepair（仅发布消耗，启动不消耗）", async (t) => {
	const h = setup(t);
	const gov = new GovernanceStore(h.stateDir);
	// 仅 start 不耗配额
	for (let i = 0; i < h.config.selfRepair.dailyQuota; i++) gov.recordRepairStarted(`fp-s-${i}`, `rep-s${i}`);
	assert.equal(gov.snapshot().dailyCount.count, 0);
	// 发布才耗配额
	for (let i = 0; i < h.config.selfRepair.dailyQuota; i++) gov.recordRepairPublished(`rep-q${i}`);
	assert.match(await h.manager.command().execute(adminCtx, "/reflect fix 配额耗尽"), /每日自修发布上限/);
});

test("/reflect list/show/dismiss 走 IssueStore；/reflect status 展示流水线", async (t) => {
	const h = setup(t);
	const issues = new IssueStore(h.stateDir);
	const { issue } = issues.upsert({ fingerprint: fingerprintOf("超时缺陷", "src/a.ts"), title: "超时缺陷", symptom: "s", severity: "high" });
	const cmd = h.manager.command();
	assert.match(await cmd.execute(adminCtx, "/reflect list"), /超时缺陷/);
	assert.match(await cmd.execute(adminCtx, `/reflect show ${issue.id}`), /疑似代码缺陷/);
	assert.match(await cmd.execute(adminCtx, `/reflect dismiss ${issue.id}`), /已忽略/);
	assert.match(await cmd.execute(adminCtx, "/reflect list"), /冷却中/);
	const status = await cmd.execute(adminCtx, "/reflect status");
	assert.match(status, /自修流水线状态/);
	assert.match(status, /连续回滚/);
});

test("resolveProject 未注册项目 → /reflect fix 报可用列表", async (t) => {
	const h = setup(t);
	const reply = await h.manager.command().execute(adminCtx, "/reflect fix --project ghost 某问题");
	assert.match(reply, /未注册的源代码项目/);
	assert.match(reply, /self/);
});
