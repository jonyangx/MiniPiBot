const e2e = (name) => ({ file: "test/e2e-session-lifecycle.test.ts", name: `e2e: ${name}` });
const queue = e2e("queued turns merge after the tool loop and bill each model response");
const lifetime = e2e("idle expiry restores history and retention deletes it after retirement");
const clear = e2e("WeCom clear removes the transcript and pending usage before the next turn");
const cutoff = {
	file: "test/ops/session-retention.test.ts",
	name: "retention keeps the exact cutoff and uses the newest transcript",
};

export const mutants = [
	{
		id: "queue-capacity",
		file: "src/chat/router.ts",
		original: "current.buffer.length >= this.queueMax",
		replacement: "current.buffer.length > this.queueMax",
		test: queue,
	},
	{
		id: "queue-duplicate-reply",
		file: "src/chat/router.ts",
		original: "for (const m of batch.slice(1)) m.resolve(MERGED_NOTICE);",
		replacement: "for (const m of batch.slice(1)) m.resolve(reply);",
		test: queue,
	},
	{
		id: "turn-token-accumulation",
		file: "src/agent/session.ts",
		original: "turnTokens += usage?.totalTokens ?? 0;",
		replacement: "turnTokens = usage?.totalTokens ?? 0;",
		test: queue,
	},
	{
		id: "turn-cost-accumulation",
		file: "src/agent/session.ts",
		original: "turnCost += usage?.cost?.total ?? 0;",
		replacement: "turnCost = usage?.cost?.total ?? 0;",
		test: queue,
	},
	{
		id: "session-ttl-boundary",
		file: "src/chat/router.ts",
		original: "this.now() - slot.lastUsed >= this.opts.ttlMs",
		replacement: "this.now() - slot.lastUsed > this.opts.ttlMs",
		test: lifetime,
	},
	{
		id: "retention-once-daily",
		file: "src/ops/session-retention.ts",
		original: "if (key === lastRunDate) return;",
		replacement: "",
		test: lifetime,
	},
	{
		id: "retention-ignore-derived-index",
		file: "src/ops/session-retention.ts",
		original: 'if (!(f.endsWith(".jsonl") || f === "chat.old")) continue;',
		replacement: 'if (!(f.endsWith(".jsonl") || f === "chat.old" || f === "index.json")) continue;',
		test: lifetime,
	},
	{
		id: "retention-cutoff-boundary",
		file: "src/ops/session-retention.ts",
		original: "if (lastActiveMs >= cutoff) continue;",
		replacement: "if (lastActiveMs > cutoff) continue;",
		test: cutoff,
	},
	{
		id: "retention-use-latest-transcript",
		file: "src/ops/session-retention.ts",
		original: "if (st.isFile()) newest = Math.max(newest, st.mtimeMs);",
		replacement: "if (st.isFile()) newest = Math.min(newest || st.mtimeMs, st.mtimeMs);",
		test: cutoff,
	},
	{
		id: "clear-invalidate-session-index",
		file: "src/ops/serve-inbound.ts",
		original: "sessionIndex?.clear();",
		replacement: "",
		test: clear,
	},
];
