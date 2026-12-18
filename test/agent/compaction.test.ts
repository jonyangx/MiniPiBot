/**
 * 上下文自动压缩（compaction）验证——离线两层（第三层实机冒烟见 scripts/verify-compaction.ts）：
 *
 * ① 装配形状断言（createSessionSettings 单源，src/agent/session.ts）：钉死 compaction 兜底开 /
 *    cacheWarming off / retry 3——装配不变量 #2 的可执行化，任何人回退即红。
 * ② SDK 纯函数数学钉死（pi-coding-agent 1.7.0 dist/core/compaction，零网络零 API 成本）：
 *    - shouldCompact 触发公式 contextTokens > contextWindow − reserveTokens（docs/compaction.md）；
 *    - DEFAULT_COMPACTION_SETTINGS 默认值（reserve 16384 / keepRecent 20000——MiniPiBot 未覆写、
 *      直接依赖这两个缺省值，SDK 改默认时此处红 = 强制复核触发线漂移）；
 *    - estimateTokens chars/4 启发式量级、estimateContextTokens usage 主干 + 尾部估算；
 *    - findCutPoint 切点语义（全保留 / 靠尾切 / keepRecent 单调性）与 prepareCompaction 准备产物。
 *
 * 行为级全链路（真实 LLM 总结 → JSONL CompactionEntry 落盘）需网络与计费，不入本套件——
 * 经 scripts/verify-compaction.ts --yes 实机取证。
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
	DEFAULT_COMPACTION_SETTINGS,
	calculateContextTokens,
	estimateTokens,
	findCutPoint,
	getLastAssistantUsage,
	shouldCompact,
} from "@earendil-works/pi-coding-agent";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { createSessionSettings } from "../../src/agent/session.ts";

/* 说明：estimateContextTokens / prepareCompaction 为 SDK 内部函数（主入口未导出），
 * 其行为经 findCutPoint + 实机冒烟（scripts/verify-compaction.ts）间接覆盖——
 * 刻意不做 dist 内部路径深导入，保持测试面钉在 SDK 公开 API 上。 */

/* ================= ① 装配形状（不变量 #2 单源） ================= */

test("装配：compaction 兜底开、cacheWarming off、retry 3（不变量 #2）", () => {
	const s = createSessionSettings();
	assert.equal(s.compaction.enabled, true);
	assert.equal(s.cacheWarming, "off");
	assert.deepEqual(s.retry, { enabled: true, maxRetries: 3 });
});

test("装配：resizeImages 未定义不下发 images 键；显式值透传", () => {
	const absent = createSessionSettings();
	assert.equal("images" in absent, false);
	assert.deepEqual(createSessionSettings({ resizeImages: true }).images, { autoResize: true });
	assert.deepEqual(createSessionSettings({ resizeImages: false }).images, { autoResize: false });
});

test("装配：compactionReserveTokens 未传/等于 SDK 缺省不下发；显式覆写透传（P3 水位前移）", () => {
	// 未传 → 形状与历史逐字节一致（SDK DEFAULT 16384 生效，见下方钉值测试）。
	assert.equal("reserveTokens" in createSessionSettings().compaction, false);
	assert.equal("reserveTokens" in createSessionSettings({ compactionReserveTokens: 16384 }).compaction, false);
	// 显式覆写（config session.compactionReserveTokens / MINIPIBOT_COMPACTION_RESERVE_TOKENS）→ 透传。
	assert.equal(createSessionSettings({ compactionReserveTokens: 32768 }).compaction.reserveTokens, 32768);
	// 边界值（schema 2048..131072 两端在 config 层校验；settings 工厂只做等值省略）。
	assert.equal(createSessionSettings({ compactionReserveTokens: 2048 }).compaction.reserveTokens, 2048);
});

/* ================= ② SDK 阈值数学与切点语义 ================= */

test("DEFAULT_COMPACTION_SETTINGS 钉值（触发线漂移即红）", () => {
	// docs/compaction.md：reserveTokens 16384 / keepRecentTokens 20k（MiniPiBot 未覆写）。
	assert.equal(DEFAULT_COMPACTION_SETTINGS.enabled, true);
	assert.equal(DEFAULT_COMPACTION_SETTINGS.reserveTokens, 16384);
	assert.equal(DEFAULT_COMPACTION_SETTINGS.keepRecentTokens, 20000);
});

test("shouldCompact：contextTokens > contextWindow − reserveTokens（严格大于）", () => {
	const s = { enabled: true, reserveTokens: 16384, keepRecentTokens: 20000 };
	const window = 200_000;
	assert.equal(shouldCompact(window - 16384, window, s), false, "恰在阈值线上不触发（严格 >）");
	assert.equal(shouldCompact(window - 16383, window, s), true, "超线 1 token 即触发");
	assert.equal(shouldCompact(window - 16385, window, s), false, "线下 1 token 不触发");
	assert.equal(shouldCompact(1, window, s), false, "远低于阈值不触发");
});

test("shouldCompact：退化语义（实探钉定）", () => {
	const s = { enabled: true, reserveTokens: 16384, keepRecentTokens: 20000 };
	assert.equal(shouldCompact(0, 16384, s), false, "reserve == window → 0 恰在线上，false");
	assert.equal(shouldCompact(1, 16384, s), true, "reserve == window → 超 1 即触发");
	assert.equal(shouldCompact(0, 8192, s), true, "reserve > window（8k 本地小模型）→ 阈值为负恒触发——选型时注意");
});

test("estimateTokens：chars/4 启发式量级（保守高估）", () => {
	const text = "x".repeat(40_000);
	const t = estimateTokens({ role: "user", content: text } as never);
	assert.ok(t >= 9_000 && t <= 12_000, `40k 字符应落在 ~10k tokens 附近，实际 ${t}`);
	assert.equal(estimateTokens({ role: "user", content: "" } as never), 0);
});

test("calculateContextTokens：native totalTokens 直取；缺省时 input+output+cacheRead+cacheWrite 求和", () => {
	assert.equal(calculateContextTokens({ totalTokens: 500 } as never), 500, "native totalTokens 可用时直取");
	assert.equal(
		calculateContextTokens({ input: 400, output: 100, cacheRead: 0, cacheWrite: 0 } as never),
		500,
		"无 totalTokens → 四分量求和",
	);
	assert.equal(
		calculateContextTokens({ input: 400, output: 100, cacheRead: 50, cacheWrite: 30 } as never),
		580,
		"缓存 token 计入上下文体量",
	);
});

test("getLastAssistantUsage：取最后一条带 usage 的 assistant 消息", () => {
	const entries = [
		msgEntry("e0", null, "user", 10),
		msgEntry("e1", "e0", "assistant", 10, { totalTokens: 111 }),
		msgEntry("e2", "e1", "user", 400),
		msgEntry("e3", "e2", "assistant", 10, { totalTokens: 222 }),
		msgEntry("e4", "e3", "user", 400),
	];
	const usage = getLastAssistantUsage(entries);
	assert.ok(usage, "存在带 usage 的 assistant");
	assert.equal((usage as { totalTokens?: number }).totalTokens, 222, "取最后一条而非第一条");
});

/* ---- 合成条目：线性链（id/parentId 按 SessionEntryBase），chars/4 定容 ---- */

function msgEntry(id: string, parentId: string | null, role: "user" | "assistant", chars: number, usage?: unknown): SessionEntry {
	return {
		type: "message",
		id,
		parentId,
		timestamp: "2026-12-08T00:00:00.000Z",
		message: {
			role,
			content: role === "user" ? "u".repeat(chars) : "a".repeat(chars),
			...(usage ? { usage, stopReason: "stop" } : { stopReason: "stop" }),
		},
	} as unknown as SessionEntry;
}

/** 交替 user/assistant 的线性链，总容量 ≈ pairs × 2 × charsPerMsg / 4 tokens。 */
function chain(msgs: Array<{ role: "user" | "assistant"; chars: number }>): SessionEntry[] {
	const out: SessionEntry[] = [];
	let prev: string | null = null;
	for (let i = 0; i < msgs.length; i++) {
		const id = `e${i}`;
		out.push(msgEntry(id, prev, msgs[i]!.role, msgs[i]!.chars));
		prev = id;
	}
	return out;
}

test("findCutPoint：keepRecent 巨大 → 全保留；极小 → 贴尾切；单调性成立", () => {	const entries = chain([
		{ role: "user", chars: 40_000 },
		{ role: "assistant", chars: 40_000 },
		{ role: "user", chars: 40_000 },
		{ role: "assistant", chars: 40_000 },
		{ role: "user", chars: 40_000 },
		{ role: "assistant", chars: 40_000 },
	]); // 总计 ~60k tokens
	const keepAll = findCutPoint(entries, 0, entries.length, 1_000_000);
	assert.equal(keepAll.firstKeptEntryIndex, 0, "预算远超总容量 → 从头保留");
	const keepTiny = findCutPoint(entries, 0, entries.length, 1);
	assert.ok(
		keepTiny.firstKeptEntryIndex >= entries.length - 2,
		`预算≈0 → 贴尾切（实际 firstKeptEntryIndex=${keepTiny.firstKeptEntryIndex}）`,
	);
	const keepBig = findCutPoint(entries, 0, entries.length, 40_000);
	const keepSmall = findCutPoint(entries, 0, entries.length, 10_000);
	assert.ok(
		keepBig.firstKeptEntryIndex <= keepSmall.firstKeptEntryIndex,
		"keepRecent 越大保留越多（切点索引越小）",
	);
});

/* prepareCompaction 为 SDK 内部函数（主入口未导出）——切点之后到 CompactionEntry 落盘的
 * 链路（摘要准备 → LLM 总结 → 条目写入）由 scripts/verify-compaction.ts 实机取证覆盖。 */
