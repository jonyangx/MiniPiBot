import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { fakeConfig } from "../helpers.ts";
import { CorrectionLearning, correctionsPrompt } from "../../src/chat/correction-learning.ts";
import { listEvolution, forgetEvolution } from "../../src/chat/evolution.ts";

function setup(ask?: (p: string) => Promise<string>) {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-correct-"));
	const config = fakeConfig(dir);
	const notified: string[] = [];
	const learning = new CorrectionLearning({
		config,
		ask: ask ?? (async () => '{"rules":[]}'),
		notify: async (_k, text) => { notified.push(text); },
	});
	return { dir, config, learning, notified };
}

function fakeSession() {
	const handlers: Array<(e: unknown) => void> = [];
	return {
		session: {
			messages: [
				{ role: "user", content: "以后别叫我老板，叫杨工" },
				{ role: "assistant", content: "好的。" },
				{ role: "user", content: "回答先给结论" },
				{ role: "assistant", content: "明白。" },
			],
			subscribe: (h: (e: unknown) => void) => { handlers.push(h); return () => { handlers.splice(handlers.indexOf(h), 1); }; },
		} as unknown as AgentSession,
		fire: (type = "agent_settled") => { for (const h of handlers) h({ type }); },
	};
}

test("correction-learning: 自动提取（每 cadence 轮）→ 落盘 + notify + evolution 留痕；去重", async (t) => {
	const { dir, config, learning, notified } = setup(async () => '{"rules":["回答先给结论再给细节","别叫我老板"]}');
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	config.correctionTurns = 2;
	const { session, fire } = fakeSession();
	const detach = learning.attach(session, "bot:u:admin");
	fire(); // 轮 1：不触发
	fire(); // 轮 2：触发提取
	// 异步提取完成等待
	await new Promise((r) => setTimeout(r, 50));
	assert.ok(notified.length >= 1, "学习后应 notify 用户（透明性）");
	const { sanitizeId } = await import("../../src/config/config.ts");
	const file = path.join(dir, "corrections", `${sanitizeId("bot:u:admin")}.md`);
	assert.ok(readFileSync(file, "utf8").includes("回答先给结论再给细节"));
	assert.ok(readFileSync(file, "utf8").includes("别叫我老板"));
	// 注入段
	assert.ok(correctionsPrompt(config, "bot:u:admin").includes("回答先给结论再给细节"));
	// 群聊不注入
	assert.equal(correctionsPrompt(config, "bot:g:group"), "");
	// evolution 账本
	const events = listEvolution(config);
	assert.ok(events.some((e) => e.kind === "correction"));
	detach();
});

test("correction-learning: 显式 learn/去重/list/forget；空规则拒", async (t) => {
	const { dir, config, learning } = setup();
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	assert.match(await learning.learn("bot:u:admin", "代码注释用中文"), /已记住/);
	assert.match(await learning.learn("bot:u:admin", "代码注释用中文"), /已经记住/, "去重");
	assert.match(await learning.learn("bot:u:admin", "   "), /规则为空/);
	// 群聊拒
	assert.match(await learning.learn("bot:g:group", "x"), /仅在单聊生效/);
	// list
	assert.match(learning.list("bot:u:admin"), /代码注释用中文/);
	// forget
	assert.match(learning.forget("bot:u:admin", 1), /已忘记/);
	assert.match(learning.list("bot:u:admin"), /还没有学到/);
	// forget 序号越界
	assert.match(learning.forget("bot:u:admin", 99), /超出范围/);
});

test("correction-learning: 非 JSON 输出静默跳过（不影响对话）", async (t) => {
	const { dir, config, learning, notified } = setup(async () => "抱歉我无法理解");
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	config.correctionTurns = 1;
	const { session, fire } = fakeSession();
	learning.attach(session, "bot:u:admin");
	fire();
	await new Promise((r) => setTimeout(r, 50));
	assert.equal(notified.length, 0);
});

test("evolution: 账本 list/forget；forget 返回被删事件", async (t) => {
	const { dir, config } = setup();
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const id = listEvolution(config)[0]?.id;
	// 直接调 logEvolution 验证
	const { logEvolution } = await import("../../src/chat/evolution.ts");
	const id2 = logEvolution(config, "correction", "测试规则", "bot:u:admin");
	const events = listEvolution(config);
	assert.ok(events.some((e) => e.id === id2));
	const removed = forgetEvolution(config, id2);
	assert.equal(removed?.summary, "测试规则");
	assert.ok(!listEvolution(config).some((e) => e.id === id2));
});
