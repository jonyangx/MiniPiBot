import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import fs from "node:fs";
import { MountAuthority } from "../../tools/coding-sandbox.ts";
import { ApprovalGate, approvalOutcomeNote, type ApprovalOutcomeEvent } from "../../src/chat/approval.ts";

const meta = { chatKey: "bot:u:admin", fromUserid: "admin", isGroup: false };

function gate(t: TestContext, over: {
	now?: () => number;
	pendingTtlMs?: number;
	execute?: (command: string) => Promise<string>;
	stateDir?: string;
	/** 传入则启用 R2 直推模式（request 返回简短回执，卡片经 push 送达）；不传 = 模型转述回退。 */
	push?: (chatKey: string, text: string) => Promise<void> | void;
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
	assert.equal(await box.handleText(meta, "/approve"), "expected");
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

test("覆盖语义：新请求替换旧 pending（/approve 批到的是最新命令）", async (t) => {
	const { box, calls } = gate(t);
	const first = await box.request(meta, "cat /var/log/first.log");
	assert.match(first ?? "", /first/);
	const second = await box.request(meta, "cat /var/log/second.log");
	assert.match(second ?? "", /second/, "新请求返回自己的卡（不再被「已有待批准」拒）");
	const reply = await box.handleText(meta, "/approve");
	assert.match(reply ?? "", /out:cat/);
	assert.deepEqual(calls, ["cat /var/log/second.log"], "批准执行的是最新命令，旧的被顶掉未执行");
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
	// superseded（覆盖路径）
	await box.request(meta, "cat a.log");
	await box.request(meta, "cat b.log");
	const superseded = outcomes.filter((e) => e.kind === "superseded");
	assert.equal(superseded.length, 1);
	assert.equal(superseded[0].command, "cat a.log");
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

test("R2 宿主直推：卡片经 push 送达、工具结果改回执；覆盖时推送替换说明", async (t) => {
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
	// 覆盖：先推「替换」说明，再推新卡（同一条推送内）
	await box.request(meta, "cat /var/log/second.log");
	assert.equal(pushes.length, 2);
	assert.match(pushes[1].text, /已替换你之前的待批请求/, "覆盖说明随新卡推送");
	assert.match(pushes[1].text, /second\.log/, "最后一张卡 == pending 内容");
	// push 失败不影响审批流（pending 仍建立，卡丢失降级为模型转述）
	const failing = gate(t, { push: async () => { throw new Error("channel down"); } });
	const ack2 = await failing.box.request(meta, "echo ok");
	assert.match(ack2 ?? "", /审批卡已直接发送给用户/);
	assert.match((await failing.box.handleText(meta, "/approve")) ?? "", /out:echo ok/, "push 失败不阻塞批准执行");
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
	await box.request(meta, "cat c.log");
	await box.request(meta, "cat d.log");
	assert.match((await box.handleText(meta, "/approve")) ?? "", /out:cat d\.log/);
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
	const authority = new MountAuthority({ stateDir: state, config: { ro: [], rw: [], mask: [] } });
	const pushes: string[] = [];
	const outcomes: ApprovalOutcomeEvent[] = [];
	const box = new ApprovalGate({
		stateDir: state,
		isAllowed: () => true,
		execute: async () => "x",
		push: async (_chatKey, text) => { pushes.push(text); },
		onOutcome: (e) => outcomes.push(e),
		mountGranted: (host) => authority.isGranted(host),
		executeMount: async (mount) => {
			const rule = authority.grant(mount.command, mount.mode, { scope: mount.scope });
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
