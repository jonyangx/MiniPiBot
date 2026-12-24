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

/**
 * F18（BRD-048 行为微修）：start() 同名 job 覆盖时 `timers.set` 只换引用不清旧
 * interval——jobs.json 重名或 start() 二次调用即泄漏旧 timer，持续空拍触发
 * （busy 守卫防住双跑，唤醒频次照常翻倍；泄漏 timer 不在 timers 表内，stop()
 * 也清不到，进程事件循环被钉住）。修复契约：set 前清同名旧 timer。
 */
test("F18：同名 job 重复 start 必须清旧 interval（泄漏旧 timer 即持续触发）", async (t) => {
	// 缺陷的红态正是「泄漏 timer 钉住进程」——测试须能跑完并断言失败，故 net 式
	// 捕获本测试创建的全部 interval 句柄做兜底清理（形态同 job-process F28 的
	// Buffer.concat 计数探针；跑完恢复，不影响同进程其他测试）。
	const original = globalThis.setInterval;
	const handles: ReturnType<typeof setInterval>[] = [];
	globalThis.setInterval = ((...args: Parameters<typeof setInterval>) => {
		const handle = original(...args);
		handles.push(handle);
		return handle;
	}) as typeof setInterval;
	t.after(() => {
		globalThis.setInterval = original;
		for (const handle of handles) clearInterval(handle);
	});
	const prompts: string[] = [];
	const scheduler = new Scheduler(async (job) => { prompts.push(job.prompt); });
	// 第二次 start 的 interval 远大于观察窗——窗内任何触发都只能是旧 timer 泄漏。
	scheduler.start([{ name: "j", intervalMs: 15, prompt: "old" }]);
	scheduler.start([{ name: "j", intervalMs: 60_000, prompt: "new" }]);
	await sleep(150);
	scheduler.stop();
	assert.ok(!prompts.includes("old"), `旧 interval 未清（泄漏 timer 仍触发）：${JSON.stringify(prompts)}`);
	assert.ok(!prompts.includes("new"), "新 interval 未到期不得触发");
});
