import assert from "node:assert/strict";
import { test } from "node:test";
import { createExecReviewer } from "../../tools/exec-reviewer.ts";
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
