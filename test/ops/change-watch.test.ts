import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { ChangeWatch } from "../../src/ops/change-watch.ts";

const url = "https://example.org/feed";
const admin = { isGroup: false, fromUserid: "alice" };

function fixture(t: TestContext) {
	const stateDir = mkdtempSync(path.join(tmpdir(), "mpb-watch-"));
	t.after(() => rmSync(stateDir, { recursive: true, force: true }));
	const notices: string[] = [];
	const admins = new Set(["alice", "bob"]);
	let now = 1_000;
	let reads = 0;
	let reply = () => new Response("first");
	const opts = {
		stateDir, botId: "bot", now: () => now, isAdmin: (owner: string) => admins.has(owner),
		notify: async (owner: string, text: string) => { notices.push(owner + " " + text); },
		fetchOptions: {
			resolveHost: async () => [{ address: "93.184.216.34" }],
			fetchImpl: async () => { reads++; return reply(); },
		},
	};
	let watch = new ChangeWatch(opts);
	const send = (text: string, meta = admin) => watch.handleText({ ...meta, text });
	const tick = async () => { now += 300_000; await watch.tick(); };
	const restart = async (botId = "bot") => { await watch.close(); watch = new ChangeWatch({ ...opts, botId }); };
	const add = async (verb = "add") => {
		const response = await send("/watch " + verb + " " + url + " 5");
		const id = response?.match(/已订阅 ([a-f0-9]{8})/)?.[1];
		assert.ok(id);
		return id;
	};
	return { file: path.join(stateDir, "watches.json"), opts, admins, notices, send, tick, restart, add,
		reads: () => reads, setReply: (next: typeof reply) => { reply = next; }, watch: () => watch };
}

test("订阅仅限管理员单聊，按 bot 和发起人隔离，拒绝私网及带凭据的地址", async t => {
	const f = fixture(t);
	assert.equal(await f.send("/watching"), null);
	assert.match(await f.send("/watch", { ...admin, isGroup: true }) ?? "", /仅管理员/);
	assert.match(await f.send("/watch", { ...admin, fromUserid: "guest" }) ?? "", /仅管理员/);
	for (const bad of ["http://127.0.0.1/", "https://user@example.org", url + "?token=a", "file:///tmp/a"]) {
		assert.match(await f.send("/watch add " + bad) ?? "", /公网 HTTP/);
	}
	assert.match(await f.send("/watch add " + url + " 1") ?? "", /5–1440/);
	const id = await f.add();
	assert.match(await f.send("/watch add " + url) ?? "", /已有相同/);
	const bob = { ...admin, fromUserid: "bob" };
	assert.doesNotMatch(await f.send("/watch list", bob) ?? "", new RegExp(id));
	assert.match(await f.send("/watch remove " + id, bob) ?? "", /未找到/);
	await f.restart("another");
	await f.tick();
	assert.equal(f.reads(), 0);
	await f.restart();
	f.admins.delete("alice");
	await f.tick();
	assert.equal(f.reads(), 0);
});

test("首次静默，空白变化静默，跨重启仅通知一次，保存摘要而非网页正文", async t => {
	const f = fixture(t);
	const id = await f.add();
	await Promise.all([f.watch().tick(), f.watch().tick()]);
	assert.equal(f.reads(), 1);
	f.setReply(() => new Response("  first\n"));
	await f.tick();
	assert.deepEqual(f.notices, []);
	await f.restart();
	f.setReply(() => new Response("private body sample"));
	await f.tick();
	await f.restart();
	await f.tick();
	assert.equal(f.notices.length, 1);
	assert.match(f.notices[0], new RegExp("alice.*" + id + ".*正文有变化"));
	assert.doesNotMatch(readFileSync(f.file, "utf8"), /private body sample/);
	assert.doesNotMatch(f.notices[0], /private body sample/);
});

test("状态检查支持空响应，逐跳拒绝内网，连续两次失败告警，恢复后复位", async t => {
	const f = fixture(t);
	await f.add("status");
	f.setReply(() => new Response(null, { status: 204 }));
	await f.tick();
	f.setReply(() => Response.redirect("http://169.254.169.254/"));
	await f.tick();
	assert.deepEqual(f.notices, []);
	await f.restart();
	await f.tick();
	await f.tick();
	assert.equal(f.reads(), 4);
	assert.equal(f.notices.length, 1);
	assert.match(f.notices[0], /连续两次检查失败/);
	f.setReply(() => new Response(null, { status: 204 }));
	await f.tick();
	await f.tick();
	assert.equal(f.notices.length, 2);
	assert.match(f.notices[1], /已恢复/);
});

test("数值越过阈值时通知，暂停与移除阻止后续检查", async t => {
	const f = fixture(t);
	const response = await f.send("/watch threshold " + url + " 10 5");
	const id = response?.match(/已订阅 ([a-f0-9]{8})/)?.[1];
	assert.ok(id);
	for (const value of [9, 10, 12, 8]) {
		f.setReply(() => new Response(String(value)));
		await f.tick();
	}
	assert.equal(f.notices.length, 2);
	assert.match(f.notices[0], /达到或超过 10/);
	assert.match(f.notices[1], /回落至低于 10/);
	await f.send("/watch pause " + id);
	await f.tick();
	assert.equal(f.reads(), 4);
	await f.send("/watch resume " + id);
	const active = f.tick();
	await f.send("/watch remove " + id);
	await active;
	await f.tick();
	assert.equal(f.reads(), 5);
	assert.match(await f.send("/watch list") ?? "", /暂无订阅/);
});

test("推送失败有记录，撤权后不投递，损坏数据不覆盖", async t => {
	const f = fixture(t);
	await f.add();
	await f.tick();
	f.opts.notify = async () => { throw new Error("offline"); };
	f.setReply(() => new Response("changed"));
	await f.tick();
	await f.restart();
	assert.match(await f.send("/watch list") ?? "", /上次通知发送失败/);
	f.setReply(() => { f.admins.delete("alice"); return new Response("changed again"); });
	await f.tick();
	assert.deepEqual(f.notices, []);
	assert.equal(f.reads(), 3);
	f.admins.add("alice");
	writeFileSync(f.file, "{");
	await f.restart();
	await f.tick();
	assert.match(await f.send("/watch list") ?? "", /暂不可用/);
	assert.equal(readFileSync(f.file, "utf8"), "{");
});
