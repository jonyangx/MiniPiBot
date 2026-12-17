import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { ApprovalGate } from "../../src/chat/approval.ts";

const meta = { chatKey: "bot:u:admin", fromUserid: "admin", isGroup: false };

/** handleText 返回结构化回执（2026-12 审批回流）：断言只看直答部分。 */
const replyOf = (r: { reply: string } | null): string => r?.reply ?? "";

function gate(t: TestContext, over: {
	now?: () => number;
	pendingTtlMs?: number;
	execute?: (command: string) => Promise<string>;
	stateDir?: string;
} = {}) {
	const stateDir = over.stateDir ?? mkdtempSync(path.join(tmpdir(), "mpb-approve-"));
	t.after(() => rmSync(stateDir, { recursive: true, force: true }));
	const calls: string[] = [];
	const box = new ApprovalGate({
		stateDir,
		isAllowed: ({ fromUserid, isGroup }) => !isGroup && fromUserid === "admin",
		execute: over.execute ?? (async (command) => { calls.push(command); return `out:${command}`; }),
		now: over.now,
		pendingTtlMs: over.pendingTtlMs,
	});
	return { stateDir, calls, box };
}

test("审批卡与一次性执行：/approve 仅批当前命令", async (t) => {
	const { box, calls } = gate(t);
	const card = await box.request(meta, "cat /var/log/app.log");
	assert.match(card ?? "", /cat \/var\/log\/app\.log/);
	assert.match(card ?? "", /\/approve session/);
	assert.match(card ?? "", /300 秒/);
	assert.deepEqual(calls, []);
	assert.match(replyOf(await box.handleText(meta, "/approve")), /out:cat/);
	assert.deepEqual(calls, ["cat /var/log/app.log"]);
	assert.match(replyOf(await box.handleText(meta, "/approve")), /没有待批准/);
	assert.deepEqual(calls, ["cat /var/log/app.log"]);
});

test("审批结果回流（2026-12 修复）：放行/拒绝带 continueWith，管理性直答不带", async (t) => {
	const { box } = gate(t);
	// 放行：回执 + [系统] 回流消息（命令、执行结果、作用域齐全）
	await box.request(meta, "cat /var/log/app.log");
	const approved = await box.handleText(meta, "/approve");
	assert.match(approved?.reply ?? "", /out:cat/);
	assert.match(approved?.continueWith ?? "", /已批准执行（仅本次）/);
	assert.match(approved?.continueWith ?? "", /cat \/var\/log\/app\.log/);
	assert.match(approved?.continueWith ?? "", /执行结果：\nout:cat/);
	// 拒绝：回流告知模型未运行（可改用等价命令或放弃）
	await box.request(meta, "df -h");
	const denied = await box.handleText(meta, "/deny");
	assert.match(denied?.reply ?? "", /取消|未执行/);
	assert.match(denied?.continueWith ?? "", /拒绝了该命令的执行（未运行）/);
	assert.match(denied?.continueWith ?? "", /df -h/);
	// 落空 / 列表 / 清空：管理性直答，不触发续轮
	assert.equal((await box.handleText(meta, "/approve"))?.continueWith, undefined);
	assert.equal((await box.handleText(meta, "/approvals"))?.continueWith, undefined);
	assert.equal((await box.handleText(meta, "/approvals clear"))?.continueWith, undefined);
	// session/always 作用域标注进回流消息
	await box.request(meta, "uptime");
	assert.match((await box.handleText(meta, "/approve session"))?.continueWith ?? "", /会话作用域/);
	await box.request(meta, "free -m");
	assert.match((await box.handleText(meta, "/approve always"))?.continueWith ?? "", /永久作用域/);
});

test("/deny 与超时都不执行", async (t) => {
	let now = 0;
	const { box, calls } = gate(t, { now: () => now, pendingTtlMs: 60_000 });
	await box.request(meta, "ls -la");
	assert.match(replyOf(await box.handleText(meta, "/deny")), /取消|未执行/);
	assert.deepEqual(calls, []);
	await box.request(meta, "ls -la");
	now += 60_000;
	assert.match(replyOf(await box.handleText(meta, "/approve")), /超时/);
	assert.deepEqual(calls, []);
});

test("session 作用域：同命令会话内免批，异命令仍需审批，TTL 过期重批", async (t) => {
	let now = 0;
	const { box, calls } = gate(t, { now: () => now, pendingTtlMs: 60_000 });
	assert.ok((await box.request(meta, "uptime"))!.includes("/approve"));
	assert.match(replyOf(await box.handleText(meta, "/approve session")), /out:uptime/);
	assert.equal(await box.request(meta, "uptime"), null, "会话内同命令免批直行");
	assert.ok((await box.request(meta, "df -h"))!.includes("/approve"), "异命令仍需审批");
	now += 30 * 60_000;
	assert.ok((await box.request(meta, "uptime"))!.includes("/approve"), "会话作用域过期");
	assert.deepEqual(calls, ["uptime"]);
});

test("always 持久化：跨实例生效，list/clear 可管理", async (t) => {
	const stateDir = mkdtempSync(path.join(tmpdir(), "mpb-approve-always-"));
	t.after(() => rmSync(stateDir, { recursive: true, force: true }));
	const first = gate(t, { stateDir });
	assert.ok((await first.box.request(meta, "systemctl status nginx"))!.includes("/approve"));
	assert.match(replyOf(await first.box.handleText(meta, "/approve always")), /out:systemctl/);
	assert.match(await readFile(path.join(stateDir, "approvals.json"), "utf8"), /systemctl status nginx/);
	const second = gate(t, { stateDir });
	assert.equal(await second.box.request(meta, "systemctl status nginx"), null, "永久放行跨实例直行");
	assert.match(replyOf(await second.box.handleText(meta, "/approvals")), /systemctl status nginx/);
	assert.match(replyOf(await second.box.handleText(meta, "/approvals clear")), /清空/);
	assert.ok((await second.box.request(meta, "systemctl status nginx"))!.includes("/approve"), "清空后重新审批");
});

test("透传与权限：无关文本、非管理员、他聊 pending 均不拦截", async (t) => {
	const { box, calls } = gate(t);
	assert.equal(await box.handleText(meta, "普通消息"), null);
	assert.equal(await box.handleText({ chatKey: "bot:u:guest", fromUserid: "guest", isGroup: false }, "/approve"), null);
	assert.equal(await box.handleText({ chatKey: "bot:u:guest", fromUserid: "guest", isGroup: false }, "/approvals"), null);
	await box.request(meta, "ls -la");
	assert.equal(await box.handleText(meta, "总结一下"), null, "非审批指令透传");
	assert.equal(await box.handleText({ chatKey: "bot:u:guest", fromUserid: "guest", isGroup: false }, "/approve"), null, "他聊无 pending");
	assert.deepEqual(calls, []);
});

test("执行失败回执且不再重试", async (t) => {
	const { box, calls } = gate(t, { execute: async () => { throw new Error("boom"); } });
	await box.request(meta, "uptime");
	assert.match(replyOf(await box.handleText(meta, "/approve")), /执行失败.*boom/s);
	assert.match(replyOf(await box.handleText(meta, "/approve")), /没有待批准/);
	assert.deepEqual(calls, []);
});

test("失败脚本会主动诊断，修订版再次审批后才重跑", async (t) => {
	const stateDir = mkdtempSync(path.join(tmpdir(), "mpb-repair-"));
	t.after(() => rmSync(stateDir, { recursive: true, force: true }));
	const original = "exit 3";
	const revised = "printf 'expected\\n'";
	const calls: string[] = [];
	const digested: string[] = [];
	const box = new ApprovalGate({
		stateDir,
		isAllowed: ({ fromUserid, isGroup }) => !isGroup && fromUserid === "admin",
		execute: async () => { throw new Error("unexpected command"); },
		executeScript: async (script) => {
			calls.push(script);
			return script === original ? { status: "failed", text: "脚本执行失败（退出码 3）" } : { status: "ok", text: "expected" };
		},
		repairScript: async (script: string, failure: { text: string }, goal?: string) => {
			digested.push(script, failure.text, goal ?? "");
			return { diagnosis: "显式退出导致目标输出未生成", script: revised };
		},
	});
	// 已经在会话放行过相同内容的修订版，也要再次确认这次异常后的重跑。
	await box.request(meta, revised, { kind: "script" });
	await box.handleText(meta, "/approve session");
	calls.length = 0;
	await box.request(meta, original, { kind: "script", goal: "输出 expected" });
	const failedReply = await box.handleText(meta, "/approve");
	assert.deepEqual(digested, [original, "脚本执行失败（退出码 3）", "输出 expected"]);
	assert.match(failedReply?.reply ?? "", /显式退出导致目标输出未生成/);
	assert.ok(failedReply?.reply.includes(revised));
	assert.match(failedReply?.reply ?? "", /\/approve/);
	// 失败/诊断/修订卡同样回流模型（模型据此知道脚本失败且修订稿待批）
	assert.match(failedReply?.continueWith ?? "", /退出码 3/);
	assert.match(failedReply?.continueWith ?? "", /显式退出导致目标输出未生成/);
	assert.deepEqual(calls, [original]);
	assert.equal((await box.handleText(meta, "/approve"))?.reply, "expected");
	assert.deepEqual(calls, [original, revised]);
});

test("脚本审批（kind=script）：走 executeScript、保留换行、会话作用域复用、deny/超时不执行", async (t) => {
	const stateDir = mkdtempSync(path.join(tmpdir(), "mpb-approve-script-"));
	t.after(() => rmSync(stateDir, { recursive: true, force: true }));
	const executed: string[] = [];
	const scriptRuns: string[] = [];
	let now = 0;
	const box = new ApprovalGate({
		stateDir,
		isAllowed: ({ fromUserid, isGroup }) => !isGroup && fromUserid === "admin",
		execute: async (command) => { executed.push(command); return `cmd:${command}`; },
		executeScript: async (script) => { scriptRuns.push(script); return `script:${script.slice(0, 30)}`; },
		pendingTtlMs: 60_000,
		now: () => now,
	});
	const script = "#!/bin/bash\necho hello\nfor i in 1 2 3; do echo $i; done";

	// 审批卡：标注脚本、显示主体（保留换行）、说明批准后自动创建并执行
	const card = await box.request(meta, script, { kind: "script" });
	assert.match(card ?? "", /想执行以下脚本，需要你的确认/);
	assert.match(card ?? "", /```bash/);
	assert.match(card ?? "", /标记原因：.*任意执行面/);
	assert.match(card ?? "", /echo hello/);
	assert.ok((card ?? "").split("\n").length >= 3, "脚本卡应保留换行");
	assert.match(card ?? "", /可创建子进程、修改文件/);
	assert.deepEqual(scriptRuns, [], "未批准不执行");

	// 会话作用域：/approve session 经 executeScript 执行一次；同脚本免批直行
	const sessionReply = await box.handleText(meta, "/approve session");
	assert.match(replyOf(sessionReply), /script:#!\/bin\/bash/);
	assert.match(sessionReply?.continueWith ?? "", /会话作用域/);
	assert.match(sessionReply?.continueWith ?? "", /for i in 1 2 3/, "脚本主体进回流消息");
	assert.deepEqual(scriptRuns, [script]);
	assert.equal(await box.request(meta, script, { kind: "script" }), null, "会话内同脚本免批直行");

	// 命令审批与脚本互不干扰（分类走 execute，作用域键 = 原文）
	const cmdCard = await box.request(meta, "ls -la");
	assert.match(cmdCard ?? "", /想执行以下命令，需要你的确认/);
	assert.match(cmdCard ?? "", /标记原因：/);
	assert.match(replyOf(await box.handleText(meta, "/approve")), /cmd:ls -la/);
	assert.deepEqual(executed, ["ls -la"]);

	// /deny 取消脚本审批且不执行
	const card2 = await box.request(meta, "echo denied-script", { kind: "script" });
	assert.match(card2 ?? "", /以下脚本/);
	assert.match(replyOf(await box.handleText(meta, "/deny")), /取消|未执行/);

	// 超时 fail-closed：不执行
	const card3 = await box.request(meta, "echo timeout-script", { kind: "script" });
	assert.match(card3 ?? "", /以下脚本/);
	now += 61_000;
	assert.match(replyOf(await box.handleText(meta, "/approve")), /超时/);
	assert.deepEqual(scriptRuns, [script], "deny/超时路径都不应执行脚本");
});

test("sweep 清除过期 pending 后 /approve 给解释性文案（2026-12 修复）", async (t) => {
	let now = 0;
	const { box, calls } = gate(t, { now: () => now, pendingTtlMs: 60_000 });
	await box.request(meta, "ls -la");
	now += 61_000;
	await box.sweep(); // sweeper 清掉过期 pending（serve 60s sweeper 同款路径）
	const reply = await box.handleText(meta, "/approve");
	assert.match(replyOf(reply), /已超时自动取消/);
	assert.match(replyOf(reply), /命令未执行/);
	assert.equal(reply?.continueWith, undefined, "超时解释性文案不触发续轮");
	assert.deepEqual(calls, []);
	// 10 分钟窗口过后回落普通文案
	now += 10 * 60_000 + 1;
	assert.match(replyOf(await box.handleText(meta, "/approve")), /当前没有待批准/);
});

test("覆盖语义：新请求替换旧 pending（/approve 批到的是最新命令）", async (t) => {
	const { box, calls } = gate(t);
	const first = await box.request(meta, "cat /var/log/first.log");
	assert.match(first ?? "", /first/);
	const second = await box.request(meta, "cat /var/log/second.log");
	assert.match(second ?? "", /second/, "新请求返回自己的卡（不再被「已有待批准」拒）");
	const reply = await box.handleText(meta, "/approve");
	assert.match(replyOf(reply), /out:cat/);
	assert.deepEqual(calls, ["cat /var/log/second.log"], "批准执行的是最新命令，旧的被顶掉未执行");
});

test("clear()：丢弃全部 pending（/clear 联动），approvals always 保留", async (t) => {
	const { box, calls } = gate(t);
	await box.request(meta, "cat /var/log/keep.log");
	box.clear();
	assert.match(replyOf(await box.handleText(meta, "/approve")), /当前没有待批准/);
	assert.deepEqual(calls, []);
	// clear 后新审批恢复正常
	await box.request(meta, "cat /var/log/next.log");
	assert.match(replyOf(await box.handleText(meta, "/approve")), /out:cat/);
});
