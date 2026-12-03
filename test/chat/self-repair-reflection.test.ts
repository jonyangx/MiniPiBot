import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { fakeConfig } from "../helpers.ts";
import {
	collectEvidence, issueCard, parseFindings, recordTurnFailure, SelfReflection,
	type Finding,
} from "../../src/chat/self-repair/reflection.ts";
import { fingerprintOf, IssueStore } from "../../src/ops/self-repair-store.ts";
import { diagnosticsFilePath, readDiagnostics } from "../../src/infra/diagnostics.ts";

function fixture(t: TestContext): string {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-reflect-test-"));
	t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
	return dir;
}

function reflection(dir: string, opts: { ask: (prompt: string) => Promise<string>; notify: (chatKey: string, text: string) => Promise<void>; now?: () => number }) {
	const config = fakeConfig(dir);
	const issues = new IssueStore(dir);
	return new SelfReflection({ config, issues, ask: opts.ask, notify: opts.notify, now: opts.now });
}

/** 私有 runOnce 测试透传（单发现分流断言用）。 */
const runOnce = (r: SelfReflection): Promise<Finding[]> =>
	(r as unknown as { runOnce(): Promise<Finding[]> }).runOnce();

const finding = (over: Partial<Finding> = {}): Finding => ({
	category: "code-defect", title: "路由超时未释放会话", symptom: "活跃会话堆积",
	rootCauseHypothesis: "abort 后未 dispose", module: "src/chat/router.ts", severity: "high",
	...over,
});

test("parseFindings：严格 JSON 提取 + 垃圾输入防御 + 上限 5 条", () => {
	// 正文包裹的合法 JSON
	const raw = `分析如下。\n{"findings":[{"category":"code-defect","title":"T1","symptom":"s","rootCauseHypothesis":"r","module":"src/a.ts","severity":"high"},{"category":"behavior","title":"B1","suggestion":"简洁回答"},{"category":"ops","title":"O1"},{"category":"bogus","title":"跳过"},{"title":"缺 category 跳过"},{"category":"code-defect"},{"category":"code-defect","title":"  "}]}\n以上。`;
	const findings = parseFindings(raw);
	assert.equal(findings.length, 3);
	assert.deepEqual(findings.map((f) => f.category), ["code-defect", "behavior", "ops"]);
	assert.equal(findings[0]!.severity, "high");
	assert.equal(findings[1]!.severity, "medium", "缺省严重度回 medium");
	for (const junk of ["", "not json at all", '{"findings": 3}', '{"nope": []}', "{broken"]) {
		assert.deepEqual(parseFindings(junk), [], `垃圾输入应返回空：${junk}`);
	}
	// 超过 5 条截断
	const many = parseFindings(JSON.stringify({ findings: Array.from({ length: 8 }, (_, i) => ({ category: "ops", title: `t${i}` })) }));
	assert.equal(many.length, 5);
});

test("SelfReflection.dispatch：三路分流——behavior/ops 通知、code-defect 建 Issue 推卡", async (t) => {
	const dir = fixture(t);
	const notifications: Array<{ chatKey: string; text: string }> = [];
	const askQueue = [
		JSON.stringify({ findings: [finding({ category: "behavior" as const })] }),
		JSON.stringify({ findings: [finding({ category: "ops" as const })] }),
		JSON.stringify({ findings: [finding()] }),
	];
	let call = 0;
	const ref2 = reflection(dir, {
		ask: async () => askQueue[call++] ?? '{"findings":[]}',
		notify: async (chatKey, text) => { notifications.push({ chatKey, text }); },
	});
	await runOnce(ref2);
	await runOnce(ref2);
	await runOnce(ref2);
	assert.equal(notifications.length, 3);
	assert.ok(notifications.every((n) => n.chatKey === "admin-broadcast"));
	assert.match(notifications[0]!.text, /行为改进建议/);
	assert.match(notifications[1]!.text, /运维排查建议/);
	assert.match(notifications[2]!.text, /疑似代码缺陷/);
	const issues = new IssueStore(dir).list();
	assert.equal(issues.length, 1);
	assert.equal(issues[0]!.module, "src/chat/router.ts");
	assert.equal(issues[0]!.status, "open");
});

test("code-defect 去重：同指纹合并不重复推送；冷却期内只计不推", async (t) => {
	const dir = fixture(t);
	const notifications: string[] = [];
	const payload = JSON.stringify({ findings: [finding()] });
	const ref = reflection(dir, {
		ask: async () => payload,
		notify: async (_chat, text) => { notifications.push(text); },
	});
	await runOnce(ref);
	await runOnce(ref); // 同指纹 → merged → 不推
	assert.equal(notifications.length, 1);
	const store = new IssueStore(dir);
	const issues = store.list();
	assert.equal(issues.length, 1);
	assert.equal(issues[0]!.occurrences, 2);
	// dismiss 进入冷却 → 第三次反思不推送、只计数
	store.dismiss(issues[0]!.id, 86_400_000);
	await runOnce(ref);
	assert.equal(notifications.length, 1);
	assert.equal(store.list()[0]!.occurrences, 3);
});

test("maybeRun：每日一次 + postmortemHour 门控；runNow 手动即时", async (t) => {
	const dir = fixture(t);
	let asks = 0;
	const morning = new Date(2026, 11, 3, 2, 0, 0).getTime(); // 本地 02:00 < postmortemHour(4)
	const afternoon = new Date(2026, 11, 3, 10, 0, 0).getTime();
	const ref = reflection(dir, {
		ask: async () => { asks++; return '{"findings":[]}'; },
		notify: async () => {},
		now: () => morning,
	});
	assert.equal(await ref.maybeRun(), false, "低峰前不运行");
	assert.equal(asks, 0);
	(ref as unknown as { opts: { now: () => number } }).opts.now = () => afternoon;
	assert.equal(await ref.maybeRun(), true);
	assert.equal(asks, 1);
	assert.equal(await ref.maybeRun(), false, "同日第二次不运行");
	assert.equal(asks, 1);
	// 次日可再运行
	(ref as unknown as { opts: { now: () => number } }).opts.now = () => afternoon + 86_400_000;
	assert.equal(await ref.maybeRun(), true);
	// runNow 不受日界限制
	const text = await ref.runNow();
	assert.match(text, /反思完成/);
});

test("issueCard 含修复入口与严重度；recordTurnFailure 双写 failure-queue + 诊断", (t) => {
	const dir = fixture(t);
	const card = issueCard({
		id: "iss-abc123", fingerprint: "fp", title: "超时问题", symptom: "症",
		rootCauseHypothesis: "因", module: "src/a.ts", severity: "high", status: "open",
		evidenceRefs: [], suggestedProject: "self", createdAt: 0, updatedAt: 0,
		lastSeenAt: 0, occurrences: 2, repairAttempts: 0,
	});
	assert.match(card, /iss-abc123/);
	assert.match(card, /\/reflect fix iss-abc123/);
	assert.match(card, /high/);
	assert.match(card, /出现 2 次/);
	// recordTurnFailure 双写
	const config = fakeConfig(dir);
	recordTurnFailure(config, "b:u:1", "你好，帮我查下", "error", "boom stack");
	const queueFile = path.join(dir, "failure-queue.jsonl");
	assert.ok(existsSync(queueFile));
	const queued = JSON.parse(readFileSync(queueFile, "utf8")) as { reason: string };
	assert.equal(queued.reason, "error");
	const events = readDiagnostics(dir);
	assert.equal(events.length, 1);
	assert.equal(events[0]!.kind, "turn-failure");
	assert.equal(events[0]!.chatKey, "b:u:1");
	assert.equal(events[0]!.detail, "你好，帮我查下");
});

test("collectEvidence 聚合诊断事件 / 日志采样 / failure-queue 摘要", (t) => {
	const dir = fixture(t);
	const config = fakeConfig(dir);
	mkdirSync(path.join(dir, "diagnostics"), { recursive: true });
	writeFileSync(diagnosticsFilePath(dir), `${JSON.stringify({ at: "2026-12-03T00:00:00Z", kind: "turn-failure", summary: "超时" })}\n`);
	writeFileSync(path.join(dir, "failure-queue.jsonl"), `${JSON.stringify({ reason: "timeout" })}\n${JSON.stringify({ reason: "timeout" })}\n`);
	mkdirLogs(dir, "2026-12-03T01:00:00Z [ERROR] something failed badly here");
	const text = collectEvidence(config);
	assert.match(text, /turn-failure×1/);
	assert.match(text, /failure-queue 共 2 条：timeout×2/);
	assert.match(text, /something failed/);
});

function mkdirLogs(dir: string, line: string): void {
	const logs = path.join(dir, "logs");
	mkdirSync(logs, { recursive: true });
	writeFileSync(path.join(logs, "minipibot.log"), `${line}\n`);
}
