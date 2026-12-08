import assert from "node:assert/strict";
import { test } from "node:test";
import { hintForEvent, toolHint, TurnProgress } from "../../src/chat/progress.ts";
import { ICON, icon, iconForState, iconForTool, OPT, RISK, SPINNER_FRAMES, STATE } from "../../src/chat/ui.ts";

test("icon prefixes text once and keeps the original wording", () => {
	assert.equal(icon("已切换模型", "ok"), `${ICON.ok} 已切换模型`);
	assert.equal(icon(`${ICON.ok} 已切换模型`, "ok"), `${ICON.ok} 已切换模型`, "已有图标前缀不重复加");
	assert.equal(icon("完成", "info").endsWith("完成"), true);
});

test("iconForState 映射矩阵（BRD-019 R1/R3：语义对齐 Hermes 子任务 overlay）", () => {
	assert.equal(iconForState("pending"), STATE.pending);
	assert.equal(iconForState("queued"), STATE.pending);
	assert.equal(iconForState("todo"), STATE.pending);
	assert.equal(iconForState("running"), STATE.running);
	assert.equal(iconForState("in_progress"), STATE.running);
	assert.equal(iconForState("review"), STATE.running);
	assert.equal(iconForState("sending"), STATE.running);
	assert.equal(iconForState("done"), STATE.done);
	assert.equal(iconForState("delivered"), STATE.done);
	assert.equal(iconForState("failed"), STATE.failed);
	assert.equal(iconForState("error"), STATE.failed);
	assert.equal(iconForState("cancelled"), STATE.interrupted);
	assert.equal(iconForState("interrupted"), STATE.interrupted);
	assert.equal(iconForState("stopped"), STATE.interrupted);
	assert.equal(iconForState("timeout"), STATE.timeout);
	assert.equal(iconForState("unconfirmed"), STATE.timeout);
	assert.equal(iconForState("expired"), STATE.timeout);
	assert.equal(iconForState("paused"), STATE.paused);
	assert.equal(iconForState("blocked"), STATE.paused);
	assert.equal(iconForState("unknown_state"), STATE.pending, "未知状态回退 pending 不抛错");
	assert.equal(iconForState("DONE"), STATE.done, "大小写不敏感");
});

test("词典五族常量齐备（R1 准入契约：新增符号只进 ui.ts）", () => {
	assert.equal(Object.keys(RISK).length, 3);
	assert.equal(Object.keys(OPT).length, 4);
	assert.ok(SPINNER_FRAMES.length >= 8, "braille 帧序列");
	for (const frame of SPINNER_FRAMES) assert.equal(Array.from(frame).length, 1);
});

test("iconForTool maps tool names to semantic icons; unknown tools fall back", () => {
	assert.equal(iconForTool("run_whitelisted_command"), "shell");
	assert.equal(iconForTool("memory_write"), "memory");
	assert.equal(iconForTool("claude_code"), "agent");
	assert.equal(iconForTool("a2a_call"), "link");
	assert.equal(iconForTool("read_file"), "search");
	assert.equal(iconForTool("write_file"), "write");
	assert.equal(iconForTool("something_else"), "tool");
});

test("toolHint renders a readable progress line per tool kind", () => {
	assert.match(toolHint("run_whitelisted_command"), /执行命令中/);
	assert.match(toolHint("memory_read"), /记忆中/);
	assert.match(toolHint("claude_code"), /子 Agent/);
	assert.match(toolHint("a2a_call"), /远程 Agent/);
	assert.match(toolHint("grep"), /检索/);
	assert.match(toolHint("unknown_tool"), /调用工具/);
});

test("hintForEvent covers tool start, thinking and text start; other events are silent", () => {
	assert.match(hintForEvent({ type: "tool_execution_start", toolName: "memory_read" })!, /记忆中/);
	assert.match(hintForEvent({ type: "message_update", assistantMessageEvent: { type: "thinking_start" } })!, /深入思考/);
	assert.match(hintForEvent({ type: "message_update", assistantMessageEvent: { type: "text_start" } })!, /组织回答/);
	assert.equal(hintForEvent({ type: "message_end" }), undefined);
	assert.equal(hintForEvent({ type: "message_update", assistantMessageEvent: { type: "text_delta" } }), undefined);
	// BRD-019 D5：工具收束事件不进 IM 进度气泡（终端状态行经 onToolEnd 专线消费）。
	assert.equal(hintForEvent({ type: "tool_execution_end", toolName: "bash", isError: false }), undefined);
});

test("TurnProgress dedupes repeated hints and tolerates a missing sink", () => {
	const seen: string[] = [];
	const progress = new TurnProgress((h) => seen.push(h));
	progress.hint("🤔 思考中…");
	progress.hint("🤔 思考中…");
	progress.hint("🔍 检索中…");
	assert.deepEqual(seen, ["🤔 思考中…", "🔍 检索中…"]);

	const silent = new TurnProgress();
	assert.doesNotThrow(() => silent.hint("🤔 思考中…"));
});

test("首条提示延迟播报：等待期内出现更具体的状态则直接替换", async () => {
	const seen: string[] = [];
	const progress = new TurnProgress((h) => seen.push(h), { delayMs: 30 });
	progress.hint("🤔 思考中…");
	assert.deepEqual(seen, [], "延迟期内不播报（秒回轮次保持安静）");
	progress.hint("💻 执行命令中…");
	assert.deepEqual(seen, ["💻 执行命令中…"], "更具体的状态立即播报");
	await new Promise((r) => setTimeout(r, 60));
	assert.deepEqual(seen, ["💻 执行命令中…"], "被替换的首条提示不再出现");
});

test("轮次结束丢弃未发出的延迟提示（答复之后不冒出提示）", async () => {
	const seen: string[] = [];
	const progress = new TurnProgress((h) => seen.push(h), { delayMs: 30 });
	progress.hint("🤔 思考中…");
	progress.dispose();
	await new Promise((r) => setTimeout(r, 60));
	assert.deepEqual(seen, []);
});
