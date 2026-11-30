import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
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
