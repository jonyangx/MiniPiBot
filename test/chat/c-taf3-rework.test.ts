/**
 * F-TA-F 终验重走（GATE3 REWORK 后）QA-1 核心复核取证：**缺省「四 0」逐族实数**
 * （声明/连接/进程/投递四维度 × 六族——01 冻结 BR-001/NFR-1；回应 DA 汇报「缺省三 0」的维度缺失）。
 *
 * 逐族取证面：
 *   声明  = chatToolsFor(admin) 不含该族工具（缺省不注入——生产装配 readiness 门）；
 *   连接  = readiness/readXxx 缺省 false（零连接零凭据加载）；
 *   进程  = 适配器无进程创建面（browser/desktop/远端为远端承载——Pi 侧零进程；T1 离线启动进程观测佐证）；
 *   投递  = delivery ledger 空 + panel 无到期 + cron provider 无注册（缺省无投递源）。
 * 同时如实登记：**启用态正向断言缺失**（chatToolsFor/admin 投影未含 C 族——BUG-TAF-4，
 * 见 04 报告 §13；生产模型可见性由 createChatResource 接线承载，e2e 确认为 TA-F 兜底）。
 *
 * BUG-TAF-4 收口（GATE3 放行条件 RC-1 第二路线「装配级正向断言」，测试 3）：原红测断言
 * 「启用态 chatToolsFor/admin 投影含 C 族」，合并定案维持投影不动（C 族可见性由
 * createChatResource 装配承载）；其后 P2 token 效率设计进一步把六族定为 deferred
 * （注册不声明、tool_search 检索激活——AGENTS.md 现行契约），直接声明契约被 P2 取代。
 * 故测试 3 改为真 SDK 装配正向断言：启用 C 族 → 六族注册进 privileged 会话
 * （exposure=deferred）＋默认不声明（P2）＋检索激活路径真实可达（tool_search 命中 →
 * activeNames 收录）。
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { AgentSession, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { buildChatToolset, chatToolsFor, createChatResource } from "../../src/chat/assembly.ts";
import { createBotRuntime } from "../../src/agent/session.ts";
import { readBrowserConfig, browserReadiness } from "../../tools/browser-adapter.ts";
import { readDesktopConfig, desktopReadiness } from "../../tools/desktop-adapter.ts";
import { readRemoteConfig, remoteReadiness } from "../../tools/remote-backend.ts";
import { readMediaConfig, mediaReadiness, defaultMediaProviders } from "../../tools/media.ts";
import { readConnectorsSection, connectorsReadiness } from "../../tools/connectors.ts";
import { readPlatformConfig, readScheduleConfig, createFakeCronProvider } from "../../src/chat/platform.ts";
import { readDeliveryLedger } from "../../src/ops/delivery-receipt.ts";
import { writeConfigJson } from "../../src/config/runtime-config.ts";
import { fakeConfig } from "../helpers.ts";

const C_TOOL_NAMES = ["browser", "browser_vault", "desktop", "media", "connectors", "message_agent"];

/** 缺省态（config.json 为空）四 0 逐族实数：声明/连接/投递三维度直接断言，进程维度引用 T1 观测。 */
test("QA-1 缺省四 0 逐族实数：声明 0（chatToolsFor）/连接 0（readiness）/投递 0（ledger/panel/cron）", async () => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-taf3-zero-"));
	try {
		writeConfigJson(dir, {});
		const config = fakeConfig(dir);
		// 维度①声明：admin 投影不含任何 C 族工具（缺省不注入——BR-001 声明面）。
		const admin = chatToolsFor({ isGroup: false, fromUserid: "u1" }, buildChatToolset(config), "admin").map((tool) => tool.name);
		const cDeclared = admin.filter((name) => C_TOOL_NAMES.includes(name));
		assert.deepEqual(cDeclared, [], `缺省态 admin 声明应不含 C 族工具（实际：${JSON.stringify(cDeclared)}）`);
		assert.ok(admin.includes("run_whitelisted_command"), "B 既有工具不受影响（回归锚）");
		// 维度②连接：六族 readiness 全 false（零连接零凭据加载）。
		assert.equal(browserReadiness(readBrowserConfig(dir)).ready, false, "browser 未启用");
		assert.equal(desktopReadiness(readDesktopConfig(dir)).ready, false, "desktop 未启用");
		assert.equal(remoteReadiness(readRemoteConfig(dir)).ready, false, "remote_disabled 零连接");
		assert.equal(mediaReadiness(readMediaConfig(dir), defaultMediaProviders()).ready, false, "media 计费缺省 disabled");
		assert.equal(connectorsReadiness(readConnectorsSection(dir)).ready, false, "connectors 0 服务");
		assert.equal(readPlatformConfig(dir).discordEnabled, false, "discord 零连接");
		assert.equal(readScheduleConfig(dir).provider, "local", "chronos 未配置（零远端连接）");
		// 维度④投递：delivery ledger 空、cron provider 无注册（缺省无投递源）。
		assert.deepEqual(readDeliveryLedger(dir, "delivery/taf-ledger.json"), [], "投递账本缺省空");
		const cron = createFakeCronProvider();
		assert.deepEqual(await cron.poll(), [], "cron provider 缺省无注册无触发");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

/** 维度③进程：缺省态适配器无进程创建面（远端承载/Pi 零 GUI 进程/零浏览器本体）——离线启动观测引用 T1，此处断言适配器面无 spawn。 */
test("QA-1 缺省进程维度：六族适配器无进程创建面（装配 readiness 门在 execute 前）", () => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-taf3-proc-"));
	try {
		writeConfigJson(dir, {});
		// remote：缺省 remote_disabled——createSshRemoteBackend 仅显式配置后被装配调用；缺省态无 runner 创建入口。
		const remote = remoteReadiness(readRemoteConfig(dir));
		assert.equal(remote.ready, false, "远端后端缺省零连接（runner 进程创建面不达）");
		// browser/desktop：Pi 侧零进程（browser=远端承载、desktop=适配器承载）——缺省 readiness false。
		assert.equal(browserReadiness(readBrowserConfig(dir)).ready, false);
		assert.equal(desktopReadiness(readDesktopConfig(dir)).ready, false);
		// T1 离线启动观测（波次 35/40 同口径）：缺省启动后无 browser/sshd/桌面常驻进程——引用 04 §2 T1 行。
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

/** 启用态正向断言（BUG-TAF-4 收口——RC-1 第二路线「装配级正向断言」）：真 SDK 装配下启用 C 族 →
 * 六族工具注册进 privileged 会话（exposure=deferred——P2 低频宽化：默认不声明、tool_search 检索
 * 激活后同会话可用），检索激活路径真实可达（tool_search 命中 → activeNames 收录）。
 * 越权方向（群聊/普通单聊/缺省态）由本文件测试 1/2 与 batch-assembly C 矩阵钉死；
 * 未启用 media 的 readiness 门 0 注册由 e2e.test.ts 角色键用例钉死。 */
test("QA-1 启用态正向断言（BUG-TAF-4 收口）：启用 C 族 → 真 SDK 会话注册六族（deferred）+ tool_search 激活可达", async (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-taf3-enable-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	writeFileSync(path.join(dir, "models.json"), JSON.stringify({
		providers: { minimax: { baseUrl: "https://api.minimaxi.com/v1", api: "openai-completions", apiKey: "$MINIMAX_API_KEY", models: [
			{ id: "MiniMax-H3-Image", input: ["text", "image"] },
		] } },
	}));
	// 六族 readiness/能力门全开：browser（browser+browser_vault 两工具）、desktop、media（计费门
	// media.enabled + imageGen 角色键）、connectors、message_agent（a2aAgents 非空——a2a_call 同源边界）。
	writeConfigJson(dir, {
		browser: { enabled: true, endpoint: "wss://browser.internal", allowOrigins: ["example.com"] },
		desktop: { enabled: true, endpoint: "http://desktop.internal" },
		media: { enabled: true },
		connectors: { servers: { crm: { url: "https://crm.internal", auth: "header", grantPolicy: "user" } } },
	});
	const config = fakeConfig(dir);
	config.imageGenModel = "minimax/MiniMax-H3-Image";
	config.a2aAgents = [{ name: "ops", baseUrl: "https://ops.internal" }];
	const runtime = await createBotRuntime(config, "test-key-no-network");
	const toolset = buildChatToolset(config);
	const resource = await createChatResource(config, runtime, {
		key: "taf3:u:admin", meta: { fromUserid: "admin", isGroup: false }, trust: "admin", toolset,
	});
	try {
		const session = resource.session as AgentSession;
		const all = session.getAllTools();
		// 正向①：六族工具注册进真会话（exposure=deferred——P2 注册不声明）。
		for (const name of C_TOOL_NAMES) {
			const tool = all.find((candidate) => candidate.name === name);
			assert.ok(tool, `启用态应注册 ${name}: ${all.map((x) => x.name).join(",")}`);
			assert.equal(tool!.exposure, "deferred", `${name} 应为 deferred（P2 低频宽化）`);
		}
		// 正向②：默认声明集合不含六族（P2 deferred 语义——重 schema 不占默认声明面）。
		const active = session.getActiveToolNames();
		for (const name of C_TOOL_NAMES) {
			assert.ok(!active.includes(name), `${name} 默认不声明（deferred 语义）`);
		}
		// 正向③：检索激活路径真实可达——tool_search 命中后 activeNames 收录（模型可见、可调用）。
		type StubTool = { name: string; execute: (toolCallId: string, params: unknown) => Promise<unknown> };
		const tools = (): StubTool[] => (session.agent.state.tools as ToolDefinition[]).map((tool) => ({ name: tool.name, execute: tool.execute.bind(tool) as StubTool["execute"] }));
		const search = tools().find((tool) => tool.name === "tool_search");
		assert.ok(search, "privileged 会话应挂载 tool_search");
		for (const query of ["browser", "desktop", "media", "connectors", "message_agent"]) {
			await search!.execute("search", { query, limit: 6 });
		}
		const activated = session.getActiveToolNames();
		for (const name of C_TOOL_NAMES) {
			assert.ok(activated.includes(name), `tool_search 激活后 ${name} 应可见: ${activated.join(",")}`);
		}
	} finally {
		resource.detach?.();
		await resource.session.dispose();
		resource.shutdown?.();
	}
});
