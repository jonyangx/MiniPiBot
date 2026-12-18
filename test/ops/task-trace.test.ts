import assert from "node:assert/strict";
import { appendFile, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { canSymlink, skipUnless } from "../helpers.ts";
import { TaskTrace, type TaskTraceEvent, type TraceCheckpoint } from "../../src/ops/task-trace.ts";

const DAY = 24 * 60 * 60 * 1_000;
const START = Date.UTC(2026, 0, 1, 23, 59);
const CHAT = "bot:u:alice";

function run(runId: string): TaskTraceEvent {
	return {
		type: "run", runId, at: START,
		run: {
			subject: { kind: "workflow", name: "日报", version: "1", owner: CHAT },
			chatKey: CHAT, success: true, elapsedMs: 20, retries: 0,
			missingChecks: ["日期"],
		},
	};
}

function feedback(runId: string): TaskTraceEvent {
	return { type: "feedback", runId, at: START + 100, chatKey: CHAT, useful: true };
}

async function setup(t: TestContext) {
	const stateDir = await mkdtemp(path.join(tmpdir(), "mpb-task-trace-"));
	t.after(() => rm(stateDir, { recursive: true, force: true }));
	return { stateDir, traceDir: path.join(stateDir, "task-traces") };
}

async function collect(trace: TaskTrace, from?: TraceCheckpoint) {
	const events: TaskTraceEvent[] = [];
	const checkpoint = await trace.scan(from, (event) => { events.push(event); });
	return { events, checkpoint };
}

function position(checkpoint: TraceCheckpoint | undefined): TraceCheckpoint {
	assert.ok(checkpoint);
	return checkpoint;
}

test("appends run and feedback in order and resumes from a UTF-8 byte position after reopening", async (t) => {
	const { stateDir, traceDir } = await setup(t);
	const trace = new TaskTrace(stateDir, { now: () => START });
	assert.deepEqual(await collect(trace), { events: [], checkpoint: undefined });
	const first = run("a");
	await trace.append(first);
	const scanned = await collect(trace);
	assert.deepEqual(scanned.events, [first]);
	const checkpoint = position(scanned.checkpoint);
	const file = path.join(traceDir, checkpoint.filename);
	const line = `${JSON.stringify(first)}\n`;
	assert.equal(await readFile(file, "utf8"), line);
	assert.equal(checkpoint.offset, Buffer.byteLength(line));
	if (process.platform !== "win32") {
		assert.equal((await stat(traceDir)).mode & 0o777, 0o700);
		assert.equal((await stat(file)).mode & 0o777, 0o600);
	}

	const reopened = new TaskTrace(stateDir, { now: () => START });
	await reopened.append(feedback("a"));
	const incremental = await collect(reopened, checkpoint);
	assert.deepEqual(incremental.events, [feedback("a")]);
	assert.deepEqual(await collect(reopened, incremental.checkpoint), { events: [], checkpoint: incremental.checkpoint });
});

test("keeps exact offsets when a UTF-8 character straddles two read buffers", async (t) => {
	const { stateDir } = await setup(t);
	const trace = new TaskTrace(stateDir, { now: () => START });
	const byteBeforeSubject = Buffer.byteLength(JSON.stringify(run("")).split("日")[0]);
	const event = run("a".repeat(64 * 1024 - byteBeforeSubject - 1));
	await trace.append(event);
	await trace.append(feedback(event.runId));
	const scanned = await collect(trace);
	assert.deepEqual(scanned.events, [event, feedback(event.runId)]);
	const checkpoint = position(scanned.checkpoint);
	const firstLineBytes = Buffer.byteLength(`${JSON.stringify(event)}\n`);
	assert.equal(checkpoint.offset, firstLineBytes + Buffer.byteLength(`${JSON.stringify(feedback(event.runId))}\n`));
	assert.deepEqual((await collect(trace, { filename: checkpoint.filename, offset: firstLineBytes })).events, [feedback(event.runId)]);
	await assert.rejects(collect(trace, { filename: checkpoint.filename, offset: firstLineBytes - 1 }), /checkpoint offset/i);
});

test("rotates before an append that crosses the segment size and when the UTC day changes", async (t) => {
	const { stateDir, traceDir } = await setup(t);
	let now = START;
	const first = run("a");
	const second = feedback("a");
	const maxBytes = Buffer.byteLength(`${JSON.stringify(first)}\n${JSON.stringify(second)}\n`);
	const trace = new TaskTrace(stateDir, { now: () => now, maxBytes });
	await trace.append(first);
	await trace.append(second);
	assert.equal((await readdir(traceDir)).length, 1);
	await trace.append(run("b"));
	assert.equal((await readdir(traceDir)).length, 2);
	now += 60_000;
	await trace.append(feedback("b"));
	assert.equal((await readdir(traceDir)).length, 3);
	assert.deepEqual((await collect(trace)).events, [first, second, run("b"), feedback("b")]);
});

test("retains the current segment and resumes after cleanup expires the checkpoint segment", async (t) => {
	const { stateDir, traceDir } = await setup(t);
	let now = START;
	const trace = new TaskTrace(stateDir, { now: () => now });
	await trace.append(run("expired"));
	const checkpoint = position((await collect(trace)).checkpoint);
	const unrelatedFile = path.join(traceDir, "readme.txt");
	await writeFile(unrelatedFile, "Leave this file alone");
	const unrelatedStateFile = path.join(stateDir, "unrelated.jsonl");
	await writeFile(unrelatedStateFile, "Leave this file alone");
	now += 13 * DAY;
	await trace.append(run("retained"));
	assert.equal(await trace.cleanup(), 0);
	now += DAY;
	assert.equal(await trace.cleanup(), 1);
	assert.deepEqual((await collect(trace, checkpoint)).events, [run("retained")]);
	now += 30 * DAY;
	assert.equal(await trace.cleanup(), 0);
	assert.equal((await readdir(traceDir)).length, 2);
	assert.equal(await readFile(unrelatedFile, "utf8"), "Leave this file alone");
	assert.equal(await readFile(unrelatedStateFile, "utf8"), "Leave this file alone");
});

test("ignores an unterminated tail and preserves its bytes when appending after a restart", async (t) => {
	const { stateDir, traceDir } = await setup(t);
	const trace = new TaskTrace(stateDir, { now: () => START });
	await trace.append(run("a"));
	const checkpoint = position((await collect(trace)).checkpoint);
	const file = path.join(traceDir, checkpoint.filename);
	const truncated = `${JSON.stringify(feedback("incomplete"))}`;
	await appendFile(file, truncated);
	assert.deepEqual(await collect(trace, checkpoint), { events: [], checkpoint });
	const before = await readFile(file);

	const reopened = new TaskTrace(stateDir, { now: () => START });
	await reopened.append(feedback("a"));
	assert.deepEqual(await readFile(file), before);
	assert.deepEqual((await collect(reopened, checkpoint)).events, [feedback("a")]);
	assert.deepEqual((await collect(reopened)).events, [run("a"), feedback("a")]);
});

test("ignores malformed complete lines and awaits the visitor before returning the checkpoint", async (t) => {
	const { stateDir, traceDir } = await setup(t);
	const trace = new TaskTrace(stateDir, { now: () => START });
	await trace.append(run("a"));
	const checkpoint = position((await collect(trace)).checkpoint);
	const file = path.join(traceDir, checkpoint.filename);
	await appendFile(file, 'invalid JSON\n{"type":"run","runId":"missing-payload","at":1}\n');
	await trace.append(feedback("a"));
	let visited = false;
	const incremental = position(await trace.scan(checkpoint, async (event) => {
		await Promise.resolve();
		assert.deepEqual(event, feedback("a"));
		visited = true;
	}));
	assert.equal(visited, true);
	assert.equal(incremental.offset, (await stat(file)).size);
	await assert.rejects(trace.scan(checkpoint, () => { throw new Error("visitor failed"); }), /visitor failed/);
	assert.deepEqual((await collect(trace, checkpoint)).events, [feedback("a")]);
});

test("serializes appends across instances and keeps segment order when the clock moves backwards", async (t) => {
	const { stateDir, traceDir } = await setup(t);
	let now = START;
	const trace = new TaskTrace(stateDir, { now: () => now, maxBytes: 1 });
	const secondInstance = new TaskTrace(path.join(stateDir, "."), { now: () => now, maxBytes: 1 });
	await trace.append(run("a"));
	now -= DAY;
	const events = [feedback("a"), run("b"), feedback("b")];
	await Promise.all(events.map((event, index) => (index % 2 ? trace : secondInstance).append(event)));
	assert.equal((await readdir(traceDir)).length, 4);
	assert.deepEqual((await collect(trace)).events, [run("a"), ...events]);
});

test("rejects checkpoint paths outside the trace directory", async (t) => {
	const { stateDir } = await setup(t);
	const trace = new TaskTrace(stateDir);
	await assert.rejects(trace.scan({ filename: "../unrelated.jsonl", offset: 0 }, () => {}), /checkpoint/i);
});

test("rejects a trace directory symlink and ignores symlinks among trace segments", { ...skipUnless(canSymlink, "需要 symlink 能力（Windows 无开发者模式时 EPERM）") }, async (t) => {
	const { stateDir, traceDir } = await setup(t);
	const outside = path.join(stateDir, "outside");
	await mkdir(outside);
	await symlink(outside, traceDir);
	const trace = new TaskTrace(stateDir, { now: () => START });
	await assert.rejects(trace.append(run("outside")), /trace directory/i);
	assert.deepEqual(await readdir(outside), []);
	await rm(traceDir);
	await trace.append(run("a"));
	const checkpoint = position((await collect(trace)).checkpoint);
	const file = path.join(traceDir, checkpoint.filename);
	const externalFile = path.join(outside, "external.jsonl");
	await writeFile(externalFile, `${JSON.stringify(run("outside"))}\n`);
	await rm(file);
	await symlink(externalFile, file);
	assert.deepEqual((await collect(trace)).events, []);
	await assert.rejects(trace.append(run("blocked")), { code: "EEXIST" });
	assert.equal(await readFile(externalFile, "utf8"), `${JSON.stringify(run("outside"))}\n`);
});
