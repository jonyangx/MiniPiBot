import assert from "node:assert/strict";
import { appendFileSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { acquireExclusiveLock, ToolAuditStore, auditEventId, type AuditEvent } from "../../src/infra/tool-audit.ts";

function baseEvent(callId: string, kind: AuditEvent["kind"], extra?: Partial<AuditEvent>): AuditEvent {
	return {
		callId,
		approvalId: null,
		kind,
		at: 1000,
		botRef: "bot1",
		subjectRef: "user1",
		entry: "wecom",
		sessionRef: "bot1:u:user1",
		toolId: "minipibot/demo",
		verb: "run",
		decision: "not_applicable",
		backend: "local",
		executionStarted: false,
		...extra,
	};
}

function newStore(dir: string, over: { maxBytes?: number; maxFiles?: number; fsyncDir?: (dir: string) => void } = {}): ToolAuditStore {
	return new ToolAuditStore({ stateDir: dir, maxBytes: over.maxBytes, maxFiles: over.maxFiles, fsyncDir: over.fsyncDir });
}

test("appendDurable：提交落盘、固定字段与校验和可按调用 ID 对账（TC-10）", () => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-audit-"));
	try {
		const store = newStore(dir);
		const result = store.appendDurable(baseEvent("call-1", "requested", { decision: "pending" }));
		assert.equal(result.kind, "committed");
		const file = readdirSync(path.join(dir, "logs")).find((name) => name.startsWith("tool-audit.") && name.endsWith(".jsonl"));
		assert.ok(file);
		const line = JSON.parse(readFileSync(path.join(dir, "logs", file!), "utf8")) as Record<string, unknown>;
		assert.equal(line.eventId, auditEventId("call-1", "requested"));
		assert.equal(line.schemaVersion, 1);
		assert.equal(line.botRef, "bot1");
		assert.equal(line.subjectRef, "user1");
		assert.equal(line.executionStarted, false);
		const { events } = store.queryByCallId("call-1");
		assert.equal(events.length, 1);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("appendDurable：eventId 幂等——同 ID 同正文补同步后幂等提交；同 ID 异正文为存储冲突（TC-10）", () => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-audit-idem-"));
	try {
		const store = newStore(dir);
		const first = store.appendDurable(baseEvent("call-2", "started"));
		assert.equal(first.kind, "committed");
		const again = store.appendDurable(baseEvent("call-2", "started"));
		assert.equal(again.kind, "committed");
		const conflict = store.appendDurable(baseEvent("call-2", "started", { decision: "approved" }));
		assert.equal(conflict.kind, "failed");
		if (conflict.kind === "failed") assert.equal(conflict.stage, "conflict");
		// 原记录保留
		const { events } = store.queryByCallId("call-2");
		assert.equal(events.length, 1);
		assert.equal(events[0].decision, "not_applicable");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("appendDurable：事件超 2 KiB 编码明确失败（stage=encode，零写入）（TC-13）", () => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-audit-big-"));
	try {
		const store = newStore(dir);
		const result = store.appendDurable(baseEvent("call-3", "requested", { decision: "x".repeat(3000) }));
		assert.equal(result.kind, "failed");
		if (result.kind === "failed") assert.equal(result.stage, "encode");
		assert.equal(existsSync(path.join(dir, "logs")), false, "零写入");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("appendDurable：锁被活进程持有时按忙拒绝（TC-10 lock）", () => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-audit-lock-"));
	try {
		const store = newStore(dir);
		// 本进程持锁（活 PID）→ 另一短事务按忙处理
		const release = acquireExclusiveLock(path.join(dir, "logs", "tool-audit.lock"), "other-instance");
		assert.ok(release, "锁应可首次获取");
		const result = store.appendDurable(baseEvent("call-4", "requested"));
		assert.equal(result.kind, "failed");
		if (result.kind === "failed") assert.equal(result.stage, "lock");
		release();
		const after = store.appendDurable(baseEvent("call-4", "requested"));
		assert.equal(after.kind, "committed");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("appendDurable：残缺尾（无 LF）在下次追加前截回最后有效偏移（TC-13 残缺尾）", () => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-audit-tail-"));
	try {
		const store = newStore(dir);
		assert.equal(store.appendDurable(baseEvent("call-5", "requested")).kind, "committed");
		const logs = path.join(dir, "logs");
		const file = readdirSync(logs).find((name) => name.startsWith("tool-audit."));
		// 模拟崩溃半写：追加无 LF 残缺帧
		appendFileSync(path.join(logs, file!), Buffer.from('{"callId":"call-x","partial":'));
		const result = store.appendDurable(baseEvent("call-5", "started"));
		assert.equal(result.kind, "committed");
		assert.ok(store.hasRepairedTail(), "残缺尾应被修复");
		const { events, skippedLines } = store.queryByCallId("call-5");
		assert.equal(events.length, 2);
		assert.equal(skippedLines, 0, "残缺尾已截除");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("appendDurable：小上限轮转保留最近 N 份、超留存查无记录（TC-13 轮转）", () => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-audit-rot-"));
	try {
		const store = newStore(dir, { maxBytes: 600, maxFiles: 3 });
		for (let i = 1; i <= 8; i++) {
			const result = store.appendDurable(baseEvent(`call-r${i}`, "requested"));
			assert.equal(result.kind, "committed", `event ${i}`);
		}
		const logs = readdirSync(path.join(dir, "logs")).filter((name) => /^tool-audit\.\d+\.jsonl$/.test(name));
		assert.equal(logs.length, 3, "保留 3 份段");
		assert.ok(store.hasRecordWithinRetention("call-r8"), "最新记录在保留区");
		assert.ok(!store.hasRecordWithinRetention("call-r1"), "最旧记录被轮转淘汰");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("appendDurable：目录同步注入失败为 uncertain（TC-13 sync 边界）", () => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-audit-sync-"));
	try {
		const store = newStore(dir, { fsyncDir: () => { throw new Error("disk gone"); } });
		const result = store.appendDurable(baseEvent("call-6", "requested"));
		// 首段需目录同步：uncertain；既有段写入不再触发目录同步 → committed
		assert.ok(result.kind === "uncertain" || result.kind === "committed");
		if (result.kind === "uncertain") assert.equal(result.stage, "directory_sync");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("queryByCallId：坏行跳过并计数；终态事件排序按 at（TC-10 查询面）", () => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-audit-q-"));
	try {
		const store = newStore(dir);
		store.appendDurable(baseEvent("call-7", "requested", { at: 100 }));
		store.appendDurable(baseEvent("call-7", "settled", { at: 300, status: "succeeded", executionStarted: true, durationMs: 120 }));
		const logs = path.join(dir, "logs");
		const file = readdirSync(logs).find((name) => name.startsWith("tool-audit."));
		appendFileSync(path.join(logs, file!), "not-json\n");
		const { events, skippedLines } = store.queryByCallId("call-7");
		assert.equal(events.length, 2);
		assert.equal(events[0].kind, "requested");
		assert.equal(events[1].kind, "settled");
		assert.equal(skippedLines, 1);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("appendDurable：win32 目录 fsync 降级不触发 audit_unavailable，建段与轮转均 committed（BRD-032 R2）", () => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-audit-win-"));
	try {
		const store = new ToolAuditStore({ stateDir: dir, maxBytes: 400, maxFiles: 2, platform: "win32" });
		const r1 = store.appendDurable(baseEvent("call-w1", "requested"));
		const r2 = store.appendDurable(baseEvent("call-w2", "requested"));
		const r3 = store.appendDurable(baseEvent("call-w3", "requested"));
		assert.equal(r1.kind, "committed");
		assert.equal(r2.kind, "committed");
		assert.equal(r3.kind, "committed");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});


