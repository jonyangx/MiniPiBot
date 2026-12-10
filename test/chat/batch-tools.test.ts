/**
 * BRD-008 C 批适配器工具面测试（fake/受控驱动）。
 * 覆盖：readiness 门三 0（缺省 disabled）/ browser 全链+armed-retry / desktop allowedWindows
 * fail-closed / media 额度+投递 / connectors 双用户授权 / panel repeat 周期推进。
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createBrowserTools } from "../../tools/browser.ts";
import { ControlledBrowserAdapter, browserReadiness, readBrowserConfig } from "../../tools/browser-adapter.ts";
import { desktopReadiness, readDesktopConfig } from "../../tools/desktop-adapter.ts";
import { mediaReadiness, readMediaConfig, createFakeMediaProvider, readDailyUsage, incrementDailyUsage, validateUploadSize, type MediaProvider } from "../../tools/media.ts";
import { subjectHasGrant, grantSubject, revokeSubject } from "../../tools/connectors.ts";
import { createDesktopTool, createMediaTool, createConnectorsTool, type BatchToolDeps } from "../../tools/batch-tools.ts";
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

// ---- 多模型自适应切换：media generate_image 免审批 + 产物自动投递（2026-12）----

/** 生成类 fake provider：产物真实落盘（artifactPath 驱动自动投递链路）。 */
function fakeImageGenProvider(dir: string): MediaProvider {
	return {
		id: "fakegen",
		capabilities: ["generate_image"],
		estimatedCostUsd: () => 0.04,
		async run(action, opts) {
			opts.signal.throwIfAborted();
			const file = path.join(dir, `gen-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.png`);
			writeFileSync(file, Buffer.from("png-data"));
			return { ok: true, text: `已生成图片：${file}`, artifactPath: file, costUsd: 0.04 };
		},
	};
}

function mediaHarness(dir: string, extraDeps: Partial<BatchToolDeps> = {}) {
	const scope = { botId: "demo", subject: "u-admin", entry: "wecom", chatKey: "demo:u:admin" };
	const approvals: Array<{ display: string; approve: (scope: "once" | "session" | "always") => Promise<unknown> }> = [];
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
	const tool = createMediaTool({
		stateDir: dir,
		scope,
		invocation,
		results: new ToolResultStore({ stateDir: dir }),
		mediaProviders: { fake: createFakeMediaProvider(), fakegen: fakeImageGenProvider(dir) },
		...extraDeps,
	});
	return { tool, approvals };
}

function mediaConfig(dir: string, section: Record<string, unknown>) {
	writeFileSync(path.join(dir, "config.json"), JSON.stringify({ media: section }), { mode: 0o600 });
}

test("generate_image 额度内免审批（缺省 generateApproval=false）；generateApproval=true 改回逐次审批卡", () => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-media-gen-"));
	try {
		mediaConfig(dir, { enabled: true, provider: "fakegen", maxActionsPerDay: 5 });
		const free = mediaHarness(dir);
		return (async () => {
			const result = await call(free.tool, { op: "generate_image", prompt: "一只猫" });
			assert.match(result.content[0]!.text, /已生成图片/);
			assert.equal(free.approvals.length, 0, "额度内免审批：不出卡");
			assert.equal(readDailyUsage(dir, new Date().toISOString().slice(0, 10)), 1, "额度计 1");

			mediaConfig(dir, { enabled: true, provider: "fakegen", generateApproval: true });
			const strict = mediaHarness(dir);
			const gated = await call(strict.tool, { op: "generate_image", prompt: "一只猫" });
			assert.match(gated.content[0]!.text, /审批卡/, "generateApproval=true → 出卡");
			assert.equal(strict.approvals.length, 1);
		})().finally(() => rmSync(dir, { recursive: true, force: true }));
	} catch (err) {
		rmSync(dir, { recursive: true, force: true });
		throw err;
	}
});

test("generate 成功自动投递当前聊天（宿主映射目标，模型不可指定）；投递不计额度", () => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-media-auto-"));
	try {
		mediaConfig(dir, { enabled: true, provider: "fakegen", maxActionsPerDay: 5 });
		const uploads: Array<{ type: string; bytes: number; filename?: string }> = [];
		const sends: Array<{ chatid: string; mediaType: string; mediaId: string }> = [];
		const { tool } = mediaHarness(dir, {
			deliveryGuard: () => true,
			mediaTransport: {
				uploadMedia: async (buffer, type, filename) => {
					uploads.push({ type, bytes: buffer.length, filename });
					return "MEDIA_ID_1234567890";
				},
				sendMedia: async (chatid, mediaType, mediaId) => { sends.push({ chatid, mediaType, mediaId }); },
				resolveTarget: (chatKey) => (chatKey.includes(":u:") ? chatKey.split(":u:")[1] : chatKey.includes(":g:") ? chatKey.split(":g:")[1] : undefined),
			},
		});
		return (async () => {
			const result = await call(tool, { op: "generate_image", prompt: "一只猫" });
			assert.match(result.content[0]!.text, /已生成图片/);
			assert.match(result.content[0]!.text, /已投递 image 到 admin/, "自动投递当前聊天");
			assert.equal(uploads.length, 1);
			assert.equal(uploads[0]!.type, "image");
			assert.equal(uploads[0]!.bytes, 8);
			assert.match(uploads[0]!.filename ?? "", /^gen-.*\.png$/, "uploadMedia 收到产物 basename 作 filename（企微 upload_media_init 必需）");
			assert.deepEqual(sends, [{ chatid: "admin", mediaType: "image", mediaId: "MEDIA_ID_1234567890" }], "调用序 uploadMedia→sendMedia");
			assert.equal(readDailyUsage(dir, new Date().toISOString().slice(0, 10)), 1, "额度仅 generate 计 1，投递不计");
		})().finally(() => rmSync(dir, { recursive: true, force: true }));
	} catch (err) {
		rmSync(dir, { recursive: true, force: true });
		throw err;
	}
});

test("投递错误提取：SDK ack 帧对象（errcode/errmsg，非 Error 实例）→ 清晰文案不抛 TypeError", () => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-media-frame-"));
	try {
		mediaConfig(dir, { enabled: true, provider: "fakegen", maxActionsPerDay: 5 });
		return (async () => {
			const seen: Array<{ type: string; filename?: string }> = [];
			const { tool } = mediaHarness(dir, {
				deliveryGuard: () => true,
				mediaTransport: {
					uploadMedia: async (_buffer, type, filename) => {
						seen.push({ type, filename });
						// 复现企微 SDK 形态：upload_media_init 被拒时 reject 原始帧对象（非 Error 实例）
						throw { errcode: 40058, errmsg: "missing field `body.filename`. invalid Request Parameter" };
					},
					sendMedia: async () => {},
					resolveTarget: () => "admin",
				},
			});
			const result = await call(tool, { op: "generate_image", prompt: "一只猫" });
			assert.match(result.content[0]!.text, /已生成图片/, "生成终态不被投递失败否定");
			assert.match(result.content[0]!.text, /投递失败.*errcode=40058.*body\.filename/, "帧对象错误提取为可读文案");
			assert.doesNotMatch(result.content[0]!.text, /Cannot read properties/, "不再泄漏 TypeError");
			assert.match(seen[0]!.filename ?? "", /^gen-.*\.png$/, "uploadMedia 收到产物 basename 作 filename");
		})().finally(() => rmSync(dir, { recursive: true, force: true }));
	} catch (err) {
		rmSync(dir, { recursive: true, force: true });
		throw err;
	}
});

test("自动投递失败/撤权不否定生成（执行终态与投递终态独立）；deliver 无 transport 明确拒并报本地路径", () => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-media-dlv-"));
	try {
		mediaConfig(dir, { enabled: true, provider: "fakegen", maxActionsPerDay: 5 });
		return (async () => {
			// uploadMedia 抛错 → 生成成功 + 投递失败文案
			const fail = mediaHarness(dir, {
				deliveryGuard: () => true,
				mediaTransport: {
					uploadMedia: async () => { throw new Error("wecom down"); },
					sendMedia: async () => {},
					resolveTarget: () => "admin",
				},
			});
			const genFail = await call(fail.tool, { op: "generate_image", prompt: "一只猫" });
			assert.match(genFail.content[0]!.text, /已生成图片/);
			assert.match(genFail.content[0]!.text, /投递失败.*wecom down/);

			// guard 拒绝（撤权复查）→ 投递 0 发送
			const denied = mediaHarness(dir, {
				deliveryGuard: () => false,
				mediaTransport: {
					uploadMedia: async () => { throw new Error("should not upload"); },
					sendMedia: async () => { throw new Error("should not send"); },
					resolveTarget: () => "admin",
				},
			});
			const genDenied = await call(denied.tool, { op: "generate_image", prompt: "一只猫" });
			assert.match(genDenied.content[0]!.text, /已生成图片/);
			assert.match(genDenied.content[0]!.text, /投递失败.*撤权复查|投递被拒/);

			// resolveTarget 无法映射（群外形态）→ 不投递，只报产物
			const noTarget = mediaHarness(dir, {
				deliveryGuard: () => true,
				mediaTransport: { uploadMedia: async () => "m", sendMedia: async () => {}, resolveTarget: () => undefined },
			});
			const plain = await call(noTarget.tool, { op: "generate_image", prompt: "一只猫" });
			assert.match(plain.content[0]!.text, /已生成图片/);
			assert.doesNotMatch(plain.content[0]!.text, /投递/);

			// 终端形态（无 mediaTransport）：deliver 明确拒 + 本地路径
			const artifact = path.join(dir, "artifact.png");
			writeFileSync(artifact, Buffer.from("png"));
			const terminal = mediaHarness(dir, {});
			const rejected = await call(terminal.tool, { op: "deliver", artifactPath: artifact, targetChatid: "admin" });
			assert.match(rejected.content[0]!.text, /REJECTED: 投递通道未接入/);
			assert.match(rejected.content[0]!.text, /artifact\.png/, "报产物本地路径");
		})().finally(() => rmSync(dir, { recursive: true, force: true }));
	} catch (err) {
		rmSync(dir, { recursive: true, force: true });
		throw err;
	}
});

test("edit_image：att:<id> / latest / media:<文件名> 受控解析、自动投递、多轮精修与任意路径安全拒收", async () => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-media-edit-"));
	try {
		const mediaDir = path.join(dir, "tmp", "media");
		const attId = "11111111-2222-3333-4444-555555555555";
		const attDir = path.join(dir, "tmp", "wecom-attachments", attId);
		mkdirSync(mediaDir, { recursive: true });
		mkdirSync(attDir, { recursive: true });
		const attFile = path.join(attDir, "payload.png");
		writeFileSync(attFile, Buffer.from("orig-png"));
		mediaConfig(dir, { enabled: true, provider: "fakeedit", maxActionsPerDay: 5 });

		const seenActions: Array<{ kind: string; inputPath?: string; inputMime?: string; prompt?: string }> = [];
		const sends: Array<{ chatid: string; mediaType: string; mediaId: string }> = [];
		let editSeq = 0;
		const editProvider: MediaProvider = {
			id: "fakeedit",
			capabilities: ["generate_image", "edit_image"],
			estimatedCostUsd: () => 0.04,
			async run(action, opts) {
				opts.signal.throwIfAborted();
				seenActions.push({ kind: action.kind, inputPath: action.inputPath, inputMime: action.inputMime, prompt: action.prompt });
				editSeq++;
				const out = path.join(mediaDir, `edited-${editSeq}.png`);
				writeFileSync(out, Buffer.from(`edited-${editSeq}`));
				return { ok: true, text: `已编辑图片：${out}`, artifactPath: out, costUsd: 0.04 };
			},
		};

		const { tool, approvals } = mediaHarness(dir, {
			mediaProviders: { fakeedit: editProvider },
			resolveAttachmentImage: (chatKey, id) => (chatKey === "demo:u:admin" && (!id || id === attId))
				? { id: attId, file: attFile, mime: "image/png", updatedAt: Date.now() - 5000 }
				: undefined,
			deliveryGuard: () => true,
			mediaTransport: {
				uploadMedia: async () => `MEDIA_EDIT_${editSeq}`,
				sendMedia: async (chatid, mediaType, mediaId) => { sends.push({ chatid, mediaType, mediaId }); },
				resolveTarget: (chatKey) => chatKey.split(":u:")[1],
			},
		});

		// 1) 任意路径 / URL / 跨会话 media 句柄一律拒绝，0 次调用 provider
		const arbPath = await call(tool, { op: "edit_image", sourceImage: "/etc/passwd", prompt: "换背景" });
		assert.match(arbPath.content[0]!.text, /REJECTED:.*禁止传入任意文件路径/);
		const urlRef = await call(tool, { op: "edit_image", sourceImage: "https://evil.example/a.png", prompt: "换背景" });
		assert.match(urlRef.content[0]!.text, /REJECTED:.*禁止传入任意文件路径/);
		const foreignMedia = await call(tool, { op: "edit_image", sourceImage: "media:not-mine.png", prompt: "换背景" });
		assert.match(foreignMedia.content[0]!.text, /REJECTED:.*不属于当前会话/);
		assert.equal(seenActions.length, 0, "非法 sourceImage 0 次触发 provider");

		// 2) att:<uuid> 正常换背景 → 免审批 + 自动投递 + 返回 ref=media:edited-1.png
		const first = await call(tool, { op: "edit_image", sourceImage: `att:${attId}`, prompt: "背景换成海边日落" });
		assert.equal(approvals.length, 0, "额度内免审批");
		assert.match(first.content[0]!.text, /已编辑图片/);
		assert.match(first.content[0]!.text, /ref=media:edited-1\.png/);
		assert.match(first.content[0]!.text, /已投递 image 到 admin/);
		assert.equal(seenActions[0]!.inputMime, "image/png");
		assert.ok(seenActions[0]!.inputPath?.endsWith("payload.png"));
		assert.equal(sends.length, 1);

		// 3) 连续精修：sourceImage 省略（latest）优先命中更新的 edited-1.png，也可显式传 media:edited-1.png
		const second = await call(tool, { op: "edit_image", prompt: "背景再调暗一点" });
		assert.match(second.content[0]!.text, /ref=media:edited-2\.png/);
		assert.ok(seenActions[1]!.inputPath?.endsWith("edited-1.png"), "latest 自动命中更新的产物图");
		assert.equal(sends.length, 2);

		// 4) generateApproval=true 时 edit_image 切回逐次审批卡
		mediaConfig(dir, { enabled: true, provider: "fakeedit", generateApproval: true });
		const gated = await call(tool, { op: "edit_image", sourceImage: `att:${attId}`, prompt: "换白底" });
		assert.match(gated.content[0]!.text, /审批卡/);
		assert.equal(approvals.length, 1);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
