/** BRD-025 R3：续跑核账（权限/工作区身份/基线漂移/未知副作用/恢复面）与续跑闭环。 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import { createBotRuntime } from "../../src/agent/session.ts";
import { CodingWorkspace } from "../../src/infra/workspaces.ts";
import { createCodingResumeTool, resumeCodingTask, type PiCodingAgentDeps } from "../../src/chat/coding-agent.ts";
import { runPiCodingDelivery } from "../../src/chat/coding-delivery.ts";
import { CodingTaskStore } from "../../src/chat/coding-task-store.ts";
import { fakeConfig } from "../helpers.ts";

function fixture(t: { after: (fn: () => void) => void }): { state: string; store: CodingTaskStore } {
	const state = fs.mkdtempSync(path.join(os.tmpdir(), "coding-resume-"));
	t.after(() => fs.rmSync(state, { recursive: true, force: true }));
	return { state, store: new CodingTaskStore({ config: fakeConfig(state) }) };
}

/** runTurn fake：捕获委派任务文本并回固定回复（同 e2e codingSessionStub 口径）。 */
function stubSessionFactory(captured: string[], reply: string) {
	return async (options: { customTools?: unknown[] }) => {
		void options;
		let handler: ((event: unknown) => void) | undefined;
		return {
			subscribe: (fn: (event: unknown) => void) => { handler = fn; return () => { handler = undefined; }; },
			prompt: async (text: string) => {
				captured.push(text);
				handler?.({ type: "message_end", message: { role: "assistant", content: reply } });
			},
			abort: async () => {},
			waitForIdle: async () => {},
			dispose: async () => {},
			messages: () => [],
		} as never;
	};
}

async function buildDeps(state: string, chatKey = "demo:u:alice", authorize?: () => boolean): Promise<{ deps: PiCodingAgentDeps; workspace: CodingWorkspace; store: CodingTaskStore }> {
	const config = fakeConfig(state);
	const runtime = await createBotRuntime(config, "test-key-no-network");
	const workspace = new CodingWorkspace(config, chatKey);
	const store = new CodingTaskStore({ config });
	return { deps: { config, runtime, workspace, chatKey, owner: "alice", authorize, taskStore: store }, workspace, store };
}

test("coding_resume：未知任务/跨主体 → 统一零数据（AC-1）", async (t) => {
	const { state } = fixture(t);
	const { deps, workspace, store } = await buildDeps(state);
	const record = await store.create({ chatKey: "bot:u:other", owner: "mallory", goal: "别人的任务", workspaceRoot: workspace.root() });
	assert.equal(await resumeCodingTask(deps, record.id), "任务不存在或无权访问。");
	assert.equal(await resumeCodingTask(deps, "ct-notexist-000000"), "任务不存在或无权访问。");
});

test("coding_resume：已完成/已取消任务不续跑", async (t) => {
	const { state } = fixture(t);
	const { deps, workspace, store } = await buildDeps(state);
	const done = await store.create({ chatKey: deps.chatKey!, owner: "alice", goal: "已完成", workspaceRoot: workspace.root() });
	store.finish(done, { status: "completed", verification: "ok" });
	assert.match(await resumeCodingTask(deps, done.id), /已完成/);
	const cancelled = await store.create({ chatKey: deps.chatKey!, owner: "alice", goal: "已取消", workspaceRoot: workspace.root() });
	store.finish(cancelled, { status: "cancelled" });
	assert.match(await resumeCodingTask(deps, cancelled.id), /已取消/);
});

test("coding_resume：权限撤销 → 阻断 + 可读原因（AC-3）", async (t) => {
	const { state } = fixture(t);
	const { workspace, store } = await buildDeps(state);
	const record = await store.create({ chatKey: "demo:u:alice", owner: "alice", goal: "g", workspaceRoot: workspace.root() });
	store.finish(record, { status: "paused" });
	const revoked = await buildDeps(state, "demo:u:alice", () => false);
	const text = await resumeCodingTask(revoked.deps, record.id);
	assert.match(text, /续跑已暂停/);
	assert.match(text, /无编码权限/);
	const persisted = store.load(record.id, "demo:u:alice")!;
	assert.equal(persisted.resumeBlock?.code, "permission");
});

test("coding_resume：工作区身份不一致 → 阻断 + 下一步（R3 身份核对）", async (t) => {
	const { state } = fixture(t);
	const { deps, workspace, store } = await buildDeps(state);
	const other = fs.mkdtempSync(path.join(os.tmpdir(), "coding-other-ws-"));
	t.after(() => fs.rmSync(other, { recursive: true, force: true }));
	const record = await store.create({ chatKey: deps.chatKey!, owner: "alice", goal: "g", workspaceRoot: other });
	store.finish(record, { status: "paused" });
	const text = await resumeCodingTask(deps, record.id);
	assert.match(text, /工作区/);
	assert.match(text, /不一致/);
	assert.match(text, /\/work/);
});

test("coding_resume：基线漂移 → 阻断；--confirm 显式确认后放行（AC-3）", async (t) => {
	const { state } = fixture(t);
	const gitAvailable = (() => { try { execFileSync("git", ["--version"], { stdio: "ignore" }); return true; } catch { return false; } })();
	if (!gitAvailable) { t.skip("git 不可用"); return; }
	const { deps, workspace, store } = await buildDeps(state);
	const root = workspace.root();
	execFileSync("git", ["init", "-q"], { cwd: root });
	fs.writeFileSync(path.join(root, "a.txt"), "1");
	execFileSync("git", ["add", "."], { cwd: root });
	execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", "base"], { cwd: root });
	const record = await store.create({ chatKey: deps.chatKey!, owner: "alice", goal: "git 任务", workspaceRoot: root });
	store.finish(record, { status: "paused" });
	// 基线漂移：任务基线之后出现新提交。
	fs.writeFileSync(path.join(root, "b.txt"), "2");
	execFileSync("git", ["add", "."], { cwd: root });
	execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", "drift"], { cwd: root });
	const blocked = await resumeCodingTask(deps, record.id);
	assert.match(blocked, /基线已漂移/);
	assert.match(blocked, /--confirm/);
	const persisted = store.load(record.id, deps.chatKey!)!;
	assert.equal(persisted.resumeBlock?.code, "baseline_drift");
	// --confirm 确认后续跑真正执行（stub 会话收到续跑提示）。
	const captured: string[] = [];
	const confirmedDeps = { ...deps, config: deps.config, runtime: deps.runtime, workspace: deps.workspace };
	const text = await resumeCodingTask(confirmedDeps, record.id, { confirm: true, createSession: stubSessionFactory(captured, "续跑完成") });
	assert.match(text, /续跑任务/);
	assert.ok(captured[0].includes("git 任务"), "续跑提示含原始目标");
	assert.equal(store.load(record.id, deps.chatKey!)!.status, "completed");
});

test("coding_resume：在途副作用未知 → 阻断；--confirm 放行（AC-3）", async (t) => {
	const { state } = fixture(t);
	const { deps, workspace, store } = await buildDeps(state);
	const record = await store.create({ chatKey: deps.chatKey!, owner: "alice", goal: "中止任务", workspaceRoot: workspace.root() });
	store.finish(record, { status: "paused", unverifiedRuntime: true });
	const blocked = await resumeCodingTask(deps, record.id);
	assert.match(blocked, /副作用未知|结果未知/);
	assert.match(blocked, /--confirm/);
	const captured: string[] = [];
	await resumeCodingTask(deps, record.id, { confirm: true, createSession: stubSessionFactory(captured, "done") });
	assert.ok(captured[0].includes("中止任务"));
});

test("coding_resume：从已确认边界续跑——变更对账进提示，完成后任务收口（AC-1/AC-2）", async (t) => {
	const { state } = fixture(t);
	const { deps, workspace, store } = await buildDeps(state);
	const root = workspace.root();
	const { createHash } = await import("node:crypto");
	const shaOf = (data: string) => createHash("sha256").update(data).digest("hex");
	fs.writeFileSync(path.join(root, "impl.ts"), "impl content\n");
	const record = await store.create({ chatKey: deps.chatKey!, owner: "alice", goal: "实现功能 X", workspaceRoot: root });
	const journal = store.createJournal(record);
	const index = journal.beginStep({ kind: "write", description: "write impl.ts", files: [{ path: "impl.ts", preSha256: null, postSha256: shaOf("impl content\n") }] });
	journal.markFileWritten(index!, "impl.ts", shaOf("impl content\n"));
	journal.endStep(index!, "已写入并通过验证");
	store.finish(record, { status: "paused", remaining: "补测试并跑通" });
	const captured: string[] = [];
	const text = await resumeCodingTask(deps, record.id, { createSession: stubSessionFactory(captured, "全部完成，测试通过") });
	assert.match(text, /续跑任务/);
	assert.ok(captured[0].includes("实现功能 X"), "续跑提示含目标");
	assert.ok(captured[0].includes("已完成步骤"), "续跑提示含确认边界");
	assert.ok(captured[0].includes("impl.ts"), "续跑提示含变更对账");
	assert.ok(captured[0].includes("补测试并跑通"), "续跑提示含剩余工作");
	const final = store.load(record.id, deps.chatKey!)!;
	assert.equal(final.status, "completed");
	assert.equal(final.acceptance?.status, "unverified");
	assert.match(final.verification ?? "", /未配置验证检查/);
	assert.doesNotMatch(final.verification ?? "", /全部完成，测试通过/);
	assert.equal(final.resumeBlock, undefined, "成功续跑清除受阻标记");
});

test("coding_resume：全部变更冲突且无确认边界 → 阻断并给下一步（R3 只续跑已确认步骤）", async (t) => {
	const { state } = fixture(t);
	const { deps, workspace, store } = await buildDeps(state);
	const root = workspace.root();
	const { createHash } = await import("node:crypto");
	const shaOf = (data: string) => createHash("sha256").update(data).digest("hex");
	fs.writeFileSync(path.join(root, "x.ts"), "external overwrite\n");
	const record = await store.create({ chatKey: deps.chatKey!, owner: "alice", goal: "冲突任务", workspaceRoot: root });
	record.changes = [{ path: "x.ts", preSha256: shaOf("original\n"), postSha256: shaOf("written\n"), at: 1, step: 0 }];
	record.steps = [{ index: 0, kind: "write", description: "write x.ts", status: "unknown", files: [{ path: "x.ts", preSha256: shaOf("original\n"), postSha256: shaOf("written\n"), state: "written" }], at: 0 }];
	store.finish(record, { status: "paused" });
	const text = await resumeCodingTask(deps, record.id);
	assert.match(text, /没有任何已确认的变更/);
	assert.match(text, /漂移文件：x\.ts/, "列出漂移文件明细（不只计数）");
	assert.match(text, /\/code diff|rollback|cancel/);
});

test("coding_resume 工具：privileged 会话模型侧入口，零数据回复对未知 taskId", async (t) => {
	const { state } = fixture(t);
	const { deps } = await buildDeps(state);
	const tool = createCodingResumeTool(deps);
	assert.equal(tool.name, "coding_resume");
	const exec = tool.execute as (id: string, params: unknown) => Promise<unknown>;
	const miss = await exec("t1", { taskId: "ct-xxx-000000" }) as { content: Array<{ text: string }> };
	assert.match(miss.content[0].text, /任务不存在或无权访问/);
	const captured: string[] = [];
	const ok = await exec("t2", {}) as { content: Array<{ text: string }> };
	void captured;
	assert.match(ok.content[0].text, /任务不存在或无权访问/, "无可续跑任务时同样零数据（该 chat 无记录）");
});

test("宿主验收失败保留续跑，复验通过后同一任务才完成并进入经验候选", async (t) => {
	const { state } = fixture(t);
	const { deps, workspace, store } = await buildDeps(state);
	deps.config.verify = { checks: [{ cmd: "test -f verification-marker" }], fixAttempts: 0, checkTimeoutMs: 2000 };
	const evidence: string[] = [];
	deps.experience = { observeTask: (input) => { evidence.push(input.verification); } };
	const first = await runPiCodingDelivery(deps, "确认交付", {
		createSession: stubSessionFactory([], "模型报告完成"),
	});
	const record = store.latestResumeable(deps.chatKey!)!;
	assert.equal(first.acceptance, "verification_failed");
	assert.equal(record.status, "paused");
	assert.equal(record.acceptance?.status, "verification_failed");
	assert.deepEqual(evidence, []);

	fs.writeFileSync(path.join(workspace.root(), "verification-marker"), "verified");
	const second = await resumeCodingTask(deps, record.id, { createSession: stubSessionFactory([], "继续验收") });
	assert.match(second, /交付验收.*已验证/);
	assert.equal(store.list(deps.chatKey!).length, 1);
	const completed = store.load(record.id, deps.chatKey!)!;
	assert.equal(completed.status, "completed");
	assert.equal(completed.acceptance?.status, "verified");
	assert.equal(evidence.length, 1);
	assert.match(evidence[0], /已验证/);
});

test("coding_resume：验证配置漂移 → 列出确认范围阻断；--confirm 放行", async (t) => {
	const { state } = fixture(t);
	const { deps, workspace, store } = await buildDeps(state);
	deps.config.verify = { checks: [{ cmd: "node --version" }], fixAttempts: 2, checkTimeoutMs: 300_000 };
	const record = await store.create({ chatKey: deps.chatKey!, owner: "alice", goal: "验证对账任务", workspaceRoot: workspace.root() });
	// 旧验收命令集 digest（任务此前绑定的范围）与当前 config 解析不一致。
	store.finish(record, {
		status: "paused", verification: "交付验收：verification_failed",
		acceptance: { status: "verification_failed", setDigest: "stale-digest-of-old-checks", checksRequired: true },
	});
	const blocked = await resumeCodingTask(deps, record.id);
	assert.match(blocked, /验证配置已变化/, "digest 不一致 fail-closed 阻断");
	assert.match(blocked, /当前范围（config，共 1 项）：`node --version`/, "列出确认范围（来源+条数+命令）");
	assert.match(blocked, /--confirm/);
	// --confirm（同 approveValidatorChange 通道）确认后真正续跑。
	const captured: string[] = [];
	const resumed = await resumeCodingTask(deps, record.id, { confirm: true, approveValidatorChange: true, createSession: stubSessionFactory(captured, "done") });
	assert.match(resumed, /续跑任务/, "--confirm 放行进入续跑");
	assert.ok(captured[0].includes("验证对账任务"), "--confirm 放行进入续跑");
});

test("coding_resume：lite 记录 → 现场核对指引（git status/diff vs 基线），禁止套用 Pi 检查点", async (t) => {
	const { state } = fixture(t);
	const { deps, workspace, store } = await buildDeps(state);
	const record = await store.create({ chatKey: deps.chatKey!, owner: "alice", goal: "外部引擎任务", workspaceRoot: workspace.root(), engine: "claude", trackMode: "lite" });
	record.baseline.gitHead = "abc1234567890abcdef1234567890abcdef1234";
	store.finish(record, { status: "paused" });
	const text = await resumeCodingTask(deps, record.id);
	assert.match(text, /现场核对/);
	assert.match(text, /git status/);
	assert.match(text, /git diff --stat abc12345/, "基线短 SHA 进指引");
	assert.match(text, /不套用 Pi 检查点/);
	assert.match(text, /重新发起/);
});
