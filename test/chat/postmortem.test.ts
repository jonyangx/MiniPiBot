import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fakeConfig } from "../helpers.ts";
import { Postmortem, recordFailure } from "../../src/chat/postmortem.ts";
import { ensureSoul, soulPrompt } from "../../src/chat/soul.ts";

test("postmortem: 失败采集有界；每日复盘一次（≥2 失败的会话）→ 提议推送（不自动学习）", async (t) => {
	let nowMs = new Date("2026-12-01T05:00:00.000Z").getTime();
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-pm-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const config = fakeConfig(dir);
	const notified: Array<{ chatKey: string; text: string }> = [];
	const asked: string[] = [];
	const postmortem = new Postmortem({
		config,
		ask: async (p) => { asked.push(p); return '{"rules":["遇到复杂任务先拆步骤再执行"]}'; },
		notify: async (chatKey, text) => { notified.push({ chatKey, text }); },
		now: () => nowMs,
	});
	// 未到 hour 不跑
	nowMs = new Date("2026-12-01T01:00:00.000Z").getTime();
	assert.equal(await postmortem.maybeRun(), false);
	// 到点但队列空
	nowMs = new Date("2026-12-01T05:00:00.000Z").getTime();
	assert.equal(await postmortem.maybeRun(), false);
	// 记 3 次失败（同会话 ≥2 才复盘；另一个会话 1 次=噪声跳过）
	recordFailure(config, "bot:u:admin", "帮我查天气", "timeout");
	recordFailure(config, "bot:u:admin", "汇总一下", "timeout");
	recordFailure(config, "bot:u:other", "单次失败", "empty");
	assert.equal(await postmortem.maybeRun(), true);
	assert.equal(notified.length, 1);
	assert.equal(notified[0]!.chatKey, "bot:u:admin");
	assert.match(notified[0]!.text, /复盘/);
	assert.match(notified[0]!.text, /遇到复杂任务先拆步骤再执行/);
	assert.match(notified[0]!.text, /\/correct/);
	// 复盘后队列清空 + 当天不重复
	assert.equal(await postmortem.maybeRun(), false);
	// 队列有界（>100 截断）
	for (let i = 0; i < 130; i++) recordFailure(config, "bot:u:admin", `任务 ${i}`, "timeout");
	const lines = readFileSync(path.join(dir, "failure-queue.jsonl"), "utf8").trim().split("\n");
	assert.equal(lines.length, 100);
});

test("postmortem: 跨进程认领——他进程已认领当日不重复复盘（队列保留待次日）", async (t) => {
	let nowMs = new Date(2026, 11, 2, 10, 0, 0).getTime(); // 本地 10:00 ≥ postmortemHour(4)
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-pm-claim-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const config = fakeConfig(dir);
	const asked: string[] = [];
	const postmortem = new Postmortem({
		config,
		ask: async (p) => { asked.push(p); return '{"rules":["先拆解再执行"]}'; },
		notify: async () => {},
		now: () => nowMs,
	});
	recordFailure(config, "bot:u:admin", "任务 A", "timeout");
	recordFailure(config, "bot:u:admin", "任务 B", "timeout");
	// 模拟另一进程（serve 与 minipibot chat sweeper 并存）已认领当日
	const localDay = (ms: number): string => {
		const d = new Date(ms);
		return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
	};
	const token = path.join(dir, `postmortem-run-${localDay(nowMs)}.token`);
	writeFileSync(token, "{}\n");
	assert.equal(await postmortem.maybeRun(), false);
	assert.equal(asked.length, 0, "他进程已认领当日不应复盘");
	assert.ok(existsSync(path.join(dir, "failure-queue.jsonl")), "未复盘队列应保留");
	// 次日无认领 → 正常复盘一次
	nowMs += 86_400_000;
	assert.equal(await postmortem.maybeRun(), true);
	assert.equal(asked.length, 1);
});

test("soul: 模板创建 + 注入含时间 + 截断；已存在不覆盖", (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-soul-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const config = fakeConfig(dir);
	ensureSoul(config);
	const first = readFileSync(path.join(dir, "SOUL.md"), "utf8");
	assert.match(first, /MiniPiBot 之魂/);
	ensureSoul(config); // 二次不覆盖
	assert.equal(readFileSync(path.join(dir, "SOUL.md"), "utf8"), first);
	const prompt = soulPrompt(config, new Date("2026-12-01T08:30:00.000Z"));
	assert.match(prompt, /当前时间/);
	assert.match(prompt, /身份/);
	assert.match(prompt, /主动性边界/);
});
