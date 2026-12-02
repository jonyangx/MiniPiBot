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
 * 修复历史：
 * - BUG-TAE-1（F-TA-E 首轮发现，HIGH）：仅挂守卫工厂、sdk.createMcpExtension 零调用——
 *   DA 修复轮 1（555f597）接通双工厂后 TC-14/TC-19 转绿（测试 1 为回归锚）。
 * - BUG-TAE-2（修复验证轮发现，MED-HIGH）：AgentSession.dispose() 不触发 session_shutdown
 *   （SDK 仅 reload/quit 路径 emit；MCP 连接只在 session_shutdown 关闭）→ dispose 后 stdio
 *   server 子进程残留（测试 4 红 = 修复验收用例；修复方向：宿主改用 SDK 公开导出
 *   AgentSessionRuntime.dispose()——abort → session_shutdown → session.dispose 正确顺序）。
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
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

test("TC-14 调用回执（协议层）+ BR-001 会话级零工厂 + agentDir 修复面（修复验证轮）", async () => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-tae-mcp2-"));
	const marker = path.join(dir, "s.launched");
	const protoLog = path.join(dir, "protocol.jsonl");
	try {
		writeFileSync(
			path.join(dir, "config.json"),
			JSON.stringify({
				mcp: {
					enabled: true,
					maxInFlight: 4,
					servers: { fix: { command: process.execPath, args: [FIXTURE, marker, protoLog], toolEffects: { read_doc: "read" }, exposure: "direct" } },
				},
			}),
			{ mode: 0o600 },
		);
		const config = fakeConfig(dir);
		const runtime = await createBotRuntime(config, "test-key-no-network");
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
			// server 进程创建 + direct 声明（BUG-TAE-1 回归锚）。
			const deadline = Date.now() + 12_000;
			while (!existsSync(marker) && Date.now() < deadline) await sleep(200);
			assert.ok(existsSync(marker), "server 进程未被创建（BUG-TAE-1 回归）");
			assert.ok(session.getActiveToolNames().includes("mcp__fix__read_doc"), "声明集合应含 mcp__fix__read_doc");
			// 协议往返：SDK ↔ 夹具真实 initialize/tools_list（声明即来自 server 真实清单）。
			const hasEvent = (event: string) => existsSync(protoLog) && readFileSync(protoLog, "utf8").includes(`"event":"${event}"`);
			const protoDeadline = Date.now() + 3000;
			while ((!hasEvent("initialize") || !hasEvent("tools_list")) && Date.now() < protoDeadline) await sleep(100);
			assert.ok(hasEvent("initialize"), "协议日志应含 initialize（SDK ↔ server 真实握手）");
			assert.ok(hasEvent("tools_list"), "协议日志应含 tools_list（工具发现来自 server 真实清单）");
			// 修复引入面（555f597）：挂载前 mkdir agentDir（SDK MCP 扩展缺省写 mcp.log/mcp-auth.json 到该目录）。
			assert.ok(existsSync(config.agentDir) && statSync(config.agentDir).isDirectory(), "agentDir 应在位（mkdir 兜底；SDK 装配亦可能创建）");
		} finally {
			await session.dispose();
		}
		// BR-001 会话级：同一 mcp 配置、未传 opts.mcp → 零工厂零连接（server 不再被创建，标记 pid 不变）。
		const before = readFileSync(marker, "utf8");
		const runtime2 = await createBotRuntime(config, "test-key-no-network");
		const session2 = (await createBotSession({ config, ...runtime2 })) as unknown as { dispose: () => Promise<void> };
		try {
			await sleep(2500);
			assert.equal(readFileSync(marker, "utf8"), before, "未传 opts.mcp 时 server 不得被创建/重启（BR-001 零工厂零连接）");
		} finally {
			await session2.dispose();
		}
	} finally {
		if (existsSync(marker)) {
			try {
				process.kill(Number.parseInt(readFileSync(marker, "utf8"), 10), "SIGKILL");
			} catch {
				/* 已退出 */
			}
		}
		rmSync(dir, { recursive: true, force: true });
	}
});

test("TC-14 dispose 零残留：session.dispose 后 stdio server 子进程应终止（BUG-TAE-2 修复验收）", async () => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-tae-mcp3-"));
	const marker = path.join(dir, "s.launched");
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
			const deadline = Date.now() + 12_000;
			while (!existsSync(marker) && Date.now() < deadline) await sleep(200);
			assert.ok(existsSync(marker), "server 进程未被创建（前置）");
		} finally {
			await session.dispose();
		}
		// 冻结判据（FR-5「关闭时子进程与连接回收（0 残留）」/NFR-4）：dispose 后 server 子进程应已终止。
		// 根因：AgentSession.dispose() 不 emit session_shutdown（SDK 仅 reload/quit 路径），
		// MCP 连接只在 session_shutdown 关闭 → 宿主 TTL 回收/retire 每次泄漏 server 进程。
		const pid = Number.parseInt(readFileSync(marker, "utf8"), 10);
		let alive = true;
		try {
			process.kill(pid, 0);
		} catch {
			alive = false;
		}
		assert.ok(!alive, `dispose 后 server 子进程应已终止（pid=${pid} 仍存活——BUG-TAE-2 回归：dispose 应触发 session_shutdown 链）`);
	} finally {
		if (existsSync(marker)) {
			try {
				process.kill(Number.parseInt(readFileSync(marker, "utf8"), 10), "SIGKILL");
			} catch {
				/* 已退出 */
			}
		}
		rmSync(dir, { recursive: true, force: true });
	}
});

test("dispose 幂等：重复 dispose 不抛错、runtime 链恰一次、server 进程终止（BUG-TAE-2 收尾）", async () => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-tae-mcp4-"));
	const marker = path.join(dir, "s.launched");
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
			const deadline = Date.now() + 12_000;
			while (!existsSync(marker) && Date.now() < deadline) await sleep(200);
			assert.ok(existsSync(marker), "server 进程未被创建（前置）");
		} finally {
			// 重复 dispose 场景（消费点语义：router clearAll / 兜底 finally 双路径）：
			// 第一次 → runtime 链（abort→session_shutdown→session.dispose）；第二次 → baseDispose 幂等。
			await session.dispose();
			await assert.doesNotReject(() => session.dispose());
		}
		const pid = Number.parseInt(readFileSync(marker, "utf8"), 10);
		let alive = true;
		try {
			process.kill(pid, 0);
		} catch {
			alive = false;
		}
		assert.ok(!alive, `重复 dispose 后 server 子进程应已终止（pid=${pid}）`);
	} finally {
		if (existsSync(marker)) {
			try {
				process.kill(Number.parseInt(readFileSync(marker, "utf8"), 10), "SIGKILL");
			} catch {
				/* 已退出 */
			}
		}
		rmSync(dir, { recursive: true, force: true });
	}
});
