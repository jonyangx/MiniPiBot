import assert from "node:assert/strict";
import fs from "node:fs";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { MAX_RUN_LOG_FILE_BYTES, RUN_LOG_FILES, RunLog, listRuns, readRun, runLogPath } from "../../src/ops/run-log.ts";

function fixture(t: { after: (fn: () => void) => void }): string {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-runlog-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

test("RunLog：seq 严格递增、事件可读、fromSeq 增量与 listRuns 摘要", (t) => {
	const dir = fixture(t);
	const log = RunLog.open({ stateDir: dir, runId: "ct-abc-1" });
	log.append({ type: "run_start", state: "acting", detail: "开始：替换 charge() 调用" });
	log.append({ type: "tool_result", detail: "edit_file" });
	log.append({ type: "tool_result", detail: "bash（失败）" });
	log.append({ type: "stop", state: "settled", detail: "交宿主验收" });
	log.close();

	const page = readRun(dir, "ct-abc-1");
	assert.deepEqual(page.events.map((e) => e.seq), [1, 2, 3, 4], "seq 严格递增");
	assert.equal(page.events[0]!.type, "run_start");
	assert.equal(page.events[3]!.state, "settled");
	assert.equal(page.rotated, false);

	const tail = readRun(dir, "ct-abc-1", { fromSeq: 2 });
	assert.deepEqual(tail.events.map((e) => e.seq), [3, 4], "fromSeq 只回增量（回放定位键）");

	const rows = listRuns(dir);
	assert.equal(rows.length, 1);
	assert.equal(rows[0]!.runId, "ct-abc-1");
	assert.equal(rows[0]!.events, 4);
	assert.equal(rows[0]!.lastType, "stop");
});

test("RunLog：detail 经脱敏与临时路径擦除，绝不落原始凭据/路径", (t) => {
	const dir = fixture(t);
	const log = RunLog.open({ stateDir: dir, runId: "ct-secret-1" });
	log.append({ type: "tool_result", detail: `curl -H "Authorization: Bearer sk-abcdefgh12345678" ${dir}/tmp/leak.json` });
	log.close();
	const raw = fs.readFileSync(runLogPath(dir, "ct-secret-1"), "utf8");
	assert.ok(!raw.includes("sk-abcdefgh12345678"), `凭据不得入库：${raw}`);
	assert.ok(!raw.includes(`${dir}/tmp/`), `stateDir 临时路径应被擦除：${raw}`);
});

test("RunLog：轮转保留 3 份 × 单份上限，读取按时间线串接并标注 rotated", (t) => {
	const dir = fixture(t);
	const cap = 600;
	const log = RunLog.open({ stateDir: dir, runId: "ct-rot-1", maxFileBytes: cap });
	for (let i = 0; i < 40; i++) log.append({ type: "tool_result", detail: `事件 ${i} ${"x".repeat(60)}` });
	log.close();

	const base = runLogPath(dir, "ct-rot-1");
	assert.ok(fs.existsSync(base), "当前文件存在");
	assert.ok(fs.existsSync(`${base}.1`), "存在 .1");
	assert.ok(fs.existsSync(`${base}.2`), "存在 .2");
	assert.ok(!fs.existsSync(`${base}.3`), `最多保留 ${RUN_LOG_FILES} 份`);

	const page = readRun(dir, "ct-rot-1");
	assert.equal(page.rotated, true, "轮转过的时间线必须明示不完整");
	assert.ok(page.events.length > 0);
	const seqs = page.events.map((e) => e.seq);
	assert.deepEqual(seqs, [...seqs].sort((a, b) => a - b), "跨轮转文件按 seq 升序");
});

test("RunLog：上限常量与主日志口径一致（3 × 20MiB）", () => {
	assert.equal(MAX_RUN_LOG_FILE_BYTES, 20 * 1024 * 1024);
	assert.equal(RUN_LOG_FILES, 3);
});

test("RunLog：写盘失败 fail-open（不抛错，不影响主流程）", (t) => {
	// 用一个普通文件当 stateDir 的父路径：mkdir 立刻 ENOTDIR（不用 /proc —— 该路径 mkdir 在本机会挂住）。
	const dir = fixture(t);
	const blocker = path.join(dir, "not-a-dir");
	writeFileSync(blocker, "x");
	const unwritable = path.join(blocker, "state");
	const log = RunLog.open({ stateDir: unwritable, runId: "ct-fail-1" });
	assert.doesNotThrow(() => log.append({ type: "run_start", detail: "x" }));
	assert.deepEqual(readRun(unwritable, "ct-fail-1").events, []);
});
