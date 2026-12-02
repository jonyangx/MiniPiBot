/**
 * F-TA-F 终验轮兜底清单取证（§10.6 ②③⑤⑥ + TC-14 全生命周期停用重建段）。
 *
 * 真 Pi SDK 装配（真 createMcpExtension 传输 + 宿主守卫工厂，生产挂载形态复刻）：
 *   ② TC-15 HTTP 真链：受控 Streamable HTTP server（test/fixtures/mcp-http-server.mjs）——
 *      发现→声明→协议往返（tools_list）→ 断连（server 关闭）→ 重启同端口 → SDK 退避重连恢复声明；
 *   ③ TC-17 工具变更真链：受控 stdio server 工具清单控制文件（list_changed 通知）——
 *      变更后 SDK 刷新声明（被删工具模型 0 可见 = 旧 schema 失效的可观察面；守卫按名即时校验不变）；
 *   ⑤ TC-14 全生命周期·停用重建生效（OBSP-6 装配等价）：会话1（启用）→ dispose → 停用 →
 *      会话2（新 loadConfig）声明 0 mcp__——retire 重建机制本身沿 A 套件回归（router 27 例）。
 * 模型驱动 e2e 的降级等价性：SDK 管道语义（block reason 模型可见/嵌套过钩子）由
 * mcp-hook-probe H1/H2 以真 agent-loop runToolCall 实证；模型决策发起调用属 LLM 行为非宿主装配面。
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { createBotRuntime, createBotSession } from "../../src/agent/session.ts";
import { createMcpGuard } from "../../src/chat/mcp-assembly.ts";
import { ManagedInvocation } from "../../src/agent/tool-invocation.ts";
import { sharedToolCatalog } from "../../src/agent/tool-catalog.ts";
import { ToolAuditStore } from "../../src/infra/tool-audit.ts";
import { ToolResultStore } from "../../src/infra/tool-results.ts";
import { fakeConfig } from "../helpers.ts";

const STDIO_FIXTURE = fileURLToPath(new URL("../fixtures/mcp-stdio-server.mjs", import.meta.url));
const HTTP_FIXTURE = fileURLToPath(new URL("../fixtures/mcp-http-server.mjs", import.meta.url));
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function pollUntil(check: () => boolean, timeoutMs: number): Promise<boolean> {
	const deadline = Date.now() + timeoutMs;
	while (!check() && Date.now() < deadline) await sleep(150);
	return check();
}

function protocolEvents(logPath: string): Array<Record<string, unknown>> {
	if (!existsSync(logPath)) return [];
	return readFileSync(logPath, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>);
}

interface Harness {
	config: ReturnType<typeof fakeConfig>;
	session: { getActiveToolNames: () => string[]; dispose: () => Promise<void> };
	runtime: Awaited<ReturnType<typeof createBotRuntime>>;
	audit: ToolAuditStore;
	cleanup: () => Promise<void>;
}

/** 生产挂载形态（assembly.ts privileged 分支同构）：守卫工厂 + opts.mcp 接线。 */
async function mountedSession(config: ReturnType<typeof fakeConfig>, runtime: Awaited<ReturnType<typeof createBotRuntime>>) {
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
	return (await createBotSession({ config, ...runtime, mcp: { factory: guard.factory } })) as unknown as Harness["session"];
}

test("TC-15 HTTP 真链：Streamable HTTP server 发现/声明/协议往返/断连重连恢复", async () => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-taf-http-"));
	const marker = path.join(dir, "http.launched");
	const protoLog = path.join(dir, "http-protocol.jsonl");
	let serverProcess: ReturnType<typeof spawn> | undefined;
	try {
		// 随机端口：fixture listen(0)，端口写入 marker（"listening <port>"）。
		serverProcess = spawn(process.execPath, [HTTP_FIXTURE, "0", marker, protoLog]);
		const gotPort = await pollUntil(() => {
			if (!existsSync(marker)) return false;
			const lines = readFileSync(marker, "utf8").split("\n");
			return lines.length >= 2 && /^\d+$/.test(lines[1] ?? "");
		}, 5000);
		assert.ok(gotPort, "HTTP fixture 未在 5s 内就绪");
		const port = Number.parseInt(readFileSync(marker, "utf8").split("\n")[1], 10);
		const url = `http://127.0.0.1:${port}/mcp`;
		writeFileSync(
			path.join(dir, "config.json"),
			JSON.stringify({ mcp: { enabled: true, servers: { hfix: { url, toolEffects: { read_doc: "read" }, exposure: "direct" } } } }),
			{ mode: 0o600 },
		);
		const config = fakeConfig(dir);
		const runtime = await createBotRuntime(config, "test-key-no-network");
		const session = await mountedSession(config, runtime);
		try {
			// 发现→声明：HTTP 真连接（SDK Streamable HTTP 传输）。
			const declared = await pollUntil(() => session.getActiveToolNames().includes("mcp__hfix__read_doc"), 15_000);
			assert.ok(declared, `HTTP server 工具应进入声明集合（实际 mcp__*: ${JSON.stringify(session.getActiveToolNames().filter((n) => n.startsWith("mcp__")))}）`);
			// 协议往返：initialize + tools_list 由真实 HTTP 会话完成。
			const handshake = await pollUntil(() => {
				const events = protocolEvents(protoLog).map((entry) => entry.event);
				return events.includes("initialize") && events.includes("tools_list");
			}, 3000);
			assert.ok(handshake, "协议日志应含 initialize/tools_list（Streamable HTTP 真实握手）");
			// 断连：杀 fixture 进程（SDK 退避重连窗口——冻结判据不要求断连期间收撤声明，只要求重连后可用）。
			serverProcess.kill("SIGKILL");
			await new Promise((resolve) => serverProcess?.once("exit", resolve));
			// 重启同端口 → SDK 退避重连 → 工具可用（声明恢复）；旧调用不重放（tools_call 0 次）。
			serverProcess = spawn(process.execPath, [HTTP_FIXTURE, String(port), marker, protoLog]);
			const restored = await pollUntil(() => session.getActiveToolNames().includes("mcp__hfix__read_doc"), 20_000);
			assert.ok(restored, "server 重启后 SDK 退避重连应恢复声明（TC-15 断连重连）");
			assert.ok(!protocolEvents(protoLog).some((entry) => entry.event === "tools_call"), "旧调用不重放（断连重连窗口 tools_call 0 次）");
		} finally {
			await session.dispose();
		}
	} finally {
		serverProcess?.kill("SIGKILL");
		await sleep(100);
		rmSync(dir, { recursive: true, force: true });
	}
});

test("TC-17 工具变更真链：list_changed 通知 → SDK 声明刷新（被删工具模型 0 可见）", async () => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-taf-tc17-"));
	const marker = path.join(dir, "s.launched");
	const protoLog = path.join(dir, "protocol.jsonl");
	const toolsControl = path.join(dir, "tools.json");
	try {
		writeFileSync(toolsControl, JSON.stringify(["read_doc"]));
		writeFileSync(
			path.join(dir, "config.json"),
			JSON.stringify({
				mcp: { enabled: true, servers: { fix: { command: process.execPath, args: [STDIO_FIXTURE, marker, protoLog, toolsControl], toolEffects: { read_doc: "read", read_doc2: "read" }, exposure: "direct" } } },
			}),
			{ mode: 0o600 },
		);
		const config = fakeConfig(dir);
		const runtime = await createBotRuntime(config, "test-key-no-network");
		const session = await mountedSession(config, runtime);
		try {
			const declared = await pollUntil(() => session.getActiveToolNames().includes("mcp__fix__read_doc"), 12_000);
			assert.ok(declared, "初始工具清单应声明 read_doc");
			// 服务端移除工具（控制文件）→ fixture watch 发 notifications/tools/list_changed → SDK 刷新声明。
			writeFileSync(toolsControl, JSON.stringify([]));
			const withdrawn = await pollUntil(() => !session.getActiveToolNames().includes("mcp__fix__read_doc"), 10_000);
			assert.ok(
				withdrawn,
				`被删工具应从声明集合消失（模型 0 可见=旧 schema 失效的可观察面；实际 mcp__*: ${JSON.stringify(session.getActiveToolNames().filter((n) => n.startsWith("mcp__")))}）`,
			);
			// 协议日志应记录变更后的 tools_list 重拉（SDK 响应 list_changed）。
			const refreshed = await pollUntil(() => {
				const events = protocolEvents(protoLog);
				const listCalls = events.filter((entry) => entry.event === "tools_list").length;
				return listCalls >= 2;
			}, 3000);
			assert.ok(refreshed, "SDK 应响应 list_changed 重新拉取清单（tools_list ≥2 次）");
		} finally {
			await session.dispose();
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

test("TC-14 全生命周期·停用重建生效（OBSP-6 装配等价）：启用→声明→停用→新会话 0 声明 0 连接", async () => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-taf-lifecycle-"));
	const marker = path.join(dir, "s.launched");
	try {
		writeFileSync(
			path.join(dir, "config.json"),
			JSON.stringify({
				mcp: { enabled: true, servers: { fix: { command: process.execPath, args: [STDIO_FIXTURE, marker], toolEffects: { read_doc: "read" }, exposure: "direct" } } },
			}),
			{ mode: 0o600 },
		);
		const config = fakeConfig(dir);
		const runtime = await createBotRuntime(config, "test-key-no-network");
		// 会话 1：启用 → 声明（发现/调用面在位）。
		const session1 = await mountedSession(config, runtime);
		const has1 = await pollUntil(() => session1.getActiveToolNames().includes("mcp__fix__read_doc"), 12_000);
		assert.ok(has1, "启用态会话应声明工具");
		const pidBefore = readFileSync(marker, "utf8");
		await session1.dispose();
		// 停用（宿主权威配置）→ 新会话（retire 重建等价：新 loadConfig 现读）→ 0 声明、server 不再被创建。
		writeFileSync(
			path.join(dir, "config.json"),
			JSON.stringify({ mcp: { enabled: true, servers: { fix: { command: process.execPath, args: [STDIO_FIXTURE, marker], toolEffects: { read_doc: "read" }, exposure: "direct", enabled: false } } } }),
			{ mode: 0o600 },
		);
		const session2 = await mountedSession(config, runtime);
		try {
			await sleep(2500);
			const names2 = session2.getActiveToolNames().filter((name) => name.startsWith("mcp__"));
			assert.deepEqual(names2, [], `停用后新会话应 0 声明（实际：${JSON.stringify(names2)}）`);
			assert.equal(readFileSync(marker, "utf8"), pidBefore, "停用后 server 不得被重新创建（0 后端连接）");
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
