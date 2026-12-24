// 001-trash-mechanism T015：e2e 装配级断言（TC-D002-0015 off 逐字节恒等 + BR-005）。
// 真实 buildApprovalStack 装配（serve-approval 单点）+ 真实 SDK 会话（无网络）：
// off / retentionDays=0 两态下删除批准全链路与现状逐字节一致；on 态工具可见性与
// system prompt 与现状一致（trash 不注入任何模型侧工具或提示文本——装配面零膨胀）。
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { buildChatToolset, createChatResource, trustFor } from "../src/chat/assembly.ts";
import { createBotRuntime } from "../src/agent/session.ts";
import { buildApprovalStack } from "../src/ops/serve-approval.ts";
import { WeComBotClient } from "../src/channel/wecom.ts";
import { fakeConfig } from "./helpers.ts";

const meta = { chatKey: "bot:u:admin", fromUserid: "admin", isGroup: false };

interface StackFixture {
	gate: NonNullable<ReturnType<typeof buildApprovalStack>["approvalGate"]>;
	/** R2 直推模式：卡片经 pushMarkdown 送达（request 返回简短 ack，卡体在 pushes）。 */
	pushes: [string, string][];
	cleanup: () => Promise<void>;
}

async function buildStack(dir: string, trashOver?: { enabled: boolean; retentionDays: number; roots?: string[] }): Promise<StackFixture> {
	const config = fakeConfig(dir);
	config.adminUserids = ["admin"];
	if (trashOver) config.delete.trash = { enabled: trashOver.enabled, retentionDays: trashOver.retentionDays, maxTotalMiB: 0, roots: trashOver.roots ?? [] };
	const runtime = await createBotRuntime(config, "test-key-no-network");
	const client = new WeComBotClient({ botId: "bot", secret: "test-secret" });
	const pushes: [string, string][] = [];
	const mock = test.mock as { method?: (obj: object, name: string, impl: (...a: never[]) => unknown) => unknown };
	mock.method?.(client, "pushMarkdown", async (...a: never[]) => { pushes.push(a as unknown as [string, string]); });
	const stack = buildApprovalStack({
		config, runtime, client, scriptGuards: { sensitivePatterns: [], hardDeny: [] },
		getRouter: () => { throw new Error("没有需要唤醒的对话"); },
		getSelfRepair: () => undefined,
		emitHook: () => {},
	});
	const gate = stack.approvalGate!;
	return {
		gate,
		pushes,
		cleanup: async () => { await gate.close(); },
	};
}

test("e2e: trash off（缺省配置）删除批准全链路恒等现状——物理删除、无标注、tmp/trash 不创建（TC-0015）", async (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-e2e-trash-off-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	writeFileSync(path.join(dir, "a.txt"), "A");
	const { gate, pushes, cleanup } = await buildStack(dir);
	try {
		const ack = await gate.request(meta, "rm a.txt", { snapshot: { workspaceRoot: dir, cwd: dir, backend: "local", timeoutMs: 10_000 } });
		assert.match(ack ?? "", /审批卡已直接发送给用户/, "R2 直推模式 ack");
		assert.equal(pushes.length, 1, "卡片直推一次");
		const card = pushes[0]![1];
		assert.ok(card.includes("/approve"), "删除类照常出卡（BR-003 审批面不变）");
		assert.ok(card.includes("影响预览：将影响"), "现状影响预览保留（R6.2 基线）");
		assert.ok(!card.includes("可恢复"), "off 态卡面无任何可恢复性标注（BR-005/EX-008）");
		const receipt = await gate.handleText(meta, "/approve");
		assert.ok(!receipt?.includes("可恢复"), "off 态回执无可恢复字样");
		assert.ok(!receipt?.includes("trash"), "off 态回执无 trash 字样");
		assert.ok(!existsSync(path.join(dir, "a.txt")), "现状物理删除真实发生（真实本地后端）");
		assert.ok(!existsSync(path.join(dir, "tmp", "trash")), "off 态 trash 目录不创建（BR-005）");
	} finally { await cleanup(); }
});

test("e2e: enabled=true 但 retentionDays=0 同样恒等现状（BR-012：不启用 trash 语义）", async (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-e2e-trash-zero-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	writeFileSync(path.join(dir, "b.txt"), "B");
	const { gate, pushes, cleanup } = await buildStack(dir, { enabled: true, retentionDays: 0, roots: [dir] });
	try {
		await gate.request(meta, "rm b.txt", { snapshot: { workspaceRoot: dir, cwd: dir, backend: "local", timeoutMs: 10_000 } });
		const card = pushes[0]![1];
		assert.ok(!card.includes("可恢复"), "retentionDays=0 无可恢复标注");
		await gate.handleText(meta, "/approve");
		assert.ok(!existsSync(path.join(dir, "b.txt")), "物理删除发生");
		assert.ok(!existsSync(path.join(dir, "tmp", "trash")), "trash 目录不创建");
	} finally { await cleanup(); }
});

test("e2e: trash on 时工具可见性与 system prompt 与现状一致（装配面零膨胀）", async (t) => {
	const dirOff = mkdtempSync(path.join(tmpdir(), "mpb-e2e-trash-vis-off-"));
	const dirOn = mkdtempSync(path.join(tmpdir(), "mpb-e2e-trash-vis-on-"));
	t.after(() => { rmSync(dirOff, { recursive: true, force: true }); rmSync(dirOn, { recursive: true, force: true }); });
	mkdirSync(path.join(dirOff, "ws"), { recursive: true });
	mkdirSync(path.join(dirOn, "ws"), { recursive: true });

	const build = async (dir: string, trash: { enabled: boolean; retentionDays: number; maxTotalMiB: number; roots: string[] }) => {
		const config = fakeConfig(dir);
		config.adminUserids = ["admin"];
		config.delete.trash = { ...trash };
		const runtime = await createBotRuntime(config, "test-key-no-network");
		const toolset = buildChatToolset(config);
		const key = "bot:u:admin";
		const resource = await createChatResource(config, runtime, {
			key, meta: { isGroup: false, fromUserid: "admin" }, trust: trustFor(meta, config) as "admin", toolset,
		});
		return { config, resource };
	};

	const off = await build(dirOff, { enabled: false, retentionDays: 7, maxTotalMiB: 0, roots: [] });
	const on = await build(dirOn, { enabled: true, retentionDays: 7, maxTotalMiB: 0, roots: [path.join(dirOn, "ws")] });
	try {
		const toolNames = (session: AgentSession) => session.agent.state.tools.map((tool) => tool.name).sort();
		assert.deepEqual(toolNames(on.resource.session as AgentSession), toolNames(off.resource.session as AgentSession),
			"trash on/off 工具可见性完全一致（trash 不注入任何模型侧工具）");
		// system prompt：归一 stateDir 路径后逐字节一致（trash 不注入任何提示文本）
		const normalize = (text: string, dir: string): string => text.split(dir).join("<SD>");
		const promptOff = normalize((off.resource.session as AgentSession).systemPrompt ?? "", dirOff);
		const promptOn = normalize((on.resource.session as AgentSession).systemPrompt ?? "", dirOn);
		assert.equal(promptOn, promptOff, "trash on/off system prompt 逐字节一致");
	} finally {
		await off.resource.session.dispose();
		await on.resource.session.dispose();
		off.resource.shutdown?.();
		on.resource.shutdown?.();
	}
});

test("e2e: trash on 装配——审批卡面带 ♻ 可恢复标注（T024 serve-approval 单点注入；TC-0013/BEH-022）", async (t) => {
	// 夹具缺陷修正（RED 复核 2026-12-24）：tmpdir() 在 macOS = /var/folders/…，而 /var 与
	// /private/var 属 captureVerdict protectedSystemRoots（BR-002 受保护目标永不 trash 化，
	// 「任何配置不可越」红线）——该落位下 verdict 结构性恒为 protected，♻ 可恢复标注不可能
	// 出现，原 RED 归因「装配未接线」不成立。改用 homedir 落位（trash-doctor.test.ts 同款
	// 先例，非保护根），使本用例真正检验装配链标注行为。
	const dir = mkdtempSync(path.join(homedir(), "mpb-e2e-trash-on-card-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	writeFileSync(path.join(dir, "c.txt"), "C");
	const { gate, pushes, cleanup } = await buildStack(dir, { enabled: true, retentionDays: 7, roots: [dir] });
	try {
		await gate.request(meta, "rm c.txt", { snapshot: { workspaceRoot: dir, cwd: dir, backend: "local", timeoutMs: 10_000 } });
		assert.equal(pushes.length, 1, "卡片直推一次");
		const card = pushes[0]![1];
		assert.ok(card.includes("影响预览：将影响"), "现状影响预览保留");
		assert.match(card, /♻ 可恢复：trash 保留 7 天/, "on 态卡面带可恢复标注（BR-007；真实装配链 assessPendingRisk → impactPreview）");
	} finally { await cleanup(); }
});
