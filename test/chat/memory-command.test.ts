import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { createMemoryAdmin } from "../../src/chat/memory-admin.ts";
import { createMemoryCommand, isMemoryCommand } from "../../src/chat/memory-command.ts";
import type { BotCommand, CommandContext } from "../../src/chat/commands.ts";

interface Harness {
	command: BotCommand;
	ctx(): CommandContext;
	scopeDir: string;
	calls: { invalidated: number; historyCleared: number };
}

async function setup(t: TestContext): Promise<Harness> {
	const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "mpb-memcmd-"));
	t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));
	const chatKey = "bot:u:u1";
	const admin = await createMemoryAdmin(stateDir, chatKey);
	const calls = { invalidated: 0, historyCleared: 0 };
	const command = createMemoryCommand();
	const ctx = (): CommandContext => ({
		key: chatKey,
		session: {} as CommandContext["session"],
		isGroup: false,
		fromUserid: "u1",
		trust: "admin",
		getSelectedModel: () => undefined,
		setSelectedModel: () => {},
		currentModel: () => undefined,
		switchModel: async () => {},
		memoryAdmin: () => admin,
		history: {
			search: async (_key, keyword) => `命中「${keyword}」`,
			status: () => "历史检索已启用，保留期 30 天。",
			clear: async () => { calls.historyCleared += 1; return "已清除派生历史记录。"; },
			clearAll: async () => { calls.historyCleared += 1; return "已清除派生历史记录。"; },
		},
		candidates: {
			list: () => "候选",
			accept: async () => "已写入",
			reject: () => "已拒绝",
			invalidateChat: () => { calls.invalidated += 1; return 1; },
		},
		clearHistory: async () => { calls.historyCleared += 1; return "已清除本单聊历史。"; },
	} as CommandContext);
	return { command, ctx, scopeDir: path.join(stateDir, "memories"), calls };
}

test("matches：/memory、自然语言记住/更正/忘掉、查历史均命中；普通聊天不命中", () => {
	assert.ok(isMemoryCommand("/memory status"));
	assert.ok(isMemoryCommand("记住 回答先给结论"));
	assert.ok(isMemoryCommand("更正 先给结论 为 先列步骤"));
	assert.ok(isMemoryCommand("忘掉 先列步骤"));
	// 中段显式措辞（R3 宿主独占写路径，必须命中防静默丢失）。
	assert.ok(isMemoryCommand("帮我记住 部署窗口是周日"));
	assert.ok(isMemoryCommand("请记住 用中文回复"));
	assert.ok(isMemoryCommand("帮我更正 先给结论 为 先列步骤"));
	assert.ok(isMemoryCommand("记得忘掉 旧窗口约定"));
	assert.ok(isMemoryCommand("查历史 发布窗口"));
	assert.ok(!isMemoryCommand("今天天气怎么样"));
	assert.ok(!isMemoryCommand("这个 bug 怎么修，记住是浮点误差就行了吗"));
	assert.ok(!isMemoryCommand("我记住了你说的话"));
	assert.ok(!isMemoryCommand("帮我看看这个怎么改"));
});

test("自然语言记住：写入并回显；画像目标与默认目标", async (t) => {
	const { command, ctx } = await setup(t);
	assert.match(await command.execute(ctx(), "记住 回答先给结论"), /已保存/);
	assert.match(await command.execute(ctx(), "记住 画像：用户偏好中文回复"), /已保存/);
});

test("更正与忘掉：唯一片段执行并失效候选；多命中返回候选列表", async (t) => {
	const h = await setup(t);
	await h.command.execute(h.ctx(), "记住 回答先给结论");
	await h.command.execute(h.ctx(), "记住 回答先列结论要点");
	const ambiguous = await h.command.execute(h.ctx(), "忘掉 结论");
	assert.match(ambiguous, /匹配多条|唯一/);
	const fixed = await h.command.execute(h.ctx(), "更正 回答先给结论 为 回答先列步骤");
	assert.match(fixed, /已更正/);
	assert.equal(h.calls.invalidated, 1, "改删后候选已失效");
	const removed = await h.command.execute(h.ctx(), "忘掉 回答先列步骤");
	assert.match(removed, /已删除.*历史仍保留|已删除/);
});

test("/memory list 与 status：条目展示与容量、历史状态行", async (t) => {
	const h = await setup(t);
	await h.command.execute(h.ctx(), "记住 回答先给结论");
	assert.match(await h.command.execute(h.ctx(), "/memory list"), /回答先给结论/);
	const status = await h.command.execute(h.ctx(), "/memory");
	assert.match(status, /长期记忆（MEMORY）：1 条/);
	assert.match(status, /历史检索已启用/);
});

test("/memory search：透传关键词与日期参数；未注入时报未启用", async (t) => {
	const h = await setup(t);
	assert.match(await h.command.execute(h.ctx(), "查历史 发布窗口 after:2026-06-01"), /命中「发布窗口 after:2026-06-01」|发布窗口/);
	const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "mpb-memcmd-noh-"));
	t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));
	const admin = await createMemoryAdmin(stateDir, "bot:u:u1");
	const command = createMemoryCommand();
	const bare = command.execute({ ...h.ctx(), history: undefined } as CommandContext, "/memory search 发布");
	assert.match(await bare, /未启用|不可用/);
	void admin;
});

test("/memory clear：entries/history/all 三档确认流；confirm 后执行对应清除", async (t) => {
	const h = await setup(t);
	await h.command.execute(h.ctx(), "记住 回答先给结论");
	const ask = await h.command.execute(h.ctx(), "/memory clear entries");
	const code = /confirm ([0-9a-f]{8})/.exec(ask)?.[1];
	assert.ok(code, "确认码已生成");
	assert.match(await h.command.execute(h.ctx(), `/memory confirm ${code}`), /历史仍保留/);
	const wrongCode = await h.command.execute(h.ctx(), "/memory confirm 00000000");
	assert.match(wrongCode, /没有匹配/);

	const askAll = await h.command.execute(h.ctx(), "/memory clear all");
	const codeAll = /confirm ([0-9a-f]{8})/.exec(askAll)?.[1];
	assert.ok(codeAll);
	const before = h.calls.historyCleared;
	const doneAll = await h.command.execute(h.ctx(), `/memory confirm ${codeAll}`);
	assert.match(doneAll, /历史/);
	assert.ok(h.calls.historyCleared > before, "历史清除已执行");
});

test("群聊拒绝：自然语言记住在群聊不可用", async (t) => {
	const h = await setup(t);
	const reply = await h.command.execute({ ...h.ctx(), isGroup: true }, "记住 测试");
	assert.match(reply, /单聊/);
});
