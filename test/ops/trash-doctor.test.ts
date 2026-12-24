import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { TurnSession } from "../../src/agent/session.ts";
import type { BotModel } from "../../src/agent/session.ts";
import { defaultCommands } from "../../src/chat/commands.ts";
import { restoreEntry, trashDelete, trashDoctorChecks, trashStats, type TrashCtx, type TrashStats } from "../../src/infra/trash.ts";

/**
 * TC-D002-0011/0012 可观测披露（BR-020 关闭态恒披露 / BR-010 EXDEV 预检 / BR-019 参数展示）：
 * trashStats（API-009）+ /status Trash 行 + trashDoctorChecks（API-010）。
 * 夹具经真实原语（trashDelete/restoreEntry）构造，不手写 manifest（避免夹具漂移）。
 */

function makeFixture(): { ws: string; stateDir: string; ctxOn: TrashCtx; ctxOff: TrashCtx; cleanup(): void } {
	const base = mkdtempSync(path.join(homedir(), "mpb-trash-doctor-"));
	const ws = path.join(base, "ws");
	const stateDir = path.join(base, "state");
	mkdirSync(ws, { recursive: true });
	mkdirSync(stateDir, { recursive: true });
	const cfg = { maxTotalMiB: 0, roots: [ws] };
	return {
		ws, stateDir,
		ctxOn: { stateDir, config: { enabled: true, retentionDays: 7, ...cfg } },
		ctxOff: { stateDir, config: { enabled: false, retentionDays: 7, ...cfg } },
		cleanup: () => rmSync(base, { recursive: true, force: true }),
	};
}

// —— trashStats（API-009）——

test("trashStats：空桶 on 态返回零计数与保留期（BR-019 参数可观测）", async (t) => {
	const f = makeFixture();
	t.after(() => f.cleanup());
	const stats = await trashStats(f.ctxOn);
	assert.deepEqual(stats, { enabled: true, retentionDays: 7, entryCount: 0, totalBytes: 0 });
	assert.equal(stats.lastRestoreAt, undefined);
});

test("trashStats：条目数与字节聚合；恢复后带 lastRestoreAt（BR-020 四要素）", async (t) => {
	const f = makeFixture();
	t.after(() => f.cleanup());
	writeFileSync(path.join(f.ws, "a.txt"), "12345"); // 5B
	trashDelete(path.join(f.ws, "a.txt"), { subject: "doctor-test", origin: "approval" }, f.ctxOn);
	writeFileSync(path.join(f.ws, "b.txt"), "1234567"); // 7B
	const id2 = trashDelete(path.join(f.ws, "b.txt"), { subject: "doctor-test", origin: "approval" }, f.ctxOn).entryId;
	const stats = await trashStats(f.ctxOn);
	assert.equal(stats.entryCount, 2);
	assert.equal(stats.totalBytes, 12);
	assert.equal(stats.lastRestoreAt, undefined);
	await restoreEntry(f.ctxOn, id2);
	const after = await trashStats(f.ctxOn);
	assert.equal(after.entryCount, 1, "恢复后条目结算出桶");
	assert.ok(after.lastRestoreAt !== undefined && after.lastRestoreAt > 0, "恢复后记录 lastRestoreAt");
});

test("trashStats：off 与 retentionDays=0 均报 enabled=false（BR-005/BR-012 语义关闭）", async (t) => {
	const f = makeFixture();
	t.after(() => f.cleanup());
	assert.equal((await trashStats(f.ctxOff)).enabled, false);
	const zero: TrashCtx = { stateDir: f.stateDir, config: { ...f.ctxOn.config, retentionDays: 0 } };
	assert.equal((await trashStats(zero)).enabled, false);
});

// —— formatTrashStatus（/status Trash 行文案单源；BR-020）——

test("formatTrashStatus：开启态要素（启用/保留期/条目/MiB），恢复记录时追加最近恢复时间", async () => {
	const { formatTrashStatus } = (await import("../../src/chat/commands-report.ts")) as unknown as { formatTrashStatus: (stats: TrashStats) => string };
	const on = formatTrashStatus({ enabled: true, retentionDays: 7, entryCount: 12, totalBytes: 40_045_626 });
	assert.match(on, /启用/);
	assert.match(on, /保留 7 天/);
	assert.match(on, /12 条/);
	assert.match(on, /38\.2 MiB/);
	assert.ok(!on.includes("最近恢复"), "无恢复记录不显示该段");
	const restored = formatTrashStatus({
		enabled: true, retentionDays: 7, entryCount: 1, totalBytes: 100,
		lastRestoreAt: new Date(2026, 11, 24, 14, 3).getTime(),
	});
	assert.match(restored, /最近恢复 12-24 14:03/);
});

test("formatTrashStatus：关闭态恒显示不可逆现状语义（BR-020 关闭也是必须可见的状态）", async () => {
	const { formatTrashStatus } = (await import("../../src/chat/commands-report.ts")) as unknown as { formatTrashStatus: (stats: TrashStats) => string };
	const off = formatTrashStatus({ enabled: false, retentionDays: 7, entryCount: 0, totalBytes: 0 });
	assert.match(off, /未启用/);
	assert.match(off, /不可逆/);
});

// —— /status 渲染（ctx.trashStatus 注入；Gateway 行后）——

const fakeModel = { provider: "magpie", id: "m1" } as BotModel;

function fakeStatusCtx(over: Record<string, unknown> = {}): Parameters<ReturnType<typeof defaultCommands>[number]["execute"]>[0] {
	return {
		key: "k",
		session: {
			sessionManager: { getSessionId: () => "20261224_000000_ab12cd34", getSessionFile: () => undefined, getHeader: () => null, getBranch: () => [] },
			getContextUsage: () => undefined,
			messages: [],
		} as unknown as TurnSession,
		isGroup: false,
		runtime: {
			getModels: () => [fakeModel],
			getModel: () => fakeModel,
		} as never,
		configuredModels: () => [{ provider: "magpie", id: "m1" }],
		getSelectedModel: () => undefined,
		setSelectedModel: () => {},
		currentModel: () => fakeModel,
		switchModel: async () => {},
		...over,
	} as never;
}

test("statusCommand：注入 trashStatus 输出 Trash 行且位于 Gateway 行后（恒显示）", async () => {
	const cmd = defaultCommands().find((c) => c.matches("/status"))!;
	const out = await cmd.execute(fakeStatusCtx({
		gatewayStatus: () => "未启用",
		trashStatus: async () => "启用（保留 7 天 · 当前 2 条 / 0.0 MiB）",
	}), "/status");
	const lines = out.split("\n");
	const gatewayAt = lines.findIndex((l) => l.startsWith("Gateway:"));
	const trashAt = lines.findIndex((l) => l.startsWith("Trash:"));
	assert.ok(trashAt >= 0, "应含 Trash 行");
	assert.match(lines[trashAt]!, /启用（保留 7 天/);
	assert.ok(gatewayAt >= 0 && trashAt > gatewayAt, "Trash 行位于 Gateway 行后（注释锚位）");
});

test("statusCommand：trashStatus 未注入时省略该行（终端旧装配不炸）", async () => {
	const cmd = defaultCommands().find((c) => c.matches("/status"))!;
	const out = await cmd.execute(fakeStatusCtx({}), "/status");
	assert.ok(!out.split("\n").some((l) => l.startsWith("Trash:")), "未注入省略（gatewayStatus 同款约定）");
});

// —— trashDoctorChecks（API-010；BR-010 EXDEV 预检 / BR-019 参数展示 / BR-020 off 明示）——

test("doctor：off 态单条 info 明示（合法稳态不误报，BR-020）", async (t) => {
	const f = makeFixture();
	t.after(() => f.cleanup());
	const checks = await trashDoctorChecks(f.ctxOff);
	assert.equal(checks.length, 1);
	assert.equal(checks[0]!.id, "trash");
	assert.equal(checks[0]!.status, "info");
	assert.match(checks[0]!.detail, /未启用/);
});

test("doctor：on 态三项——根目录可写 ok / 同卷 EXDEV ok / 保留期与护栏参数展示", async (t) => {
	const f = makeFixture();
	t.after(() => f.cleanup());
	const checks = await trashDoctorChecks(f.ctxOn);
	const ids = checks.map((c) => c.id);
	assert.ok(ids.includes("trash-dir"), `应含 trash-dir：${ids}`);
	assert.ok(ids.includes("trash-exdev"), `应含 trash-exdev：${ids}`);
	assert.ok(ids.includes("trash-capacity"), `应含 trash-capacity：${ids}`);
	assert.ok(checks.every((c) => c.status === "ok"), `同卷部署全部 ok：${JSON.stringify(checks)}`);
	const cap = checks.find((c) => c.id === "trash-capacity")!;
	assert.match(cap.detail, /保留 7 天/, "保留期参数展示（BR-019）");
	assert.match(cap.detail, /护栏|上限/, "容量护栏状态展示（关闭也明示）");
});

test("doctor：跨卷 EXDEV 预检 warn 提示复制回退降级（BR-010，注入 probe）", async (t) => {
	const f = makeFixture();
	t.after(() => f.cleanup());
	const checks = await trashDoctorChecks(f.ctxOn, {
		devOf: (p: string) => (p === f.stateDir ? 101 : 202),
	});
	const exdev = checks.find((c) => c.id === "trash-exdev")!;
	assert.equal(exdev.status, "warn");
	assert.match(exdev.detail, /跨卷|EXDEV/);
	assert.match(exdev.detail, /复制回退|降级/);
});

test("doctor：trash 根不可写时报 error 并附建议", async (t) => {
	const f = makeFixture();
	t.after(() => f.cleanup());
	writeFileSync(path.join(f.stateDir, "tmp"), "blocker"); // tmp 是文件 → trash 根 mkdir 失败
	const checks = await trashDoctorChecks(f.ctxOn);
	const dir = checks.find((c) => c.id === "trash-dir")!;
	assert.equal(dir.status, "error");
	assert.ok((dir as { suggestion?: string }).suggestion, "error 须带可执行建议");
});

test("doctor：容量护栏已设时展示余量与当前占用（BR-019）", async (t) => {
	const f = makeFixture();
	t.after(() => f.cleanup());
	const ctx: TrashCtx = { stateDir: f.stateDir, config: { ...f.ctxOn.config, maxTotalMiB: 1 } };
	writeFileSync(path.join(f.ws, "a.txt"), "abcdef");
	trashDelete(path.join(f.ws, "a.txt"), { subject: "doctor-test", origin: "approval" }, ctx);
	const checks = await trashDoctorChecks(ctx);
	const cap = checks.find((c) => c.id === "trash-capacity")!;
	assert.equal(cap.status, "ok");
	assert.match(cap.detail, /1 MiB/, "护栏上限展示");
	assert.match(cap.detail, /占用|当前/, "当前占用展示");
});
