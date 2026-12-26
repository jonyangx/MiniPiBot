import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { ApprovalGate, type ApprovalMessage } from "../../src/chat/approval.ts";

const meta: ApprovalMessage = { chatKey: "bot:u:admin", fromUserid: "admin", isGroup: false };

interface Fixture {
	stateDir: string;
	box: ApprovalGate;
	calls: string[];
	configJson: () => { approval?: { always?: string[] }; sandbox?: { grants?: unknown } };
	now: () => number;
	advance: (ms: number) => void;
}

function fixture(t: { after: (fn: () => void) => void }, over: { stateDir?: string; pendingTtlMs?: number } = {}): Fixture {
	const stateDir = over.stateDir ?? mkdtempSync(path.join(tmpdir(), "mpb-appr-mg-"));
	t.after(() => rmSync(stateDir, { recursive: true, force: true }));
	let now = 1_000_000;
	const calls: string[] = [];
	const box = new ApprovalGate({
		stateDir,
		isAllowed: ({ fromUserid, isGroup }) => !isGroup && fromUserid === "admin",
		execute: async (command) => { calls.push(command); return `out:${command}`; },
		now: () => now,
		pendingTtlMs: over.pendingTtlMs ?? 300_000,
	});
	return {
		stateDir,
		box,
		calls,
		configJson: () => {
			try {
				return JSON.parse(readFileSync(path.join(stateDir, "config.json"), "utf8")) as { approval?: { always?: string[] }; sandbox?: { grants?: unknown } };
			} catch {
				return {};
			}
		},
		now: () => now,
		advance: (ms: number) => { now += ms; },
	};
}

/** 从卡文本中提取宿主内嵌的一次性审批 ID。 */
function approvalIdOf(card: string): string {
	const match = /approve ([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/.exec(card) ?? /`([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})`/.exec(card);
	assert.ok(match, "卡内嵌审批 ID");
	return match[1];
}

/** 发起受管请求（出卡）；返回卡文本供 ID 提取。 */
async function requestManaged(fx: Fixture, action: string, execute: () => Promise<string> | string): Promise<string> {
	return (await fx.box.request(meta, action, {
		kind: "managed",
		why: "受管操作需要确认",
		approvalId: crypto.randomUUID(),
		executeManaged: async () => { fx.calls.push(action); return await execute(); },
		allowedScopes: ["once"],
	})) ?? "";
}

test("§3.1 单卡·老路径 command：①裸 approve 执行0→1；④显式 ID 回已执行（基线不变）", async (t) => {
	const fx = fixture(t);
	const card = (await fx.box.request(meta, "uptime"))!;
	const id = approvalIdOf(card);
	assert.equal(fx.calls.length, 0, "①执行 0");
	assert.match((await fx.box.handleText(meta, "/approve")) ?? "", /out:uptime/);
	assert.equal(fx.calls.length, 1, "①执行 0→1");
	// ④随后 /approve <id>：回已执行结局，执行仍 1
	assert.match((await fx.box.handleText(meta, `/approve ${id}`)) ?? "", /已被(你)?批准并执行完成|已结算/);
	assert.equal(fx.calls.length, 1, "执行仍 1、授权增量不变");
});

test("§3.1 单卡·老路径 session/always：会话作用域增量恰 1；config.json approval.always 增量恰 1（O-2 存储口径）", async (t) => {
	const fx = fixture(t);
	assert.ok((await fx.box.request(meta, "systemctl status nginx"))!.includes("/approve"));
	assert.match((await fx.box.handleText(meta, "/approve session")) ?? "", /out:systemctl/);
	// 会话作用域写入：同命令免批（增量恰 1 的可观察行为）
	assert.equal(await fx.box.request(meta, "systemctl status nginx"), null);
	// 异命令仍出卡（BRD-014 队列：追加并存——先按 ID 取消 df 卡，恢复单待批再验裸 always）
	const dfCard = (await fx.box.request(meta, "df -h"))!;
	assert.ok(dfCard.includes("/approve"), "异命令仍出卡");
	assert.match((await fx.box.handleText(meta, `/deny ${approvalIdOf(dfCard)}`)) ?? "", /已取消/);
	// always：持久化到 config.json approval.always（O-2：非旧 approvals.json 文件）
	assert.ok((await fx.box.request(meta, "du -sh /var"))!.includes("/approve"));
	assert.match((await fx.box.handleText(meta, "/approve always")) ?? "", /out:du/);
	const cfg = fx.configJson();
	assert.ok(cfg.approval?.always?.includes("du -sh /var"), "O-2：approval.always 运行段持久化");
	assert.equal(existsSync(path.join(fx.stateDir, "approvals.json")), false, "旧文件不再写入");
	// 跨实例：永久放行免批直行
	const second = fixture(t, { stateDir: fx.stateDir });
	assert.equal(await second.box.request(meta, "du -sh /var"), null);
});

test("§3.1 单卡·managed（O-3 读法）：裸命令查询回执 0/0/0；到期即失效（证未刷新）；新卡显式 ID 恰执行 1；重复同 ID 已结算", async (t) => {
	const fx = fixture(t, { pendingTtlMs: 5_000 });
	let executions = 0;
	const card1 = await requestManaged(fx, "skill_archive:demo", async () => { executions += 1; return "archived"; });
	const id1 = approvalIdOf(card1);
	// ①裸 /approve（含 session/always 变体）：查询回执——执行 0、作用域写入 0、TTL 不刷新、pending 不消费
	const reply = (await fx.box.handleText(meta, "/approve")) ?? "";
	assert.match(reply, /skill_archive:demo/, "查询回执含当前待批动作安全摘要");
	assert.match(reply, /显式带上审批 ID|\/approve \$\{id\}|approve /, "含 ID 用法指引");
	assert.equal(executions, 0, "受管裸命令执行 0");
	assert.ok(((await fx.box.handleText(meta, "/approve session")) ?? "").includes("skill_archive:demo"), "裸 session 同样查询回执");
	assert.equal(executions, 0);
	// ②推进时钟越原 TTL：到期失效（证未刷新）
	fx.advance(6_000);
	const miss = (await fx.box.handleText(meta, `/approve ${id1}`)) ?? "";
	assert.match(miss, /已超时|无效|已不在保留范围/, "到期后显式 ID 不执行");
	assert.equal(executions, 0);
	// ③（O-3）：另起新受管请求出新卡，以新卡显式 ID 结算 → 执行恰 1
	const card2 = await requestManaged(fx, "skill_archive:demo", async () => { executions += 1; return "archived"; });
	const id2 = approvalIdOf(card2);
	assert.notEqual(id2, id1, "新卡新 ID");
	const ok = (await fx.box.handleText(meta, `/approve ${id2}`)) ?? "";
	assert.match(ok, /archived/);
	assert.equal(executions, 1, "③执行恰 1");
	// ④重复同 ID：已结算结局，不重复执行
	const repeat = (await fx.box.handleText(meta, `/approve ${id2}`)) ?? "";
	assert.match(repeat, /已被批准并执行完成|已结算/);
	assert.equal(executions, 1, "重复确认增量 0");
});

test("§3.1 并存 旧→新（command→managed）：①迟到裸 approve 多待批清单（managed 项附 ID 指引）不结算；②quote 卡 A 正文同判；③A 显式 ID 执行恰 1；④B 显式 ID 执行恰 1", async (t) => {
	const fx = fixture(t);
	// 卡 A（老路径 command）
	const cardA = (await fx.box.request(meta, "old-command"))!;
	const idA = approvalIdOf(cardA);
	// 卡 B（受管）——BRD-014 队列：追加并存，不替换 A
	let executionsB = 0;
	const cardB = await requestManaged(fx, "managed_action_b", async () => { executionsB += 1; return "b-done"; });
	const idB = approvalIdOf(cardB);
	assert.notEqual(idA, idB);
	// ①迟到裸 /approve：多待批 → 带编号清单（managed 项附显式 ID 指引），不结算
	const bare = (await fx.box.handleText(meta, "/approve")) ?? "";
	assert.match(bare, /当前有 2 项待批/);
	assert.match(bare, /managed_action_b/, "清单含受管项摘要");
	assert.match(bare, /受管操作须显式带编号或审批 ID/, "附显式 ID 指引");
	assert.equal(executionsB, 0);
	// ②（O-1）：quote 卡 A 正文再发裸 /approve —— 与 ① 同判（quote 正文与新 msgid 不作归属证据）
	const quote = (await fx.box.handleText(meta, `${cardA.slice(0, 60)}\n/approve`)) ?? "";
	assert.match(quote, /当前有 2 项待批/, "O-1：②与①同判（多待批清单）");
	assert.equal(executionsB, 0, "B 执行仍 0");
	// ③A 显式 ID：结算老路径卡，执行恰 1（并存下不再有「已替换」结局）
	assert.match((await fx.box.handleText(meta, `/approve ${idA}`)) ?? "", /out:old-command/);
	assert.equal(fx.calls.filter((cmd) => cmd === "old-command").length, 1, "③A 执行恰 1");
	// ④B 显式 ID：执行恰 1
	assert.match((await fx.box.handleText(meta, `/approve ${idB}`)) ?? "", /b-done/);
	assert.equal(executionsB, 1, "④B 执行恰 1");
});

test("§3.1 并存 新→旧（managed→script）：①迟到裸 approve 多待批清单不结算；②managed A 显式 ID 执行恰 1；③script B 显式 ID 结算恰 1；④重复 ID 回已执行", async (t) => {
	const fx = fixture(t);
	// 卡 A（managed）
	let executionsA = 0;
	const cardA = await requestManaged(fx, "managed_a", async () => { executionsA += 1; return "a"; });
	const idA = approvalIdOf(cardA);
	// 卡 B（老路径 script）——BRD-014：script 只替换既有 script 卡，与 managed 并存
	const cardB = (await fx.box.request(meta, "echo hi", { kind: "script" }))!;
	const idB = approvalIdOf(cardB);
	// ①迟到裸 /approve：多待批 → 带编号清单（受管项附显式 ID 指引），不结算
	const listing = (await fx.box.handleText(meta, "/approve")) ?? "";
	assert.match(listing, /当前有 2 项待批/);
	assert.match(listing, /受管操作须显式带编号或审批 ID/);
	assert.equal(executionsA, 0);
	assert.equal(fx.calls.filter((cmd) => cmd === "echo hi").length, 0, "①不结算");
	// ②A 显式 ID：受管执行恰 1
	const replyA = (await fx.box.handleText(meta, `/approve ${idA}`)) ?? "";
	assert.ok(replyA.includes("a"), "受管闭包回执");
	assert.equal(executionsA, 1, "②managed 执行恰 1");
	// ③B 显式 ID：script 结算恰 1（fixture 未注入 executeScript → 走 execute 路径）
	assert.match((await fx.box.handleText(meta, `/approve ${idB}`)) ?? "", /out:echo hi/);
	assert.equal(fx.calls.filter((cmd) => cmd === "echo hi").length, 1, "③script 结算恰 1");
	// ④重复 B ID：已执行结局，不重复执行
	assert.match((await fx.box.handleText(meta, `/approve ${idB}`)) ?? "", /已被(你)?批准并执行完成|已结算/);
	assert.equal(fx.calls.filter((cmd) => cmd === "echo hi").length, 1, "④不重复执行");
});

test("§3.1 并存 新→新（managed→managed）：①裸 approve/deny 多待批清单不消费；②A 显式 ID 执行恰 1；③B 显式 deny 只取消 B；④已结算 ID 回原结局", async (t) => {
	const fx = fixture(t);
	let executionsA = 0;
	const cardA = await requestManaged(fx, "managed_a", async () => { executionsA += 1; return "a"; });
	const idA = approvalIdOf(cardA);
	let executionsB = 0;
	const cardB = await requestManaged(fx, "managed_b", async () => { executionsB += 1; return "b"; });
	const idB = approvalIdOf(cardB);
	assert.notEqual(idA, idB);
	// ①裸 /approve、/deny（多待批）：带编号清单——不结算、不消费
	const listing = (await fx.box.handleText(meta, "/approve")) ?? "";
	assert.match(listing, /当前有 2 项待批/);
	assert.match(listing, /managed_b/);
	assert.match((await fx.box.handleText(meta, "/deny")) ?? "", /当前有 2 项待批/, "裸 deny 同回清单");
	assert.equal(executionsB, 0, "受管裸命令不消费");
	// ②A 显式 ID：执行恰 1（并存下 A 不再有「已替换」结局），B 零影响
	const replyA = (await fx.box.handleText(meta, `/approve ${idA}`)) ?? "";
	assert.ok(replyA.includes("a"), "受管闭包回执");
	assert.equal(executionsA, 1, "②A 执行恰 1");
	assert.equal(executionsB, 0, "B 零影响");
	// ③B 显式 deny：只取消 B（0 执行）
	assert.match((await fx.box.handleText(meta, `/deny ${idB}`)) ?? "", /已取消/);
	assert.equal(executionsB, 0);
	// ④已结算 ID 回原结局、不重复执行
	assert.match((await fx.box.handleText(meta, `/deny ${idB}`)) ?? "", /已被你取消|已结算/);
	assert.match((await fx.box.handleText(meta, `/approve ${idA}`)) ?? "", /已被(你)?批准并执行完成|已结算/);
	assert.equal(executionsA, 1);
});

test("§3.1 落空与越权：他主体零执行零授权；managed session/always 不适用时固定拒且 pending 保留", async (t) => {
	const fx = fixture(t);
	let executions = 0;
	const card = await requestManaged(fx, "managed_once", async () => { executions += 1; return "x"; });
	const id = approvalIdOf(card);
	// 他主体：零执行零授权零卡片可见
	const stranger: ApprovalMessage = { chatKey: "bot:u:guest", fromUserid: "guest", isGroup: false };
	assert.equal(await fx.box.handleText(stranger, `/approve ${id}`), null);
	assert.equal(await fx.box.handleText(stranger, "/approve"), null);
	assert.equal(executions, 0);
	// managed + session/always（allowedScopes=once）：固定拒、pending 保留
	assert.match((await fx.box.handleText(meta, `/approve session ${id}`)) ?? "", /仅支持一次性批准/);
	assert.ok(((await fx.box.handleText(meta, `/approve ${id}`)) ?? "").includes("x"), "pending 保留、once 仍可结算");
	assert.equal(executions, 1);
});

test("managed 卡经 ApprovalGate 真执行闭包：approve 后 executeManaged 收到 scope；/deny 结局回注", async (t) => {
	const stateDir = mkdtempSync(path.join(tmpdir(), "mpb-appr-closure-"));
	t.after(() => rmSync(stateDir, { recursive: true, force: true }));
	let now = 1_000_000;
	const outcomes: string[] = [];
	let executedScope: string | undefined;
	const box = new ApprovalGate({
		stateDir,
		isAllowed: ({ fromUserid, isGroup }) => !isGroup && fromUserid === "admin",
		execute: async (command) => `out:${command}`,
		now: () => now,
		onOutcome: (event) => outcomes.push(`${event.kind}:${event.pendingKind}:${event.command.slice(0, 20)}`),
	});
	await box.request(meta, "skill_install:demo", {
		kind: "managed",
		why: "需要确认",
		approvalId: crypto.randomUUID(),
		executeManaged: async (scope) => { executedScope = scope; return "installed"; },
		allowedScopes: ["once"],
	});
	const pendingDescribe = box.describePending(meta.chatKey);
	assert.ok(pendingDescribe?.includes("显式回复 /approve"), "pending 感知提示显式 ID 用法");
	const card = (await box.handleText(meta, "/approve")) ?? "";
	const id = approvalIdOf(card);
	assert.match((await box.handleText(meta, `/approve ${id}`)) ?? "", /installed/);
	assert.equal(executedScope, "once", "executeManaged 收到批准作用域");
	// 第二张卡 deny
	await box.request(meta, "skill_archive:demo", {
		kind: "managed",
		approvalId: crypto.randomUUID(),
		executeManaged: async () => "never",
		allowedScopes: ["once"],
	});
	const card2 = (await box.handleText(meta, "/approve")) ?? "";
	const id2 = approvalIdOf(card2);
	assert.match((await box.handleText(meta, `/deny ${id2}`)) ?? "", /已取消/);
	assert.ok(outcomes.some((entry) => entry.startsWith("denied:managed")), "managed 结局回注");
});
