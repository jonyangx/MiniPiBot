/**
 * BRD-051 R1：/inbox 收件箱纯函数层单测（src/ops/inbox-status.ts）。
 * 排序（expires 升序、Orca 殿后）/脱敏（redactText+scrubTaskText）/空态明示/
 * 跨主体隔离（pendingAsks originChatKey）/Orca 必要标识语法/count 口径（不含审阅项）。
 * 命令门禁与忙时直答在 test/e2e-inbox.test.ts 装配层覆盖。
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { ApprovalGate, type ApprovalMessage } from "../../src/chat/approval.ts";
import { ClarifyService } from "../../src/chat/clarify.ts";
import { TaskInteractionStore } from "../../src/chat/task-interaction.ts";
import { fakeConfig } from "../helpers.ts";
import { inboxStatus } from "../../src/ops/inbox-status.ts";
import { orcaActionId } from "../../src/ops/orca-bridge.ts";

const KEY_A = "bot:u:admin-a";
const KEY_B = "bot:u:admin-b";
const metaA: ApprovalMessage = { chatKey: KEY_A, fromUserid: "admin-a", isGroup: false };

interface Fixture {
	stateDir: string;
	gate: ApprovalGate;
	store: TaskInteractionStore;
	clarify: ClarifyService;
	/** 种 Orca 桥状态（readBridgeState 强校验：seen 数组 + pendingAsks 五字段全 string）。 */
	seedAsks: (asks: unknown[], tracked?: unknown[]) => void;
	config: ReturnType<typeof fakeConfig>;
}

function fixture(t: { after: (fn: () => void) => void }, bridgeEnabled = false): Fixture {
	const stateDir = mkdtempSync(path.join(tmpdir(), "mpb-inbox-"));
	t.after(() => rmSync(stateDir, { recursive: true, force: true }));
	const config = fakeConfig(stateDir);
	config.adminUserids = ["admin-a", "admin-b"];
	config.orca.bridgeEnabled = bridgeEnabled;
	const gate = new ApprovalGate({
		stateDir,
		isAllowed: ({ fromUserid, isGroup }) => !isGroup && (fromUserid === "admin-a" || fromUserid === "admin-b"),
		execute: async (command) => `out:${command}`,
		pendingTtlMs: 300_000,
	});
	const store = new TaskInteractionStore({ stateDir });
	const clarify = new ClarifyService({ store, push: () => {} });
	const seedAsks = (asks: unknown[], tracked: unknown[] = []) => {
		writeFileSync(path.join(stateDir, "orca-bridge.json"), JSON.stringify({ seen: [], tracked, pendingAsks: asks }));
	};
	return { stateDir, gate, store, clarify, seedAsks, config };
}

test("空态：零阻塞零审阅 → 精确空态文案，count=0", async (t) => {
	const f = fixture(t);
	const box = inboxStatus({ config: f.config, chatKey: KEY_A });
	assert.equal(box.count, 0);
	assert.equal(await box.render(), "当前没有任何待你裁决或审阅的事项。");
});

test("排序：剩余 TTL 升序（澄清 < 快到期审批 < 慢到期审批），Orca（Infinity）恒殿后", async (t) => {
	const f = fixture(t, true);
	await f.gate.request(metaA, "cmd-a-slow", { ttlMs: 300_000 }); // #1
	await f.gate.request(metaA, "cmd-b-fast", { ttlMs: 60_000 }); // #2
	f.store.createClarification(KEY_A, { question: "选哪个方案", choices: ["A"], ttlMs: 30_000 });
	f.seedAsks([{ msgId: "mail-1", type: "question", title: "Orca 任务卡", summary: "等待答复", pushedAt: new Date().toISOString() }]);
	const box = inboxStatus({ config: f.config, chatKey: KEY_A, approvalGate: f.gate, clarify: f.clarify });
	assert.equal(box.count, 4, "阻塞项恰 4");
	const rendered = await box.render();
	const at = (s: string) => rendered.indexOf(s);
	const clarifyId = f.store.listPendingClarifications(KEY_A)[0]!.id.slice(0, 8);
	assert.ok(at(`澄清 ${clarifyId}`) >= 0, "澄清行在渲染中");
	assert.ok(at("cmd-b-fast") >= 0 && at("cmd-a-slow") >= 0, "两审批行均在");
	assert.ok(at(`澄清 ${clarifyId}`) < at("cmd-b-fast"), "澄清（30s）先于快到期审批（60s）");
	assert.ok(at("cmd-b-fast") < at("cmd-a-slow"), "快到期先于慢到期");
	assert.ok(at("cmd-a-slow") < at("Orca ·"), "Orca（无期限）殿后");
});

test("脱敏：sk- 密钥 → [REDACTED:key]；tmp 路径 → tmp/[路径]；stateDir 前缀 → <stateDir> 字面量", async (t) => {
	const f = fixture(t);
	// 注意：审批 title 先按 80 字符截断再 scrub——种子须保证敏感形态落在截断线内（长 stateDir
	// 路径拼进命令会被截掉 /tmp/ 段导致 scrub 不命中，故 tmp 形态用短路径、stateDir 前缀用澄清 question）。
	await f.gate.request(metaA, "echo sk-abc123456789 > /tmp/leak.txt", { ttlMs: 300_000 });
	f.store.createClarification(KEY_A, { question: `凭据存在 ${f.stateDir}/secrets.bin 吗`, choices: [], ttlMs: 300_000 });
	const box = inboxStatus({ config: f.config, chatKey: KEY_A, approvalGate: f.gate, clarify: f.clarify });
	const rendered = await box.render();
	assert.ok(rendered.includes("[REDACTED:key]"), "sk- 密钥形态已擦除");
	assert.ok(!rendered.includes("sk-abc123456789"), "原密钥串不出现");
	assert.ok(rendered.includes("tmp/[路径]"), "tmp 路径整段掩码");
	assert.ok(!rendered.includes("/tmp/leak.txt"), "原 tmp 路径不出现");
	assert.ok(rendered.includes("<stateDir>/secrets.bin"), "stateDir 前缀归一为字面量");
	assert.ok(!rendered.includes(f.stateDir), "stateDir 真实路径不出现");
});

test("跨主体：originChatKey 绑定条目仅发起人可见；无 origin 条目广播可见；审批按 chatKey 隔离", async (t) => {
	const f = fixture(t, true);
	await f.gate.request(metaA, "only-for-admin-a", { ttlMs: 300_000 });
	f.seedAsks([
		{ originChatKey: KEY_A, msgId: "mail-owned", type: "question", title: "专属事项", summary: "仅 A", pushedAt: new Date().toISOString() },
		{ msgId: "mail-broadcast", type: "question", title: "广播事项", summary: "人人可见", pushedAt: new Date().toISOString() },
	]);
	const boxA = inboxStatus({ config: f.config, chatKey: KEY_A, approvalGate: f.gate });
	const boxB = inboxStatus({ config: f.config, chatKey: KEY_B, approvalGate: f.gate });
	const renderedA = await boxA.render();
	const renderedB = await boxB.render();
	assert.equal(boxA.count, 3, "A 可见：1 审批 + 专属 + 广播");
	assert.equal(boxB.count, 1, "B 仅见广播条目");
	assert.ok(renderedA.includes("专属事项") && renderedA.includes("广播事项"));
	assert.ok(!renderedB.includes("专属事项"), "B 不见 A 专属条目");
	assert.ok(renderedB.includes("广播事项"));
	assert.ok(!renderedB.includes("/approve"), "B 不见 A 的审批行");
});

test("Orca 标识语法：question→reply、escalation→allow·deny（均嵌 8 位短 ID）、agentWait→/orca status 且不嵌 ID", async (t) => {
	const f = fixture(t, true);
	f.seedAsks([
		{ msgId: "mail-q", type: "question", title: "要澄清", summary: "需要答复", pushedAt: new Date().toISOString() },
		{ msgId: "mail-e", type: "escalation", title: "要提权", summary: "需要批准", pushedAt: new Date().toISOString() },
		{ msgId: "wait:dispatch-9", type: "agentWait", title: "停在人答", summary: "盲区等待", pushedAt: new Date().toISOString() },
	], [{ dispatchId: "dispatch-9", taskId: "t9", title: "任务九", registeredAt: new Date().toISOString(), lastAgentWait: new Date().toISOString() }]);
	const box = inboxStatus({ config: f.config, chatKey: KEY_A });
	const rendered = await box.render();
	assert.equal(box.count, 3, "agentWait 兜底行被 waits 集合去重");
	assert.ok(rendered.includes(`/orca reply ${orcaActionId("mail-q")} <答复>`), "question → reply 语法嵌短 ID");
	assert.ok(rendered.includes(`/orca allow ${orcaActionId("mail-e")} · /orca deny ${orcaActionId("mail-e")}`), "escalation → allow/deny 语法嵌短 ID");
	assert.ok(rendered.includes("/orca status"), "agentWait → /orca status");
	assert.equal(rendered.split("/orca status").length - 1, 1, "agentWait 兜底行不重复出现");
});

test("count 口径：只数阻塞动作，审阅候选（记忆/经验/Skill）不计数且单列待审阅区", async (t) => {
	const f = fixture(t);
	await f.gate.request(metaA, "one-blocking", { ttlMs: 300_000 });
	const box = inboxStatus({
		config: f.config,
		chatKey: KEY_A,
		approvalGate: f.gate,
		memoryCandidates: { pendingCount: () => 2 },
		router: { pendingExperienceCount: async () => 3 },
		skillEvolution: { reviewCount: async () => 1 },
	});
	assert.equal(box.count, 1, "count 仅含阻塞项");
	const rendered = await box.render();
	assert.ok(rendered.includes("待审阅"));
	assert.ok(rendered.includes("记忆 2 · /memory"));
	assert.ok(rendered.includes("编码经验 3 · /experience"));
	assert.ok(rendered.includes("Skill 1 · /skill versions · /skill review"));
	assert.ok(!rendered.includes("自修"), "selfRepair 关闭时无自修行");
});
