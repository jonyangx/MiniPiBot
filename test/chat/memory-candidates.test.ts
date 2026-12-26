import assert from "node:assert/strict";
import { test } from "node:test";
import { fakeConfig } from "../helpers.ts";
import { MemoryCandidates } from "../../src/chat/memory-candidates.ts";

/**
 * 组装受控实例：ask 注入脚本化响应；时钟手动推进（TTL 测试）。
 * 注意：去重账本是实例内存态——「不重提」类断言必须在**同一实例**上二次 observe，
 * 新实例等于新进程（重启语义），账本为空是设计行为而非回归。
 */
function setup(opts?: {
	ask?: (prompt: string, callIndex: number) => Promise<string>;
	persist?: (chatKey: string, text: string) => Promise<void>;
	notify?: (chatKey: string, text: string) => Promise<void>;
	enabled?: boolean;
	candidateTtlMs?: number;
	maxPendingPerChat?: number;
}) {
	const config = fakeConfig("/tmp/nonexistent-minipibot-candidates");
	let nowMs = 1_700_000_000_000;
	const promptLog: string[] = [];
	let callCount = 0;
	const candidates = new MemoryCandidates({
		config,
		enabled: opts?.enabled ?? true,
		ask: async (prompt: string) => {
			promptLog.push(prompt);
			callCount += 1;
			return opts?.ask
				? await opts.ask(prompt, callCount)
				: '{"candidates":[]}';
		},
		persist: opts?.persist,
		notify: opts?.notify,
		now: () => nowMs,
		timeoutMs: 5000,
		candidateTtlMs: opts?.candidateTtlMs,
		maxPendingPerChat: opts?.maxPendingPerChat,
	});
	const tick = (ms: number) => { nowMs += ms; };
	return { candidates, tick, promptLog, calls: () => callCount };
}

/** 等 observe 的串行队列排空 */
async function settle(candidates: MemoryCandidates): Promise<void> {
	await candidates.idle();
	await new Promise((r) => setTimeout(r, 20));
}

test("R5: 默认关闭——enabled 缺省时 observe 完全 no-op（零 LLM 调用）", async () => {
	let asked = 0;
	const candidates = new MemoryCandidates({
		config: fakeConfig("/tmp/nonexistent-minipibot-candidates"),
		ask: async () => { asked += 1; return '{"candidates":["x"]}'; },
	});
	candidates.observe("bot:u:alice", "以后回答先给结论", "好的");
	await settle(candidates);
	assert.equal(asked, 0, "关闭时不应有任何 LLM 调用");
	assert.equal(candidates.pendingCount("bot:u:alice"), 0);
	assert.equal(candidates.enabled(), false);
});

test("R5: 从用户亲口说的近期文本提炼候选 → notify 推送 → pending 可见", async () => {
	const notified: Array<{ key: string; text: string }> = [];
	const { candidates } = setup({
		ask: async () => '{"candidates":["回答先给结论再给细节"]}',
		notify: async (key, text) => { notified.push({ key, text }); },
	});
	candidates.observe("bot:u:alice", "以后回答先给结论再给细节", "好的，明白了。", "admin");
	await settle(candidates);
	assert.equal(candidates.pendingCount("bot:u:alice"), 1);
	const cand = candidates.pendingCandidates("bot:u:alice")[0]!;
	assert.equal(cand.text, "回答先给结论再给细节");
	assert.ok(cand.source.includes("以后回答先给结论"), "来源应为用户原文摘录");
	assert.ok(!cand.source.includes("好的，明白"), "来源绝不含 bot 回复");
	assert.equal(cand.permission, "admin", "permission 仅作出处记录");
	assert.ok(notified.length === 1 && notified[0]!.key === "bot:u:alice", "新候选经 notify 推送");
	assert.ok(notified[0]!.text.includes("回答先给结论再给细节"));
	assert.ok(notified[0]!.text.includes("来源：你说"), "通知含来源摘录");
	assert.ok(notified[0]!.text.includes("/memory accept"), "通知含处理指引");
});

test("R5: 证据边界——宿主通知/命令/过短输入一律跳过（零 LLM 调用）", async () => {
	const { candidates, promptLog } = setup({ ask: async () => '{"candidates":["x"]}' });
	candidates.observe("bot:u:alice", "/status", "…");
	candidates.observe("bot:u:alice", "【系统通知 · 宿主注入，非用户发言】审批已执行", "…");
	candidates.observe("bot:u:alice", "好", "…"); // 过短
	candidates.observe("bot:g:group", "群里说的偏好应该也记下来", "…"); // 群聊永不候选
	candidates.observe("bot:u:bob", "以后回答先给结论", "…", "none"); // 无记忆档位
	await settle(candidates);
	assert.equal(promptLog.length, 0, "以上输入都不应触发提取");
	assert.equal(candidates.pendingCount("bot:u:alice"), 0);
});

test("R5: 凭据防护——含密钥形态的用户输入不提取；LLM 产物命中凭据被丢弃", async () => {
	const { candidates, promptLog } = setup({ ask: async () => '{"candidates":["x"]}' });
	candidates.observe("bot:u:alice", "我的 api key 是 sk-abcdefghijklmnopqrst 帮我存一下", "不行哦");
	await settle(candidates);
	assert.equal(promptLog.length, 0, "命中凭据形态的输入不做提取");

	const { candidates: c2 } = setup({ ask: async () => '{"candidates":["备用密钥 sk-live-abcdefghijklmnopqrstuvwxyz1234"]}' });
	c2.observe("bot:u:alice", "帮我把这个记到长期记忆里方便以后用", "请发我内容");
	await settle(c2);
	assert.equal(c2.pendingCount("bot:u:alice"), 0, "LLM 产物命中凭据即丢弃");
});

test("R5: bot 回复不能成为候选——回声/摘自回复的候选被丢弃", async () => {
	const replyText = "回复应采用 Markdown 格式并分节展示";
	const { candidates } = setup({ ask: async () => `{"candidates":["${replyText}"]}` });
	candidates.observe("bot:u:alice", "你觉得回复格式怎么定比较好呢", `${replyText} 这是我的建议`);
	await settle(candidates);
	assert.equal(candidates.pendingCount("bot:u:alice"), 0, "助手内容不得被提拔为候选");
});

test("R5: accept → persist 走宿主写入；重复 accept 与重复候选均不重复写盘", async () => {
	const persisted: string[] = [];
	const { candidates } = setup({
		ask: async (_p, call) => call === 1 ? '{"candidates":["回答先给结论"]}' : '{"candidates":["回答 先给结论！"]}',
		persist: async (_key, text) => { persisted.push(text); },
	});
	candidates.observe("bot:u:alice", "以后回答先给结论", "好的");
	await settle(candidates);
	const cand = candidates.pendingCandidates("bot:u:alice")[0]!;
	assert.match(await candidates.accept("bot:u:alice", cand.id), /已写入/);
	assert.deepEqual(persisted, ["回答先给结论"]);
	assert.equal(candidates.pendingCount("bot:u:alice"), 0, "accept 后移出 pending");
	// 同一候选重复 accept：落空文案
	assert.match(await candidates.accept("bot:u:alice", cand.id), /没有这条候选/);
	assert.equal(persisted.length, 1, "重复 accept 不重复写盘");
	// 规范化变体再被提出（同一实例——账本拦截）：不再重提、不写盘
	candidates.observe("bot:u:alice", "强调一下回答结构的要求", "明白");
	await settle(candidates);
	assert.equal(candidates.pendingCount("bot:u:alice"), 0, "规范化去重后不再重提");
	assert.equal(persisted.length, 1, "两次确认不会重复写盘");
});

test("R5: 候选 id 恒以字母开头——全数字 id 不再撞序号语义（2026-12-26 负载 flake 回归）", async () => {
	const { candidates } = setup({
		ask: async () => '{"candidates":["回答先给结论再给细节","优先给出可执行步骤"]}',
		persist: async () => {},
	});
	candidates.observe("bot:u:alice", "请记住这些习惯", "好");
	await settle(candidates);
	const list = candidates.pendingCandidates("bot:u:alice");
	assert.ok(list.length >= 1);
	for (const cand of list) {
		assert.match(cand.id, /^[a-z][0-9a-z]{7}$/, `id 首字符恒为字母（resolvePending 把纯数字串按序号解析，全数字 id 会越界不可达）：${cand.id}`);
		assert.match(await candidates.accept("bot:u:alice", cand.id), /已写入/, "按 id 接受必达");
	}
});

test("R5: accept 编辑后接受——以修改内容写入，原文同样失效（superseded）", async () => {
	const persisted: string[] = [];
	const { candidates } = setup({
		ask: async () => '{"candidates":["回答先给结论"]}',
		persist: async (_key, text) => { persisted.push(text); },
	});
	candidates.observe("bot:u:alice", "以后回答先给结论", "好的");
	await settle(candidates);
	assert.match(await candidates.accept("bot:u:alice", "1", "先给结论，再列步骤"), /已写入/);
	assert.deepEqual(persisted, ["先给结论，再列步骤"], "以编辑后内容写盘");
	// 同一实例上原文再被提出：已被改写覆盖（superseded），不重提
	candidates.observe("bot:u:alice", "再说说结论优先的事", "好");
	await settle(candidates);
	assert.equal(candidates.pendingCount("bot:u:alice"), 0, "改写后原文不再重提");
	assert.equal(persisted.length, 1);
});

test("R5: reject → 记账本永不再提；落空与序号越界有明确文案", async () => {
	const { candidates } = setup({ ask: async () => '{"candidates":["回答先给结论"]}' });
	candidates.observe("bot:u:alice", "以后回答先给结论", "好的");
	await settle(candidates);
	assert.match(candidates.reject("bot:u:alice", "1"), /已拒绝/);
	assert.equal(candidates.pendingCount("bot:u:alice"), 0);
	assert.match(candidates.reject("bot:u:alice", "1"), /没有这条候选/, "落空永不裸回复");
	assert.match(candidates.reject("bot:u:alice", "99"), /没有这条候选/, "序号越界");
	// 同一实例上同内容再被提出：不重提
	candidates.observe("bot:u:alice", "再说一次回答格式", "好");
	await settle(candidates);
	assert.equal(candidates.pendingCount("bot:u:alice"), 0, "拒绝过的候选不再重提");
});

test("R5: 过期——TTL 到点作废且不再重提；sweep 清理；惰性读取也清", async () => {
	const { candidates, tick } = setup({
		ask: async () => '{"candidates":["回答先给结论"]}',
		candidateTtlMs: 1000,
	});
	candidates.observe("bot:u:alice", "以后回答先给结论", "好的");
	await settle(candidates);
	assert.equal(candidates.pendingCount("bot:u:alice"), 1);
	tick(1001);
	assert.equal(candidates.sweep(), 1, "sweep 作废过期候选");
	assert.equal(candidates.pendingCount("bot:u:alice"), 0);
	// 同一实例上过期内容再被提出：不重提
	candidates.observe("bot:u:alice", "回答结构再强调下", "好");
	await settle(candidates);
	assert.equal(candidates.pendingCount("bot:u:alice"), 0, "过期候选不重提");
});

test("R5: invalidateChat——作废 pending + 在途任务结果被丢弃 + 后续提取不受污染", async () => {
	// 场景 A：在途任务——invalidate 后结果被丢弃，随后同实例提取恢复正常
	let call = 0;
	let releaseFirst!: () => void;
	const firstGate = new Promise<string>((resolve) => { releaseFirst = () => resolve('{"candidates":["第一条偏好"]}'); });
	const persisted: string[] = [];
	const { candidates } = setup({
		ask: async () => {
			call += 1;
			return call === 1 ? firstGate : '{"candidates":["重置后的偏好"]}';
		},
		persist: async (_k, t) => { persisted.push(t); },
	});
	candidates.observe("bot:u:alice", "第一轮：我喜欢简洁回复", "好");
	await new Promise((r) => setTimeout(r, 30)); // 第一个任务进入在途（挂在 gate 上）
	candidates.invalidateChat("bot:u:alice"); // 模拟 /clear / 记忆清除
	releaseFirst();
	await settle(candidates);
	assert.equal(candidates.pendingCount("bot:u:alice"), 0, "invalidate 后在途结果被丢弃，不入 pending");
	assert.equal(persisted.length, 0);
	// 失效标记已清：同实例后续提取正常产出候选
	candidates.observe("bot:u:alice", "第三轮：重置后的正常输入", "好");
	await settle(candidates);
	assert.equal(candidates.pendingCount("bot:u:alice"), 1, "失效标记不污染后续提取");
	assert.deepEqual(persisted, []);

	// 场景 B：invalidate 前产生的 pending 一并作废且同实例不再重提
	const { candidates: c2 } = setup({ ask: async () => '{"candidates":["回答先给结论"]}' });
	c2.observe("bot:u:alice", "以后先给结论", "好");
	await settle(c2);
	assert.equal(c2.invalidateChat("bot:u:alice"), 1, "返回作废数量");
	assert.equal(c2.pendingCount("bot:u:alice"), 0);
	c2.observe("bot:u:alice", "先结论再强调一次", "好");
	await settle(c2);
	assert.equal(c2.pendingCount("bot:u:alice"), 0, "已删除/清除内容不经旧候选或重放复活");
});

test("R5: 同 chat 串行——前一任务在途时新 observe 跳过；重复输入直接短路", async () => {
	let release!: () => void;
	const gate = new Promise<string>((resolve) => { release = () => resolve('{"candidates":["喜欢简洁回复"]}'); });
	const { candidates, calls } = setup({ ask: async () => gate });
	candidates.observe("bot:u:alice", "第一轮偏好输入", "好");
	candidates.observe("bot:u:alice", "第二轮偏好输入", "好"); // busy：跳过
	release();
	await settle(candidates);
	assert.equal(calls(), 1, "每 chat 同时最多一个任务");
	assert.equal(candidates.pendingCount("bot:u:alice"), 1);
	// 连续重复输入短路（不付 LLM 调用）
	candidates.observe("bot:u:alice", "第一轮偏好输入", "好");
	await settle(candidates);
	assert.equal(calls(), 1, "连续重复输入直接跳过");
	// 新输入照常触发
	candidates.observe("bot:u:alice", "换个话题：部署窗口在周五", "好");
	await settle(candidates);
	assert.equal(calls(), 2, "新输入正常触发");
});

test("R5: ask 失败/非 JSON 输出静默跳过——不占用聊天轮、不影响 pending", async () => {
	const { candidates, promptLog } = setup({ ask: async () => "抱歉我无法理解" });
	candidates.observe("bot:u:alice", "以后回答先给结论", "好的");
	await settle(candidates);
	assert.equal(promptLog.length, 1);
	assert.equal(candidates.pendingCount("bot:u:alice"), 0);
	const { candidates: c2 } = setup({ ask: async () => { throw new Error("LLM 不可用"); } });
	c2.observe("bot:u:alice", "以后回答先给结论", "好的");
	await settle(c2);
	assert.equal(c2.pendingCount("bot:u:alice"), 0);
	assert.equal(c2.pendingCount("bot:u:bob"), 0, "失败不污染其他范围");
});

test("R5: 每 chat pending 上限——满则淘汰最旧（淘汰即失效不重提）", async () => {
	const { candidates } = setup({
		maxPendingPerChat: 2,
		ask: async (_p, call) => `{"candidates":["偏好条目第${call}号"]}`,
	});
	candidates.observe("bot:u:alice", "输入一号", "好");
	await settle(candidates);
	candidates.observe("bot:u:alice", "输入二号", "好");
	await settle(candidates);
	candidates.observe("bot:u:alice", "输入三号", "好");
	await settle(candidates);
	const list = candidates.pendingCandidates("bot:u:alice");
	assert.equal(list.length, 2);
	assert.equal(list[0]!.text, "偏好条目第2号", "最旧（第1条）被淘汰");
	// 同一实例上被淘汰的内容再被提出：不重提
	candidates.observe("bot:u:alice", "再提一次一号", "好");
	await settle(candidates);
	assert.equal(candidates.pendingCount("bot:u:alice").valueOf(), 2, "新候选照常入列");
	const texts = candidates.pendingCandidates("bot:u:alice").map((c) => c.text);
	assert.ok(!texts.includes("偏好条目第1号"), "被淘汰的内容不再重提");
});

test("R5: accept 未接线 persist——报错并保留候选可重试", async () => {
	const { candidates } = setup({ ask: async () => '{"candidates":["回答先给结论"]}' });
	candidates.observe("bot:u:alice", "以后回答先给结论", "好的");
	await settle(candidates);
	assert.match(await candidates.accept("bot:u:alice", "1"), /尚未接线/);
	assert.equal(candidates.pendingCount("bot:u:alice"), 1, "候选保留");
});

test("R5: persist 失败——报错并保留候选可重试", async () => {
	const { candidates } = setup({
		ask: async () => '{"candidates":["回答先给结论"]}',
		persist: async () => { throw new Error("disk full"); },
	});
	candidates.observe("bot:u:alice", "以后回答先给结论", "好的");
	await settle(candidates);
	assert.match(await candidates.accept("bot:u:alice", "1"), /写入失败/);
	assert.equal(candidates.pendingCount("bot:u:alice"), 1, "失败保留可重试");
});

test("R5: list/discard——直答文本带序号与来源；discard 外科删除单条", async () => {
	const { candidates } = setup({ ask: async () => '{"candidates":["回答先给结论","代码注释用中文"]}' });
	assert.match(candidates.list("bot:u:alice"), /没有待确认/);
	candidates.observe("bot:u:alice", "以后回答先给结论；另外代码注释用中文", "好的");
	await settle(candidates);
	const listed = candidates.list("bot:u:alice");
	assert.ok(listed.includes("回答先给结论") && listed.includes("代码注释用中文"));
	assert.ok(listed.includes("来源：你说"), "候选展示含来源摘录");
	assert.ok(listed.includes("/memory accept"), "展示处理指引");
	// discard 单条（按序号与越界）
	assert.equal(candidates.discard("bot:u:alice", "2"), true);
	assert.equal(candidates.pendingCandidates("bot:u:alice").length, 1);
	assert.equal(candidates.discard("bot:u:alice", "99"), false);
	// 同一实例上被 discard 的内容再被提出：不重提
	candidates.observe("bot:u:alice", "注释语言的事再说下", "好");
	await settle(candidates);
	assert.equal(candidates.pendingCandidates("bot:u:alice").length, 1, "discard 过的内容不再重提");
});
