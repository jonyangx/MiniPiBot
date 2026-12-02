/**
 * TC-14 / TC-43 / TC-19 真装配证据探针（F-TA-E 夹具证据；A 批 tool-discovery-tae 同例）。
 *
 * 生产挂载形态复刻（src/chat/assembly.ts privileged 分支 + session.ts opts.mcp 接线）：
 * createMcpGuard 工厂经 createBotSession(mcp:{factory}) 挂载、bindExtensions 触发 session_start。
 * 受控 stdio MCP server 夹具（test/fixtures/mcp-stdio-server.mjs）：启动即写标记文件。
 *
 * 断言真装配的三个可观察事实（02 §4.5 挂载门：[sdk.createMcpExtension(loadConfig), guard] 双工厂）：
 *   A. server 子进程被创建（标记文件存在）——SDK MCP 扩展独占传输生命周期；
 *   B. direct 曝光工具进入会话声明集合（mcp__fix__read_doc ∈ getActiveToolNames）；
 *   C. 配置单源：全局/项目 mcp.json 夹具 0 读取（buildLoadedMcpConfig 只看 config.json）。
 *
 * ⚠ BUG-TAE-1（F-TA-E 发现）：当前交付仅挂载守卫工厂，sdk.createMcpExtension 全仓零调用——
 * 传输层缺失 → A/B 断言红（本测试即 DA 修复轮验收用例：修复后须转绿）。C 与传输无关，独立成立。
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { createBotRuntime, createBotSession } from "../../src/agent/session.ts";
import { createMcpGuard, buildLoadedMcpConfig } from "../../src/chat/mcp-assembly.ts";
import { ManagedInvocation } from "../../src/agent/tool-invocation.ts";
import { sharedToolCatalog } from "../../src/agent/tool-catalog.ts";
import { ToolAuditStore } from "../../src/infra/tool-audit.ts";
import { ToolResultStore } from "../../src/infra/tool-results.ts";
import { fakeConfig } from "../helpers.ts";

const FIXTURE = fileURLToPath(new URL("../fixtures/mcp-stdio-server.mjs", import.meta.url));
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test("TC-14 真装配：生产挂载路径 + 受控 stdio server——连接/声明全链（BUG-TAE-1 修复验收）", async () => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-tae-mcp-"));
	const marker = path.join(dir, "server.launched");
	try {
		writeFileSync(
			path.join(dir, "config.json"),
			JSON.stringify({
				mcp: {
					enabled: true,
					maxInFlight: 4,
					servers: { fix: { command: process.execPath, args: [FIXTURE, marker], toolEffects: { read_doc: "read" }, exposure: "direct" } },
				},
			}),
			{ mode: 0o600 },
		);
		const config = fakeConfig(dir);
		const runtime = await createBotRuntime(config, "test-key-no-network");
		// 生产挂载形态（assembly.ts privileged && mcp.enabled 分支）：
		const invocation = new ManagedInvocation({
			config: { stateDir: config.stateDir },
			audit: new ToolAuditStore({ stateDir: config.stateDir }),
			results: new ToolResultStore({ stateDir: config.stateDir }),
			authorize: () => ({ ok: true }),
			execute: async () => ({ text: "" }),
		});
		const guard = createMcpGuard({
			stateDir: config.stateDir,
			scope: { botId: "demo", subject: "u-admin", entry: "wecom", chatKey: "demo:u:admin" },
			invocation,
			catalog: sharedToolCatalog(),
			maxInFlight: config.mcpMaxInFlight,
		});
		const session = (await createBotSession({ config, ...runtime, mcp: { factory: guard.factory } })) as unknown as {
			getActiveToolNames: () => string[];
			dispose: () => Promise<void>;
		};
		try {
			// A. SDK MCP 扩展独占传输：startupWait 窗口（NFR-2 缺省 10s）内 server 进程应被创建。
			const deadline = Date.now() + 12_000;
			while (!existsSync(marker) && Date.now() < deadline) await sleep(200);
			assert.ok(
				existsSync(marker),
				"受控 stdio server 进程未被创建（标记文件缺失）——挂载链中无 sdk.createMcpExtension（BUG-TAE-1 复现：02 §4.5 挂载门要求 [sdk.createMcpExtension({loadConfig}), guard] 双工厂，实际仅挂守卫工厂）",
			);
			// B. direct 曝光工具应进入会话声明集合（模型可见）。
			const declared = session.getActiveToolNames();
			assert.ok(
				declared.includes("mcp__fix__read_doc"),
				`会话声明集合不含 mcp__ 工具（实际：${JSON.stringify(declared.filter((name) => name.startsWith("mcp__")))}）——SDK MCP 扩展未挂载，模型 0 可见 0 可调（BUG-TAE-1）`,
			);
		} finally {
			await session.dispose();
		}
	} finally {
		// 防泄漏：若 server 曾被创建（修复后），kill 标记 pid。
		if (existsSync(marker)) {
			try {
				process.kill(Number.parseInt(await import("node:fs").then((fs) => fs.readFileSync(marker, "utf8")), 10), "SIGKILL");
			} catch {
				/* 已退出 */
			}
		}
		rmSync(dir, { recursive: true, force: true });
	}
});

test("TC-19 配置单源：全局/项目 mcp.json 夹具 0 读取（只看 config.json mcp.servers）", () => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-tae-mcpsrc-"));
	try {
		writeFileSync(
			path.join(dir, "config.json"),
			JSON.stringify({ mcp: { enabled: true, servers: { own: { command: "node", args: ["own.js"], toolEffects: { t: "read" } } } } }),
			{ mode: 0o600 },
		);
		// 两处 SDK 缺省回退面（agent 目录 / trusted project）放 canary server——宿主 loadConfig 单源必须 0 读取。
		mkdirSync(path.join(dir, ".pi"), { recursive: true });
		mkdirSync(path.join(dir, "project-face", ".pi"), { recursive: true });
		writeFileSync(path.join(dir, ".pi", "mcp.json"), JSON.stringify({ mcpServers: { canaryAgentDir: { command: "x" } } }), { mode: 0o600 });
		writeFileSync(path.join(dir, "project-face", ".pi", "mcp.json"), JSON.stringify({ mcpServers: { canaryProject: { command: "x" } } }), { mode: 0o600 });
		const section = buildLoadedMcpConfig(dir);
		const names = section.servers.map((server) => server.name);
		assert.deepEqual(names, ["own"], `只应含 config.json 声明的 server（实际：${JSON.stringify(names)}）`);
		assert.ok(!names.some((name) => name.startsWith("canary")), "agent 目录/项目 mcp.json canary 0 加载（TC-19）");
		assert.equal(section.errors.length, 0);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
