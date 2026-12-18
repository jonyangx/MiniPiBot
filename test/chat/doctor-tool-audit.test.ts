/**
 * BRD-008 B（OBSP-2）：doctor --tool-audit <callId>（A 02 §4.3 原设计的薄封装）。
 * ToolAuditStore 脱敏查询：found/固定字段投影/保留范围外「保留范围内无记录」/损坏诊断；
 * 读取 0 执行（查询不产生任何审计事件或副作用）。
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { runToolAuditQuery } from "../../src/ops/doctor.ts";
import { ToolAuditStore } from "../../src/infra/tool-audit.ts";
import { fakeConfig } from "../helpers.ts";

function setup() {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-audit-q-"));
	return { config: fakeConfig(dir), audit: new ToolAuditStore({ stateDir: dir }), dir };
}

test("tool-audit 查询：三审计门事件固定字段投影（requested/started/settled）", () => {
	const { config, audit, dir } = setup();
	const callId = "01234567-89ab-cdef-0123-456789abcdef";
	for (const kind of ["requested", "started", "settled"] as const) {
		const write = audit.appendDurable({
			callId, approvalId: null, kind, at: 1_750_000_000_000,
			botRef: "demo", subjectRef: "u-admin", entry: "wecom", sessionRef: "demo:u:admin",
			toolId: "minipibot/coding_write", verb: "write",
			decision: kind === "requested" ? "pending" : "not_applicable",
			backend: "local", executionStarted: kind !== "requested",
			...(kind === "settled" ? { status: "succeeded", durationMs: 12 } : {}),
		});
		assert.equal(write.kind, "committed");
	}
	const result = runToolAuditQuery(config, callId);
	assert.equal(result.found, true);
	assert.equal(result.events, 3);
	assert.equal(result.corrupt, false);
	assert.equal(result.lines.length, 3);
	assert.match(result.lines.join("\n"), /requested/);
	assert.match(result.lines.join("\n"), /started/);
	assert.match(result.lines.join("\n"), /settled/);
	assert.match(result.lines.join("\n"), /status=succeeded/);
	// 读取 0 执行：查询不新增审计事件。
	const again = runToolAuditQuery(config, callId);
	assert.equal(again.events, 3);
	rmSync(dir, { recursive: true, force: true });
});

test("tool-audit 查询：保留范围外/无效 ID → 「保留范围内无记录」不臆造终态", () => {
	const { config, dir } = setup();
	const result = runToolAuditQuery(config, "fedcba98-7654-3210-fedc-ba9876543210");
	assert.equal(result.found, false);
	assert.match(result.lines[0] ?? "", /保留范围内无记录/);
	rmSync(dir, { recursive: true, force: true });
});
