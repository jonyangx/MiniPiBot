import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { WorkflowScheduler, parseScheduleRequest, nextWorkflowRun } from "../../src/ops/workflow-scheduler.ts";

const admin = { chatKey: "bot:u:owner", fromUserid: "owner", isGroup: false };
const other = { chatKey: "bot:u:other", fromUserid: "other", isGroup: false };
const weather = "定时每天7点，查询深圳天气情况";
const bbc = "定时每天6点，查询BBC新闻，整理3段学习资料，有中英对照，精读学习，包括词汇和短语，句子联想。";
const at = (day: number, clock: string) => Date.parse(`2026-06-${day}T${clock}:00+08:00`);

test("natural-language schedules identify cadence, local time and the complete task", () => {
	assert.deepEqual(parseScheduleRequest(weather), { hour: 7, minute: 0, kind: "daily", prompt: "查询深圳天气情况" });
	assert.equal(parseScheduleRequest(bbc)?.prompt, bbc.split("，").slice(1).join("，"));
	assert.deepEqual(parseScheduleRequest("请每周一上午七点半查询深圳天气"), { hour: 7, minute: 30, weekday: 1, kind: "weekly", prompt: "查询深圳天气" });
	assert.deepEqual(parseScheduleRequest("每隔 30 分钟检查公开页面"), { kind: "interval", intervalMs: 1_800_000, prompt: "检查公开页面" });
	assert.equal(parseScheduleRequest("每天什么时候查询比较好？"), undefined);
	assert.equal(parseScheduleRequest("每天25点查询"), undefined);
	assert.equal(parseScheduleRequest("每天上午15点查询"), undefined);
});

test("wall-clock schedules honor the selected IANA timezone across daylight-saving changes", () => {
	const schedule = { kind: "daily" as const, hour: 7, minute: 0 };
	const previousDay = Date.parse("2026-03-07T12:00:00Z");
	assert.equal(nextWorkflowRun(schedule, previousDay, "America/New_York"), Date.parse("2026-03-08T11:00:00Z"));
	assert.equal(nextWorkflowRun(schedule, at(10, "07:00"), "Asia/Shanghai"), at(11, "07:00"));
});

test("original chat tests, activates, restarts and receives both workflows at their respective time", async (t) => {
	const stateDir = mkdtempSync(path.join(tmpdir(), "mpb-workflows-"));
	t.after(() => rmSync(stateDir, { force: true, recursive: true }));
	let now = at(10, "05:00");
	const runs: string[] = [];
	const notices: Array<[string, string]> = [];
	const opts = {
		stateDir, timezone: "Asia/Shanghai", botId: "bot", now: () => now,
		isAllowed: (meta: typeof admin) => !meta.isGroup && meta.fromUserid === "owner",
		run: async (prompt: string) => { runs.push(prompt); return `输出 ${prompt}`; },
		notify: async (id: string, text: string) => { notices.push([id, text]); },
	};
	const service = new WorkflowScheduler(opts);
	assert.equal(await service.handleText(admin, "每天我都在读新闻。"), null);
	assert.match(await service.handleText(admin, "定时每天查询天气") ?? "", /请写明频率/);
	assert.equal(await service.handleText(other, "你好"), null);
	assert.match(await service.handleText(other, weather) ?? "", /管理员单聊/);
	assert.match(await service.handleText(admin, weather) ?? "", /07:00.*\/schedule test/s);
	assert.match(await service.handleText(admin, "/schedule enable") ?? "", /先.*试跑/);
	assert.match(await service.handleText(admin, "/schedule test") ?? "", /试跑中/);
	await service.waitForIdle();
	assert.match(notices[0][1], /输出 查询深圳天气情况.*\/schedule enable/s);
	assert.match(await service.handleText(admin, "/schedule enable") ?? "", /已启用/);
	assert.match(await service.handleText(admin, bbc) ?? "", /06:00.*中英对照/s);
	await service.handleText(admin, "/schedule test");
	await service.waitForIdle();
	assert.match(await service.handleText(admin, "/schedule enable") ?? "", /已启用/);

	const reopened = new WorkflowScheduler(opts);
	assert.match(await reopened.handleText(admin, "/schedule list") ?? "", /BBC新闻/);
	now = at(10, "05:59");
	await reopened.tick();
	assert.equal(runs.length, 2);
	now = at(10, "06:00");
	await reopened.tick();
	await reopened.tick();
	assert.equal(runs.length, 3);
	assert.match(runs[2], /BBC新闻.*词汇和短语，句子联想/);
	now = at(10, "07:00");
	await reopened.tick();
	assert.equal(runs[3], "查询深圳天气情况");
	assert.ok(notices.every(([owner]) => owner === "owner"));
	await new WorkflowScheduler(opts).tick();
	assert.equal(runs.length, 4);

	// After missing multiple days, a restart near today's occurrence runs it once.
	now = at(13, "06:02");
	const afterDowntime = new WorkflowScheduler(opts);
	await afterDowntime.tick();
	assert.equal(runs.length, 5);
	assert.match(runs[4], /BBC新闻/);
	const jobs = await afterDowntime.handleText(admin, "/schedule list") ?? "";
	const weatherId = /- ([a-f\d]{8})[^\n]*深圳天气/.exec(jobs)?.[1];
	assert.ok(weatherId);
	assert.match(await afterDowntime.handleText(admin, `/schedule remove ${weatherId}`) ?? "", /已移除/);
	now = at(13, "07:00");
	await new WorkflowScheduler(opts).tick();
	assert.equal(runs.length, 5);
});

test("failed tests never activate; replacing a tested draft requires testing the new draft", async (t) => {
	const stateDir = mkdtempSync(path.join(tmpdir(), "mpb-workflows-"));
	t.after(() => rmSync(stateDir, { force: true, recursive: true }));
	let broken = true;
	const messages: string[] = [];
	const service = new WorkflowScheduler({
		stateDir, timezone: "Asia/Shanghai", botId: "bot", isAllowed: () => true,
		run: async () => { if (broken) throw new Error("来源不可用"); return "正常"; },
		notify: async (_id, text) => { messages.push(text); },
	});
	await service.handleText(admin, weather);
	await service.handleText(admin, "/schedule test");
	await service.waitForIdle();
	assert.match(messages[0], /失败.*来源不可用/s);
	assert.match(await service.handleText(admin, "/schedule enable") ?? "", /先.*试跑/);
	broken = false;
	await service.handleText(admin, "/schedule test");
	await service.waitForIdle();
	await service.handleText(admin, bbc);
	assert.match(await service.handleText(admin, "/schedule enable") ?? "", /先.*试跑/);
});
