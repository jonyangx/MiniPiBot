import path from "node:path";
import type { AppConfig } from "../src/config/config.ts";

export function fakeConfig(stateDir: string): AppConfig {
	return {
		stateDir, agentDir: path.join(stateDir, ".pi"), tmpDir: path.join(stateDir, "tmp"), extensionsDir: path.join(stateDir, "test-pi-agent", "extensions"), modelsJsonPath: path.join(stateDir, "models.json"),
		modelProvider: "anthropic", modelId: "claude-haiku-4-5", sessionIdleTtlMs: 900000,
		turnTimeoutMs: 120000, codingTimeoutMs: 600000, codingBackend: "local", codingDockerImage: "", sandboxMode: "off", sandboxNet: true, maxActiveSessions: 16, sessionMaxBytes: 2000000,
		queueMax: 8,
		thinkingLevel: "medium", toolCallLimit: 20, toolResultMaxChars: 100_000,
		approvalMode: "admin", approvalResume: true, execReviewerSideEffects: [], memoryExtraction: false, memoryCandidates: false, memoryHistory: false, skillReflection: true, skillReflectionTurns: 10, execReviewer: false, attachmentMaxChars: 200_000, correctionLearning: true, correctionTurns: 5, commitmentTracking: true, postmortemHour: 4, adminUserids: [], toolsForAllUsers: false, bashAllowlist: ["echo *"],
		selfRepair: { enabled: false, timeoutMs: 1_200_000, bootTimeoutS: 30, reviewTtlMs: 900_000, dailyQuota: 3, cooldownDays: 7, maxPerFingerprint: 2, verifyTimeoutS: 60, strictProtectedDeny: false },
		logMaxBytes: 100 * 1024 * 1024, logFiles: 3, tmpCleanup: { enabled: true, olderThanDays: 3, hour: 4 },
		sensitivePatterns: [], shellHardDeny: [], repoDir: stateDir, updateRef: "main",
		a2aAgents: [],
	a2aServerPort: 0,
	a2aServerBind: "127.0.0.1",
	a2aServerToken: "",
	a2aSkills: [], claudeWorkdirs: [], claudeAllowedTools: ["Bash"],
		wecom: { enabled: false, botId: "", secret: "", notifyChatid: "" },
	};
}
