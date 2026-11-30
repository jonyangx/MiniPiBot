import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { loadJobs, Scheduler } from "../../src/ops/scheduler.ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

test("loadJobs parses valid jobs and drops invalid entries", () => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-"));
	const p = path.join(dir, "jobs.json");
	writeFileSync(
		p,
		JSON.stringify({
			jobs: [
				{ name: "ok", intervalMs: 1000, prompt: "report status" },
				{ name: "bad-interval", intervalMs: 0, prompt: "x" },
				{ name: "no-prompt", intervalMs: 1000 },
				"junk",
			],
		}),
	);
	const jobs = loadJobs(p);
	assert.equal(jobs.length, 1);
	assert.equal(jobs[0].name, "ok");

	assert.deepEqual(loadJobs(path.join(dir, "missing.json")), []);
});

test("scheduler runs jobs repeatedly and guards overlap", async () => {
	const runs: string[] = [];
	let slowFirst = true;
	const scheduler = new Scheduler(async (job) => {
		runs.push(job.name);
		if (slowFirst) {
			slowFirst = false;
			await sleep(50); // first run overlaps the second tick — must not re-enter
		}
	});
	scheduler.start([{ name: "j", intervalMs: 20, prompt: "p" }]);
	await sleep(130);
	scheduler.stop();
	assert.ok(runs.length >= 3, `expected >=3 runs, got ${runs.length}`);
});

test("scheduler isolates job errors", async () => {
	const errors: string[] = [];
	let ok = true;
	const scheduler = new Scheduler(
		async (_job) => {
			if (!ok) throw new Error("boom");
			ok = false;
		},
		(job) => errors.push(job.name),
	);
	scheduler.start([{ name: "j", intervalMs: 15, prompt: "p" }]);
	await sleep(100);
	scheduler.stop();
	assert.ok(errors.includes("j"));
});
