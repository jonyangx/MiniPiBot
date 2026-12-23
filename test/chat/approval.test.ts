import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import fs from "node:fs";
import { MountAuthority } from "../../tools/coding-sandbox.ts";
import { ApprovalGate, approvalOutcomeNote, formatExecutedReply, shouldResumeOnApproval, type ApprovalOutcomeEvent } from "../../src/chat/approval.ts";
import { scriptApprovalHash } from "../../src/chat/approval-cards.ts";
import { ApprovalStats, countScriptApprovals } from "../../src/chat/approval-stats.ts";

const meta = { chatKey: "bot:u:admin", fromUserid: "admin", isGroup: false };

function gate(t: TestContext, over: {
	now?: () => number;
	pendingTtlMs?: number;
	execute?: (command: string) => Promise<string>;
	stateDir?: string;
	/** 传入则启用 R2 直推模式（request 返回简短回执，卡片经 push 送达）；不传 = 模型转述回退。 */
	push?: (chatKey: string, text: string) => Promise<void> | void;
	/** BRD-009 R4：审批回执唤醒文案开关（未注入 = 默认开）。 */
	resumeNotify?: () => boolean;
} = {}) {
	const stateDir = over.stateDir ?? mkdtempSync(path.join(tmpdir(), "mpb-approve-"));
	t.after(() => rmSync(stateDir, { recursive: true, force: true }));
	const calls: string[] = [];
	const outcomes: ApprovalOutcomeEvent[] = [];
	const box = new ApprovalGate({
		stateDir,
		isAllowed: ({ fromUserid, isGroup }) => !isGroup && fromUserid === "admin",
		execute: over.execute ?? (async (command) => { calls.push(command); return `out:${command}`; }),
		now: over.now,
		pendingTtlMs: over.pendingTtlMs,
		push: over.push,
		resumeNotify: over.resumeNotify,
		onOutcome: (event) => outcomes.push(event),
	});
	return { stateDir, calls, box, outcomes };
}

test("审批卡与一次性执行：/approve 仅批当前命令", async (t) => {
	const { box, calls } = gate(t);
	const card = await box.request(meta, "cat /var/log/app.log");
	assert.match(card ?? "", /cat \/var\/log\/app\.log/);
	assert.match(card ?? "", /\/approve session/);
	assert.match(card ?? "", /300 秒/);
	assert.deepEqual(calls, []);
	assert.match((await box.handleText(meta, "/approve")) ?? "", /out:cat/);
	assert.deepEqual(calls, ["cat /var/log/app.log"]);
	assert.match((await box.handleText(meta, "/approve")) ?? "", /没有待批准/);
	assert.deepEqual(calls, ["cat /var/log/app.log"]);
});

test("/deny 与超时都不执行", async (t) => {
	let now = 0;
	const { box, calls } = gate(t, { now: () => now, pendingTtlMs: 60_000 });
	await box.request(meta, "ls -la");
	assert.match((await box.handleText(meta, "/deny")) ?? "", /取消|未执行/);
	assert.deepEqual(calls, []);
	await box.request(meta, "ls -la");
	now += 60_000;
	assert.match((await box.handleText(meta, "/approve")) ?? "", /超时/);
	assert.deepEqual(calls, []);
});

test("session 作用域：同命令会话内免批，异命令仍需审批，TTL 过期重批", async (t) => {
	let now = 0;
	const { box, calls } = gate(t, { now: () => now, pendingTtlMs: 60_000 });
	assert.ok((await box.request(meta, "uptime"))!.includes("/approve"));
	assert.match((await box.handleText(meta, "/approve session")) ?? "", /out:uptime/);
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
	assert.match((await first.box.handleText(meta, "/approve always")) ?? "", /out:systemctl/);
	// BRD-006 R6：永久放行存 config.json approval.always（旧 approvals.json 已迁移）。
	const cfg = JSON.parse(await readFile(path.join(stateDir, "config.json"), "utf8")) as { approval?: { always?: string[] } };
	assert.ok(cfg.approval?.always?.includes("systemctl status nginx"), "永久放行落 config.json approval.always");
	const second = gate(t, { stateDir });
	assert.equal(await second.box.request(meta, "systemctl status nginx"), null, "永久放行跨实例直行");
	assert.match((await second.box.handleText(meta, "/approvals")) ?? "", /systemctl status nginx/);
	assert.match((await second.box.handleText(meta, "/approvals clear")) ?? "", /清空/);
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
	assert.match((await box.handleText(meta, "/approve")) ?? "", /执行失败.*boom/s);
	assert.match((await box.handleText(meta, "/approve")) ?? "", /没有待批准/);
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
	assert.match(failedReply ?? "", /显式退出导致目标输出未生成/);
	assert.ok(failedReply?.includes(revised));
	assert.match(failedReply ?? "", /\/approve/);
	assert.deepEqual(calls, [original]);
	// 2026-12 输出纪律：成功只发简短回执（输出经 modelResult 走结局 note → 续跑轮）。
	const okReply = await box.handleText(meta, "/approve");
	assert.match(okReply ?? "", /脚本已执行完成/);
	assert.ok(!okReply?.includes("expected"), "用户直答不内联输出原文");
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
	assert.match(card ?? "", /```(?:bash|cmd)/);
	assert.match(card ?? "", /标记原因：.*任意执行面/);
	assert.match(card ?? "", /echo hello/);
	assert.ok((card ?? "").split("\n").length >= 3, "脚本卡应保留换行");
	assert.match(card ?? "", /可创建子进程、修改文件/);
	assert.deepEqual(scriptRuns, [], "未批准不执行");
	// 回归 pin（2026-12 实机卡出现两行相同「标记原因」的排查）：模板渲染恰好一次——
	// script 卡与命令卡都不允许重复（将来模板改动意外重复会在此失败）。
	assert.equal((card ?? "").split("标记原因").length - 1, 1, "脚本卡「标记原因」恰好一次");
	{
		const stateDir2 = mkdtempSync(path.join(tmpdir(), "mpb-approve-card-once-"));
		t.after(() => rmSync(stateDir2, { recursive: true, force: true }));
		const cmdBox = new ApprovalGate({ stateDir: stateDir2, isAllowed: () => true, execute: async (c) => `ran:${c}` });
		const cmdCard = await cmdBox.request(meta, "curl -s https://wttr.in/lijiang");
		assert.equal((cmdCard ?? "").split("标记原因").length - 1, 1, "命令卡「标记原因」恰好一次");
	}

	// 会话作用域：/approve session 经 executeScript 执行一次；同脚本免批直行
	assert.match((await box.handleText(meta, "/approve session")) ?? "", /script:#!\/bin\/bash/);
	assert.deepEqual(scriptRuns, [script]);
	assert.equal(await box.request(meta, script, { kind: "script" }), null, "会话内同脚本免批直行");

	// 命令审批与脚本互不干扰（分类走 execute，作用域键 = 原文）
	const cmdCard = await box.request(meta, "ls -la");
	assert.match(cmdCard ?? "", /想执行以下命令，需要你的确认/);
	assert.match(cmdCard ?? "", /标记原因：/);
	assert.match((await box.handleText(meta, "/approve")) ?? "", /cmd:ls -la/);
	assert.deepEqual(executed, ["ls -la"]);

	// /deny 取消脚本审批且不执行
	const card2 = await box.request(meta, "echo denied-script", { kind: "script" });
	assert.match(card2 ?? "", /以下脚本/);
	assert.match((await box.handleText(meta, "/deny")) ?? "", /取消|未执行/);

	// 超时 fail-closed：不执行
	const card3 = await box.request(meta, "echo timeout-script", { kind: "script" });
	assert.match(card3 ?? "", /以下脚本/);
	now += 61_000;
	assert.match((await box.handleText(meta, "/approve")) ?? "", /超时/);
	assert.deepEqual(scriptRuns, [script], "deny/超时路径都不应执行脚本");
});

test("sweep 清除过期 pending 后 /approve 给解释性文案（R6：取消 10 分钟窗口，任何时刻都带原因）", async (t) => {
	let now = 0;
	const { box, calls } = gate(t, { now: () => now, pendingTtlMs: 60_000 });
	await box.request(meta, "ls -la");
	now += 61_000;
	await box.sweep(); // sweeper 清掉过期 pending（serve 60s sweeper 同款路径）
	const reply = await box.handleText(meta, "/approve");
	assert.match(reply ?? "", /已超时自动取消/);
	assert.match(reply ?? "", /ls -la/, "落空文案带最近一次请求摘要");
	assert.deepEqual(calls, []);
	// R6：10 分钟窗口取消后仍解释（不再回落裸文案）
	now += 10 * 60_000 + 1;
	const late = await box.handleText(meta, "/approve");
	assert.match(late ?? "", /已超时自动取消/);
	assert.match(late ?? "", /当前没有待批准/);
});

test("R3 多请求队列：新请求追加编号不替换；多待批 /approve 要求带编号；重复请求合并", async (t) => {
	const { box, calls } = gate(t);
	const first = await box.request(meta, "cat /var/log/first.log");
	assert.match(first ?? "", /first/);
	const second = await box.request(meta, "cat /var/log/second.log");
	assert.match(second ?? "", /second/, "新请求返回自己的卡（不再被「已有待批准」拒）");
	// D3：多待批时无编号 /approve 要求带编号，避免误批
	const ambiguous = await box.handleText(meta, "/approve");
	assert.match(ambiguous ?? "", /请带编号/);
	assert.deepEqual(calls, [], "未编号不执行");
	// 编号批准：批 #2 执行的是第二请求，#1 保留
	assert.match((await box.handleText(meta, "/approve 2")) ?? "", /out:cat/);
	assert.deepEqual(calls, ["cat /var/log/second.log"]);
	// #1 仍在队列
	assert.match((await box.handleText(meta, "/approve 1")) ?? "", /out:cat/);
	assert.deepEqual(calls, ["cat /var/log/second.log", "cat /var/log/first.log"]);
	// 同命令去重：重复请求合并（刷新时限，不出新卡）
	const dup = await box.request(meta, "cat /var/log/dupe.log");
	assert.match(dup ?? "", /想执行以下命令/);
	const merged = await box.request(meta, "cat /var/log/dupe.log");
	assert.match(merged ?? "", /已在待批队列/, "相同请求合并并提示，不出新卡");
	const list = (await box.handleText(meta, "/deny all")) ?? "";
	assert.match(list, /已取消全部/);
});

test("clear()：丢弃全部 pending（/clear 联动），approvals always 保留", async (t) => {
	const { box, calls } = gate(t);
	await box.request(meta, "cat /var/log/keep.log");
	box.clear();
	assert.match((await box.handleText(meta, "/approve")) ?? "", /当前没有待批准/);
	assert.deepEqual(calls, []);
	// clear 后新审批恢复正常
	await box.request(meta, "cat /var/log/next.log");
	assert.match((await box.handleText(meta, "/approve")) ?? "", /out:cat/);
});

test("R1 结局回注：approve/deny/超时/被替换四类结局都发 onOutcome", async (t) => {
	let now = 0;
	const { box, calls, outcomes } = gate(t, { now: () => now });
	// executed（含回执摘要）
	await box.request(meta, "systemctl restart nginx");
	await box.handleText(meta, "/approve");
	assert.deepEqual(calls, ["systemctl restart nginx"]);
	const executed = outcomes.find((e) => e.kind === "executed");
	assert.ok(executed, "executed 结局应回调");
	assert.equal(executed.chatKey, meta.chatKey);
	assert.equal(executed.pendingKind, "command");
	assert.match(executed.command ?? "", /systemctl/);
	assert.match(executed.result ?? "", /out:systemctl/, "回执摘要随事件携带");
	// denied
	await box.request(meta, "rm /tmp/a");
	await box.handleText(meta, "/deny");
	assert.ok(outcomes.some((e) => e.kind === "denied" && e.command === "rm /tmp/a"), "denied 结局应回调");
	assert.deepEqual(calls, ["systemctl restart nginx"], "denied 不执行");
	// expired（sweep 路径）
	await box.request(meta, "df -h");
	now += 300_001;
	await box.sweep();
	assert.ok(outcomes.some((e) => e.kind === "expired" && e.command === "df -h"), "expired 结局应回调");
	// superseded（替换语义仅保留给脚本修订——R3.4）
	await box.request(meta, "echo one\necho two", { kind: "script" });
	await box.request(meta, "echo three\necho four", { kind: "script" });
	const superseded = outcomes.filter((e) => e.kind === "superseded");
	assert.equal(superseded.length, 1);
	assert.equal(superseded[0].command, "echo one\necho two");
	// 脚本结局 pendingKind=script
	const scriptDir = mkdtempSync(path.join(tmpdir(), "mpb-script-out-"));
	t.after(() => rmSync(scriptDir, { recursive: true, force: true }));
	const scriptOutcomes: ApprovalOutcomeEvent[] = [];
	const scriptBox = new ApprovalGate({
		stateDir: scriptDir,
		isAllowed: () => true,
		execute: async () => "x",
		executeScript: async () => ({ status: "ok", text: "done" }),
		onOutcome: (e) => scriptOutcomes.push(e),
	});
	await scriptBox.request(meta, "echo hi\nexit 0", { kind: "script" });
	await scriptBox.handleText(meta, "/approve");
	assert.ok(scriptOutcomes.some((e) => e.kind === "executed" && e.pendingKind === "script"));
});

test("R2 宿主直推首张卡，窗口内后续请求合并发送", async (t) => {
	t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 0 });
	const pushes: { chatKey: string; text: string }[] = [];
	const { box } = gate(t, { push: async (chatKey, text) => { pushes.push({ chatKey, text }); } });
	const ack = await box.request(meta, "cat /var/log/app.log");
	assert.ok(ack, "push 模式下 request 返回简短回执");
	assert.match(ack, /审批卡已直接发送给用户/);
	assert.match(ack, /cat \/var\/log\/app\.log/, "回执含待批内容（模型知情）");
	assert.doesNotMatch(ack, /仅本次执行/, "回执不含完整卡体（模型不转述）");
	assert.equal(pushes.length, 1);
	assert.equal(pushes[0].chatKey, meta.chatKey);
	assert.match(pushes[0].text, /想执行以下命令，需要你的确认/, "卡片直推通道");
	assert.match(pushes[0].text, /\/approve session/);
	// R3 多请求队列：第二个请求入队（合并窗口内推送汇总卡），不再有「替换」说明
	await box.request(meta, "cat /var/log/second.log");
	assert.equal(pushes.length, 1, "合并窗口内不重复推送");
	t.mock.timers.tick(3000);
	assert.equal(pushes.length, 2);
	assert.match(pushes[1].text, /second\.log/, "最后一张卡包含新请求");
	assert.match(pushes[1].text, /app\.log/, "汇总卡同时列出既有待批（合并窗口）");
	assert.match(pushes[1].text, /approve all|approve <编号>|逐条处理/, "汇总卡带批量决策指引");
	// 卡片投递失败时结束请求，审批人不会处理一张未看到的卡。
	const failing = gate(t, { push: async () => { throw new Error("channel down"); } });
	const ack2 = await failing.box.request(meta, "echo ok");
	assert.match(ack2 ?? "", /审批卡发送失败/);
	assert.match((await failing.box.handleText(meta, "/approve")) ?? "", /没有待批准/);
	assert.deepEqual(failing.calls, []);
});

test("R3 pending 感知：describePending 返回摘要+剩余时间，无 pending 为 undefined", async (t) => {
	let now = 0;
	const { box } = gate(t, { now: () => now, pendingTtlMs: 60_000 });
	assert.equal(box.describePending(meta.chatKey), undefined);
	await box.request(meta, "cat /var/log/app.log");
	const notice = box.describePending(meta.chatKey);
	assert.ok(notice);
	assert.match(notice, /待批审批/);
	assert.match(notice, /cat \/var\/log\/app\.log/);
	assert.match(notice, /60 秒后自动取消/);
	now += 30_000;
	assert.match(box.describePending(meta.chatKey) ?? "", /30 秒后自动取消/, "剩余时间随时间递减");
	await box.handleText(meta, "/deny");
	assert.equal(box.describePending(meta.chatKey), undefined, "处理完不再提示");
	// 脚本 pending 标注为脚本
	await box.request(meta, "echo hi\nexit 0", { kind: "script" });
	assert.match(box.describePending(meta.chatKey) ?? "", /脚本 `echo hi/);
});

test("R4 规范化作用域匹配：同图变体免批，语义性变化必出卡", async (t) => {
	const { box } = gate(t);
	// 会话作用域：flag 换序、可执行文件路径写法、位置参数路径尾斜杠 —— 同一命令
	assert.ok((await box.request(meta, "ls -la /tmp"))!.includes("/approve"));
	assert.match((await box.handleText(meta, "/approve session")) ?? "", /out:ls/);
	assert.equal(await box.request(meta, "ls /tmp -la"), null, "flag 换序同命令免批");
	assert.equal(await box.request(meta, "/bin/ls -la /tmp"), null, "可执行文件 basename 归一");
	assert.equal(await box.request(meta, "ls -la /tmp/"), null, "位置参数路径尾斜杠归一");
	assert.equal(await box.request(meta, "ls -lav /tmp"), null, "纯信息类 flag 追加（-v）不重复出卡");
	// 语义性变化：换文件、危险 flag —— 必出卡
	assert.ok((await box.request(meta, "ls -la /etc"))!.includes("/approve"), "换目标目录必出卡");
	assert.ok((await box.request(meta, "ls -la /tmp /etc"))!.includes("/approve"), "加位置参数必出卡");
	// 清掉前面两项（多待批时 /approve 需带编号——R3/D3），再验证 grep 作用域
	assert.match((await box.handleText(meta, "/deny all")) ?? "", /已取消全部/);
	// 危险 flag 变体（对抗）：追加非信息类 flag 不放行
	assert.ok((await box.request(meta, "grep -r foo /etc/nginx"))!.includes("/approve"));
	assert.match((await box.handleText(meta, "/approve session")) ?? "", /out:grep/);
	assert.equal(await box.request(meta, "grep foo -r /etc/nginx"), null, "换序仍放行");
	assert.ok((await box.request(meta, "grep -ri foo /etc/nginx"))!.includes("/approve"), "追加语义性 flag（-i）必出卡");
	// always 作用域规范化匹配（跨实例）
	const stateDir = mkdtempSync(path.join(tmpdir(), "mpb-approve-canonical-"));
	t.after(() => rmSync(stateDir, { recursive: true, force: true }));
	const first = gate(t, { stateDir });
	assert.ok((await first.box.request(meta, "systemctl status nginx"))!.includes("/approve"));
	assert.match((await first.box.handleText(meta, "/approve always")) ?? "", /out:systemctl/);
	const second = gate(t, { stateDir });
	assert.equal(await second.box.request(meta, "/usr/bin/systemctl status nginx"), null, "always 作用域同样抗文本方差");
	assert.ok((await second.box.request(meta, "systemctl restart nginx"))!.includes("/approve"), "不同子命令必出卡");
	// 脚本作用域仍精确匹配（不做规范化）
	const third = gate(t);
	const script = "echo one\necho two";
	assert.ok((await third.box.request(meta, script, { kind: "script" }))!.includes("/approve"));
	assert.match((await third.box.handleText(meta, "/approve session")) ?? "", /脚本已执行|echo one/);
	assert.equal(await third.box.request(meta, script, { kind: "script" }), null);
	assert.ok((await third.box.request(meta, `${script}\necho three`, { kind: "script" }))!.includes("/approve"), "脚本变化必出卡");
});

test("R6 落空文案永有解释：executed/denied/superseded/无历史 各有对应文案", async (t) => {
	let now = 0;
	const { box, calls } = gate(t, { now: () => now });
	// 无任何历史：引导文案（不再是裸「没有待批准」）
	assert.match((await box.handleText(meta, "/approve")) ?? "", /bot 发出审批卡后/);
	// executed 之后再次 /approve：解释「已批准并执行」
	await box.request(meta, "uptime");
	assert.match((await box.handleText(meta, "/approve")) ?? "", /out:uptime/);
	const afterExec = await box.handleText(meta, "/approve");
	assert.match(afterExec ?? "", /已被你批准并执行完成/);
	assert.match(afterExec ?? "", /uptime/);
	assert.deepEqual(calls, ["uptime"], "重复 /approve 不重复执行");
	// denied 之后 /deny 落空：解释「已取消」
	await box.request(meta, "cat b.log");
	assert.match((await box.handleText(meta, "/deny")) ?? "", /已取消/);
	assert.match((await box.handleText(meta, "/deny")) ?? "", /已被你取消/);
	// superseded：旧请求被替换后，若再落空（新请求已处理），解释替换
	// （R3 起命令 pending 追加入队不再替换；替换语义仅保留给脚本修订/计划——R3.4）
	await box.request(meta, "echo c\necho d", { kind: "script" });
	await box.request(meta, "echo e\necho f", { kind: "script" });
	assert.match((await box.handleText(meta, "/approve")) ?? "", /echo e/);
	assert.match((await box.handleText(meta, "/approve")) ?? "", /已被你批准并执行完成/);
	// 相对时间出现在文案中（history 记录的是结局时刻：先推进到超时，再推进 5 分钟）
	now += 120_000;
	await box.request(meta, "cat e.log");
	now += 300_001;
	await box.sweep();
	now += 5 * 60_000;
	assert.match((await box.handleText(meta, "/approve")) ?? "", /5 分钟前/, "带相对时间");
});

// ---- BRD-004 R3：挂载授权卡复用三级作用域（gate × MountAuthority 接线） ----

test("BRD-004 R3：挂载授权——卡直推、always 进 config.json sandbox.grants 而非 approval.always、session 免卡、deny/结局回注", async (t) => {
	const ext = mkdtempSync(path.join(tmpdir(), "mpb-mount-ext-"));
	const state = mkdtempSync(path.join(tmpdir(), "mpb-mount-state-"));
	t.after(() => { rmSync(ext, { recursive: true, force: true }); rmSync(state, { recursive: true, force: true }); });
	const access = { chatKey: "bot:u:admin", workspaceRoot: state };
	const authority = new MountAuthority({ stateDir: state, config: { ro: [], rw: [], mask: [] } });
	const pushes: string[] = [];
	const outcomes: ApprovalOutcomeEvent[] = [];
	const box = new ApprovalGate({
		stateDir: state,
		isAllowed: () => true,
		execute: async () => "x",
		push: async (_chatKey, text) => { pushes.push(text); },
		onOutcome: (e) => outcomes.push(e),
		mountGranted: (host) => authority.isGranted(host, access),
		executeMount: async (mount) => {
			const rule = authority.grant(mount.command, mount.mode, { scope: mount.scope, access });
			return `已授权挂载：${mount.command} → ${rule.sandbox}（${mount.mode}）`;
		},
	});
	const target = path.join(ext, "collab");
	fs.mkdirSync(target, { recursive: true });
	// 1) 出卡 + 宿主直推（卡含目录/模式/why）
	const ack = await box.request(meta, target, { kind: "mount", mode: "rw", why: "修改外部配置" });
	assert.match(ack ?? "", /目录挂载授权/);
	assert.doesNotMatch(ack ?? "", /请求为编码沙箱/, "push 模式下工具结果为回执");
	assert.equal(pushes.length, 1);
	assert.match(pushes[0]!, /请求为编码沙箱挂载外部目录/);
	assert.match(pushes[0]!, /读写/);
	assert.match(pushes[0]!, /修改外部配置/, "why 上卡（Hermes 式 Why it was flagged）");
	assert.match(pushes[0]!, /沙箱|挂载/);
	// 2) /approve always → executeMount(scope=always) → config.json sandbox.grants；approval.always 不受污染
	const reply = await box.handleText(meta, "/approve always");
	assert.match(reply ?? "", /已授权挂载/);
	const mountCfg = JSON.parse(fs.readFileSync(path.join(state, "config.json"), "utf8")) as { sandbox?: { grants?: Array<{ host?: string }> }; approval?: { always?: unknown } };
	assert.ok(mountCfg.sandbox?.grants?.some((g) => String(g.host).includes("collab")), "挂载授权落 config.json sandbox.grants");
	assert.ok(!mountCfg.approval?.always, "挂载授权不进命令 approval.always");
	assert.ok(authority.isGranted(target));
	// 3) 再请求同目录 → mountGranted 短路，无卡无新推送
	assert.equal(await box.request(meta, target, { kind: "mount", mode: "rw" }), null);
	assert.equal(pushes.length, 1);
	// 4) R1 结局回注：模型下轮知情（pendingKind=mount）
	const granted = outcomes.find((e) => e.kind === "executed" && e.pendingKind === "mount");
	assert.ok(granted, "挂载授权结局回调");
	assert.match(granted!.result ?? "", /已授权挂载/);
	// 5) session 作用域：/approve session 后同目录免卡
	const target2 = path.join(ext, "collab2");
	fs.mkdirSync(target2, { recursive: true });
	await box.request(meta, target2, { kind: "mount", mode: "ro" });
	assert.match((await box.handleText(meta, "/approve session")) ?? "", /已授权挂载/);
	assert.equal(await box.request(meta, target2, { kind: "mount", mode: "ro" }), null, "session 作用域免卡");
	// 6) /deny：不授权
	const target3 = path.join(ext, "collab3");
	fs.mkdirSync(target3, { recursive: true });
	await box.request(meta, target3, { kind: "mount", mode: "ro" });
	assert.match((await box.handleText(meta, "/deny")) ?? "", /已取消/);
	assert.equal(authority.isGranted(target3), false, "deny 后无授权");
	// 7) approvalOutcomeNote mount 措辞
	assert.match(
		approvalOutcomeNote({ chatKey: meta.chatKey, kind: "executed", pendingKind: "mount", command: target, result: "已授权" }),
		/目录挂载授权/,
	);
});

// ---- BRD-009：审批事件唤醒闭环（R2 唤醒策略 / R3 回执双形态 / R4 文案如实描述） ----

test("BRD-009 R2：唤醒策略表——executed(command/script/mount)=true、executed(task)=false、expired=true、denied/superseded=false", () => {
	const ev = (kind: ApprovalOutcomeEvent["kind"], pendingKind: ApprovalOutcomeEvent["pendingKind"]): ApprovalOutcomeEvent =>
		({ chatKey: meta.chatKey, kind, pendingKind, command: "x" });
	assert.equal(shouldResumeOnApproval(ev("executed", "command")), true);
	assert.equal(shouldResumeOnApproval(ev("executed", "script")), true);
	assert.equal(shouldResumeOnApproval(ev("executed", "mount")), true);
	assert.equal(shouldResumeOnApproval(ev("executed", "task")), false, "工作单编排启动 ack 不唤醒（宿主编排器自推进）");
	assert.equal(shouldResumeOnApproval(ev("expired", "command")), true);
	assert.equal(shouldResumeOnApproval(ev("expired", "task")), true, "expired 恒唤醒（pending 已消失，用户需知情）");
	assert.equal(shouldResumeOnApproval(ev("denied", "command")), false, "用户自己取消，被动知情即可");
	assert.equal(shouldResumeOnApproval(ev("superseded", "command")), false, "新卡已替换，被动知情即可");
});

test("BRD-009 R3：formatExecutedReply 阈值内零落盘（modelResult 内联全文，无 spillover 目录）", (t) => {
	const stateDir = mkdtempSync(path.join(tmpdir(), "mpb-approve-r3-"));
	t.after(() => rmSync(stateDir, { recursive: true, force: true }));
	const output = "x".repeat(10_000);
	const { reply, modelResult } = formatExecutedReply({
		command: "cat /var/log/app.log", output, ok: true, stateDir, maxChars: 100_000,
	});
	assert.ok(modelResult?.includes(output), "阈值内模型侧内联完整输出（结局 note/等待器数据源，与旧 emit 回退链等价）");
	assert.match(reply, /已执行：cat \/var\/log\/app\.log/);
	assert.ok(!reply.includes(output), "2026-12 输出纪律：用户直答只发简短回执，不内联输出原文");
	assert.ok(!fs.existsSync(path.join(stateDir, "tmp", "spillover")), "零写盘（无谓不写 SD）");
});

test("BRD-009 R3：formatExecutedReply 超阈值落盘——reply 简短回执、modelResult 换紧凑桩、原文逐字节一致", async (t) => {
	const stateDir = mkdtempSync(path.join(tmpdir(), "mpb-approve-spill-"));
	t.after(() => rmSync(stateDir, { recursive: true, force: true }));
	const output = "x".repeat(200_000);
	const { reply, modelResult } = formatExecutedReply({
		command: "cat big.log", output, ok: true, stateDir, maxChars: 100_000,
	});
	assert.ok(reply.length < 500 && !reply.includes(output), "用户直答只发简短回执（输出纪律，不内联 2 万）");
	assert.ok(modelResult, "超阈值时模型侧换桩");
	assert.match(modelResult, /tmp\/spillover\/approval-/, "桩含落盘路径");
	assert.match(modelResult, /cat \/ head \/ tail/, "桩含白名单只读 cat 提示（chat 会话无 read 工具）");
	assert.match(modelResult, /共 200000 字符/, "桩含字/行数");
	assert.ok(modelResult.length <= 1500, "紧凑桩在 emit 1500 / note 1400 截断链内完整保留");
	const dir = path.join(stateDir, "tmp", "spillover");
	const files = fs.readdirSync(dir);
	assert.equal(files.length, 1, "恰好落盘一个文件");
	const persisted = await readFile(path.join(dir, files[0]!), "utf8");
	assert.equal(persisted.length, 200_000);
	assert.equal(persisted, output, "落盘内容与原始输出逐字节一致");
});

test("BRD-009 R3：失败回执同样落盘（状态行换失败形态，桩含失败状态行与路径）", (t) => {
	const stateDir = mkdtempSync(path.join(tmpdir(), "mpb-approve-fail-"));
	t.after(() => rmSync(stateDir, { recursive: true, force: true }));
	const output = "e".repeat(150_000);
	const { reply, modelResult } = formatExecutedReply({
		command: "make build", output, ok: false, reason: "退出码 2", stateDir, maxChars: 100_000,
	});
	assert.match(reply, /命令执行失败（退出码 2）：/);
	assert.ok(reply.length < 21_000, "失败直答同样内联截 2 万字符");
	assert.ok(modelResult, "失败且超阈值同样落盘");
	assert.match(modelResult, /命令执行失败（退出码 2）/, "模型侧桩同样带失败状态行");
	assert.match(modelResult, /tmp\/spillover\/approval-/, "失败桩同样含落盘路径");
});

test("BRD-009 R4：审批回执文案随唤醒开关如实描述；结局 note 带输出纪律与 cat 提示", async (t) => {
	// (a) resumeNotify 默认（未注入）与显式 true：回执含唤醒描述
	const on = gate(t, { push: async () => {} });
	const ackOn = await on.box.request(meta, "cat /var/log/a.log");
	assert.match(ackOn ?? "", /自动唤醒你一轮/);
	assert.match(ackOn ?? "", /当轮直接给出执行结论/);
	const onExplicit = gate(t, { push: async () => {}, resumeNotify: () => true });
	assert.match((await onExplicit.box.request(meta, "cat /var/log/b.log")) ?? "", /自动唤醒你一轮/, "显式 true 同默认");
	// (a) resumeNotify=false：如实描述「随下一条用户消息生效」，不提唤醒
	const off = gate(t, { push: async () => {}, resumeNotify: () => false });
	const ackOff = await off.box.request(meta, "cat /var/log/c.log");
	assert.doesNotMatch(ackOff ?? "", /自动唤醒你一轮/);
	assert.match(ackOff ?? "", /随下一条用户消息生效/);
	// (b) approvalOutcomeNote executed：输出纪律（当轮直接给结论、不等催促）
	const executed = approvalOutcomeNote({ chatKey: meta.chatKey, kind: "executed", pendingKind: "command", command: "cat file.txt", result: "file.txt" });
	assert.match(executed, /当轮直接给出执行结论/);
	assert.match(executed, /不要等待用户催促/);
	assert.ok(!executed.includes("cat / head / tail"), "回执无落盘路径时不带 cat 提示");
	// (b) 回执含溢出落盘路径 → 追加 cat 提示
	const spilled = approvalOutcomeNote({ chatKey: meta.chatKey, kind: "executed", pendingKind: "command", command: "cat file.txt", result: "完整输出已保存到 /state/tmp/spillover/approval-x.txt" });
	assert.match(spilled, /cat \/ head \/ tail/);
	// (b) expired：唤醒当轮直接告知用户超时取消
	const expired = approvalOutcomeNote({ chatKey: meta.chatKey, kind: "expired", pendingKind: "command", command: "cat file.txt" });
	assert.match(expired, /本轮直接告知用户/);
});

/* ---------------- BRD-013 R5.4：gate-only 审批卡加注 ---------------- */

test("BRD-013 R5.4：sandboxNote 注入 → 命令卡与脚本卡加注「本机无沙箱兜底」；未注入不加注", async (t) => {
	const notes: (string | undefined)[] = [];
	const box = new ApprovalGate({
		stateDir: mkdtempSync(path.join(tmpdir(), "mpb-approve-note-")),
		isAllowed: ({ fromUserid, isGroup }) => !isGroup && fromUserid === "admin",
		execute: async (command) => `out:${command}`,
		sandboxNote: () => notes.length ? undefined : "本机无沙箱兜底：命令将在宿主直接执行（gate-only），审批前请仔细核对命令与路径。",
	});
	t.after(() => { void box; });
	const card = (await box.request(meta, "curl example.com", {})) ?? "";
	assert.match(card, /无沙箱兜底/);
	// 脚本卡同样加注
	const scriptCard = (await box.request(meta, "echo done", { kind: "script" })) ?? "";
	assert.match(scriptCard, /无沙箱兜底/);
	// 挂载卡不加注（本就描述沙箱授权语义）
	const mountCard = (await box.request(meta, "/tmp/outside", { kind: "mount", mode: "ro" })) ?? "";
	assert.doesNotMatch(mountCard, /无沙箱兜底/);
});

test("BRD-013 R5.4：未注入 sandboxNote → 卡片保持原形态（Linux 激活沙箱部署零变化）", async (t) => {
	const { box } = gate(t);
	const card = (await box.request(meta, "curl example.com", {})) ?? "";
	assert.doesNotMatch(card, /无沙箱兜底/);
	assert.match(card, /标记原因/);
});

test("审批持久认领写入失败时不派发，恢复存储后原请求可批准", async (t) => {
	const { stateDir, box, calls } = gate(t);
	await box.request(meta, "fixture command");
	const pending = path.join(stateDir, "approvals-pending.json");
	const backup = pending + ".original";
	fs.renameSync(pending, backup);
	fs.mkdirSync(pending);
	assert.match((await box.handleText(meta, "/approve")) ?? "", /认领未能持久化/);
	assert.deepEqual(calls, []);
	assert.equal(box.pendingCount(meta.chatKey), 1);
	fs.rmdirSync(pending);
	fs.renameSync(backup, pending);
	assert.match((await box.handleText(meta, "/approve")) ?? "", /out:fixture command/);
	assert.deepEqual(calls, ["fixture command"]);
});

test("恢复时报告已认领但未结算的请求，且已结算回执可再次查询", async (t) => {
	const stateDir = mkdtempSync(path.join(tmpdir(), "mpb-approved-recovery-"));
	const secondState = mkdtempSync(path.join(tmpdir(), "mpb-approved-copy-"));
	t.after(() => rmSync(secondState, { recursive: true, force: true }));
	let unblock!: () => void;
	const execution = new Promise<void>((resolve) => { unblock = resolve; });
	const one = gate(t, { stateDir, execute: async () => { await execution; return "done"; } });
	const id = "180bfb7e-ec6d-450a-8803-31d57195a792";
	await one.box.request(meta, "fixture command", { approvalId: id });
	const reply = one.box.handleText(meta, "/approve " + id);
	try {
		fs.copyFileSync(path.join(stateDir, "approvals-pending.json"), path.join(secondState, "approvals-pending.json"));
		const recovery = gate(t, { stateDir: secondState });
		assert.deepEqual(recovery.box.restorePersisted().unknown, [{ chatKey: meta.chatKey, seq: 1 }]);
		assert.equal(recovery.box.pendingCount(meta.chatKey), 0);
		assert.match((await recovery.box.handleText(meta, "/approve " + id)) ?? "", /结果待核对/);
		assert.deepEqual(recovery.calls, []);
	} finally {
		unblock();
		await reply;
	}
	const restarted = gate(t, { stateDir });
	assert.deepEqual(restarted.box.restorePersisted().unknown, []);
	assert.match((await restarted.box.handleText(meta, "/approve " + id)) ?? "", /已被批准并执行完成/);
});

test("BRD-042 R4：同款脚本批准恰计一次——deny/超时/被替换/落空/执行失败回执均不双计（幂等）", async (t) => {
	const stateDir = mkdtempSync(path.join(tmpdir(), "mpb-approve-r4-"));
	t.after(() => rmSync(stateDir, { recursive: true, force: true }));
	// ApprovalStats 实例直作 telemetry（serve 同款结构兼容接法；含 R4 recordScriptApproval）。
	const stats = new ApprovalStats({ stateDir });
	let now = 0;
	let ok = true;
	const box = new ApprovalGate({
		stateDir,
		isAllowed: () => true,
		execute: async () => "x",
		executeScript: async () => (ok ? { status: "ok", text: "done", exitCode: 0 } : { status: "failed", text: "r4 失败（退出码 3）", exitCode: 3 }),
		now: () => now,
		pendingTtlMs: 60_000,
		telemetry: stats,
	});
	const script = "echo r4-once";
	const sha = scriptApprovalHash(script);
	const count = (): number => countScriptApprovals(stateDir, sha);
	// deny / 被替换（superseded 不执行）/ 超时 都不计数
	await box.request(meta, script, { kind: "script" });
	await box.handleText(meta, "/deny");
	await box.request(meta, `${script}\necho more`, { kind: "script" });
	await box.request(meta, script, { kind: "script" }); // 同 kind 替换上一条（superseded）
	await box.handleText(meta, "/deny");
	await box.request(meta, script, { kind: "script" });
	now += 61_000; // 出卡后才推过期限——/approve 走超时结算
	assert.match((await box.handleText(meta, "/approve")) ?? "", /超时/);
	assert.equal(count(), 0, "deny/被替换/超时路径均不计数");
	// 批准 → 恰计一次且即时落盘
	await box.request(meta, script, { kind: "script" });
	assert.match((await box.handleText(meta, "/approve")) ?? "", /脚本已执行完成/);
	assert.equal(count(), 1, "批准终态恰计一次");
	// 落空重复 /approve 不双计（claim 已移出待批队列）
	assert.match((await box.handleText(meta, "/approve")) ?? "", /没有待批准/);
	assert.equal(count(), 1);
	// 执行失败（approved_failed）也计——批准已落地；再次批准同款累加
	ok = false;
	await box.request(meta, script, { kind: "script" });
	assert.match((await box.handleText(meta, "/approve")) ?? "", /r4 失败/);
	assert.equal(count(), 2, "approved_failed 终态照计（用户批准已落地）");
	ok = true;
	await box.request(meta, script, { kind: "script" });
	assert.match((await box.handleText(meta, "/approve")) ?? "", /脚本已执行完成/);
	assert.equal(count(), 3, "复批累加（第 2+ 次的判定依据）");
});

test("脚本试跑展示精确内容，显式 ID 仅批准一次", async (t) => {
	const stateDir = mkdtempSync(path.join(tmpdir(), "mpb-script-once-"));
	t.after(() => rmSync(stateDir, { recursive: true, force: true }));
	const calls: string[] = [];
	const gate = new ApprovalGate({
		stateDir,
		isAllowed: () => true,
		execute: async () => "unexpected",
		executeScript: async (script) => {
			calls.push(script);
			return { status: "ok", text: "check passed", exitCode: 0 };
		},
	});
	const script = "# ".padEnd(720, "x") + "\nprintf 'check passed'";
	const card = await gate.requestScriptTrial(meta, script, async (result) => result.text, {
		title: "fixture v1", checks: ["check passed"], validate: async () => true,
	});
	assert.ok(card.includes(script));
	assert.match(card, /fixture v1/);
	const id = card.match(/\/approve ([a-f0-9-]+)/)![1];
	for (const reply of ["1", "/approve", "/approve session " + id, "/approve always " + id]) {
		await gate.handleText(meta, reply);
	}
	assert.deepEqual(calls, []);
	assert.equal(await gate.handleText(meta, "/approve " + id), "check passed");
	await gate.handleText(meta, "/approve " + id);
	assert.deepEqual(calls, [script]);
	const settings = JSON.parse(fs.readFileSync(path.join(stateDir, "approvals-pending.json"), "utf8"));
	assert.equal(settings.settled[0]?.kind, "executed");
});

test("受管授权与执行失败分别回注，只有已启动结算才称执行", async (t) => {
	const { box, outcomes } = gate(t);
	const armedId = "220bfb7e-ec6d-450a-8803-31d57195a792";
	const failedId = "230bfb7e-ec6d-450a-8803-31d57195a792";
	await box.request(meta, "arm managed action", {
		kind: "managed", approvalId: armedId,
		executeManaged: async () => ({ reply: "已授权下一次调用", approvedOnly: true }),
	});
	await box.handleText(meta, "/approve " + armedId);
	assert.equal(outcomes.at(-1)?.kind, "approved_only");
	assert.match(approvalOutcomeNote(outcomes.at(-1)!), /实际执行仍待发起/);
	await box.request(meta, "managed action", {
		kind: "managed", approvalId: failedId,
		executeManaged: async () => ({ reply: "派发前资格已撤销", exitCode: 1, terminal: "rejected_security" }),
	});
	await box.handleText(meta, "/approve " + failedId);
	assert.equal(outcomes.at(-1)?.kind, "approved_failed");
	assert.equal(outcomes.at(-1)?.terminal, "rejected_security");
});

// BRD-035 R4（2026-12 对抗审查 P0-1）：写门禁载体的脚本此前只在 command 通道强制逐次审批
// （requiresIndividualApproval 仅 kind==="command" 生效），script 通道可经 /approve always
// 一次入账本终身免审——同一契约两种命运。修复后两通道同口径（requiresIndividualForPending）。
test("门禁载体脚本拒绝 scope 放行：/approve always 拒绝、账本不再命中，普通脚本放行不受影响", async (t) => {
	const stateDir = mkdtempSync(path.join(tmpdir(), "mpb-approve-gate-carrier-"));
	t.after(() => rmSync(stateDir, { recursive: true, force: true }));
	const scriptRuns: string[] = [];
	const box = new ApprovalGate({
		stateDir,
		isAllowed: ({ fromUserid, isGroup }) => !isGroup && fromUserid === "admin",
		execute: async (command) => `out:${command}`,
		executeScript: async (script) => { scriptRuns.push(script); return "script-ok"; },
	});
	const carrierScript = "echo '{}' > ~/.minipibot/config.json";
	const plainScript = "echo plain-ok";

	// 1) always 批准被拒绝：强制逐次（与 command 通道写 config.json 同文案）
	await box.request(meta, carrierScript, { kind: "script" });
	assert.match((await box.handleText(meta, "/approve always")) ?? "", /逐次批准/);
	assert.equal(scriptRuns.length, 0, "拒绝 scope 放行不执行");

	// 2) 逐次（once）批准仍可执行——人工卡语义不变，只封 scope 通道
	assert.match((await box.handleText(meta, "/approve")) ?? "", /script-ok/);
	assert.deepEqual(scriptRuns, [carrierScript]);

	// 3) 同款脚本再次提交必须重新出卡（此前经 always 账本已可终身免审）
	//    即使账本意外残留旧条目，request 端 requiresIndividualForPending 也短路 scopeGranted。
	const again = await box.request(meta, carrierScript, { kind: "script" });
	assert.ok(again, "门禁载体脚本必须重新出卡");

	// 4) 对照组：普通脚本 always 放行保持有效（修复不误伤 scope 语义）
	await box.handleText(meta, "/deny");
	await box.request(meta, plainScript, { kind: "script" });
	await box.handleText(meta, "/approve always");
	assert.deepEqual(scriptRuns, [carrierScript, plainScript]);
	assert.equal(await box.request(meta, plainScript, { kind: "script" }), null, "普通脚本 always 放行仍有效");

	// 5) 对照组：command 通道写门禁载体维持既有强制逐次行为（口径合一回归 pin）
	const box2 = new ApprovalGate({
		stateDir,
		isAllowed: ({ fromUserid, isGroup }) => !isGroup && fromUserid === "admin",
		execute: async (command) => `out:${command}`,
		executeScript: async (script: string) => { scriptRuns.push(script); return "script-ok"; },
	});
	await box2.request(meta, carrierScript);
	assert.match((await box2.handleText(meta, "/approve always")) ?? "", /逐次批准/);
});
