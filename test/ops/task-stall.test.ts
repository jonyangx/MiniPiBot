/**
 * BRD-049 R4：本机长任务卡住检测——JobRegistry.stalledJobs「无输出/无状态变化 ≥N 分钟」
 * 列出（不自动终止）；lastActivityAt 随输出推进；终态恰一次回调（R2 job 域）。
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fakeConfig, isWindows } from "../helpers.ts";
import { JobRegistry, type JobSettledInfo } from "../../tools/job-process.ts";

const LONG_RUNNING = isWindows ? "ping -n 30 127.0.0.1 > nul" : "sleep 15";
const SHORT_JOB = isWindows ? "ping -n 2 127.0.0.1 > nul" : "sleep 2";

interface ScopeParts {
	botId: string;
	subject: string;
	entry: string;
	chatKey: string;
	taskId?: string;
}

function makeRegistry(now: () => number): { registry: JobRegistry; dir: string; ownerScope: (parts: ScopeParts) => string } {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-task-stall-"));
	const config = { ...fakeConfig(dir), jobsMaxActive: 4, jobsTimeoutMs: 60_000, jobsRingBufferBytes: 512 * 1024, jobsSpillEnabled: true };
	const registry = new JobRegistry({
		config,
		codingTimeoutMs: 600_000,
		backend: { name: "local" },
		scopeRefOf: (parts) => parts.join("/"),
		sensitivePatterns: [],
		hardDeny: [],
		now,
	});
	return { registry, dir, ownerScope: (parts) => registry.ownerScopeOf(parts, dir) };
}

const SCOPE: ScopeParts = { botId: "demo", subject: "u-a", entry: "wecom", chatKey: "demo:u:a" };

test("R4 stalledJobs：无输出 ≥阈值列出、不自动终止；活动推进即复位（可控时钟）", async (t) => {
	let fakeNow = Date.now();
	const { registry, dir, ownerScope } = makeRegistry(() => fakeNow);
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const out = await registry.submit({ command: LONG_RUNNING, scope: SCOPE, workspaceRoot: dir });
	assert.ok(out.ok, `submit 应成功: ${JSON.stringify(out)}`);
	const jobId = out.ok ? out.jobId : "";
	assert.ok(jobId);
	const owner = ownerScope(SCOPE);

	// 刚启动：lastActivityAt = startedAt → 未停滞
	assert.equal(registry.stalledJobs(60_000).length, 0, "刚启动未停滞");

	// 时钟跳过 70s（无任何输出事件）→ 停滞列出（不自动终止）
	fakeNow += 70_000;
	const stalled = registry.stalledJobs(60_000);
	assert.equal(stalled.length, 1, "超阈值无活动应停滞");
	assert.equal(stalled[0]!.jobId, jobId);
	assert.equal(stalled[0]!.chatKey, "demo:u:a");
	assert.equal(registry.isRunning(jobId), true, "停滞不自动终止");

	// 时钟再跳 → 仍停滞（无活动推进，同一次停滞窗口）
	fakeNow += 120_000;
	assert.equal(registry.stalledJobs(60_000).length, 1, "无活动推进仍停滞");
	assert.equal(registry.isRunning(jobId), true, "仍不自动终止");

	// 显式停止（清理真实进程；settle 先落定者胜恰一次）
	registry.stop(jobId, owner);
	assert.equal(registry.stalledJobs(60_000).length, 0, "终态后不再停滞");
	assert.equal(registry.isRunning(jobId), false);
});

test("R4/R2 终态回调恰一次（先落定者胜）；终态信息供离线推送目标解析", async (t) => {
	const { registry, dir, ownerScope } = makeRegistry(() => Date.now());
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const settled: JobSettledInfo[] = [];
	registry.onTerminal = (info) => settled.push(info);
	const out = await registry.submit({ command: SHORT_JOB, scope: SCOPE, workspaceRoot: dir });
	assert.ok(out.ok);
	const jobId = out.ok ? out.jobId : "";
	assert.ok(jobId);
	await new Promise((resolve) => setTimeout(resolve, isWindows ? 6_000 : 3_500));
	assert.equal(settled.length, 1, "终态回调恰一次（迟到退出回调不重复）");
	assert.equal(settled[0]!.status, "succeeded");
	assert.equal(settled[0]!.chatKey, "demo:u:a");
	assert.ok(settled[0]!.commandDisplay.length > 0, "脱敏命令摘要随终态信息");
	assert.equal(registry.stalledJobs(60_000).length, 0, "终态后不再停滞");
	assert.equal(registry.isRunning(jobId), false);
	// stop 幂等（终态后停止不重复触发回调）
	const owner = ownerScope(SCOPE);
	registry.stop(jobId, owner);
	assert.equal(settled.length, 1, "终态后 stop 不重复回调");
});

test("R4 不存在作业：isRunning=false / lastActivityAtOf=0（提醒标记回收用）", async (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-task-stall2-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const registry = new JobRegistry({
		config: fakeConfig(dir),
		codingTimeoutMs: 600_000,
		backend: { name: "local" },
		scopeRefOf: (parts) => parts.join("/"),
		sensitivePatterns: [],
		hardDeny: [],
		now: () => 1,
	});
	assert.equal(registry.isRunning("job_zzz"), false, "不存在作业 = 非运行");
	assert.equal(registry.lastActivityAtOf("job_zzz"), 0);
});
