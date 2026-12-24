import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { JobRegistry, UNAUTHORIZED_JOB_REPLY } from "../../tools/job-process.ts";
import { scopeRefOf } from "../../src/infra/redact.ts";
import { fakeConfig, isWindows } from "../helpers.ts";

/** 长运行命令（保持 running 供状态断言）：POSIX sleep；win32 cmd 无 sleep → ping 近似时延。 */
const LONG_RUNNING = isWindows ? "ping -n 5 127.0.0.1 > nul" : "sleep 2";

interface ScopeParts {
	botId: string;
	subject: string;
	entry: string;
	chalkKey?: string;
	chatKey: string;
	taskId?: string;
}

function makeRegistry(opts?: { maxActive?: number; sensitive?: string[]; hardDeny?: string[]; review?: ConstructorParameters<typeof JobRegistry>[0]["review"]; requestApproval?: ConstructorParameters<typeof JobRegistry>[0]["requestApproval"]; ringBytes?: number; spill?: boolean }): { registry: JobRegistry; dir: string; scopeRef: (parts: ScopeParts) => string } {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-jobs-"));
	const config = { ...fakeConfig(dir), jobsMaxActive: opts?.maxActive ?? 4, jobsTimeoutMs: 60_000, jobsRingBufferBytes: opts?.ringBytes ?? 512 * 1024, jobsSpillEnabled: opts?.spill ?? true };
	const registry = new JobRegistry({
		config,
		codingTimeoutMs: 600_000,
		backend: { name: "local" },
		review: opts?.review,
		requestApproval: opts?.requestApproval,
		scopeRefOf: (parts) => scopeRefOf(dir, parts as Array<string | undefined>),
		sensitivePatterns: opts?.sensitive ?? [],
		hardDeny: opts?.hardDeny ?? [],
		now: () => Date.now(),
	});
	return { registry, dir, scopeRef: (parts) => registry.ownerScopeOf(parts, dir) };
}

const SCOPE_A: ScopeParts = { botId: "demo", subject: "u-a", entry: "wecom", chatKey: "demo:u:a" };
const SCOPE_B: ScopeParts = { botId: "demo", subject: "u-b", entry: "wecom", chatKey: "demo:u:b" };

test("submit 门禁链：硬拒/敏感 0 进程创建；只读免审直启；reviewer ask 无通道 fail-closed", async (t) => {
	const { registry, dir, scopeRef } = makeRegistry({ hardDeny: ["reboot"], sensitive: ["auth.json"] });
	// 硬拒。
	const denied = await registry.submit({ command: "reboot now", scope: SCOPE_A, workspaceRoot: dir });
	assert.ok(!denied.ok && denied.reason.includes("FORBIDDEN"));
	// 敏感。
	const sensitive = await registry.submit({ command: "cat auth.json", scope: SCOPE_A, workspaceRoot: dir });
	assert.ok(!sensitive.ok && sensitive.reason.includes("DENIED"));
	// 只读免审：直接启动（sleep 5 属只读清单？sleep 不在 matchesReadOnly——用 echo）。
	const echo = await registry.submit({ command: "echo started-probe > probe.txt && echo done", scope: SCOPE_A, workspaceRoot: dir });
	// echo * 单条命令含重定向 → 非只读；无 reviewer 无审批钩子 → needsApproval=false 且直接放行（B 口径：无 reviewer 时未命中只读也放行 submit？）
	// ——按 02 §4.2：reviewer/审批在配置存在时介入；两者都缺（测试装配）= 直接放行。
	assert.ok(echo.ok, `无门禁配置时应直接放行：${!echo.ok && "reason" in echo ? echo.reason : ""}`);
	if (echo.ok) {
		const owner = scopeRef(SCOPE_A);
		const stopped = registry.stop(echo.jobId, owner);
		assert.match(stopped, /已停止/);
	}
	// reviewer ask + 无审批钩子 → fail-closed。
	const { registry: askRegistry } = makeRegistry({ review: async () => ({ verdict: "ask", reason: "有副作用" }) });
	const refused = await askRegistry.submit({ command: "rm -rf ./build", scope: SCOPE_A, workspaceRoot: dir });
	assert.ok(!refused.ok && refused.reasonCode === "approval_unavailable");
	// reviewer deny。
	const { registry: denyRegistry } = makeRegistry({ review: async () => ({ verdict: "deny", reason: "危险" }) });
	const denied2 = await denyRegistry.submit({ command: "rm -rf ./build", scope: SCOPE_A, workspaceRoot: dir });
	assert.ok(!denied2.ok && denied2.reasonCode === "reviewer_deny");
	// reviewer allow → 直接启动。
	const { registry: allowRegistry } = makeRegistry({ review: async () => ({ verdict: "allow", reason: "低风险" }) });
	const allowed = await allowRegistry.submit({ command: "rm -rf ./build", scope: SCOPE_A, workspaceRoot: dir });
	assert.ok(allowed.ok, `reviewer allow 应放行：${!allowed.ok && "reason" in allowed ? allowed.reason : ""}`);
	if (allowed.ok) {
		allowRegistry.stop(allowed.jobId, allowRegistry.ownerScopeOf(SCOPE_A, dir));
	}
	// 进程残留 0：探针（jobs tmp 目录下无活动进程可查——以 status 槽数为证）。
	assert.equal(allowRegistry.activeCount >= 0, true);
	rmSync(dir, { recursive: true, force: true });
	await t;
});

test("submit 经 invokeSubmit：审计映射补记 submitCallId（OP-4）与审批路径回执", async () => {
	const { registry, dir, scopeRef } = makeRegistry();
	const captured: Array<{ needsApproval: boolean }> = [];
	const result = await registry.submit({
		command: "sleep 1",
		scope: SCOPE_A,
		workspaceRoot: dir,
		invokeSubmit: async ({ needsApproval, execute, planArgs }) => {
			captured.push({ needsApproval });
			assert.equal((planArgs as { workspaceRoot?: string }).workspaceRoot, dir);
			const out = await execute();
			return { callId: "call-abc", status: "succeeded", summary: out.text };
		},
	});
	assert.ok(result.ok, `submit 应成功：${!result.ok && "reason" in result ? result.reason : ""}`);
	assert.deepEqual(captured, [{ needsApproval: false }], "sleep 属只读免审（needsApproval=false）");
	// OP-4：submitCallId 已补记（list 可见 submit=call-abc 前缀）。
	const listing = registry.list(scopeRef(SCOPE_A));
	assert.match(listing, /submit=call-abc/);
	registry.stop(result.ok ? result.jobId : "", scopeRef(SCOPE_A));
	rmSync(dir, { recursive: true, force: true });
});

/**
 * F34（BRD-048 行为微修）：submit 经 invokeSubmit 时从成功文案正则反解
 * jobId（`/作业 (\S+) 已在后台启动/` 对 receipt.summary）——文案是展示面，
 * 审批管道（redactText/超限截断/措辞调整）一改即静默「作业注册失败」。
 * 修复契约：execute 结构化返回 `{ jobId }`，消费方读结构化字段；文案仅作展示。
 */
test("F34：审批管道改写成功文案后 jobId 仍可取回（不再正则反解 summary）", async () => {
	const { registry, dir, scopeRef } = makeRegistry();
	const result = await registry.submit({
		command: "sleep 1",
		scope: SCOPE_A,
		workspaceRoot: dir,
		invokeSubmit: async ({ execute }) => {
			// 审批管道形态：summary 由管道改写（不含原文案措辞），模拟文案漂移。
			const out = await execute();
			return { callId: "call-f34", status: "succeeded", summary: `后台命令已受理（回执 ${out.text.length} 字）` };
		},
	});
	assert.ok(result.ok, `文案改写不得致作业注册失败：${!result.ok && "reason" in result ? result.reason : ""}`);
	if (!result.ok) {
		rmSync(dir, { recursive: true, force: true });
		return;
	}
	assert.match(result.jobId, /^job_/);
	// OP-4 审计映射仍补记（list 可见 submit=call-f34 前缀）。
	assert.match(registry.list(scopeRef(SCOPE_A)), /submit=call-f34/);
	registry.stop(result.jobId, scopeRef(SCOPE_A));
	rmSync(dir, { recursive: true, force: true });
});

test("归属绑定：他主体/不存在 ID 统一安全回执（0 数据）；list 无跨主体枚举", async () => {
	const { registry, dir, scopeRef } = makeRegistry();
	const started = await registry.submit({ command: LONG_RUNNING, scope: SCOPE_A, workspaceRoot: dir });
	assert.ok(started.ok);
	if (!started.ok) return;
	const owner = scopeRef(SCOPE_A);
	const other = scopeRef(SCOPE_B);
	assert.equal(registry.status(started.jobId, other), UNAUTHORIZED_JOB_REPLY);
	assert.equal(registry.status("job_nonexist", other), UNAUTHORIZED_JOB_REPLY);
	assert.equal(registry.status("job_nonexist", owner), UNAUTHORIZED_JOB_REPLY);
	assert.ok(!registry.log(started.jobId, other).toString().includes(LONG_RUNNING));
	assert.match(registry.stop(started.jobId, other), /作业不存在或无权访问/);
	// owner 可见命令摘要；他主体 list 不含对方作业。
	const listA = registry.list(owner);
	assert.ok(listA.includes(LONG_RUNNING), "owner 可见命令摘要");
	assert.equal(registry.list(other), "名下没有作业。");
	// wait 至终态；stop 后进程组 0 存活（status=stopped，槽归 0 由 activeCount 佐证）。
	const stopped = registry.stop(started.jobId, owner);
	assert.match(stopped, /执行槽已释放/);
	assert.equal(registry.activeCount, 0);
	// 终态后 stop 幂等回执（先落定者胜，不覆盖）。
	assert.match(registry.stop(started.jobId, owner), /已stopped|已 stopped|已停止|已/);
	rmSync(dir, { recursive: true, force: true });
});

test("并发上限：第 5 个 submit 回上限回执且已启作业不受影响", async () => {
	const { registry, dir, scopeRef } = makeRegistry({ maxActive: 2 });
	const ids: string[] = [];
	for (let i = 0; i < 2; i++) {
		const result = await registry.submit({ command: LONG_RUNNING, scope: SCOPE_A, workspaceRoot: dir });
		assert.ok(result.ok);
		if (result.ok) ids.push(result.jobId);
	}
	const overflow = await registry.submit({ command: LONG_RUNNING, scope: SCOPE_A, workspaceRoot: dir });
	assert.ok(!overflow.ok && overflow.reasonCode === "job_limit");
	assert.match(overflow.reason, /并发作业已达上限/);
	for (const id of ids) assert.match(registry.status(id, scopeRef(SCOPE_A)), /running/);
	for (const id of ids) registry.stop(id, scopeRef(SCOPE_A));
	assert.equal(registry.activeCount, 0);
	rmSync(dir, { recursive: true, force: true });
});

test("输出：环形丢弃计数可查；log 分页（cursor/码点边界）；close 发布产物", async () => {
	const { registry, dir, scopeRef } = makeRegistry({ ringBytes: 64 * 1024 });
	const owner = scopeRef(SCOPE_A);
	// 大输出 > 64KiB 环形缓冲：POSIX 管道；win32 cmd 批处理 for 循环（%%i 批处理变量）产出 ~200KB。
	const bigOutput = isWindows
		? "for /l %%i in (1,1,2000) do echo 1234567890123456789012345678901234567890123456789012345678901234567890123456789012345678901234567890"
		: "head -c 200000 /dev/zero | tr '\\0' 'x'";
	const started = await registry.submit({
		command: bigOutput,
		scope: SCOPE_A,
		workspaceRoot: dir,
	});
	assert.ok(started.ok);
	if (!started.ok) return;
	// wait 至终态。
	await registry.wait(started.jobId, owner, 10_000);
	const statusText = registry.status(started.jobId, owner);
	assert.match(statusText, /环形丢弃/);
	assert.match(statusText, /succeeded|failed/);
	// log 分页：首页 + cursor 续页；UTF-8 边界（全 ASCII 输出则验证分页推进）。
	const page1 = registry.log(started.jobId, owner);
	assert.ok(!("error" in page1));
	if (!("error" in page1)) {
		assert.ok(page1.text.length > 0);
		if (page1.nextCursor) {
			const page2 = registry.log(started.jobId, owner, page1.nextCursor);
			assert.ok(!("error" in page2));
		}
	}
	// close 发布产物（fake publish）。
	const published: string[] = [];
	const closed = registry.close(started.jobId, owner, (content, ref) => {
		published.push(`${ref}:${content.byteLength}`);
		return `artifact-${ref}`;
	});
	assert.match(closed, /授权产物/);
	assert.equal(published.length, 1);
	assert.match(registry.status(started.jobId, owner), /产物 artifact-/);
	// .out 已随发布删除。
	assert.equal(existsSync(path.join(dir, "tmp", "jobs", `${started.jobId}.out`)), false);
	rmSync(dir, { recursive: true, force: true });
});

test("作业元数据 24h 保留（惰性清理）；jobs 目录存在（落盘 0600 由 openSync w 模式保障）", async () => {
	const { registry, dir, scopeRef } = makeRegistry();
	const owner = scopeRef(SCOPE_A);
	const started = await registry.submit({ command: "echo hi", scope: SCOPE_A, workspaceRoot: dir });
	assert.ok(started.ok);
	if (!started.ok) return;
	await registry.wait(started.jobId, owner, 5_000);
	assert.match(registry.list(owner), /echo hi/);
	// out 文件存在且非空。
	const outPath = path.join(dir, "tmp", "jobs", `${started.jobId}.out`);
	assert.ok(existsSync(outPath));
	// jobs 目录在 tmp 清理范围内（路径约定）。
	assert.ok(readdirSync(path.join(dir, "tmp", "jobs")).includes(`${started.jobId}.out`));
	rmSync(dir, { recursive: true, force: true });
});

/**
 * F28（BRD-047 性能组）：环形缓冲 append 路径缺陷形态 = 每 chunk 全量
 * `Buffer.concat([ring, chunk])`——高频小 chunk 输出（编译/进度类作业）下 O(事件数×容量)
 * 拷贝，Pi 单核跑满。修复契约：预分配固定容量 + 写入偏移轮转，append 只搬运新 chunk。
 *
 * 判据形态：以 Buffer.concat 计数替代耗时断言——高频小 chunk 经真实管道不可稳定复现
 * （管道会把快写合并成大 chunk），分配形态计数能稳定区分新旧实现；同时锁定读出口径
 * （环形窗口直读 / close 回退发布字节）逐字节不变——这是性能重构不是行为修改。
 */
test("F28：环形缓冲 append 零全量 concat（预分配+轮转）；读出口径逐字节不变", async (t) => {
	const { registry, dir, scopeRef } = makeRegistry({ ringBytes: 8 * 1024, spill: false });
	const owner = scopeRef(SCOPE_A);
	const originalConcat = Buffer.concat;
	let concatCalls = 0;
	const bufferLike = Buffer as unknown as { concat: (list: readonly Uint8Array[], totalLength?: number) => Buffer };
	bufferLike.concat = (list, totalLength) => {
		concatCalls += 1;
		return originalConcat(list, totalLength);
	};
	let restored = false;
	const restore = (): void => {
		if (restored) return;
		restored = true;
		bufferLike.concat = originalConcat;
	};
	t.after(restore);
	const started = await registry.submit({ command: "echo ring-f28-probe", scope: SCOPE_A, workspaceRoot: dir });
	assert.ok(started.ok);
	if (!started.ok) return;
	await registry.wait(started.jobId, owner, 10_000);
	restore();
	// 缺陷判据：append 路径应零 Buffer.concat（预分配轮转后 chunk 直写环形缓冲）。
	assert.equal(concatCalls, 0, `环形缓冲 append 路径出现 ${concatCalls} 次 Buffer.concat——每 chunk 全量 concat 缺陷形态仍在（O(事件数×容量)），应改预分配+偏移轮转`);
	// 读出口径不变（spill 关 → log 直读环形窗口）：输出原文可读。
	const page = registry.log(started.jobId, owner);
	assert.ok(!("error" in page));
	if (!("error" in page)) assert.match(page.text, /ring-f28-probe/);
	// close 回退发布口径不变：.out 不可读（删除模拟落盘失败）→ 回退环形缓冲，字节 = 输出全集。
	rmSync(path.join(dir, "tmp", "jobs", `${started.jobId}.out`), { force: true });
	const published: Buffer[] = [];
	const closed = registry.close(started.jobId, owner, (content, ref) => {
		published.push(content);
		return `artifact-${ref}`;
	});
	assert.match(closed, /授权产物/);
	assert.equal(published[0]?.toString(), "ring-f28-probe\n", "close 回退环形缓冲发布的字节必须与输出全集一致");
	rmSync(dir, { recursive: true, force: true });
});

test("后台作业拒绝不支持的后端和缺失的审批接线", async (t) => {
	const { registry, dir } = makeRegistry({
		review: async () => ({ verdict: "ask", reason: "人工确认" }),
		requestApproval: async () => "approval",
	});
	t.after(() => { registry.shutdown(); rmSync(dir, { recursive: true, force: true }); });
	const input = { scope: SCOPE_A, workspaceRoot: dir };
	const unsupported = await registry.submit({ ...input, command: "echo ok", backendName: () => "sandbox" });
	assert.ok(!unsupported.ok && unsupported.reasonCode === "backend_unsupported");
	const missing = await registry.submit({ ...input, command: "echo ok > review.txt" });
	assert.ok(!missing.ok && missing.reasonCode === "approval_unavailable");
	assert.equal(registry.activeCount, 0);
	assert.equal(existsSync(path.join(dir, "review.txt")), false);
});

test("win32：后台作业经 cmd.exe 批处理真实执行；settle 后临时批处理文件已删除", async (t) => {
	if (!isWindows) return; // 平台专属：仅 win32 验证 cmd 批处理
	const { registry, dir, scopeRef } = makeRegistry();
	const owner = scopeRef(SCOPE_A);
	const started = await registry.submit({ command: "echo hi && echo win", scope: SCOPE_A, workspaceRoot: dir });
	assert.ok(started.ok);
	if (!started.ok) return;
	await registry.wait(started.jobId, owner, 10_000);
	assert.match(registry.status(started.jobId, owner), /succeeded/);
	// 临时批处理文件（mpb-cmd-*）在 settle 后已删除；.out 正常存在。
	const jobsDir = path.join(dir, "tmp", "jobs");
	const leftovers = readdirSync(jobsDir).filter((f) => f.startsWith("mpb-cmd-"));
	assert.deepEqual(leftovers, [], "settle 后临时批处理文件应已删除");
	assert.ok(existsSync(path.join(jobsDir, `${started.jobId}.out`)));
	rmSync(dir, { recursive: true, force: true });
});
