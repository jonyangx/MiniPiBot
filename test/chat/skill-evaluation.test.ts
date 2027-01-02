import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { ApprovalGate, type ApprovalMessage } from "../../src/chat/approval.ts";
import { SkillEvolution } from "../../src/chat/skill-evolution.ts";
import { parseSkillQuery, runSkillQuery } from "../../src/chat/skill-query.ts";
import { executeAdoptedSkill, type ShellScriptResult } from "../../tools/script-shell.ts";
import { execFileSync } from "node:child_process";

const alice = "bot:u:alice";
const PROMPT_DRAFT = "收集并汇总根分区巡检结果。";
const PROMPT_DRAFT_V2 = "收集并汇总根分区巡检结果（修订版，含单位换算）。";
const SCRIPT_DRAFT = "步骤：\n```bash\nprintf 'disk ok'\n```";
type EvolutionOptions = ConstructorParameters<typeof SkillEvolution>[0];

interface Fixture {
	dir: string;
	evolution: SkillEvolution;
	runCalls: { task: string; options: unknown }[];
	asks: string[];
	notify: string[];
	setRun(value: string | Error): void;
	setAsk(impl: () => Promise<string>): void;
	events(): Promise<{ kind: string; summary: string; chatKey?: string }[]>;
}

function adminMeta(): ApprovalMessage & { canPublish: boolean } {
	return { chatKey: alice, fromUserid: "alice", isGroup: false, canPublish: true };
}

/** fake gate：requestScriptTrial 单次审批缝（approve=回调成功 / reject=回调拒绝 / card=只出卡不回调）。 */
function fakeGate(mode: "approve" | "reject" | "card") {
	const scripts: string[] = [];
	const gate = {
		requestScriptTrial(_meta: ApprovalMessage, script: string, runTest: (result: ShellScriptResult) => Promise<string>): Promise<string> {
			scripts.push(script);
			if (mode === "approve") return runTest({ status: "ok", text: "disk ok" });
			if (mode === "reject") return runTest({ status: "rejected", text: "用户拒绝了本次试跑" });
			return Promise.resolve("审批卡已发出，等待人工决策。");
		},
	};
	return { gate: gate as unknown as ApprovalGate, scripts };
}

async function setup(t: TestContext): Promise<Fixture> {
	const dir = await fs.mkdtemp(path.join(tmpdir(), "mpb-skill-eval-"));
	t.after(() => fs.rm(dir, { force: true, recursive: true }));
	const runCalls: { task: string; options: unknown }[] = [];
	let respond: () => string = () => "已巡检完毕";
	const run = (async (task: string, _signal: AbortSignal, options?: unknown) => {
		runCalls.push({ task, options });
		return respond();
	}) as unknown as EvolutionOptions["run"];
	const notify: string[] = [];
	const asks: string[] = [];
	let askImpl: () => Promise<string> = async () => "";
	const evolution = new SkillEvolution({
		stateDir: dir,
		run,
		ask: (prompt: string) => { asks.push(prompt); return askImpl(); },
		notify: async (_chatKey: string, text: string) => { notify.push(text); },
	});
	return {
		dir,
		evolution,
		runCalls,
		asks,
		notify,
		setRun(value) { respond = () => { if (value instanceof Error) throw value; return value; }; },
		setAsk(impl) { askImpl = impl; },
		async events() {
			const text = await fs.readFile(path.join(dir, "evolution.jsonl"), "utf8").catch(() => "");
			return text.trim().split("\n").filter(Boolean)
				.map((line) => JSON.parse(line) as { kind: string; summary: string; chatKey?: string });
		},
	};
}

/** 一次执行不抛错；条件不满足直接失败，不靠测试超时。按真实时间轮询——
 * setImmediate 密集轮询会在 fs 线程池往返完成前耗尽次数，误判条件并让 fixture 清理与在途写盘竞态。 */
async function waitUntil(condition: () => boolean): Promise<void> {
	const deadline = Date.now() + 5_000;
	while (!condition()) {
		if (Date.now() > deadline) throw new Error("等待条件超时");
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
}

/** 完整走一遍 暂存→试跑→启用，返回生效版本（run 结果含关键词保证验收通过）。 */
async function stageTrialEnable(f: Fixture, meta: ApprovalMessage & { canPublish: boolean }, name: string, draft: string, keyword: string) {
	f.setRun(`结果（${keyword}）`);
	await f.evolution.stageProposal(alice, {
		skillName: name, title: name, evidence: `来源任务 ${name}`, summary: "s", draft,
		checks: [{ kind: "contains", text: keyword }],
	});
	const result = await f.evolution.handle(meta, `trial ${name} 输入`);
	assert.match(result!, /试跑通过/);
	const pending = await f.evolution.versions.pending(alice, name);
	assert.ok(pending);
	return await f.evolution.versions.activate(alice, name, pending!.version);
}

/** 预置一个生效版本并写入 3 次连续失败运行（触发每日修订复核信号）。 */
async function seedFailures(f: Fixture, name: string) {
	const active = await stageTrialEnable(f, adminMeta(), name, PROMPT_DRAFT, "巡检");
	for (let i = 0; i < 3; i++) {
		await f.evolution.record(alice, { kind: "skill", name, version: active.version, owner: alice },
			performance.now(), { retries: 0 }, "execution-error", undefined, {});
	}
	return active;
}

test("BRD-057：每日复核只通知脱敏纠正，取消的查询不计首次通过", async (t) => {
	const f = await setup(t);
	const version = "query-v1:" + "a".repeat(64);
	const query = parseSkillQuery("查看 Orca 全景")!;
	const cancelled = await runSkillQuery(query, async () => ({ status: "cancelled", text: "中止" }), new AbortController().signal);
	await f.evolution.queryOutcome(alice, "orca", version, "status", cancelled, performance.now(), false);
	for (const correction of ["精简输出", "缩短输出"]) {
		await f.evolution.queryOutcome(alice, "orca", version, "status", { text: "原始查询结果", retries: 0 }, performance.now(), false);
		await f.evolution.handle(adminMeta(), `feedback 需要修正 ${correction}`);
	}
	const stats = await f.evolution.handle(adminMeta(), "stats");
	assert.match(stats!, /status 首次通过 2\/2/);
	assert.doesNotMatch(stats!, /原始查询结果/);
	await f.evolution.reviewDaily(0, "Asia/Shanghai");
	await f.evolution.reviewDaily(0, "Asia/Shanghai", Date.now() + 86_400_000);
	assert.equal(f.notify.length, 1);
	assert.match(f.notify[0]!, /query-v1:aaaaaaaaaaaa/);
	assert.match(f.notify[0]!, /status 同类纠正.*2 次/);
	assert.match(f.notify[0]!, /精简输出/);
	assert.doesNotMatch(f.notify[0]!, /原始查询结果/);
	assert.deepEqual(f.asks, []);
	assert.deepEqual(f.runCalls, []);
});

test("只读查询只重试一次临时连接故障，摘要过滤原始内容，复合请求留给会话", async () => {
	const signal = new AbortController().signal;
	const orca = parseSkillQuery("查看 Orca 全景")!;
	let calls = 0;
	const result = await runSkillQuery(orca, async (args) => {
		assert.deepEqual(args, ["status", "--json"]);
		calls++;
		if (calls === 1) return { status: "failed", text: "ECONNRESET" };
		return { status: "ok", text: "ok", output: JSON.stringify({ activeWorkers: 2, tasks: [{ spec: "private" }] }) };
	}, signal);
	assert.equal(result.retries, 1);
	assert.match(result.text, /活跃 worker 2 个/);
	assert.doesNotMatch(result.text, /private/);
	assert.equal(parseSkillQuery("查看 Orca 全景并停止任务"), undefined);
	assert.equal(parseSkillQuery("查 Ease 任务列表，再创建一个"), undefined);
	assert.equal((await runSkillQuery(orca, async () => ({ status: "ok", text: "ok", output: "{}" }), signal)).issue, "验收");
	const ease = parseSkillQuery("查看 Ease 任务列表")!;
	const login = await runSkillQuery(ease, async () => ({ status: "failed", text: "尚未登录 ECONNRESET" }), signal);
	assert.equal(login.issue, "登录");
	assert.equal(login.retries, 0);
});

test("R2 暂存私有草稿：draft 展示证据、验收规则与撤销方式；未试跑不能启用；账本记录提案", async (t) => {
	const f = await setup(t);
	const reply = await f.evolution.stageProposal(alice, {
		skillName: "disk-check", title: "根分区巡检", evidence: "连续 3 次请求巡检根分区",
		summary: "巡检磁盘", draft: PROMPT_DRAFT, checks: [{ kind: "contains", text: "巡检" }],
	});
	assert.match(reply, /私有 Skill「disk-check」/);
	assert.match(reply, /\/skill trial disk-check/);
	const meta = adminMeta();
	const draft = await f.evolution.handle(meta, "draft disk-check");
	assert.ok(draft);
	assert.match(draft, /本单聊私有/);
	assert.match(draft, /证据来源：连续 3 次请求巡检根分区/);
	assert.match(draft, /验收规则：.*contains/);
	assert.match(draft, /待试跑/);
	assert.match(draft, /rollback disk-check/);
	assert.match(draft, /archive disk-check/);
	const events = await f.events();
	assert.equal(events[0]?.kind, "skill-staged");
	assert.match(events[0]!.summary, /来源：连续 3 次请求巡检根分区/);
	assert.equal(events[0]!.chatKey, alice);

	const pending = await f.evolution.versions.pending(alice, "disk-check");
	assert.ok(pending);
	assert.equal(await f.evolution.versions.get(alice, "disk-check"), undefined, "未启用前不可调用");
	const refuse = await f.evolution.handle(meta, `enable disk-check ${pending!.version}`);
	assert.match(refuse!, /尚未通过试跑/);
});

test("反思提案的 Python 入口与依赖随私有版本试跑、启用和归档", async (t) => {
	try { execFileSync("python3", ["--version"]); } catch { return t.skip("需要 python3"); }
	const f = await setup(t);
	const meta = adminMeta();
	const { evolution } = f;
	await evolution.stageProposal(alice, {
		skillName: "disk-check", title: "磁盘查询", evidence: "多次查询", summary: "按参数查询",
		draft: "查询磁盘状态", checks: [{ kind: "contains", text: "disk ok" }],
		scripts: [
			{ name: "cli.py", content: "import sys, helper\nprint(helper.value, sys.argv[1])" },
			{ name: "helper.py", content: "value = 'disk ok'" },
		],
	});
	const draft = await evolution.handle(meta, "draft disk-check");
	assert.match(draft!, /scripts\/cli.py/);
	assert.match(draft!, /scripts\/helper.py/);
	const pending = await evolution.versions.pending(alice, "disk-check");
	const gate = new ApprovalGate({ stateDir: f.dir, execute: async () => "unexpected", isAllowed: () => true });
	assert.match((await evolution.handle(meta, `trial disk-check ["${"x".repeat(400)}"]`, gate))!, /参数/);
	assert.equal(gate.pendingCount(alice), 0);
	const trial = await evolution.handle(meta, 'trial disk-check ["sample value"]', gate);
	assert.match(trial!, /\/approve/);
	assert.equal(f.runCalls.length, 0);
	assert.equal((await evolution.versions.pending(alice, "disk-check"))?.verifiedAt, undefined);
	assert.match((await gate.handleText(meta, "/approve 1"))!, /disk ok sample value/);
	assert.match((await evolution.handle(meta, `enable disk-check ${pending!.version}`))!, /已启用/);
	assert.match((await evolution.handle(meta, "share disk-check"))!, /只能在原单聊/);
	const run = (chatKey: string) => executeAdoptedSkill({
		tmpDir: path.join(f.dir, "tmp"), cwd: f.dir, resolveScript: () => null,
		resolveVersion: (name) => evolution.script(chatKey, name),
	}, { skillName: "disk-check", args: ["new value"] });
	assert.match((await run(alice)).text, /disk ok new value/);
	assert.equal((await run("bot:u:bob")).status, "rejected");
	assert.deepEqual(await fs.readdir(path.join(f.dir, "tmp", "scripts")), []);
	await evolution.handle(meta, 'checks disk-check [{"kind":"contains","text":"disk ok"}]');
	await evolution.handle(meta, 'trial disk-check ["stale"]', gate);
	await evolution.handle(meta, 'checks disk-check [{"kind":"contains","text":"changed"}]');
	assert.match((await gate.handleText(meta, "/approve 2"))!, /版本已变化/);
	assert.equal((await evolution.versions.pending(alice, "disk-check"))?.verifiedAt, undefined);
	await evolution.handle(meta, "archive disk-check");
	assert.equal((await run(alice)).status, "rejected");
});

test("R3 无有效验收规则时试跑被拒（fail-closed）：不执行、不记录、不标记已验证", async (t) => {
	const f = await setup(t);
	await f.evolution.stageProposal(alice, {
		skillName: "disk-check", title: "t", evidence: "e", summary: "s", draft: PROMPT_DRAFT,
	});
	const meta = adminMeta();
	const refused = await f.evolution.handle(meta, "trial disk-check 示例输入");
	assert.match(refused!, /未定义有效验收规则/);
	assert.match(refused!, /skill checks disk-check/);
	assert.equal(f.runCalls.length, 0, "不执行无判据的试跑");
	const pending = await f.evolution.versions.pending(alice, "disk-check");
	assert.equal(pending?.verifiedAt, undefined);
	const refuse = await f.evolution.handle(meta, `enable disk-check ${pending!.version}`);
	assert.match(refuse!, /尚未通过试跑/);
	const report = await f.evolution.handle(meta, "stats");
	assert.match(report!, /暂无可查看的任务运行记录/);
});

test("R3/R5 试跑通过后启用：进入生效版本并记账；checks 修订生成新版本且不影响生效版本", async (t) => {
	const f = await setup(t);
	f.setRun("根分区巡检完成：/ 挂载点正常（巡检）");
	await f.evolution.stageProposal(alice, {
		skillName: "disk-check", title: "根分区巡检", evidence: "e", summary: "s", draft: PROMPT_DRAFT,
		checks: [{ kind: "contains", text: "巡检" }],
	});
	const meta = adminMeta();
	const result = await f.evolution.handle(meta, "trial disk-check 巡检根分区");
	assert.match(result!, /试跑通过（代表性输入）/);
	assert.match(result!, /\/skill enable disk-check/);
	const options = f.runCalls[0]!.options as { publicRead?: boolean; checks?: unknown[]; instructions?: string };
	assert.equal(options.publicRead, false, "R1：不为试跑扩大工具面（不开放 fetch）");
	assert.equal(options.checks?.length, 1);
	const pending = await f.evolution.versions.pending(alice, "disk-check");
	assert.ok(pending?.testResult?.startsWith("试跑通过"));
	assert.ok(pending!.verifiedAt !== undefined);
	const enabled = await f.evolution.handle(meta, `enable disk-check ${pending!.version}`);
	assert.match(enabled!, /已启用 disk-check/);
	const active = await f.evolution.versions.get(alice, "disk-check");
	assert.equal(active!.version, pending!.version);
	assert.ok(eventsInclude(await f.events(), "skill-enabled", "首次启用"));

	// checks 命令：新暂存版本承载新规则，当前生效版本不动（未确认不切换、不降低验收条件）
	f.setRun("根分区巡检完成：无异常");
	const revised = await f.evolution.handle(meta, 'checks disk-check [{"kind":"contains","text":"无异常"}]');
	assert.match(revised!, /已暂存 disk-check/);
	assert.match(revised!, /当前生效版本不受影响/);
	const next = await f.evolution.versions.pending(alice, "disk-check");
	assert.ok(next && next.version !== pending!.version);
	assert.equal((await f.evolution.versions.get(alice, "disk-check"))!.version, pending!.version);
	const badChecks = await f.evolution.handle(meta, "checks disk-check 不是JSON");
	assert.match(badChecks!, /用法：\/skill checks/);
});

test("R3 试跑未通过验收：记录失败、版本保持未验证、enable 被拒", async (t) => {
	const f = await setup(t);
	f.setRun("输出不含关键字");
	await f.evolution.stageProposal(alice, {
		skillName: "disk-check", title: "t", evidence: "e", summary: "s", draft: PROMPT_DRAFT,
		checks: [{ kind: "contains", text: "巡检" }],
	});
	const meta = adminMeta();
	const failed = await f.evolution.handle(meta, "trial disk-check 输入");
	assert.match(failed!, /试跑未通过验收/);
	const pending = await f.evolution.versions.pending(alice, "disk-check");
	assert.equal(pending?.verifiedAt, undefined);
	const report = await f.evolution.handle(meta, "stats");
	assert.match(report!, /缺少输出 1 次/);
	const refuse = await f.evolution.handle(meta, `enable disk-check ${pending!.version}`);
	assert.match(refuse!, /尚未通过试跑/);
});

test("R4 固定脚本试跑：无审批通道 fail-closed；审批缝收到完整脚本；通过后标记真实试跑", async (t) => {
	const f = await setup(t);
	await f.evolution.stageProposal(alice, {
		skillName: "disk-check", title: "t", evidence: "e", summary: "s", draft: SCRIPT_DRAFT,
		checks: [{ kind: "contains", text: "disk ok" }],
	});
	const meta = adminMeta();
	const denied = await f.evolution.handle(meta, "trial disk-check");
	assert.match(denied!, /单独审批/);
	assert.equal((await f.evolution.versions.pending(alice, "disk-check"))?.verifiedAt, undefined);
	const untrusted = { chatKey: alice, fromUserid: "alice", isGroup: false, canPublish: false };
	const { gate: gateB } = fakeGate("approve");
	const deniedB = await f.evolution.handle(untrusted, "trial disk-check", gateB);
	assert.match(deniedB!, /单独审批/);

	// 出卡未决策（pending）：回调未执行，不标记已验证
	const { gate: cardGate, scripts: cardScripts } = fakeGate("card");
	const card = await f.evolution.handle(meta, "trial disk-check", cardGate);
	assert.match(card!, /等待人工决策/);
	assert.equal(cardScripts.length, 1);
	assert.equal((await f.evolution.versions.pending(alice, "disk-check"))?.verifiedAt, undefined);

	// 审批拒绝：真实试跑未通过，仍不标记
	const { gate: rejectGate } = fakeGate("reject");
	const rejected = await f.evolution.handle(meta, "trial disk-check", rejectGate);
	assert.match(rejected!, /真实试跑未通过/);
	assert.equal((await f.evolution.versions.pending(alice, "disk-check"))?.verifiedAt, undefined);

	// 审批通过：审批缝收到提取出的固定脚本，通过后标记真实试跑
	const { gate, scripts } = fakeGate("approve");
	const result = await f.evolution.handle(meta, "trial disk-check", gate);
	assert.equal(scripts.length, 1, "审批缝只收到提取出的固定脚本");
	assert.equal(scripts[0], "printf 'disk ok'");
	assert.match(result!, /真实试跑通过/);
	const tested = await f.evolution.versions.pending(alice, "disk-check");
	assert.ok(tested?.testResult?.startsWith("真实试跑通过"));
	assert.ok(tested!.verifiedAt !== undefined);
});

test("R5 启用脚本版本说明授权范围；脚本禁止全局分享", async (t) => {
	const f = await setup(t);
	const meta = adminMeta();
	const { gate } = fakeGate("approve");
	await f.evolution.stageProposal(alice, {
		skillName: "disk-check", title: "t", evidence: "e", summary: "s", draft: SCRIPT_DRAFT,
		checks: [{ kind: "contains", text: "disk ok" }],
	});
	await f.evolution.handle(meta, "trial disk-check", gate);
	const pending = await f.evolution.versions.pending(alice, "disk-check");
	assert.ok(pending);
	const enabled = await f.evolution.handle(meta, `enable disk-check ${pending!.version}`);
	assert.match(enabled!, /授权范围/);
	assert.match(enabled!, /内容被修改即拒绝/);
	assert.match(enabled!, /定时工作流/);
	assert.match(enabled!, /rollback disk-check/);
	const shared = await f.evolution.handle(meta, "share disk-check");
	assert.match(shared!, /固定脚本/);
	const refused = await f.evolution.handle(meta, `enable disk-check ${pending!.version}`.replace(pending!.version, "no-such-version"));
	assert.match(refused!, /没有找到你可启用的版本/);
});

test("R6 回退：切回上一生效版并记账；后续调用读取回退版本；无旧版提示归档；归档后不可调用", async (t) => {
	const f = await setup(t);
	const meta = adminMeta();
	const v1 = await stageTrialEnable(f, meta, "disk-check", "第一版（巡检）", "第一版");
	const v2 = await stageTrialEnable(f, meta, "disk-check", "第二版（巡检）", "第二版");
	assert.notEqual(v1.version, v2.version);
	const rolled = await f.evolution.handle(meta, "rollback disk-check");
	assert.ok(rolled!.includes(`已回退 disk-check 到 ${v1.version}`));
	assert.match(rolled!, /外部影响/);
	assert.match(rolled!, /绑定/);
	assert.equal((await f.evolution.versions.get(alice, "disk-check"))!.version, v1.version);
	f.setRun("第一版（巡检）");
	await f.evolution.handle(meta, "run disk-check 输入");
	const options = f.runCalls.at(-1)!.options as { instructions?: string };
	assert.equal(options.instructions, v1.draft, "回退后下一次调用读取上一生效版本");
	assert.ok(eventsInclude(await f.events(), "skill-rolled-back", "→"));

	// 重复启用同一版本幂等，且不丢失上一版本指针
	assert.match((await f.evolution.handle(meta, `enable disk-check ${v2.version}`))!, /已启用/);
	assert.match((await f.evolution.handle(meta, `enable disk-check ${v2.version}`))!, /已启用/);
	assert.equal((await f.evolution.versions.get(alice, "disk-check"))!.version, v2.version);
	const rolledAgain = await f.evolution.handle(meta, "rollback disk-check");
	assert.ok(rolledAgain!.includes(`已回退 disk-check 到 ${v1.version}`));

	// 无旧版：单版本 Skill 回退 → 提示归档
	await stageTrialEnable(f, meta, "solo", "唯一版本（巡检）", "唯一版本");
	const noPrev = await f.evolution.handle(meta, "rollback solo");
	assert.match(noPrev!, /没有可回退的上一生效版本/);
	assert.match(noPrev!, /\/skill archive solo/);

	// 归档：生效指针清除、不可再调用、记账
	const archived = await f.evolution.handle(meta, "archive disk-check");
	assert.match(archived!, /已归档/);
	assert.equal(await f.evolution.versions.get(alice, "disk-check"), undefined);
	const gone = await f.evolution.handle(meta, "run disk-check");
	assert.match(gone!, /当前没有可运行的/);
	assert.ok(eventsInclude(await f.events(), "skill-archived", "disk-check"));
});

test("R7 run 按生效版本执行并记录；失败进统计；反馈绑定最近一次运行", async (t) => {
	const f = await setup(t);
	const meta = adminMeta();
	const active = await stageTrialEnable(f, meta, "disk-check", PROMPT_DRAFT, "巡检");
	f.setRun("巡检完成");
	const ok = await f.evolution.handle(meta, "run disk-check 根分区");
	assert.match(ok!, /运行编号/);
	const options = f.runCalls.at(-1)!.options as { instructions?: string };
	assert.equal(options.instructions, active.draft);
	const report1 = await f.evolution.handle(meta, "stats");
	assert.match(report1!, /Skill `disk-check`/);
	f.setRun(new Error("磁盘 I/O 异常"));
	const bad = await f.evolution.handle(meta, "run disk-check 根分区");
	assert.match(bad!, /磁盘 I\/O 异常/);
	const report2 = await f.evolution.handle(meta, "stats");
	assert.match(report2!, /执行错误 1 次/);
	const feedback = await f.evolution.handle(meta, "feedback 需要修正 漏报挂载点");
	assert.match(feedback!, /已记录最近一次任务的反馈/);
	const duplicate = await f.evolution.handle(meta, "feedback 有用");
	assert.match(duplicate!, /当前没有可反馈的执行/);
});

test("R1 群聊拒绝、未知子命令交回上层、enable 缺版本号给出指引", async (t) => {
	const f = await setup(t);
	const group = { chatKey: "bot:g:1", fromUserid: "x", isGroup: true, canPublish: false };
	assert.match((await f.evolution.handle(group, "stats"))!, /单聊/);
	assert.equal(await f.evolution.handle(adminMeta(), "not-a-command"), null);
	await f.evolution.stageProposal(alice, {
		skillName: "disk-check", title: "t", evidence: "e", summary: "s", draft: PROMPT_DRAFT,
		checks: [{ kind: "contains", text: "巡检" }],
	});
	const guide = await f.evolution.handle(adminMeta(), "enable disk-check");
	assert.match(guide!, /请指定要启用的版本号/);
	assert.match(guide!, /待验收版本/);
});

test("R7 每日修订分析：复核信号产出候选并通知；R1 关停等待中止在途分析不再产出", async (t) => {
	const f = await setup(t);
	const active = await seedFailures(f, "disk-check");
	let release: (() => void) | undefined;
	f.setAsk(() => new Promise((resolve) => { release = () => resolve("修订后的巡检正文"); }));
	const review = f.evolution.reviewDaily(4, "Asia/Shanghai", Date.parse("2026-06-01T05:30:00+08:00"));
	await waitUntil(() => f.asks.length > 0);
	release!();
	await review;
	assert.equal(f.notify.length, 1);
	assert.match(f.notify[0]!, /修订提案/);
	assert.match(f.notify[0]!, /\/skill trial disk-check/);
	const pending = await f.evolution.versions.pending(alice, "disk-check");
	assert.ok(pending);
	assert.match(pending!.draft, /修订后的巡检正文/);
	assert.ok(pending!.version !== active.version);
	assert.ok(f.asks[0]!.includes("最小修订"), "修订指令要求保持任务与权限（不自动发布）");

	// 关停：abort 后在途分析结算但不产出修订/通知
	const g = await setup(t);
	await seedFailures(g, "disk-check");
	let release2: (() => void) | undefined;
	g.setAsk(() => new Promise((resolve) => { release2 = () => resolve("不应产出的修订"); }));
	const review2 = g.evolution.reviewDaily(4, "Asia/Shanghai", Date.parse("2026-06-01T05:30:00+08:00"));
	await waitUntil(() => g.asks.length > 0);
	const closing = g.evolution.close();
	release2!();
	await closing;
	await review2;
	assert.equal(g.notify.length, 0, "关停后不再产出修订通知");
	assert.equal(await g.evolution.versions.pending(alice, "disk-check"), undefined);
});

test("R7 回退建议车道：新版正式达成率低于更早版本（各 ≥5 次）→ 确定性回退建议零模型调用；无对照走修订分析", async (t) => {
	const f = await setup(t);
	// 旧版 5/5 达成。
	const v1 = await stageTrialEnable(f, adminMeta(), "disk-check", PROMPT_DRAFT, "巡检");
	for (let i = 0; i < 5; i++) {
		await f.evolution.record(alice, { kind: "skill", name: "disk-check", version: v1.version, owner: alice },
			performance.now(), { retries: 0 }, undefined, undefined, {});
	}
	// 新版 0/5（连续 5 次失败触发复核信号）。
	const v2 = await stageTrialEnable(f, adminMeta(), "disk-check", PROMPT_DRAFT_V2, "巡检");
	for (let i = 0; i < 5; i++) {
		await f.evolution.record(alice, { kind: "skill", name: "disk-check", version: v2.version, owner: alice },
			performance.now(), { retries: 0 }, "execution-error", undefined, {});
	}
	await f.evolution.reviewDaily(4, "Asia/Shanghai", Date.parse("2026-06-01T05:30:00+08:00"));
	assert.equal(f.asks.length, 0, "回退建议零模型调用");
	assert.equal(f.notify.length, 1);
	assert.match(f.notify[0]!, /正式达成率 0\/5，低于版本 \S+ 的 5\/5/);
	assert.match(f.notify[0]!, /\/skill rollback disk-check/);
	assert.match(f.notify[0]!, /不会自动回退/);
	assert.equal(await f.evolution.performance.candidate(alice), undefined, "建议推送后复核游标推进（不重复推送）");
	// 无更优旧版（旧版也失败）→ 回落 LLM 修订分析。
	const g = await setup(t);
	const w1 = await stageTrialEnable(g, adminMeta(), "disk-check", PROMPT_DRAFT, "巡检");
	for (let i = 0; i < 5; i++) {
		await g.evolution.record(alice, { kind: "skill", name: "disk-check", version: w1.version, owner: alice },
			performance.now(), { retries: 0 }, "execution-error", undefined, {});
	}
	const w2 = await stageTrialEnable(g, adminMeta(), "disk-check", PROMPT_DRAFT_V2, "巡检");
	for (let i = 0; i < 5; i++) {
		await g.evolution.record(alice, { kind: "skill", name: "disk-check", version: w2.version, owner: alice },
			performance.now(), { retries: 0 }, "execution-error", undefined, {});
	}
	g.setAsk(() => Promise.resolve("修订后的巡检正文"));
	await g.evolution.reviewDaily(4, "Asia/Shanghai", Date.parse("2026-06-01T05:30:00+08:00"));
	assert.ok(g.asks.length > 0, "无更优旧版 → 走 LLM 修订分析");
	assert.match(g.notify[0]!, /修订提案/);
});

function eventsInclude(events: { kind: string; summary: string }[], kind: string, fragment: string): boolean {
	return events.some((event) => event.kind === kind && event.summary.includes(fragment));
}

test("归档后的版本化固定脚本阻止同名安装脚本回退，范围只作用于所有者", async (t) => {
	const { evolution } = await setup(t);
	const version = await evolution.versions.stage({
		name: "disk-check", title: "巡检", summary: "检测磁盘", draft: SCRIPT_DRAFT,
		owner: alice, scope: "chat",
	});
	assert.equal(await evolution.script(alice, "disk-check"), undefined);
	await evolution.versions.markTested(alice, "disk-check", version.version, "ok");
	await evolution.versions.activate(alice, "disk-check", version.version);
	assert.match((await evolution.script(alice, "disk-check"))?.script ?? "", /disk ok/);
	await evolution.versions.archive(alice, "disk-check");
	assert.deepEqual(await evolution.script(alice, "disk-check"), { script: null });
	assert.equal(await evolution.script("bot:u:bob", "disk-check"), undefined);
});

test("BRD-055 R3：脚本型版本修订——prompt 与通知双向披露脚本冻结；纯 prompt 版不受影响", async (t) => {
	const f = await setup(t);
	const meta = adminMeta();
	// 带脚本的版本走完 暂存→试跑（单卡批准）→启用，再灌 3 次失败触发修订复核信号。
	f.setRun("结果（巡检）");
	await f.evolution.stageProposal(alice, {
		skillName: "disk-check", title: "磁盘查询", evidence: "多次查询", summary: "按参数查询",
		draft: PROMPT_DRAFT, checks: [{ kind: "contains", text: "disk ok" }],
		scripts: [{ name: "cli.py", content: "print('disk ok')" }],
	});
	// 脚本版试跑走真 ApprovalGate 的审批缝（出卡 → /approve → 宿主执行）。
	const gate = new ApprovalGate({ stateDir: f.dir, execute: async () => "unexpected", isAllowed: () => true });
	assert.match((await f.evolution.handle(meta, 'trial disk-check ["sample"]', gate))!, /\/approve/);
	assert.match((await gate.handleText(meta, "/approve 1"))!, /真实试跑通过/);
	const pending0 = await f.evolution.versions.pending(alice, "disk-check");
	const active = await f.evolution.versions.activate(alice, "disk-check", pending0!.version);
	assert.ok(active.scripts?.length, "预置版本带脚本");
	for (let i = 0; i < 3; i++) {
		await f.evolution.record(alice, { kind: "skill", name: "disk-check", version: active.version, owner: alice },
			performance.now(), { retries: 0 }, "execution-error", undefined, {});
	}
	f.setAsk(async () => "修订后的巡检正文");
	await f.evolution.reviewDaily(4, "Asia/Shanghai", Date.parse("2026-06-01T05:30:00+08:00"));
	assert.equal(f.notify.length, 1);
	assert.match(f.notify[0]!, /修订提案/);
	assert.match(f.notify[0]!, /脚本冻结/, "通知披露脚本保持原样");
	assert.ok(f.asks[0]!.includes("冻结"), "修订 prompt 明示 scripts 只读不在修订范围");
	const next = await f.evolution.versions.pending(alice, "disk-check");
	assert.ok(next);
	assert.deepEqual(next.scripts, active.scripts, "脚本内容保持原样未被改写");
});
