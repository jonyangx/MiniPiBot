import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { ApprovalGate } from "../../src/chat/approval.ts";

const meta = { chatKey: "bot:u:admin", fromUserid: "admin", isGroup: false };

function gate(t: TestContext, over: {
	now?: () => number;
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
	});
	return { stateDir, calls, box };
}

test("审批卡与一次性执行：/approve 仅批当前命令", async (t) => {
	const { box, calls } = gate(t);
	const card = await box.request(meta, "cat /var/log/app.log");
	assert.match(card ?? "", /cat \/var\/log\/app\.log/);
	assert.match(card ?? "", /\/approve session/);
	assert.match(card ?? "", /60 秒/);
	assert.deepEqual(calls, []);
	assert.match((await box.handleText(meta, "/approve")) ?? "", /out:cat/);
	assert.deepEqual(calls, ["cat /var/log/app.log"]);
	assert.match((await box.handleText(meta, "/approve")) ?? "", /没有待批准/);
	assert.deepEqual(calls, ["cat /var/log/app.log"]);
});

test("/deny 与超时都不执行", async (t) => {
	let now = 0;
	const { box, calls } = gate(t, { now: () => now });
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
	const { box, calls } = gate(t, { now: () => now });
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
	assert.match(await readFile(path.join(stateDir, "approvals.json"), "utf8"), /systemctl status nginx/);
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
