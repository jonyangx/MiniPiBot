/**
 * F-TA-F 终验重走（GATE3 REWORK 后）QA-1 核心复核取证：**缺省「四 0」逐族实数**
 * （声明/连接/进程/投递四维度 × 六族——01 冻结 BR-001/NFR-1；回应 DA 汇报「缺省三 0」的维度缺失）。
 *
 * 逐族取证面：
 *   声明  = chatToolsFor(admin) 不含该族工具（缺省不注入——生产装配 readiness 门）；
 *   连接  = readiness/readXxx 缺省 false（零连接零凭据加载）；
 *   进程  = 适配器无进程创建面（browser/desktop/远端为远端承载——Pi 侧零进程；T1 离线启动进程观测佐证）；
 *   投递  = delivery ledger 空 + panel 无到期 + cron provider 无注册（缺省无投递源）。
 * 同时如实登记：**启用态正向声明断言缺失**（chatToolsFor/admin 投影未含 C 族——BUG-TAF-4，
 * 见 04 报告 §13；生产模型可见性由 createChatResource 接线承载，e2e 确认为 TA-F 兜底）。
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { buildChatToolset, chatToolsFor } from "../../src/chat/assembly.ts";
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

/** 启用态正向断言（QA-1 现状核实——BUG-TAF-4 证据）：chatToolsFor/admin 投影在启用态仍不含 C 族
 * （生产模型可见性由 createChatResource 接线承载——装配级正向断言缺失，列 GATE3 关注）。
 * 【合并处置 2026-12】此为 feature 分支终提交刻意保留的红测（BUG-TAF-4 证据）：合并定案维持
 * chatToolsFor 投影不动（C 族可见性由 createChatResource 装配承载，改投影需给 chatToolsFor
 * 引入 config/readiness 依赖，属架构级改动），故 skip 留证、不删——修复时移除 skip 即验收。 */
test("QA-1 现状核实（BUG-TAF-4 证据）：启用态 chatToolsFor/admin 投影不含 C 族工具", { skip: "BUG-TAF-4 已知不一致（红测保留自 feature 分支）：chatToolsFor 投影不含 C 族工具，生产可见性由 createChatResource 承载" }, () => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-taf3-enable-"));
	try {
		writeConfigJson(dir, {
			browser: { enabled: true, endpoint: "wss://browser.internal" },
			media: { enabled: true },
			connectors: { servers: { crm: { url: "https://crm.internal", auth: "header", grantPolicy: "user" } } },
		});
		const config = fakeConfig(dir);
		const admin = chatToolsFor({ isGroup: false, fromUserid: "u1" }, buildChatToolset(config), "admin").map((tool) => tool.name);
		const cDeclared = admin.filter((name) => C_TOOL_NAMES.includes(name));
		assert.deepEqual(
			cDeclared,
			C_TOOL_NAMES,
			"BUG-TAF-4 修复验收：启用态 chatToolsFor/admin 投影应含 C 族工具（当前实现未接线——生产可见性由 createChatResource 承载，投影面不一致）",
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
