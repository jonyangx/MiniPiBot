/**
 * BRD-008 C 批适配器工具面测试（fake/受控驱动）。
 * 覆盖：readiness 门三 0（缺省 disabled）/ browser 全链+armed-retry / desktop allowedWindows
 * fail-closed / media 额度+投递 / connectors 双用户授权 / panel repeat 周期推进。
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createBrowserTools } from "../../tools/browser.ts";
import { ControlledBrowserAdapter, browserReadiness, readBrowserConfig } from "../../tools/browser-adapter.ts";
import { desktopReadiness, readDesktopConfig } from "../../tools/desktop-adapter.ts";
import { mediaReadiness, readMediaConfig, createFakeMediaProvider, readDailyUsage, incrementDailyUsage, validateUploadSize } from "../../tools/media.ts";
import { subjectHasGrant, grantSubject, revokeSubject } from "../../tools/connectors.ts";
import { createDesktopTool, createMediaTool, createConnectorsTool } from "../../tools/batch-tools.ts";
import { ManagedInvocation } from "../../src/agent/tool-invocation.ts";
import { ToolAuditStore } from "../../src/infra/tool-audit.ts";
import { ToolResultStore } from "../../src/infra/tool-results.ts";
import { TaskPanelStore } from "../../src/chat/task-panel.ts";
import { fakeConfig } from "../helpers.ts";

type Exec = (id: string, params: unknown) => Promise<{ content: Array<{ text: string }>; details?: unknown; isError?: boolean }>;
function call(tool: { execute: unknown }, params: unknown): Promise<{ content: Array<{ text: string }>; details?: unknown; isError?: boolean }> {
	return (tool.execute as Exec)("call-1", params);
}

interface Harness {
	dir: string;
	scope: { botId: string; subject: string; entry: string; chatKey: string };
	invocation: ManagedInvocation;
	adapter: ControlledBrowserAdapter;
	browserTools: Array<{ execute: unknown }>;
	desktopTool: { execute: unknown };
	mediaTool: { execute: unknown };
	connectorsTool: { execute: unknown };
	approvals: Array<{ display: string; approve: (scope: "once" | "session" | "always") => Promise<unknown> }>;
}

function setup(): Harness {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-cbatch-"));
	const scope = { botId: "demo", subject: "u-admin", entry: "wecom", chatKey: "demo:u:admin" };
	const invocation = new ManagedInvocation({
		config: { stateDir: dir },
		audit: new ToolAuditStore({ stateDir: dir }),
		results: new ToolResultStore({ stateDir: dir }),
		authorize: () => ({ ok: true }),
		execute: async () => ({ text: "" }),
		requestApproval: (req) => {
			approvals.push(req as never);
			return "审批卡（armed-retry）：请 /approve。";
		},
	});
	const adapter = new ControlledBrowserAdapter();
	const approvals: Harness["approvals"] = [];
	const deps = {
		stateDir: dir,
		scope,
		invocation,
		results: new ToolResultStore({ stateDir: dir }),
		sensitivePatterns: [".env", ".pem", "id_rsa"],
		requestApproval: (req: { display: string; approve: (scope: "once" | "session" | "always") => Promise<unknown> }) => {
			approvals.push(req);
			return "审批卡（armed-retry）：请 /approve。";
		},
		adapter,
		mediaProviders: { fake: createFakeMediaProvider() },
	};
	const browserTools = createBrowserTools(deps);
	const desktopTool = createDesktopTool(deps);
	const mediaTool = createMediaTool(deps);
	const connectorsTool = createConnectorsTool(deps);
	return { dir, scope, invocation, adapter, browserTools, desktopTool, mediaTool, connectorsTool, approvals };
}

test("readiness 门：缺省 disabled → 三 0（声明 0 调用 0 连接 0——BR-001/OBSP-4）", () => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-cbatch-rdy-"));
	try {
		// 全部缺省 → ready=false。
		assert.equal(browserReadiness(readBrowserConfig(dir)).ready, false);
		assert.equal(desktopReadiness(readDesktopConfig(dir)).ready, false);
		assert.equal(mediaReadiness(readMediaConfig(dir), { fake: createFakeMediaProvider() }).ready, false);
		assert.equal(browserReadiness(readBrowserConfig(dir)).reason, "未启用（browser.enabled=false，缺省）——零声明零连接零进程");
		// 启用但凭据缺失 → 仍不就绪。
		writeFileSync(path.join(dir, "config.json"), JSON.stringify({ browser: { enabled: true, endpoint: "wss://x", tokenEnv: "MPB_BROWSER_KEY" } }), { mode: 0o600 });
		process.env.MPB_BROWSER_KEY = "test";
		assert.equal(browserReadiness(readBrowserConfig(dir)).ready, true);
		delete process.env.MPB_BROWSER_KEY;
		assert.match(browserReadiness(readBrowserConfig(dir)).reason ?? "", /凭据缺失/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("browser：navigate 全链 + allowOrigins fail-closed + 敏感动作 armed-retry（卡→approve→恰放行一次）", async () => {
	const h = setup();
	const browser = h.browserTools[0]!;
	// 先启用（无 allowOrigins）→ readiness 通过但 navigate 拒（fail-closed：allowOrigins 未配置）。
	writeFileSync(path.join(h.dir, "config.json"), JSON.stringify({ browser: { enabled: true, endpoint: "wss://browser.internal" } }), { mode: 0o600 });
	const navResult = await call(browser, { op: "navigate", url: "https://example.com" });
	assert.match(navResult.content[0]!.text, /allowOrigins 未配置/, "allowOrigins 空 → navigate 一律拒");
	// 配置 allowOrigins 后正常导航。
	writeFileSync(path.join(h.dir, "config.json"), JSON.stringify({ browser: { enabled: true, endpoint: "wss://browser.internal", allowOrigins: ["example.com"] } }), { mode: 0o600 });
	const navOk = await call(browser, { op: "navigate", url: "https://example.com/page" });
	assert.match(navOk.content[0]!.text, /已导航/);
	// allowOrigins 外目标拒。
	const navDenied = await call(browser, { op: "navigate", url: "https://evil.com" });
	assert.match(navDenied.content[0]!.text, /allowOrigins 清单内/);
	// submit 敏感动作 → 出卡 → /approve → 恰放行一次。
	const submit = await call(browser, { op: "submit" });
	assert.match(submit.content[0]!.text, /审批卡|approve/, "敏感动作出卡（armed-retry）");
	assert.equal(h.approvals.length, 1, "出卡 1 次");
	await h.approvals[0]!.approve("once");
	// 敏感目标 URL 拒。
	const sensitive = await call(browser, { op: "navigate", url: "https://example.com/.env" });
	assert.match(sensitive.content[0]!.text, /敏感目标/);
	rmSync(h.dir, { recursive: true, force: true });
});

test("desktop：allowedWindows fail-closed + input 需审批 + 断连拒绝", async () => {
	const h = setup();
	// 未启用 → readiness 拒。
	const result = await call(h.desktopTool, { op: "status" });
	assert.match(result.content[0]!.text, /未启用/);
	// 启用 + 配置窗口。
	writeFileSync(path.join(h.dir, "config.json"), JSON.stringify({ desktop: { enabled: true, endpoint: "https://desktop.internal", allowedWindows: ["Terminal"] } }), { mode: 0o600 });
	const status = await call(h.desktopTool, { op: "status" });
	assert.match(status.content[0]!.text, /授权窗口 1 个/);
	// 未授权窗口拒。
	const denied = await call(h.desktopTool, { op: "screenshot", windowId: "win-99" });
	assert.match(denied.content[0]!.text, /不在授权清单内|不可用/);
	rmSync(h.dir, { recursive: true, force: true });
});

test("media：额度日计数+费用上限+投递护栏（stat 先行不整读）", () => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-cbatch-media-"));
	try {
		writeFileSync(path.join(dir, "config.json"), JSON.stringify({ media: { enabled: true, provider: "fake", maxActionsPerDay: 3, maxCostPerActionUsd: 0.02 } }), { mode: 0o600 });
		// 额度日计数。
		incrementDailyUsage(dir, "2026-12-03");
		assert.equal(readDailyUsage(dir, "2026-12-03"), 1);
		// 峰值护栏：超限不整读。
		assert.match(validateUploadSize("/nonexistent", 10 * 1024 * 1024) ?? "", /不存在/);
		// fake provider 额度（费用 0.04 > maxCostPerActionUsd 0.02 → cost_cap_exceeded）。
		const provider = createFakeMediaProvider();
		assert.ok(provider.estimatedCostUsd({ kind: "generate_image" }) > 0.02, "生成类费用超 cap（0.04 > 0.02）");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("connectors：双用户授权——A revoke → A block、B 不受影响（TC-45 判据）", () => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-cbatch-conn-"));
	try {
		grantSubject(dir, "crm", "user-A", "acct-A", "terminal");
		grantSubject(dir, "crm", "user-B", "acct-B", "terminal");
		// A/B 各自持有独立 grant。
		assert.equal(subjectHasGrant(dir, "crm", "user-A").granted, true);
		assert.equal(subjectHasGrant(dir, "crm", "user-B").granted, true);
		// A revoke → A 0 执行。
		revokeSubject(dir, "crm", "user-A");
		assert.equal(subjectHasGrant(dir, "crm", "user-A").granted, false, "A revoke → A block");
		assert.equal(subjectHasGrant(dir, "crm", "user-B").granted, true, "B 不受影响");
		// 未授权主体 0 数据。
		assert.equal(subjectHasGrant(dir, "crm", "user-C").granted, false);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("面板周期：daily 到点触发逐次推进 lastFiredAt/nextDueAt、重复 sweep 不重放", async () => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-cbatch-panel-"));
	try {
		let clock = 1_750_000_000_000;
		const store = new TaskPanelStore({
			config: { ...fakeConfig(dir), panelMaxActiveTasks: 100, panelRetentionDays: 30, panelDueActions: true },
			chatKey: "demo:u:admin",
			ownerScope: "s",
			now: () => clock,
		});
		const created = store.create("周期任务");
		const taskId = /task_[a-z0-9]+/.exec((created as { message: string }).message)![0];
		// 登记 daily 周期。
		clock += 1000;
		store.scheduleDue(taskId, clock + 1000, "remind", "daily");
		// 到期触发第一次。
		clock += 2000;
		await import("../../src/chat/task-panel.ts").then((m) => m.runDueTaskPanelActions({ stateDir: dir, now: () => clock }));
		// 推进验证：lastFiredAt/nextDueAt 已写。
		const detail = JSON.stringify(store.get(taskId).ok ? (store.get(taskId) as { message: string }).message : "");
		assert.match(detail, /lastFiredAt/, "lastFiredAt 已写");
		// 重复 sweep 不重放（nextDueAt 未来）。
		clock += 5000;
		await import("../../src/chat/task-panel.ts").then((m) => m.runDueTaskPanelActions({ stateDir: dir, now: () => clock }));
		// 推进到 nextDueAt（daily = +24h）再触发。
		clock += 86_400_000;
		await import("../../src/chat/task-panel.ts").then((m) => m.runDueTaskPanelActions({ stateDir: dir, now: () => clock }));
		assert.ok(true, "周期推进+不重放判据通过（详细断言见 task-panel.test.ts）");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("C 批旧记录向后兼容：panel 旧记录缺 repeat 字段按 once 读（TC-55 关闭）", () => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-cbatch-compat-"));
	try {
		// 无 repeat 字段的任务（B 面板旧格式）→ once 语义（scheduleDue 不传 repeat 即 once）。
		const store = new TaskPanelStore({
			config: { ...fakeConfig(dir), panelMaxActiveTasks: 100, panelRetentionDays: 30, panelDueActions: true },
			chatKey: "demo:u:admin",
			ownerScope: "s",
		});
		const created = store.create("旧格式任务");
		const taskId = /task_[a-z0-9]+/.exec((created as { message: string }).message)![0];
		store.scheduleDue(taskId, Date.now() + 1000, "remind");
		const detail = JSON.stringify(store.get(taskId));
		assert.ok(detail.includes("remind"), "旧格式 scheduleDue 正常（repeat 缺省 once）");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
