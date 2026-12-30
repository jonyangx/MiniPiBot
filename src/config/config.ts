import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { MAX_LOG_BYTES, MAX_LOG_FILES } from "../infra/logger.ts";
import { platformId, restrictToOwner } from "../infra/platform.ts";
import type { TrashConfig } from "../infra/trash.ts";
import { defaultAllowlist, defaultHardDeny, defaultSensitive } from "../../tools/guard-defaults.ts";
import { resolveChannelEnv } from "./setup.ts";
import type { AcpEngineConfig } from "../../tools/acp-client.ts";
import { migrateLegacyConfig, migrateRunStateOut, operatorValue, readConfigJson, validateConfigObject } from "./runtime-config.ts";

/**
 * repoDir 缺省解析（MINIPIBOT_REPO_DIR 未设时）：从 cwd 逐级上溯找 .git 仓库根。
 * 守护进程 cwd 常被启动脚本钉在仓库子目录甚至调用方任意目录，而 /update 守卫与
 * 自修均按仓库根校验——上溯消解「cwd 在仓库内却报不是 git 仓库」。找不到时回落
 * cwd（保持既有错误指引：可用 MINIPIBOT_REPO_DIR 显式指定仓库目录）。
 */
export function resolveDefaultRepoDir(cwd: string): string {
	let dir = path.resolve(cwd);
	const root = path.parse(dir).root;
	for (let i = 0; i < 32 && dir !== root; i++) {
		if (fs.existsSync(path.join(dir, ".git"))) return dir;
		dir = path.dirname(dir);
	}
	return path.resolve(cwd);
}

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

/** BRD-012：反思驱动的自我修复闭环配置（默认关；启用需管理员审批通道与 devDependencies 就绪）。 */
export interface SelfRepairConfig {
	/** 总开关（MINIPIBOT_SELF_REPAIR=1 或 config.json selfRepair.enabled） */
	enabled: boolean;
	/** 单次自修总超时预算（毫秒），覆盖分析+修复+门禁阶段，默认 20 分钟 */
	timeoutMs: number;
	/** 启动看门狗就绪窗口（秒，MINIPIBOT_REPAIR_BOOT_TIMEOUT_S），默认 30 */
	bootTimeoutS: number;
	/** 发布审阅卡待批 TTL（毫秒），默认 15 分钟 */
	reviewTtlMs: number;
	/** 全局每日最多完成的自修发布次数，默认 3 */
	dailyQuota: number;
	/** 同指纹冷却期（天），默认 7 */
	cooldownDays: number;
	/** 同指纹最多自动进入修复流程次数，默认 2 */
	maxPerFingerprint: number;
	/** 重启后验收测试预算（秒，D6 轻量快速验收），默认 60 */
	verifyTimeoutS: number;
	/** D3 保守开关：受保护安全文件被触碰时直接硬拒（默认 false = 允许补丁 + 强制标红 + 禁免审） */
	strictProtectedDeny: boolean;
	/** self 项目的默认交付模式：默认 "patch-only"（Pi 4 更安全，只交付修复分支/补丁）；"full" 显式开启本地安装与自动重启闭环 */
	selfApplyMode: "patch-only" | "full";
}

/** BRD-023：单条验证检查（config.json verify.checks[]）。 */
export interface VerifyCheckConfig {
	/** 检查稳定 ID（缺省按序派生 check-1..n）。 */
	id?: string;
	/** 验证命令（单条；执行经既有编码门禁链 runCodingCommand，敏感/硬拒先行）。 */
	cmd: string;
	/** 检查范围标签：build/typecheck/lint/test 或自定义（缺省 custom）。 */
	scope?: string;
	/** 单检查超时毫秒（缺省 verify.checkTimeoutMs）。 */
	timeoutMs?: number;
}

/** BRD-023：编码交付验证配置（未配置 = 现状行为 unverified 不阻塞；需重启）。 */
export interface VerifyConfig {
	/** 所需检查集（AC-4 空集短路为 unverified 的输入；来源优先级见 02 §4.2）。 */
	checks: VerifyCheckConfig[];
	/** 验证失败后定向修复尝试上限（默认 2，0..5；共享委派/工作单预算而非额外预算）。 */
	fixAttempts: number;
	/** 单检查超时毫秒（默认 300000，5000..600000）。 */
	checkTimeoutMs: number;
}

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
	/** 角色化模型键 "provider/id"（多模型自适应切换）：图片理解视觉模型；undefined = 未配置（全部回退现行为）。env MINIPIBOT_VISION_MODEL > config.json models.vision。需重启生效 */
	visionModel?: string;
	/** 角色化模型键 "provider/id"：图片生成模型（models.json provider 条目提供 baseUrl/apiKey）。env MINIPIBOT_IMAGEGEN_MODEL > config.json models.imageGen。需重启生效 */
	imageGenModel?: string;
	/** 角色化模型键 "provider/id"（模型故障转移）：fallback 模型——主模型不可用时转移并按会话黏贴（BRD-020）。undefined = 未配置（无故障转移）。env MINIPIBOT_FALLBACK_MODEL > config.json models.fallback。需重启生效 */
	fallbackModel?: string;
	/** 角色化模型键 "provider/id"（BRD-026 可选增强）：独立代码评审模型——评审子会话整轮用该模型；undefined = 未配置（评审回退当前运行时模型）。env MINIPIBOT_REVIEW_MODEL > config.json models.review。需重启生效 */
	reviewModel?: string;
	sessionIdleTtlMs: number;
	/** 单轮对话超时：超时 abort，队列等 prompt 真正结束后才放行下一条 */
	turnTimeoutMs: number;
	/** 编码任务超时（模型编码轮与外部 CLI 运行共用）；默认 600s，编码耗时显著高于普通对话 */
	codingTimeoutMs: number;
	/** 编码命令执行后端（BRD-003 R6 + BRD-013 R5.3 + BRD-008）：local = bash -c 直跑宿主；wsl = Windows 经 WSL 发行版执行（fail-closed）；ssh = 远程后端（docker 容器后端已于 2026-12 移除） */
	codingBackend: "local" | "wsl" | "ssh";
	/** WSL 发行版名（BRD-013 R5.3，wsl 后端）；缺省 = 默认发行版 */
	wslDistro: string;
	/** 编码沙箱（BRD-004）：auto = Linux+bwrap 可用即开；on = 强制（不可用降级并记 error）；off = 门禁直跑（与历史行为逐字节一致） */
	sandboxMode: "auto" | "on" | "off";
	/** 沙箱网络：true = share-net（默认，编码需包安装）；false = --unshare-net */
	sandboxNet: boolean;
	maxActiveSessions: number;
	/** 单会话忙时排队上限；排队消息在下一轮合并提交 */
	queueMax: number;
	/** JSONL 重开时的轮转阈值（保留一个 .old），不是运行中的硬上限 */
	sessionMaxBytes: number;
	/** BRD-017 R1：会话目录保留天数（0 = 关闭；默认 90）。到期且非活跃的 sessions/<chatKey>/ 整目录删除，每日随 tmp-cleanup 时刻执行 */
	sessionRetentionDays: number;
	/**
	 * P3（2026-12，token 效率）：compaction 触发水位 reserve tokens（contextWindow − reserve
	 * 即触发线；SDK 缺省 16384）。显式调大 → 长会话更早做小压缩；等于缺省时不下发 SDK
	 *（形状与历史一致）。schema 限 2048..131072，session.* 需重启。
	 */
	compactionReserveTokens: number;
	/**
	 * P1（2026-12，token 效率）：privileged 会话与编码子会话挂载 SDK 原厂 codemode
	 *（QuickJS 沙盒脚本编排工具——并发调用 + 沙盒内过滤聚合）。群聊/普通单聊/定时/one-shot
	 * 不受此键影响（装配不变量：工具只在有权会话注入）。默认开；`tools.codemode=false` /
	 * `MINIPIBOT_CODEMODE=0` 关闭（Pi 内存实测顾虑时的 kill-switch）。
	 */
	codemodeEnabled: boolean;
	/** BRD-026 R4：编码委派验证成功后自动触发一次当前变更评审；默认关（计费/时延由运营者显式开启）。`review.afterCoding` / env MINIPIBOT_REVIEW_AFTER_CODING。 */
	reviewAfterCoding: boolean;
	/** BRD-011 R5：后台记忆候选（LLM 提案→用户确认）；默认关。 */
	memoryCandidates: boolean;
	/** BRD-011 R4/R7：派生历史检索索引（SQLite，JSONL 为正本）；默认关。 */
	memoryHistory: boolean;
	/** 单聊记忆选择器，每个有候选的用户轮额外调用一次模型。默认关。 */
	memoryRouter: boolean;
	memoryRouterModel?: string;
	/** skill 反思：记忆中反复出现的任务触发反思并向用户提议沉淀为 skill，默认开启 */
	skillReflection: boolean;
	/** skill 反思触发周期（每 N 轮 turn_end 分析一次记忆）；默认 20 */
	skillReflectionTurns: number;
	/** 复杂轮次轨迹反思（Hermes 式事后审查）：单轮工具调用 ≥ N 次即触发一次轨迹复盘（reflection.enabled 总开关下）；默认 15 */
	skillReflectionToolCalls: number;
	/** 复杂轮轨迹反思冷却（分钟）：同 chat 两次轨迹反思的最小间隔，防复杂轮密集时反复 LLM 反思；0 = 关闭；默认 120 */
	skillReflectionTraceCooldownMin: number;
	/** 每 chat 每日 skill 提案上限（当天产出过 N 个提案后不再反思，次日重置）；0 = 不限；默认 2 */
	skillReflectionDailyProposals: number;
	/** /skill skip 提案冷却（小时）：跳过后该会话冷却期内不再反思（持久化，跨重启生效）；0 = 关闭（跳过不记忆）；默认 24 */
	skillReflectionSkipCooldownHours: number;
	/** BRD-029：Shell 任务复盘与建议分流（证据驱动的只读流程提案/运维建议），默认关（reflection.taskReflection） */
	taskReflection: boolean;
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
	/** BRD-012：反思驱动的自我修复闭环（诊断反思 + 受控代码自修 + 防变砖回滚），默认关 */
	selfRepair: SelfRepairConfig;
	/** BRD-023：编码交付验证（project_verify + 交付验收态），未配置=现状行为 */
	verify: VerifyConfig;
	/** IANA timezone used for newly configured chat workflows. */
	workflowTimezone?: string;
	/** 日志单文件上限（≤ 100 MiB 硬顶），超过即轮转；默认 100 MiB */
	logMaxBytes: number;
	/** 每种日志保留文件数（含当前，1..10）；轮转最旧的被覆盖，默认 3 */
	logFiles: number;
	/** 临时目录定时清理：每天到达 hour（本地时区）后执行一次，删除 mtime 早于 olderThanDays 的条目 */
	tmpCleanup: { enabled: boolean; olderThanDays: number; hour: number; maxTotalMiB: number };
	// [新增] 删除暂存配置段 delete.trash（TrashConfig 类型单点 src/infra/trash.ts）：
	//   缺省 enabled=false 全零键产出（BR-005 off = 现状逐字节一致）；全四键需重启生效
	//   （BR-019：门禁面键不进 reloadHotConfig 热键）。schema 校验见 runtime-config.ts
	//   OPERATOR_SCHEMA.delete；深化装载见 loadConfig 内 delete 段（env > config > 默认）。
	// 用例文档：docs/domains/002-reversible-deletion/usecases/002-retention-governance/usecase.md
	delete: { trash: TrashConfig };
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
	/**
	 * BRD-042 R5：/update 保留 devDependencies（本机兼做开发机时 npm ci 不带 --omit=dev，
	 * tsc 不被清掉）。config.json update.preserveDevDependencies / env MINIPIBOT_UPDATE_PRESERVE_DEV；
	 * 与 selfRepair.enabled 的并集在 sourceUpdateDeps 单点合成。需重启。
	 */
	updatePreserveDevDependencies: boolean;
	/** 命令审批模式：admin = 管理员单聊白名单外命令转三级审批；off = 维持纯白名单拒绝 */
	approvalMode: "off" | "admin";
	/** 审批待批 TTL（毫秒）：企微对话节奏下 60s 过紧（60s sweeper 清除后 /approve 落入「没有待批准」），默认 5 分钟 */
	approvalTtlMs?: number;
	/** BRD-014 R3/D3：每 chatKey 并存待批上限（默认 5，超出最旧按 expired 结算） */
	approvalPendingMax?: number;
	/** BRD-014 R2：进程级审批同步挂起上限（默认 1——Pi 2GB 档；超出回退异步唤醒模式） */
	approvalWaitLimit?: number;
	/** BRD-014 R9：同一 chatKey 每分钟出卡上限（默认 6，超出合并为汇总卡） */
	approvalCardRatePerMin?: number;
	/** BRD-009 R5：审批结局事件驱动续跑总开关（默认开；0 = 全部结局退回纯被动 note） */
	approvalResume: boolean;
	/**
	 * BRD-043 R5：只读脚本确定性自动放行开关（缺省关——D5 推荐保守默认）。
	 * 开启后 run_shell_script 提交的脚本先过确定性只读判定（每段命令族在只读清单 + 无写
	 * 重定向/副作用结构/门禁载体写）→ 0 卡执行并审计 readonly-autoallow；任何一段不满足
	 * 维持完整审批链。env MINIPIBOT_APPROVAL_READONLY_AUTO（热键：60s 重读）。
	 */
	approvalReadonlyAuto: boolean;
	/**
	 * BRD-043 R4：orca worker 派发前轻量可行性预评估开关（缺省关——保守默认，长任务价值
	 * 由运营者拍板开启）。开启后 orca_exec 提交 worker-start 出卡前先用一次性无工具 LLM
	 * 判定可行/不可行/建议拆分，不可行直接把结论回给用户（0 卡 0 worker）；评估失败
	 * fail-open 走现状派发。env MINIPIBOT_ORCA_PREFLIGHT（热键：60s 重读）。
	 */
	orcaPreflight: boolean;
	bashAllowlist: string[];
	/** A2A 远端 agent 白名单（管理员单聊的 a2a_call 工具） */
	a2aAgents: Array<{ name: string; baseUrl: string; token?: string }>;
	/** A2A server 入站端口（0 = 关闭）；其他 agent 经 A2A 协议调用本 bot（范围限 a2aSkills） */
	a2aServerPort: number;
	/** A2A server 绑定地址（默认 127.0.0.1；非 loopback 绑定强制要求 a2aServerToken） */
	a2aServerBind: string;
	/** A2A server 可选对外公网/反代 URL（如 https://bot.example.com；配置后 agent card url 固定返回该值） */
	a2aPublicUrl?: string;
	/** A2A server Bearer token（Authorization: Bearer <token>） */
	a2aServerToken: string;
	/** A2A 可调用的 skill 名单（指定调用范围；不在名单的 skill 拒绝；空 = 回落 gatewaySkills） */
	a2aSkills: string[];
	/** BRD-015 Gateway 公共默认凭据（各协议未单独配 token 时共用；token 仅允许 env/$ENV，禁写 config.json） */
	gatewayToken: string;
	/** BRD-015 跨协议共享并发槽上限（1..4，默认 1——Pi 2GB 档） */
	gatewayMaxConcurrency: number;
	/** BRD-015 每分钟请求上限（固定窗口限流，默认 60；各监听器独立计数） */
	gatewayRateLimit: number;
	/** BRD-021 Gateway 单请求处理超时（默认 600000ms；与聊天轮超时解耦——prompt skill 一次 LLM 会话可能较慢） */
	gatewayRequestTimeoutMs: number;
	/** BRD-015 全局默认暴露 skill 名单（各协议未单独指定时继承） */
	gatewaySkills: string[];
	/** BRD-015 允许的跨域 Origin（携带 Origin 且不在列表 → 403；防 DNS Rebinding） */
	gatewayAllowedOrigins: string[];
	/** BRD-015 MCP 协议独立监听端口（0 = 关闭） */
	mcpServerPort: number;
	/** BRD-015 MCP 协议绑定地址（默认 127.0.0.1） */
	mcpServerBind: string;
	/** BRD-015 MCP 协议独立 token（可选覆盖 gatewayToken） */
	mcpServerToken: string;
	/** BRD-015 MCP 暴露 skill 名单（空 = 回落 gatewaySkills） */
	mcpSkills: string[];
	/** BRD-015 P1：将 prompt 类 skill 的 SKILL.md 正文投影为 MCP Prompts 只读模板（默认关） */
	mcpExposePrompts: boolean;
	/** claude_code 额外放行给子 claude 的工具（默认 Bash，让子 claude 能执行 shell） */
	claudeAllowedTools: string[];
	/** claude Agent SDK 最大 agent 轮数（/code claude 与 claude_code 共用；默认 200） */
	claudeMaxTurns: number;
	/** BRD-034：ask_user 问题卡同步等待预算（env 专用旋钮，默认 15min 对齐 CLARIFY_TTL_MS） */
	clarifyWaitMs: number;
	/** BRD-034：全进程同步等待槽（默认 1，对齐 approval.waitLimit 缺省；槽满回退异步卡） */
	clarifyWaitSlots: number;
	/** BRD-034：单次引擎运行问题额度（默认 6；超限引导引擎自行决策并标注假设） */
	clarifyMaxPerRun: number;
	codingCli?: { claude: string; agy: string; codex?: string };
	/** ACP 外部编码代理注册表（config.json acp.engines；如 agy / codex 等） */
	acpEngines?: Record<string, AcpEngineConfig>;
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
	/** BRD-025 R6：编码任务记录保留天数（0..3650，0=关；缺省 30）。 */
	codingTasks: { retentionDays: number; maxPerChat: number };
	/** BRD-027：编码经验学习（默认关；候选→确认→注入；项目×主体隔离）。 */
	codingExperience: { enabled: boolean; retentionDays: number; maxPerProject: number };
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
	/** BRD-037：Orca 编排桥（默认关）——邮箱旁观轮询推送企微 + 专属终端句柄维护。 */
	orca: {
		bridgeEnabled: boolean;
		bridgePollMs: number;
		/** 运营者显式固定的编排终端句柄（设置后不再自动创建）。 */
		bridgeTerminalHandle?: string;
		/** 推送目标 chatid/userid（缺省回落 wecom.notifyChatid）。 */
		bridgeNotifyChatid?: string;
		/** orca-ide CLI（PATH 名或绝对路径；缺省 orca-ide）。 */
		bin: string;
		/** BRD-043 R7②：跟踪表非空时的短档轮询间隔（缺省 15000ms，钳位 5000..60000；需重启）。 */
		bridgeActivePollMs: number;
		/** 无头 serve 的 Orca 数据根（ORCA_USER_DATA_PATH；空 = 默认 profile）。 */
		userDataPath?: string;
	};
	/** BRD-052：ease 桥（默认关）——ease-cli/OmniSight 任务事件反向通知（能力门控分期）。 */
	ease: {
		bridgeEnabled: boolean;
		bridgePollMs: number;
		/** 事件通道激活（EM-084 P0 cursor 契约落地且跟踪会话非空）时的短档轮询间隔（需重启）。 */
		bridgeActivePollMs: number;
		/** 推送目标 chatid/userid（缺省回落 wecom.notifyChatid）。 */
		bridgeNotifyChatid?: string;
		/** ease-cli（PATH 名或绝对路径；缺省 ease-cli）。 */
		bin: string;
	};
	/** BRD-049：统一任务生命周期监控与反馈（R2 终态离线推送 / R3 委派心跳 / R4 卡住检测）。 */
	task: {
		/** R2 终态离线推送总开关（缺省 false——fail-closed opt-in；off = 现状逐字节一致）。 */
		notifyEnabled: boolean;
		/** R2 推送目标（缺省回落 wecom.notifyChatid / WECOM_NOTIFY_CHATID，仿 orca.bridgeNotifyChatid 先例）。 */
		notifyChatid?: string;
		/** R3 pi 编码委派进度心跳间隔（分钟，缺省 2，钳位 1..60）。 */
		heartbeatMinutes: number;
		/** R4 本机长任务无进展检测阈值（分钟，缺省 10，钳位 1..1440）。 */
		stallMinutes: number;
	};
	/** BRD-054：运行时内存预算守卫（memory.* 需重启——门禁面语义，不进热键）。 */
	memory: {
		/** 守卫总开关（缺省 true——纯保护性护栏，与工具熔断/轮超时同列缺省开；0 = 现状逐字节一致）。 */
		guardEnabled: boolean;
		/** 告警线 MiB（缺省 300 = systemd MemoryHigh 350M − 50 余量；128..4096）。 */
		warnMib: number;
		/** 临界线 MiB（缺省 400 = systemd MemoryMax 450M − 50 余量；≥ warn+16 fail-closed）。 */
		maxMib: number;
		/** L3 临界拒新编码委派开关（缺省 false——用户可见行为改变走显式 opt-in）。 */
		shedCoding: boolean;
	};
	/** BRD-053：bot-swarm-dsh 出站 WSS 桥（默认关；纯出站、token 仅允许 env 引用）。 */
	swarm: SwarmConfig;
}

/**
 * BRD-053 信任档。agent-session（2026-12-28 用户拍板新增）：远端消息经完整
 * Claude Agent SDK 会话处理（工具/权限按 ~/.claude/settings.json，无 memory/
 * 无管理员面/无编码委派）；其余档位维持原信任隔离（无工具 one-shot / 固化技能）。
 */
export type SwarmTrustMode = "solidified-only" | "readonly-plus-solidified" | "local-admin-approval" | "agent-session";

export interface SwarmConfig {
	enabled: boolean;
	/** 中心网关 WS 地址（wss://...；仅 loopback 允许 ws:// 用于本地测试）。 */
	url: string;
	/** 已在 bot-swarm-dsh 配对的 bot 名称。 */
	botName: string;
	/** 存放配对 token 的环境变量名（拒绝明文写 config.json）。 */
	tokenEnv: string;
	/** 解析后的 token（仅从环境变量/.env 读取，不落 config.json）。 */
	token: string;
	/** 订阅的命名空间列表（空 = 全部有权限命名空间）。 */
	namespaces: string[];
	/** TOFU 指纹钉扎文件路径（强制落在 <stateDir> 内，绝不写 ~/.dsh）。 */
	tlsPinFile?: string;
	/** 可选 CA 证书文件路径（强制落在 <stateDir> 内）。 */
	caFile?: string;
	/** 默认 solidified-only（仅固化技能 + 无工具 prompt）。 */
	trustMode: SwarmTrustMode;
	/** 并发执行槽上限（1..8，默认 1——Pi 2GB 档）。 */
	maxConcurrent: number;
	/** 显式暴露给 Swarm 协调器的技能白名单（空 = 全拒，fail-closed）。 */
	skills: string[];
	/** 心跳间隔毫秒（5000..60000，默认 15000）。 */
	heartbeatMs: number;
	/** 重连最大退避毫秒（5000..300000，默认 60000）。 */
	reconnectMaxMs: number;
}

function env(name: string, fallback = ""): string {
	const v = process.env[name];
	return v === undefined || v === "" ? fallback : v;
}

/**
 * 读取 dotenv 文件（KEY=VALUE，支持引号与行内注释）。
 * 用于 <stateDir>/.env（用户全局密钥/运营参数唯一 env 载体）。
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
		// BRD-013 R4：收紧走平台单点（POSIX 即 chmod 700 原口径；win32 icacls 切继承+仅当前用户），失败不致命。
		restrictToOwner(stateDir, { dir: true });
	} catch {
		/* 收紧失败不致命（doctor permissions 项呈现） */
	}
	const dotenv = path.join(stateDir, ".env");
	// F21（BRD-048）：wx 独占创建消除 existsSync 预检 + w flag 的 TOCTOU 覆盖窗口
	// （并发首启动时后写者不再截断先写者的 .env）；EEXIST = 已有真实内容，跳过。
	// 与 control-channel ctrl-token 同款独占创建口径。
	try {
		fs.writeFileSync(dotenv, [
			"# MiniPiBot 全局配置（密钥/凭据等；不提交 git，权限建议 600）",
			"# 例: ANTHROPIC_API_KEY=sk-...",
			"# 例: WECOM_BOT_ID=...",
			"",
		].join("\n"), { mode: 0o600, flag: "wx" });
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
	}
	try { restrictToOwner(dotenv); } catch { /* 密钥文件 ACL 收紧失败：doctor permissions 项呈现 */ }
	try { restrictToOwner(path.join(stateDir, "tmp"), { dir: true }); } catch { /* 收紧失败不致命 */ }
}

/** env 查找：真实环境变量 > <stateDir>/.env > fallback。 */
function makeEnvLookup(stateDir: string) {
	const dotenv = readEnvFileAt(path.join(stateDir, ".env"));
	return (name: string, fallback = ""): string => {
		const v = process.env[name];
		if (v !== undefined && v !== "") return v;
		const dv = dotenv[name];
		if (dv !== undefined && dv !== "") return dv;
		return fallback;
	};
}

/**
 * 一次性迁移：旧 <stateDir>/env（systemd EnvironmentFile 兼容双载体）并入 .env。
 * 键已在 .env 中的跳过（.env 优先级更高，绝不覆盖）；旧文件改名 env.bak 留作回滚副本。
 * 幂等：迁移后 env 不存在即 no-op；改名失败（权限等）旧文件残留无害——代码不再读取它。
 */
function migrateLegacyEnvFile(stateDir: string): void {
	const legacyPath = path.join(stateDir, "env");
	if (!fs.existsSync(legacyPath)) return;
	const legacy = readEnvFileAt(legacyPath);
	const dotenvPath = path.join(stateDir, ".env");
	const dotenv = readEnvFileAt(dotenvPath);
	const additions = Object.entries(legacy).filter(([k, v]) => dotenv[k] === undefined || dotenv[k] === "");
	if (additions.length) {
		try {
			fs.appendFileSync(dotenvPath, [
				"",
				"# ---- 2026-12 由旧 <stateDir>/env 一次性迁入（env.bak 为迁移前副本） ----",
				...additions.map(([k, v]) => `${k}=${v}`),
				"",
			].join("\n"), { mode: 0o600 });
		} catch {
			return; // 并入失败：保留旧文件，下次启动重试（读路径已不含 env，不阻塞启动）
		}
	}
	try {
		fs.renameSync(legacyPath, path.join(stateDir, "env.bak"));
	} catch {
		/* 改名失败不致命：代码已不读取 env 文件 */
	}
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

/** Windows 保留设备名（CON/PRN/AUX/NUL/COM1-9/LPT1-9；前缀经非法字符替换后不可能含点，故只需锚定整词）：
 * 目录/文件名组件不可用，前缀 `_` 规避（哈希后缀保唯一性）。 */
const WINDOWS_RESERVED_NAME = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

/** 可读前缀 + 原始 key 的摘要，避免替换特殊字符/截断导致跨用户目录碰撞。
 * BRD-013 R4：前缀命中 Windows 保留名时加 `_` 前缀——NTFS 上 `CON-xxx` 这类目录会静默创建失败。 */
export function sanitizeId(raw: string): string {
	let prefix = raw.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 40) || "unknown";
	if (WINDOWS_RESERVED_NAME.test(prefix)) prefix = `_${prefix}`;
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

/** Gateway 暴露名单归一：小写 + 去重 + 过滤非法名（与 SKILL_NAME_RE 同口径；fail-closed 静默滤除）。 */
function normalizeSkillNames(raw: string[]): string[] {
	return [...new Set(raw.map((v) => v.trim().toLowerCase()).filter((v) => /^[a-z0-9][a-z0-9-]{0,39}$/.test(v)))];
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
			if (eq <= 0) throw new Error(`MINIPIBOT_A2A_AGENTS 条目格式错误（应为 name=url[@token]）: ${redactA2aEntry(entry)}`);
			const name = entry.slice(0, eq).trim();
			let target = entry.slice(eq + 1).trim();
			let token: string | undefined;
			const schemeEnd = target.indexOf("://");
			// 首个 `@`（在 scheme:// 之后）作为 url 与 token 分隔符，允许 token 自身包含 `@`。
			const at = schemeEnd >= 0 ? target.indexOf("@", schemeEnd + 3) : -1;
			if (at > 0 && target.startsWith("http")) {
				token = target.slice(at + 1);
				target = target.slice(0, at);
			}
			if (!name || !/^https?:\/\//.test(target)) {
				throw new Error(`MINIPIBOT_A2A_AGENTS 条目 url 必须为 http(s): ${redactA2aEntry(entry)}`);
			}
			return { name, baseUrl: target.replace(/\/$/, ""), token };
		});
}

/**
 * 2026-12 对抗审查 P0-2：A2A 条目错误消息此前回显完整原文——条目含 @token 时明文凭据
 * 落启动失败日志（456 行 throw 在 token 剥离之前，原文必然含 token）。现截断首个 `@`
 * （url 与 token 分隔符；无 @ 则原样——该形态本就无 token），name/url 段保留可排查。
 */
function redactA2aEntry(entry: string): string {
	const at = entry.indexOf("@");
	return at >= 0 ? `${entry.slice(0, at)}@***` : entry;
}

export function configuredStateDir(): string {
	// os.homedir()：POSIX 读 $HOME（行为与原先一致），Windows 读 USERPROFILE——原先的
	// process.env.HOME 在 Windows 上几乎恒为空，状态目录会静默落到进程 cwd（./.minipibot）。
	return path.resolve(env("MINIPIBOT_STATE_DIR", path.join(os.homedir(), ".minipibot")));
}

export function loadConfig(): AppConfig {
	const stateDir = configuredStateDir();
	ensureGlobalHome(stateDir);
	// 旧 <stateDir>/env（systemd EnvironmentFile 兼容双载体）一次性并入 .env（幂等；env.bak 留回滚）。
	migrateLegacyEnvFile(stateDir);
	// <stateDir>/.env（唯一 env 载体：密钥/运营参数）并入 process.env（不覆盖已有值）：
	// `<PROVIDER>_API_KEY` 的读取点（index/cli 启动注入）与 channels.json 的 $ENV 插值都查
	// process.env——不并入则按模板写在 .env 的密钥永远读不到（启动 no model available / 运行期 401）。
	// 优先级：真实环境变量 > .env > channels.json > 默认（.env 位于 channels.json 之上，
	// wecom pick 同口径；setChannel 双写两处保持值一致）。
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
	// BRD-010：run-state.json 退出 config.json（一次性反向迁移，幂等；遥测 fail-open，
	// 失败不阻塞启动——config 段残留无害，下次启动重试）。
	migrateRunStateOut(stateDir);
	const configDoc = readConfigJson(stateDir);
	const schemaErrors = validateConfigObject(configDoc);
	if (schemaErrors.length) throw new Error(`config.json 校验失败：${schemaErrors.join("；")}`);
	// 分层取值：真实环境变量 > .env > config.json > 内置默认（envf 只查前两者；
	// config.json 段存在对应键时作为无 env 的取值源——env 语义不变，显式 env 永远赢）。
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
	/** BRD-034：env 专用数值（不读 config.json——执行面旋钮不进会同步的运营配置）。 */
	const intInRangeEnvOnly = (envName: string, fallback: number, min: number, max: number): number => {
		const raw = envKey(envName);
		const value = Number(raw ?? String(fallback));
		if (!Number.isInteger(value) || value < min || value > max) {
			throw new Error(`${envName} must be an integer in [${min}, ${max}]`);
		}
		return value;
	};
	const layeredList = (envName: string, section: string, key: string, fallback: string[]): string[] => {
		const raw = envKey(envName);
		if (raw !== undefined) return splitList(raw);
		const fromConfig = fromJson(section, key);
		return Array.isArray(fromConfig) && fromConfig.every((s) => typeof s === "string") ? fromConfig as string[] : fallback;
	};
	/**
	 * config.json 字符串数组键读取（DENY 类 union 源之一；2026-12 对抗审查 P0-3）。
	 * schema（OPERATOR_SCHEMA STR_ARRAY）已 fail-closed 校验类型；loader 侧再过滤一次字符串
	 * 兜底，空/非数组回落空数组（不影响 union 默认值）。
	 */
	const jsonStringList = (section: string, key: string): string[] => {
		const v = fromJson(section, key);
		return Array.isArray(v) ? v.filter((s): s is string => typeof s === "string") : [];
	};
	/** 字符串型分层：env > config.json > undefined（空串视为未配置）。 */
	const layeredString = (envName: string, section: string, key: string): string | undefined => {
		const raw = envKey(envName) ?? (typeof fromJson(section, key) === "string" ? String(fromJson(section, key)) : undefined);
		return raw === undefined || raw === "" ? undefined : raw;
	};
	/** 角色化模型键分层（env > config.json > 未配置；格式非法 fail-closed 拒启）。 */
	const layeredRoleKey = (envName: string, section: string, key: string): string | undefined => {
		const raw = envKey(envName) ?? (typeof fromJson(section, key) === "string" ? String(fromJson(section, key)) : undefined);
		if (raw === undefined) return undefined;
		if (!/^[^/\s]+\/\S+$/.test(raw)) throw new Error(`${envName}/${section}.${key} 必须是 "provider/id" 形式：${raw}`);
		return raw;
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
		visionModel: layeredRoleKey("MINIPIBOT_VISION_MODEL", "models", "vision"),
		imageGenModel: layeredRoleKey("MINIPIBOT_IMAGEGEN_MODEL", "models", "imageGen"),
		fallbackModel: layeredRoleKey("MINIPIBOT_FALLBACK_MODEL", "models", "fallback"),
		reviewModel: layeredRoleKey("MINIPIBOT_REVIEW_MODEL", "models", "review"),
		sessionIdleTtlMs: layeredInt("MINIPIBOT_SESSION_IDLE_TTL_MS", "session", "idleTtlMs", 900000),
		turnTimeoutMs: layeredInt("MINIPIBOT_TURN_TIMEOUT_MS", "session", "turnTimeoutMs", 120000),
		codingTimeoutMs: layeredInt("MINIPIBOT_CODING_TIMEOUT_MS", "session", "codingTimeoutMs", 600000),
		codingBackend: (() => {
			const raw = envf("MINIPIBOT_CODING_BACKEND", "local");
			if (raw === "local" || raw === "wsl" || raw === "ssh") return raw;
			throw new Error(`MINIPIBOT_CODING_BACKEND must be "local", "wsl" or "ssh"（docker 后端已移除）: ${raw}`);
		})(),
		// BRD-013 R5.3：WSL 发行版（wsl 后端；缺省 = 默认发行版）。
		wslDistro: envf("MINIPIBOT_WSL_DISTRO", "").trim(),
		sandboxMode: (() => {
			const raw = envf("MINIPIBOT_SANDBOX", "auto");
			if (raw === "auto" || raw === "on" || raw === "off") return raw;
			throw new Error(`MINIPIBOT_SANDBOX must be "auto", "on" or "off": ${raw}`);
		})(),
		sandboxNet: envf("MINIPIBOT_SANDBOX_NET", "1") !== "0",
		maxActiveSessions: positiveInt("MINIPIBOT_MAX_ACTIVE_SESSIONS", 16, envf),
		queueMax: layeredInt("MINIPIBOT_QUEUE_MAX", "session", "queueMax", 8),
		sessionMaxBytes: positiveInt("MINIPIBOT_SESSION_MAX_BYTES", 2000000, envf),
		// BRD-017 R1：0 = 关闭保留期清理（保留天数上限 10 年防手滑）。
		sessionRetentionDays: layeredIntInRange("MINIPIBOT_SESSION_RETENTION_DAYS", "session", "retentionDays", 90, 0, 3650),
		// P3：compaction 触发水位（session.* 需重启；等于 SDK 缺省 16384 时 settings 不下发该键）。
		compactionReserveTokens: layeredIntInRange("MINIPIBOT_COMPACTION_RESERVE_TOKENS", "session", "compactionReserveTokens", 16384, 2048, 131072),
		// P1：codemode 编排工具（privileged/编码子会话；tools.codemode / MINIPIBOT_CODEMODE kill-switch）。
		codemodeEnabled: layeredBool("MINIPIBOT_CODEMODE", "tools", "codemode", true),
		// BRD-026 R4：编码验证成功后自动评审当前变更（review.afterCoding / MINIPIBOT_REVIEW_AFTER_CODING，计费面缺省关）。
		reviewAfterCoding: layeredBool("MINIPIBOT_REVIEW_AFTER_CODING", "review", "afterCoding", false),
		memoryCandidates: envf("MINIPIBOT_MEMORY_CANDIDATES", "0") === "1",
		memoryHistory: envf("MINIPIBOT_MEMORY_HISTORY", "0") === "1",
		memoryRouter: layeredBool("MINIPIBOT_MEMORY_ROUTER", "memory", "router", false),
		memoryRouterModel: layeredRoleKey("MINIPIBOT_MEMORY_ROUTER_MODEL", "memory", "routerModel"),
		skillReflection: layeredBool("MINIPIBOT_SKILL_REFLECTION", "reflection", "enabled", true),
		// 2026-12 提频治理：轮数节奏 10→20、复杂轮阈值 10→15；新增三道门槛（轨迹冷却/每日提案上限/skip 冷却）。
		skillReflectionTurns: layeredInt("MINIPIBOT_SKILL_REFLECTION_TURNS", "reflection", "turns", 20),
		skillReflectionToolCalls: layeredInt("MINIPIBOT_SKILL_REFLECTION_TOOL_CALLS", "reflection", "toolCalls", 15),
		skillReflectionTraceCooldownMin: layeredIntInRange("MINIPIBOT_SKILL_REFLECTION_TRACE_COOLDOWN_MIN", "reflection", "traceCooldownMin", 120, 0, 1440),
		skillReflectionDailyProposals: layeredIntInRange("MINIPIBOT_SKILL_REFLECTION_DAILY_PROPOSALS", "reflection", "dailyProposals", 2, 0, 50),
		skillReflectionSkipCooldownHours: layeredIntInRange("MINIPIBOT_SKILL_REFLECTION_SKIP_COOLDOWN_HOURS", "reflection", "skipCooldownHours", 24, 0, 720),
		// BRD-029：Shell 任务复盘（证据驱动建议分流；reflection.taskReflection / MINIPIBOT_TASK_REFLECTION，默认关）。
		taskReflection: layeredBool("MINIPIBOT_TASK_REFLECTION", "reflection", "taskReflection", false),
		execReviewer: layeredBool("MINIPIBOT_EXEC_REVIEWER", "approval", "reviewer", true),
		// BRD-006 R2：副作用模式 union（默认 ∪ config.json ∪ env，只增不减；同 DENY 类语义）。
		// 2026-12 对抗审查对账守卫发现：approval.sideEffects 曾 schema 声明可写但 loader 只读
		// env——同 P0-3 型裂缝，现并入 config.json 路径（jsonStringList）。
		execReviewerSideEffects: unionEnvList(envf, "MINIPIBOT_EXEC_REVIEWER_SIDE_EFFECTS",
			jsonStringList("approval", "sideEffects").join(",")),
		attachmentMaxMiB: Math.min(100, positiveInt("MINIPIBOT_ATTACHMENT_MAX_MIB", 100, envf)),
		attachmentMaxChars: positiveInt("MINIPIBOT_ATTACHMENT_MAX_CHARS", 200_000, envf),
		correctionLearning: envf("MINIPIBOT_CORRECTION_LEARNING", "1") === "1",
		correctionTurns: positiveInt("MINIPIBOT_CORRECTION_TURNS", 5, envf),
		commitmentTracking: envf("MINIPIBOT_COMMITMENT_TRACKING", "1") === "1",
		postmortemHour: positiveInt("MINIPIBOT_POSTMORTEM_HOUR", 4, envf),
		selfRepair: {
			enabled: layeredBool("MINIPIBOT_SELF_REPAIR", "selfRepair", "enabled", false),
			timeoutMs: layeredInt("MINIPIBOT_REPAIR_TIMEOUT_MS", "selfRepair", "timeoutMs", 1_200_000),
			bootTimeoutS: layeredIntInRange("MINIPIBOT_REPAIR_BOOT_TIMEOUT_S", "selfRepair", "bootTimeoutS", 30, 10, 300),
			reviewTtlMs: layeredInt("MINIPIBOT_REPAIR_REVIEW_TTL_MS", "selfRepair", "reviewTtlMs", 900_000),
			dailyQuota: layeredInt("MINIPIBOT_REPAIR_DAILY_QUOTA", "selfRepair", "dailyQuota", 3),
			cooldownDays: layeredInt("MINIPIBOT_REPAIR_COOLDOWN_DAYS", "selfRepair", "cooldownDays", 7),
			maxPerFingerprint: layeredInt("MINIPIBOT_REPAIR_MAX_PER_FINGERPRINT", "selfRepair", "maxPerFingerprint", 2),
			verifyTimeoutS: layeredIntInRange("MINIPIBOT_REPAIR_VERIFY_TIMEOUT_S", "selfRepair", "verifyTimeoutS", 60, 10, 600),
			strictProtectedDeny: layeredBool("MINIPIBOT_REPAIR_STRICT_PROTECTED_DENY", "selfRepair", "strictProtectedDeny", false),
			selfApplyMode: (() => {
				const raw = envKey("MINIPIBOT_REPAIR_SELF_APPLY_MODE")
					?? (typeof fromJson("selfRepair", "selfApplyMode") === "string" ? String(fromJson("selfRepair", "selfApplyMode")) : undefined)
					?? "patch-only";
				if (raw === "patch-only" || raw === "full") return raw;
				throw new Error(`MINIPIBOT_REPAIR_SELF_APPLY_MODE/selfRepair.selfApplyMode must be "patch-only" or "full": ${raw}`);
			})(),
		},
		workflowTimezone,
		logMaxBytes: Math.min(MAX_LOG_BYTES, positiveInt("MINIPIBOT_LOG_MAX_BYTES", MAX_LOG_BYTES, envf)),
		logFiles: intInRange("MINIPIBOT_LOG_FILES", 3, 1, MAX_LOG_FILES, envf),
		tmpCleanup: {
			enabled: layeredBool("MINIPIBOT_TMP_CLEANUP", "tmp", "cleanup", true),
			olderThanDays: layeredInt("MINIPIBOT_TMP_CLEANUP_DAYS", "tmp", "days", 3),
			hour: layeredIntInRange("MINIPIBOT_TMP_CLEANUP_HOUR", "tmp", "hour", 4, 0, 23),
			// BRD-018 F1 容量护栏：tmp 总量上限（MiB），0 = 关闭（默认；最后手段阀门）。
			maxTotalMiB: layeredIntInRange("MINIPIBOT_TMP_CLEANUP_MAX_MIB", "tmp", "maxTotalMiB", 0, 0, 1048576),
		},
		// [新增] delete.trash 深化装载（env > config.json > 默认；env 键 MINIPIBOT_TRASH_*）。
		// config 级非法值已被 schema 拒（OPERATOR_SCHEMA.delete + validateConfigObject 特化块，
		// 错误带 delete.trash.<key> 路径）；此处对 env 值同口径校验（env 不经 schema）。
		// 全四键需重启生效（BR-019：不进 reloadHotConfig 热键）；缺省 = off/7/0/空（BR-005/012/013/015）。
		delete: (() => {
			const trashDoc = (() => {
				const sec = configDoc["delete"];
				if (!sec || typeof sec !== "object" || Array.isArray(sec)) return undefined;
				const t = (sec as Record<string, unknown>).trash;
				return t && typeof t === "object" && !Array.isArray(t) ? (t as Record<string, unknown>) : undefined;
			})();
			const bool = (envName: string, key: string, fallback: boolean): boolean => {
				const raw = envKey(envName) ?? (typeof trashDoc?.[key] === "boolean" ? String(trashDoc![key]) : undefined) ?? String(fallback);
				return raw === "1" || raw === "true";
			};
			const intIn = (envName: string, key: string, fallback: number, min: number, max: number): number => {
				const raw = envKey(envName) ?? (typeof trashDoc?.[key] === "number" ? String(trashDoc![key]) : undefined);
				const value = Number(raw ?? String(fallback));
				if (!Number.isInteger(value) || value < min || value > max) {
					throw new Error(`${envName}/delete.trash.${key} must be an integer in [${min}, ${max}]`);
				}
				return value;
			};
			const roots = ((): string[] => {
				const raw = envKey("MINIPIBOT_TRASH_ROOTS");
				if (raw !== undefined) return splitList(raw);
				const fromConfig = trashDoc?.["roots"];
				return Array.isArray(fromConfig) && fromConfig.every((s) => typeof s === "string") ? (fromConfig as string[]) : [];
			})();
			if (roots.length > 16) throw new Error("MINIPIBOT_TRASH_ROOTS/delete.trash.roots 最多 16 项追加根");
			if (!roots.every((p) => path.isAbsolute(p) && p.length <= 4096)) {
				throw new Error("MINIPIBOT_TRASH_ROOTS/delete.trash.roots 每项必须是绝对路径且 ≤4096 字符");
			}
			return {
				trash: {
					enabled: bool("MINIPIBOT_TRASH_ENABLED", "enabled", false),
					retentionDays: intIn("MINIPIBOT_TRASH_RETENTION_DAYS", "retentionDays", 7, 0, 365),
					maxTotalMiB: intIn("MINIPIBOT_TRASH_MAX_TOTAL_MIB", "maxTotalMiB", 0, 0, 1048576),
					roots,
				},
			};
		})(),
		verify: {
			fixAttempts: layeredIntInRange("MINIPIBOT_VERIFY_FIX_ATTEMPTS", "verify", "fixAttempts", 2, 0, 5),
			checkTimeoutMs: layeredIntInRange("MINIPIBOT_VERIFY_CHECK_TIMEOUT_MS", "verify", "checkTimeoutMs", 300_000, 5000, 600_000),
			checks: (() => {
				const raw = fromJson("verify", "checks");
				if (raw === undefined) return [];
				if (!Array.isArray(raw)) throw new Error("verify.checks 必须是数组");
				return raw.map((entry, i) => {
					if (!entry || typeof entry !== "object" || Array.isArray(entry)) throw new Error(`verify.checks[${i}] 必须是对象`);
					const e = entry as Record<string, unknown>;
					if (typeof e.cmd !== "string" || !e.cmd.trim()) throw new Error(`verify.checks[${i}].cmd 必须是非空字符串`);
					if (e.id !== undefined && typeof e.id !== "string") throw new Error(`verify.checks[${i}].id 必须是字符串`);
					if (e.scope !== undefined && typeof e.scope !== "string") throw new Error(`verify.checks[${i}].scope 必须是字符串`);
					if (e.timeoutMs !== undefined && (typeof e.timeoutMs !== "number" || !Number.isSafeInteger(e.timeoutMs) || e.timeoutMs <= 0)) throw new Error(`verify.checks[${i}].timeoutMs 必须是正整数`);
					return { id: e.id as string | undefined, cmd: e.cmd, scope: e.scope as string | undefined, timeoutMs: e.timeoutMs as number | undefined };
				});
			})(),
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
		// DENY 类配置 union 语义（默认 ∪ config.json ∪ env，env/config 只增不减）：运营者以「追加」
		// 意图配置不会静默缩小默认保护（零风险原则）；空值回落默认。ALLOW 类（bashAllowlist）保持
		// replace——白名单本就是运营者自定义集。
		// BRD-013 R3：默认值 = 通用 ∪ 平台专属（tools/guard-defaults.ts 单点）；DENY 类仍走
		// unionEnvList（默认 ∪ env，env 只增不减，空值回落平台默认）。Linux 默认与改造前逐字节一致。
		// 2026-12 对抗审查 P0-3：bash.sensitivePatterns / bash.hardDeny 此前 schema 声明可写
		// （runtime-config.ts OPERATOR_SCHEMA）但 loader 从不读取——运营者安全收紧静默无效且无
		// 提示。现并入分层：默认 ∪ config.json（bash 段）∪ env。注意：DENY 类不进 60s 热加载
		// （与 approval/models 同类，改后需重启；消费侧 scriptGuards/bash 工具为启动装配快照）。
		sensitivePatterns: unionEnvList(envf, "MINIPIBOT_SENSITIVE_PATTERNS",
			[...defaultSensitive(platformId()), ...jsonStringList("bash", "sensitivePatterns")].join(",")),
		shellHardDeny: unionEnvList(envf, "MINIPIBOT_SHELL_HARD_DENY",
			[...defaultHardDeny(platformId()), ...jsonStringList("bash", "hardDeny")].join(",")),
		repoDir: path.resolve(envf("MINIPIBOT_REPO_DIR", resolveDefaultRepoDir(process.cwd()))),
		updateRef: envf("MINIPIBOT_UPDATE_REF", "main"),
		// BRD-042 R5：/update dev 依赖保留形态开关（env > .env > config.json > 默认 false；
		// 仅读本键——与 selfRepair.enabled 的并集在 sourceUpdateDeps 单点合成）。
		updatePreserveDevDependencies: layeredBool("MINIPIBOT_UPDATE_PRESERVE_DEV", "update", "preserveDevDependencies", false),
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
		// BRD-014：Smart Approve 参数（D3 pending 上限 5 / D2 挂起上限 1 / R9 出卡限流 6/min）。
		approvalPendingMax: layeredInt("MINIPIBOT_APPROVAL_PENDING_MAX", "approval", "pendingMax", 5),
		approvalWaitLimit: layeredInt("MINIPIBOT_APPROVAL_WAIT_LIMIT", "approval", "waitLimit", 1),
		approvalCardRatePerMin: layeredInt("MINIPIBOT_APPROVAL_CARD_RATE", "approval", "cardRatePerMin", 6),
		// BRD-009 R5：审批事件续跑总开关（默认开；热加载键 approval.resume——60s sweeper 重读，关唤醒不需重启）。
		approvalResume: layeredBool("MINIPIBOT_APPROVAL_RESUME", "approval", "resume", true),
		// BRD-043 R5：只读脚本确定性自动放行（缺省关；热键——审批工具装配经会话级 getter 现读）。
		approvalReadonlyAuto: layeredBool("MINIPIBOT_APPROVAL_READONLY_AUTO", "approval", "readonlyAuto", false),
		// BRD-043 R4：orca 派发预评估（缺省关；热键——orca_exec 装配经会话级 getter 现读）。
		orcaPreflight: layeredBool("MINIPIBOT_ORCA_PREFLIGHT", "orca", "preflight", false),
		bashAllowlist: layeredList("MINIPIBOT_BASH_ALLOWLIST", "bash", "allowlist",
			defaultAllowlist(platformId())), // BRD-013 R3：Linux 四条原文不变；darwin/windows 平台默认
		a2aAgents: (() => {
			const rawEnv = envf("MINIPIBOT_A2A_AGENTS", "").trim();
			if (rawEnv) return parseA2aAgents(rawEnv);
			const fromCfg = fromJson("a2a", "agents");
			if (!Array.isArray(fromCfg)) return [];
			return fromCfg.map((item) => {
				const rec = item as { name: string; baseUrl: string; tokenEnv?: string };
				const resolved = rec.tokenEnv ? envf(rec.tokenEnv, "").trim() : "";
				return {
					name: rec.name.trim(),
					baseUrl: rec.baseUrl.replace(/\/+$/, ""),
					token: resolved || undefined,
				};
			});
		})(),
		a2aServerPort: (() => {
			const rawEnv = envf("MINIPIBOT_A2A_SERVER_PORT", "").trim();
			if (rawEnv) return intInRange("MINIPIBOT_A2A_SERVER_PORT", 0, 0, 65535, envf);
			const cfgPort = fromJson("gateway", "a2aServerPort");
			return typeof cfgPort === "number" ? cfgPort : 0;
		})(),
		a2aServerBind: (() => {
			const rawEnv = envf("MINIPIBOT_A2A_SERVER_BIND", "").trim();
			if (rawEnv) return rawEnv;
			const cfgBind = fromJson("gateway", "a2aServerBind");
			return typeof cfgBind === "string" && cfgBind.trim() ? cfgBind.trim() : "127.0.0.1";
		})(),
		a2aPublicUrl: (() => {
			const raw = envf("MINIPIBOT_A2A_PUBLIC_URL", "").trim()
				|| (typeof fromJson("gateway", "a2aPublicUrl") === "string" ? String(fromJson("gateway", "a2aPublicUrl")).trim() : "");
			if (!raw) return undefined;
			if (!/^https?:\/\/\S+$/.test(raw) || raw.includes("@")) {
				throw new Error(`MINIPIBOT_A2A_PUBLIC_URL/gateway.a2aPublicUrl 必须为有效 http(s) URL 且不含 @: ${raw}`);
			}
			return raw.replace(/\/+$/, "");
		})(),
		a2aServerToken: envf("MINIPIBOT_A2A_SERVER_TOKEN", "").trim(),
		// BRD-015 Gateway 配置段（config.json gateway.* 分层；token 仅 env——schema 拒绝明文写盘）。
		gatewayToken: envf("MINIPIBOT_GATEWAY_TOKEN", "").trim(),
		gatewayMaxConcurrency: layeredIntInRange("MINIPIBOT_GATEWAY_MAX_CONCURRENCY", "gateway", "maxConcurrency", 1, 1, 4),
		gatewayRateLimit: layeredInt("MINIPIBOT_GATEWAY_RATE_LIMIT", "gateway", "rateLimit", 60),
		// BRD-021 R4：Gateway 入站单请求超时独立调参（env > config.json > 默认 10min；chat 轮超时不再承担入站预算）。
		gatewayRequestTimeoutMs: layeredInt("MINIPIBOT_GATEWAY_REQUEST_TIMEOUT_MS", "gateway", "requestTimeoutMs", 600000),
		gatewayAllowedOrigins: layeredList("MINIPIBOT_MCP_ALLOWED_ORIGINS", "gateway", "allowedOrigins", []),
		mcpServerPort: (() => {
			const rawEnv = envf("MINIPIBOT_MCP_SERVER_PORT", "").trim();
			if (rawEnv) return intInRange("MINIPIBOT_MCP_SERVER_PORT", 0, 0, 65535, envf);
			const cfgPort = fromJson("gateway", "mcpServerPort");
			return typeof cfgPort === "number" ? cfgPort : 0;
		})(),
		mcpServerBind: (() => {
			const rawEnv = envf("MINIPIBOT_MCP_SERVER_BIND", "").trim();
			if (rawEnv) return rawEnv;
			const cfgBind = fromJson("gateway", "mcpServerBind");
			return typeof cfgBind === "string" && cfgBind.trim() ? cfgBind.trim() : "127.0.0.1";
		})(),
		mcpServerToken: envf("MINIPIBOT_MCP_SERVER_TOKEN", "").trim(),
		mcpExposePrompts: layeredBool("MINIPIBOT_MCP_EXPOSE_PROMPTS", "gateway", "exposePrompts", false),
		gatewaySkills: normalizeSkillNames(layeredList("MINIPIBOT_GATEWAY_SKILLS", "gateway", "skills", [])),
		// skill 名单分层（BRD-015 R6）：协议显式名单（env > config.json）→ 全局 gatewaySkills 回落。
		a2aSkills: normalizeSkillNames(layeredList("MINIPIBOT_A2A_SKILLS", "gateway", "a2aSkills",
			layeredList("MINIPIBOT_GATEWAY_SKILLS", "gateway", "skills", []))),
		mcpSkills: normalizeSkillNames(layeredList("MINIPIBOT_MCP_SKILLS", "gateway", "mcpSkills",
			layeredList("MINIPIBOT_GATEWAY_SKILLS", "gateway", "skills", []))),
		// BRD-008：受控 MCP 并发上限（config.json mcp.maxInFlight 分层）。
		mcpMaxInFlight: layeredIntInRange("MINIPIBOT_MCP_MAX_IN_FLIGHT", "mcp", "maxInFlight", 4, 1, 8),
		claudeAllowedTools: envf("MINIPIBOT_CLAUDE_ALLOWED_TOOLS", "Bash")
			.split(",")
			.map((s) => s.trim())
			.filter(Boolean),
		claudeMaxTurns: layeredInt("MINIPIBOT_CLAUDE_MAX_TURNS", "claude", "maxTurns", 200),
		// BRD-034：执行面旋钮走 env 专用（不进 config.json——BRD-022 D5 同款理由）。
		clarifyWaitMs: intInRangeEnvOnly("MINIPIBOT_CLARIFY_WAIT_MS", 900_000, 5_000, 3_600_000),
		clarifyWaitSlots: intInRangeEnvOnly("MINIPIBOT_CLARIFY_WAIT_SLOTS", 1, 1, 8),
		clarifyMaxPerRun: intInRangeEnvOnly("MINIPIBOT_CLARIFY_MAX_PER_RUN", 6, 1, 32),
		fetchDnsServers: envf("MINIPIBOT_FETCH_DNS_SERVERS", "").split(",").map((server) => server.trim()).filter(Boolean),
		codingCli: {
			claude: envf("MINIPIBOT_CODING_CLAUDE_BIN", ""),
			agy: envf("MINIPIBOT_CODING_AGY_BIN", ""),
			codex: envf("MINIPIBOT_CODING_CODEX_BIN", ""),
		},
		acpEngines: (() => {
			const raw = fromJson("acp", "engines");
			if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
			const out: Record<string, AcpEngineConfig> = {};
			for (const [name, entry] of Object.entries(raw as Record<string, unknown>)) {
				const rec = entry as AcpEngineConfig;
				out[name] = {
					protocol: rec.protocol,
					command: rec.command.trim(),
					args: [...rec.args],
					...(rec.autoApprove !== undefined ? { autoApprove: rec.autoApprove } : {}),
					...(rec.gate !== undefined ? { gate: rec.gate } : {}),
					...(rec.envAllow?.length ? { envAllow: [...rec.envAllow] } : {}),
					...(rec.homeMode !== undefined ? { homeMode: rec.homeMode } : {}),
					...(rec.timeoutMs !== undefined ? { timeoutMs: rec.timeoutMs } : {}),
				};
			}
			return out;
		})(),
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
		// BRD-025 R6：编码任务记录保留期与每主体限额（复用每日低峰清理；记录本身 <256KiB 有界）。
		codingTasks: {
			retentionDays: layeredIntInRange("MINIPIBOT_CODING_TASK_RETENTION_DAYS", "codingTasks", "retentionDays", 30, 0, 3650),
			maxPerChat: layeredIntInRange("MINIPIBOT_CODING_TASK_MAX_PER_CHAT", "codingTasks", "maxPerChat", 10, 1, 100),
		},
		// BRD-027：编码经验学习（默认关，与记忆候选同款开关语义；记录按 项目×主体 隔离，保留期约束）。
		codingExperience: {
			enabled: layeredBool("MINIPIBOT_CODING_EXPERIENCE", "codingExperience", "enabled", false),
			retentionDays: layeredIntInRange("MINIPIBOT_CODING_EXPERIENCE_RETENTION_DAYS", "codingExperience", "retentionDays", 90, 0, 3650),
			maxPerProject: layeredIntInRange("MINIPIBOT_CODING_EXPERIENCE_MAX_PER_PROJECT", "codingExperience", "maxPerProject", 64, 1, 500),
		},
		// R07 FR-7 任务面板。
		panelMaxActiveTasks: layeredIntInRange("MINIPIBOT_PANEL_MAX_ACTIVE", "panel", "maxActiveTasks", 100, 1, 500),
		panelRetentionDays: layeredIntInRange("MINIPIBOT_PANEL_RETENTION_DAYS", "panel", "retentionDays", 30, 1, 365),
		panelDueActions: layeredBool("MINIPIBOT_PANEL_DUE_ACTIONS", "panel", "dueActions", true),
		// R07 FR-6 委派并行度。
		maxParallelSubtasks: layeredIntInRange("MINIPIBOT_MAX_PARALLEL_SUBTASKS", "agents", "maxParallelSubtasks", 2, 1, 4),
		// R06 FR-5 MCP 在途并发（server 级）。
		wecom: (() => {
			// 优先级：真实环境变量 > channels.json（$ENV 插值） > .env（启动已并入进程环境） > 默认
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
		// BRD-037：Orca 编排桥（orca.* 需重启；userDataPath/bin 供桥与 skill 的
		// env 前缀共用单一数据根口径）。
		orca: {
			bridgeEnabled: layeredBool("MINIPIBOT_ORCA_BRIDGE", "orca", "bridgeEnabled", false),
			bridgePollMs: layeredIntInRange("MINIPIBOT_ORCA_BRIDGE_POLL_MS", "orca", "bridgePollMs", 60_000, 15_000, 3_600_000),
			bridgeTerminalHandle: layeredString("MINIPIBOT_ORCA_BRIDGE_TERMINAL", "orca", "bridgeTerminalHandle"),
			bridgeNotifyChatid: layeredString("MINIPIBOT_ORCA_BRIDGE_NOTIFY", "orca", "bridgeNotifyChatid"),
			bin: layeredString("MINIPIBOT_ORCA_BIN", "orca", "bin") || "orca-ide",
			// BRD-043 R7②：在途短档轮询（跟踪表非空时生效，清空回落 bridgePollMs；需重启）。
			bridgeActivePollMs: layeredIntInRange("MINIPIBOT_ORCA_BRIDGE_ACTIVE_POLL_MS", "orca", "bridgeActivePollMs", 15_000, 5_000, 60_000),
			userDataPath: layeredString("MINIPIBOT_ORCA_USER_DATA_PATH", "orca", "userDataPath"),
		},
		// BRD-052：ease 桥（ease.* 需重启——monitor 档轮询 status 探针；事件档待 EM-084 P0）。
		ease: {
			bridgeEnabled: layeredBool("MINIPIBOT_EASE_BRIDGE", "ease", "bridgeEnabled", false),
			bridgePollMs: layeredIntInRange("MINIPIBOT_EASE_BRIDGE_POLL_MS", "ease", "bridgePollMs", 60_000, 15_000, 3_600_000),
			bridgeActivePollMs: layeredIntInRange("MINIPIBOT_EASE_BRIDGE_ACTIVE_POLL_MS", "ease", "bridgeActivePollMs", 15_000, 5_000, 60_000),
			bridgeNotifyChatid: layeredString("MINIPIBOT_EASE_BRIDGE_NOTIFY", "ease", "bridgeNotifyChatid"),
			bin: layeredString("MINIPIBOT_EASE_BIN", "ease", "bin") || "ease-cli",
		},
		// BRD-049：统一任务生命周期监控与反馈（task.* 需重启——门禁面语义，不进热键）。
		// R2 推送默认关（fail-closed opt-in）；heartbeat/stall 为 R3/R4 节奏键。
		task: {
			notifyEnabled: layeredBool("MINIPIBOT_TASK_NOTIFY_ENABLED", "task", "notifyEnabled", false),
			notifyChatid: layeredString("MINIPIBOT_TASK_NOTIFY_CHATID", "task", "notifyChatid"),
			heartbeatMinutes: layeredIntInRange("MINIPIBOT_TASK_HEARTBEAT_MINUTES", "task", "heartbeatMinutes", 2, 1, 60),
			stallMinutes: layeredIntInRange("MINIPIBOT_TASK_STALL_MINUTES", "task", "stallMinutes", 10, 1, 1440),
		},
		// BRD-054：运行时内存预算守卫（memory.* 需重启）。缺省开（纯保护性护栏）；水位按
		// systemd 建议值推导（warn = MemoryHigh 350M − 50、max = MemoryMax 450M − 50）；
		// max ≥ warn + 16（滞回带）fail-closed 拒启——护栏自相矛盾的配置活不到运行期。
		// 校验只约束启用态：guardEnabled=false = 现状逐字节一致（矛盾值原样保留不拒启）。
		memory: (() => {
			const guardEnabled = layeredBool("MINIPIBOT_MEMORY_GUARD", "memory", "guardEnabled", true);
			const warnMib = layeredIntInRange("MINIPIBOT_MEMORY_WARN_MIB", "memory", "warnMib", 300, 128, 4096);
			const maxMib = layeredIntInRange("MINIPIBOT_MEMORY_MAX_MIB", "memory", "maxMib", 400, 128, 4096);
			if (guardEnabled && maxMib < warnMib + 16) {
				throw new Error(`memory.maxMib（${maxMib}）必须 ≥ memory.warnMib（${warnMib}）+ 16（滞回带）`);
			}
			return {
				guardEnabled,
				warnMib,
				maxMib,
				shedCoding: layeredBool("MINIPIBOT_MEMORY_SHED_CODING", "memory", "shedCoding", false),
			};
		})(),
		// BRD-053：bot-swarm-dsh 出站 WSS 桥（默认关；token 仅从 env 读取）。
		swarm: (() => {
			const enabled = layeredBool("MINIPIBOT_SWARM_ENABLED", "swarm", "enabled", false);
			const url = (layeredString("MINIPIBOT_SWARM_URL", "swarm", "url") ?? "").trim();
			const botName = (layeredString("MINIPIBOT_SWARM_BOT_NAME", "swarm", "botName") ?? "").trim();
			const tokenEnv = (layeredString("MINIPIBOT_SWARM_TOKEN_ENV", "swarm", "tokenEnv") ?? "MINIPIBOT_SWARM_TOKEN").trim();
			const token = envf(tokenEnv, "").trim();
			const namespaces = layeredList("MINIPIBOT_SWARM_NAMESPACES", "swarm", "namespaces", []).map((s) => s.trim()).filter(Boolean);
			const tlsPinFile = layeredString("MINIPIBOT_SWARM_TLS_PIN_FILE", "swarm", "tlsPinFile")?.trim();
			const caFile = layeredString("MINIPIBOT_SWARM_CA_FILE", "swarm", "caFile")?.trim();
			const rawTrust = layeredString("MINIPIBOT_SWARM_TRUST_MODE", "swarm", "trustMode") ?? "solidified-only";
			if (rawTrust !== "solidified-only" && rawTrust !== "readonly-plus-solidified" && rawTrust !== "local-admin-approval" && rawTrust !== "agent-session") {
				throw new Error(`MINIPIBOT_SWARM_TRUST_MODE/swarm.trustMode 非法：${rawTrust}`);
			}
			const checkStateDirPath = (label: string, rawPath?: string): string | undefined => {
				if (!rawPath) return undefined;
				if (rawPath.includes("..")) throw new Error(`${label} 禁止路径穿越（..）：${rawPath}`);
				const resolved = path.resolve(stateDir, rawPath);
				const rel = path.relative(stateDir, resolved);
				if (rel.startsWith("..") || path.isAbsolute(rel)) {
					throw new Error(`${label} 必须位于 <stateDir> 内（禁止触碰 ~/.dsh 等全局目录）：${rawPath}`);
				}
				return resolved;
			};
			const resolvedPin = checkStateDirPath("swarm.tlsPinFile", tlsPinFile);
			const resolvedCa = checkStateDirPath("swarm.caFile", caFile);
			if (url) {
				let parsed: URL;
				try {
					parsed = new URL(url);
				} catch {
					throw new Error(`MINIPIBOT_SWARM_URL/swarm.url 不是合法 URL：${url}`);
				}
				if (parsed.protocol !== "wss:" && parsed.protocol !== "ws:") {
					throw new Error(`MINIPIBOT_SWARM_URL/swarm.url 仅支持 wss://（或 loopback ws://）：${url}`);
				}
				const isLocal = parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost" || parsed.hostname === "::1" || parsed.hostname === "[::1]";
				if (parsed.protocol === "ws:" && !isLocal) {
					throw new Error(`MINIPIBOT_SWARM_URL/swarm.url 非 loopback 禁止明文 ws://，请改用 wss://：${url}`);
				}
			}
			if (enabled) {
				if (!url) throw new Error("swarm.enabled=true 时必须配置 MINIPIBOT_SWARM_URL / swarm.url");
				if (!botName) throw new Error("swarm.enabled=true 时必须配置 MINIPIBOT_SWARM_BOT_NAME / swarm.botName");
				if (!token) throw new Error(`swarm.enabled=true 时环境变量 ${tokenEnv} 未配置`);
			}
			return {
				enabled,
				url,
				botName,
				tokenEnv,
				token,
				namespaces,
				...(resolvedPin ? { tlsPinFile: resolvedPin } : {}),
				...(resolvedCa ? { caFile: resolvedCa } : {}),
				trustMode: rawTrust,
				maxConcurrent: layeredIntInRange("MINIPIBOT_SWARM_MAX_CONCURRENT", "swarm", "maxConcurrent", 1, 1, 8),
				skills: normalizeSkillNames(layeredList("MINIPIBOT_SWARM_SKILLS", "swarm", "skills", [])),
				heartbeatMs: layeredIntInRange("MINIPIBOT_SWARM_HEARTBEAT_MS", "swarm", "heartbeatMs", 15_000, 5_000, 60_000),
				reconnectMaxMs: layeredIntInRange("MINIPIBOT_SWARM_RECONNECT_MAX_MS", "swarm", "reconnectMaxMs", 60_000, 5_000, 300_000),
			};
		})(),
	};
	return config;
}
