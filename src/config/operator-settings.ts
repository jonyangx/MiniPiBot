import { HOT_ENV } from "./runtime-config.ts";
import { switchSpecs } from "./switches.ts";

/** 可设置的运营键白名单（点路径 → 段.键 / 段.子段.键）；未知键拒绝（防误写运行段）。 */
export const SETTABLE_KEYS = new Set([
	...Object.keys(HOT_ENV),
	...Object.keys(switchSpecs).filter((key) => !switchSpecs[key]!.envOnly),
	"memory.warnMib", "memory.maxMib",
	"ease.bin", "ease.bridgePollMs", "ease.bridgeNotifyChatid",
	"swarm.url", "swarm.botName", "swarm.tokenEnv", "swarm.namespaces", "swarm.tlsPinFile", "swarm.caFile",
	"swarm.trustMode", "swarm.maxConcurrent", "swarm.skills", "swarm.heartbeatMs", "swarm.reconnectMaxMs",
	"mcp.enabled",
	"approval.mode", "approval.ttlMs", "approval.sideEffects",
	"approval.pendingMax", "approval.waitLimit", "approval.cardRatePerMin",
	"session.idleTtlMs", "session.turnTimeoutMs", "session.codingTimeoutMs", "session.queueMax", "session.retentionDays", "session.compactionReserveTokens",
	"memory.routerModel",
	"codingTasks.retentionDays", "codingTasks.maxPerChat",
	"codingExperience.retentionDays", "codingExperience.maxPerProject",
	"orca.bin", "orca.userDataPath", "orca.bridgePollMs",
	"orca.bridgeActivePollMs", "orca.bridgeNotifyChatid", "orca.bridgeTerminalHandle",
	"task.notifyChatid", "task.heartbeatMinutes", "task.stallMinutes",
	"delete.trash.retentionDays", "delete.trash.maxTotalMiB", "delete.trash.roots",
	"selfRepair.timeoutMs", "selfRepair.bootTimeoutS",
	"selfRepair.reviewTtlMs", "selfRepair.dailyQuota", "selfRepair.cooldownDays",
	"selfRepair.maxPerFingerprint", "selfRepair.verifyTimeoutS",
	// media 段（多模型自适应切换 2026-12：生图计费门与额度；provider/apiKeyEnv 等同段键）
	"media.provider", "media.apiKeyEnv", "media.timeoutMs",
	"media.maxConcurrentPerProvider", "media.maxCostPerActionUsd", "media.maxActionsPerDay",
	"media.maxUploadBytes",
	// gateway 段（非凭据配置项；*token* 键由 validateConfigObject 严格拒绝写盘）
	"gateway.a2aServerPort", "gateway.a2aServerBind", "gateway.a2aPublicUrl",
	"gateway.mcpServerPort", "gateway.mcpServerBind",
	"gateway.maxConcurrency", "gateway.rateLimit", "gateway.requestTimeoutMs",
	"gateway.skills", "gateway.a2aSkills", "gateway.mcpSkills", "gateway.allowedOrigins",
]);

export const HOT_KEYS = Object.keys(HOT_ENV).join(", ");

export function parseConfigValue(raw: string): unknown {
	const text = raw.trim();
	if (text === "true" || text === "false") return text === "true";
	if (/^-?\d+(?:\.\d+)?$/.test(text)) {
		const n = Number(text);
		if (Number.isFinite(n)) return n;
	}
	if (text.startsWith("[") || text.startsWith("{")) {
		try { return JSON.parse(text); } catch { /* 保留原文 */ }
	}
	return text;
}

/** 预检和提交共用同一份白名单、类型转换与嵌套写入逻辑。undefined 代表移除。 */
export function applyOperatorChange(doc: Record<string, unknown>, key: string, value: unknown): boolean {
	if (!SETTABLE_KEYS.has(key)) throw new Error("仅支持 config set 可写的运营键。");
	if (value !== undefined && (Object.hasOwn(switchSpecs, key) || key === "mcp.enabled")) {
		if (value === 1 || value === 0) value = value === 1;
		if (typeof value !== "boolean") throw new Error(`${key} 仅接受 true、false、1 或 0。`);
	}
	const parts = key.split(".");
	const leaf = parts.pop()!;
	let node = doc;
	for (const part of parts) {
		const child = node[part];
		if (child === undefined) {
			if (value === undefined) return false;
			node[part] = {};
		} else if (!child || typeof child !== "object" || Array.isArray(child)) {
			throw new Error(`${part} 必须是对象。`);
		}
		node = node[part] as Record<string, unknown>;
	}
	if (value === undefined) {
		if (!Object.hasOwn(node, leaf)) return false;
		delete node[leaf];
	} else {
		node[leaf] = value;
	}
	return true;
}

export function operatorField(doc: Record<string, unknown>, key: string): unknown {
	let node: unknown = doc;
	for (const part of key.split(".")) {
		if (!node || typeof node !== "object" || !Object.hasOwn(node, part)) return undefined;
		node = (node as Record<string, unknown>)[part];
	}
	return node;
}
