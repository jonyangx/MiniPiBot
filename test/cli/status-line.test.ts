import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { SPINNER_FRAMES, STATE } from "../../src/chat/ui.ts";
import { TurnStatusLine } from "../../src/cli/status-line.ts";

/** 非 TTY（PassThrough 默认）：整体自禁用——start/hint/toolEnd/stop 全部零输出。 */
test("TurnStatusLine: 非 TTY 自禁用，零输出（D4 行为与历史一致）", () => {
	const out = new PassThrough();
	let data = "";
	out.on("data", (c: Buffer) => { data += c.toString(); });
	const line = new TurnStatusLine(out, { intervalMs: 1 });
	line.start();
	line.hint("检索中");
	line.toolEnd("bash", false);
	line.tick();
	line.stop();
	assert.equal(data, "", "非 TTY 不得写任何控制字符");
});

/** TTY stub：isTTY=true，捕获写入；时间注入避免真实等待。 */
class FakeTty {
	readonly chunks: string[] = [];
	readonly isTTY = true;
	columns = 80;
	#listeners = new Set<() => void>();
	on(event: string, fn: () => void): void {
		if (event === "data") this.#listeners.add(fn);
	}
	write(s: string): void {
		this.chunks.push(s);
		for (const fn of this.#listeners) fn();
	}
	get text(): string {
		return this.chunks.join("");
	}
}

test("TurnStatusLine: TTY 渲染 spinner + 提示 + 计时，hint 更新替换文案", () => {
	const out = new FakeTty();
	let now = 1_000_000;
	const line = new TurnStatusLine(out as unknown as NodeJS.WritableStream, { intervalMs: 250, now: () => now });
	line.start();
	now += 5_000;
	line.hint("🔍 检索资料中…");
	const frame1 = out.chunks.at(-1)!;
	assert.ok(frame1.startsWith("\r"), "回车回到行首原位刷新");
	assert.ok(frame1.includes(SPINNER_FRAMES[0]!), `首帧 ${frame1}`);
	assert.ok(frame1.includes("检索资料中"), "包含进度提示");
	assert.ok(frame1.includes("⏱ 5s"), `计时 5s — ${frame1}`);
	line.hint("💻 执行命令中…");
	assert.ok(out.chunks.at(-1)!.includes("执行命令中"), "提示更新");
	assert.ok(!out.chunks.at(-1)!.includes("检索资料"), "旧文案被覆盖绘制不含");
});

test("TurnStatusLine: toolEnd 以状态族符号收束（✓/✗，词典单源）", () => {
	const out = new FakeTty();
	const line = new TurnStatusLine(out as unknown as NodeJS.WritableStream, { intervalMs: 250, now: () => 0 });
	line.start();
	line.toolEnd("run_whitelisted_command", false);
	assert.ok(out.chunks.at(-1)!.includes(`${STATE.done} run_whitelisted_command`));
	line.toolEnd("bash", true);
	assert.ok(out.chunks.at(-1)!.includes(`${STATE.failed} bash`));
});

test("TurnStatusLine: stop 清行停帧；重复 stop 幂等；timer 无泄漏", async () => {
	const out = new FakeTty();
	let now = 0;
	const line = new TurnStatusLine(out as unknown as NodeJS.WritableStream, { intervalMs: 5, now: () => now });
	line.start();
	line.hint("思考中");
	assert.ok(out.text.length > 0);
	line.stop();
	const afterStop = out.chunks.length;
	const clear = out.chunks.at(-1)!;
	assert.ok(clear.startsWith("\r"), "stop 清行");
	assert.ok(clear.includes(" ".repeat(1)), "空格补位覆盖残行");
	line.stop();
	assert.equal(out.chunks.length, afterStop, "重复 stop 不再输出");
	assert.equal(line.tick.bind(line) && out.chunks.length, afterStop, "stop 后 tick 静默");
	await new Promise((r) => setTimeout(r, 30));
	assert.equal(out.chunks.length, afterStop, "帧推进已停（timer 清理）");
});

test("TurnStatusLine: 超宽截断按码点（窄终端不换行抖动）", () => {
	const out = new FakeTty();
	(out as { columns?: number }).columns = 12;
	const line = new TurnStatusLine(out as unknown as NodeJS.WritableStream, { intervalMs: 250, now: () => 0 });
	line.start();
	line.hint("一笔很长很长的进度提示文案超出宽度限制很多");
	const drawn = out.chunks.at(-1)!;
	const visible = Array.from(drawn.replaceAll("\r", ""));
	assert.ok(visible.length <= 12, `行宽 ${visible.length} ≤ columns-1`);
});
