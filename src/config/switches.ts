/** 运营开关的环境别名、默认值和热加载资格。env 独占项保留各自的历史解析口径。 */
interface SwitchSpec {
	env?: string;
	defaultValue: boolean;
	hot?: boolean;
	envOnly?: "one" | "nonzero";
}

export const SWITCHES = {
	"approval.resume": { env: "MINIPIBOT_APPROVAL_RESUME", defaultValue: true, hot: true },
	"approval.reviewer": { env: "MINIPIBOT_EXEC_REVIEWER", defaultValue: true },
	"approval.readonlyAuto": { env: "MINIPIBOT_APPROVAL_READONLY_AUTO", defaultValue: false, hot: true },
	"tools.codemode": { env: "MINIPIBOT_CODEMODE", defaultValue: true },
	"tmp.cleanup": { env: "MINIPIBOT_TMP_CLEANUP", defaultValue: true, hot: true },
	"review.afterCoding": { env: "MINIPIBOT_REVIEW_AFTER_CODING", defaultValue: false },
	"reflection.enabled": { env: "MINIPIBOT_SKILL_REFLECTION", defaultValue: true, hot: true },
	"reflection.taskReflection": { env: "MINIPIBOT_TASK_REFLECTION", defaultValue: false },
	"selfRepair.enabled": { env: "MINIPIBOT_SELF_REPAIR", defaultValue: false },
	"selfRepair.strictProtectedDeny": { env: "MINIPIBOT_REPAIR_STRICT_PROTECTED_DENY", defaultValue: false },
	"update.preserveDevDependencies": { env: "MINIPIBOT_UPDATE_PRESERVE_DEV", defaultValue: false },
	"delete.trash.enabled": { env: "MINIPIBOT_TRASH_ENABLED", defaultValue: false },
	"memory.router": { env: "MINIPIBOT_MEMORY_ROUTER", defaultValue: false },
	"memory.guardEnabled": { env: "MINIPIBOT_MEMORY_GUARD", defaultValue: true },
	"memory.shedCoding": { env: "MINIPIBOT_MEMORY_SHED_CODING", defaultValue: false },
	"gateway.exposePrompts": { env: "MINIPIBOT_MCP_EXPOSE_PROMPTS", defaultValue: false },
	"jobs.spillEnabled": { env: "MINIPIBOT_JOBS_SPILL", defaultValue: true },
	"checkpoints.enabled": { env: "MINIPIBOT_CHECKPOINTS", defaultValue: true },
	"codingExperience.enabled": { env: "MINIPIBOT_CODING_EXPERIENCE", defaultValue: false },
	"panel.dueActions": { env: "MINIPIBOT_PANEL_DUE_ACTIONS", defaultValue: true },
	"orca.bridgeEnabled": { env: "MINIPIBOT_ORCA_BRIDGE", defaultValue: false },
	"orca.preflight": { env: "MINIPIBOT_ORCA_PREFLIGHT", defaultValue: false, hot: true },
	"ease.bridgeEnabled": { env: "MINIPIBOT_EASE_BRIDGE", defaultValue: false },
	"task.notifyEnabled": { env: "MINIPIBOT_TASK_NOTIFY_ENABLED", defaultValue: false },
	"task.stuckRule": { env: "MINIPIBOT_TASK_STUCK_RULE", defaultValue: false },
	"swarm.enabled": { env: "MINIPIBOT_SWARM_ENABLED", defaultValue: false },
	"memory.candidates": { env: "MINIPIBOT_MEMORY_CANDIDATES", defaultValue: false, envOnly: "one" },
	"memory.history": { env: "MINIPIBOT_MEMORY_HISTORY", defaultValue: false, envOnly: "one" },
	"correctionLearning": { env: "MINIPIBOT_CORRECTION_LEARNING", defaultValue: true, envOnly: "one" },
	"commitmentTracking": { env: "MINIPIBOT_COMMITMENT_TRACKING", defaultValue: true, envOnly: "one" },
	"tools.forAllUsers": { env: "MINIPIBOT_TOOLS_FOR_ALL_USERS", defaultValue: false, envOnly: "one" },
	"sandbox.net": { env: "MINIPIBOT_SANDBOX_NET", defaultValue: true, envOnly: "nonzero" },
	"media.enabled": { defaultValue: false },
	"media.generateApproval": { defaultValue: false },
	"media.voiceTranscribe": { defaultValue: false },
	"browser.enabled": { defaultValue: false },
	"desktop.enabled": { defaultValue: false },
	"platform.reactionSupported": { defaultValue: false },
	"platform.discordEnabled": { defaultValue: false },
	"mcp.sseAdapter": { defaultValue: false },
	"mcp.oauthEntry": { defaultValue: false },
} satisfies Record<string, SwitchSpec>;

export type SwitchKey = keyof typeof SWITCHES;
export const switchSpecs: Readonly<Record<string, SwitchSpec>> = SWITCHES;

export function configuredSwitch(key: SwitchKey, doc: Record<string, unknown>): unknown {
	let value: unknown = doc;
	for (const part of key.split(".")) {
		if (value === undefined) return undefined;
		if (!value || typeof value !== "object" || Array.isArray(value)) return null;
		value = (value as Record<string, unknown>)[part];
	}
	return value;
}

export function switchValue(key: SwitchKey, doc: Record<string, unknown>, environment: NodeJS.ProcessEnv = process.env): boolean {
	const spec = switchSpecs[key]!;
	const raw = spec.env && environment[spec.env];
	if (raw) {
		if (spec.envOnly === "nonzero") return raw !== "0";
		return raw === "1" || (!spec.envOnly && raw === "true");
	}
	if (spec.envOnly) return spec.defaultValue;
	const value = configuredSwitch(key, doc);
	return typeof value === "boolean" ? value : spec.defaultValue;
}
