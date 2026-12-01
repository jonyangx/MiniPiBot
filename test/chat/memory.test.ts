import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { createMemoryScope, type MemoryScope } from "../../src/chat/memory.ts";
import { fakeConfig } from "../helpers.ts";

// Extraction disabled: store operations never need model access.
const runtime = {} as ModelRuntime;
async function add(mem: MemoryScope, target: string, content: string) {
	const tool = mem.tools.find((t) => t.name === "memory_add")!;
	const execute = tool.execute as unknown as (id: string, params: unknown) => Promise<unknown>;
	await execute("id", { target, content });
}

test("memory writes refresh prompt and scopes cannot see each other's data", async (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-memory-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const config = fakeConfig(dir);
	const a = await createMemoryScope(config, runtime, "bot:u:A");
	const b = await createMemoryScope(config, runtime, "bot:u:B");
	t.after(() => { a.shutdown(); b.shutdown(); });
	assert.ok(a.tools.some((tool) => tool.name === "memory_read"));
	await add(a, "memory", "private-A-only");
	assert.match(a.appendSystemPrompt.join(""), /private-A-only/);
	assert.doesNotMatch(b.appendSystemPrompt.join(""), /private-A-only/);
});

test("memory persists across scope reopening, including formerly colliding keys", async (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-memory-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const config = fakeConfig(dir);
	const first = await createMemoryScope(config, runtime, "user:a");
	await add(first, "user", "prefers-Chinese");
	first.shutdown();
	const reopened = await createMemoryScope(config, runtime, "user:a");
	const other = await createMemoryScope(config, runtime, "user_a");
	t.after(() => { reopened.shutdown(); other.shutdown(); });
	assert.match(reopened.appendSystemPrompt.join(""), /prefers-Chinese/);
	assert.doesNotMatch(other.appendSystemPrompt.join(""), /prefers-Chinese/);
});

test("pollChanged：外部改动 MEMORY.md → 刷新快照并返回 true；memory 工具写入不误报", async (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-memory-poll-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const config = fakeConfig(dir);
	const mem = await createMemoryScope(config, runtime, "bot:u:A");
	t.after(() => mem.shutdown());
	assert.equal(await mem.pollChanged(), false, "首次基线");
	await add(mem, "memory", "entry-1");
	assert.equal(await mem.pollChanged(), false, "memory_* 工具写入已刷新基线（loadFromDisk 同步）");
	// 外部手改：直接在 scope 目录写 MEMORY.md（外部编辑器场景）
	const scopeDir = path.join(dir, "memories", (await import("../../src/config/config.ts")).sanitizeId("bot:u:A"));
	writeFileSync(path.join(scopeDir, "MEMORY.md"), "- 外部手改条目\n", { flag: "a" });
	assert.equal(await mem.pollChanged(), true, "外部 mtime/size 变更");
	// pollChanged 内已 loadFromDisk：快照应含新条目
	assert.match(mem.appendSystemPrompt.join(""), /外部手改条目/);
	assert.equal(await mem.pollChanged(), false, "基线已更新");
});

test("memory 写工具写前备份 MEMORY/USER.md（轮换 .bak.1，外部手改恢复能力）", async (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-memory-bak-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const config = fakeConfig(dir);
	const mem = await createMemoryScope(config, runtime, "bot:u:B");
	t.after(() => mem.shutdown());
	const scopeDir = path.join(dir, "memories", (await import("../../src/config/config.ts")).sanitizeId("bot:u:B"));
	// 首条写入前无备份文件（首次无可备份）
	await add(mem, "memory", "first");
	// 第二条写入时：MEMORY.md 已存在（first）→ 写前备份 .bak.1=first
	await add(mem, "memory", "second");
	assert.ok(existsSync(path.join(scopeDir, "MEMORY.md.bak.1")), "写前备份已生成");
	assert.match(readFileSync(path.join(scopeDir, "MEMORY.md.bak.1"), "utf8"), /first/, "备份内容为写前旧内容");
});
