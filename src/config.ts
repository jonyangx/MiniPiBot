import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";

export interface WecomConfig {
	enabled: boolean;
	/** 企业微信智能机器人凭证（AI Bot API，WebSocket 长连接） */
	botId: string;
	secret: string;
	/** 主动推送目标：单聊填 userid，群聊填 chatid */
	notifyChatid: string;
}

export interface AppConfig {
	stateDir: string;
	agentDir: string;
	/** pi-native models.json (外部模型配置); loaded only when the file exists */
	modelsJsonPath: string;
	modelProvider: string;
	modelId: string;
	sessionIdleTtlMs: number;
	/** 单轮对话超时：超时 abort，队列等 prompt 真正结束后才放行下一条 */
	turnTimeoutMs: number;
	maxActiveSessions: number;
	/** JSONL 重开时的轮转阈值（保留一个 .old），不是运行中的硬上限 */
	sessionMaxBytes: number;
	/** 后台记忆抽取（会派生子代理调用 LLM），默认关闭；memory_* 工具始终可用 */
	memoryExtraction: boolean;
	adminUserids: string[];
	bashAllowlist: string[];
	wecom: WecomConfig;
}

function env(name: string, fallback = ""): string {
	const v = process.env[name];
	return v === undefined || v === "" ? fallback : v;
}

/** 可读前缀 + 原始 key 的摘要，避免替换特殊字符/截断导致跨用户目录碰撞。 */
export function sanitizeId(raw: string): string {
	const prefix = raw.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 40) || "unknown";
	return `${prefix}-${createHash("sha256").update(raw).digest("hex")}`;
}

function positiveInt(name: string, fallback: number): number {
	const value = Number(env(name, String(fallback)));
	if (!Number.isSafeInteger(value) || value <= 0) throw new Error(`${name} must be a positive integer`);
	return value;
}

export function loadConfig(): AppConfig {
	const stateDir = path.resolve(env("MINIPIBOT_STATE_DIR", "./state"));
	const agentDir = path.join(stateDir, ".pi");
	fs.mkdirSync(agentDir, { recursive: true });
	return {
		stateDir,
		agentDir,
		modelsJsonPath: env("MINIPIBOT_MODELS_JSON", path.join(stateDir, "models.json")),
		modelProvider: env("MINIPIBOT_MODEL_PROVIDER", "anthropic"),
		modelId: env("MINIPIBOT_MODEL_ID", "claude-haiku-4-5"),
		sessionIdleTtlMs: positiveInt("MINIPIBOT_SESSION_IDLE_TTL_MS", 900000),
		turnTimeoutMs: positiveInt("MINIPIBOT_TURN_TIMEOUT_MS", 120000),
		maxActiveSessions: positiveInt("MINIPIBOT_MAX_ACTIVE_SESSIONS", 16),
		sessionMaxBytes: positiveInt("MINIPIBOT_SESSION_MAX_BYTES", 2000000),
		memoryExtraction: env("MINIPIBOT_MEMORY_EXTRACTION", "0") === "1",
		adminUserids: env("MINIPIBOT_ADMIN_USERIDS")
			.split(",")
			.map((s) => s.trim())
			.filter(Boolean),
		bashAllowlist: env("MINIPIBOT_BASH_ALLOWLIST", "uptime,free -m,df -h,vcgencmd measure_temp")
			.split(",")
			.map((s) => s.trim())
			.filter(Boolean),
		wecom: {
			enabled: env("MINIPIBOT_WECOM_ENABLED", "1") === "1",
			botId: env("WECOM_BOT_ID"),
			secret: env("WECOM_BOT_SECRET"),
			notifyChatid: env("WECOM_NOTIFY_CHATID"),
		},
	};
}
