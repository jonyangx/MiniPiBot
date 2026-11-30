/**
 * e2e: extensions 目录加载链路 —— <stateDir>/extensions/*.ts 经 additionalExtensionPaths
 * 真实装载进会话，扩展注册的工具对模型可见；目录为空/缺失时不引入任何工具。
 * （ref: 用户需求"minipibot 依赖的 extension 安装到 ~/.minipibot/extensions/ 下，启动时加载"）
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createBotRuntime, createBotSession } from "../../src/agent/session.ts";
import { fakeConfig } from "../helpers.ts";

const EXTENSION_SOURCE = `export default function (pi) {
	pi.registerTool({
		name: "e2e_extension_probe",
		label: "E2E Extension Probe",
		description: "Marks that the extensions directory was loaded.",
		parameters: { type: "object", properties: {} },
		async execute() {
			return { content: [{ type: "text", text: "extension-loaded" }] };
		},
	});
}
`;

test("e2e: extensions 目录中的扩展随会话装载，注册工具可见", async (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-ext-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	mkdirSync(path.join(dir, "test-pi-agent", "extensions"), { recursive: true });
	writeFileSync(path.join(dir, "test-pi-agent", "extensions", "probe.ts"), EXTENSION_SOURCE);

	const config = fakeConfig(dir);
	const runtime = await createBotRuntime(config, "test-key-no-network");
	const session = await createBotSession({ config, ...runtime });
	try {
		const names = session.getActiveToolNames();
		assert.ok(
			names.includes("e2e_extension_probe"),
			`扩展注册的工具应可见，实际: ${names}`,
		);
	} finally {
		await session.dispose();
	}
});

test("e2e: extensions 目录为空/缺失时不引入额外工具", async (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-ext-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	// 不创建 extensions 目录（ensureGlobalHome 会在 loadConfig 时建；此处直接构造 config）

	const config = fakeConfig(dir);
	const runtime = await createBotRuntime(config, "test-key-no-network");
	const session = await createBotSession({ config, ...runtime });
	try {
		assert.deepEqual(session.getActiveToolNames(), [], "无扩展时应无工具");
	} finally {
		await session.dispose();
	}
});

test("e2e: extensions 子目录（npm 包形态，index.ts 入口）也能装载", async (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-ext-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const pkg = path.join(dir, "test-pi-agent", "extensions", "some-package");
	mkdirSync(pkg, { recursive: true });
	writeFileSync(path.join(pkg, "index.ts"), EXTENSION_SOURCE);

	const config = fakeConfig(dir);
	const runtime = await createBotRuntime(config, "test-key-no-network");
	const session = await createBotSession({ config, ...runtime });
	try {
		assert.ok(session.getActiveToolNames().includes("e2e_extension_probe"), "子目录包的工具应可见");
	} finally {
		await session.dispose();
	}
});
