import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AppConfig } from "../src/config/config.ts";

/* ------------------------------------------------------------------ */
/* BRD-017 R3：测试隔离守卫（Hermes live-system guard 同款思路）            */
/* 67 个测试文件经 helpers.ts 进入测试进程——模块加载时一次性检查 stateDir：  */
/* - 显式指向真实默认目录（~/.minipibot）= 确定性误用 → 直接抛错；           */
/* - 未设置 → 重定向到本进程级临时目录（loadConfig 兜底安全，不触真实数据）。 */
/* 覆盖不到的少数不 import helpers 的测试文件，由各自显式注入 stateDir 兜底。 */
/* ------------------------------------------------------------------ */
const realDefaultStateDir = path.join(os.homedir(), ".minipibot");
const envStateDir = process.env.MINIPIBOT_STATE_DIR;
if (envStateDir !== undefined && envStateDir !== "") {
	if (path.resolve(envStateDir) === realDefaultStateDir) {
		throw new Error(
			"[test-guard] MINIPIBOT_STATE_DIR 指向真实默认目录 ~/.minipibot——测试 fixture 会污染真实会话/记忆数据。" +
			"请在测试内创建临时目录（mkdtemp）并注入，或 unset 该变量（helpers 会自动重定向到临时目录）。",
		);
	}
} else {
	process.env.MINIPIBOT_STATE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "mpb-test-state-"));
	process.stderr.write(`[test-guard] MINIPIBOT_STATE_DIR 未设置，已重定向到临时目录：${process.env.MINIPIBOT_STATE_DIR}\n`);
}

export function fakeConfig(stateDir: string): AppConfig {
	return {
		stateDir, agentDir: path.join(stateDir, ".pi"), tmpDir: path.join(stateDir, "tmp"), extensionsDir: path.join(stateDir, "test-pi-agent", "extensions"), modelsJsonPath: path.join(stateDir, "models.json"),
		modelProvider: "anthropic", modelId: "claude-haiku-4-5", sessionIdleTtlMs: 900000,
		turnTimeoutMs: 120000, codingTimeoutMs: 600000, codingBackend: "local", wslDistro: "", sandboxMode: "off", sandboxNet: true, maxActiveSessions: 16, sessionMaxBytes: 2000000,
		sessionRetentionDays: 90,
		compactionReserveTokens: 16384, codemodeEnabled: true,
		memoryRouter: false,
		reviewAfterCoding: false,
		queueMax: 8,
		clarifyWaitMs: 900_000, clarifyWaitSlots: 1, clarifyMaxPerRun: 6,
		thinkingLevel: "medium", toolCallLimit: 20, toolResultMaxChars: 100_000,
		approvalMode: "admin", approvalResume: true, execReviewerSideEffects: [], memoryCandidates: false, memoryHistory: false, skillReflection: true, skillReflectionTurns: 10, skillReflectionToolCalls: 10, skillReflectionTraceCooldownMin: 120, skillReflectionDailyProposals: 2, skillReflectionSkipCooldownHours: 24, taskReflection: false, execReviewer: false, attachmentMaxChars: 200_000, correctionLearning: true, correctionTurns: 5, commitmentTracking: true, postmortemHour: 4, adminUserids: [], toolsForAllUsers: false, bashAllowlist: ["echo *"],
		selfRepair: { enabled: false, timeoutMs: 1_200_000, bootTimeoutS: 30, reviewTtlMs: 900_000, dailyQuota: 3, cooldownDays: 7, maxPerFingerprint: 2, verifyTimeoutS: 60, strictProtectedDeny: false, selfApplyMode: "patch-only" },
		verify: { checks: [], fixAttempts: 2, checkTimeoutMs: 300_000 },
		logMaxBytes: 100 * 1024 * 1024, logFiles: 3, tmpCleanup: { enabled: true, olderThanDays: 3, hour: 4, maxTotalMiB: 0 },
		// 001-trash-mechanism：缺省 off（BR-005 off = 现状逐字节一致；测试显式开启时覆写本段）
		delete: { trash: { enabled: false, retentionDays: 7, maxTotalMiB: 0, roots: [] } },
		sensitivePatterns: [], shellHardDeny: [], repoDir: stateDir, updateRef: "main", updatePreserveDevDependencies: false,
	approvalReadonlyAuto: false, orcaPreflight: false,
		a2aAgents: [],
	a2aServerPort: 0,
	a2aServerBind: "127.0.0.1",
	a2aServerToken: "",
	a2aSkills: [],
	gatewayToken: "", gatewayMaxConcurrency: 1, gatewayRateLimit: 60, gatewayRequestTimeoutMs: 600000, gatewaySkills: [], gatewayAllowedOrigins: [],
	mcpServerPort: 0, mcpServerBind: "127.0.0.1", mcpServerToken: "", mcpSkills: [], mcpExposePrompts: false,
	claudeAllowedTools: ["Bash"], claudeMaxTurns: 200,
	acpEngines: {},
	webSearchProvider: "none", webSearchBaseUrl: "", webSearchApiKeyEnv: "", webSearchMaxResults: 5, webExtractMaxUrls: 3,
	jobsMaxActive: 4, jobsTimeoutMs: 600_000, jobsRingBufferBytes: 512 * 1024, jobsSpillEnabled: true,
	checkpointEnabled: true, checkpointMaxFiles: 20, checkpointMaxTotalBytes: 64 * 1024 * 1024,
	codingTasks: { retentionDays: 30, maxPerChat: 10 },
	codingExperience: { enabled: true, retentionDays: 90, maxPerProject: 64 },
	panelMaxActiveTasks: 100, panelRetentionDays: 30, panelDueActions: true,
	maxParallelSubtasks: 2, mcpMaxInFlight: 4,
		wecom: { enabled: false, botId: "", secret: "", notifyChatid: "" },
		orca: { bridgeEnabled: false, bridgePollMs: 60_000, bridgeActivePollMs: 15_000, bin: "orca-ide", },
		// BRD-052：ease 桥（默认关）。
		ease: { bridgeEnabled: false, bridgePollMs: 60_000, bridgeActivePollMs: 15_000, bin: "ease-cli", },
		// BRD-049：任务生命周期监控（R2 推送默认关——off 与现状逐字节一致；R3/R4 节奏缺省 2/10 分钟）。
		task: { notifyEnabled: false, notifyChatid: "", heartbeatMinutes: 2, stallMinutes: 10 },
		// BRD-054：守卫缺省关（测试夹具——单测按需显式构造 MemoryGuard，不靠全局单例）。
		memory: { guardEnabled: false, warnMib: 300, maxMib: 400, shedCoding: false },
		// BRD-053：bot-swarm-dsh 出站 WSS 协同桥（默认关）。
		swarm: {
			enabled: false, url: "", botName: "", tokenEnv: "MINIPIBOT_SWARM_TOKEN", token: "",
			namespaces: [], trustMode: "solidified-only", maxConcurrent: 1, skills: [],
			heartbeatMs: 15_000, reconnectMaxMs: 60_000,
		},
	};
}

/* ------------------------------------------------------------------ */
/* BRD-013 R9：平台测试的能力探测跳过规范                                  */
/* 平台相关测试必须「能力探测 + 原因」跳过（skipUnless/canSymlink），        */
/* 替代裸 `skip: process.platform === "win32"` 与内联 if——CI 上每个跳过     */
/* 都要有可见原因，禁止无解释的环境性失败。                                 */
/* ------------------------------------------------------------------ */

function probeSymlink(): boolean {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mpb-cap-"));
	try {
		const target = path.join(dir, "t");
		fs.writeFileSync(target, "x");
		const link = path.join(dir, "l");
		fs.symlinkSync(target, link);
		fs.unlinkSync(link);
		return true;
	} catch {
		return false; // Windows 无开发者模式 → EPERM
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
}

/** 一次性能力探测（模块加载时）：当前环境能否创建符号链接。 */
export const canSymlink: boolean = probeSymlink();

/** 一次性能力探测：POSIX shell（/bin/sh）是否存在——spawn 固定 POSIX 路径的测试用它门控。 */
export const hasUnixShell: boolean = fs.existsSync("/bin/sh");

/** 平台谓词（测试文件允许直接读 process.platform，不受 platform-guard 约束）。 */
export const isWindows: boolean = process.platform === "win32";
export const isLinux: boolean = process.platform === "linux";

/**
 * 条件跳过选项：`test("...", { ...skipUnless(canSymlink, "Windows 需开发者模式建 symlink") }, fn)`。
 * 条件不满足时输出 { skip: true, skipReason }——node:test 会展示跳过原因。
 */
export function skipUnless(cond: boolean, reason: string): { skip: true; skipReason: string } | Record<string, never> {
	return cond ? {} : { skip: true, skipReason: reason };
}
