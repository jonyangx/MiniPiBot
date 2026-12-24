/**
 * F35（BRD-048）：workspaces.json 原子写回归——裸 writeFileSync 直写在中断时
 * 留截断 JSON 且破坏既有登记；改走项目原子写单点（writeJsonAtomic）后，
 * 写入失败/中断必须保留原文件（tmp + rename 提交语义）。
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { readWorkspaces, workspaceAdd } from "../../src/cli/commands/config.ts";
import { fakeConfig } from "../helpers.ts";

function fixture(t: TestContext): { root: string; config: ReturnType<typeof fakeConfig> } {
	const root = mkdtempSync(path.join(tmpdir(), "mpb-cli-f35-"));
	t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
	const stateDir = path.join(root, "state");
	mkdirSync(stateDir, { recursive: true, mode: 0o700 });
	return { root, config: fakeConfig(stateDir) };
}

test("F35（BRD-048）：workspaces.json 原子写——写盘中断不破坏既有登记、不留截断 JSON", (t) => {
	const { root, config } = fixture(t);
	const wsDir = mkdtempSync(path.join(tmpdir(), "mpb-ws-target-"));
	t.after(() => rmSync(wsDir, { recursive: true, force: true }));
	const wsFile = path.join(config.stateDir, "workspaces.json");
	// 预置既有登记（keep 指向不存在路径——workspaceAdd 的嵌套校验对不可 realpath 条目跳过）。
	writeFileSync(wsFile, `${JSON.stringify({ workspaces: { keep: "/opt/keep" } }, null, "\t")}\n`, { mode: 0o600 });

	const realWrite = writeFileSync.bind(fs);
	// 注入写盘中断：直写 workspaces.json 时先落半截 JSON 再崩溃（模拟断电/磁盘满）。
	t.mock.method(fs, "writeFileSync", (p: fs.PathOrFileDescriptor, data: string | NodeJS.ArrayBufferView, options?: fs.WriteFileOptions | BufferEncoding) => {
		if (String(p) === wsFile) {
			realWrite(wsFile, '{ "workspaces": { "kee', { mode: 0o600 });
			throw new Error("simulated crash mid-write（F35 原子写回归注入）");
		}
		return realWrite(p, data, options);
	});

	// 写盘中断下：登记要么完整写入要么不写入——绝不留下截断 JSON。
	try {
		workspaceAdd(config, "alpha", wsDir);
	} catch { /* 中断允许以错误呈现，但不得破坏既有状态 */ }

	// 业务断言 1：文件必须是合法 JSON（截断残留 = 缺陷）。
	const raw = fs.readFileSync(wsFile, "utf8");
	let parsed: unknown;
	assert.doesNotThrow(() => { parsed = JSON.parse(raw); }, "workspaces.json 不得残留截断 JSON");
	// 业务断言 2：既有登记 keep 不得丢失；新登记要么缺席要么完整。
	const after = readWorkspaces(config.stateDir);
	assert.equal(after.keep, "/opt/keep", "既有登记不得被中断写破坏");
	if (parsed !== undefined && typeof parsed === "object" && parsed !== null && "workspaces" in parsed) {
		const entries = (parsed as { workspaces?: Record<string, string> }).workspaces ?? {};
		assert.equal(entries.keep, "/opt/keep");
	}
	assert.ok(root.length > 0);
});
