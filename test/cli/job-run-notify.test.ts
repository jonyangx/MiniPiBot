/**
 * F22（BRD-046）回归：`job run --notify` 的退出收口次序。
 *
 * 缺陷（审查报告 §3.4 F22）：runJobNow 在 finally 里 `process.exit(EXIT.ok)`——notify
 * 分支下函数永不返回：任务结果 summary 不输出、runTurn/push 抛出的错误被吞、CLI 恒以
 * 0 退出（调用方无法感知失败）。
 *
 * 修复契约：runJobNow 只负责收尾会话并返回结果；runJobRun 先输出结果/错误、catch 以
 * 非零码结算退出码，最后 notify 分支经 exitAfterJobNotify（drainCliOutput 排空 stdout
 * 后硬退出）收口——WeCom SDK 长连 socket 不阻塞 CLI 退出，但输出不得被截断。
 *
 * 测试形态说明：runJobNow 的正常路径要动态加载 ModelRuntime 并真实跑一轮（重依赖 +
 * 网络），进程内回归不可达；故以「结构回归（源码面钉死缺陷形态与修复次序）+ 导出缝
 * 行为单测（drain/exit 单点）」双锚定——结构断言在未修复代码上 RED，修复后 GREEN。
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { drainCliOutput, exitAfterJobNotify } from "../../src/cli/commands/config.ts";

const CONFIG_TS = path.resolve(fileURLToPath(import.meta.dirname), "../../src/cli/commands/config.ts");

/** 源码切片：从函数声明到下一顶层标记（runJobNow → 钩子分节；runJobRun → commands 表）。 */
function sourceSlice(startMarker: string, endMarker: string): string {
	const src = readFileSync(CONFIG_TS, "utf8");
	const start = src.indexOf(startMarker);
	assert.ok(start > 0, `源码定位失败：${startMarker}`);
	const end = src.indexOf(endMarker, start);
	assert.ok(end > start, `源码定位失败：${endMarker}`);
	return src.slice(start, end);
}

interface FakeWritable {
	writableNeedDrain: boolean;
	once(ev: string, fn: () => void): void;
	emit(ev: string): void;
}

function fakeWritable(needsDrain: boolean): FakeWritable {
	const listeners = new Map<string, Array<() => void>>();
	return {
		writableNeedDrain: needsDrain,
		once(ev, fn) { const l = listeners.get(ev) ?? []; l.push(fn); listeners.set(ev, l); },
		emit(ev) { for (const fn of listeners.get(ev) ?? []) fn(); },
	};
}

/* ---------------- 结构回归（未修复代码上 RED） ---------------- */

test("F22 结构回归：runJobNow 的 finally 不再 process.exit——结果与退出码归还调用方", () => {
	const body = sourceSlice("async function runJobNow", "/* ---------------- 钩子");
	assert.ok(
		!body.includes("process.exit"),
		"runJobNow 内不得出现 process.exit（缺陷形态：finally 先退 → summary 不输出/错误被吞/退出码恒 0）",
	);
	assert.ok(body.includes("await session.dispose()"), "会话收尾语义保持");
});

test("F22 结构回归：runJobRun 先输出后收口——catch 非零退出码，notify 退出走 drain 缝", () => {
	const body = sourceSlice("async function runJobRun", "export const commands");
	assert.ok(body.includes("out.error("), "错误经 out.error 输出并以非零码结算");
	const runAt = body.indexOf("await runJobNow(");
	const seamAt = body.indexOf("exitAfterJobNotify(");
	assert.ok(runAt > -1 && seamAt > runAt, "notify 硬退出收口在取得结果之后（先输出后退出）");
	// seam 定义侧：drain 在 exit 之前（防管道异步 flush 截断已打印结果）。
	const seamDef = sourceSlice("export async function exitAfterJobNotify", "\n}");
	const drainAt = seamDef.indexOf("drainCliOutput");
	const exitAt = seamDef.indexOf("exit(exitCode)");
	assert.ok(drainAt > -1 && exitAt > drainAt, "exitAfterJobNotify 必须先 drain 再 exit");
});

/* ---------------- 导出缝行为单测 ---------------- */

test("drainCliOutput：无需排空时立即返回；drain 事件到达即返回；上限兜底不悬挂", async () => {
	// 无需排空：立即返回
	const t0 = Date.now();
	await drainCliOutput([fakeWritable(false)], 50);
	assert.ok(Date.now() - t0 < 40, "无需排空应立即返回");
	// drain 事件：触发即返回（不等上限）
	const draining = fakeWritable(true);
	setImmediate(() => draining.emit("drain"));
	const t1 = Date.now();
	await drainCliOutput([draining], 5_000);
	assert.ok(Date.now() - t1 < 1_000, "drain 到达应立即返回");
	// 永不 drain：上限兜底
	const stuck = fakeWritable(true);
	const t2 = Date.now();
	await drainCliOutput([stuck], 50);
	assert.ok(Date.now() - t2 < 2_000, "上限兜底返回（管道对端不读时不悬挂）");
});

test("exitAfterJobNotify：先排空再以结算的退出码调用注入的 exit 恰一次", async () => {
	const calls: number[] = [];
	const code = await exitAfterJobNotify(3, (c) => { calls.push(c); });
	assert.equal(code, 3, "返回结算码");
	assert.deepEqual(calls, [3], "exit 恰一次且带结算码");
});
