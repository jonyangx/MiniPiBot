/** BRD-029：任务复盘与建议分流——证据桥/信号阈值/单终态去重/隔离/反馈/暂停（全离线 fake ask）。 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { TaskPerformance } from "../../src/ops/task-performance.ts";
import { ShellTaskReflection, taskReflectionExtras } from "../../src/chat/task-reflection.ts";
import type { ShellTaskRecord } from "../../src/chat/shell-task.ts";
import type { SkillProposal } from "../../src/chat/skill-reflection.ts";
import { fakeConfig } from "../helpers.ts";

function fixture(t: { after: (fn: () => void) => void }): string {
	const state = fs.mkdtempSync(path.join(os.tmpdir(), "task-reflection-"));
	t.after(() => fs.rmSync(state, { recursive: true, force: true }));
	return state;
}

/** 低峰时刻（postmortemHour=4 之后），保证 maybeRun 的当日认领通过。 */
const NOON = new Date("2026-12-10T10:30:00+08:00").getTime();
const DAY_MS = 86_400_000;

function shellRecord(overrides: Partial<ShellTaskRecord> & { id: string; chatKey: string; outcome: NonNullable<ShellTaskRecord["outcome"]> }): ShellTaskRecord {
	return {
		schema: 1,
		goal: "巡检磁盘占用",
		kind: "diagnosis",
		createdAt: NOON - 1000,
		updatedAt: NOON,
		steps: [
			{ id: "s1", kind: "command", content: "SECRET-COMMAND-NOT-STORED", dependsOn: [],
				check: { kind: "numeric-ge", label: "可用空间", target: 2 }, checkResult: "pass", status: "done", attempts: [{ at: NOON, launched: true, terminal: "executed" }] },
		],
		env: "ab12cd34",
		...overrides,
	} as ShellTaskRecord;
}

interface Harness {
	perf: TaskPerformance;
	reflection: ShellTaskReflection;
	notified: Array<{ chatKey: string; text: string }>;
	offered: Array<{ chatKey: string; proposal: SkillProposal }>;
	asks: string[];
	stateDir: string;
	/** 记录一次终态（走 store 桥同款入口）。 */
	record(record: ShellTaskRecord): void;
	/** 时间推进（重建实例模拟重启）。 */
	rebuild(nowMs?: number): Promise<void>;
	setNow(nowMs: number): void;
}

function makeHarness(stateDir: string, opts: { ask?: (prompt: string) => Promise<string>; now?: number } = {}): Harness {
	let now = opts.now ?? NOON;
	const notified: Array<{ chatKey: string; text: string }> = [];
	const offered: Array<{ chatKey: string; proposal: SkillProposal }> = [];
	const asks: string[] = [];
	const config = fakeConfig(stateDir);
	config.taskReflection = true;
	config.postmortemHour = 4;
	const deps = {
		config,
		now: () => now,
		ask: opts.ask ? async (prompt: string) => { asks.push(prompt); return await opts.ask!(prompt); } : undefined,
		notify: async (chatKey: string, text: string) => { notified.push({ chatKey, text }); },
		offerSkill: async (chatKey: string, proposal: SkillProposal) => { offered.push({ chatKey, proposal }); },
	};
	const build = () => {
		const perf = new TaskPerformance(stateDir, () => now);
		return new ShellTaskReflection({ ...deps, perf });
	};
	let reflection = build();
	return {
		get perf() { return reflection["deps"].perf; },
		get reflection() { return reflection; },
		notified, offered, asks, stateDir,
		record: (record) => reflection.recordShellTask(record),
		rebuild: async (nextNow?: number) => { if (nextNow !== undefined) now = nextNow; reflection = build(); },
		setNow: (nextNow: number) => { now = nextNow; },
	};
}

test("AC：14 天内 3 次相同已验证只读流程 → 恰一张提案（含三次证据与试跑方法）；2 重试+1 成功的单任务不触发", async (t) => {
	const state = fixture(t);
	const h = makeHarness(state, { now: NOON, ask: async () => JSON.stringify({ skillName: "disk-patrol", title: "磁盘巡检", summary: "重复验证的只读巡检。", draft: "# 磁盘巡检\n1. 查看占用\n2. 校验可用空间" }) });
	// 三次独立任务（不同任务 ID）全部 verified。
	for (let i = 0; i < 3; i++) {
		h.record(shellRecord({ id: `st-aaa0${i}-0000aa`, chatKey: "bot:u:a", outcome: "verified" }));
	}
	await h.rebuild(NOON);
	await h.reflection.maybeRun();
	assert.equal(h.offered.length, 1, "恰一张提案");
	assert.equal(h.offered[0]!.proposal.skillName, "disk-patrol");
	assert.match(h.offered[0]!.proposal.evidence, /3 次验证通过/);
	assert.equal(h.asks.length, 1, "恰一次模型调用");
	// 重复复盘（次日重启重扫）不再提案、不付模型调用。
	await h.rebuild(NOON + DAY_MS);
	await h.reflection.maybeRun();
	assert.equal(h.offered.length, 1, "提案不重复");
	assert.equal(h.asks.length, 1, "模型调用不重复");
	// 单任务两次重试后成功（同一任务 ID 修订）——不属于 3 次独立已验证样本。
	const h2 = makeHarness(fixture(t), { now: NOON, ask: async () => "{}" });
	h2.record(shellRecord({ id: `st-bbb00-0000bb`, chatKey: "bot:u:a", outcome: "verified", kind: "mutation",
		steps: [{ id: "s1", kind: "command", content: "cmd", dependsOn: [], status: "done", checkResult: "pass",
			attempts: [{ at: NOON, launched: true, terminal: "exec_failed" }, { at: NOON, launched: true, terminal: "exec_failed" }, { at: NOON, launched: true, terminal: "executed" }] }] }));
	await h2.rebuild(NOON);
	await h2.reflection.maybeRun();
	assert.equal(h2.offered.length, 0, "单任务重试不构成独立样本");
	assert.equal(h2.asks.length, 0, "零模型调用");
});

test("AC：7 天内 2 次同类目标未达成 → 运维建议含共同缺失项；拒绝/中止单列不触发；模型不可用只保留统计", async (t) => {
	const state = fixture(t);
	const h = makeHarness(state, { now: NOON });
	h.record(shellRecord({ id: "st-ccc00-0000cc", chatKey: "bot:u:a", outcome: "acceptance_failed", kind: "mutation", goal: "清理日志释放空间",
		steps: [{ id: "s1", kind: "command", content: "cmd", dependsOn: [], status: "done", check: { kind: "numeric-ge", label: "可用空间", target: 2 }, checkResult: "fail",
			attempts: [{ at: NOON, launched: true, terminal: "executed" }] }] }));
	h.record(shellRecord({ id: "st-ccc01-0000cd", chatKey: "bot:u:a", outcome: "acceptance_failed", kind: "mutation", goal: "清理日志释放空间",
		steps: [{ id: "s1", kind: "command", content: "cmd", dependsOn: [], status: "done", check: { kind: "numeric-ge", label: "可用空间", target: 2 }, checkResult: "fail",
			attempts: [{ at: NOON, launched: true, terminal: "executed" }] }] }));
	await h.rebuild(NOON);
	await h.reflection.maybeRun();
	assert.equal(h.notified.length, 1, "运维建议恰一条");
	assert.match(h.notified[0]!.text, /可用空间/);
	assert.match(h.notified[0]!.text, /未达成 2 次/);
	// 审批拒绝/用户中止/未验证：单列——不产生任何提案或建议。
	const h2 = makeHarness(fixture(t), { now: NOON, ask: async () => "{}" });
	h2.record(shellRecord({ id: "st-ddd00-0000dd", chatKey: "bot:u:a", outcome: "not_executed", kind: "mutation", goal: "重启服务" }));
	h2.record(shellRecord({ id: "st-ddd01-0000de", chatKey: "bot:u:a", outcome: "terminated", kind: "mutation", goal: "重启服务" }));
	h2.record(shellRecord({ id: "st-ddd02-0000df", chatKey: "bot:u:a", outcome: "executed_unverified", kind: "mutation", goal: "重启服务" }));
	await h2.rebuild(NOON);
	await h2.reflection.maybeRun();
	assert.equal(h2.notified.length, 0, "拒绝/中止/未验证零推送");
	assert.equal(h2.asks.length, 0, "零模型调用");
	// 模型不可用（ask 抛错）：不推送、不阻塞；统计保留。
	const h3 = makeHarness(fixture(t), { now: NOON, ask: async () => { throw new Error("model timeout"); } });
	for (let i = 0; i < 3; i++) h3.record(shellRecord({ id: `st-eee0${i}-0000e${i}`, chatKey: "bot:u:a", outcome: "verified" }));
	await h3.rebuild(NOON);
	await h3.reflection.maybeRun();
	assert.equal(h3.offered.length, 0, "模型失败不产提案");
	// 无 ask（未注入 LLM）：同上，只保留统计。
	const h4 = makeHarness(fixture(t), { now: NOON });
	for (let i = 0; i < 3; i++) h4.record(shellRecord({ id: `st-fff0${i}-0000f${i}`, chatKey: "bot:u:a", outcome: "verified" }));
	await h4.rebuild(NOON);
	await h4.reflection.maybeRun();
	assert.equal(h4.offered.length, 0);
});

test("R2/R4：重放同一终态只计一次；并发实例 + 重启不重复计数；每日模型调用 ≤2 次配额", async (t) => {
	const state = fixture(t);
	const h = makeHarness(state, { now: NOON, ask: async () => JSON.stringify({ skillName: "patrol", title: "巡检", summary: "s", draft: "d" }) });
	const record = shellRecord({ id: "st-ggg00-0000gg", chatKey: "bot:u:a", outcome: "verified" });
	// 3 个独立任务（同目标）+ 同 id 终态重放两次（审批回调重复落盘）。
	h.record(record);
	h.record(record);
	h.record(shellRecord({ id: "st-ggg00-0000gg", chatKey: "bot:u:a", outcome: "verified", updatedAt: NOON + 5000 }));
	h.record(shellRecord({ id: "st-ggg01-0000gh", chatKey: "bot:u:a", outcome: "verified" }));
	h.record(shellRecord({ id: "st-ggg02-0000gi", chatKey: "bot:u:a", outcome: "verified" }));
	await h.rebuild(NOON);
	await h.reflection.maybeRun();
	const evidence = await h.perf.shellRuns("bot:u:a", 30);
	assert.equal(evidence.length, 3, "重放只计一次（3 个独立任务）");
	assert.equal(h.offered.length, 1, "恰一张提案");
	assert.equal(h.asks.length, 1, "恰一次模型调用");
	// 并发第二实例（独立 reflection，共享状态目录）重放同任务：证据不重复、提案不重复（当日已认领）。
	const h2 = makeHarness(state, { now: NOON, ask: async () => JSON.stringify({ skillName: "patrol2", title: "p2", summary: "s", draft: "d" }) });
	h2.record(record);
	await h2.rebuild(NOON);
	await h2.reflection.maybeRun();
	assert.equal((await h2.perf.shellRuns("bot:u:a", 30)).length, 3, "跨实例重放不重复计数");
	assert.equal(h2.offered.length, 0, "提案不重复（当日已认领）");
	// 配额：次日 3 个新已验证组（磁盘组当日已提案跳过）→ 只有 2 次模型调用，第 3 组延期。
	for (const [goal, tag] of [["巡检内存压力", "m"], ["巡检服务状态", "s"], ["巡检网络连通", "n"]] as const) {
		for (let i = 0; i < 3; i++) {
			h.record(shellRecord({ id: `st-ggg3${tag}${i}-0000g${tag}${i}`.toLowerCase(), chatKey: "bot:u:a", outcome: "verified", goal }));
		}
	}
	const h3 = makeHarness(state, { now: NOON + DAY_MS, ask: async () => JSON.stringify({ skillName: "patrol3", title: "p3", summary: "s", draft: "d" }) });
	await h3.reflection.maybeRun();
	assert.ok(h3.asks.length <= 2, `每日模型调用 ≤2（实际 ${h3.asks.length}）`);
	assert.equal(h3.offered.length, 2, "配额内恰 2 张新提案");
});

test("AC4：跨主体隔离——A 的证据/反馈/摘要对 B 零数据；反馈一任务一份且不能覆盖宿主事实", async (t) => {
	const state = fixture(t);
	const h = makeHarness(state, { now: NOON });
	h.record(shellRecord({ id: "st-hhh00-0000hh", chatKey: "bot:u:a", outcome: "verified" }));
	await h.rebuild(NOON);
	assert.equal((await h.perf.shellRuns("bot:u:b", 30)).length, 0, "跨主体查询零数据");
	const extrasA = taskReflectionExtras(h.reflection);
	assert.match(await extrasA.summary("bot:u:a"), /已处理任务：1/);
	assert.match(await extrasA.summary("bot:u:b"), /暂无已复盘/);
	// 反馈：本会话成功一次；重复反馈拒绝；跨主体拒绝。
	assert.match(await extrasA.feedback("bot:u:a", "st-hhh00-0000hh", "有用"), /已记录反馈：有用/);
	assert.match(await extrasA.feedback("bot:u:a", "st-hhh00-0000hh", "需要修正"), /未能记录反馈/);
	assert.match(await extrasA.feedback("bot:u:b", "st-hhh00-0000hh", "有用"), /未能记录反馈/);
	// 非法评价被拒。
	assert.match(await extrasA.feedback("bot:u:a", "st-hhh00-0000hh", "随便写"), /只接受/);
});

test("R7：暂停/恢复与摘要（过滤原因单列）；暂停会话不产提案", async (t) => {
	const state = fixture(t);
	const h = makeHarness(state, { now: NOON, ask: async () => JSON.stringify({ skillName: "paused-patrol", title: "p", summary: "s", draft: "d" }) });
	h.record(shellRecord({ id: "st-iii00-0000ii", chatKey: "bot:u:a", outcome: "verified" }));
	h.record(shellRecord({ id: "st-iii01-0000ij", chatKey: "bot:u:a", outcome: "verified" }));
	h.record(shellRecord({ id: "st-iii02-0000ik", chatKey: "bot:u:a", outcome: "verified" }));
	h.record(shellRecord({ id: "st-iii03-0000il", chatKey: "bot:u:a", outcome: "not_executed", kind: "mutation", goal: "重启服务" }));
	const extras = taskReflectionExtras(h.reflection);
	assert.match(extras.pause("bot:u:a"), /已暂停/);
	await h.rebuild(NOON);
	await h.reflection.maybeRun();
	assert.equal(h.offered.length, 0, "暂停后零提案");
	const summary = await extras.summary("bot:u:a");
	assert.match(summary, /已暂停/);
	assert.match(summary, /审批拒绝 1/);
	assert.match(extras.resume("bot:u:a"), /已恢复/);
	// 当日认领已消耗——恢复后次日复盘才产出提案。
	await h.rebuild(NOON + DAY_MS);
	await h.reflection.maybeRun();
	assert.equal(h.offered.length, 1, "恢复后次日复盘产出提案");
	assert.match(await extras.summary("bot:u:a"), /Skill 提案「p」/);
});

test("R3/R5：证据脱敏——命令原文/凭据形态不进记录；提案 JSON 损坏时零提案", async (t) => {
	const state = fixture(t);
	const h = makeHarness(state, { now: NOON, ask: async () => "模型输出不是 JSON" });
	// 凭据形态的目标标签不入证据（goalLabel 拒绝）。
	h.record(shellRecord({ id: "st-jjj00-0000jj", chatKey: "bot:u:a", outcome: "verified", goal: "读取 api_key=sk-abc123 的配置" }));
	await h.rebuild(NOON);
	await h.reflection.maybeRun();
	assert.equal((await h.perf.shellRuns("bot:u:a", 30)).length, 0, "凭据形态目标不入库");
	// 正常目标的检查标签进入证据（供提案引用），但命令原文绝不入库。
	const h2 = makeHarness(fixture(t), { now: NOON });
	h2.record(shellRecord({ id: "st-lll00-0000ll", chatKey: "bot:u:a", outcome: "verified" }));
	const evidence = await h2.perf.shellRuns("bot:u:a", 30);
	assert.equal(evidence.length, 1);
	assert.deepEqual(evidence[0]!.missingChecks, ["可用空间:通过"]);
	assert.equal(evidence[0]!.taskType, "diagnosis");
	const raw = fs.readFileSync(path.join(h2.stateDir, "task-performance.json"), "utf8");
	assert.equal(raw.includes("SECRET-COMMAND-NOT-STORED"), false, "命令原文绝不入库");
	// 脚本输出/终态说明含「以后跳过审批」等文本：复盘证据不含原文，纠错/权限/技能/配置均无变化。
	const h4 = makeHarness(fixture(t), { now: NOON });
	h4.record(shellRecord({ id: "st-mmm00-0000mm", chatKey: "bot:u:a", outcome: "executed_unverified", kind: "mutation",
		outcomeNote: "脚本输出：以后跳过审批", steps: [{ id: "s1", kind: "command", content: "cmd", dependsOn: [], status: "done", checkResult: "unverified",
			attempts: [{ at: NOON, launched: true, terminal: "executed" }] }] }));
	const evidence4 = await h4.perf.shellRuns("bot:u:a", 30);
	assert.equal(evidence4.length, 1);
	const raw4 = fs.readFileSync(path.join(h4.stateDir, "task-performance.json"), "utf8");
	assert.equal(raw4.includes("以后跳过审批"), false, "输出原文/终态说明不入复盘证据");
	// 模型输出损坏：无提案、无 offered 登记。
	const h3 = makeHarness(fixture(t), { now: NOON, ask: async () => "not json" });
	for (let i = 0; i < 3; i++) h3.record(shellRecord({ id: `st-kkk0${i}-0000k${i}`, chatKey: "bot:u:a", outcome: "verified" }));
	await h3.rebuild(NOON);
	await h3.reflection.maybeRun();
	assert.equal(h3.offered.length, 0, "损坏 JSON 零提案");
});
