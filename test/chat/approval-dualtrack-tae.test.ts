/**
 * TA 常规轮（F-TA-E）重点复核取证：审批双轨四向替换矩阵 §3.1——「旧→旧」方向补遗。
 *
 * approval-managed.test.ts 已覆盖 旧→新 / 新→旧 / 新→新；本文件补：
 *  - 旧→旧（mount→command、script→task）：迟到裸 /approve 按基线结算当前卡；
 *    A 显式 ID 回替换结局且不消费 B；B 已结算后回原结局、累计执行恰 1。
 *  - 单卡老路径 task（工作单）：session/always（裸与带 ID 各试）固定拒、pending 保留、
 *    作用域持久写入 0；随后裸 /approve 整单启动恰 1。
 * 判据来源：docs/specs/001-tools-foundation/03-test-cases.md §3.1（TC-07/08/17）。
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { ApprovalGate, type ApprovalMessage } from "../../src/chat/approval.ts";

const meta: ApprovalMessage = { chatKey: "bot:u:admin", fromUserid: "admin", isGroup: false };

function fixture(t: { after: (fn: () => void) => void }, over: { executeTask?: (id: string) => Promise<string> } = {}) {
	const stateDir = mkdtempSync(path.join(tmpdir(), "mpb-tae-dualtrack-"));
	t.after(() => rmSync(stateDir, { recursive: true, force: true }));
	let now = 1_000_000;
	const calls: string[] = [];
	const scripts: string[] = [];
	const mounts: Array<{ host: string; scope: string }> = [];
	const tasks: string[] = [];
	const box = new ApprovalGate({
		stateDir,
		isAllowed: ({ fromUserid, isGroup }) => !isGroup && fromUserid === "admin",
		execute: async (command) => { calls.push(command); return `out:${command}`; },
		executeScript: async (script) => { scripts.push(script); return `script-ok:${script.slice(0, 20)}`; },
		executeMount: async (mount) => { mounts.push({ host: mount.command, scope: mount.scope }); return `mounted:${mount.command}`; },
		executeTask: over.executeTask ?? (async (id) => { tasks.push(id); return `workorder-started:${id}`; }),
		now: () => now,
	});
	return {
		stateDir, box, calls, scripts, mounts, tasks,
		alwaysList: (): string[] => {
			try {
				const cfg = JSON.parse(readFileSync(path.join(stateDir, "config.json"), "utf8")) as { approval?: { always?: string[] } };
				return cfg.approval?.always ?? [];
			} catch { return []; }
		},
	};
}

function approvalIdOf(card: string): string {
	const match = /approve ([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/.exec(card)
		?? /`([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})`/.exec(card);
	assert.ok(match, "卡内嵌审批 ID");
	return match[1];
}

test("§3.1 替换 旧→旧（mount→command）：①迟到裸 approve 基线结算 B 执行 1；②A 显式 ID 回替换结局不消费 B；③B 显式 ID 回原结局、累计执行 1", async (t) => {
	const fx = fixture(t);
	// 卡 A（老路径 mount）
	const cardA = (await fx.box.request(meta, "/tmp/ext-a", { kind: "mount", mode: "rw" }))!;
	const idA = approvalIdOf(cardA);
	// 卡 B（老路径 command）替换 A
	const cardB = (await fx.box.request(meta, "uptime"))!;
	const idB = approvalIdOf(cardB);
	assert.notEqual(idA, idB);
	assert.equal(fx.calls.length, 0);
	// ①迟到裸 /approve：B 按基线直接结算，执行 0→1
	assert.match((await fx.box.handleText(meta, "/approve")) ?? "", /out:uptime/);
	assert.equal(fx.calls.length, 1, "①B 执行 1");
	// ②A 显式 ID：A「已替换」结局回执，不消费 B（B 已结算，执行计数不变）
	assert.match((await fx.box.handleText(meta, `/approve ${idA}`)) ?? "", /已被更新的审批请求替换|已不在保留范围/);
	assert.equal(fx.calls.length, 1, "②B 零影响");
	// ③B 显式 ID：已结算回原结局，累计 B 执行 1
	assert.match((await fx.box.handleText(meta, `/approve ${idB}`)) ?? "", /已被(你)?批准并执行完成|已结算/);
	assert.equal(fx.calls.length, 1, "③累计 B 执行 1");
});

test("§3.1 替换 旧→旧（script→task）：①迟到裸 approve 基线结算 task B 整单启动 1；②A 显式 ID 不消费 B；③重复 ID 回原结局", async (t) => {
	const fx = fixture(t);
	// 卡 A（老路径 script）
	const cardA = (await fx.box.request(meta, "echo old-script", { kind: "script" }))!;
	const idA = approvalIdOf(cardA);
	// 卡 B（老路径 task 工作单）替换 A
	const cardB = (await fx.box.request(meta, "workorder-0042", { kind: "task" }))!;
	const idB = approvalIdOf(cardB);
	// ①迟到裸 /approve：task B 按基线整单启动
	assert.match((await fx.box.handleText(meta, "/approve")) ?? "", /workorder-started:workorder-0042/);
	assert.deepEqual(fx.tasks, ["workorder-0042"], "①整单启动 1");
	// ②A 显式 ID：替换结局、不消费 B
	assert.match((await fx.box.handleText(meta, `/approve ${idA}`)) ?? "", /已被更新的审批请求替换|已不在保留范围/);
	assert.deepEqual(fx.tasks, ["workorder-0042"], "②B 零影响");
	// ③B 显式 ID：已结算回原结局、重复启动 0
	assert.match((await fx.box.handleText(meta, `/approve ${idB}`)) ?? "", /已被(你)?批准并执行完成|已结算|workorder-0042/);
	assert.deepEqual(fx.tasks, ["workorder-0042"], "③重复启动 0");
});

test("§3.1 单卡老路径 task：session/always（裸与带 ID）固定拒、pending 保留、作用域持久写入 0；随后裸 /approve 整单启动 1", async (t) => {
	const fx = fixture(t);
	const card = (await fx.box.request(meta, "workorder-0007", { kind: "task" }))!;
	const id = approvalIdOf(card);
	const fixedReject = /一次性计划批准|请直接回复 \/approve/;
	// 裸 session / always：固定拒、pending 保留
	assert.match((await fx.box.handleText(meta, "/approve session")) ?? "", fixedReject);
	assert.ok(((await fx.box.handleText(meta, "/approve session " + id)) ?? "").match(fixedReject), "带 ID session 同样固定拒");
	assert.match((await fx.box.handleText(meta, "/approve always")) ?? "", fixedReject);
	assert.ok(((await fx.box.handleText(meta, "/approve always " + id)) ?? "").match(fixedReject), "带 ID always 同样固定拒");
	assert.deepEqual(fx.tasks, [], "固定拒不启动");
	assert.deepEqual(fx.alwaysList(), [], "作用域持久写入 0（O-2 storage）");
	// pending 保留：随后裸 /approve 整单启动恰 1
	assert.match((await fx.box.handleText(meta, "/approve")) ?? "", /workorder-started:workorder-0007/);
	assert.deepEqual(fx.tasks, ["workorder-0007"], "整单启动 1");
});
