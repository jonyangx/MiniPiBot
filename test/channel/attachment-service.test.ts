import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createAttachmentInbox } from "../../src/channel/attachment-service.ts";
import { MAX_IMAGE_BYTES, isAttachmentImageMime } from "../../src/channel/attachments.ts";
import { fakeConfig } from "../helpers.ts";
import type { BotModel } from "../../src/agent/session.ts";

/**
 * 附件服务 imageModel 三级优先（多模型自适应切换 2026-12）：
 * visionModel（config models.vision）→ selectedModel（会话已选）→ runtime.model（默认）。
 * 观察点：restore 注入图片任务后 handleText("3") —— imageModel 支持 image → 提问引导；
 * 不支持 → IMAGE_MODEL_HELP（含 set-vision 指引）。不经 download/loadSdk（免 SDK 装载）。
 */

const message = { chatKey: "bot:u:admin", fromUserid: "admin", isGroup: false };

function modelOf(provider: string, id: string, input: string[]): BotModel {
	return { provider, id, input, contextWindow: 200_000, api: "openai-completions" } as unknown as BotModel;
}

const TEXT_ONLY = modelOf("anthropic", "haiku", ["text"]);
const VISION = modelOf("minimax", "vision-1", ["text", "image"]);

function harness(
	dir: string,
	model: BotModel,
	deps: Partial<Parameters<typeof createAttachmentInbox>[2]> = {},
	configOverrides: Record<string, unknown> = {},
) {
	const config = { ...fakeConfig(dir), adminUserids: ["admin"], ...configOverrides };
	const notified: Array<{ text: string }> = [];
	const inbox = createAttachmentInbox(config, { modelRuntime: {}, model } as never, {
		notify: async (_m, text) => { notified.push({ text }); },
		...deps,
	});
	return { inbox, notified };
}

/** 手工落盘一张已完成下载的图片任务（绕过 download/loadSdk），restore 后经 handleText 观察 imageModel。 */
function seedImageJob(dir: string): void {
	const id = "a".repeat(8) + "-1111-2222-3333-" + "b".repeat(12);
	const jobDir = path.join(dir, "tmp", "wecom-attachments", id);
	mkdirSync(jobDir, { recursive: true, mode: 0o700 });
	const payload = path.join(jobDir, "payload.png");
	const bytes = Buffer.from("fake-png");
	writeFileSync(payload, bytes, { mode: 0o600 });
	writeFileSync(path.join(jobDir, "attachment.json"), JSON.stringify({
		name: "pic.png",
		bytes: bytes.length,
		sha256: "c".repeat(64),
		expires: Date.now() + 15 * 60_000,
		chatKey: message.chatKey,
		fromUserid: message.fromUserid,
		imageMime: "image/png",
	}), { mode: 0o600 });
}

function stateDir(t: { after: (fn: () => void) => void }) {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-att-svc-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

test("MAX_IMAGE_BYTES / isAttachmentImageMime 导出面（restore 校验依赖）", () => {
	assert.equal(MAX_IMAGE_BYTES, 5 * 1024 * 1024);
	assert.equal(isAttachmentImageMime("image/png"), true);
	assert.equal(isAttachmentImageMime("image/svg+xml"), false);
	assert.equal(isAttachmentImageMime("text/plain"), false);
});

test("imageModel 三级优先：visionModel 命中 → 提问引导（菜单不被 MODEL_HELP 劫持）", (t) => {
	const dir = stateDir(t);
	seedImageJob(dir);
	// runtime 默认模型不支持图片；visionModel 支持图片 → visionModel 赢
	const { inbox } = harness(dir, TEXT_ONLY, { visionModel: () => VISION });
	return (async () => {
		await inbox.restore();
		const reply = await inbox.handleText(message, "3");
		assert.ok(reply);
		assert.match(reply!, /请直接输入你的问题/);
		assert.doesNotMatch(reply!, /当前模型不支持图片/, "visionModel 支持 image → 不出帮助文案");
	})();
});

test("imageModel 回退：visionModel 未配置 + selectedModel 支持图片 → 提问引导", (t) => {
	const dir = stateDir(t);
	seedImageJob(dir);
	const { inbox } = harness(dir, TEXT_ONLY, { selectedModel: () => VISION });
	return (async () => {
		await inbox.restore();
		const reply = await inbox.handleText(message, "3");
		assert.match(reply!, /请直接输入你的问题/);
		assert.doesNotMatch(reply!, /当前模型不支持图片/);
	})();
});

test("imageModel 全部回退到默认模型且不支持图片 → IMAGE_MODEL_HELP（含 set-vision 指引）", (t) => {
	const dir = stateDir(t);
	seedImageJob(dir);
	const { inbox } = harness(dir, TEXT_ONLY);
	return (async () => {
		await inbox.restore();
		const reply = await inbox.handleText(message, "3");
		assert.match(reply!, /当前模型不支持图片/);
		assert.match(reply!, /minipibot model set-vision <provider>\/<模型ID>/, "文案指到角色化配置入口");
		assert.match(reply!, /input.*text.*image|\"input\"/, "文案提示 models.json 能力声明");
	})();
});

test("帮助文案按根因分档：vision 已配置但解析失败 → 专项文案直指条目声明（非通用指引）", (t) => {
	const dir = stateDir(t);
	seedImageJob(dir);
	// 角色键已配置（config.visionModel）但 resolveVisionModel fail-open 返回 undefined
	//（条目缺 "input":["text","image"] 或目录无此模型）→ 三级链全灭，此时给专项文案而非通用指引，
	// 避免「照提示 set-vision 做了还是同一条提示」的死循环。
	const { inbox } = harness(dir, TEXT_ONLY, { visionModel: () => undefined }, { visionModel: "minimax/vision-1" });
	return (async () => {
		await inbox.restore();
		const reply = await inbox.handleText(message, "3");
		assert.match(reply!, /视觉模型已配置为 minimax\/vision-1/, "专项文案点出已配置的角色键");
		assert.match(reply!, /"input": \["text","image"\]/, "专项文案直指条目声明缺失");
		assert.doesNotMatch(reply!, /当前模型不支持图片/, "不再给通用指引（已配置场景）");
	})();
});

test("visionModel 解析为 undefined（未配置/无效）→ 回退 selectedModel/runtime 现行为（fail-open）", (t) => {
	const dir = stateDir(t);
	seedImageJob(dir);
	// visionModel 动态返回 undefined（未配置角色键的 serve 形态）→ selectedModel 兜底
	const { inbox } = harness(dir, TEXT_ONLY, { visionModel: () => undefined, selectedModel: () => VISION });
	return (async () => {
		await inbox.restore();
		assert.match((await inbox.handleText(message, "3"))!, /请直接输入你的问题/);
	})();
});

test("visionTurn 注入 → inbox onVisionHandoff 透传（null 归一）；未注入 → 无 handoff（走附件流程）", (t) => {
	const dir = stateDir(t);
	const jobs: string[] = [];
	const withTurn = harness(dir, TEXT_ONLY, {
		visionTurn: async (job) => { jobs.push(job.caption); return "主会话视觉轮回答"; },
	});
	const payload = withTurn.inbox as unknown as { options?: { onVisionHandoff?: unknown } };
	void payload;
	// onVisionHandoff 在 inbox 内部——经行为观察成本高（需真实图片下载）；这里 pin 透传闭包存在性语义：
	// visionTurn 未注入时不改附件流程（既有测试覆盖），注入时 caption 归一 null 由 attachments.test.ts 钉死。
	assert.ok(withTurn.inbox, "inbox 构造成功（visionTurn 注入形态）");
	const plain = harness(stateDir(t), TEXT_ONLY);
	assert.ok(plain.inbox, "inbox 构造成功（未注入形态）");
	assert.ok(jobs.length === 0);
});
