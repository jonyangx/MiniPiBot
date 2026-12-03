import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import {
	diagnosticsFilePath, emitDiagnostic, MAX_DIAGNOSTICS_BYTES, readDiagnostics,
	recordDiagnostic, redactText, sampleLogErrors, setDiagnosticSink, summarizeDiagnostics,
} from "../../src/infra/diagnostics.ts";
import { fakeConfig } from "../helpers.ts";

function fixture(t: TestContext): string {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-diag-test-"));
	t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
	return dir;
}

test("redactText 掩码通用密钥形态与 sensitivePatterns 命中", () => {
	const out = redactText("Authorization: Bearer abcdefgh12345678 and sk-abcdefghijklmnop and token=supersecretvalue", ["mydb-pass"]);
	assert.match(out, /Auth\*\*\*/);
	assert.ok(!out.includes("abcdefgh12345678"));
	assert.ok(!out.includes("sk-abcdefghijklmnop"));
	assert.ok(!out.includes("supersecretvalue"));
	const masked = redactText("connect to host.db with mydb-pass123", ["mydb-pass"]);
	assert.ok(!masked.includes("mydb-pass123"));
	// 长十六进制串掩码
	const hex = redactText("checksum d41d8cd98f00b204e9800998ecf8427e done");
	assert.ok(!hex.includes("d41d8cd98f00b204e9800998ecf8427e"));
	// 输出限长
	assert.ok(redactText("x".repeat(9000)).length <= 4000);
});

test("recordDiagnostic 落盘脱敏 JSONL；坏行读取时跳过", (t) => {
	const dir = fixture(t);
	const config = fakeConfig(dir);
	config.sensitivePatterns = ["secret-db"];
	recordDiagnostic(config, { kind: "turn-failure", summary: "轮次失败：password=topsecretvalue", detail: "input with secret-db-creds", chatKey: "b:u:1" });
	const file = diagnosticsFilePath(dir);
	assert.ok(existsSync(file));
	const line = JSON.parse(readFileSync(file, "utf8")) as { kind: string; summary: string; detail?: string };
	assert.equal(line.kind, "turn-failure");
	assert.ok(!line.summary.includes("topsecretvalue"));
	assert.ok(!line.detail?.includes("secret-db"));
	// 坏行不致命
	const appended = readFileSync(file, "utf8") + "not-json\n";
	writeFileSync(file, appended);
	assert.equal(readDiagnostics(dir).length, 1);
});

test("recordDiagnostic 超限轮转 .old（保留 1 份），readDiagnostics 读双文件", (t) => {
	const dir = fixture(t);
	const config = fakeConfig(dir);
	const filler = "y".repeat(3900);
	for (let i = 0; i < 70; i++) recordDiagnostic(config, { kind: "tool-breaker", summary: filler });
	const current = readFileSync(diagnosticsFilePath(dir), "utf8");
	assert.ok(current.length <= MAX_DIAGNOSTICS_BYTES, "当前文件应在新轮转后不超限");
	assert.ok(existsSync(`${diagnosticsFilePath(dir)}.old`), "应有 .old 轮转文件");
	const all = readDiagnostics(dir, 500);
	assert.ok(all.length >= 70);
	assert.ok(all.every((e) => e.kind === "tool-breaker"));
});

test("emitDiagnostic 走模块级 sink；无 sink no-op；sink 异常不致命", (t) => {
	const dir = fixture(t);
	const seen: Array<{ kind: string; summary: string }> = [];
	setDiagnosticSink((event) => { seen.push({ kind: event.kind, summary: event.summary }); });
	emitDiagnostic({ kind: "coding-failure", summary: "委派超时" });
	setDiagnosticSink(() => { throw new Error("sink boom"); });
	emitDiagnostic({ kind: "coding-failure", summary: "sink 异常不应上抛" });
	setDiagnosticSink(null);
	emitDiagnostic({ kind: "coding-failure", summary: "无 sink" });
	assert.deepEqual(seen, [{ kind: "coding-failure", summary: "委派超时" }]);
	t.after(() => setDiagnosticSink(null));
});

test("summarizeDiagnostics 按类别统计并限长", () => {
	const base = { at: "2026-12-03T00:00:00.000Z" };
	const text = summarizeDiagnostics([
		{ ...base, kind: "turn-failure", summary: "a" },
		{ ...base, kind: "turn-failure", summary: "b" },
		{ ...base, kind: "tool-breaker", summary: "c" },
	]);
	assert.match(text, /turn-failure×2/);
	assert.match(text, /tool-breaker×1/);
	assert.match(text, /\[turn-failure\]/);
	const empty = summarizeDiagnostics([]);
	assert.match(empty, /无诊断事件/);
	const capped = summarizeDiagnostics([{ ...base, kind: "unclean-exit", summary: "z".repeat(20000) }], 100);
	assert.ok(capped.length <= 250);
	assert.match(capped, /已截断/);
});

test("sampleLogErrors 按模板去重计数并脱敏", (t) => {
	const dir = fixture(t);
	const config = fakeConfig(dir);
	config.sensitivePatterns = [];
	mkdirSync(path.join(dir, "logs"), { recursive: true });
	const lines = [
		"2026-12-03T01:00:00Z [ERROR] [ops] update failed {\"step\": \"git fetch with secret sk-aaaaaaaaaaaa\"}",
		"2026-12-03T02:00:00Z [ERROR] [ops] update failed {\"step\": \"git fetch origin refs\"}",
		"2026-12-03T03:00:00Z [ERROR] [wecom] reconnect exhausted",
		"2026-12-03T04:00:00Z [INFO] ok line",
	].join("\n");
	writeFileSync(path.join(dir, "logs", "minipibot.log"), lines);
	const text = sampleLogErrors(config);
	assert.match(text, /×2/); // 同模板两条合并
	assert.match(text, /reconnect exhausted/);
	assert.ok(!text.includes("sk-aaaaaaaaaaaa"));
	assert.ok(!text.includes("[INFO]"));
	// 无日志文件
	const empty = sampleLogErrors(fakeConfig(fixture(t)));
	assert.match(empty, /无 error 级条目/);
});
