/**
 * OBSP-1（GATE2 跨批缺陷 HIGH）装配级断言：生产 buildManagedTools 的 ManagedInvocation
 * 不再占位——模型侧 skill_manage 显式批准 → 真实安装/变更落盘。
 *
 * 修复前：tool-assembly.ts 生产装配 `execute: async () => ({ text: "" })` 占位，批准后
 * invokeDirect 落到占位 → 回执 succeeded 但实际变更 0（测试自建实例注入真实 execute 故未暴露）。
 * 修复后：execute 按 toolId 路由 skillCatalog.manage(confirmed: true)。
 * 章程 IV：集成能力必须有真实装配断言——本文件即「批准 → 真实安装」链路的装配级钉子。
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { buildManagedTools, type ManagedToolsOptions } from "../../src/chat/tool-assembly.ts";
import { SkillVersionStore } from "../../src/chat/skill-versions.ts";
import { readRuntimeSection, updateRuntimeSection } from "../../src/config/runtime-config.ts";
import type { ApprovalBinding } from "../../src/agent/tool-invocation.ts";
import { fakeConfig } from "../helpers.ts";

type ToolLike = { execute: (id: string, params: unknown) => Promise<{ content?: Array<{ text?: string }>; details?: unknown }> };

interface CapturedRequest {
	binding: ApprovalBinding;
	approve: (scope: "once" | "session" | "always") => Promise<unknown>;
}

/** 装配 + 发起一次 skill_manage 请求；requestManagedApproval 触发时 resolve（生产装配闭包真接线）。 */
async function issueSkillManage(config: ReturnType<typeof fakeConfig>, chatKey: string, params: Record<string, unknown>): Promise<{ request: CapturedRequest; ackText: string }> {
	let request: CapturedRequest | undefined;
	const options: ManagedToolsOptions = {
		config,
		scope: { entry: "wecom", subject: "u-admin", botId: "demo", trust: "admin" },
		chatKey,
		fromUserid: "u-admin",
		hasApprovalChannel: true,
		requestManagedApproval: (req) => {
			request = req as unknown as CapturedRequest;
			return "已提交审批，等待用户确认。";
		},
		isTerminal: false,
	};
	const managed = buildManagedTools(options);
	assert.ok(managed, "privileged 会话应有受管工具集");
	const skillManage = managed.direct.find((tool) => tool.name === "skill_manage") as unknown as ToolLike;
	assert.ok(skillManage, "skill_manage 应注入");
	if (params.op === "install") {
		const skillView = [...managed.direct, ...managed.deferred].find((tool) => tool.name === "skill_view") as unknown as ToolLike;
		assert.ok(skillView);
		const preview = await skillView.execute("preview", { name: params.name, sourceId: params.sourceId });
		const { fingerprint } = (preview.details ?? {}) as { fingerprint?: string };
		assert.match(fingerprint ?? "", /^[a-f0-9]{64}$/);
		params = { ...params, fingerprint };
	}
	const result = await skillManage.execute("call-1", params);
	const ackText = result.content?.[0]?.text ?? "";
	assert.ok(request, ackText);
	return { request, ackText };
}

function seedSource(stateDir: string, name: string): void {
	const sourceRoot = path.join(stateDir, "test-sources");
	mkdirSync(path.join(sourceRoot, name), { recursive: true, mode: 0o700 });
	writeFileSync(path.join(sourceRoot, name, "SKILL.md"), `---\nname: ${name}\ndescription: demo\n---\n\n# Demo\n\n正文。\n`, { mode: 0o600 });
	updateRuntimeSection(stateDir, "skills", (current) => {
		const base = (current && typeof current === "object" && !Array.isArray(current) ? { ...(current as Record<string, unknown>) } : {}) as Record<string, unknown>;
		base.sources = [{ id: "testsrc", root: sourceRoot, scope: "shared" }];
		return base;
	});
}

test("OBSP-1：生产装配——skill_manage install 批准后真实安装（skill 目录落盘）", async () => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-obsp1-"));
	const config = fakeConfig(dir);
	try {
		seedSource(dir, "demo-skill");
		seedSource(dir, "sibling-skill");
		const { request } = await issueSkillManage(config, "demo:u:admin", { op: "install", name: "demo-skill", sourceId: "testsrc" });
		assert.ok(request.binding.approvalId, "应生成一次性审批 ID");
		assert.ok(!existsSync(path.join(config.stateDir, "skills", "demo-skill")), "批准前不得真实安装（0 写入）");
		const receipt = await request.approve("once") as { status?: string; summary?: string };
		assert.equal(receipt.status, "succeeded");
		assert.ok(existsSync(path.join(config.stateDir, "skills", "demo-skill", "SKILL.md")), "批准后 SKILL.md 必须真实落盘（OBSP-1 修复点）");
		assert.ok(!existsSync(path.join(config.stateDir, "skills", "sibling-skill")));
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("OBSP-1：生产装配——archive 批准后进入归档名单（config.json skills.archived）", async () => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-obsp1b-"));
	const config = fakeConfig(dir);
	try {
		seedSource(dir, "arch-skill");
		const installed = await issueSkillManage(config, "demo:u:admin2", { op: "install", name: "arch-skill", sourceId: "testsrc" });
		await installed.request.approve("once");
		assert.ok(existsSync(path.join(config.stateDir, "skills", "arch-skill", "SKILL.md")));
		// archive/rollback 作用于版本仓储（既有语义）：先造一条已激活版本，再经生产装配批准归档。
		const store = new SkillVersionStore(dir);
		const staged = await store.stage({ name: "arch-skill", title: "t", summary: "s", draft: "body", owner: "demo:u:admin2", scope: "global" }) as { version: string };
		await store.markTested("demo:u:admin2", "arch-skill", staged.version, "ok");
		await store.activate("demo:u:admin2", "arch-skill", staged.version);
		const archived = await issueSkillManage(config, "demo:u:admin2", { op: "archive", name: "arch-skill" });
		const receipt = await archived.request.approve("once") as { status?: string };
		assert.equal(receipt.status, "succeeded");
		const section = readRuntimeSection<{ archived?: unknown }>(dir, "skills", {});
		assert.ok(Array.isArray(section.archived) && (section.archived as string[]).includes("arch-skill"), "归档名单必须真实更新");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
