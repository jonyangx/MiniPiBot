/**
 * 实机冒烟：上下文自动压缩（compaction）行为级取证——test/agent/compaction.test.ts 的第三层。
 *
 * 覆盖单测够不到的行为链路：阈值跨线 → SDK 自动触发 → 真实 LLM 总结 → CompactionEntry
 * 落盘 → 上下文重建（summary 语义连续性）。会产生真实 LLM 计费：默认 haiku、累计输入
 * ~80 万 token 级（约 <$1）——--yes 显式放行，绝不入 npm test（无网络套件边界）。
 *
 * 前置：<stateDir>/runtime/current 已安装（minipibot pi install——dist/minipibot 或 npm run dev）+ 模型 API key
 *（默认 anthropic → ANTHROPIC_API_KEY，或 <stateDir>/.env）。
 *
 * 用法：
 *   node --experimental-strip-types scripts/verify-compaction.ts --yes [--rounds 12] [--chars 120000] [--keep]
 *
 * 流程：
 *   1) 首轮注入「记忆锚点」标记句（压缩后仍应可答——语义连续性探针的判据）
 *   2) 连续投喂填充轮（默认每轮 ~120K 字符 ≈ ~30k tokens）直至跨过 contextWindow−reserve
 *      触发线（默认 haiku 200k 窗口 ≈ 184k）
 *   3) 会话 JSONL 出现 CompactionEntry 即取证（tokensBefore / summary / usage / firstKeptEntryId）
 *   4) 追加探针轮：问记忆锚点——模型凭 summary 应能答出
 *   5) 打印证据清单；默认清理本次会话产物（--keep 保留人工复核）
 */
import fs from "node:fs";
import path from "node:path";
import { loadConfig, sanitizeId } from "../src/config/config.ts";
import { createBotRuntime, createBotSession, openChatSessionManager, runTurn } from "../src/agent/session.ts";

function argValue(flag: string): string | undefined {
	const i = process.argv.indexOf(flag);
	return i >= 0 ? process.argv[i + 1] : undefined;
}

const yes = process.argv.includes("--yes");
const keep = process.argv.includes("--keep");
const rounds = Number(argValue("--rounds") ?? 12);
const charsPerRound = Number(argValue("--chars") ?? 120_000);
if (!yes) {
	console.error("本脚本产生真实 LLM 计费（累计输入 ~80 万 token 级）。确认请加 --yes。");
	process.exit(2);
}
if (!Number.isFinite(rounds) || rounds < 1 || rounds > 40 || !Number.isFinite(charsPerRound) || charsPerRound < 10_000) {
	console.error("参数非法：--rounds 1..40，--chars ≥ 10000");
	process.exit(2);
}

const anchor = "记忆锚点：蓝猫在紫藤树下吃茄子。";

/** 填充文本：逐行带索引的多样内容（避免长重复导致 tokenizer 压缩失真）。 */
function makeFiller(round: number, chars: number): string {
	const lines: string[] = [];
	let size = 0;
	for (let i = 0; size < chars; i++) {
		const line = `r${round}#${i}: 箱号 ${i}-${(i * 7) % 9973} 重量 ${(i * 13) % 89}kg 路由 ${(i % 17)}/${(i * 3) % 11} 状态 ${["在库", "在途", "签收", "异常"][i % 4]} 备注 ${i % 23 === 0 ? "需要人工复核" : "常规"}\n`;
		lines.push(line);
		size += line.length;
	}
	return lines.join("");
}

const config = loadConfig();
const apiKey = process.env[`${config.modelProvider.toUpperCase()}_API_KEY`];
if (!apiKey) {
	console.error(`缺 ${config.modelProvider.toUpperCase()}_API_KEY（环境变量或 <stateDir>/.env）——无法调用模型。`);
	process.exit(1);
}
console.log(`模型 ${config.modelProvider}/${config.modelId}；每轮填充 ${(charsPerRound / 1000).toFixed(0)}K 字符，上限 ${rounds} 轮；默认 haiku 200k 窗口触发线 ≈ 184k tokens。`);

const { modelRuntime, model } = await createBotRuntime(config, apiKey, { inMemoryModelStore: true });
console.log(`已选模型: ${model.provider}/${model.id}（窗口 ${model.contextWindow ?? "?"} tokens）`);

const chatKey = "local:u:verify-compaction";
const sessionManager = await openChatSessionManager(config, chatKey);
const session = await createBotSession({
	config,
	modelRuntime,
	model,
	sessionManager,
	loadExtensions: false,
	loadSkills: false,
});
console.log(`会话文件: ${sessionManager.getSessionFile() ?? "?"}`);

const contextTokens = (): number => {
	const entries = sessionManager.getEntries();
	let last = 0;
	for (const e of entries) {
		if (e.type === "message" && (e as { message?: { role?: string; usage?: { totalTokens?: number } } }).message?.role === "assistant") {
			const t = (e as { message?: { usage?: { totalTokens?: number } } }).message?.usage?.totalTokens;
			if (typeof t === "number") last = t;
		}
	}
	return last;
};

const findCompaction = () => sessionManager.getEntries().find((e) => (e as { type?: string }).type === "compaction");

// 1) 锚点轮
const anchorTurn = await runTurn(session, `请只回复“收到”。同时记住本句（后续探针会用）：${anchor}`, { timeoutMs: 120_000 });
console.log(`锚点轮完成（timedOut=${anchorTurn.timedOut}）；当前上下文 ~${contextTokens()} tokens`);

// 2) 填充轮直至触发
let compacted: { tokensBefore?: number; summary?: string; usage?: unknown; firstKeptEntryId?: string } | undefined;
for (let i = 1; i <= rounds && !compacted; i++) {
	console.log(`── 填充轮 ${i}/${rounds}（上下文 ~${contextTokens()} tokens）…`);
	const turn = await runTurn(
		session,
		`请只回复“好的”。以下是需要你略读归档的填充材料（无需复述、无需分析）：\n${makeFiller(i, charsPerRound)}`,
		{ timeoutMs: 300_000 },
	);
	if (turn.timedOut) {
		console.error("填充轮超时——中止（可用 --chars 调小单轮体量）。");
		process.exit(1);
	}
	compacted = findCompaction() as typeof compacted;
	if (compacted) console.log(`  ✅ 第 ${i} 轮跨过阈值，压缩已触发`);
	else console.log(`  未触发（上下文 ~${contextTokens()} tokens）`);
}

if (!compacted) {
	console.error(`\n❌ ${rounds} 轮未触发压缩（末次上下文 ~${contextTokens()} tokens）。可加 --rounds 或 --chars 重试。`);
	process.exit(1);
}

// 3) CompactionEntry 取证
console.log("\n=== CompactionEntry 证据 ===");
console.log(JSON.stringify(
	{
		tokensBefore: compacted.tokensBefore,
		firstKeptEntryId: compacted.firstKeptEntryId,
		summaryBytes: compacted.summary ? compacted.summary.length : 0,
		summaryHead: compacted.summary?.slice(0, 200),
		usage: compacted.usage,
	},
	null,
	2,
));
const file = sessionManager.getSessionFile();
if (file) console.log(`会话 JSONL（原文保留）: ${file}（${fs.statSync(file).size} bytes）`);

// 4) 语义连续性探针：压缩后凭 summary 应仍能答出锚点
const probe = await runTurn(session, "我们第一轮对话留下的「记忆锚点」原句是什么？只回答原句本身。", { timeoutMs: 120_000 });
console.log(`\n=== 语义探针 ===\n${probe.text}`);
const hit = probe.text.includes("蓝猫") && probe.text.includes("茄子");
console.log(hit ? "\n✅ 通过：自动压缩已触发且语义连续（summary 携带锚点）" : "\n⚠️ 压缩已触发（见上方 CompactionEntry）但探针未命中——请人工复核 summary 内容");

// 5) 清理本次会话产物（--keep 保留）
if (keep) {
	console.log(`\n--keep：会话产物保留于 ${path.join(config.stateDir, "sessions", sanitizeId(chatKey))}`);
} else {
	fs.rmSync(path.join(config.stateDir, "sessions", sanitizeId(chatKey)), { recursive: true, force: true });
	console.log("\n已清理本次会话产物（--keep 可保留）");
}
process.exit(hit ? 0 : 1);
