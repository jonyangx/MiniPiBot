import path from "node:path";
import type { AppConfig } from "../src/config.ts";

export function fakeConfig(stateDir: string): AppConfig {
	return {
		stateDir, agentDir: path.join(stateDir, ".pi"), modelsJsonPath: path.join(stateDir, "models.json"),
		modelProvider: "anthropic", modelId: "claude-haiku-4-5", sessionIdleTtlMs: 900000,
		turnTimeoutMs: 120000, maxActiveSessions: 16, sessionMaxBytes: 2000000,
		queueMax: 8,
		memoryExtraction: false, adminUserids: [], bashAllowlist: ["echo *"],
		wecom: { enabled: false, botId: "", secret: "", notifyChatid: "" },
	};
}
