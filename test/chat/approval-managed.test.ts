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
	assert.ok((await fx.box.request(meta, "df -h"))!.includes("/approve"), "异命令仍出卡");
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

test("§3.1 替换 旧→新（command→managed）：①迟到裸 approve 对 managed B 查询回执（O-1：②quote 同判）；A 显式 ID 回已替换且 B 零影响；B 显式 ID 执行恰 1", async (t) => {
	const fx = fixture(t);
	// 卡 A（老路径 command）
	const cardA = (await fx.box.request(meta, "old-command"))!;
	const idA = approvalIdOf(cardA);
	// B 替换 A（受管卡）
	let executionsB = 0;
	const cardB = await requestManaged(fx, "managed_action_b", async () => { executionsB += 1; return "b-done"; });
	const idB = approvalIdOf(cardB);
	assert.notEqual(idA, idB);
	// ①首条迟到裸 /approve（全新 msgid 不可见）：managed B 查询回执——B 执行 0、作用域 0、pending 与 TTL 不变
	const bare = (await fx.box.handleText(meta, "/approve")) ?? "";
	assert.match(bare, /managed_action_b/, "查询回执含当前待批动作摘要");
	assert.equal(executionsB, 0);
	// ②（O-1）：quote 卡 A 正文再发裸 /approve —— 与 ① 同判（quote 正文与新 msgid 不作归属证据）
	const quote = (await fx.box.handleText(meta, `${cardA.slice(0, 60)}\n/approve`)) ?? "";
	assert.match(quote, /managed_action_b/, "O-1：②与①同判（managed B 查询回执）");
	assert.equal(executionsB, 0, "B 执行仍 0");
	// ③A 显式 ID：回「已替换」结局，不消费 B
	const replaced = (await fx.box.handleText(meta, `/approve ${idA}`)) ?? "";
	assert.match(replaced, /已被更新的审批请求替换|已不在保留范围/);
	assert.equal(executionsB, 0, "B 零影响");
	// ④B 显式 ID：执行恰 1
	const done = (await fx.box.handleText(meta, `/approve ${idB}`)) ?? "";
	assert.match(done, /b-done/);
	assert.equal(executionsB, 1);
});

test("§3.1 替换 新→旧（managed→script）：迟到裸 approve 照基线结算当前老路径卡；A 显式 ID 回已替换", async (t) => {
	const fx = fixture(t);
	// 卡 A（managed）
	let executionsA = 0;
	const cardA = await requestManaged(fx, "managed_a", async () => { executionsA += 1; return "a"; });
	const idA = approvalIdOf(cardA);
	// B 替换（老路径 script）
	const cardB = (await fx.box.request(meta, "echo hi", { kind: "script" }))!;
	const idB = approvalIdOf(cardB);
	// ①迟到裸 /approve：老路径 B 按基线直接结算，执行 0→1
	assert.match((await fx.box.handleText(meta, "/approve")) ?? "", /echo hi/);
	assert.equal(fx.calls.filter((cmd) => cmd === "echo hi").length, 1);
	// ②A 显式 ID：A「已替换」回执、B 零影响（B 已结算）
	assert.match((await fx.box.handleText(meta, `/approve ${idA}`)) ?? "", /已被更新的审批请求替换|已不在保留范围|managed_a/);
	assert.equal(executionsA, 0);
	// ③B 显式 ID：B 已结算回执，不重复执行
	assert.match((await fx.box.handleText(meta, `/approve ${idB}`)) ?? "", /已被(你)?批准并执行完成|已结算/);
	assert.equal(fx.calls.filter((cmd) => cmd === "echo hi").length, 1);
});

test("§3.1 替换 新→新（managed→managed）：迟到裸命令查询回执、A 显式 ID 零影响、B 显式 deny 只结算 B；裸 deny 不消费受管卡", async (t) => {
	const fx = fixture(t);
	let executionsA = 0;
	const cardA = await requestManaged(fx, "managed_a", async () => { executionsA += 1; return "a"; });
	const idA = approvalIdOf(cardA);
	let executionsB = 0;
	const cardB = await requestManaged(fx, "managed_b", async () => { executionsB += 1; return "b"; });
	const idB = approvalIdOf(cardB);
	// ①迟到裸 /approve、/deny（新 msgid）：查询回执、B pending 保留
	assert.match((await fx.box.handleText(meta, "/approve")) ?? "", /managed_b/);
	assert.match((await fx.box.handleText(meta, "/deny")) ?? "", /managed_b|待批操作/);
	assert.equal(executionsB, 0, "受管裸 /deny 不消费");
	// ②A 显式 ID：「已替换」回执零影响
	assert.match((await fx.box.handleText(meta, `/approve ${idA}`)) ?? "", /已被更新的审批请求替换|已不在保留范围/);
	assert.equal(executionsB, 0);
	// ③B 显式 deny：只结算 B（0 执行）
	assert.match((await fx.box.handleText(meta, `/deny ${idB}`)) ?? "", /已取消/);
	assert.equal(executionsB, 0);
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
