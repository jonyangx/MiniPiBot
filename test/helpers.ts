import path from "node:path";
import type { AppConfig } from "../src/config/config.ts";

export function fakeConfig(stateDir: string): AppConfig {
	return {
		stateDir, agentDir: path.join(stateDir, ".pi"), tmpDir: path.join(stateDir, "tmp"), extensionsDir: path.join(stateDir, "test-pi-agent", "extensions"), modelsJsonPath: path.join(stateDir, "models.json"),
		modelProvider: "anthropic", modelId: "claude-haiku-4-5", sessionIdleTtlMs: 900000,
		turnTimeoutMs: 120000, codingTimeoutMs: 600000, codingBackend: "local", codingDockerImage: "", sandboxMode: "off", sandboxNet: true, maxActiveSessions: 16, sessionMaxBytes: 2000000,
		queueMax: 8,
		thinkingLevel: "medium", toolCallLimit: 20, toolResultMaxChars: 100_000,
		approvalMode: "admin", execReviewerSideEffects: [], memoryExtraction: false, skillReflection: true, skillReflectionTurns: 10, execReviewer: false, attachmentMaxChars: 200_000, correctionLearning: true, correctionTurns: 5, commitmentTracking: true, postmortemHour: 4, adminUserids: [], toolsForAllUsers: false, bashAllowlist: ["echo *"],
		logMaxBytes: 100 * 1024 * 1024, logFiles: 3, tmpCleanup: { enabled: true, olderThanDays: 3, hour: 4 },
		sensitivePatterns: [], shellHardDeny: [], repoDir: stateDir, updateRef: "main",
		a2aAgents: [],
	a2aServerPort: 0,
	a2aServerBind: "127.0.0.1",
	a2aServerToken: "",
	a2aSkills: [], claudeWorkdirs: [], claudeAllowedTools: ["Bash"],
	webSearchProvider: "none", webSearchBaseUrl: "", webSearchApiKeyEnv: "", webSearchMaxResults: 5, webExtractMaxUrls: 3,
	jobsMaxActive: 4, jobsTimeoutMs: 600_000, jobsRingBufferBytes: 512 * 1024, jobsSpillEnabled: true,
	checkpointEnabled: true, checkpointMaxFiles: 20, checkpointMaxTotalBytes: 64 * 1024 * 1024,
	panelMaxActiveTasks: 100, panelRetentionDays: 30, panelDueActions: true,
	maxParallelSubtasks: 2, mcpMaxInFlight: 4,
	wecom: { enabled: false, botId: "", secret: "", notifyChatid: "" },
	};
}
