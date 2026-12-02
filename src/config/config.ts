import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { MAX_LOG_BYTES, MAX_LOG_FILES } from "../infra/logger.ts";
import { resolveChannelEnv } from "./setup.ts";
import { migrateLegacyConfig, operatorValue, readConfigJson, validateConfigJson } from "./runtime-config.ts";

export interface WecomConfig {
	enabled: boolean;
	/** 企业微信智能机器人凭证（AI Bot API，WebSocket 长连接） */
	botId: string;
	secret: string;
	/** 主动推送目标：单聊填 userid，群聊填 chatid */
	notifyChatid: string;
}

/** pi 思考档位（与 SDK ThinkingLevel 一致；off = 关闭思考）。 */
export type ThinkingLevelValue = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
export const THINKING_LEVELS: readonly ThinkingLevelValue[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

export interface AppConfig {
	stateDir: string;
	agentDir: string;
	/** 用户临时文件目录（stateDir/tmp）；用于生成文件和传输中转 */
	tmpDir: string;
	/** 运营者放入的本地扩展目录。 */
	extensionsDir: string;
	/** pi-native models.json (外部模型配置); loaded only when the file exists */
	modelsJsonPath: string;
	modelProvider: string;
	modelId: string;
	sessionIdleTtlMs: number;
	/** 单轮对话超时：超时 abort，队列等 prompt 真正结束后才放行下一条 */
	turnTimeoutMs: number;
	/** 编码任务超时（模型编码轮与外部 CLI 运行共用）；默认 600s，编码耗时显著高于普通对话 */
	codingTimeoutMs: number;
	/** 编码命令执行后端（BRD-003 R6）：local = bash -c 直跑宿主（门禁链不变）；docker = 每工作区持久容器 */
	codingBackend: "local" | "docker" | "ssh";
	/** docker 后端基础镜像（arm64，用户自备）；docker 后端必配，缺失启动失败 */
	codingDockerImage: string;
	/** 编码沙箱（BRD-004）：auto = Linux+bwrap 可用即开；on = 强制（不可用降级并记 error）；off = 门禁直跑（与历史行为逐字节一致） */
	sandboxMode: "auto" | "on" | "off";
	/** 沙箱网络：true = share-net（默认，编码需包安装）；false = --unshare-net */
	sandboxNet: boolean;
	maxActiveSessions: number;
	/** 单会话忙时排队上限；排队消息在下一轮合并提交 */
	queueMax: number;
	/** JSONL 重开时的轮转阈值（保留一个 .old），不是运行中的硬上限 */
	sessionMaxBytes: number;
	/** 后台记忆抽取（会派生子代理调用 LLM），默认关闭；memory_* 工具始终可用 */
	memoryExtraction: boolean;
	/** skill 反思：记忆中反复出现的任务触发反思并向用户提议沉淀为 skill，默认开启 */
	skillReflection: boolean;
	/** skill 反思触发周期（每 N 轮 turn_end 分析一次记忆） */
	skillReflectionTurns: number;
	/** 命令自动审查员（auto-reviewer）：白名单未命中命令转人工前先经一次轻量 LLM 风险判决，默认开启 */
	execReviewer: boolean;
	/** BRD-006 R2：副作用后置校验追加清单（union 只增不减；空值回落默认）。 */
	execReviewerSideEffects: string[];
	/** 单个附件下载大小（MiB），默认 100，最高 100。 */
	attachmentMaxMiB?: number;
	/** 旧格式解析及 Markdown 预览的字符上限，分块阅读使用独立 token 预算。 */
	attachmentMaxChars: number;
	/** 纠错学习：对话中自动提取用户纠正并持久生效（自我进化体系），默认开 */
	correctionLearning: boolean;
	/** 纠错自动提取周期（每 N 轮对话分析一次） */
	correctionTurns: number;
	/** 承诺跟踪：对话托付（提醒/到期检查）到期主动推送，默认开 */
	commitmentTracking: boolean;
	/** 失败复盘：每日低峰分析失败会话并提出改进（本地小时 0..23） */
	postmortemHour: number;
	/** IANA timezone used for newly configured chat workflows. */
	workflowTimezone?: string;
	/** 日志单文件上限（≤ 100 MiB 硬顶），超过即轮转；默认 100 MiB */
	logMaxBytes: number;
	/** 每种日志保留文件数（含当前，1..10）；轮转最旧的被覆盖，默认 3 */
	logFiles: number;
	/** 临时目录定时清理：每天到达 hour（本地时区）后执行一次，删除 mtime 早于 olderThanDays 的条目 */
	tmpCleanup: { enabled: boolean; olderThanDays: number; hour: number };
	/** 默认思考档位（会话创建时应用；/thinking 可按会话即时调整并跨会话重建保持） */
	thinkingLevel: ThinkingLevelValue;
	/** 单轮同工具调用熔断阈值：超限后该工具本轮返回引导信息（防模型工具循环） */
	toolCallLimit: number;
	/** BRD-006 R4：工具结果溢出阈值（字符；超出落盘返回桩）。 */
	toolResultMaxChars: number;
	adminUserids: string[];
	fetchDnsServers?: string[];
	/** MINIPIBOT_TOOLS_FOR_ALL_USERS=1 给普通单聊开放白名单运维命令。 */
	toolsForAllUsers: boolean;
	/** 敏感目标子串（大小写不敏感，命中即拒；白名单也不可越过） */
	sensitivePatterns: string[];
	/** 系统级破坏命令硬拒清单（argv 首词，支持 * 后缀通配；任何配置不可越过） */
	shellHardDeny: string[];
	/** /update 的 git 仓库目录（默认进程工作目录） */
	repoDir: string;
	/** /update 拉取的远端 ref（origin/<updateRef>） */
	updateRef: string;
	/** 命令审批模式：admin = 管理员单聊白名单外命令转三级审批；off = 维持纯白名单拒绝 */
	approvalMode: "off" | "admin";
	/** 审批待批 TTL（毫秒）：企微对话节奏下 60s 过紧（60s sweeper 清除后 /approve 落入「没有待批准」），默认 5 分钟 */
	approvalTtlMs?: number;
	bashAllowlist: string[];
	/** A2A 远端 agent 白名单（管理员单聊的 a2a_call 工具） */
	a2aAgents: Array<{ name: string; baseUrl: string; token?: string }>;
	/** A2A server 入站端口（0 = 关闭）；其他 agent 经 A2A 协议调用本 bot（范围限 a2aSkills） */
	a2aServerPort: number;
	/** A2A server 绑定地址（默认 127.0.0.1；非 loopback 绑定强制要求 a2aServerToken） */
	a2aServerBind: string;
	/** A2A server Bearer token（Authorization: Bearer <token>） */
	a2aServerToken: string;
	/** A2A 可调用的 skill 名单（指定调用范围；不在名单的 skill 拒绝） */
	a2aSkills: string[];
	/** claude_code 工具允许的工作目录白名单；空 = 工具不注入 */
	claudeWorkdirs: string[];
	/** claude_code 额外放行给子 claude 的工具（默认 Bash，让子 claude 能执行 shell） */
	claudeAllowedTools: string[];
	codingCli?: { claude: string; agy: string };
	/** BRD-008 B（R04）：网页搜索提供方（none = 未配置：工具不声明、零外呼）。 */
	webSearchProvider: "none" | "searxng";
	/** R04：searxng JSON API 端点（运营者 config.json 明示的集成端点；URL 禁内嵌凭据）。 */
	webSearchBaseUrl: string;
	/** R04：凭据环境变量名（header 注入 ${ENV} 值；空 = 无凭据）。 */
	webSearchApiKeyEnv: string;
	/** R04：搜索结果缺省条数（1..10）。 */
	webSearchMaxResults: number;
	/** R04：单次 web_extract URL 上限（1..5，缺省 3）。 */
	webExtractMaxUrls: number;
	/** R03 FR-2：后台作业并发上限（1..16，缺省 4）。 */
	jobsMaxActive: number;
	/** R03 FR-2：作业运行时限（1000..7200000ms，OBS-3；缺省 600s）。 */
	jobsTimeoutMs: number;
	/** R03 FR-2：作业输出环形缓冲（64KiB..2MiB，缺省 512KiB）。 */
	jobsRingBufferBytes: number;
	/** R03 FR-2：作业输出溢出落盘开关。 */
	jobsSpillEnabled: boolean;
	/** R03 FR-1：检查点开关（关闭时受管写入仍允许但无回退能力）。 */
	checkpointEnabled: boolean;
	/** R03 FR-1：每工作区检查点保留份数（1..100，缺省 20，先到先淘汰）。 */
	checkpointMaxFiles: number;
	/** R03 FR-1：检查点总量上限（1..256MiB，缺省 64MiB）。 */
	checkpointMaxTotalBytes: number;
	/** R07 FR-7：每主体活跃面板任务上限（1..500，缺省 100）。 */
	panelMaxActiveTasks: number;
	/** R07 FR-7：终态任务保留天数（1..365，缺省 30）。 */
	panelRetentionDays: number;
	/** R07 FR-7：到期动作开关。 */
	panelDueActions: boolean;
	/** R07 FR-6：委派并行子任务上限（1..4，缺省 2）。 */
	maxParallelSubtasks: number;
	/** R06 FR-5：MCP 每 server 在途调用上限（1..8，缺省 4）。 */
	mcpMaxInFlight: number;
	wecom: WecomConfig;
}

function env(name: string, fallback = ""): string {
	const v = process.env[name];
	return v === undefined || v === "" ? fallback : v;
}

/**
 * 读取 dotenv 文件（KEY=VALUE，支持引号与行内注释）。
 * 用于 <stateDir>/.env（用户全局密钥）与 <stateDir>/env（systemd EnvironmentFile 兼容）。
 */
function readEnvFileAt(p: string): Record<string, string> {
	const out: Record<string, string> = {};
	try {
		if (!fs.existsSync(p)) return out;
		for (const line of fs.readFileSync(p, "utf8").split("\n")) {
			const trimmed = line.trim();
			if (!trimmed || trimmed.startsWith("#")) continue;
			const eq = trimmed.indexOf("=");
			if (eq <= 0) continue;
			const key = trimmed.slice(0, eq).trim();
			let value = trimmed.slice(eq + 1).trim();
			if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
				value = value.slice(1, -1);
			}
			out[key] = value;
		}
	} catch {
		/* 读取失败按空处理 */
	}
	return out;
}

/**
 * 全局 HOME 目录：默认 ~/.minipibot（可用 MINIPIBOT_STATE_DIR 显式覆盖）。
 * 启动时创建 skills/commands/logs/memories/tmp 子目录并初始化 .env 模板（已存在不覆盖）。
 */
export function ensureGlobalHome(stateDir: string): void {
	fs.mkdirSync(stateDir, { recursive: true });
	for (const dir of ["skills", "commands", "logs", "memories", "tmp"]) {
		fs.mkdirSync(path.join(stateDir, dir), { recursive: true });
	}
	try {
		fs.chmodSync(stateDir, 0o700);
	} catch {
		/* chmod 失败不致命 */
	}
	const dotenv = path.join(stateDir, ".env");
	if (!fs.existsSync(dotenv)) {
		fs.writeFileSync(dotenv, [
			"# MiniPiBot 全局配置（密钥/凭据等；不提交 git，权限建议 600）",
			"# 例: ANTHROPIC_API_KEY=sk-...",
			"# 例: WECOM_BOT_ID=...",
			"",
		].join("\n"), { mode: 0o600 });
	}
	fs.chmodSync(path.join(stateDir, "tmp"), 0o700);
}

/** env 查找：真实环境变量 > <stateDir>/.env > <stateDir>/env > fallback。 */
function makeEnvLookup(stateDir: string) {
	const dotenv = readEnvFileAt(path.join(stateDir, ".env"));
	const fileEnv = readEnvFileAt(path.join(stateDir, "env"));
	return (name: string, fallback = ""): string => {
		const v = process.env[name];
		if (v !== undefined && v !== "") return v;
		const dv = dotenv[name];
		if (dv !== undefined && dv !== "") return dv;
		const fv = fileEnv[name];
		if (fv !== undefined && fv !== "") return fv;
		return fallback;
	};
}

/** 逗号分隔列表解析（trim + 去空）。 */
function splitList(raw: string): string[] {
	return raw.split(",").map((s) => s.trim()).filter(Boolean);
}

/** DENY 类配置 union 语义：默认值 ∪ env（env 只增不减，空值回落默认）。 */
function unionEnvList(envf: (name: string, fallback?: string) => string, name: string, defaults: string): string[] {
	const seen = new Set(splitList(defaults));
	for (const item of splitList(envf(name, ""))) seen.add(item);
	return [...seen];
}

/** 可读前缀 + 原始 key 的摘要，避免替换特殊字符/截断导致跨用户目录碰撞。 */
export function sanitizeId(raw: string): string {
	const prefix = raw.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 40) || "unknown";
	return `${prefix}-${createHash("sha256").update(raw).digest("hex")}`;
}

function positiveInt(name: string, fallback: number, lookup: (n: string, fb?: string) => string): number {
	const value = Number(lookup(name, String(fallback)));
	if (!Number.isSafeInteger(value) || value <= 0) throw new Error(`${name} must be a positive integer`);
	return value;
}

function intInRange(name: string, fallback: number, min: number, max: number, lookup: (n: string, fb?: string) => string): number {
	const value = Number(lookup(name, String(fallback)));
	if (!Number.isInteger(value) || value < min || value > max) {
		throw new Error(`${name} must be an integer in [${min}, ${max}]`);
	}
	return value;
}

/**
 * 解析 MINIPIBOT_A2A_AGENTS：逗号分隔的 name=url 条目，url 可后缀 "@TOKEN"。
 * 例: coder=http://10.0.0.5:41241,reviewer=https://a2a.example.com@sk-xxx
 */
function parseA2aAgents(raw: string): Array<{ name: string; baseUrl: string; token?: string }> {
	return raw
		.split(",")
		.map((s) => s.trim())
		.filter(Boolean)
		.map((entry) => {
			const eq = entry.indexOf("=");
			if (eq <= 0) throw new Error(`MINIPIBOT_A2A_AGENTS 条目格式错误（应为 name=url[@token]）: ${entry}`);
			const name = entry.slice(0, eq).trim();
			let target = entry.slice(eq + 1).trim();
			let token: string | undefined;
			const at = target.lastIndexOf("@");
			if (at > 0 && target.startsWith("http")) {
				token = target.slice(at + 1);
				target = target.slice(0, at);
			}
			if (!name || !/^https?:\/\//.test(target)) {
				throw new Error(`MINIPIBOT_A2A_AGENTS 条目 url 必须为 http(s): ${entry}`);
			}
			return { name, baseUrl: target.replace(/\/$/, ""), token };
		});
}

export function loadConfig(): AppConfig {
	const stateDir = path.resolve(env("MINIPIBOT_STATE_DIR", path.join(process.env.HOME || ".", ".minipibot")));
	ensureGlobalHome(stateDir);
	// <stateDir>/.env（模板明示写模型密钥）并入 process.env（不覆盖已有值）：`<PROVIDER>_API_KEY`
	// 的读取点（index/cli 启动注入）与 channels.json 的 $ENV 插值都查 process.env——不并入则
	// 按模板写在 .env 的密钥永远读不到（启动 no model available / 运行期 401）。
	// 注意只并 .env：其文档优先级（真实环境变量 > .env > channels.json > state/env）中位于
	// channels.json 之上；state/env 在其下，并入会破坏 wecom 配置优先级，仍走 envf/systemd。
	const mergeEnvFile = (p: string): void => {
		for (const [k, v] of Object.entries(readEnvFileAt(p))) {
			if (process.env[k] === undefined || process.env[k] === "") process.env[k] = v;
		}
	};
	mergeEnvFile(path.join(stateDir, ".env"));
	const envf = makeEnvLookup(stateDir);
	// BRD-006 R6：旧文件一次性迁入 config.json（幂等；旧文件保留作回滚副本），
	// schema 校验 fail-closed（非法键/类型拒启，不静默忽略）。
	migrateLegacyConfig(stateDir);
	const schemaErrors = validateConfigJson(stateDir);
	if (schemaErrors.length) throw new Error(`config.json 校验失败：${schemaErrors.join("；")}`);
	// 分层取值：真实环境变量 > .env > config.json > 内置默认（envf 只查前两者；
	// config.json 段存在对应键时作为无 env 的取值源——env 语义不变，显式 env 永远赢）。
	const configDoc = readConfigJson(stateDir);
	const fromJson = (section: string, key: string): import("./runtime-config.ts").OperatorKeyValue | undefined => operatorValue(configDoc, section, key);
	const envKey = (name: string): string | undefined => {
		const v = process.env[name];
		return v === undefined || v === "" ? undefined : v;
	};
	/** 数值型分层：env > .env（envf 逐 key 检测需显式传 fallback）> config.json > 默认。 */
	const layeredInt = (envName: string, section: string, key: string, fallback: number): number => {
		const raw = envKey(envName) ?? (typeof fromJson(section, key) === "number" ? String(fromJson(section, key)) : undefined);
		const value = Number(raw ?? String(fallback));
		if (!Number.isSafeInteger(value) || value <= 0) throw new Error(`${envName}/${section}.${key} must be a positive integer`);
		return value;
	};
	const layeredBool = (envName: string, section: string, key: string, fallback: boolean): boolean => {
		const raw = envKey(envName) ?? (typeof fromJson(section, key) === "boolean" ? String(fromJson(section, key)) : undefined) ?? String(fallback);
		return raw === "1" || raw === "true";
	};
	const layeredIntInRange = (envName: string, section: string, key: string, fallback: number, min: number, max: number): number => {
		const raw = envKey(envName) ?? (typeof fromJson(section, key) === "number" ? String(fromJson(section, key)) : undefined);
		const value = Number(raw ?? String(fallback));
		if (!Number.isInteger(value) || value < min || value > max) {
			throw new Error(`${envName}/${section}.${key} must be an integer in [${min}, ${max}]`);
		}
		return value;
	};
	const layeredList = (envName: string, section: string, key: string, fallback: string[]): string[] => {
		const raw = envKey(envName);
		if (raw !== undefined) return splitList(raw);
		const fromConfig = fromJson(section, key);
		return Array.isArray(fromConfig) && fromConfig.every((s) => typeof s === "string") ? fromConfig as string[] : fallback;
	};
	const workflowTimezone = envf("MINIPIBOT_WORKFLOW_TIMEZONE", "Asia/Shanghai");
	try { new Intl.DateTimeFormat("en", { timeZone: workflowTimezone }); }
	catch { throw new Error("MINIPIBOT_WORKFLOW_TIMEZONE must be a valid time zone (e.g. Asia/Shanghai)"); }
	const agentDir = path.join(stateDir, ".pi");
	fs.mkdirSync(agentDir, { recursive: true });
	const config: AppConfig = {
		stateDir,
		agentDir,
		tmpDir: path.join(stateDir, "tmp"),
		extensionsDir: path.join(stateDir, "extensions"),
		modelsJsonPath: envf("MINIPIBOT_MODELS_JSON", path.join(stateDir, "models.json")),
		modelProvider: envf("MINIPIBOT_MODEL_PROVIDER", "anthropic"),
		modelId: envf("MINIPIBOT_MODEL_ID", "claude-haiku-4-5"),
		sessionIdleTtlMs: layeredInt("MINIPIBOT_SESSION_IDLE_TTL_MS", "session", "idleTtlMs", 900000),
		turnTimeoutMs: layeredInt("MINIPIBOT_TURN_TIMEOUT_MS", "session", "turnTimeoutMs", 120000),
		codingTimeoutMs: layeredInt("MINIPIBOT_CODING_TIMEOUT_MS", "session", "codingTimeoutMs", 600000),
		codingBackend: (() => {
			const raw = envf("MINIPIBOT_CODING_BACKEND", "local");
			if (raw === "local" || raw === "docker" || raw === "ssh") return raw;
			throw new Error(`MINIPIBOT_CODING_BACKEND must be "local", "docker" or "ssh": ${raw}`);
		})(),
		codingDockerImage: envf("MINIPIBOT_CODING_DOCKER_IMAGE", "").trim(),
		sandboxMode: (() => {
			const raw = envf("MINIPIBOT_SANDBOX", "auto");
			if (raw === "auto" || raw === "on" || raw === "off") return raw;
			throw new Error(`MINIPIBOT_SANDBOX must be "auto", "on" or "off": ${raw}`);
		})(),
		sandboxNet: envf("MINIPIBOT_SANDBOX_NET", "1") !== "0",
		maxActiveSessions: positiveInt("MINIPIBOT_MAX_ACTIVE_SESSIONS", 16, envf),
		queueMax: layeredInt("MINIPIBOT_QUEUE_MAX", "session", "queueMax", 8),
		sessionMaxBytes: positiveInt("MINIPIBOT_SESSION_MAX_BYTES", 2000000, envf),
		memoryExtraction: envf("MINIPIBOT_MEMORY_EXTRACTION", "0") === "1",
		skillReflection: layeredBool("MINIPIBOT_SKILL_REFLECTION", "reflection", "enabled", true),
		skillReflectionTurns: layeredInt("MINIPIBOT_SKILL_REFLECTION_TURNS", "reflection", "turns", 10),
		execReviewer: layeredBool("MINIPIBOT_EXEC_REVIEWER", "approval", "reviewer", true),
		// BRD-006 R2：副作用模式 union（默认 ∪ env，只增不减；同 DENY 类语义）。
		execReviewerSideEffects: unionEnvList(envf, "MINIPIBOT_EXEC_REVIEWER_SIDE_EFFECTS", ""),
		attachmentMaxMiB: Math.min(100, positiveInt("MINIPIBOT_ATTACHMENT_MAX_MIB", 100, envf)),
		attachmentMaxChars: positiveInt("MINIPIBOT_ATTACHMENT_MAX_CHARS", 200_000, envf),
		correctionLearning: envf("MINIPIBOT_CORRECTION_LEARNING", "1") === "1",
		correctionTurns: positiveInt("MINIPIBOT_CORRECTION_TURNS", 5, envf),
		commitmentTracking: envf("MINIPIBOT_COMMITMENT_TRACKING", "1") === "1",
		postmortemHour: positiveInt("MINIPIBOT_POSTMORTEM_HOUR", 4, envf),
		workflowTimezone,
		logMaxBytes: Math.min(MAX_LOG_BYTES, positiveInt("MINIPIBOT_LOG_MAX_BYTES", MAX_LOG_BYTES, envf)),
		logFiles: intInRange("MINIPIBOT_LOG_FILES", 3, 1, MAX_LOG_FILES, envf),
		tmpCleanup: {
			enabled: layeredBool("MINIPIBOT_TMP_CLEANUP", "tmp", "cleanup", true),
			olderThanDays: layeredInt("MINIPIBOT_TMP_CLEANUP_DAYS", "tmp", "days", 3),
			hour: layeredIntInRange("MINIPIBOT_TMP_CLEANUP_HOUR", "tmp", "hour", 4, 0, 23),
		},
		thinkingLevel: (() => {
			const raw = envf("MINIPIBOT_THINKING_LEVEL", "medium");
			const level = THINKING_LEVELS.find((l) => l === raw.toLowerCase());
			if (!level) throw new Error(`MINIPIBOT_THINKING_LEVEL must be one of ${THINKING_LEVELS.join(", ")}: ${raw}`);
			return level;
		})(),
		toolCallLimit: layeredInt("MINIPIBOT_TOOL_CALL_LIMIT", "limits", "toolCallLimit", 20),
		// BRD-006 R4：溢出落盘阈值（对齐 Hermes 100K；env 可调；config.json limits.toolResultMaxChars 分层）。
		toolResultMaxChars: layeredInt("MINIPIBOT_TOOL_RESULT_MAX_CHARS", "limits", "toolResultMaxChars", 100_000),
		toolsForAllUsers: envf("MINIPIBOT_TOOLS_FOR_ALL_USERS", "0") === "1",
		// DENY 类配置 union 语义（默认 ∪ env，env 只增不减）：运营者以「追加」意图配置
		// 不会静默缩小默认保护（零风险原则）；空值回落默认。ALLOW 类（bashAllowlist）保持
		// replace——白名单本就是运营者自定义集。
		sensitivePatterns: unionEnvList(envf, "MINIPIBOT_SENSITIVE_PATTERNS",
			".env,.pem,id_rsa,.ssh,auth.json,shadow,channels.json,credential"),
		shellHardDeny: unionEnvList(envf, "MINIPIBOT_SHELL_HARD_DENY",
			"mkfs*,dd,shutdown,reboot,halt,poweroff,fdisk,sfdisk,parted,blkdiscard"),
		repoDir: path.resolve(envf("MINIPIBOT_REPO_DIR", process.cwd())),
		updateRef: envf("MINIPIBOT_UPDATE_REF", "main"),
		adminUserids: envf("MINIPIBOT_ADMIN_USERIDS", "")
			.split(",")
			.map((s) => s.trim())
			.filter(Boolean),
		approvalMode: (() => {
			const raw = envKey("MINIPIBOT_APPROVAL_MODE")
				?? (fromJson("approval", "mode") === "admin" || fromJson("approval", "mode") === "off" ? String(fromJson("approval", "mode")) : undefined)
				?? "admin";
			if (raw === "admin" || raw === "off") return raw;
			throw new Error(`MINIPIBOT_APPROVAL_MODE must be "admin" or "off": ${raw}`);
		})(),
		approvalTtlMs: layeredInt("MINIPIBOT_APPROVAL_TTL_MS", "approval", "ttlMs", 300_000),
		bashAllowlist: layeredList("MINIPIBOT_BASH_ALLOWLIST", "bash", "allowlist",
			["uptime", "free -m", "df -h", "vcgencmd measure_temp"]),
		a2aAgents: parseA2aAgents(envf("MINIPIBOT_A2A_AGENTS", "")),
		a2aServerPort: intInRange("MINIPIBOT_A2A_SERVER_PORT", 0, 0, 65535, envf),
		a2aServerBind: envf("MINIPIBOT_A2A_SERVER_BIND", "127.0.0.1").trim() || "127.0.0.1",
		a2aServerToken: envf("MINIPIBOT_A2A_SERVER_TOKEN", ""),
		a2aSkills: [...new Set(envf("MINIPIBOT_A2A_SKILLS", "")
			.split(",")
			.map((v) => v.trim().toLowerCase())
			.filter((v) => /^[a-z0-9][a-z0-9-]{0,39}$/.test(v)))],
		mcpMaxInFlight: layeredIntInRange("MINIPIBOT_MCP_MAX_IN_FLIGHT", "mcp", "maxInFlight", 4, 1, 8),
		claudeWorkdirs: envf("MINIPIBOT_CLAUDE_WORKDIRS", "")
			.split(",")
			.map((s) => s.trim())
			.filter(Boolean),
		claudeAllowedTools: envf("MINIPIBOT_CLAUDE_ALLOWED_TOOLS", "Bash")
			.split(",")
			.map((s) => s.trim())
			.filter(Boolean),
		fetchDnsServers: envf("MINIPIBOT_FETCH_DNS_SERVERS", "").split(",").map((server) => server.trim()).filter(Boolean),
		codingCli: {
			claude: envf("MINIPIBOT_CODING_CLAUDE_BIN", ""),
			agy: envf("MINIPIBOT_CODING_AGY_BIN", ""),
		},
		// ---- BRD-008 B 批新增段（02 §5.2/§5.3；分层 env > .env > config.json > 默认）----
		// R04 网页搜索提供方（未配置 = none：工具不声明、零外呼）。
		webSearchProvider: (() => {
			const raw = envKey("MINIPIBOT_WEB_SEARCH_PROVIDER")
				?? (fromJson("web", "searchProvider") === "none" || fromJson("web", "searchProvider") === "searxng" ? String(fromJson("web", "searchProvider")) : undefined)
				?? "none";
			if (raw === "none" || raw === "searxng") return raw;
			throw new Error(`MINIPIBOT_WEB_SEARCH_PROVIDER must be "none" or "searxng": ${raw}`);
		})(),
		webSearchBaseUrl: (envKey("MINIPIBOT_WEB_SEARCH_BASE_URL")
			?? (typeof fromJson("web", "searchBaseUrl") === "string" ? String(fromJson("web", "searchBaseUrl")) : "")).trim(),
		webSearchApiKeyEnv: (envKey("MINIPIBOT_WEB_SEARCH_API_KEY_ENV")
			?? (typeof fromJson("web", "searchApiKeyEnv") === "string" ? String(fromJson("web", "searchApiKeyEnv")) : "")).trim(),
		webSearchMaxResults: layeredIntInRange("MINIPIBOT_WEB_SEARCH_MAX_RESULTS", "web", "searchMaxResults", 5, 1, 10),
		webExtractMaxUrls: layeredIntInRange("MINIPIBOT_WEB_EXTRACT_MAX_URLS", "web", "extractMaxUrls", 3, 1, 5),
		// R03 FR-2 后台作业（timeoutMs 上限 7200000 = OBS-3；缺省沿用 codingTimeoutMs 初值 600s）。
		jobsMaxActive: layeredIntInRange("MINIPIBOT_JOBS_MAX_ACTIVE", "jobs", "maxActive", 4, 1, 16),
		jobsTimeoutMs: layeredIntInRange("MINIPIBOT_JOBS_TIMEOUT_MS", "jobs", "timeoutMs", 600_000, 1000, 7_200_000),
		jobsRingBufferBytes: layeredIntInRange("MINIPIBOT_JOBS_RING_BYTES", "jobs", "ringBufferBytes", 512 * 1024, 64 * 1024, 2 * 1024 * 1024),
		jobsSpillEnabled: layeredBool("MINIPIBOT_JOBS_SPILL", "jobs", "spillEnabled", true),
		// R03 FR-1 检查点（Q-8 裁决初值：20 份/64MiB，可逆）。
		checkpointEnabled: layeredBool("MINIPIBOT_CHECKPOINTS", "checkpoints", "enabled", true),
		checkpointMaxFiles: layeredIntInRange("MINIPIBOT_CHECKPOINT_MAX_FILES", "checkpoints", "maxFiles", 20, 1, 100),
		checkpointMaxTotalBytes: layeredIntInRange("MINIPIBOT_CHECKPOINT_MAX_BYTES", "checkpoints", "maxTotalBytes", 64 * 1024 * 1024, 1024 * 1024, 256 * 1024 * 1024),
		// R07 FR-7 任务面板。
		panelMaxActiveTasks: layeredIntInRange("MINIPIBOT_PANEL_MAX_ACTIVE", "panel", "maxActiveTasks", 100, 1, 500),
		panelRetentionDays: layeredIntInRange("MINIPIBOT_PANEL_RETENTION_DAYS", "panel", "retentionDays", 30, 1, 365),
		panelDueActions: layeredBool("MINIPIBOT_PANEL_DUE_ACTIONS", "panel", "dueActions", true),
		// R07 FR-6 委派并行度。
		maxParallelSubtasks: layeredIntInRange("MINIPIBOT_MAX_PARALLEL_SUBTASKS", "agents", "maxParallelSubtasks", 2, 1, 4),
		// R06 FR-5 MCP 在途并发（server 级）。
		wecom: (() => {
			// 优先级：真实环境变量 > channels.json（$ENV 插值） > <stateDir>/env > 默认
			const fromJson = resolveChannelEnv(path.join(stateDir, "channels.json"), "wecom");
			const pick = (k: string, fallback = ""): string => {
				if (process.env[k]) return process.env[k];
				if (fromJson[k]) return fromJson[k];
				return envf(k, fallback);
			};
			return {
				enabled: pick("MINIPIBOT_WECOM_ENABLED", "1") === "1",
				botId: pick("WECOM_BOT_ID"),
				secret: pick("WECOM_BOT_SECRET"),
				notifyChatid: pick("WECOM_NOTIFY_CHATID"),
			};
		})(),
	};
	// R6 fail-fast：docker 后端必配镜像（运行期缺失会让首次编码命令才报错，启动即发现）。
	if (config.codingBackend === "docker" && !config.codingDockerImage) {
		throw new Error("MINIPIBOT_CODING_BACKEND=docker 需要 MINIPIBOT_CODING_DOCKER_IMAGE（arm64 基础镜像）");
	}
	return config;
}
