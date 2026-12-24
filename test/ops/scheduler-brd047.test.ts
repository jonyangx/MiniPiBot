import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { loadJobs } from "../../src/ops/scheduler.ts";

/**
 * BRD-047 F16：jobs.json 解析失败被空吞（`catch { return []; }`）——一个 JSON 语法错误
 * 即静默禁用全部定时任务，运营者只看到「任务再不触发」，日志零痕迹（评审 F16：与
 * config.json 的 fail-closed 校验风格不一致）。修复方向（fail-open 保可用语义不变）：
 * 解析/读取失败补 log.warn 让失效可见；缺文件（尚未配置任何任务）仍是常态静默。
 */

function captureConsoleWarn(): { warnings: string[]; restore: () => void } {
	const warnings: string[] = [];
	const original = console.warn;
	console.warn = (...args: unknown[]) => { warnings.push(args.map(String).join(" ")); };
	return { warnings, restore: () => { console.warn = original; } };
}

test("F16：jobs.json 解析失败必须留 warn 日志（fail-open 空表语义保持）", () => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-sched-f16-"));
	const p = path.join(dir, "jobs.json");
	writeFileSync(p, "{broken json");
	const { warnings, restore } = captureConsoleWarn();
	try {
		assert.deepEqual(loadJobs(p), [], "fail-open：解析失败仍返回空表（可用性不变，只要求失效可见）");
	} finally {
		restore();
	}
	assert.ok(
		warnings.some((w) => w.includes("[scheduler]")),
		`解析失败零日志（评审 F16：全部 cron 静默失效零痕迹）；实际捕获：${JSON.stringify(warnings)}`,
	);
});

test("F16：jobs 文件缺失（尚未配置任务）保持静默——常态路径零噪音", () => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-sched-f16-miss-"));
	const { warnings, restore } = captureConsoleWarn();
	try {
		assert.deepEqual(loadJobs(path.join(dir, "missing.json")), []);
	} finally {
		restore();
	}
	assert.equal(warnings.length, 0, "缺文件不告警（未配置任务是常态，不是故障）");
});
