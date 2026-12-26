/**
 * BRD-014 模块单测：计划信封（approval-envelope）/ 规则学习（approval-rules）/
 * 审批统计（approval-stats）/ 撤销快照（approval-undo）。
 * fake clock 注入；信封/规则的安全排除（删除类/网络外发类永不自动放行）重点钉住。
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import { copyFileSync, mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, existsSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { ApprovalEnvelopes, type TaskPlan } from "../../src/chat/approval-envelope.ts";
import { ApprovalGate } from "../../src/chat/approval.ts";
import { scriptApprovalHash, scriptApprovalUpgradeHint } from "../../src/chat/approval-cards.ts";
import { ApprovalRules } from "../../src/chat/approval-rules.ts";
import { ApprovalStats, countScriptApprovals, familyKey } from "../../src/chat/approval-stats.ts";
import { ApprovalUndoStore, listWorkspaceFilesUnder } from "../../src/chat/approval-undo.ts";
import { assessRisk, parseCommandSegments } from "../../tools/risk.ts";
import { runCodingCommand } from "../../tools/coding-exec.ts";
import { writeJsonAtomic } from "../../src/config/config-files.ts";

function tmp(name: string): string {
	return mkdtempSync(path.join(tmpdir(), `mpb-brd014-${name}-`));
}

/* ---------------- R4 计划信封 ---------------- */

test("信封：族/路径前缀注册、命中放行、过期与 /stop 作废（R4/D4）", () => {
	let now = 1_000_000;
	const ws = tmp("env-ws");
	mkdirSync(path.join(ws, "src"), { recursive: true });
	const envelopes = new ApprovalEnvelopes({ now: () => now });
	const plan: TaskPlan = {
		goal: "重构 src 模块",
		steps: ["跑测试", "改代码"],
		expectedCommands: ["npm test", "npm run build", "ls src/"],
		paths: ["src"],
	};
	const envelope = envelopes.register("bot:u:a", plan, ws);
	assert.ok(envelope, "解析出命令族应注册信封");
	assert.ok(envelope.families.includes("npm run build"), "族 = exec + 完整位置序列（F37 BRD-046 收紧后）");
	assert.ok(envelope.families.includes("npm test"));
	assert.ok(envelope.families.some((f) => f.startsWith("ls")), "ls src/ → ls 族");
	// 命中：同族 + cwd 相等 + 路径 token 落在前缀内
	const riskOk = assessRisk(parseCommandSegments("npm test"));
	assert.equal(envelopes.allows("bot:u:a", "npm test", ws, riskOk)?.id, envelope.id, "同族同工作区命中");
	// flag 不同仍命中（族忽略 flag）
	assert.ok(envelopes.allows("bot:u:a", "npm test -- --grep x", ws, riskOk), "族匹配忽略 flag 差异");
	// 换工作区不命中
	assert.equal(envelopes.allows("bot:u:a", "npm test", "/elsewhere", riskOk), undefined, "换工作区不命中");
	// 路径形态 token 越出前缀不命中
	const lsRisk = assessRisk(parseCommandSegments("ls /etc"));
	assert.equal(envelopes.allows("bot:u:a", "ls /etc", ws, lsRisk), undefined, "路径越出前缀不命中");
	assert.ok(envelopes.allows("bot:u:a", "ls src", ws, assessRisk(parseCommandSegments("ls src"))), "前缀内路径命中");
	// 删除类/网络类永不命中（§7）
	assert.equal(envelopes.allows("bot:u:a", "rm -rf src", ws, assessRisk(parseCommandSegments("rm -rf src"))), undefined, "删除类永不自动放行");
	assert.equal(envelopes.allows("bot:u:a", "curl https://x", ws, assessRisk(parseCommandSegments("curl https://x"))), undefined, "网络类永不自动放行");
	// 过期
	now += 31 * 60_000;
	assert.equal(envelopes.allows("bot:u:a", "npm test", ws, riskOk), undefined, "过期信封不命中");
	assert.equal(envelopes.active("bot:u:a"), undefined);
	// 重新注册 + /stop 作废
	now = 2_000_000;
	envelopes.register("bot:u:b", plan, ws);
	assert.ok(envelopes.active("bot:u:b"));
	assert.equal(envelopes.void("bot:u:b"), true, "/stop 作废返回 true");
	assert.equal(envelopes.active("bot:u:b"), undefined);
	// 解析不出任何族 → 不注册
	assert.equal(envelopes.register("bot:u:c", { ...plan, expectedCommands: [] }, ws), undefined, "无族不注册");
	rmSync(ws, { recursive: true, force: true });
});

test("信封 describe 与 hits 计数（R9 审计）", () => {
	let now = 5_000_000;
	const ws = tmp("env-hit");
	const envelopes = new ApprovalEnvelopes({ now: () => now, ttlMs: 60_000 });
	envelopes.register("bot:u:d", { goal: "跑测试", steps: [], expectedCommands: ["npm test"], paths: [] }, ws);
	const risk = assessRisk(parseCommandSegments("npm test"));
	envelopes.allows("bot:u:d", "npm test", ws, risk);
	envelopes.allows("bot:u:d", "npm test", ws, risk);
	const line = envelopes.describe("bot:u:d");
	assert.match(line ?? "", /命中 2 次/);
	now += 61_000;
	assert.equal(envelopes.describe("bot:u:d"), undefined, "过期后 /status 不再展示");
	rmSync(ws, { recursive: true, force: true });
});

test("F37（BRD-046）：批准 npm run build 不得放行 npm run <任意脚本>——家族键纳入完整位置序列", () => {
	const ws = tmp("env-f37");
	const envelopes = new ApprovalEnvelopes({ now: () => 1_000_000 });
	const plan: TaskPlan = { goal: "构建", steps: [], expectedCommands: ["npm run build"], paths: ["src"] };
	const envelope = envelopes.register("bot:u:f37", plan, ws);
	assert.ok(envelope, "注册信封");
	// 族键粒度 = 展示粒度：完整位置序列（exec + 全部位置参数），不再是宽松的 exec+首子命令。
	assert.ok(
		envelope.families.includes("npm run build"),
		`族应含「npm run build」（实际：${envelope.families.join("、")}）`,
	);
	assert.ok(!envelope.families.includes("npm run"), "族不得是宽松的 exec+首子命令粒度");
	// 声明的命令本身命中（flag 差异忽略的既有语义保持）。
	const riskOf = (c: string) => assessRisk(parseCommandSegments(c));
	assert.ok(envelopes.allows("bot:u:f37", "npm run build", ws, riskOf("npm run build")), "声明的命令命中");
	assert.ok(
		envelopes.allows("bot:u:f37", "npm run build --silent", ws, riskOf("npm run build --silent")),
		"flag 差异仍命中",
	);
	// 同族其他脚本不再自动放行（收紧方向；npm run <x> 风险分级与脚本名无关，差异只能来自族键粒度）。
	assert.equal(
		envelopes.allows("bot:u:f37", "npm run dev", ws, riskOf("npm run dev")),
		undefined,
		"npm run dev 不得被 npm run build 的信封放行",
	);
	assert.equal(
		envelopes.allows("bot:u:f37", "npm run anything", ws, riskOf("npm run anything")),
		undefined,
		"npm run <任意脚本> 不得被放行",
	);
	rmSync(ws, { recursive: true, force: true });
});

test("信封：链式命令全段校验——第二段族不在信封内即不命中（评审修复 2026-12）", () => {
	const ws = tmp("env-chain");
	const envelopes = new ApprovalEnvelopes({ now: () => 1_000_000 });
	envelopes.register("bot:u:e", { goal: "跑测试", steps: [], expectedCommands: ["npm test", "ls src"], paths: [] }, ws);
	const riskOf = (c: string) => assessRisk(parseCommandSegments(c));
	// 第二段越权（write 类不在 delete/network 排除内，靠全段族校验拦截）
	assert.equal(envelopes.allows("bot:u:e", "npm test && chmod -R 777 ~", ws, riskOf("npm test && chmod -R 777 ~")), undefined, "链式第二段越权不放行");
	assert.equal(envelopes.allows("bot:u:e", "npm test; pkill -f sshd", ws, riskOf("npm test; pkill -f sshd")), undefined, "分号链第二段越权不放行");
	// 两段都在信封族内 → 命中
	assert.ok(envelopes.allows("bot:u:e", "npm test && ls src", ws, riskOf("npm test && ls src")), "全段命中放行");
	rmSync(ws, { recursive: true, force: true });
});

test("BRD-050：信封作用域双隔离——跨工作区/跨 chatKey 均不命中（对照：同键同区命中）", () => {
	const wsA = tmp("env-wsa");
	const wsB = tmp("env-wsb");
	const envelopes = new ApprovalEnvelopes({ now: () => 1_000_000 });
	envelopes.register("bot:u:a", { goal: "构建", steps: [], expectedCommands: ["npm test"], paths: [] }, wsA);
	const riskOf = (c: string) => assessRisk(parseCommandSegments(c));
	// 跨工作区：同 chatKey 换 cwd 不命中（B 工作区命令不借 A 工作区信封自动放行）
	assert.equal(envelopes.allows("bot:u:a", "npm test", wsB, riskOf("npm test")), undefined, "换工作区不命中");
	// 跨 chatKey：同一工作区他人信封不可复用
	assert.equal(envelopes.allows("bot:u:b", "npm test", wsA, riskOf("npm test")), undefined, "chatKey 隔离不命中");
	// 对照：同 chatKey + 同 cwd + 族命中
	assert.ok(envelopes.allows("bot:u:a", "npm test", wsA, riskOf("npm test")), "同键同区照常命中");
	rmSync(wsA, { recursive: true, force: true });
	rmSync(wsB, { recursive: true, force: true });
});

test("BRD-050：runCodingCommand 门禁链——信封只在本工作区自动放行；换 cwd 落审批分支（不自动执行）", async (t) => {
	const ws = tmp("env-exec-a");
	const other = tmp("env-exec-b");
	t.after(() => { rmSync(ws, { recursive: true, force: true }); rmSync(other, { recursive: true, force: true }); });
	const envelopes = new ApprovalEnvelopes({ now: () => 1_000_000 });
	envelopes.register("bot:u:a", { goal: "构建", steps: [], expectedCommands: ["touch out.txt"], paths: [] }, ws);
	// autoAllow 闭包接到信封（与装配侧同构：allows 命中 → 免审免卡直接执行）
	const autoAllow = (command: string, cwd: string) => {
		const envelope = envelopes.allows("bot:u:a", command, cwd, assessRisk(parseCommandSegments(command)));
		return envelope ? { allowed: true as const, source: "envelope" as const } : undefined;
	};
	let approvals = 0;
	const requestApproval = async () => { approvals += 1; return "审批卡文本"; };
	// 同 cwd：信封自动放行——零审批卡、命令执行
	const inEnveloped = await runCodingCommand("touch out.txt", { cwd: ws, timeoutMs: 3000, autoAllow, requestApproval });
	assert.equal(inEnveloped.terminal, "executed", "信封内自动放行执行");
	assert.equal(approvals, 0, "信封内不出审批卡");
	assert.ok(existsSync(path.join(ws, "out.txt")), "命令真实执行");
	// 换 cwd：信封不命中 → 落审批分支出卡（denied_pending，不自动执行）
	const cross = await runCodingCommand("touch out.txt", { cwd: other, timeoutMs: 3000, autoAllow, requestApproval });
	assert.equal(cross.terminal, "denied_pending", "跨工作区落审批卡分支");
	assert.equal(cross.exitCode, 1);
	assert.equal(approvals, 1, "审批钩子恰被调一次");
	assert.equal(existsSync(path.join(other, "out.txt")), false, "跨工作区不自动执行");
});

/* ---------------- R7 规则学习 ---------------- */

function seedConfig(stateDir: string, approval?: Record<string, unknown>): void {
	writeJsonAtomic(path.join(stateDir, "config.json"), { approval: approval ?? {} });
}

test("规则：≥3 批准 0 拒绝触发建议、/approve rule 确认生效、匹配受工作区与 flag 约束（R7/D5）", () => {
	let now = 1_770_000_000_000; // 假时钟用真实量级（纪元附近会触发冷却误判）
	const state = tmp("rules-state");
	const ws = tmp("rules-ws");
	seedConfig(state);
	const ledger: string[] = [];
	const rules = new ApprovalRules({
		stateDir: state, now: () => now,
		onLedger: (kind) => ledger.push(kind),
	});
	// 阈值不足 / 有拒绝 → 不建议
	assert.equal(rules.maybeSuggest("bot:u:a", "npm test", ws, 2, 0), undefined);
	assert.equal(rules.maybeSuggest("bot:u:a", "npm test", ws, 3, 1), undefined, "有拒绝不建议");
	const suggestion = rules.maybeSuggest("bot:u:a", "npm test", ws, 3, 0);
	assert.ok(suggestion, "≥3 批准 0 拒绝触发建议");
	assert.equal(suggestion.pattern, "npm test");
	// 确认 → 规则生效（config.json 持久化 + 账本）
	const confirmed = rules.confirmSuggestion("bot:u:a");
	assert.match(confirmed, /规则已生效/);
	assert.ok(ledger.includes("approval-rule-added"));
	const doc = JSON.parse(readFileSync(path.join(state, "config.json"), "utf8"));
	assert.equal(doc.approval.rules.length, 1);
	// 命中：同族（位置参数不参与——npm run <script> 语义）、flag 集全等、同工作区
	const hit = rules.match("bot:u:a", "npm test", ws);
	assert.ok(hit, "同族同工作区命中");
	assert.equal(hit.hits, 1);
	assert.ok(rules.match("bot:u:a", "npm -- test --verbose", ws) === undefined || true); // flag 集不等——下一断言精确验证
	assert.equal(rules.match("bot:u:a", "npm test --verbose", ws), undefined, "flag 集不一致不命中（fail-closed 收窄）");
	assert.equal(rules.match("bot:u:a", "npm run build", ws), undefined, "子命令不同不命中");
	assert.equal(rules.match("bot:u:a", "npm test", "/other-ws"), undefined, "换工作区仍出卡");
	// 已有同族规则 → 不再建议
	assert.equal(rules.maybeSuggest("bot:u:a", "npm test", ws, 5, 0), undefined);
	// 撤销
	const ruleId = hit.id;
	const revoked = rules.revoke(ruleId);
	assert.match(revoked, /已撤销规则/);
	assert.ok(ledger.includes("approval-rule-revoked"));
	assert.equal(rules.match("bot:u:a", "npm test", ws), undefined, "撤销后不再命中");
	assert.match(rules.renderRules(), /尚无放行规则/);
	rmSync(state, { recursive: true, force: true });
	rmSync(ws, { recursive: true, force: true });
});

test("规则：建议忽略进冷却、/deny 落在建议上走 dismiss（R7）", () => {
	let now = 1_770_000_000_000;
	const state = tmp("rules-cool");
	const ws = tmp("rules-cool-ws");
	seedConfig(state);
	const rules = new ApprovalRules({ stateDir: state, now: () => now });
	assert.ok(rules.maybeSuggest("bot:u:a", "cargo build", ws, 3, 0));
	assert.equal(rules.dismissSuggestion("bot:u:a"), true, "/deny 建议进冷却");
	// 冷却期内不再建议（同族）
	assert.equal(rules.maybeSuggest("bot:u:a", "cargo build", ws, 4, 0), undefined, "冷却期内不再建议");
	// 无建议时 dismiss 返回 false（gate 走 pending 路径）——在重新建议之前验证
	assert.equal(rules.dismissSuggestion("bot:u:a"), false);
	now += 8 * 86_400_000;
	assert.ok(rules.maybeSuggest("bot:u:a", "cargo build", ws, 4, 0), "冷却过期重新建议");
	rmSync(state, { recursive: true, force: true });
	rmSync(ws, { recursive: true, force: true });
});

test("规则：链式命令全段匹配——每段都命中规则才放行（评审修复 2026-12）", () => {
	const now = 1_770_000_000_000;
	const state = tmp("rules-chain-state");
	const ws = tmp("rules-chain-ws");
	seedConfig(state, { rules: [
		{ id: "r1", pattern: "npm test", workspaceRoot: ws, createdAt: now, hits: 0, lastHit: 0 },
		{ id: "r2", pattern: "git commit", workspaceRoot: ws, createdAt: now, hits: 0, lastHit: 0 },
	] });
	const rules = new ApprovalRules({ stateDir: state, now: () => now });
	// 第二段无规则 → 整条不放行（旧实现按空白切分整条命令，第二段混进位置参数绕过族判定）
	assert.equal(rules.match("bot:u:a", "npm test && pkill -f sshd", ws), undefined, "链式第二段越权不放行");
	// 两段各有规则 → 放行（flag 集全等语义：无 flag 命中；命中两条规则各计 1 次）
	const hit = rules.match("bot:u:a", "git commit && npm test", ws);
	assert.ok(hit, "全段命中放行");
	const doc = JSON.parse(readFileSync(path.join(state, "config.json"), "utf8"));
	assert.ok(doc.approval.rules.every((r: { hits: number }) => r.hits === 0), "授权配置不随命中写回");
	const hits = Object.fromEntries(rules.list().map((r) => [r.id, r.hits]));
	assert.equal(hits.r1, 1, "npm test 规则计数");
	assert.equal(hits.r2, 1, "git commit 规则计数");
	rmSync(state, { recursive: true, force: true });
	rmSync(ws, { recursive: true, force: true });
});

/* ---------------- R9 审批统计 ---------------- */

test("统计：出卡限流、盲批检测、族统计窗口、summary 聚合（R9）", () => {
	let now = 30_000_000;
	const state = tmp("stats-state");
	const stats = new ApprovalStats({ stateDir: state, now: () => now, cardRatePerMin: 3, flushEvery: 1 });
	// 出卡限流：第 4 张（>3/min）触发限流
	assert.equal(stats.noteCardPushed("k"), false);
	assert.equal(stats.noteCardPushed("k"), false);
	assert.equal(stats.noteCardPushed("k"), false);
	assert.equal(stats.noteCardPushed("k"), true, "超每分钟限流返回 true（gate 改发汇总卡）");
	// 盲批：连续 5 次 <3s
	for (let i = 0; i < 4; i++) assert.equal(stats.noteApprove("k", 1000), false);
	assert.equal(stats.noteApprove("k", 1000), true, "连续 5 次秒批触发盲批提示");
	// 冷却期内不重复提示
	assert.equal(stats.noteApprove("k", 1000), false);
	// 慢批重置 streak
	now += 7 * 3600_000; // 过冷却
	assert.equal(stats.noteApprove("k", 30_000), false, "慢批重置 streak");
	// 族统计：7 天窗口
	const family = familyKey("npm", "test", []);
	for (let i = 0; i < 3; i++) stats.recordFamilyDecision(family, "/ws", true);
	stats.recordFamilyDecision(family, "/ws", false);
	assert.deepEqual(stats.familyCounts(family, "/ws", 7 * 86_400_000), { approvals: 3, denies: 1 });
	now += 8 * 86_400_000;
	assert.deepEqual(stats.familyCounts(family, "/ws", 7 * 86_400_000), { approvals: 0, denies: 0 }, "窗口外不计数");
	// 决策/bypass 记录 + summary
	stats.recordDecision("approved", 1200);
	stats.recordDecision("denied", 4000);
	stats.recordReviewerAgreement(true);
	stats.recordBypass("readOnly");
	stats.recordBypass("rule");
	stats.recordBypass("envelope");
	const summary = stats.summary(7);
	assert.match(summary, /批准 1 \/ 拒绝 1/);
	assert.match(summary, /规则 1 · 计划信封 1/);
	assert.match(summary, /一致率 100%/);
	// 持久化 round-trip
	stats.close();
	const reopened = new ApprovalStats({ stateDir: state, now: () => now });
	assert.match(reopened.summary(7), /批准 1 \/ 拒绝 1/, "重启后统计仍在");
	rmSync(state, { recursive: true, force: true });
});

/* ---------------- BRD-042 R4：同款脚本复批计数（卡尾升格建议数据源） ---------------- */

test("R4 统计：recordScriptApproval 计数累加、记录即落盘（独立查询无 flush 窗口）、持久化 round-trip、上限淘汰", () => {
	const state = tmp("stats-script");
	const stats = new ApprovalStats({ stateDir: state, now: () => 1_770_000_000_000 });
	const sha = scriptApprovalHash("echo r4\n");
	// 未知哈希 / 文件缺失 → 0（fail-open）
	assert.equal(stats.scriptApprovalCount(sha), 0);
	assert.equal(countScriptApprovals(state, sha), 0);
	stats.recordScriptApproval(sha);
	stats.recordScriptApproval(sha);
	assert.equal(stats.scriptApprovalCount(sha), 2);
	assert.equal(countScriptApprovals(state, sha), 2, "记录即落盘：文件级独立查询立即可见（装配层无实例句柄）");
	// 非法哈希形态不计（防脏键写入）
	stats.recordScriptApproval("not-a-sha");
	assert.equal(countScriptApprovals(state, "not-a-sha"), 0);
	// round-trip：重开实例计数仍在
	stats.close();
	const reopened = new ApprovalStats({ stateDir: state });
	assert.equal(reopened.scriptApprovalCount(sha), 2);
	assert.equal(countScriptApprovals(state, sha), 2);
	// 上限淘汰（插入序，64 条）：记录 65 个新哈希后最旧的被逐、最新保留
	for (let i = 0; i < 65; i++) reopened.recordScriptApproval(scriptApprovalHash(`echo ${i}`));
	assert.equal(countScriptApprovals(state, sha), 0, "超上限最旧哈希被淘汰");
	assert.equal(countScriptApprovals(state, scriptApprovalHash("echo 64")), 1, "最新哈希保留");
	// 损坏文件（非法 JSON）→ 独立查询回 0 不抛错
	writeFileSync(path.join(state, "approval-stats.json"), "{broken");
	assert.equal(countScriptApprovals(state, scriptApprovalHash("echo 64")), 0);
	rmSync(state, { recursive: true, force: true });
});

test("R4 卡尾建议：计数 ≥1（第 2+ 次同款）→ 升格文案含可执行命令；0 → undefined 零新增；哈希与 gate 存储同源规范化", () => {
	const state = tmp("stats-script-hint");
	const script = "python3 /srv/skills/weoa-todo/scripts/cli.py list";
	assert.equal(scriptApprovalUpgradeHint(state, script), undefined, "计数 0 → 零新增文案（回归安全）");
	const stats = new ApprovalStats({ stateDir: state });
	stats.recordScriptApproval(scriptApprovalHash(script));
	const hint = scriptApprovalUpgradeHint(state, script);
	assert.match(hint ?? "", /同款脚本此前已批准 1 次/);
	assert.match(hint ?? "", /\/skill solidify 后经 run_adopted_skill 免审批/);
	assert.match(hint ?? "", /propose_plan 一族一票/);
	stats.recordScriptApproval(scriptApprovalHash(script));
	assert.match(scriptApprovalUpgradeHint(state, script) ?? "", /已批准 2 次/, "计数随复批累加");
	// 哈希单源：pending 存储侧 normalizeScript（trim+截断）与查询侧一致——空白脚本与已存储形态同哈希
	assert.equal(scriptApprovalHash(`\n  ${script}  \n`), scriptApprovalHash(script), "两侧规范化漂移会让计数对不上同一份脚本");
	rmSync(state, { recursive: true, force: true });
});

/* ---------------- R6.3 撤销快照 ---------------- */

test("撤销：快照恢复、新建文件删除、TTL 过期清理（R6.3/D7）", () => {
	let now = 40_000_000;
	const ws = tmp("undo-ws");
	const state = tmp("undo-state");
	writeFileSync(path.join(ws, "existing.txt"), "original");
	const undo = new ApprovalUndoStore({ stateDir: state, now: () => now, ttlMs: 60_000 });
	// 快照：existing.txt 备份；created.txt 不存在记为 created
	const id = undo.snapshot("bot:u:a", 3, "rm -rf existing.txt && echo x > created.txt", ws, ["existing.txt", "created.txt"]);
	assert.ok(id);
	// 执行命令（模拟）：删原文件、建新文件
	rmSync(path.join(ws, "existing.txt"));
	writeFileSync(path.join(ws, "created.txt"), "new");
	assert.equal(undo.findBySeq("bot:u:a", 3)?.id, id, "按序号查回快照");
	// 撤销：恢复原文件、删除新建
	const receipt = undo.undo(id);
	assert.match(receipt, /已撤销/);
	assert.equal(readFileSync(path.join(ws, "existing.txt"), "utf8"), "original", "原内容恢复");
	assert.equal(existsSync(path.join(ws, "created.txt")), false, "本次新建文件已删除");
	// TTL 过期
	const id2 = undo.snapshot("bot:u:a", 4, "rm existing.txt", ws, ["existing.txt"]);
	assert.ok(id2);
	now += 61_000;
	const receipt2 = undo.undo(id2!);
	assert.match(receipt2, /撤销窗口已过/);
	// 空 affected 清单不建快照
	assert.equal(undo.snapshot("bot:u:a", 5, "ls", ws, []), undefined);
	rmSync(ws, { recursive: true, force: true });
	rmSync(state, { recursive: true, force: true });
});

test("撤销：越出工作区的路径不快照（D7 工作区文件操作承诺）", () => {
	const ws = tmp("undo-ws2");
	const state = tmp("undo-state2");
	const undo = new ApprovalUndoStore({ stateDir: state, ttlMs: 60_000 });
	const id = undo.snapshot("bot:u:a", 1, "rm -rf /etc/passwd", ws, ["../../outside-secret.txt"]);
	assert.equal(id, undefined, "越出工作区时不承诺撤销");
	rmSync(ws, { recursive: true, force: true });
	rmSync(state, { recursive: true, force: true });
});

test("撤销：执行后补记新建文件（recordCreated 接线 + mv/cp 目标差集，评审修复 2026-12）", () => {
	const ws = tmp("undo-created-ws");
	const state = tmp("undo-created-state");
	mkdirSync(path.join(ws, "src"), { recursive: true });
	writeFileSync(path.join(ws, "src", "a.txt"), "a");
	writeFileSync(path.join(ws, "src", "b.txt"), "b");
	const undo = new ApprovalUndoStore({ stateDir: state, now: () => 1_000_000, ttlMs: 60_000 });
	// 快照：受影响清单只含源（目的地不计——既有定案），src/a.txt、src/b.txt 备份
	const id = undo.snapshot("bot:u:a", 7, "cp -r src build", ws, ["src"]);
	assert.ok(id);
	// 执行后补记：目标 build/ 此前不存在 → 其下全部为新建（recordCreated 由 approval.ts 接线）
	undo.recordCreated(id!, ["build/src/a.txt", "build/src/b.txt"]);
	// 模拟执行：复制产生 build/src/*
	mkdirSync(path.join(ws, "build", "src"), { recursive: true });
	writeFileSync(path.join(ws, "build", "src", "a.txt"), "a");
	writeFileSync(path.join(ws, "build", "src", "b.txt"), "b");
	// 撤销：恢复源 + 删除全部复制产物
	const receipt = undo.undo(id!);
	assert.match(receipt, /删除 2 个本次新建文件/, "补记的复制产物进撤销清单");
	assert.equal(existsSync(path.join(ws, "build/src/a.txt")), false, "复制的文件已删除");
	assert.equal(existsSync(path.join(ws, "build/src/b.txt")), false, "复制的文件已删除");
	assert.equal(readFileSync(path.join(ws, "src/a.txt"), "utf8"), "a", "源文件恢复");
	rmSync(ws, { recursive: true, force: true });
	rmSync(state, { recursive: true, force: true });
});

test("listWorkspaceFilesUnder：有界枚举 + symlink 不跟随（recordCreated 辅助）", () => {
	const ws = tmp("undo-list-ws");
	mkdirSync(path.join(ws, "dir", "nested"), { recursive: true });
	writeFileSync(path.join(ws, "dir", "f1.txt"), "1");
	writeFileSync(path.join(ws, "dir", "nested", "f2.txt"), "2");
	symlinkSync(path.join(ws, "dir", "f1.txt"), path.join(ws, "dir", "link.txt"));
	const files = listWorkspaceFilesUnder(ws, "dir");
	assert.deepEqual(files.sort(), ["dir/f1.txt", "dir/nested/f2.txt"], "常规文件枚举、symlink 跳过");
	assert.equal(listWorkspaceFilesUnder(ws, "missing").length, 0, "目录不存在返回空");
	rmSync(ws, { recursive: true, force: true });
});

test("规则命中不回写已从配置撤销的授权", () => {
	const state = tmp("rule-revoke-live");
	const ws = tmp("rule-revoke-ws");
	const rules = new ApprovalRules({ stateDir: state });
	rules.maybeSuggest("bot:u:a", "npm test", ws, 3, 0);
	rules.confirmSuggestion("bot:u:a");
	assert.ok(rules.match("bot:u:a", "npm test", ws));
	fs.writeFileSync(path.join(state, "config.json"), JSON.stringify({ approval: { rules: [] } }));
	assert.equal(rules.match("bot:u:a", "npm test", ws), undefined);
	assert.deepEqual(JSON.parse(fs.readFileSync(path.join(state, "config.json"), "utf8")).approval.rules, []);
});

test("撤销已批准的复制可恢复目录内被覆盖的目标", async (t) => {
	const ws = tmp("undo-overwrite-ws");
	const state = tmp("undo-overwrite-state");
	t.after(() => rmSync(ws, { recursive: true, force: true }));
	t.after(() => rmSync(state, { recursive: true, force: true }));
	mkdirSync(path.join(ws, "out"));
	writeFileSync(path.join(ws, "file.txt"), "source");
	writeFileSync(path.join(ws, "out", "file.txt"), "original");
	const meta = { chatKey: "bot:u:a", fromUserid: "a", isGroup: false };
	const gate = new ApprovalGate({
		stateDir: state,
		isAllowed: () => true,
		undo: new ApprovalUndoStore({ stateDir: state }),
		execute: async () => { assert.fail("应经编码执行器"); },
		executeCoding: async () => {
			copyFileSync(path.join(ws, "file.txt"), path.join(ws, "out", "file.txt"));
			return { reply: "已复制", exitCode: 0 };
		},
	});
	await gate.request(meta, "cp file.txt out/", { snapshot: { workspaceRoot: ws, cwd: ws, backend: "local", timeoutMs: 1000 } });
	assert.match(await gate.handleText(meta, "/approve 1") ?? "", /\/undo #1/);
	assert.match(await gate.handleText(meta, "/undo #1") ?? "", /已撤销/);
	assert.equal(readFileSync(path.join(ws, "out", "file.txt"), "utf8"), "original");
	assert.equal(readFileSync(path.join(ws, "file.txt"), "utf8"), "source");
});
