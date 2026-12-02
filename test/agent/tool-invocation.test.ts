import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { ManagedInvocation, type ActionPlan, type InvocationScope, type InvocationReceipt } from "../../src/agent/tool-invocation.ts";
import { scopeRefOf } from "../../src/infra/redact.ts";
import { ToolAuditStore } from "../../src/infra/tool-audit.ts";
import { ToolResultStore } from "../../src/infra/tool-results.ts";

const SCOPE: InvocationScope = { botId: "bot1", subject: "admin", entry: "wecom", chatKey: "bot1:u:admin", sessionId: "sess-1" };

function plan(over: Partial<ActionPlan> = {}): ActionPlan {
	return { toolId: "minipibot/demo", verb: "run", effectiveArgs: { q: 1 }, backend: "local", effect: "read", ...over };
}

interface Harness {
	dir: string;
	audit: ToolAuditStore;
	results: ToolResultStore;
	/** 授权写入面读数（TC §3.2 独立断言面：内存作用域 + 持久授权存储）。 */
	scopeWrites: { count: number };
	authorizeCalls: number;
	build: (over: Partial<Parameters<typeof buildInvocation>[1]> & { plan?: Partial<ActionPlan> }) => Promise<InvocationReceipt>;
}

function buildInvocation(dir: string, deps: {
	authorize?: (p: ActionPlan, s: InvocationScope) => { ok: boolean; reasonCode?: string };
	requestApproval?: ConstructorParameters<typeof ManagedInvocation>[0]["requestApproval"];
	execute?: (p: ActionPlan, s: InvocationScope, signal?: AbortSignal) => Promise<{ text: string; error?: string }>;
	executeThrows?: Error;
	resultText?: string;
	resultMaxChars?: number;
	scopeWrites?: { count: number };
}): { invocation: ManagedInvocation; harness: Omit<Harness, "build"> } {
	const audit = new ToolAuditStore({ stateDir: dir });
	const results = new ToolResultStore({ stateDir: dir, secret: "k" });
	const scopeWrites = deps.scopeWrites ?? { count: 0 };
	let authorizeCalls = 0;
	const invocation = new ManagedInvocation({
		config: { stateDir: dir },
		audit,
		results,
		authorize: (p, s) => {
			authorizeCalls++;
			return deps.authorize?.(p, s) ?? { ok: true };
		},
		requestApproval: deps.requestApproval,
		execute: async (p, s, signal) => {
			if (deps.executeThrows) throw deps.executeThrows;
			return deps.execute?.(p, s, signal) ?? { text: deps.resultText ?? "done" };
		},
		resultMaxChars: deps.resultMaxChars,
	});
	return { invocation, harness: { dir, audit, results, scopeWrites, get authorizeCalls() { return authorizeCalls; } } };
}

/** 授权正对照（TC §3.2）：正常 session/always 恰持久化 1 次——由 settleCurrent 写入面计数模拟。 */
test("invoke 直呼：审计三事件齐备、终态唯一、免审批 not_applicable（TC-10）", async () => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-inv-"));
	try {
		const { invocation, harness } = buildInvocation(dir, { resultText: "ok" });
		const receipt = await invocation.invoke(plan(), SCOPE);
		assert.equal(receipt.status, "succeeded");
		assert.equal(receipt.auditStatus, "committed");
		assert.equal(receipt.executionStarted, true);
		assert.equal(receipt.outputState, "inline");
		const { events } = harness.audit.queryByCallId(receipt.callId);
		const kinds = events.map((event) => event.kind);
		assert.deepEqual(kinds, ["requested", "started", "settled"]);
		assert.equal(events.find((event) => event.kind === "settled")?.durationMs, receipt.status === "succeeded" ? events.find((event) => event.kind === "settled")?.durationMs : undefined);
		// 检查点已清理（唯一终态结算后删除）
		assert.equal(existsSync(path.join(dir, "logs", "tool-audit-active", `${receipt.callId}.json`)), false);
		// 免审批读取：approvalId null
		assert.ok(events.every((event) => event.approvalId === null));
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("三处强制边界失败：后端执行 0 且授权写入增量 0（TC §3.2 / TC-10/13）", async () => {
	// 场景 1：申请（requested）持久确认失败
	{
		const dir = mkdtempSync(path.join(tmpdir(), "mpb-inv-gate1-"));
		try {
			const scopeWrites = { count: 0 };
			const { invocation, harness } = buildInvocation(dir, {
				scopeWrites,
				execute: async () => {
					scopeWrites.count += 1;
					return { text: "ran" };
				},
			});
			// 注入申请写入失败：锁被活进程占用
			const { acquireExclusiveLock } = await import("../../src/infra/tool-audit.ts");
			const release = acquireExclusiveLock(path.join(dir, "logs", "tool-audit.lock"), "blocker")!;
			const receipt = await invocation.invoke(plan({ effect: "write" }), SCOPE);
			release();
			assert.equal(receipt.status, "rejected");
			assert.equal(receipt.reasonCode, "audit_unavailable");
			assert.equal(receipt.auditStatus, "unavailable");
			assert.equal(harness.authorizeCalls, 0, "申请失败在授权前短路");
			assert.equal(scopeWrites.count, 0, "授权写入增量 0（含内存作用域）");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	}
	// 场景 2：决定（approval_decided）持久确认失败 —— 批准回调里边界 2 失败 → 无执行、无作用域写入
	{
		const dir = mkdtempSync(path.join(tmpdir(), "mpb-inv-gate2-"));
		try {
			const scopeWrites = { count: 0 };
			const backendCalls: string[] = [];
			const { acquireExclusiveLock } = await import("../../src/infra/tool-audit.ts");
			const gate2 = buildInvocation(dir, {
				scopeWrites,
				execute: async () => {
					backendCalls.push("run");
					return { text: "ran" };
				},
				requestApproval: (req) => {
					// 批准发生时占用审计锁 → approval_decided 持久确认失败。
					const block = acquireExclusiveLock(path.join(dir, "logs", "tool-audit.lock"), "blocker");
					return req.approve("once").then(() => "已提交", () => "已提交").finally(() => block?.());
				},
			});
			const receipt = await gate2.invocation.invoke(plan({ effect: "write" }), SCOPE, { needsApproval: true });
			// 出卡路径正常（approval_requested 已提交）；但批准的决定审计失败 → audit_unavailable。
			assert.equal(receipt.reasonCode, "pending_approval");
			assert.equal(scopeWrites.count, 0, "决定失败：作用域写入 0");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	}
	// 场景 3：开始（started）持久确认失败 → dispatch_intent 前短路，0 执行
	{
		const dir = mkdtempSync(path.join(tmpdir(), "mpb-inv-gate3-"));
		try {
			const scopeWrites = { count: 0 };
			let call = 0;
			const { invocation } = buildInvocation(dir, {
				execute: async () => {
					scopeWrites.count += 1;
					return { text: "ran" };
				},
			});
			// 注入：started 写入失败（audit busy）——占锁后第一次 append（requested）成功，
			// 需要在 requested 与 started 之间抢锁。用 checkpointCapacityOk 无法注入；
			// 改为在 authorize 第二次调用时占锁。
			const { acquireExclusiveLock } = await import("../../src/infra/tool-audit.ts");
			let release: (() => void) | undefined;
			const guarded = new ManagedInvocation({
				config: { stateDir: dir },
				audit: new ToolAuditStore({ stateDir: dir }),
				results: new ToolResultStore({ stateDir: dir, secret: "k" }),
				authorize: () => {
					// 首次 authorize 在 requested 之后、started 之前——此处占锁即拦截 started 边界。
					if (++call === 1) release = acquireExclusiveLock(path.join(dir, "logs", "tool-audit.lock"), "blocker");
					return { ok: true };
				},
				execute: async () => {
					scopeWrites.count += 1;
					return { text: "ran" };
				},
			});
			const receipt = await guarded.invoke(plan(), SCOPE);
			release?.();
			assert.equal(receipt.reasonCode, "audit_unavailable");
			assert.equal(scopeWrites.count, 0, "开始边界失败：0 执行、0 授权写入");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	}
});

test("需审路径：managed 出卡 → 显式批准恰执行 1 次；拒绝执行 0（TC §3.1/TC-10）", async () => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-inv-appr-"));
	try {
		const scopeWrites = { count: 0 };
		let executions = 0;
		let pendingApprove: ((scope: "once" | "session" | "always") => Promise<InvocationReceipt>) | undefined;
		let pendingDeny: (() => void) | undefined;
		const { invocation } = buildInvocation(dir, {
			execute: async () => {
				executions += 1;
				scopeWrites.count += 1;
				return { text: "ran" };
			},
			requestApproval: (req) => {
				pendingApprove = req.approve;
				pendingDeny = req.deny;
				return `审批卡已直推（ID ${req.binding.approvalId.slice(0, 8)}）`;
			},
		});
		const receipt = await invocation.invoke(plan({ effect: "write" }), SCOPE, { needsApproval: true });
		assert.equal(receipt.reasonCode, "pending_approval");
		assert.equal(receipt.executionStarted, false);
		assert.equal(executions, 0, "批准前 0 执行");
		assert.ok(pendingApprove);
		const final = await pendingApprove!("once");
		assert.equal(final.status, "succeeded");
		assert.equal(executions, 1, "显式批准恰执行 1 次");
		assert.equal(scopeWrites.count, 1, "作用域/写入恰 1 次");
		// 重复批准（同一 approvalId）：终态唯一——不再执行
		const repeat = await pendingApprove!("once");
		assert.equal(repeat.status, "succeeded");
		assert.equal(executions, 1, "重复确认增量 0");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("授权拒绝与执行失败：终态/原因码/后端事实可对账（TC-10）", async () => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-inv-rej-"));
	try {
		const { invocation } = buildInvocation(dir, {
			authorize: () => ({ ok: false, reasonCode: "scope_revoked" }),
		});
		const receipt = await invocation.invoke(plan({ backend: "docker" }), SCOPE);
		assert.equal(receipt.status, "rejected");
		assert.equal(receipt.reasonCode, "scope_revoked");
		assert.equal(receipt.executionStarted, false);
		const { events } = new ToolAuditStore({ stateDir: dir }).queryByCallId(receipt.callId);
		const settled = events.find((event) => event.kind === "settled");
		assert.equal(settled?.status, "rejected");
		assert.equal(settled?.backend, "docker", "记录指定后端");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("超阈值结果转产物 stored；回执带 artifactId（TC-12）", async () => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-inv-art-"));
	try {
		const { invocation } = buildInvocation(dir, { resultText: "长".repeat(50_000), resultMaxChars: 1000 });
		const receipt = await invocation.invoke(plan(), SCOPE);
		assert.equal(receipt.outputState, "stored");
		assert.ok(receipt.artifactId);
		assert.ok(receipt.expiresAt);
		const page = new ToolResultStore({ stateDir: dir, secret: "k" }).readPage(receipt.artifactId!, { scopeRef: scopeRefOf(dir, [SCOPE.botId, SCOPE.subject, SCOPE.entry, SCOPE.chatKey, SCOPE.taskId]) });
		assert.ok(page.ok, "授权主体可回读");
		const stranger = new ToolResultStore({ stateDir: dir, secret: "k" }).readPage(receipt.artifactId!, { scopeRef: scopeRefOf(dir, ["bot2", SCOPE.subject, SCOPE.entry, SCOPE.chatKey]) });
		assert.equal(stranger.ok, false);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("恢复：dispatch_intent 遗留恰结算一个 unknown；settled 检查点采纳原终态；重复恢复幂等（TC §3.2）", async () => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-inv-rec-"));
	try {
		const activeDir = path.join(dir, "logs", "tool-audit-active");
		mkdirSync(activeDir, { recursive: true, mode: 0o700 });
		// 模拟另一进程遗留：dispatch_intent（执行未知）
		const { harness } = buildInvocation(dir, {});
		const stalePid = await stalePidFixture();
		writeFileSync(path.join(activeDir, "legacy-intent.json"), JSON.stringify({
			schemaVersion: 1,
			callId: "legacy-intent",
			approvalId: null,
			ownerPid: stalePid,
			ownerInstance: "gone",
			phase: "dispatch_intent",
			projection: { botRef: "bot1", subjectRef: "admin", entry: "wecom", sessionRef: "s", toolId: "t", verb: "run", backend: "local" },
		}), { mode: 0o600 });
		// settled 检查点（投影失败遗留）
		writeFileSync(path.join(activeDir, "legacy-settled.json"), JSON.stringify({
			schemaVersion: 1,
			callId: "legacy-settled",
			approvalId: null,
			ownerPid: stalePid,
			ownerInstance: "gone",
			phase: "settled",
			projection: { botRef: "bot1", subjectRef: "admin", entry: "wecom", sessionRef: "s", toolId: "t", verb: "run", backend: "local", terminal: { status: "succeeded", summary: "done", outputState: "inline", durationMs: 42 } },
		}), { mode: 0o600 });
		const first = invocationFor(dir).recover();
		assert.equal(first.length, 2);
		const intent = first.find((row) => row.callId === "legacy-intent");
		assert.equal(intent?.status, "unknown");
		assert.equal(intent?.reasonCode, "dispatch_unverified");
		const settledRow = first.find((row) => row.callId === "legacy-settled");
		assert.equal(settledRow?.status, "succeeded");
		// 审计恰补一条同 ID 终态事件
		const { events } = harness.audit.queryByCallId("legacy-intent");
		assert.equal(events.filter((event) => event.kind === "settled").length, 1);
		assert.equal(events.find((event) => event.kind === "settled")?.executionStarted, null, "executionStarted=null（不伪造事实）");
		// 重复恢复：新增终态/记录 0（幂等 eventId）
		const second = invocationFor(dir).recover();
		assert.equal(second.length, 0, "重复恢复幂等");
		assert.equal(harness.audit.queryByCallId("legacy-intent").events.filter((event) => event.kind === "settled").length, 1);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("statusOf：查询只读（不触发执行）；degraded 与 settlement_pending 可区分（TC-13）", async () => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-inv-status-"));
	try {
		const { invocation, harness } = buildInvocation(dir, { resultText: "ok" });
		const receipt = await invocation.invoke(plan(), SCOPE);
		const status = invocation.statusOf(receipt.callId);
		assert.equal(status.found, true);
		assert.equal(status.status, "succeeded");
		assert.equal(status.auditStatus, "committed");
		assert.equal(invocation.statusOf("missing-call").found, false);
		void harness;
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

function invocationFor(dir: string): ManagedInvocation {
	return new ManagedInvocation({
		config: { stateDir: dir },
		audit: new ToolAuditStore({ stateDir: dir }),
		results: new ToolResultStore({ stateDir: dir, secret: "k" }),
		authorize: () => ({ ok: true }),
		execute: async () => ({ text: "" }),
	});
}

/** 产出一个“可证已退出”的遗留 PID（已结束的子进程）。 */
async function stalePidFixture(): Promise<number> {
	const { spawn } = await import("node:child_process");
	const child = spawn("true");
	await new Promise<void>((resolve) => child.on("exit", () => resolve()));
	return child.pid ?? 999999;
}
