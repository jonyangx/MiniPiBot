import { createHash } from "node:crypto";
import type { AppConfig } from "../config/config.ts";

/**
 * BRD-059 R7：harness 四位一体指纹（纯记录，缺省开）。
 *
 * 一个 Agent 的真实行为由 **模型 + Prompt + 工具 Schema + 业务规则** 共同决定，改任何一样都是一个
 * 「新 Agent」。线上成功率变化时若没有这个指纹，只能凭时间猜是哪次改动；有了它就能按指纹切片
 * 归因（BRD-059 §2 L5 缺口的第 1 步），也为灰度/回滚提供判定依据。
 *
 * 三条纪律：
 * - **只记录，不判定**：指纹不参与任何准入/放行决策，计算失败一律 fail-open（返回 undefined）。
 * - **只哈希稳定面**：prompt 取注入段（SESSION_RULES/输出规范/路由段/锚定段等 extraPrompt + hint），
 *   不含记忆快照/SOUL 正文等**数据**（它们逐会话变化，混进来会让指纹失去"版本"含义）。
 * - **不落敏感内容**：指纹只存 hex 摘要与模型名，不存 prompt 正文、不存工具 schema 原文。
 */
export interface HarnessFingerprint {
	/** provider/id（与 session-index 已有 model 同源；缺省时留空） */
	model?: string;
	/** 注入段文本摘要 */
	promptHash: string;
	/** 本轮可用工具（名称 + parameters Schema）摘要 */
	toolsHash: string;
	/** 业务规则摘要：审批模式/白名单/敏感与硬拒/沙箱/编码后端/codemode/信任档 */
	rulesHash: string;
}

export interface HarnessFingerprintInput {
	config: AppConfig;
	/** 会话注入段（assembly 的 extraPrompt 拼接结果）与能力提示 */
	promptSections: Array<string | undefined>;
	/** 本轮声明的工具（顺序无关：内部按名称排序） */
	tools: Array<{ name: string; parameters?: unknown }>;
	/** 信任档（admin/operator/all-users/none） */
	trust: string;
	model?: string;
}

function digest(text: string): string {
	return createHash("sha256").update(text, "utf8").digest("hex").slice(0, 16);
}

export function computeHarnessFingerprint(input: HarnessFingerprintInput): HarnessFingerprint | undefined {
	try {
		const { config } = input;
		const prompt = input.promptSections.filter((s): s is string => typeof s === "string" && s.length > 0).join("\n\n");
		const tools = [...input.tools]
			.map((tool) => `${tool.name}:${JSON.stringify(tool.parameters ?? {})}`)
			.sort()
			.join("\n");
		const rules = JSON.stringify([
			input.trust,
			config.approvalMode,
			config.execReviewer,
			config.bashAllowlist,
			config.sensitivePatterns,
			config.shellHardDeny,
			config.sandboxMode,
			config.codingBackend,
			config.codemodeEnabled,
			config.toolsForAllUsers,
		]);
		return {
			...(input.model ? { model: input.model } : {}),
			promptHash: digest(prompt),
			toolsHash: digest(tools),
			rulesHash: digest(rules),
		};
	} catch {
		return undefined; // 纯记录面：失败不阻塞会话
	}
}

/** 指纹是否与上次记录的相同（session-index 用它避免逐轮重写同一指纹）。 */
export function sameFingerprint(a: HarnessFingerprint | undefined, b: HarnessFingerprint | undefined): boolean {
	if (!a || !b) return a === b;
	return a.model === b.model && a.promptHash === b.promptHash && a.toolsHash === b.toolsHash && a.rulesHash === b.rulesHash;
}
