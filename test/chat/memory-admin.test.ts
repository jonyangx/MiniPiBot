import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { sanitizeId } from "../../src/config/config.ts";
import { MemoryAdmin, createMemoryAdmin, type MemoryEntryView } from "../../src/chat/memory-admin.ts";

async function setup(t: TestContext, chatKey = "bot:u:u1"): Promise<{ stateDir: string; admin: MemoryAdmin }> {
	const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "mpb-memadmin-"));
	t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));
	return { stateDir, admin: await createMemoryAdmin(stateDir, chatKey) };
}

function scopeDir(stateDir: string, chatKey: string): string {
	// 与生产 memoryScopeDir 同一公式（sanitizeId：可读前缀 + SHA256 摘要）。
	return path.join(stateDir, "memories", sanitizeId(chatKey));
}

test("R3 验收：保存→状态/列表可见→更正→忘掉，其他条目不丢", async (t) => {
	const { admin } = await setup(t);
	const s0 = admin.status();
	assert.match(s0.summary, /长期记忆（MEMORY）：0 条/);
	assert.match(s0.summary, /2200/);
	const saved = await admin.add("memory", "回答先给结论");
	assert.ok(saved.ok, saved.message);
	const savedUser = await admin.add("user", "用户偏好中文回复");
	assert.ok(savedUser.ok, savedUser.message);
	const listed = await admin.list();
	assert.ok(listed.ok);
	const listedEntries: MemoryEntryView[] = listed.entries ?? [];
	assert.ok(listedEntries.some((entry) => entry.target === "memory" && entry.text === "回答先给结论"));
	assert.ok(listedEntries.some((entry) => entry.target === "user" && entry.text === "用户偏好中文回复"));
	assert.match(admin.status().summary, /长期记忆（MEMORY）：1 条/);
	const updated = await admin.replace("回答先给结论", "回答先列步骤");
	assert.ok(updated.ok, updated.message);
	const after = await admin.list();
	assert.ok(after.ok);
	const afterEntries: MemoryEntryView[] = after.entries ?? [];
	assert.ok(afterEntries.some((entry) => entry.text === "回答先列步骤"));
	assert.ok(!afterEntries.some((entry) => entry.text.includes("先给结论")));
	const removed = await admin.forget("回答先列步骤");
	assert.ok(removed.ok, removed.message);
	const rest = await admin.list();
	assert.ok(rest.ok);
	const restEntries: MemoryEntryView[] = rest.entries ?? [];
	assert.equal(restEntries.filter((entry) => entry.target === "memory").length, 0);
	assert.equal(restEntries.filter((entry) => entry.target === "user").length, 1, "其他目标条目不丢");
});

test("写前备份与提供方落盘：backupFileRotating 与 pi-memory 原子写共存", async (t) => {
	const { stateDir, admin } = await setup(t);
	await admin.add("memory", "第一条");
	const scope = scopeDir(stateDir, "bot:u:u1");
	const first = fs.readFileSync(path.join(scope, "MEMORY.md"), "utf8");
	await admin.replace("第一条", "第二条");
	const backup = path.join(scope, "MEMORY.md.bak.1");
	assert.ok(fs.existsSync(backup), "写前备份已生成");
	assert.equal(fs.readFileSync(backup, "utf8"), first, "备份是写前旧内容");
	assert.ok(fs.readFileSync(path.join(scope, "MEMORY.md"), "utf8").includes("第二条"));
});

test("歧义与无命中：多命中要求唯一片段；无命中明确报错", async (t) => {
	const { admin } = await setup(t);
	await admin.add("memory", "部署窗口是周日");
	await admin.add("memory", "评审安排在周一");
	await admin.add("memory", "复盘安排在周三");
	const ambiguous = await admin.forget("安排在");
	assert.equal(ambiguous.ok, false);
	assert.ok((ambiguous.matches?.length ?? 0) >= 2);
	const unique = await admin.forget("评审安排在周一");
	assert.ok(unique.ok);
	const missing = await admin.forget("不存在的条目内容");
	assert.equal(missing.ok, false);
	assert.match(missing.message ?? "", /没有找到/);
});

test("R3 业务规则：凭据拒绝；超容量拒绝；多行拒绝；空内容拒绝", async (t) => {
	const { admin } = await setup(t);
	const secret = await admin.add("memory", "我的 api_key = abcdef123456");
	assert.equal(secret.ok, false);
	assert.match(secret.message ?? "", /凭据/);
	const over = await admin.add("memory", "细节".repeat(1500));
	assert.equal(over.ok, false);
	assert.match(over.message ?? "", /太长/);
	const multiline = await admin.add("memory", "第一行\n第二行");
	assert.equal(multiline.ok, false);
	assert.match(multiline.message ?? "", /单行/);
	const empty = await admin.add("memory", "  ");
	assert.equal(empty.ok, false);
	assert.match(empty.message ?? "", /为空/);
});

test("clear：删除条目与托管备份，用户得到历史保留说明", async (t) => {
	const { stateDir, admin } = await setup(t);
	await admin.add("memory", "部署窗口是周日");
	await admin.add("user", "用户偏好中文回复");
	const scope = scopeDir(stateDir, "bot:u:u1");
	assert.ok(fs.existsSync(path.join(scope, "MEMORY.md")));
	const done = await admin.clear();
	assert.ok(done.ok, done.message);
	assert.match(done.message ?? "", /历史仍保留/);
	assert.ok(!fs.existsSync(path.join(scope, "MEMORY.md")));
	assert.ok(!fs.existsSync(path.join(scope, "USER.md")));
	const listed = await admin.list();
	assert.ok(listed.ok);
	assert.equal(listed.entries?.length, 0);
});

test("statusSafe 降级：提供方异常时返回统一不可用文案而非抛出", async (t) => {
	const { admin } = await setup(t);
	const poisoned = admin as unknown as { store: { read: () => Promise<never>; getEntries: () => never } };
	poisoned.store = {
		read: () => Promise.reject(new Error("provider down")),
		getEntries: () => { throw new Error("provider down"); },
	};
	const listed = await admin.list();
	assert.equal(listed.ok, false);
	assert.match(listed.message ?? "", /暂不可用/);
	const status = await admin.statusSafe();
	assert.match(status, /暂不可用/);
});
