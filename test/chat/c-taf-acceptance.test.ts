/**
 * F-TA-F 终验轮兜底清单取证（§10.4 ④⑤ + BUG-TAF-2 验收用例）。
 *
 * ④ CDP/多会话隔离：ControlledBrowserAdapter 双 profileRef 会话隔离（scopeRef 五元组 HMAC
 *    跨主体不可碰撞）+ idle/timeout 回收 + 注入失败该后端明确失败；
 * ⑤ 六族矩阵缺省四 0 逐格（装配门禁单点 readiness/缺省面）：browser/desktop/remote/media/
 *    connectors/platform/schedule 逐族断言；
 * BUG-TAF-2 验收用例（当前红）：冻结 NFR-2「并发浏览器会话 1 个/进程」缺省——实现硬编码
 * `sessions.size >= 4` 且 readBrowserConfig 无并发配置键（不可配、不可修订）。
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { ControlledBrowserAdapter, browserProfileRef, readBrowserConfig, browserReadiness } from "../../tools/browser-adapter.ts";
import { readDesktopConfig, desktopReadiness } from "../../tools/desktop-adapter.ts";
import { readRemoteConfig, remoteReadiness } from "../../tools/remote-backend.ts";
import { readMediaConfig, mediaReadiness, defaultMediaProviders } from "../../tools/media.ts";
import { readConnectorsSection } from "../../tools/connectors.ts";
import { readPlatformConfig, readScheduleConfig } from "../../src/chat/platform.ts";
import { writeConfigJson } from "../../src/config/runtime-config.ts";

/* ---------------- ④ CDP/多会话隔离（browser-adapter） ---------------- */

test("browser 多会话隔离：双 scopeRef profileRef 不可碰撞、会话状态互不串用（兜底④）", async () => {
	const adapter = new ControlledBrowserAdapter({ maxSessions: 4 });
	const refA = browserProfileRef("scope-A");
	const refB = browserProfileRef("scope-B");
	assert.notEqual(refA, refB, "scopeRef 五元组 HMAC：跨主体 profileRef 不可碰撞");
	const sessionA = await adapter.openSession(refA);
	const sessionB = await adapter.openSession(refB);
	assert.notEqual(sessionA, sessionB, "双主体应持有独立会话实例");
	await sessionA.navigate("https://page-a.example/login");
	await sessionA.close();
	await sessionB.readDom();
	const snapshot = adapter.log.filter((entry) => entry.action === "open").map((entry) => entry.detail);
	assert.deepEqual(snapshot.sort(), [refA, refB].sort(), "两主体各开独立会话（profileRef 键控）");
});

test("browser 闲置/时长回收与后端失败明确回执（兜底④）", async () => {
	let now = 1_000_000;
	const adapter = new ControlledBrowserAdapter({ now: () => now, idleTtlMs: 900_000, sessionTimeoutMs: 600_000, maxSessions: 4 });
	const session = await adapter.openSession("ref-taf");
	await session.navigate("https://x.example");
	// idle 回收：推进超过 idleTtlMs → 旧会话引用失效（touch 抛已关闭）。
	now += 900_001;
	const stale = await adapter.openSession("ref-taf");
	assert.notEqual(stale, session, "idle 超时后应开新会话（注册表级旧引用回收）");
	assert.ok(adapter.log.some((entry) => entry.action === "idle_close" && entry.detail === "ref-taf"), "idle_close 日志应留痕（registry 级回收）");
	// 会话时长上限：超过 sessionTimeoutMs 的会话强制回收（新开第 2 会话时触发扫描）。
	now += 600_001;
	const freshSession = await adapter.openSession("ref-fresh");
	assert.notEqual(freshSession, stale, "timeout 回收后 ref-fresh 应为全新实例（强制回收语义）");
	assert.ok(adapter.log.some((entry) => entry.action === "timeout_close"), "会话时长超限应 timeout_close（强制回收）");
	// 后端失败注入 → 该后端明确失败（不静默）。
	adapter.injectFailure("screenshot");
	const fresh = await adapter.openSession("ref-fail");
	await assert.rejects(() => fresh.screenshot(), /浏览器后端失败（注入）：screenshot/);
	// dispose 全量回收。
	await adapter.dispose();
});

test("BUG-TAF-2 修复验收：浏览器并发缺省应为 1（冻结 NFR-2；当前实现硬编码 4——红）", async () => {
	const adapter = new ControlledBrowserAdapter();
	const s1 = await adapter.openSession("ref-1");
	assert.ok(s1, "第 1 个会话应可用");
	await assert.rejects(
		() => adapter.openSession("ref-2"),
		/busy|并发/,
		"冻结 NFR-2 缺省并发 1：第 2 个并发会话应 busy/排队并明示（当前实现硬编码 4 且 readBrowserConfig 无并发键——BUG-TAF-2）",
	);
});

/* ---------------- ⑤ 六族矩阵缺省四 0 逐格（装配门禁单点 readiness/缺省面） ---------------- */

test("六族缺省四 0 逐格：browser/desktop/remote/media/connectors/platform/schedule（兜底⑤）", () => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-taf-matrix-"));
	try {
		writeConfigJson(dir, {});
		// browser 族：enabled 缺省 false → readiness false（声明/调用/连接 0 由 readiness 门禁）。
		const browser = browserReadiness(readBrowserConfig(dir));
		assert.equal(browser.ready, false);
		assert.match(browser.reason ?? "", /未启用|缺省/);
		// desktop 族：enabled 缺省 false → 零连接零进程。
		const desktop = desktopReadiness(readDesktopConfig(dir));
		assert.equal(desktop.ready, false);
		assert.match(desktop.reason ?? "", /未启用.*零连接零进程/);
		// remote 族：remote_disabled 零连接。
		const remote = remoteReadiness(readRemoteConfig(dir));
		assert.equal(remote.ready, false);
		assert.match(remote.reason ?? "", /remote_disabled.*零连接/);
		// media 族：enabled 缺省 false → 计费缺省 disabled（声明 0 调用 0 连接 0——AC-5/OBSP-4）。
		const media = mediaReadiness(readMediaConfig(dir), defaultMediaProviders());
		assert.equal(media.ready, false);
		assert.match(media.reason ?? "", /计费缺省 disabled/);
		// connectors 族：缺省 0 授权账户 0 服务。
		const connectors = readConnectorsSection(dir);
		assert.deepEqual(Object.keys(connectors.servers ?? {}), [], "连接器缺省 0 服务 0 授权（BR-001）");
		// platform/schedule 族：reaction/discord 缺省 false、provider 缺省 local。
		const platform = readPlatformConfig(dir);
		assert.equal(platform.wecomReactionSupported, false);
		assert.equal(platform.discordEnabled, false);
		assert.equal(readScheduleConfig(dir).provider, "local");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("BUG-TAF-3 修复验收：idle/timeout 回收后旧会话对象应失效（当前红——registry delete 未标记对象 closed）", async () => {
	let now = 2_000_000;
	const adapter = new ControlledBrowserAdapter({ now: () => now, idleTtlMs: 900_000 });
	const session = await adapter.openSession("ref-stale");
	await session.navigate("https://x.example");
	now += 900_001;
	await adapter.openSession("ref-stale");
	// 冻结判据（AC-1/AC-2「闲置回收后旧引用失效」）：回收后旧对象 touch 应拒绝（0 执行面）。
	// 当前实现：扫描仅 sessions.delete(ref)+log，未标记 session.closed → 旧对象 navigate 仍可操作。
	await assert.rejects(() => session.navigate("https://y.example"), /已关闭|已回收/, "BUG-TAF-3：回收后旧引用应失效（LOW-MED，受控适配器面）");
});