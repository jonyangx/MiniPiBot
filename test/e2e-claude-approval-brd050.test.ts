/**
 * BRD-050 R1 整链回归（docs/todos.md P0-1 第 3 条）：
 * `/code --engine claude` → runClaudeEngineSdk 构造的 canUseTool（分段分类链）→
 * reviewer → ApprovalGate.requestAndWait(authorizationOnly) → 裸 1/0/超时/中止/无通道 →
 * 判决回传子 Claude。fake query 经 setClaudeQueryImplForTests 注入，在生成器内取
 * options.canUseTool 主动模拟「子 Claude 发起 Bash 工具调用」，不起真进程、不触 LLM。
 *
 * 核心不变量（红先历史：旧实现借道 ClarifyService 且 `choice===0` 判拒绝、复合命令被
 * classifyCommand 元字符硬拒——修复后本文件全绿）：
 * - 回复 1 只授权一次（authorizationOnly 无 scope 泄漏），宿主执行次数恒为零（引擎自己重跑）；
 * - 0 / 拒绝意见 / 超时 / 中止 / 无通道全部 deny；自由答复不得授权；
 * - 敏感/硬拒/子 shell/超长命令在进 reviewer（出卡）之前结构性拒绝。
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { buildChatToolset, createChatResource } from "../src/chat/assembly.ts";
import { ApprovalGate } from "../src/chat/approval.ts";
import { ChatRouter } from "../src/chat/router.ts";
import { CodingWorkspace } from "../src/infra/workspaces.ts";
import { createBotRuntime } from "../src/agent/session.ts";
import { setClaudeQueryImplForTests } from "../tools/claude-sdk.ts";
import { fakeConfig } from "./helpers.ts";

/** canUseTool 判决（SDK 形态收窄——测试只关心 behavior/message）。 */
type GateDecision = { behavior: "allow" } | { behavior: "deny"; message?: string };
type CanUseTool = (toolName: string, input: Record<string, unknown>, extra?: unknown) => Promise<GateDecision>;

const PIPE_CMD = "npm test 2>&1 | tail -n 20";
const META = { chatKey: "bot:u:admin", isGroup: false, fromUserid: "admin" } as const;
const KEY = "bot:u:admin";

/** 等第 n 张审批卡出栈（requestAndWait 的 pending 注册与 safePush 均异步，轮询稳妥）。 */
async function waitForCard(pushed: string[], count: number, timeoutMs = 5000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (pushed.length < count) {
		if (Date.now() > deadline) {
			throw new Error(`等待审批卡超时：已收到 ${pushed.length} 张，期望 ${count} 张\n${pushed.join("\n---\n")}`);
		}
		await new Promise((r) => setTimeout(r, 20));
	}
}

interface ChainHarness {
	stateDir: string;
	project: string;
	gate: ApprovalGate;
	router: ChatRouter;
	pushed: string[];
	executeCalls: string[];
	executeCodingCalls: string[];
	cleanup: () => Promise<void>;
}

/**
 * 装配完整 /code claude 链：工作区 + ApprovalGate（execute/executeCoding 计数 spy + 推送捕获）
 * + trust=admin 资源（externalApproval 按 assembly.ts:288-294 注入）+ ChatRouter。
 */
async function harness(t: import("node:test").TestContext, over: {
	pendingTtlMs?: number;
	withPush?: boolean; // false = 有审批 gate 但无推送通道（fallback 态）
	sensitivePatterns?: string[];
} = {}): Promise<ChainHarness> {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-claude-gate-e2e-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const project = path.join(dir, "project");
	const state = path.join(dir, "state");
	mkdirSync(project);
	mkdirSync(state);
	writeFileSync(path.join(state, "workspaces.json"), JSON.stringify({ workspaces: { project } }));
	const config = fakeConfig(state);
	config.adminUserids = ["admin"];
	config.execReviewer = false; // 无 reviewer：白名单外命令直接到人工卡（fail-closed 可预测）
	if (over.sensitivePatterns) config.sensitivePatterns = over.sensitivePatterns;
	const runtime = await createBotRuntime(config, "test-key-no-network");
	const pushed: string[] = [];
	const executeCalls: string[] = [];
	const executeCodingCalls: string[] = [];
	const gate = new ApprovalGate({
		stateDir: state,
		isAllowed: ({ fromUserid, isGroup }) => !isGroup && fromUserid === "admin",
		execute: async (command) => { executeCalls.push(command); return `ran:${command}`; },
		executeCoding: async (command) => { executeCodingCalls.push(command); return `coded:${command}`; },
		// 必须有 push（authorizationOnly 无推送通道时直接 fallback，出不了卡）
		push: over.withPush === false ? undefined : (_chatKey, text) => { pushed.push(text); },
		pendingTtlMs: over.pendingTtlMs,
	});
	t.after(() => gate.close());
	const toolset = buildChatToolset(config);
	const resource = await createChatResource(config, runtime, {
		key: KEY, meta: META, trust: "admin", toolset,
		workspace: (() => { const ws = new CodingWorkspace(config, "e2e-claude-gate"); ws.select("project"); return ws; })(),
		approvalGate: gate,
	});
	const router = new ChatRouter({ ttlMs: 1000, maxActiveSessions: 1, timeoutMs: 1000, create: async () => resource });
	t.after(() => router.disposeAll());
	return {
		stateDir: state, project, gate, router, pushed, executeCalls, executeCodingCalls,
		cleanup: async () => {
			setClaudeQueryImplForTests(null);
			await router.disposeAll();
			gate.close();
		},
	};
}

test("BRD-050 整链：/code claude 白名单外复合管道出标准审批卡；回复 1 只授权一次、宿主执行零次、引擎自跑", { timeout: 20_000 }, async (t) => {
	const h = await harness(t, { pendingTtlMs: 60_000, sensitivePatterns: [".env"] });
	const artifact1 = path.join(h.project, "engine-artifact-1.txt");
	const artifact2 = path.join(h.project, "engine-artifact-2.txt");
	const preMatrix: GateDecision[] = [];
	const decisions: Array<Promise<GateDecision>> = [];
	setClaudeQueryImplForTests(async function* (params) {
		const options = params.options as { canUseTool?: CanUseTool };
		const call = options.canUseTool!;
		// ---- 前置拒绝矩阵：敏感/硬拒/子 shell/超长在进 reviewer（出卡）之前结构性拒绝 ----
		preMatrix.push(await call("Bash", { command: "cat .env" }, {}));
		preMatrix.push(await call("Bash", { command: "cat '.env'" }, {})); // 引号包裹敏感目标仍拒
		preMatrix.push(await call("Bash", { command: "echo secret > .env.local" }, {})); // 重定向写敏感目标
		preMatrix.push(await call("Bash", { command: "echo $(date)" }, {})); // $() 子 shell 结构
		preMatrix.push(await call("Bash", { command: `echo ${"a".repeat(2100)}` }, {})); // 超长
		// ---- 白名单外复合管道命令：第一次发起 → 出卡 → 测试回复 1 ----
		decisions.push(call("Bash", { command: PIPE_CMD }, {}));
		const first = await decisions[0]!;
		// 引擎自己执行（fake 写产物模拟子 Claude 收到 allow 后自行重跑；宿主不代跑）
		writeFileSync(artifact1, `behavior:${first.behavior}`);
		// ---- 同一命令第二次发起：authorizationOnly 无 scope 泄漏 → 再次出卡 ----
		decisions.push(call("Bash", { command: PIPE_CMD }, {}));
		const second = await decisions[1]!;
		writeFileSync(artifact2, `behavior:${second.behavior}`);
		yield { type: "result", subtype: "success", result: "engine done", is_error: false, permission_denials: [], num_turns: 2 };
	});
	try {
		const replyPromise = h.router.handle(KEY, "/code --engine claude 跑一遍测试并给我摘要", META);
		// 第一张卡：标准 authorizationOnly 卡面（#seq + 命令全文 + 快捷回复指引）
		await waitForCard(h.pushed, 1);
		const card1 = h.pushed[0]!;
		assert.match(card1, /Claude 请求本次授权 #\d+/);
		assert.match(card1, /npm test 2>&1 \| tail -n 20/, "卡面含命令全文");
		assert.match(card1, /\/approve \d+ · \/deny \d+ <意见>/);
		assert.match(card1, /回复 1 允许、0 拒绝/);
		// 出卡即停：宿主未执行、产物不存在、前置矩阵未产生任何推送
		assert.equal(h.executeCalls.length + h.executeCodingCalls.length, 0, "宿主执行次数为零");
		assert.equal(existsSync(artifact1), false, "等待授权期间引擎未执行");
		assert.equal(h.pushed.length, 1, "前置拒绝矩阵不出卡（推送数不增长）");
		// 前置矩阵逐项断言：全部 deny 且不触达 reviewer
		assert.deepEqual(preMatrix.map((d) => d.behavior), ["deny", "deny", "deny", "deny", "deny"]);
		assert.match(preMatrix[0]!.behavior === "deny" ? preMatrix[0].message ?? "" : "", /敏感目标/);
		assert.match(preMatrix[1]!.behavior === "deny" ? preMatrix[1].message ?? "" : "", /敏感目标/, "引号包裹敏感目标仍拒");
		assert.match(preMatrix[2]!.behavior === "deny" ? preMatrix[2].message ?? "" : "", /敏感目标/, "重定向写敏感目标仍拒");
		const structural = (i: number) => preMatrix[i]!.behavior === "deny" ? preMatrix[i]!.message ?? "" : "";
		assert.match(structural(3), /子 shell/, "$() 子 shell 结构拒绝");
		assert.match(structural(4), /命令过长/, "超长命令拒绝");
		// 回复 1：只授权一次，授权句柄回传引擎
		assert.match((await h.gate.handleText(META, "1")) ?? "", /已授权/);
		assert.deepEqual(await decisions[0], { behavior: "allow" }, "回复 1 → canUseTool allow");
		// 同一命令第二次发起：必须再次出卡（无 session/always 泄漏、无授权短路）
		await waitForCard(h.pushed, 2);
		assert.match(h.pushed[1]!, /Claude 请求本次授权 #\d+/, "第二张卡（#seq 递增）");
		assert.match((await h.gate.handleText(META, "1")) ?? "", /已授权/);
		assert.deepEqual(await decisions[1], { behavior: "allow" });
		// 引擎收尾：宿主执行恒为零；产物由 fake 引擎写入（引擎自跑证据）
		const reply = await replyPromise;
		assert.match(reply, /^🤖 \[local:claude\]\n\nengine done\n\n任务 ct-[0-9a-z]+-[0-9a-f]+ · 外部引擎已结束，宿主未验证。$/);
		assert.deepEqual(h.executeCalls, [], "宿主 execute 恒零（授权语义，不代跑）");
		assert.deepEqual(h.executeCodingCalls, [], "宿主 executeCoding 恒零");
		assert.equal(existsSync(artifact1), true, "引擎产物在授权后出现");
		assert.equal(existsSync(artifact2), true);
		assert.equal(h.gate.pendingCount(META.chatKey), 0, "结算后待批队列清空");
	} finally {
		await h.cleanup();
	}
});

test("BRD-050 整链拒绝矩阵：0 / 0<意见> / 超时 / 中止 全部 deny 且意见直达引擎", { timeout: 25_000 }, async (t) => {
	const h = await harness(t, { pendingTtlMs: 1100 }); // waiter 下限 1s，超时分支快速结算
	const decisions: Array<Promise<GateDecision>> = [];
	setClaudeQueryImplForTests(async function* (params) {
		const call = (params.options as { canUseTool: CanUseTool }).canUseTool!;
		for (let i = 0; i < 4; i++) {
			decisions.push(call("Bash", { command: PIPE_CMD }, {}));
			await decisions[i]!;
		}
		// 全部被拒后引擎收尾（不得臆测继续执行被拒命令）
		yield { type: "result", subtype: "success", result: "已拒绝全部命令，任务终止", is_error: false, permission_denials: [], num_turns: 4 };
	});
	try {
		const replyPromise = h.router.handle(KEY, "/code --engine claude 依次验证四种拒绝路径", META);
		// 1) 裸 0：拒绝，理由回落「用户拒绝」
		await waitForCard(h.pushed, 1);
		assert.match((await h.gate.handleText(META, "0")) ?? "", /取消/);
		const d1 = await decisions[0]!;
		assert.equal(d1.behavior, "deny");
		assert.match(d1.behavior === "deny" ? d1.message ?? "" : "", /审查员拒绝：用户拒绝/);
		// 2) 0 <意见>：拒绝理由（修正意见）原样回传引擎
		await waitForCard(h.pushed, 2);
		await h.gate.handleText(META, "0 改用 --dry-run");
		const d2 = await decisions[1]!;
		assert.equal(d2.behavior, "deny");
		assert.match(d2.behavior === "deny" ? d2.message ?? "" : "", /改用 --dry-run/, "拒绝意见直达引擎 deny message");
		// 3) 超时不回复：pending TTL 到点 → 未获授权
		await waitForCard(h.pushed, 3);
		const d3 = await decisions[2]!;
		assert.equal(d3.behavior, "deny");
		assert.match(d3.behavior === "deny" ? d3.message ?? "" : "", /未获授权/, "超时 fail-closed deny");
		assert.equal(h.executeCalls.length + h.executeCodingCalls.length, 0);
		// 4) /stop 等价中止（gate.close() 结算 aborted）→ 未获授权
		await waitForCard(h.pushed, 4);
		h.gate.close();
		const d4 = await decisions[3]!;
		assert.equal(d4.behavior, "deny");
		assert.match(d4.behavior === "deny" ? d4.message ?? "" : "", /未获授权/, "中止 fail-closed deny");
		const reply = await replyPromise;
		assert.match(reply, /已拒绝全部命令，任务终止/);
		assert.deepEqual(h.executeCalls, [], "全部拒绝路径宿主执行恒零");
		assert.deepEqual(h.executeCodingCalls, []);
	} finally {
		await h.cleanup();
	}
});

test("BRD-050 整链：无审批通道 fail-closed（MINIPIBOT_CLAUDE_GATE=1 无 reviewer），白名单与非 Bash 工具照常放行", { timeout: 15_000 }, async (t) => {
	const h = await harness(t); // 不需要 push/gate 参与——resource 不注入 approvalGate 见下
	// 独立装配：无 approvalGate → externalApproval 缺席；env 开关激活门禁（无 reviewer → fail-closed）
	const savedGateEnv = process.env.MINIPIBOT_CLAUDE_GATE;
	process.env.MINIPIBOT_CLAUDE_GATE = "1";
	const decisions: Array<Promise<GateDecision>> = [];
	let capturedAllowedTools: string[] | undefined;
	setClaudeQueryImplForTests(async function* (params) {
		const options = params.options as { canUseTool?: CanUseTool; allowedTools?: string[] };
		capturedAllowedTools = options.allowedTools;
		const call = options.canUseTool!;
		decisions.push(call("Bash", { command: "run-deploy.sh --prod" }, {})); // 白名单外 → fail-closed deny
		decisions.push(call("Bash", { command: "echo allowlisted" }, {})); // 白名单放行
		decisions.push(call("Read", { file_path: "notes.md" }, {})); // 非 Bash 工具交回 permissionMode
		for (const d of decisions) await d;
		yield { type: "result", subtype: "success", result: "gate-only done", is_error: false, permission_denials: [], num_turns: 1 };
	});
	try {
		const config = fakeConfig(h.stateDir);
		config.adminUserids = ["admin"];
		const runtime = await createBotRuntime(config, "test-key-no-network");
		const toolset = buildChatToolset(config);
		const resource = await createChatResource(config, runtime, {
			key: KEY, meta: META, trust: "admin", toolset,
			workspace: (() => { const ws = new CodingWorkspace(config, "e2e-claude-gate-nc"); ws.select("project"); return ws; })(),
			// 刻意不注入 approvalGate / clarify——纯 env 门禁态
		});
		const router = new ChatRouter({ ttlMs: 1000, maxActiveSessions: 1, timeoutMs: 1000, create: async () => resource });
		const reply = await router.handle(KEY, "/code --engine claude 无通道门禁矩阵", META);
		assert.match(reply, /gate-only done/);
		const denied = await decisions[0]!;
		assert.equal(denied.behavior, "deny");
		assert.match(denied.behavior === "deny" ? denied.message ?? "" : "", /fail-closed/, "无 reviewer 白名单外命令 fail-closed 拒绝");
		assert.deepEqual(await decisions[1], { behavior: "allow" }, "白名单命令在 env 门禁下照常放行");
		assert.deepEqual(await decisions[2], { behavior: "allow" }, "非 Bash 工具交回 permissionMode");
		// 门禁激活 → Bash 预授权撤除（allowedTools 过滤后为空）
		assert.ok(!capturedAllowedTools?.includes("Bash"), "门禁模式撤除 Bash 预授权");
	} finally {
		if (savedGateEnv === undefined) delete process.env.MINIPIBOT_CLAUDE_GATE;
		else process.env.MINIPIBOT_CLAUDE_GATE = savedGateEnv;
		await h.cleanup();
	}
});

test("BRD-050 整链：有审批 gate 无推送通道 → fallback「无审批通道」deny，不出卡不执行", { timeout: 15_000 }, async (t) => {
	const h = await harness(t, { withPush: false }); // approval 注入但 gate 无 push → requestAndWait 即 fallback
	const decisions: Array<Promise<GateDecision>> = [];
	setClaudeQueryImplForTests(async function* (params) {
		const call = (params.options as { canUseTool: CanUseTool }).canUseTool!;
		decisions.push(call("Bash", { command: PIPE_CMD }, {}));
		await decisions[0]!;
		yield { type: "result", subtype: "success", result: "fallback done", is_error: false, permission_denials: [], num_turns: 1 };
	});
	try {
		const reply = await h.router.handle(KEY, "/code --engine claude 无推送通道", META);
		assert.match(reply, /fallback done/);
		const d = await decisions[0]!;
		assert.equal(d.behavior, "deny");
		assert.match(d.behavior === "deny" ? d.message ?? "" : "", /未获授权/, "无推送通道 fallback → fail-closed deny");
		assert.equal(h.pushed.length, 0, "无推送通道不出卡");
		assert.equal(h.gate.pendingCount(META.chatKey), 0, "fallback 不建 pending");
		assert.deepEqual(h.executeCalls, []);
		assert.deepEqual(h.executeCodingCalls, []);
	} finally {
		await h.cleanup();
	}
});

test("BRD-050 整链：自由答复「可以先解释一下吗」不得授权——穿透返回 null、pending 保留、最终超时 deny", { timeout: 15_000 }, async (t) => {
	const h = await harness(t, { pendingTtlMs: 1100 });
	const decisions: Array<Promise<GateDecision>> = [];
	setClaudeQueryImplForTests(async function* (params) {
		const call = (params.options as { canUseTool: CanUseTool }).canUseTool!;
		decisions.push(call("Bash", { command: PIPE_CMD }, {}));
		await decisions[0]!;
		yield { type: "result", subtype: "success", result: "free-text done", is_error: false, permission_denials: [], num_turns: 1 };
	});
	try {
		const replyPromise = h.router.handle(KEY, "/code --engine claude 自由答复不得授权", META);
		await waitForCard(h.pushed, 1);
		// 自由答复：不匹配任何审批路由 → 穿透（null），pending 保留、不结算
		assert.equal(await h.gate.handleText(META, "可以先解释一下吗"), null, "自由答复不授权也不吞消息");
		assert.equal(h.gate.pendingCount(META.chatKey), 1, "pending 仍在等待");
		assert.equal(h.pushed.length, 1, "自由答复不产生新卡");
		assert.equal(h.executeCalls.length + h.executeCodingCalls.length, 0);
		// 不再答复 → 超时 → deny（旧实现缺陷回归点：自由文本曾被误当选项判拒绝/授权）
		const d = await decisions[0]!;
		assert.equal(d.behavior, "deny");
		assert.match(d.behavior === "deny" ? d.message ?? "" : "", /未获授权/);
		const reply = await replyPromise;
		assert.match(reply, /free-text done/);
		assert.deepEqual(h.executeCalls, []);
	} finally {
		await h.cleanup();
	}
});
