import assert from "node:assert/strict";
import { test } from "node:test";
import { OPERATOR_SCHEMA } from "../../src/config/runtime-config.ts";

/**
 * schema↔loader 对账守卫（2026-12 对抗审查 P0-3 复现守卫，BRD-031 R5）。
 *
 * 真实历史错误：bash.sensitivePatterns / bash.hardDeny 曾在 OPERATOR_SCHEMA 声明可写
 * （STR_ARRAY 校验通过）但 loadConfig 从不读取——运营者安全收紧静默无效且无任何提示
 * （键在 schema「已知」，连 doctor 未知键提示都不会给）。修复（分层读取）后本守卫钉死
 * 该类裂缝：对账段内 schema 声明的每个键必须出现在 loader 读取清单。
 *
 * 口径（刻意收窄，避免假阳性）：
 * - 只对账 **loadConfig 已接入分层读取的段**（RECONCILED_SECTIONS）——这些段的新键若
 *   只声明 schema 不接 loader，测试红。
 * - browser/desktop/connectors/remote/media/platform/schedule/a2a/acp/mcp/pairing/sandbox
 *   等段由各领域装配层读取（mcp-assembly / browser 适配器 / gateway / pairing 等），
 *   不属 loadConfig 口径，不进本对账（各有装配级测试）。
 * - LOADER_KEYS 为 loadConfig 实际读取清单（生成方式：grep src/config/config.ts 的
 *   fromJson/layeredXxx/jsonStringList 三参调用，人工核对；loader 侧新增读取不更新此
 *   清单只会漏报不误报，方向安全）。
 */
const RECONCILED_SECTIONS = [
	"approval", "bash", "session", "claude", "tools", "tmp", "limits", "reflection",
	"selfRepair", "verify", "update", "models", "memory", "gateway", "orca", "ease", "web",
	"jobs", "checkpoints", "codingTasks", "codingExperience", "panel", "agents",
	// 001-trash-mechanism：delete.trash 门禁面四键 loadConfig 深化读取（嵌套段，loadConfig 内联读取器）
	"delete",
] as const;

/**
 * 领域层读取例外（schema 声明、loadConfig 不读、但领域模块 readRuntimeSection 有效读取
 * ——每键必须注明读取方；新增例外前先确认不是 P0-3 型裂缝）。
 */
const DOMAIN_READ_KEYS = new Set([
	"approval.always", // approval-store.ts loadAlways（现读，CLI 撤销即时生效）
	"approval.rules", // approval-rules.ts readRules（规则学习账本）
	"models.enabled", // setup.ts readEnabledModels/enableModel（生效模型列表，model 命令维护）
]);

test("P0-3 守卫：对账段内 schema 声明的键必须被 loadConfig 读取（否则运营配置静默无效）", () => {
	const loaderKeys = new Set([
		// approval（loadConfig layered*/fromJson；sideEffects 为对账守卫发现的 P0-3 同型裂缝修复面）
		"approval.mode", "approval.ttlMs", "approval.reviewer", "approval.resume",
		"approval.pendingMax", "approval.waitLimit", "approval.cardRatePerMin", "approval.sideEffects",
		// BRD-043：只读脚本自动放行 / orca 派发预评估
		"approval.readonlyAuto", "orca.preflight",
		// bash（P0-3 修复面：sensitivePatterns/hardDeny 分层 union 默认 ∪ config ∪ env）
		"bash.allowlist", "bash.sensitivePatterns", "bash.hardDeny",
		// session
		"session.idleTtlMs", "session.turnTimeoutMs", "session.codingTimeoutMs",
		"session.queueMax", "session.retentionDays", "session.compactionReserveTokens",
		// claude / tools
		"claude.maxTurns", "tools.codemode",
		// tmp
		"tmp.cleanup", "tmp.days", "tmp.hour", "tmp.maxTotalMiB",
		// limits
		"limits.toolCallLimit", "limits.toolResultMaxChars",
		// reflection
		"reflection.enabled", "reflection.turns", "reflection.toolCalls",
		"reflection.traceCooldownMin", "reflection.dailyProposals", "reflection.skipCooldownHours",
		"reflection.taskReflection",
		// selfRepair
		"selfRepair.enabled", "selfRepair.timeoutMs", "selfRepair.bootTimeoutS",
		"selfRepair.reviewTtlMs", "selfRepair.dailyQuota", "selfRepair.cooldownDays",
		"selfRepair.maxPerFingerprint", "selfRepair.verifyTimeoutS",
		"selfRepair.strictProtectedDeny", "selfRepair.selfApplyMode",
		// verify
		"verify.fixAttempts", "verify.checkTimeoutMs", "verify.checks",
		// update
		"update.preserveDevDependencies",
		// models（review 为 P1-8 修复：此前 loader 读但 schema 不声明，schema 补声明后入对账）
		"models.vision", "models.imageGen", "models.fallback", "models.review",
		// memory（BRD-054 守卫四键：loadConfig layeredBool/layeredIntInRange 分层读取，需重启）
		"memory.router", "memory.routerModel",
		"memory.guardEnabled", "memory.warnMib", "memory.maxMib", "memory.shedCoding",
		// gateway（a2a 三键 loadConfig 现读：config.ts a2aServerPort/a2aServerBind/a2aPublicUrl 均fromJson 分层）
		"gateway.mcpServerPort", "gateway.mcpServerBind", "gateway.maxConcurrency",
		"gateway.rateLimit", "gateway.requestTimeoutMs", "gateway.skills",
		"gateway.a2aSkills", "gateway.mcpSkills", "gateway.allowedOrigins", "gateway.exposePrompts",
		"gateway.a2aServerPort", "gateway.a2aServerBind", "gateway.a2aPublicUrl",
		// orca
		"orca.bridgeEnabled", "orca.bridgePollMs", "orca.bridgeTerminalHandle",
		"orca.bridgeNotifyChatid", "orca.bin", "orca.userDataPath",
		"orca.bridgeActivePollMs",
		"ease.bridgeEnabled", "ease.bridgePollMs", "ease.bridgeNotifyChatid", "ease.bin",
		// web
		"web.searchProvider", "web.searchBaseUrl", "web.searchApiKeyEnv",
		"web.searchMaxResults", "web.extractMaxUrls",
		// jobs / checkpoints
		"jobs.maxActive", "jobs.timeoutMs", "jobs.ringBufferBytes", "jobs.spillEnabled",
		"checkpoints.enabled", "checkpoints.maxFiles", "checkpoints.maxTotalBytes",
		// codingTasks / codingExperience
		"codingTasks.retentionDays", "codingTasks.maxPerChat",
		"codingExperience.enabled", "codingExperience.retentionDays", "codingExperience.maxPerProject",
		// panel / agents
		"panel.maxActiveTasks", "panel.retentionDays", "panel.dueActions",
		"agents.maxParallelSubtasks",
		// 001-trash-mechanism：delete.trash 四键（loadConfig 内联读取器 env > config > 默认）
		"delete.trash",
	]);
	const missing: string[] = [];
	for (const section of RECONCILED_SECTIONS) {
		const spec = OPERATOR_SCHEMA[section];
		if (!spec) continue;
		for (const key of Object.keys(spec)) {
			const full = `${section}.${key}`;
			if (!loaderKeys.has(full) && !DOMAIN_READ_KEYS.has(full)) missing.push(full);
		}
	}
	assert.deepEqual(
		missing,
		[],
		`schema 声明但 loadConfig 不读取的键（运营配置静默无效，P0-3 同型裂缝）：${missing.join(", ")}`,
	);
});
