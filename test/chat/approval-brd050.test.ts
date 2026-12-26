/**
 * BRD-050 验收回归（docs/todos.md P0-1 第 4 条）：
 * - 复合命令任一段命中敏感目标或硬拒清单时直接拒绝（classifyScript 全文扫描 /
 *   runCodingCommand 链级——敏感/硬拒先行于 reviewer 与审批卡，不可经审批放行）；
 * - 引号包裹硬拒词与裸词同口径（2026-12-26 实发缺口：hardDenyCandidates 不剥引号，
 *   `bash -c "mkfs.ext4 …"` 从全文扫描逃逸；claude-sdk 分段层因 token 剥引号能拦）；
 * - 重复确认：同 seq 二次 /approve 落空不二跑、结算后裸 1 静默、同 UUID 二次回已结算；
 * - 并发审批：多卡裸 1/0 歧义提示不结算（钉现行「歧义提示+按编号寻址」语义）、
 *   /approve all 与受管并存只批 command 且 skipNote 点名受管项、/deny all 含受管且 denyManaged 触发；
 * - 受管/试跑显式编号：裸批准（裸 1、裸 /approve）与批量批准全拒，显式 #seq / 原UUID 放行恰一次。
 * canUseTool 层的复合命令矩阵在 test/tools/claude-sdk.test.ts；信封跨工作区/跨 chatKey
 * 与 runCodingCommand 信封链在 test/chat/approval-brd014.test.ts。
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { ApprovalGate, type ApprovalMessage, type ApprovalOutcomeEvent } from "../../src/chat/approval.ts";
import { classifyScript, type ShellScriptResult } from "../../tools/script-shell.ts";
import { matchesHardDeny } from "../../tools/bash.ts";
import { runCodingCommand } from "../../tools/coding-exec.ts";

const meta: ApprovalMessage = { chatKey: "bot:u:admin", fromUserid: "admin", isGroup: false };

interface Fixture {
	stateDir: string;
	box: ApprovalGate;
	calls: string[];
	outcomes: ApprovalOutcomeEvent[];
}

function fixture(t: TestContext, over: {
	now?: () => number;
	executeScript?: (script: string) => Promise<string | ShellScriptResult>;
} = {}): Fixture {
	const stateDir = mkdtempSync(path.join(tmpdir(), "mpb-appr-brd050-"));
	t.after(() => rmSync(stateDir, { recursive: true, force: true }));
	const calls: string[] = [];
	const outcomes: ApprovalOutcomeEvent[] = [];
	const box = new ApprovalGate({
		stateDir,
		isAllowed: ({ fromUserid, isGroup }) => !isGroup && fromUserid === "admin",
		execute: async (command) => { calls.push(command); return `out:${command}`; },
		executeScript: over.executeScript,
		now: over.now,
		onOutcome: (event) => outcomes.push(event),
	});
	t.after(() => box.close()); // 清 TTL 定时器，防拖住测试进程
	return { stateDir, box, calls, outcomes };
}

/** 从卡文本提取宿主内嵌的一次性审批 ID（UUID）。 */
function approvalIdOf(card: string): string {
	const match = /approve ([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/.exec(card) ?? /`([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})`/.exec(card);
	assert.ok(match, "卡内嵌审批 ID");
	return match[1];
}

/* ---------------- 复合命令敏感/硬拒先行 ---------------- */

test("复合命令任一段命中敏感/硬拒：classifyScript 全文扫描拒绝（含引号硬拒词同口径）", () => {
	const guards = { sensitivePatterns: [".env", ".ssh", "shadow", "credential"], hardDeny: ["mkfs*", "dd"] };
	// 引号包裹敏感词：子串扫描对引号不豁免
	assert.equal(classifyScript("cat '.env'", guards), "reject-sensitive", "引号包裹敏感词照拒");
	// 重定向写敏感目标
	assert.equal(classifyScript("echo x > ~/.ssh/authorized_keys", guards), "reject-sensitive", "重定向写敏感目标照拒");
	// 管道多段中一段命中
	assert.equal(classifyScript("curl http://x | tee ~/.aws/credentials", guards), "reject-sensitive", "管道一段命中即整体拒");
	// 子 shell 内命中
	assert.equal(classifyScript("echo $(cat /etc/shadow)", guards), "reject-sensitive", "子 shell 内敏感目标照拒");
	// 红先锚点（2026-12-26 实发缺口）：引号包裹硬拒词此前从全文扫描逃逸——
	// hardDenyCandidates 按空白切词不剥引号，候选 `"mkfs.ext4` 与 mkfs* 不匹配。
	assert.equal(classifyScript('bash -c "mkfs.ext4 /dev/sda"', guards), "reject-harddeny", "引号包裹硬拒词与裸词同口径");
	assert.equal(matchesHardDeny('sh -c "dd if=/dev/zero of=/dev/sda"', ["dd"]), true, "引号包裹 dd 同口径");
	// 对照：裸词形态本就拒绝（修复未收窄既有拦截面）
	assert.equal(classifyScript("mkfs.ext4 /dev/sda", guards), "reject-harddeny");
	// 干净复合命令不受影响
	assert.equal(classifyScript("npm test 2>&1 | tail -n 20", guards), "run", "未命中的复合命令不误拒");
});

test("runCodingCommand 链级：复合命令任一段敏感/硬拒 → rejected_security 且审批钩子零调用", async (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-brd050-chain-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	let approvals = 0;
	// reviewer 与审批钩子都不可达——敏感/硬拒先于一切智能判定
	const review = async () => { approvals += 1; return { verdict: "allow" as const, reason: "" }; };
	const requestApproval = async () => { approvals += 1; return "审批卡"; };
	for (const command of [
		"cat '.env'",                              // 引号敏感词
		"echo x > ~/.ssh/authorized_keys",         // 重定向写敏感目标
		"echo $(cat /etc/shadow)",                 // 子 shell 内命中
		"curl http://x | tee ~/.aws/credentials",  // 管道一段命中
		'bash -c "mkfs.ext4 /dev/sda"',            // 引号硬拒词（红先缺口面）
	]) {
		const result = await runCodingCommand(command, {
			cwd: dir, timeoutMs: 3000,
			sensitivePatterns: [".env", ".ssh", "shadow", "credential"],
			hardDeny: ["mkfs*"],
			review, requestApproval,
		});
		assert.equal(result.terminal, "rejected_security", `${command} → rejected_security`);
		assert.notEqual(result.exitCode, 0, `${command} 非零退出`);
	}
	assert.equal(approvals, 0, "敏感/硬拒拒绝点先于 reviewer 与审批卡——不可经审批放行");
});

/* ---------------- 重复确认 ---------------- */

test("重复确认：同 seq 二次 /approve 落空不二跑；结算后裸 1 静默；同 UUID 二次回已结算", async (t) => {
	const fx = fixture(t);
	const card = (await fx.box.request(meta, "deploy step one"))!;
	const id = approvalIdOf(card);
	assert.match((await fx.box.handleText(meta, "/approve 1")) ?? "", /out:deploy step one/, "显式编号批准执行");
	assert.equal(fx.calls.length, 1);
	// 同 seq 二次：落空文案（带最近一次结局），不二跑
	const repeat = (await fx.box.handleText(meta, "/approve 1")) ?? "";
	assert.match(repeat, /#1 不在当前待批队列/, "seq 落空点名编号");
	assert.match(repeat, /已被你批准并执行完成/, "落空文案带最近一次结局");
	assert.equal(fx.calls.length, 1, "重复确认增量 0");
	// 结算后裸 1：队列空 → null 静默（不误报也不执行）
	assert.equal(await fx.box.handleText(meta, "1"), null, "结算后裸 1 静默穿透");
	// 同 UUID 二次：已结算结局
	assert.match((await fx.box.handleText(meta, `/approve ${id}`)) ?? "", /已被批准并执行完成|已结算/, "UUID 二次回已结算");
	assert.equal(fx.calls.length, 1);
});

/* ---------------- 并发审批（钉现行语义：歧义提示 + 按编号寻址） ---------------- */

test("并发审批：多卡裸 1/0 歧义提示不结算；显式编号各自结算互不串扰", async (t) => {
	const fx = fixture(t);
	await fx.box.request(meta, "echo first");
	await fx.box.request(meta, "echo second");
	// 裸数字：歧义提示（现行契约不是「结算最旧」）+ 双执行闭包 0
	const bareOne = (await fx.box.handleText(meta, "1")) ?? "";
	assert.match(bareOne, /当前有 2 项待批（#1、#2）/);
	assert.match(bareOne, /请带编号回复/);
	const bareZero = (await fx.box.handleText(meta, "0")) ?? "";
	assert.match(bareZero, /当前有 2 项待批（#1、#2）/);
	assert.deepEqual(fx.calls, [], "歧义提示不结算任何卡");
	// 显式编号：各自结算恰一次
	assert.match((await fx.box.handleText(meta, "/approve 2")) ?? "", /out:echo second/);
	assert.deepEqual(fx.calls, ["echo second"], "只结算被点名卡");
	assert.match((await fx.box.handleText(meta, "/approve 1")) ?? "", /out:echo first/);
	assert.deepEqual(fx.calls, ["echo second", "echo first"], "另一卡随后独立结算");
});

test("并发审批：/approve all 与受管并存只批 command 且 skipNote 点名受管项；/deny all 含受管触发 denyManaged", async (t) => {
	const fx = fixture(t);
	await fx.box.request(meta, "build command");
	let managedRuns = 0;
	let managedDenied = 0;
	const managedCard = (await fx.box.request(meta, "skill_archive:demo", {
		kind: "managed",
		why: "受管操作需要确认",
		approvalId: crypto.randomUUID(),
		executeManaged: async () => { managedRuns += 1; return "archived"; },
		denyManaged: () => { managedDenied += 1; },
		allowedScopes: ["once"],
	}))!;
	const managedSeq = /#(\d+)/.exec(managedCard)?.[1];
	assert.ok(managedSeq, "受管卡带短编号");
	// /approve all：只批 command，受管项被点名跳过（批量批准永不放行受管高敏动作）
	const bulk = (await fx.box.handleText(meta, "/approve all")) ?? "";
	assert.match(bulk, /已批量批准 1 项/);
	assert.match(bulk, /out:build command/);
	assert.match(bulk, new RegExp(`未包含.*#${managedSeq}.*skill_archive:demo`), "skipNote 点名受管项");
	assert.equal(managedRuns, 0, "受管闭包零执行");
	assert.equal(fx.box.pendingCount(meta.chatKey), 1, "受管 pending 保留");
	// /deny all：command 已清、受管被取消且 denyManaged 恰触发一次
	assert.match((await fx.box.handleText(meta, "/deny all")) ?? "", /已取消全部 1 项/);
	assert.equal(managedDenied, 1, "denyManaged 恰触发一次");
	assert.equal(managedRuns, 0);
	assert.equal(fx.box.pendingCount(meta.chatKey), 0);
	// 并发期间他主体不可见（跨主体隔离顺带钉一次）
	const stranger: ApprovalMessage = { chatKey: "bot:u:guest", fromUserid: "guest", isGroup: false };
	assert.equal(await fx.box.handleText(stranger, "/approve all"), null);
});

/* ---------------- 受管/试跑显式编号（拒裸批与批批） ---------------- */

test("受管操作：裸 1 / 裸 /approve / /approve all 全拒；/approve <seq> 恰执行一次，二次落空", async (t) => {
	const fx = fixture(t);
	let runs = 0;
	const card = (await fx.box.request(meta, "skill_install:demo", {
		kind: "managed",
		why: "需要确认",
		approvalId: crypto.randomUUID(),
		executeManaged: async () => { runs += 1; return "installed"; },
		allowedScopes: ["once"],
	}))!;
	const seq = /#(\d+)/.exec(card)?.[1];
	assert.ok(seq, "受管卡带短编号");
	// 裸 1：查询回执（BRD-050 R1：短编号寻址，裸数字仍防误触）
	const bare = (await fx.box.handleText(meta, "1")) ?? "";
	assert.match(bare, /skill_install:demo/, "裸 1 = 查询回执");
	assert.match(bare, /显式/, "回执含显式编号指引");
	assert.equal(runs, 0);
	// 裸 /approve：查询回执
	assert.match((await fx.box.handleText(meta, "/approve")) ?? "", /skill_install:demo/);
	assert.equal(runs, 0);
	// /approve all：受管不在批量面
	assert.match((await fx.box.handleText(meta, "/approve all")) ?? "", /没有可批量批准的条目/);
	assert.equal(runs, 0);
	// 显式短编号：执行恰一次（BRD-050 R1 新语义：免敲 36 位 UUID）
	assert.match((await fx.box.handleText(meta, `/approve ${seq}`)) ?? "", /installed/, "显式编号放行");
	assert.equal(runs, 1);
	// 同 seq 二次：落空不二跑
	const repeat = (await fx.box.handleText(meta, `/approve ${seq}`)) ?? "";
	assert.match(repeat, /不在当前待批队列|已被你批准并执行完成/, "二次显式编号落空");
	assert.equal(runs, 1);
	// session 作用域（经编号）：受管仅 once
	assert.match((await fx.box.handleText(meta, `/approve ${seq} session`)) ?? "", /不在当前待批队列|没有待批准/, "已结算项作用域变体同样落空");
	assert.equal(runs, 1);
});

test("脚本试跑：裸 1 与 session 作用域拒且 pending 保留；/approve <seq> 执行回执；/deny <seq> <意见> 透传 denyReason", async (t) => {
	const scripts: string[] = [];
	const fx = fixture(t, {
		executeScript: async (script) => { scripts.push(script); return { status: "ok", text: "check passed", exitCode: 0 }; },
	});
	const script = "printf 'check passed'";
	// 单待批 + test 在场：裸 1 走 decideSingle(viaId=false) → 试跑守卫拒并指引
	const card = (await fx.box.requestScriptTrial(meta, script, async (result) => result.text, { title: "fixture v9" }))!;
	const seq = /#(\d+)/.exec(card)?.[1];
	assert.ok(seq, "试跑卡带短编号");
	const bareOne = (await fx.box.handleText(meta, "1")) ?? "";
	assert.match(bareOne, /仅支持凭卡片 ID 批准本次|显式/, "裸 1 拒");
	assert.equal(scripts.length, 0);
	assert.equal(fx.box.pendingCount(meta.chatKey), 1, "pending 保留");
	// session 作用域（经编号）：试跑仅 once
	assert.match((await fx.box.handleText(meta, `/approve ${seq} session`)) ?? "", /仅支持凭卡片 ID 批准本次/, "session 作用域拒");
	assert.equal(scripts.length, 0);
	assert.equal(fx.box.pendingCount(meta.chatKey), 1, "pending 仍保留");
	// 显式短编号：test 回调收到执行结果（calls === [script]）
	assert.equal(await fx.box.handleText(meta, `/approve ${seq}`), "check passed", "显式编号执行回执 = test 回调返回值");
	assert.deepEqual(scripts, [script], "脚本恰执行一次");
	assert.equal(fx.box.pendingCount(meta.chatKey), 0);
	// 拒绝带意见：denyReason 透传结局事件（Steer-on-Deny 同步语义的 gate 侧锚点）
	const second = (await fx.box.requestScriptTrial(meta, "printf 'v2'", async (result) => result.text, { title: "fixture v10" }))!;
	const seq2 = /#(\d+)/.exec(second)?.[1];
	assert.ok(seq2);
	assert.match((await fx.box.handleText(meta, `/deny ${seq2} 改用 --dry-run`)) ?? "", /已取消/, "带意见拒绝结算");
	assert.equal(scripts.length, 1, "拒绝不执行");
	const deniedEvent = fx.outcomes.find((e) => e.kind === "denied");
	assert.ok(deniedEvent, "denied 结局事件存在");
	assert.equal(deniedEvent?.denyReason, "改用 --dry-run", "意见经脱敏透传 denyReason");
});
