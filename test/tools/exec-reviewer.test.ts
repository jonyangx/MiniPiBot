import assert from "node:assert/strict";
import { test } from "node:test";
import { createCachedExecReviewer, createExecReviewer } from "../../tools/exec-reviewer.ts";
import { fakeConfig } from "../helpers.ts";

// 单测注入 fake ask：不拉真 SDK 会话；runtime 形参仅为对齐签名。
const fakeRuntime = { modelRuntime: {} as never, model: {} as never };

test("exec-reviewer：allow/deny/ask 判决正确解析，prompt 含命令与判决标准", async () => {
	const prompts: string[] = [];
	const review = createExecReviewer(fakeConfig("/tmp/x"), fakeRuntime, {
		ask: async (p) => {
			prompts.push(p);
			return '无关前缀 {"verdict":"allow","reason":"只读查询"} 尾巴';
		},
	});
	const verdict = await review("date");
	assert.deepEqual(verdict, { verdict: "allow", reason: "只读查询" });
	assert.ok(prompts[0].includes("命令安全审查员"));
	assert.ok(prompts[0].includes("命令：date"));
	assert.ok(prompts[0].includes('"verdict"'));
});

test("exec-reviewer：deny 判决带理由；ask 判决原样返回", async () => {
	const review = createExecReviewer(fakeConfig("/tmp/x"), fakeRuntime, {
		ask: async (cmd) => cmd.includes("denier")
			? '{"verdict":"deny","reason":"破坏性命令，建议改用 ls 查看后再决定"}'
			: '{"verdict":"ask","reason":"有副作用"}',
	});
	const deny = await review("denier");
	assert.equal(deny.verdict, "deny");
	assert.match(deny.reason, /破坏性/);
	assert.deepEqual(await review("other"), { verdict: "ask", reason: "有副作用" });
});

test("exec-reviewer：非 JSON / 非法判决字段的输出一律回 ask（fail-closed）；ask 抛错也回 ask", async () => {
	const malformed = createExecReviewer(fakeConfig("/tmp/x"), fakeRuntime, {
		ask: async () => "not json at all",
	});
	assert.equal((await malformed("cmd")).verdict, "ask");
	const badField = createExecReviewer(fakeConfig("/tmp/x"), fakeRuntime, {
		ask: async () => '{"verdict":"full","reason":"x"}',
	});
	assert.equal((await badField("cmd")).verdict, "ask");
	const throwing = createExecReviewer(fakeConfig("/tmp/x"), fakeRuntime, {
		ask: async () => { throw new Error("LLM 超时"); },
	});
	assert.equal((await throwing("cmd")).verdict, "ask");
});

// ---- 审批架构 O2（BRD-004 反思落地）：reviewer 判决缓存——同规范化命令短 TTL 复用，不重复付 LLM 调用 ----

test("createCachedExecReviewer：同命令命中缓存只问一次 LLM，异命令/过期后重新问", async () => {
	const asks: string[] = [];
	let now = 1000;
	const inner = createExecReviewer(fakeConfig("/tmp/x"), fakeRuntime, {
		ask: async (p) => {
			asks.push(p);
			return '{"verdict":"allow","reason":"只读查询"}';
		},
	});
	const review = createCachedExecReviewer(inner, { ttlMs: 60_000, now: () => now });
	await review("ls -la /tmp");
	await review("ls -la /tmp");
	await review("ls  -la  /tmp"); // 空白差异 → 同规范化键
	assert.equal(asks.length, 1, "同规范化命令短 TTL 内复用判决");
	await review("cat /etc/os-release");
	assert.equal(asks.length, 2, "异命令重新问");
	now += 61_000;
	await review("ls -la /tmp");
	assert.equal(asks.length, 3, "TTL 过期 fail-closed 重新问");
	// deny/ask 同样被缓存（同命令同判决）
	let calls = 0;
	const denyReview = createCachedExecReviewer(async () => { calls++; return { verdict: "deny" as const, reason: "破坏性" }; }, { now: () => now });
	await denyReview("rm -rf x");
	await denyReview("rm -rf x");
	assert.equal(calls, 1, "deny 判决同样缓存");
});
