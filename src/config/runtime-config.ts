import fs from "node:fs";
import path from "node:path";
import { writeJsonAtomic } from "./config-files.ts";
import { isRecoveryRecord, MAX_RECOVERY_RECORDS, RECOVERY_FILE } from "../ops/recovery.ts";
import { log } from "../infra/logger.ts";
import { acquireDirectoryLock } from "../infra/directory-lock.ts";
import { platformId, restrictToOwner } from "../infra/platform.ts";
import { defaultAllowlist } from "../../tools/guard-defaults.ts";

/**
 * BRD-006 R6：`<stateDir>/config.json` —— 单一配置载体（运营配置 + 系统状态段）。
 *
 * 结构（缺省段不存在即视为空）：
 *   approval.always        ← approvals.json（/approve always 永久放行）
 *   sandbox.grants         ← sandbox-grants.json（/approve always 挂载授权）
 *   pairing.{admins,pending} ← pairings.json（配对 bootstrap）
 *   models.enabled         ← models.enabled.json（生效模型列表）
 *   reflection.state.chats ← skill-proposals.json（skill 反思/采纳状态）
 *   bash/session/tmp/limits/... 运营级参数（env > .env > config.json > 默认）
 *
 * 不合并（pi agent 私有）：models.json（SDK modelsPath 直读）、models-store.json（SDK 缓存）、.pi/。
 * 不合并（各有 setup 子命令，BRD-007 存档）：channels.json / jobs.json / hooks.json / workspaces.json / sandbox.json。
 * **BRD-010 修正**：runtime.runState（进程生命周期遥测）已退出本文件——run-state.json
 * 恢复独立载体（遥测 fail-open 与配置 fail-closed 的故障域分离；存量段由
 * migrateRunStateOut 一次性反向迁出，幂等）。
 *
 * 服务、CLI 和迁移共用配置锁。修改在锁内读取、校验并原子提交，保留其他段与未知键。
 */

/** 配置载体文件名。 */
export const CONFIG_JSON = "config.json";
/** 已迁移的旧文件（保留在盘上作回滚/审计，doctor 标注为陈旧副本）。BRD-010：run-state.json 已移出（重新成为事实源）。 */
export const LEGACY_FILES = [
	"approvals.json",
	"sandbox-grants.json",
	"pairings.json",
	"models.enabled.json",
	"skill-proposals.json",
] as const;

export function configJsonPath(stateDir: string): string {
	return path.join(stateDir, CONFIG_JSON);
}

/** 读取整个 config.json：缺失返回 {}；JSON 损坏/非对象 → 抛错（fail-closed，不静默丢配置）。 */
export function readConfigJson(stateDir: string): Record<string, unknown> {
	const file = configJsonPath(stateDir);
	let raw: string;
	try { raw = fs.readFileSync(file, "utf8"); }
	catch (err) {
		if ((err as NodeJS.ErrnoException).code === "ENOENT") return {};
		throw err;
	}
	if (!raw.trim()) return {};
	let doc: unknown;
	try { doc = JSON.parse(raw); }
	catch (err) { throw new Error(`${CONFIG_JSON} 不是有效 JSON：${(err as Error).message}（${file}）`); }
	if (!doc || typeof doc !== "object" || Array.isArray(doc)) throw new Error(`${CONFIG_JSON} 必须是对象（${file}）`);
	return doc as Record<string, unknown>;
}

function withConfigLock<T>(stateDir: string, action: () => T): T {
	fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
	// 暂存目录收敛到 tmp/：进程在暂存与 rename 之间被杀时残留物随 tmp-cleanup 回收，不散落 stateDir 根目录。
	const release = acquireDirectoryLock(path.join(stateDir, ".config-json.lock"), false, {
		stageDir: path.join(stateDir, "tmp", "lock-stage"),
	});
	if (!release) throw new Error("config.json 正在更新，请重试。");
	try { return action(); } finally { release(); }
}

function replaceConfigJson(stateDir: string, doc: Record<string, unknown>): void {
	writeJsonAtomic(configJsonPath(stateDir), doc);
	try { restrictToOwner(configJsonPath(stateDir)); } catch { /* 权限收紧失败不致命 */ }
}

/** 原子替换整份配置，供初始化和测试使用。增量写入走 updateConfigJson。 */
export function writeConfigJson(stateDir: string, doc: Record<string, unknown>): void {
	withConfigLock(stateDir, () => replaceConfigJson(stateDir, doc));
}

/** 在锁内读取最新配置。调用 save 后，回调正常返回时校验并提交；未调用 save 时只读取。 */
export function updateConfigJson<T>(
	stateDir: string,
	update: (doc: Record<string, unknown>, save: () => void) => T,
): T {
	return withConfigLock(stateDir, () => {
		const doc = readConfigJson(stateDir);
		let changed = false;
		const result = update(doc, () => { changed = true; });
		if (changed) {
			const errors = validateConfigObject(doc);
			if (errors.length) throw new Error(`config.json 校验失败：${errors.join("；")}`);
			replaceConfigJson(stateDir, doc);
		}
		return result;
	});
}

/**
 * 运行段读取（只读、容错）：段名 → 值；缺失/类型不符返回 fallback。
 * 供配对/放行/skill 提案/模型启用/崩溃遥测的读点使用。
 */
export function readRuntimeSection<T>(stateDir: string, section: string, fallback: T): T {
	try {
		const doc = readConfigJson(stateDir);
		const value = doc[section];
		return value === undefined ? fallback : (value as T);
	} catch (err) {
		log.warn("[config] 读取运行段失败，按空处理:", `${section}: ${(err as Error).message}`);
		return fallback;
	}
}

/**
 * 运行段写入：锁内按当前段计算新值，保留同文件其他段。未变化时可返回原值。
 */
export function updateRuntimeSection(stateDir: string, section: string, mutator: (current: unknown) => unknown): void {
	updateConfigJson(stateDir, (doc, save) => {
		const updated = mutator(doc[section]);
		if (updated === doc[section]) return;
		doc[section] = updated;
		save();
	});
}

/* ---------------- 一次性迁移（旧文件 → config.json / run-state 逆向迁出） ---------------- */

/** 旧配置文件的边界域类型（调用方按各文件 schema 以对象形状收窄；非对象值调用方自行拒绝）。 */
type LegacyConfigDocument = Record<string, unknown>;

function readLegacyJson(stateDir: string, name: string): LegacyConfigDocument | undefined {
	try {
		const parsed: unknown = JSON.parse(fs.readFileSync(path.join(stateDir, name), "utf8"));
		return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as LegacyConfigDocument) : undefined;
	}
	catch { return undefined; }
}

/**
 * 旧文件 → config.json 一次性导入（幂等）：仅当 config.json 对应段缺失且旧文件存在时导入；
 * 旧文件**保留不删**（回滚安全），doctor 标注「已迁移」。
 * 返回导入的段名列表（供启动日志/doctor）。
 */
export function migrateLegacyConfig(stateDir: string): string[] {
	let doc: Record<string, unknown>;
	try { doc = readConfigJson(stateDir); }
	catch (err) { throw new Error(`迁移中止：${(err as Error).message}`); }
	if (!importLegacySections(stateDir, doc).length) return [];
	const migrated = updateConfigJson(stateDir, (current, save) => {
		const sections = importLegacySections(stateDir, current);
		if (sections.length) save();
		return sections;
	});
	if (migrated.length) log.info("[config] 旧文件已迁入 config.json", { sections: migrated.join(",") });
	return migrated;
}

function importLegacySections(stateDir: string, doc: Record<string, unknown>): string[] {
	const migrated: string[] = [];
	const importIf = (section: string, name: string, extract: (raw: unknown) => unknown): void => {
		if (doc[section] !== undefined) return; // 已迁移或已手工配置
		const raw = readLegacyJson(stateDir, name);
		if (raw === undefined) return;
		const value = extract(raw);
		if (value === undefined) return;
		doc[section] = value;
		migrated.push(section);
	};
	importIf("approval", "approvals.json", (raw) => {
		const commands = (raw as { commands?: unknown })?.commands;
		return Array.isArray(commands) ? { always: commands.filter((c): c is string => typeof c === "string") } : undefined;
	});
	importIf("sandbox", "sandbox-grants.json", (raw) => {
		const grants = (raw as { grants?: unknown })?.grants;
		return Array.isArray(grants) ? { grants } : undefined;
	});
	importIf("pairing", "pairings.json", (raw) => {
		const doc2 = raw as { admins?: unknown; pending?: unknown };
		return { admins: Array.isArray(doc2?.admins) ? doc2.admins.filter((id): id is string => typeof id === "string") : [], pending: Array.isArray(doc2?.pending) ? doc2.pending : [] };
	});
	importIf("models", "models.enabled.json", (raw) => {
		const models = (raw as { models?: unknown })?.models;
		return Array.isArray(models) ? { enabled: models.filter((m): m is string => typeof m === "string") } : undefined;
	});
	importIf("reflection", "skill-proposals.json", (raw) => {
		const chats = (raw as { chats?: unknown })?.chats;
		return chats && typeof chats === "object" ? { state: chats } : undefined;
	});
	return migrated;
}

/**
 * BRD-010：run-state.json 退出 config.json —— 一次性**反向迁移**（幂等，R6 存量部署用）。
 *
 * config.json 含 runtime.runState 段时：
 * 1. `<stateDir>/run-state.json` 缺失且段内有合法 runs → 导出写回独立文件（0600 原子写、环形截断）；
 *    **双写冲突（独立文件已在）以 run-state.json 为准（D1：服务进程是遥测唯一合法写者）——只删段，不覆盖文件**；
 * 2. 从 config.json 删除 runState 键；runtime 段删后为空则整段删除（D2，不留空壳键）。
 *
 * 遥测 fail-open：config.json 损坏返回 false 不抛错（损坏本身由 loadConfig 的 fail-closed
 * 路径另行报错，迁移绝不新增拒启面）；导出/写回失败同样不阻塞启动——config 段残留无害，下次启动重试。
 * 返回是否修改了 config.json（供启动日志）。
 */
export function migrateRunStateOut(stateDir: string): boolean {
	try {
		if (!legacyRuntime(readConfigJson(stateDir))) return false;
	} catch { return false; }
	try {
		const moved = updateConfigJson(stateDir, (doc, save) => {
			const rt = legacyRuntime(doc);
			if (!rt) return false;
			exportRunState(stateDir, rt.runState);
			delete rt.runState;
			if (Object.keys(rt).length === 0) delete doc.runtime;
			save();
			return true;
		});
		if (moved) log.info("[config] runtime.runState 已迁出 config.json（BRD-010：run-state.json 恢复独立遥测文件）");
		return moved;
	} catch (err) {
		log.warn("[config] run-state 反向迁移失败（残留无害，下次重试）:", (err as Error).message);
		return false;
	}
}

function legacyRuntime(doc: Record<string, unknown>): Record<string, unknown> | undefined {
	const runtime = doc.runtime;
	if (runtime && typeof runtime === "object" && !Array.isArray(runtime) && Object.hasOwn(runtime, "runState")) {
		return runtime as Record<string, unknown>;
	}
	return undefined;
}

function exportRunState(stateDir: string, runState: unknown): void {
	const runs = (runState as { runs?: unknown } | undefined)?.runs;
	const target = path.join(stateDir, RECOVERY_FILE);
	if (Array.isArray(runs) && !fs.existsSync(target)) {
		const valid = (runs as unknown[]).filter(isRecoveryRecord).slice(-MAX_RECOVERY_RECORDS);
		if (valid.length) {
			writeJsonAtomic(target, { runs: valid });
		}
	}
}

/** doctor：哪些旧文件仍存在（迁移后为陈旧副本，可安全删除）。 */
export function staleLegacyFiles(stateDir: string): string[] {
	// config.json 存在即视为已迁移（内容可为空对象——运营者可能是先建空文件）。
	if (!fs.existsSync(configJsonPath(stateDir))) return [];
	return LEGACY_FILES.filter((name) => fs.existsSync(path.join(stateDir, name)));
}

/* ---------------- schema 校验（fail-closed，不静默忽略） ---------------- */

const POSITIVE_INT = (v: unknown): boolean => typeof v === "number" && Number.isSafeInteger(v) && v > 0;
const BOOL = (v: unknown): boolean => typeof v === "boolean";
const STR_ARRAY = (v: unknown): boolean => Array.isArray(v) && v.every((s) => typeof s === "string");
const INT_IN = (min: number, max: number) => (v: unknown): boolean =>
	typeof v === "number" && Number.isInteger(v) && v >= min && v <= max;
/** 角色化模型键（"provider/id"，与 models.enabled 条目同格式；多模型自适应切换 2026-12）。 */
const ROLE_KEY = (v: unknown): boolean => typeof v === "string" && /^[^/\s]+\/\S+$/.test(v);
const NON_EMPTY_HOST = (v: unknown): boolean => typeof v === "string" && v.trim().length > 0 && v.length <= 253 && !/\s/.test(v);
const HTTP_URL_NO_AT = (v: unknown): boolean => {
	if (typeof v !== "string" || !/^https?:\/\/\S+$/.test(v) || v.includes("@")) return false;
	try { const u = new URL(v); return (u.protocol === "http:" || u.protocol === "https:") && Boolean(u.hostname); }
	catch { return false; }
};
const A2A_AGENT_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,39}$/;
const ACP_ENGINE_NAME_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
const ENV_NAME_RE = /^[A-Z_][A-Z0-9_]{0,63}$/;
const ACP_ENGINES_MAP = (v: unknown): boolean => {
	if (!v || typeof v !== "object" || Array.isArray(v)) return false;
	for (const [name, entry] of Object.entries(v as Record<string, unknown>)) {
		if (!ACP_ENGINE_NAME_RE.test(name) || name === "pi") return false;
		if (!entry || typeof entry !== "object" || Array.isArray(entry)) return false;
		const rec = entry as Record<string, unknown>;
		if (rec.protocol !== "acp" && rec.protocol !== "codex-exec" && rec.protocol !== "cli") return false;
		if (typeof rec.command !== "string" || !rec.command.trim() || /[\r\n]/.test(rec.command)) return false;
		if (!STR_ARRAY(rec.args)) return false;
		if (rec.autoApprove !== undefined && typeof rec.autoApprove !== "boolean") return false;
		if (rec.gate !== undefined && typeof rec.gate !== "boolean") return false;
		if (rec.envAllow !== undefined && (!Array.isArray(rec.envAllow) || !rec.envAllow.every((k) => typeof k === "string" && ENV_NAME_RE.test(k)))) return false;
		if (rec.homeMode !== undefined && rec.homeMode !== "isolated" && rec.homeMode !== "inherit") return false;
		if (rec.timeoutMs !== undefined && !POSITIVE_INT(rec.timeoutMs)) return false;
	}
	return true;
};
const A2A_AGENTS_ARRAY = (v: unknown): boolean => Array.isArray(v) && v.every((item) => {
	if (!item || typeof item !== "object" || Array.isArray(item)) return false;
	const rec = item as Record<string, unknown>;
	if (typeof rec.name !== "string" || !A2A_AGENT_NAME_RE.test(rec.name)) return false;
	if (!HTTP_URL_NO_AT(rec.baseUrl)) return false;
	if (rec.tokenEnv !== undefined && (typeof rec.tokenEnv !== "string" || !ENV_NAME_RE.test(rec.tokenEnv))) return false;
	return true;
});

interface SectionSpec { [key: string]: (v: unknown) => boolean }

/**
 * 运营段 schema（config.json 中可被运营者手写的段/键）。
 * 未知键**不报错**（前向兼容；doctor 提示），已知键类型错误一律抛错（fail-closed）。
 */
/**
 * 运营段 schema（config.json 中可被运营者手写的段/键）。
 * 未知键**不报错**（前向兼容；doctor 提示），已知键类型错误一律抛错（fail-closed）。
 * 导出供 test/config/schema-loader-reconcile.test.ts 对账（2026-12 对抗审查 P0-3 守卫：
 * schema 声明的键必须有读取方——该类裂缝曾致 bash.sensitivePatterns/hardDeny 安全收紧静默无效）。
 */
export const OPERATOR_SCHEMA: Record<string, SectionSpec> = {
	approval: { mode: (v) => v === "admin" || v === "off", ttlMs: POSITIVE_INT, reviewer: BOOL, sideEffects: STR_ARRAY, always: STR_ARRAY, resume: BOOL, pendingMax: POSITIVE_INT, waitLimit: POSITIVE_INT, cardRatePerMin: POSITIVE_INT, rules: Array.isArray, // BRD-043 R5：只读脚本确定性自动放行（缺省关）。
		readonlyAuto: BOOL },
	bash: { allowlist: STR_ARRAY, sensitivePatterns: STR_ARRAY, hardDeny: STR_ARRAY },
	session: { idleTtlMs: POSITIVE_INT, turnTimeoutMs: POSITIVE_INT, codingTimeoutMs: POSITIVE_INT, queueMax: POSITIVE_INT, retentionDays: INT_IN(0, 3650), compactionReserveTokens: INT_IN(2048, 131072) },
	claude: { maxTurns: POSITIVE_INT },
	// P1：codemode 编排工具开关（privileged/编码子会话；缺省 true）。groups 由 tool-catalog
	// readGroupsFromConfig 自行消毒（off|direct|deferred 白名单），schema 不重复校验。
	tools: { codemode: BOOL },
	tmp: { cleanup: BOOL, days: POSITIVE_INT, hour: INT_IN(0, 23), maxTotalMiB: INT_IN(0, 1048576) },
	limits: { toolCallLimit: POSITIVE_INT, toolResultMaxChars: POSITIVE_INT },
	reflection: { enabled: BOOL, turns: POSITIVE_INT, toolCalls: POSITIVE_INT, traceCooldownMin: INT_IN(0, 1440), dailyProposals: INT_IN(0, 50), skipCooldownHours: INT_IN(0, 720), taskReflection: BOOL },
	review: { afterCoding: BOOL },
	selfRepair: {
		enabled: BOOL, timeoutMs: POSITIVE_INT, bootTimeoutS: INT_IN(10, 300), reviewTtlMs: POSITIVE_INT,
		dailyQuota: POSITIVE_INT, cooldownDays: POSITIVE_INT, maxPerFingerprint: POSITIVE_INT, verifyTimeoutS: INT_IN(10, 600),
		strictProtectedDeny: BOOL,
		selfApplyMode: (v) => v === "patch-only" || v === "full",
	},
	// BRD-023：编码交付验证（project_verify 命令集）。checks 结构（cmd 非空字符串等）由 loadConfig 深化校验（fail-closed）。
	verify: { fixAttempts: INT_IN(0, 5), checkTimeoutMs: INT_IN(5000, 600000), checks: Array.isArray },
	// BRD-042 R5：/update dev 依赖保留开关（缺省 false = 部署口径 --omit=dev 不变；与 selfRepair.enabled 并集生效）。
	update: { preserveDevDependencies: BOOL },
	// [新增] delete.trash 门禁面配置段：trash 对象级形状在此校验；四键逐键类型/边界/
	// 未知键拒由 validateConfigObject 的 delete 特化块给出带路径错误（delete.trash.<key>），
	// loadConfig 深化读取（env > config > 默认）。全四键需重启生效（不进 HOT_ENV）。
	delete: { trash: (v) => v !== null && typeof v === "object" && !Array.isArray(v) },
	// 角色化模型键（多模型自适应切换）：vision = 图片理解视觉模型、imageGen = 图片生成模型，
	// 值 "provider/id" 指向 pi 原生 models.json 目录里的条目；需重启生效（models.* 口径）。
	models: { enabled: STR_ARRAY, vision: ROLE_KEY, imageGen: ROLE_KEY, fallback: ROLE_KEY, review: ROLE_KEY },
	memory: {
		router: BOOL,
		routerModel: ROLE_KEY,
		// BRD-054：内存预算守卫水位（与 memory.router 同段；钳位与 loadConfig 同口径——
		// max ≥ warn+16 的跨键关系由 loadConfig fail-closed 校验，schema 只做单键钳位）。
		guardEnabled: BOOL,
		warnMib: INT_IN(128, 4096),
		maxMib: INT_IN(128, 4096),
		shedCoding: BOOL,
	},
	pairing: { admins: STR_ARRAY, pending: Array.isArray },
	sandbox: { grants: Array.isArray },
	// BRD-015：Gateway 治理与监听段（端口/绑定/对外 URL/并发/限流/暴露名单/Origin/Prompts 投影）。
	// token 不在白名单内：validateConfigJson 对 gateway 段任何 *token* 键显式报错（明文凭据禁写盘）。
	gateway: {
		a2aServerPort: INT_IN(0, 65535), a2aServerBind: NON_EMPTY_HOST, a2aPublicUrl: HTTP_URL_NO_AT,
		mcpServerPort: INT_IN(0, 65535), mcpServerBind: NON_EMPTY_HOST,
		maxConcurrency: INT_IN(1, 4), rateLimit: POSITIVE_INT, skills: STR_ARRAY,
		a2aSkills: STR_ARRAY, mcpSkills: STR_ARRAY, allowedOrigins: STR_ARRAY, exposePrompts: BOOL,
		// BRD-021 R4：入站单请求超时（默认 600000；独立于聊天轮超时）。
		requestTimeoutMs: POSITIVE_INT,
	},
	// A2A 出站远端 agent 白名单（`minipibot setup a2a` 维护；凭据仅以 tokenEnv 引用 env，拒写明文 token）。
	a2a: {
		agents: A2A_AGENTS_ARRAY,
	},
	// ACP 外部编码代理配置段（`minipibot setup acp` 维护，支持 agy / codex 等；严禁明文密钥写盘）。
	acp: {
		engines: ACP_ENGINES_MAP,
	},
	runtime: {},
	// ---- BRD-008 B 批六段（02 §5.2；fail-closed：已知键类型非法拒启）----
	// mcp.servers 结构校验单点在 loadMcpConfigForBot（src/chat/mcp-assembly.ts）——
	// 这里只校验形状级键：enabled/maxInFlight/servers 必须是对象/数组；server 级非法
	// （codemode/oauth/sse/timeout>120/非法 group）在启动装配时记入 errors 并跳过（0 连接）。
	mcp: { enabled: BOOL, maxInFlight: INT_IN(1, 8), servers: (v) => v !== null && typeof v === "object" && !Array.isArray(v),
		// C 批受控放宽开关（缺省 false = B 拒绝语义逐字保留；TC-52 回归钉）。
		sseAdapter: BOOL, oauthEntry: BOOL },
	web: {
		searchProvider: (v) => v === "none" || v === "searxng",
		searchBaseUrl: (v) => typeof v === "string" && /^https?:\/\//.test(v) && !v.includes("@"),
		searchApiKeyEnv: (v) => typeof v === "string" && v.length <= 64,
		searchMaxResults: INT_IN(1, 10),
		extractMaxUrls: INT_IN(1, 5),
	},
	jobs: { maxActive: INT_IN(1, 16), timeoutMs: INT_IN(1000, 7_200_000), ringBufferBytes: INT_IN(64 * 1024, 2 * 1024 * 1024), spillEnabled: BOOL },
	checkpoints: { enabled: BOOL, maxFiles: INT_IN(1, 100), maxTotalBytes: INT_IN(1024 * 1024, 256 * 1024 * 1024) },
	// BRD-025 R6：编码任务记录保留期（0=关）与每 chat 已结束记录限额。
	codingTasks: { retentionDays: INT_IN(0, 3650), maxPerChat: INT_IN(1, 100) },
	// BRD-027：编码经验学习开关与保留期（0=关）/每项目上限。
	codingExperience: { enabled: BOOL, retentionDays: INT_IN(0, 3650), maxPerProject: INT_IN(1, 500) },
	panel: { maxActiveTasks: INT_IN(1, 500), retentionDays: INT_IN(1, 365), dueActions: BOOL },
	agents: { maxParallelSubtasks: INT_IN(1, 4) },
	// ---- BRD-008 C 批新段（02 §5.1；fail-closed；开关缺省 false = B 缺省面逐字回归）----
	browser: {
		enabled: BOOL,
		endpoint: (v) => typeof v === "string" && /^(https?|wss?):\/\//.test(v) && !v.includes("@"),
		tokenEnv: (v) => typeof v === "string" && v.length <= 64,
		maxSessions: INT_IN(1, 4),
		sessionTimeoutMs: INT_IN(60_000, 1_800_000),
		idleTtlMs: INT_IN(60_000, 3_600_000),
		allowOrigins: STR_ARRAY,
	},
	desktop: {
		enabled: BOOL,
		endpoint: (v) => typeof v === "string" && /^(https?|wss?):\/\//.test(v) && !v.includes("@"),
		tokenEnv: (v) => typeof v === "string" && v.length <= 64,
		sessionTimeoutMs: INT_IN(60_000, 1_800_000),
		allowedWindows: STR_ARRAY,
	},
	connectors: {
		servers: (v) => v !== null && typeof v === "object" && !Array.isArray(v),
	},
	remote: {
		host: (v) => typeof v === "string" && v.length <= 253,
		port: INT_IN(1, 65535),
		user: (v) => typeof v === "string" && v.length <= 64,
		identityFileEnv: (v) => typeof v === "string" && v.length <= 64,
		authorizedDir: (v) => typeof v === "string" && v.startsWith("/") && !v.includes(".."),
		connectTimeoutMs: INT_IN(3000, 30000),
		idleTtlMs: INT_IN(60_000, 3_600_000),
	},
	media: {
		enabled: BOOL,
		provider: (v) => v === "fake" || (typeof v === "string" && /^[a-z][a-z0-9-]{0,39}$/.test(v)),
		apiKeyEnv: (v) => typeof v === "string" && v.length <= 64,
		timeoutMs: INT_IN(60_000, 1_800_000),
		maxConcurrentPerProvider: INT_IN(1, 4),
		maxCostPerActionUsd: (v) => typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 100,
		maxActionsPerDay: INT_IN(1, 1000),
		maxUploadBytes: INT_IN(1024 * 1024, 100 * 1024 * 1024),
		voiceTranscribe: BOOL,
		// 图片生成审批开关（缺省 false = 额度内免审批；true = 逐次审批卡）。
		generateApproval: BOOL,
	},
	platform: {
		reactionSupported: BOOL,
		discordEnabled: BOOL,
		discordEndpoint: (v) => typeof v === "string" && /^(https?|wss?):\/\//.test(v),
		discordTokenEnv: (v) => typeof v === "string" && v.length <= 64,
		discordAllowActions: STR_ARRAY,
		messageAgentTimeoutMs: INT_IN(5_000, 600_000),
	},
	schedule: {
		provider: (v) => v === "local" || v === "chronos",
		chronosEndpoint: (v) => typeof v === "string" && /^https?:\/\//.test(v),
		chronosTokenEnv: (v) => typeof v === "string" && v.length <= 64,
		chronosPollIntervalMs: POSITIVE_INT,
	},
	// BRD-037：Orca 编排桥（邮箱旁观轮询 → 企微推送）。默认关；句柄/数据根/CLI
	// 路径均为运营键（userDataPath 是无头 serve 的独立 profile 根，拒 ".." 穿越）。
	// BRD-043 R7② 新增 bridgeActivePollMs（在途短档轮询）/ R4 preflight（派发预评估，缺省关）。
	orca: {
		bridgeEnabled: BOOL,
		bridgePollMs: INT_IN(15_000, 3_600_000),
		bridgeTerminalHandle: (v) => typeof v === "string" && v.length > 0 && v.length <= 128,
		bridgeNotifyChatid: (v) => typeof v === "string" && v.length > 0 && v.length <= 128,
		bin: (v) => typeof v === "string" && v.length > 0 && v.length <= 256,
		bridgeActivePollMs: INT_IN(5_000, 60_000),
		preflight: BOOL,
		userDataPath: (v) => typeof v === "string" && v.length > 0 && v.length <= 1024 && !v.includes(".."),
	},
	// BRD-049：统一任务生命周期监控与反馈（task.* 需重启——门禁面语义，不进热键）。
	// R2 推送默认关（fail-closed opt-in）；heartbeat/stall 为 R3/R4 节奏键（钳位与 loadConfig 同口径）。
	task: {
		notifyEnabled: BOOL,
		notifyChatid: (v) => typeof v === "string" && v.length > 0 && v.length <= 128,
		heartbeatMinutes: INT_IN(1, 60),
		stallMinutes: INT_IN(1, 1440),
	},
	// BRD-053：bot-swarm-dsh 出站 WSS 桥（默认关；明文 token 禁入 config.json，tlsPinFile/caFile 禁穿越）。
	swarm: {
		enabled: BOOL,
		url: (v) => typeof v === "string" && /^wss?:\/\/\S+$/.test(v),
		botName: (v) => typeof v === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/.test(v),
		tokenEnv: (v) => typeof v === "string" && /^[A-Z_][A-Z0-9_]{0,63}$/.test(v),
		namespaces: STR_ARRAY,
		tlsPinFile: (v) => typeof v === "string" && v.length > 0 && v.length <= 512 && !v.includes(".."),
		caFile: (v) => typeof v === "string" && v.length > 0 && v.length <= 512 && !v.includes(".."),
		trustMode: (v) => v === "solidified-only" || v === "readonly-plus-solidified" || v === "local-admin-approval" || v === "agent-session",
		maxConcurrent: INT_IN(1, 8),
		skills: STR_ARRAY,
		heartbeatMs: INT_IN(5_000, 60_000),
		reconnectMaxMs: INT_IN(5_000, 300_000),
	},
};

/** 纯对象级运营段校验（写入前预检 + 启动 fail-closed 复用同一套 OPERATOR_SCHEMA）。 */
export function validateConfigObject(doc: Record<string, unknown>): string[] {
	const errors: string[] = [];
	for (const [section, spec] of Object.entries(OPERATOR_SCHEMA)) {
		const value = doc[section];
		if (value === undefined) continue;
		if (!value || typeof value !== "object" || Array.isArray(value)) {
			errors.push(`${section} 必须是对象`);
			continue;
		}
		for (const [key, check] of Object.entries(spec)) {
			const entry = (value as Record<string, unknown>)[key];
			if (entry === undefined) continue;
			if (!check(entry)) errors.push(`${section}.${key} 类型非法：${JSON.stringify(entry)}`);
		}
		// BRD-015 R6：Gateway token 仅允许经环境变量/$ENV 提供，明文写 config.json 显式拒（fail-closed）。
		if (section === "gateway") {
			for (const key of Object.keys(value as Record<string, unknown>)) {
				if (/token/i.test(key)) errors.push(`gateway.${key} 拒绝明文凭据：token 仅允许经环境变量（MINIPIBOT_GATEWAY_TOKEN / 协议独立 token）提供`);
			}
		}
		// A2A 出站 agents 同样严禁在 config.json 写明文 token（仅允许 tokenEnv 引用环境变量）。
		if (section === "a2a") {
			const secObj = value as Record<string, unknown>;
			for (const key of Object.keys(secObj)) {
				if (/token/i.test(key)) errors.push(`a2a.${key} 拒绝明文凭据：请使用环境变量或 agents[].tokenEnv 引用`);
			}
			if (Array.isArray(secObj.agents)) {
				secObj.agents.forEach((item, idx) => {
					if (item && typeof item === "object" && !Array.isArray(item) && "token" in (item as Record<string, unknown>)) {
						errors.push(`a2a.agents[${idx}].token 拒绝明文凭据：请使用 tokenEnv 引用环境变量`);
					}
				});
			}
		}
		// ACP 外部编码代理段同样严禁明文凭据写盘（凭据仅通过 envAllow 引用环境变量）。
		if (section === "acp") {
			const secObj = value as Record<string, unknown>;
			for (const key of Object.keys(secObj)) {
				if (/token|secret|apikey|api_key/i.test(key)) errors.push(`acp.${key} 拒绝明文凭据：请通过 envAllow 引用环境变量`);
			}
			if (secObj.engines && typeof secObj.engines === "object" && !Array.isArray(secObj.engines)) {
				for (const [name, entry] of Object.entries(secObj.engines as Record<string, unknown>)) {
					if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
					for (const k of Object.keys(entry as Record<string, unknown>)) {
						if (/token|secret|apikey|api_key/i.test(k)) {
							errors.push(`acp.engines.${name}.${k} 拒绝明文凭据：请通过 envAllow 引用环境变量`);
						}
					}
				}
			}
		}
		// BRD-053：swarm 段严禁明文 token 写盘（仅允许 tokenEnv 引用环境变量）。
		if (section === "swarm") {
			for (const key of Object.keys(value as Record<string, unknown>)) {
				if (key !== "tokenEnv" && /token|secret|apikey|api_key/i.test(key)) {
					errors.push(`swarm.${key} 拒绝明文凭据：请使用 tokenEnv 引用环境变量`);
				}
			}
		}
		// [新增] delete.trash 四键逐键校验（错误信息带 delete.trash.<key> 路径——启动即拒）。
		// 门禁载体段：trash 段内未知键**拒**（与通用「未知键不报错」前向兼容语义不同——
		// 本段影响审批执行语义，多余键 fail-closed，BR-019；BR-005 off 缺省零键产出）。
		if (section === "delete") {
			const trash = (value as Record<string, unknown>).trash;
			if (trash !== undefined) {
				if (!trash || typeof trash !== "object" || Array.isArray(trash)) {
					errors.push("delete.trash 必须是对象");
				} else {
					const rec = trash as Record<string, unknown>;
					for (const k of Object.keys(rec)) {
						if (k !== "enabled" && k !== "retentionDays" && k !== "maxTotalMiB" && k !== "roots") {
							errors.push(`delete.trash.${k} 未知键（门禁段 fail-closed：仅允许 enabled/retentionDays/maxTotalMiB/roots）`);
						}
					}
					if (rec.enabled !== undefined && typeof rec.enabled !== "boolean") {
						errors.push(`delete.trash.enabled 类型非法：必须布尔（boolean）`);
					}
					if (rec.retentionDays !== undefined && !INT_IN(0, 365)(rec.retentionDays)) {
						errors.push(`delete.trash.retentionDays 类型非法：必须整数 [0, 365]（0 = 不启用 trash 语义）`);
					}
					if (rec.maxTotalMiB !== undefined && !INT_IN(0, 1048576)(rec.maxTotalMiB)) {
						errors.push(`delete.trash.maxTotalMiB 类型非法：必须整数 [0, 1048576]（0 = 关闭容量护栏）`);
					}
					if (rec.roots !== undefined) {
						const rootsArr = Array.isArray(rec.roots) && rec.roots.every((s) => typeof s === "string") ? (rec.roots as string[]) : null;
						if (!rootsArr) {
							errors.push(`delete.trash.roots 类型非法：必须是字符串数组`);
						} else if (rootsArr.length > 16) {
							errors.push(`delete.trash.roots 类型非法：最多 16 项追加根`);
						} else if (!rootsArr.every((p) => path.isAbsolute(p) && p.length <= 4096)) {
							errors.push(`delete.trash.roots 类型非法：每项必须是绝对路径且 ≤4096 字符`);
						}
					}
				}
			}
		}
	}
	return errors;
}

/**
 * 校验 config.json 的运营段：已知段必须是对象、已知键类型必须匹配。
 * 返回错误列表（空 = 通过）；loadConfig 在启动时遇错即抛（fail-closed）。
 */
export function validateConfigJson(stateDir: string): string[] {
	let doc: Record<string, unknown>;
	try { doc = readConfigJson(stateDir); }
	catch (err) { return [(err as Error).message]; }
	return validateConfigObject(doc);
}

/** 运营段键值的边界域类型（读取方按键 schema 以 typeof/Array.isArray 收窄到具体域）。 */
export type OperatorKeyValue = string | number | boolean | readonly string[] | Record<string, unknown>;

/** 读取运营段某键（config.json 视角，供分层合并）。 */
export function operatorValue(doc: Record<string, unknown>, section: string, key: string): OperatorKeyValue | undefined {
	const sec = doc[section];
	if (!sec || typeof sec !== "object" || Array.isArray(sec)) return undefined;
	return (sec as Record<string, unknown>)[key] as OperatorKeyValue | undefined;
}

/* ---------------- 热加载（D6：bash.allowlist / tmp.* / limits.* / reflection.*） ---------------- */

/** 热加载键的 env 名映射（env 优先：显式环境变量永远赢，热加载不覆盖）。 */
const HOT_ENV: Record<string, string> = {
	"bash.allowlist": "MINIPIBOT_BASH_ALLOWLIST",
	"tmp.cleanup": "MINIPIBOT_TMP_CLEANUP",
	"tmp.days": "MINIPIBOT_TMP_CLEANUP_DAYS",
	"tmp.hour": "MINIPIBOT_TMP_CLEANUP_HOUR",
	"tmp.maxTotalMiB": "MINIPIBOT_TMP_CLEANUP_MAX_MIB",
	"limits.toolCallLimit": "MINIPIBOT_TOOL_CALL_LIMIT",
	"limits.toolResultMaxChars": "MINIPIBOT_TOOL_RESULT_MAX_CHARS",
	"reflection.enabled": "MINIPIBOT_SKILL_REFLECTION",
	"reflection.turns": "MINIPIBOT_SKILL_REFLECTION_TURNS",
	"reflection.toolCalls": "MINIPIBOT_SKILL_REFLECTION_TOOL_CALLS",
	"reflection.traceCooldownMin": "MINIPIBOT_SKILL_REFLECTION_TRACE_COOLDOWN_MIN",
	"reflection.dailyProposals": "MINIPIBOT_SKILL_REFLECTION_DAILY_PROPOSALS",
	"reflection.skipCooldownHours": "MINIPIBOT_SKILL_REFLECTION_SKIP_COOLDOWN_HOURS",
	"approval.resume": "MINIPIBOT_APPROVAL_RESUME",
	// BRD-043：只读脚本自动放行 / orca 派发预评估（读点现读语义，env 设置时不覆盖）。
	"approval.readonlyAuto": "MINIPIBOT_APPROVAL_READONLY_AUTO",
	"orca.preflight": "MINIPIBOT_ORCA_PREFLIGHT",
	// BRD-008 B：新段热键（60s sweeper + retire 重建生效；mcp 结构变更经会话 retire 重建生效——
	// 工厂列表按会话装配，无需进程重启；OBSP-6 口径写入 mcp-assembly 与 doctor 提示）。
	"web.searchMaxResults": "MINIPIBOT_WEB_SEARCH_MAX_RESULTS",
	"web.extractMaxUrls": "MINIPIBOT_WEB_EXTRACT_MAX_URLS",
	"jobs.maxActive": "MINIPIBOT_JOBS_MAX_ACTIVE",
	"jobs.timeoutMs": "MINIPIBOT_JOBS_TIMEOUT_MS",
	"jobs.ringBufferBytes": "MINIPIBOT_JOBS_RING_BYTES",
	"checkpoints.maxFiles": "MINIPIBOT_CHECKPOINT_MAX_FILES",
	"checkpoints.maxTotalBytes": "MINIPIBOT_CHECKPOINT_MAX_BYTES",
	"panel.maxActiveTasks": "MINIPIBOT_PANEL_MAX_ACTIVE",
	"panel.retentionDays": "MINIPIBOT_PANEL_RETENTION_DAYS",
	"agents.maxParallelSubtasks": "MINIPIBOT_MAX_PARALLEL_SUBTASKS",
	"mcp.maxInFlight": "MINIPIBOT_MCP_MAX_IN_FLIGHT",
};

/**
 * BRD-006 R6/D6：热加载键重点（60s sweeper 调用）。
 * 读 config.json → 对可热加载键原地更新已活的 config 对象（env 显式设置时不覆盖）。
 * 返回「有变更」的键名列表（空 = 无变更）。approval.mode / models.* / 通道凭据 / session.* 不在此列（需重启）。
 */
export function reloadHotConfig(stateDir: string, config: {
	bashAllowlist: string[];
	tmpCleanup: { enabled: boolean; olderThanDays: number; hour: number; maxTotalMiB: number };
	approvalReadonlyAuto: boolean;
	orcaPreflight: boolean;
	toolCallLimit: number;
	toolResultMaxChars: number;
	skillReflection: boolean;
	skillReflectionTurns: number;
	skillReflectionToolCalls: number;
	skillReflectionTraceCooldownMin: number;
	skillReflectionDailyProposals: number;
	skillReflectionSkipCooldownHours: number;
	approvalResume: boolean;
	webSearchMaxResults: number;
	webExtractMaxUrls: number;
	jobsMaxActive: number;
	jobsTimeoutMs: number;
	jobsRingBufferBytes: number;
	checkpointMaxFiles: number;
	checkpointMaxTotalBytes: number;
	panelMaxActiveTasks: number;
	panelRetentionDays: number;
	maxParallelSubtasks: number;
	mcpMaxInFlight: number;
}): string[] {
	let doc: Record<string, unknown>;
	try { doc = readConfigJson(stateDir); } catch (err) {
		log.warn("[config] 热加载跳过（config.json 不可读）:", (err as Error).message);
		return [];
	}
	const changed: string[] = [];
	const envSet = (key: string): boolean => {
		const name = HOT_ENV[key];
		if (!name) return false;
		const v = process.env[name];
		return v !== undefined && v !== "";
	};
	const num = (section: string, field: string): number | undefined => {
		const v = operatorValue(doc, section, field);
		return typeof v === "number" && Number.isFinite(v) ? v : undefined;
	};
	const bool = (section: string, field: string): boolean | undefined => {
		const v = operatorValue(doc, section, field);
		return typeof v === "boolean" ? v : undefined;
	};
	// bash.allowlist
	if (!envSet("bash.allowlist")) {
		const bash = doc.bash;
		const list = operatorValue(doc, "bash", "allowlist");
		const validSection = bash === undefined || (bash !== null && typeof bash === "object" && !Array.isArray(bash));
		const next = list === undefined && validSection ? defaultAllowlist(platformId()) : list;
		if (STR_ARRAY(next) && JSON.stringify(next) !== JSON.stringify(config.bashAllowlist)) {
			config.bashAllowlist = next as string[];
			changed.push("bash.allowlist");
		}
	}
	// tmp.*
	const cleanup = bool("tmp", "cleanup");
	const days = num("tmp", "days");
	const hour = num("tmp", "hour");
	const maxTotalMiB = num("tmp", "maxTotalMiB");
	if (!envSet("tmp.cleanup") && cleanup !== undefined && cleanup !== config.tmpCleanup.enabled) {
		config.tmpCleanup = { ...config.tmpCleanup, enabled: cleanup };
		changed.push("tmp.cleanup");
	}
	if (!envSet("tmp.days") && days !== undefined && days > 0 && days !== config.tmpCleanup.olderThanDays) {
		config.tmpCleanup = { ...config.tmpCleanup, olderThanDays: days };
		changed.push("tmp.days");
	}
	if (!envSet("tmp.hour") && hour !== undefined && hour >= 0 && hour <= 23 && hour !== config.tmpCleanup.hour) {
		config.tmpCleanup = { ...config.tmpCleanup, hour };
		changed.push("tmp.hour");
	}
	if (!envSet("tmp.maxTotalMiB") && maxTotalMiB !== undefined && maxTotalMiB >= 0 && maxTotalMiB <= 1048576 && maxTotalMiB !== config.tmpCleanup.maxTotalMiB) {
		config.tmpCleanup = { ...config.tmpCleanup, maxTotalMiB };
		changed.push("tmp.maxTotalMiB");
	}
	// limits.*
	const checkField = (section: string, field: string, value: unknown): boolean => {
		const validator = OPERATOR_SCHEMA[section]?.[field];
		return validator ? validator(value) : true;
	};
	const limit = num("limits", "toolCallLimit");
	if (!envSet("limits.toolCallLimit") && limit !== undefined && checkField("limits", "toolCallLimit", limit) && limit !== config.toolCallLimit) {
		config.toolCallLimit = limit;
		changed.push("limits.toolCallLimit");
	}
	const maxChars = num("limits", "toolResultMaxChars");
	if (!envSet("limits.toolResultMaxChars") && maxChars !== undefined && checkField("limits", "toolResultMaxChars", maxChars) && maxChars !== config.toolResultMaxChars) {
		config.toolResultMaxChars = maxChars;
		changed.push("limits.toolResultMaxChars");
	}
	// reflection.*
	const reflection = bool("reflection", "enabled");
	if (!envSet("reflection.enabled") && reflection !== undefined && reflection !== config.skillReflection) {
		config.skillReflection = reflection;
		changed.push("reflection.enabled");
	}
	const turns = num("reflection", "turns");
	if (!envSet("reflection.turns") && turns !== undefined && checkField("reflection", "turns", turns) && turns !== config.skillReflectionTurns) {
		config.skillReflectionTurns = turns;
		changed.push("reflection.turns");
	}
	const toolCalls = num("reflection", "toolCalls");
	if (!envSet("reflection.toolCalls") && toolCalls !== undefined && checkField("reflection", "toolCalls", toolCalls) && toolCalls !== config.skillReflectionToolCalls) {
		config.skillReflectionToolCalls = toolCalls;
		changed.push("reflection.toolCalls");
	}
	// approval.resume（BRD-009 R5：审批事件续跑总开关热加载——读点每次取值，无需 retire）
	const resume = bool("approval", "resume");
	if (!envSet("approval.resume") && resume !== undefined && resume !== config.approvalResume) {
		config.approvalResume = resume;
		changed.push("approval.resume");
	}
	// BRD-043 R5/R4：只读脚本自动放行 + orca 派发预评估（缺省关；会话工具装配经 getter 现读，
	// 与 approval.resume 同款「读点现读」语义——开关翻转即时生效，无需重启）。
	const readonlyAuto = bool("approval", "readonlyAuto");
	if (!envSet("approval.readonlyAuto") && readonlyAuto !== undefined && readonlyAuto !== config.approvalReadonlyAuto) {
		config.approvalReadonlyAuto = readonlyAuto;
		changed.push("approval.readonlyAuto");
	}
	const preflight = bool("orca", "preflight");
	if (!envSet("orca.preflight") && preflight !== undefined && preflight !== config.orcaPreflight) {
		config.orcaPreflight = preflight;
		changed.push("orca.preflight");
	}
	// BRD-008 B 热键：web.* / jobs.* / checkpoints.* / panel.* / agents.* / mcp.maxInFlight（严守 OPERATOR_SCHEMA 范围校验）。
	const hotInt = (envKey: string, section: string, field: string, current: number, mutate: (v: number) => void): void => {
		if (envSet(envKey)) return;
		const v = num(section, field);
		if (v !== undefined && checkField(section, field, v) && v !== current) {
			mutate(v);
			changed.push(`${section}.${field}`);
		}
	};
	hotInt("web.searchMaxResults", "web", "searchMaxResults", config.webSearchMaxResults, (v) => { config.webSearchMaxResults = v; });
	hotInt("web.extractMaxUrls", "web", "extractMaxUrls", config.webExtractMaxUrls, (v) => { config.webExtractMaxUrls = v; });
	hotInt("jobs.maxActive", "jobs", "maxActive", config.jobsMaxActive, (v) => { config.jobsMaxActive = v; });
	hotInt("jobs.timeoutMs", "jobs", "timeoutMs", config.jobsTimeoutMs, (v) => { config.jobsTimeoutMs = v; });
	hotInt("jobs.ringBufferBytes", "jobs", "ringBufferBytes", config.jobsRingBufferBytes, (v) => { config.jobsRingBufferBytes = v; });
	hotInt("checkpoints.maxFiles", "checkpoints", "maxFiles", config.checkpointMaxFiles, (v) => { config.checkpointMaxFiles = v; });
	hotInt("checkpoints.maxTotalBytes", "checkpoints", "maxTotalBytes", config.checkpointMaxTotalBytes, (v) => { config.checkpointMaxTotalBytes = v; });
	hotInt("panel.maxActiveTasks", "panel", "maxActiveTasks", config.panelMaxActiveTasks, (v) => { config.panelMaxActiveTasks = v; });
	hotInt("panel.retentionDays", "panel", "retentionDays", config.panelRetentionDays, (v) => { config.panelRetentionDays = v; });
	hotInt("agents.maxParallelSubtasks", "agents", "maxParallelSubtasks", config.maxParallelSubtasks, (v) => { config.maxParallelSubtasks = v; });
	hotInt("mcp.maxInFlight", "mcp", "maxInFlight", config.mcpMaxInFlight, (v) => { config.mcpMaxInFlight = v; });
	// reflection.* 提频门槛（2026-12）：轨迹冷却 / 每日提案上限 / skip 冷却（0=关闭，schema INT_IN(0,…) 放行）。
	hotInt("reflection.traceCooldownMin", "reflection", "traceCooldownMin", config.skillReflectionTraceCooldownMin, (v) => { config.skillReflectionTraceCooldownMin = v; });
	hotInt("reflection.dailyProposals", "reflection", "dailyProposals", config.skillReflectionDailyProposals, (v) => { config.skillReflectionDailyProposals = v; });
	hotInt("reflection.skipCooldownHours", "reflection", "skipCooldownHours", config.skillReflectionSkipCooldownHours, (v) => { config.skillReflectionSkipCooldownHours = v; });
	if (changed.length) log.info("[config] 热加载生效", { keys: changed.join(",") });
	return changed;
}
