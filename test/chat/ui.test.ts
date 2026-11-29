import assert from "node:assert/strict";
import { test } from "node:test";
import { hintForEvent, toolHint, TurnProgress } from "../../src/chat/progress.ts";
import { ICON, icon, iconForTool } from "../../src/chat/ui.ts";

test("icon prefixes text once and keeps the original wording", () => {
	assert.equal(icon("已切换模型", "ok"), `${ICON.ok} 已切换模型`);
	assert.equal(icon(`${ICON.ok} 已切换模型`, "ok"), `${ICON.ok} 已切换模型`, "已有图标前缀不重复加");
	assert.equal(icon("完成", "info").endsWith("完成"), true);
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
