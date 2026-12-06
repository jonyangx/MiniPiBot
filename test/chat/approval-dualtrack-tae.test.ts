/**
 * TA 常规轮（F-TA-E）重点复核取证：审批双轨矩阵 §3.1——「旧→旧」方向补遗。
 *
 * 合并语义适配（2026-12，merge BRD-008 × BRD-014）：BRD-014 R3 起『新请求追加入队』
 * 取代 BRD-008 草案期的『任意新请求替换旧卡』——替换语义仅保留 script/task/plan 修订。
 * 本文件的取证目标随之改为「多卡并存下的双轨结算」：
 *  - 显式审批 ID 对每张并存卡（老路径/受管）均可独立结算；已结算 ID 回原结局；
 *  - 迟到裸命令在多待批时回带编号清单（不结算、不消费）——BRD-014 防误批基线。
 * approval-managed.test.ts 已覆盖 旧→新 / 新→旧 / 新→新 的并存形态与受管查询回执。
 * 判据来源：docs/specs/001-tools-foundation/03-test-cases.md §3.1（TC-07/08/17）＋ BRD-014 R3 队列定案。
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

test("§3.1 并存（mount+command）：①迟到裸 approve 多待批回清单不结算；②A 显式 ID 结算 mount 执行 1；③B 显式 ID 结算 command 累计 1；④已结算 ID 回原结局", async (t) => {
	const fx = fixture(t);
	// 卡 A（老路径 mount）
	const cardA = (await fx.box.request(meta, "/tmp/ext-a", { kind: "mount", mode: "rw" }))!;
	const idA = approvalIdOf(cardA);
	// 卡 B（老路径 command）——BRD-014 队列：追加并存，不替换 A
	const cardB = (await fx.box.request(meta, "uptime"))!;
	const idB = approvalIdOf(cardB);
	assert.notEqual(idA, idB);
	assert.equal(fx.calls.length, 0);
	// ①迟到裸 /approve：多待批 → 带编号清单（不结算、不消费）
	const listing = (await fx.box.handleText(meta, "/approve")) ?? "";
	assert.match(listing, /当前有 2 项待批/);
	assert.equal(fx.calls.length, 0, "①清单不结算");
	// ②A 显式 ID：结算 mount（执行/授权走 executeMount 路径，命令计数不变）
	assert.match((await fx.box.handleText(meta, `/approve ${idA}`)) ?? "", /mounted:\/tmp\/ext-a/);
	// ③B 显式 ID：结算 command，执行 0→1
	assert.match((await fx.box.handleText(meta, `/approve ${idB}`)) ?? "", /out:uptime/);
	assert.equal(fx.calls.length, 1, "③B 执行 1");
	// ④已结算 ID：回原结局、不重复执行
	assert.match((await fx.box.handleText(meta, `/approve ${idA}`)) ?? "", /已被(你)?批准并执行完成|已结算/);
	assert.match((await fx.box.handleText(meta, `/approve ${idB}`)) ?? "", /已被(你)?批准并执行完成|已结算/);
	assert.equal(fx.calls.length, 1, "④累计执行仍 1");
});

test("§3.1 并存（script+task）：①迟到裸 approve 多待批回清单不结算；②task B 显式 ID 整单启动恰 1；③script A 显式 ID 结算、重复启动 0", async (t) => {
	const fx = fixture(t);
	// 卡 A（老路径 script）
	const cardA = (await fx.box.request(meta, "echo old-script", { kind: "script" }))!;
	const idA = approvalIdOf(cardA);
	// 卡 B（老路径 task 工作单）——BRD-014：task 只替换既有 task 卡，与 script 并存
	const cardB = (await fx.box.request(meta, "workorder-0042", { kind: "task" }))!;
	const idB = approvalIdOf(cardB);
	// ①迟到裸 /approve：多待批 → 带编号清单（不结算）
	assert.match((await fx.box.handleText(meta, "/approve")) ?? "", /当前有 2 项待批/);
	assert.deepEqual(fx.tasks, [], "①清单不启动");
	// ②task B 显式 ID：整单启动恰 1
	assert.match((await fx.box.handleText(meta, `/approve ${idB}`)) ?? "", /workorder-started:workorder-0042/);
	assert.deepEqual(fx.tasks, ["workorder-0042"], "②整单启动 1");
	// ③script A 显式 ID：结算执行；重复 ID 回已执行结局、不重复启动
	assert.match((await fx.box.handleText(meta, `/approve ${idA}`)) ?? "", /script-ok|echo old-script/);
	assert.match((await fx.box.handleText(meta, `/approve ${idA}`)) ?? "", /已被(你)?批准并执行完成|已结算/);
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
