/**
 * BRD-050 R3+R4 验收回归（todos P1「审批减负」）：
 * R3 脚本风险与修订差异：
 * - assessScriptRisk 逐行静态聚合最高档 + 删除行影响预览（与命令卡同源）+ 动态路径诚实标注；
 * - 脚本审批卡风险预览行（与命令卡同一 riskLine 形态，低风险零新增文案）；
 * - superseded 修订增量：小改内联行级 diff（-/+ 行），大改只给行数（完整脚本恒保留）。
 * R4 任务绑定信封：
 * - 命中时任务活跃 → TTL 顺延（绝对总寿命 4h 硬封顶）；
 * - 命中时任务不活跃 → 即焚（终态自愈，fail-closed）+ describe 展示焚毁说明；
 * - 命中上限 50 → 第 51 次失效回退逐条审批；orca 信封同护栏；
 * - 未注入探针 → 现状行为（仅 TTL，无焚毁）。
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { MAX_ENVELOPE_HITS, MAX_ENVELOPE_LIFETIME_MS, ApprovalEnvelopes, type TaskPlan } from "../../src/chat/approval-envelope.ts";
import { assessScriptRisk } from "../../tools/risk.ts";
import { ApprovalGate, type ApprovalMessage, type ApprovalOutcomeEvent } from "../../src/chat/approval.ts";

const meta: ApprovalMessage = { chatKey: "bot:u:admin", fromUserid: "admin", isGroup: false };
const lowRisk: { risk: "low"; reversible: true; category: "process" } = { risk: "low", reversible: true, category: "process" };

/* ---------------- R3：assessScriptRisk ---------------- */

test("R3 assessScriptRisk：低风险零预览；删除行聚最高档+影响预览；动态路径诚实标注；preview:false 停逐行展开", async () => {
	const cwd = mkdtempSync(path.join(tmpdir(), "mpb-r3-script-"));
	try {
		mkdirSync(path.join(cwd, "build", "dist"), { recursive: true });
		// 低风险脚本：零 impact（卡面逐字节现状）
		const low = await assessScriptRisk("echo hello\nls -la\n", cwd);
		assert.equal(low.risk.risk, "low");
		assert.equal(low.impact, undefined);
		// 删除行：风险非低 + 影响预览列出已存在目标（expandGlob 字面命中）
		const del = await assessScriptRisk("echo start\nrm -rf build/dist\necho done\n", cwd);
		assert.notEqual(del.risk.risk, "low");
		assert.ok(del.impact?.includes("将影响"), `删除行影响预览进卡，got: ${del.impact}`);
		// 动态路径：无法静态展开 → 诚实标注（fail-closed 不虚报低风险）
		const dyn = await assessScriptRisk('rm -rf "$CACHE_DIR/objs"\n', cwd);
		assert.ok(dyn.impact?.includes("含动态路径"), `动态标注缺失，got: ${dyn.impact}`);
		// 非本地后端（preview:false）：不逐行展开影响预览，风险档与动态标注保留
		const noPreview = await assessScriptRisk("rm -rf build/dist\n", cwd, {}, { preview: false });
		assert.notEqual(noPreview.risk.risk, "low");
		assert.ok(!noPreview.impact?.includes("将影响"), "preview=false 停逐行展开");
		// 多删除行汇总 ≤3 行
		mkdirSync(path.join(cwd, "a"), { recursive: true });
		mkdirSync(path.join(cwd, "b"), { recursive: true });
		mkdirSync(path.join(cwd, "c"), { recursive: true });
		mkdirSync(path.join(cwd, "d"), { recursive: true });
		const many = await assessScriptRisk("rm -rf a\nrm -rf b\nrm -rf c\nrm -rf d\n", cwd);
		const hits = (many.impact?.match(/将影响/g) ?? []).length;
		assert.equal(hits, 3, "影响预览汇总封顶 3 行");
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
});

/* ---------------- R3：脚本卡风险行 + superseded 修订增量 ---------------- */

interface Fixture {
	stateDir: string;
	box: ApprovalGate;
	calls: string[];
	outcomes: ApprovalOutcomeEvent[];
}

function fixture(t: TestContext): Fixture {
	const stateDir = mkdtempSync(path.join(tmpdir(), "mpb-r3r4-gate-"));
	t.after(() => rmSync(stateDir, { recursive: true, force: true }));
	const calls: string[] = [];
	const outcomes: ApprovalOutcomeEvent[] = [];
	const box = new ApprovalGate({
		stateDir,
		isAllowed: ({ fromUserid, isGroup }) => !isGroup && fromUserid === "admin",
		execute: async (command) => { calls.push(command); return `out:${command}`; },
		onOutcome: (event) => outcomes.push(event),
	});
	t.after(() => box.close());
	return { stateDir, box, calls, outcomes };
}

test("R3 脚本卡：删除脚本风险预览行进卡；低风险脚本卡零新增文案（现状逐字节）", async (t) => {
	const fx = fixture(t);
	const dangerous = (await fx.box.request(meta, "rm -rf old-cache\necho cleaned", { kind: "script" }))!;
	assert.match(dangerous, /影响预览/, "脚本卡风险预览行（与命令卡同一 riskLine 形态）");
	assert.match(dangerous, /标记原因/, "卡结构保持");
	const mild = (await fx.box.request(meta, "echo only-echo", { kind: "script" }))!;
	assert.ok(!mild.includes("影响预览"), "低风险脚本卡零新增文案");
	assert.ok(!mild.includes("风险"), "低风险脚本卡无风险徽章");
});

test("R3 superseded 修订增量：占比 ≤50% 且 ≤20 行内联 -/+ diff；大改只给行数、完整脚本恒保留", async (t) => {
	const fx = fixture(t);
	// 大改：10 行全换（占比 100% > 50%）→ 行数形态
	const bigA = Array.from({ length: 10 }, (_, i) => `echo line-${i}`).join("\n");
	const bigB = Array.from({ length: 10 }, (_, i) => `echo alt-${i}`).join("\n");
	await fx.box.request(meta, bigA, { kind: "script" });
	const bigCard = (await fx.box.request(meta, bigB, { kind: "script" }))!;
	assert.match(bigCard, /已替换你之前的待批请求（脚本 #\d+）/);
	assert.match(bigCard, /修订规模：新增 10 行 \/ 删除 10 行/);
	assert.ok(!bigCard.includes("修订增量"), "大改不内联 diff");
	assert.match(bigCard, /echo alt-0/, "完整脚本恒在卡内");
	// 小改：10 行改 2 行（变更 4/20 = 20% ≤ 50%）→ 内联 -/+ 行
	const lines = Array.from({ length: 10 }, (_, i) => `echo step-${i}`);
	const smallA = lines.join("\n");
	const smallB = lines.map((l, i) => (i === 3 ? "echo step-3-fixed" : i === 7 ? "echo step-7-fixed" : l)).join("\n");
	await fx.box.request(meta, smallA, { kind: "script" });
	const smallCard = (await fx.box.request(meta, smallB, { kind: "script" }))!;
	assert.match(smallCard, /修订增量（\+2 行 \/ -2 行）：/);
	assert.match(smallCard, /- echo step-3/, "被删行进 diff");
	assert.match(smallCard, /\+ echo step-3-fixed/, "新增行进 diff");
	assert.ok(!smallCard.includes("修订规模"), "小改不走行数形态");
	// 同文重提交：无增量块（无变更不贴 diff）
	const sameCard = (await fx.box.request(meta, smallB, { kind: "script" }))!;
	assert.ok(!sameCard.includes("修订增量"), "同文替换不贴增量块");
	assert.match(sameCard, /已替换你之前的待批请求（脚本 #\d+）/);
});

/* ---------------- R4：任务绑定信封 ---------------- */

function planOf(goal: string, expectedCommands: string[]): TaskPlan {
	return { goal, steps: [], expectedCommands, paths: ["."] };
}

test("R4 信封续期：任务活跃命中顺延 TTL；绝对总寿命 4h 硬封顶", () => {
	let now = 1_000_000;
	let active = true;
	const ws = mkdtempSync(path.join(tmpdir(), "mpb-r4-renew-"));
	try {
		const envelopes = new ApprovalEnvelopes({ now: () => now, taskActive: () => active });
		const env = envelopes.register("bot:u:r4a", planOf("构建", ["npm run build"]), ws)!;
		assert.ok(env, "任务活跃时注册成功");
		const ttl = env.expires - now;
		assert.equal(ttl, 30 * 60_000, "初始 TTL 30min");
		// 29min 后命中（任务仍活跃）：顺延回满 30min
		now += 29 * 60_000;
		const hit = envelopes.allows("bot:u:r4a", "npm run build --silent", ws, lowRisk);
		assert.ok(hit, "活跃命中放行");
		assert.equal(hit!.expires - now, 30 * 60_000, "命中顺延 TTL");
		// 推进到绝对总寿命边界之外：续期被 4h 封顶
		now = env.createdAt + MAX_ENVELOPE_LIFETIME_MS - 60_000;
		const capped = envelopes.allows("bot:u:r4a", "npm run build --silent", ws, lowRisk);
		assert.ok(capped, "寿命边界内仍放行");
		assert.equal(capped!.expires, env.createdAt + MAX_ENVELOPE_LIFETIME_MS, "续期封顶于 createdAt+4h");
		// 超过绝对总寿命：即使任务仍活跃也不再放行
		now = env.createdAt + MAX_ENVELOPE_LIFETIME_MS + 1;
		assert.equal(
			envelopes.allows("bot:u:r4a", "npm run build --silent", ws, lowRisk),
			undefined, "绝对总寿命外恒失效",
		);
	} finally {
		rmSync(ws, { recursive: true, force: true });
	}
});

test("R4 终态自愈即焚：命中时任务不活跃 → 即焚 + describe 焚毁说明；活跃任务恢复需重新注册", () => {
	let now = 1_000_000;
	let active = true;
	const ws = mkdtempSync(path.join(tmpdir(), "mpb-r4-burn-"));
	try {
		const envelopes = new ApprovalEnvelopes({ now: () => now, taskActive: () => active });
		envelopes.register("bot:u:r4b", planOf("构建", ["npm run build"]), ws);
		// 任务结算（终态）后 end() 未达（异常路径）：下一次命中尝试自愈焚毁
		active = false;
		assert.equal(
			envelopes.allows("bot:u:r4b", "npm run build", ws, lowRisk),
			undefined, "终态后命中即焚不放行",
		);
		assert.equal(envelopes.active("bot:u:r4b"), undefined, "信封已焚毁");
		const described = envelopes.describe("bot:u:r4b") ?? "";
		assert.match(described, /已随任务结束焚毁/, "describe 展示焚毁说明");
		// 任务复活（新委派在途）：旧信封不复活——重新注册才生效，焚毁说明被新注册清掉
		active = true;
		assert.equal(envelopes.describe("bot:u:r4b")?.includes("焚毁"), true, "10min 窗口内说明仍可见");
		envelopes.register("bot:u:r4b", planOf("构建二", ["npm run build"]), ws);
		assert.ok(!envelopes.describe("bot:u:r4b")?.includes("焚毁"), "新注册清焚毁说明");
		assert.ok(envelopes.allows("bot:u:r4b", "npm run build", ws, lowRisk), "新信封照常放行");
	} finally {
		rmSync(ws, { recursive: true, force: true });
	}
});

test("R4 命中上限：恰 50 次放行、第 51 次失效回退逐条审批 + describe 上限说明；orca 信封同护栏", () => {
	const now = () => 1_000_000;
	const ws = mkdtempSync(path.join(tmpdir(), "mpb-r4-cap-"));
	try {
		const envelopes = new ApprovalEnvelopes({ now });
		envelopes.register("bot:u:r4c", planOf("批量构建", ["npm run build"]), ws);
		for (let i = 0; i < MAX_ENVELOPE_HITS; i++) {
			assert.ok(envelopes.allows("bot:u:r4c", "npm run build", ws, lowRisk), `第 ${i + 1} 次命中放行`);
		}
		assert.equal(envelopes.allows("bot:u:r4c", "npm run build", ws, lowRisk), undefined, "第 51 次失效");
		assert.match(envelopes.describe("bot:u:r4c") ?? "", /已达 50 次自动放行上限/, "describe 上限说明");
		assert.match(envelopes.describe("bot:u:r4c") ?? "", /恢复逐条审批/, "说明含回退口径");
		// orca 信封同护栏
		const orca = envelopes.registerOrca("bot:u:r4c", { goal: "派发批", families: ["worker-start"] });
		assert.ok(orca, "orca 信封注册");
		for (let i = 0; i < MAX_ENVELOPE_HITS; i++) {
			assert.ok(envelopes.allowsOrca("bot:u:r4c", "worker-start"), `orca 第 ${i + 1} 次命中`);
		}
		assert.equal(envelopes.allowsOrca("bot:u:r4c", "worker-start"), undefined, "orca 第 51 次失效");
		assert.match(envelopes.describe("bot:u:r4c") ?? "", /Orca 派发信封.*已达 50 次自动放行上限/, "orca 上限说明");
	} finally {
		rmSync(ws, { recursive: true, force: true });
	}
});

test("R4 未注入探针：现状行为不变（仅 TTL，不焚毁不续期）；registerOrca 无探针依赖", () => {
	let now = 1_000_000;
	const ws = mkdtempSync(path.join(tmpdir(), "mpb-r4-legacy-"));
	try {
		const envelopes = new ApprovalEnvelopes({ now: () => now });
		const env = envelopes.register("bot:u:r4d", planOf("构建", ["npm run build"]), ws)!;
		// 「会话无任务」形态下命中照常放行（无探针 = 无绑定语义，终端/单测现状）
		now += 29 * 60_000;
		assert.ok(envelopes.allows("bot:u:r4d", "npm run build", ws, lowRisk), "无探针不焚毁");
		assert.equal(env!.expires, env!.createdAt + 30 * 60_000, "无探针不续期");
		assert.ok(!(envelopes.describe("bot:u:r4d") ?? "").includes("焚毁"), "无焚毁说明（信封仍生效）");
	} finally {
		rmSync(ws, { recursive: true, force: true });
	}
});

/* ---------------- BRD-052 R7：ease 答复信封 ---------------- */

test("BRD-052 R7 registerEase/allowsEase：族+sessionId 严格钉面；错族/错会话不命中；voidEase/voidAll 生效；describe 展示", () => {
	let now = 1_000_000;
	const envelopes = new ApprovalEnvelopes({ now: () => now });
	const env = envelopes.registerEase("bot:u:ease1", { goal: "回答场景澄清并精修", sessionId: "sess-abc-123" });
	assert.ok(env, "ease 信封注册");
	// 命中：族 + sessionId 严格相等
	assert.ok(envelopes.allowsEase("bot:u:ease1", "task answer", "sess-abc-123"), "同族同会话命中");
	assert.ok(envelopes.allowsEase("bot:u:ease1", "session answer", "sess-abc-123"), "session answer 族命中");
	// 不命中：错族（高危族结构性排除）、错会话、其它 chatKey
	assert.equal(envelopes.allowsEase("bot:u:ease1", "task create", "sess-abc-123"), undefined, "task create 不在答复族");
	assert.equal(envelopes.allowsEase("bot:u:ease1", "task answer", "sess-other"), undefined, "错 sessionId 不命中");
	assert.equal(envelopes.allowsEase("bot:u:other", "task answer", "sess-abc-123"), undefined, "其它 chatKey 不命中");
	// describe 展示 ease 信封（钉面 sessionId）
	const d = envelopes.describe("bot:u:ease1") ?? "";
	assert.ok(d.includes("Ease"), `describe 展示 ease 信封: ${d}`);
	// voidEase：显式作废（/stop 等价面）
	envelopes.voidEase("bot:u:ease1");
	assert.equal(envelopes.allowsEase("bot:u:ease1", "task answer", "sess-abc-123"), undefined, "voidEase 后不命中");
	// voidAll 同时作废 ease 信封（重新注册后）
	const env2 = envelopes.registerEase("bot:u:ease1", { goal: "再次答复", sessionId: "sess-abc-123" });
	assert.ok(env2);
	envelopes.voidAll();
	assert.equal(envelopes.allowsEase("bot:u:ease1", "task answer", "sess-abc-123"), undefined, "voidAll 覆盖 ease 信封");
});

test("BRD-052 R7 ease 信封命中上限：第 51 次失效回退逐条审批；TTL 过期不命中", () => {
	let now = 1_000_000;
	const envelopes = new ApprovalEnvelopes({ now: () => now });
	envelopes.registerEase("bot:u:ease2", { goal: "长会话答复", sessionId: "sess-long" });
	for (let i = 0; i < MAX_ENVELOPE_HITS; i++) {
		assert.ok(envelopes.allowsEase("bot:u:ease2", "task answer", "sess-long"), `第 ${i + 1} 次命中`);
	}
	assert.equal(envelopes.allowsEase("bot:u:ease2", "task answer", "sess-long"), undefined, "第 51 次失效");
	assert.match(envelopes.describe("bot:u:ease2") ?? "", /已达 50 次自动放行上限/, "上限说明进 describe");
	// TTL 过期（30min 缺省）
	now += 31 * 60_000;
	envelopes.registerEase("bot:u:ease3", { goal: "短期答复", sessionId: "sess-ttl" });
	now += 31 * 60_000;
	assert.equal(envelopes.allowsEase("bot:u:ease3", "task answer", "sess-ttl"), undefined, "TTL 过期不命中");
});
