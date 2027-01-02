/**
 * orca_exec 受管工具（BRD-037 根治层）：模型执行 orca-ide CLI 的唯一入口。
 *
 * 解决的三类反复失败（2026-12-20 三次同型事故）：
 * 1. **数据根**：宿主注入 ORCA_USER_DATA_PATH（模型不再背 env 前缀；bash 工具
 *    argv 直跑本来也不支持 `VAR=x cmd` 语法）。
 * 2. **句柄**：`from: "@bridge"`（缺省）→ 执行时现读 orca-bridge.json 的活句柄注入
 *    `--from`——模型永不手填句柄（截断/陈旧句柄事故的根除点）；显式句柄仅 operator
 *    边缘场景使用。
 * 3. **引号**：JSON 数组参数直接成 argv（`--spec` 长文本不再因 shell 元字符强制进
 *    脚本审批链）。
 *
 * 安全边界（反思修正：passthrough 是门禁旁路）：
 * - **只读命令**直跑（READONLY 白名单，与 bash 白名单同口径收敛）。
 * - **变更/危险命令**（worker-start、terminal send、computer、file write…）不经工具
 *   直跑：审批模式会话经 `approval` 回调提交审批卡（宿主生成完整命令行——env 前缀与
 *   引号转义都在宿主侧，批准后由既有审批执行链跑，结局经 BRD-009 回注续跑）；无审批
 *   通道 fail-closed 拒绝并给可行动指引。**敏感/硬拒先行**（子串/全词匹配命令行，
 *   不可经审批放行——与 bash 门禁同不变量）。
 * - 仅 admin/operator 会话注入；`--wait` 族阻塞 flag 拒收；输出截断。
 */
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
// BRD-044 A2：句柄失效/重建事件读取（自愈中 vs 未初始化三态）与验活周期（预计 N 秒窗口）。
import { LIVENESS_EVERY_N_TICKS, readBridgeState, readBridgeTerminalHandle, runOrcaCli } from "../src/ops/orca-bridge.ts";
import { log } from "../src/infra/logger.ts";
// BRD-044 A3：回执溢出落盘（BRD-006 R4 原语接线——超限原文落 tmp/spillover/，桩含首尾预览）。
import { spillResult } from "../src/infra/spillover.ts";
import { matchesHardDeny, matchesSensitive } from "./bash.ts";
import { channelTag, ICON } from "../src/chat/ui.ts";
import type { AppConfig } from "../src/config/config.ts";

const MAX_OUTPUT = 20_000;
/** BRD-044 A3：聊天会话续读指引（聊天内无 read 工具——尾部关键行已在桩尾部预览中；翻页续读走 --limit/--cursor）。 */
const SPILL_HINT = "续读：run-list/task-list 等分页数据可用 orca_exec 带 --limit/--cursor 续查（尾部关键行已在下方尾部预览中）；也可让用户用终端 read 该文件分页查看";
const DEFAULT_TIMEOUT_MS = 60_000;
const MIN_TIMEOUT_MS = 5_000;
const MAX_TIMEOUT_MS = 180_000;
/** 阻塞 flag 拒收清单：check --wait / ask --wait 可挂 10 分钟，超出一切工具预算。 */
const FORBIDDEN_FLAGS = new Set(["--wait"]);
/**
 * 接受 --from 的 orchestration 子命令（schema 权威集，agent-context v1.4.314 提取）：
 * 只读查询（run-list/run-show/inbox/check/worker-read 等）不接受该 flag，无差别注入会报
 * Unknown flag。
 */
const FROM_COMMANDS = new Set([
	"ask", "deny", "dispatch", "dispatch-show", "gate-create", "gate-list", "gate-resolve",
	"reply", "run-create", "run-current", "run-use", "send", "task-create", "task-list",
	"task-update", "worker-start",
]);
/**
 * 只读直跑白名单（与运营 bash 白名单的 orca 模式同口径；未列出的子命令一律走变更路径）。
 * `orchestration check` 刻意不收录：默认形态会消费邮箱（旁观口径只允许 inbox）。
 */
/**
 * 只读直跑白名单（与运营 bash 白名单的 orca 模式同口径；未列出的子命令一律走变更路径）。
 * `orchestration check` 刻意不收录：默认形态会消费邮箱（旁观口径只允许 inbox）。
 * BRD-044 A1：扩容 orchestration 之外组的纯只读子命令（worktree/repo/project/tab 首批）——
 * 全部经 `orca agent-context --json` schema 逐条核实为无副作用查询（D1 显式枚举、fail-closed
 * 语义不变：未列出的子命令仍一律走变更路径，仅清单数据扩充不新增放行通道）。
 * 维护纪律与 ORCHESTRATION_SUBS 同款：Orca 升级时按 agent-context schema 核对更新。
 */
const READONLY: string[][] = [
	["status"], ["--version"], ["--help"], ["help"], ["agent-context"],
	["repo", "list"], ["repo", "show"], ["repo", "search-refs"],
	["worktree", "list"], ["worktree", "show"], ["worktree", "current"], ["worktree", "ps"],
	["project", "list"], ["project", "setups"],
	["tab", "list"], ["tab", "show"], ["tab", "current"], ["tab", "annotations"],
	["orchestration", "inbox"], ["orchestration", "run-list"], ["orchestration", "run-show"],
	["orchestration", "task-list"], ["orchestration", "gate-list"], ["orchestration", "run-current"],
	["orchestration", "worker-list"], ["orchestration", "worker-show"], ["orchestration", "worker-read"],
	["orchestration", "brief"], ["orchestration", "dispatch-show"], ["orchestration", "request-show"],
	["terminal", "list"], ["terminal", "show"], ["terminal", "read"],
	["agent", "list"], ["agent", "installed"], ["agent", "models"],
	["bot", "asks"],
];

/** BRD-044 A1：只读白名单条目数（doctor/诊断披露用；清单数据扩充的规模可见性）。 */
export function readonlyEntryCount(): number {
	return READONLY.length;
}

/**
 * 结果组装：阈值内逐字节不变；超限经 spillResult 落盘（BRD-044 A3）——桩含首尾预览
 * （尾部行不再丢失——素材实发 worktree list 截断丢 ease-mono 尾部行）+ 截断点标注
 * （字符/行总数）+ 聊天会话续读指引。写盘失败回退纯截断（spillResult 既有 fail-open）。
 */
const result = (text: string, isError = false, opts?: { stateDir?: string; tool?: string }) => {
	if (text.length <= MAX_OUTPUT) return { content: [{ type: "text" as const, text }], isError };
	if (!opts?.stateDir) return { content: [{ type: "text" as const, text: `${text.slice(0, MAX_OUTPUT)}\n…（输出截断）` }], isError };
	const spill = spillResult({ stateDir: opts.stateDir, tool: opts.tool ?? "orca-exec", output: text, maxChars: MAX_OUTPUT, previewChars: 2_000, hint: SPILL_HINT });
	// 超阈值调用下 spill 恒有桩（落盘失败也回退纯截断桩）；防御性兜底纯截断。
	return { content: [{ type: "text" as const, text: spill?.stub ?? `${text.slice(0, MAX_OUTPUT)}\n…（输出截断）` }], isError };
};

/** 承载长文本的 flag（值可含空格/换行，位置参数判定时豁免其后的值元素）。 */
const TEXT_FLAGS = new Set([
	"--spec", "--objective", "--body", "--question", "--reason", "--comment",
	"--task-title", "--display-name", "--name", "--prompt", "--note", "--subject", "--resolution",
]);

/**
 * orchestration 子命令全集（schema v1.4.314 权威提取）——臆造子命令（如 run-remove）
 * 出卡前拦截。Orca 升级新增子命令时更新此清单（fail-closed：未知名拒绝并提示）。
 */
const ORCHESTRATION_SUBS = new Set([
	"ask", "brief", "check", "deny", "dispatch", "dispatch-show", "gate-create", "gate-list",
	"gate-resolve", "inbox", "reply", "request-show", "reset", "run-create", "run-current",
	"run-list", "run-show", "run-use", "send", "task-create", "task-list", "task-update",
	"worker-abandon", "worker-keep-open", "worker-list", "worker-read", "worker-release",
	"worker-show", "worker-start", "worker-stop",
]);

/**
 * orchestration 命令形态校验（提交审批/执行前拦截，2026-12-20 同型事故的结构性根治）：
 * ① 子命令名必须在本清单内（臆造名直接拒）；② schema 里全部参数都是 flag、无位置参数——
 * 任何「裸多词元素」（含空格/换行且不紧跟文本 flag、非 --flag=value 形态）即 spec 被当
 * 位置参数的错误形态；③ worker-start/run-create/task-create 另校验必需的载文 flag。
 */
function validateOrchestrationShape(args: string[]): string | null {
	const sub = args[1] ?? "";
	if (!ORCHESTRATION_SUBS.has(sub)) {
		return `orchestration 没有子命令 "${sub}"（有效：${[...ORCHESTRATION_SUBS].join(" ")}）——清理/重置编排状态用 reset；不确定用法先用 agent-context --json 或只读命令探查（变更类命令附 --help 会出审批卡）。`;
	}
	for (let i = 2; i < args.length; i++) {
		const tok = args[i]!;
		const prev = args[i - 1]!;
		if (TEXT_FLAGS.has(prev)) continue;
		if (/[\s\n]/.test(tok) && !tok.startsWith("--") && !tok.includes("=")) {
			return `orchestration ${sub} 不接受位置参数——长文本必须跟在文本 flag 后（如 --spec/--objective/--body <文本> 作为独立元素）。收到的裸元素: ${tok.slice(0, 80)}…`;
		}
	}
	const required: Record<string, string[][]> = {
		"worker-start": [["--task"], ["--spec"], ["--spec-file"]],
		"run-create": [["--objective"]],
		"task-create": [["--spec"], ["--spec-file"]],
	};
	const alts = required[sub];
	if (alts && !alts.some((group) => group.every((f) => args.includes(f)))) {
		return `orchestration ${sub} 缺少必需参数（${alts.map((g) => g.join(" + ")).join(" 或 ")}）——任务文本放在对应 flag 的值里，不要作位置参数。`;
	}
	return null;
}

export interface OrcaExecOptions {
	config: AppConfig;
	/** 测试注入：替换底层执行器（timeoutMs = 经钳位解析后的执行预算毫秒）。 */
	runner?: (args: string[], timeoutMs: number) => Promise<{ ok: boolean; exitCode: number | null; stdout: string; stderr: string; error?: string }>;
	/**
	 * 变更类命令的审批提交回调（宿主生成完整命令行与理由；批准后由既有审批执行链执行，
	 * 结局经 BRD-009 审批回注续跑返回会话）。缺省 = 无审批通道 → 变更类 fail-closed 拒绝。
	 */
	approval?: (commandLine: string, why: string) => Promise<string | null>;
	/** BRD-038：变更派发注记（worker-start/dispatch 出卡前调用，开启桥的发现窗口）。 */
	onMutation?: (sub: string) => void;
	/** BRD-043 R3：轻量可行性预评估（worker-start 出卡前；返回 verdict=not-viable 直接拦截）。缺省 = 不预评估。 */
	preflight?: (spec: string, agent: string | undefined) => Promise<PreflightVerdict | undefined>;
	/**
	 * BRD-043 R6：orca 派发信封命中查询（变更路径提交审批前先查——命中族的命令直接执行并审计，
	 * 信封外仍逐条出卡）。缺省 = 无信封（行为与现状一致）。
	 */
	envelopeHit?: (subcommand: string) => { goal: string; hits: number } | undefined;
}

/** BRD-043 R4：轻量可行性预评估结论（一次性无工具 LLM 判定，fail-open）。 */
export interface PreflightVerdict {
	verdict: "viable" | "not-viable" | "split-suggested";
	reason: string;
}

/** POSIX shlex 单引号转义（审批命令行展示与执行共用；宿主生成，模型永不手写）。 */
function shellQuote(arg: string): string {
	return /^[A-Za-z0-9_@%+=:,./-]+$/.test(arg) ? arg : `'${arg.replace(/'/g, "'\\''")}'`;
}

/** 桥句柄自愈窗口（秒）：验活周期 = LIVENESS_EVERY_N_TICKS 轮 × bridgePollMs（BRD-044 A2 报错指引统一）。 */
function selfHealWindowSec(config: AppConfig): number {
	const pollMs = config.orca.bridgePollMs ?? 60_000;
	return Math.max(1, Math.round((LIVENESS_EVERY_N_TICKS * pollMs) / 1000));
}

/**
 * from 解析："@bridge" → 运营者固定句柄优先、状态文件活句柄兜底；"none" → 不注入。
 * BRD-044 A2：句柄缺失时一次分辨「自愈中」vs「未初始化（从未创建）」——自愈中附预计
 * N 秒重试窗口并明示勿改配置（素材口径：bot 把句柄类报错误判为配置问题）。
 */
function resolveFrom(config: AppConfig, from: string): { ok: true; handle?: string } | { ok: false; message: string } {
	if (from === "none") return { ok: true };
	if (from === "@bridge") {
		const handle = config.orca.bridgeTerminalHandle ?? readBridgeTerminalHandle(config.stateDir);
		if (!handle) {
			const state = readBridgeState(config.stateDir);
			if (state.handleLostAt && !state.handleRebuiltAt) {
				return { ok: false, message: `桥句柄自愈中（失效于 ${state.handleLostAt.slice(0, 19).replace("T", " ")}${(state.handleFailStreak ?? 0) > 1 ? ` · 连续失败 ${state.handleFailStreak}` : ""}）：桥预计 ≤${selfHealWindowSec(config)} 秒后自动重建专属终端——勿改配置，稍候重试即可。` };
			}
			return { ok: false, message: "桥句柄未初始化（从未创建）：确认 orca.bridgeEnabled 已开且 Orca 运行时可达，桥首轮轮询自动创建（≤60s）；稍候重试。" };
		}
		return { ok: true, handle };
	}
	if (!/^[\w:-]{4,128}$/.test(from)) return { ok: false, message: `非法句柄形态（应用 "@bridge"，勿手填）: ${from.slice(0, 60)}` };
	return { ok: true, handle: from };
}

function isReadOnly(args: string[]): boolean {
	// BRD-047 F25 收紧：删除 `args.includes("--help")` 无条件放行——旧判定把「外部 orca-ide
	// 会先短路 --help」当门禁前提（不可验证，fail-open）：变更命令携带 --help 字样即绕审直跑。
	// 只读性唯一判据 = READONLY 白名单前缀匹配（按子命令 schema 校验）：只读命令附 --help
	// 仍直跑（前缀命中，放行面不扩大）；变更命令附 --help 一律走审批（拒绝面生效）。
	return READONLY.some((prefix) => prefix.length <= args.length && prefix.every((w, i) => args[i] === w));
}

/* ---------------- BRD-043 R3：派发前置校验 ---------------- */

/** agent 别名清单缓存条目（同会话 60s 有界缓存；D3 连 --model 一起校验的口径留给后续——
 * 首期按 BRD「预期行为 1」实现 --agent 比对 + 错误增强两条，model/effort 校验为可选扩展不实现）。 */
interface AgentListCache {
	names: Set<string>;
	models: Map<string, Set<string>>;
	at: number;
}

const AGENT_CACHE_TTL_MS = 60_000;
let agentCacheState: AgentListCache | undefined;

/** 测试隔离：清空 agent 清单缓存。 */
export function resetOrcaAgentCache(): void {
	agentCacheState = undefined;
}

/** 解析 args 里的 flag 值（如 --agent claude）。 */
function flagValue(args: string[], flag: string): string | undefined {
	const idx = args.indexOf(flag);
	return idx >= 0 && idx + 1 < args.length && !args[idx + 1]!.startsWith("--") ? args[idx + 1] : undefined;
}

/**
 * 只读查 agent list 并解析别名集合（fail-open：查询失败/超时/不可达返回 undefined，不阻塞派发）。
 * 结果 60s 短缓存（有界：单条缓存条目），避免每次派发多一跳。
 */
async function fetchAgentNames(run: (args: string[], timeoutMs: number) => Promise<{ ok: boolean; exitCode: number | null; stdout: string; stderr: string; error?: string }>): Promise<string[] | undefined> {
	if (agentCacheState && Date.now() - agentCacheState.at < AGENT_CACHE_TTL_MS) {
		return [...agentCacheState.names];
	}
	try {
		const res = await run(["agent", "list", "--json"], 15_000);
		if (!res.ok) return undefined;
		const doc = JSON.parse(res.stdout) as { result?: { agents?: Array<{ name?: unknown; id?: unknown; alias?: unknown }> } };
		const rows = doc?.result?.agents;
		if (!Array.isArray(rows)) return undefined;
		const names = new Set<string>();
		for (const row of rows) {
			for (const key of ["name", "id", "alias"]) {
				const v = (row as Record<string, unknown>)?.[key];
				if (typeof v === "string" && v.trim()) names.add(v.trim());
			}
		}
		if (!names.size) return undefined;
		agentCacheState = { names, models: new Map(), at: Date.now() };
		return [...names];
	} catch {
		return undefined;
	}
}

/**
 * BRD-043 R3：出卡前 --agent 预校验（不匹配直接返回错误并列出全部可用别名——零卡零副作用）。
 * 校验自身 fail-open（查询失败/不可达不阻塞派发，维持现状报错链）。
 */
async function prevalidateAgent(
	args: string[],
	run: (args2: string[], timeoutMs: number) => Promise<{ ok: boolean; exitCode: number | null; stdout: string; stderr: string; error?: string }>,
): Promise<string | null> {
	const sub = args[1] ?? "";
	// 派发族命令才校验（worker-start / dispatch）；agent launch 类不存在于 orchestration 子集，跳过。
	if (sub !== "worker-start" && sub !== "dispatch") return null;
	const agent = flagValue(args, "--agent");
	if (!agent) return null;
	const names = await fetchAgentNames(run);
	if (names === undefined) return null; // fail-open：查不到清单不拦截
	if (names.includes(agent)) return null;
	return `ERROR: --agent 值 "${agent}" 不在可用 agent 清单（${names.length} 个：${names.slice(0, 12).join("、")}${names.length > 12 ? "…" : ""}）——请改用清单内别名后重新提交。可用清单也可经只读命令 agent list 实时查询。`;
}

/**
 * BRD-043 R3：变更执行返回的错误增强（stderr 命中「未配置/unknown agent」类字样时自动补查清单）。
 * 覆盖预校验漏网路径（如 Orca 侧配置刚变）。fail-open：补查失败仅附原错误。
 */
async function enhanceAgentError(
	stderr: string,
	run: (args2: string[], timeoutMs: number) => Promise<{ ok: boolean; exitCode: number | null; stdout: string; stderr: string; error?: string }>,
): Promise<string> {
	if (!/unknown agent|agent.*not (found|configured)|未配置|no such agent/i.test(stderr)) return "";
	const names = await fetchAgentNames(run);
	if (names === undefined) return `\n提示：错误疑似 agent 别名问题；可用清单经只读命令 agent list 查询。`;
	return `\n提示：agent 别名疑似非法——当前可用别名（${names.length} 个）：${names.slice(0, 12).join("、")}${names.length > 12 ? "…" : ""}；请改用清单内别名重试。`;
}

/**
 * 陈旧句柄类错误识别：附自愈指引（BRD-044 A2 统一口径——预计 N 秒重试、勿改配置）。
 * config 缺省时回退旧文案（桥侧调用场景）；orca_exec 场景恒传 config 拿到精确窗口。
 */
function staleHandleHint(stderr: string, config?: AppConfig): string {
	if (/unknown terminal|no_active_sender_terminal|selector_not_found/i.test(stderr)) {
		return config
			? `\n提示：桥句柄可能刚失效（serve 重启/终端回收，自愈中）——预计 ≤${selfHealWindowSec(config)} 秒后重试即可拿到重建后的句柄，勿改配置。`
			: "\n提示：桥句柄可能刚失效（serve 重启/终端回收，自愈窗口 ≤5 分钟）——稍候重试即可拿到重建后的句柄。";
	}
	if (/runtime_unavailable|Could not read Orca runtime metadata/i.test(stderr)) {
		return "\n提示：Orca 运行时不可达（serve 可能未运行）——恢复口径见 orca skill「启动无头运行时」（HOME 必须为真实用户家目录）。";
	}
	if (/Unknown command:/i.test(stderr)) {
		return "\n提示：长文本（目标/正文/答复）必须跟在 --objective/--spec/--body/--question 等 flag 后，不能作位置参数；用法先用 orca-help 查询。";
	}
	// BRD-044 B2 报错增强：flag 级漏网（预检只做子命令级，Orca 侧版本刚变/配置漂移的未知 flag 走此兜底）。
	if (/Unknown flag:/i.test(stderr)) {
		return "\n提示：flag 疑似非法或过时——用 agent-context --json 或 cli.py help --search <关键词> 查该命令的完整 flags 后重试。";
	}
	return "";
}

/* ---------------- BRD-044 B2：命令存在性预检（出卡前拦臆造子命令，ORCHESTRATION_SUBS 语义推广到全组） ---------------- */

/**
 * agent-context schema 缓存条目（同会话 60s 有界；D5 建议首期仅子命令级、flag 级留后续）。
 * 结构：组 → 子命令名集合（含 dotted 形态如 tab profile.set 与别名）；另存全部首词（顶层命令/组）。
 */
interface CommandSchemaCache {
	groups: Map<string, Set<string>>;
	/** 全部命令/组首词（顶层单段命令与组名；未知首词即臆造组）。 */
	firstTokens: Set<string>;
	at: number;
}

const SCHEMA_CACHE_TTL_MS = 60_000;
let schemaCacheState: CommandSchemaCache | undefined;

/** 测试隔离：清空 schema 缓存。 */
export function resetOrcaSchemaCache(): void {
	schemaCacheState = undefined;
}

/** 解析 agent-context --json 为 组→子命令 映射（fail-open：失败/超时/形状异常返回 undefined，不阻塞派发）。 */
async function fetchCommandSchema(run: (args: string[], timeoutMs: number) => Promise<{ ok: boolean; exitCode: number | null; stdout: string; stderr: string; error?: string }>): Promise<CommandSchemaCache | undefined> {
	if (schemaCacheState && Date.now() - schemaCacheState.at < SCHEMA_CACHE_TTL_MS) return schemaCacheState;
	try {
		const res = await run(["agent-context", "--json"], 15_000);
		if (!res.ok) return undefined;
		const doc = JSON.parse(res.stdout) as { commands?: Array<{ path?: unknown; aliases?: unknown }> };
		const commands = doc?.commands;
		if (!Array.isArray(commands)) return undefined;
		const groups = new Map<string, Set<string>>();
		const firstTokens = new Set<string>();
		const addSub = (g: string, sub: string): void => {
			if (!g || !sub) return;
			let set = groups.get(g);
			if (!set) { set = new Set(); groups.set(g, set); }
			set.add(sub);
		};
		for (const c of commands) {
			const p = c?.path;
			if (!Array.isArray(p) || p.length === 0 || typeof p[0] !== "string") continue;
			firstTokens.add(p[0]);
			if (p.length > 1) addSub(p[0], p.slice(1).join("."));
			for (const a of Array.isArray(c.aliases) ? c.aliases : []) {
				if (Array.isArray(a) && a.length > 1 && typeof a[0] === "string") addSub(a[0], a.slice(1).join("."));
			}
		}
		if (!firstTokens.size) return undefined;
		schemaCacheState = { groups, firstTokens, at: Date.now() };
		return schemaCacheState;
	} catch {
		return undefined;
	}
}

/**
 * BRD-044 B2：出卡前命令存在性预检（orchestration 之外的组同样拦截臆造子命令——#112/#113
 * 两张废卡的结构性根治）。校验自身 fail-open（schema 获取失败/超时不拦截，维持现状链）。
 * 拦截形态与 ORCHESTRATION_SUBS 同款：错误 + 该组有效子命令清单，零卡零副作用。
 */
async function prevalidateCommandExists(
	args: string[],
	run: (args2: string[], timeoutMs: number) => Promise<{ ok: boolean; exitCode: number | null; stdout: string; stderr: string; error?: string }>,
): Promise<string | null> {
	if (args[0] === "orchestration") return null; // ORCHESTRATION_SUBS 已覆盖（含有效清单）
	if (args.length < 2 || args[1]!.startsWith("--")) return null; // 顶层命令 / 组级 flag（status --json）非子命令形态
	const schema = await fetchCommandSchema(run);
	if (!schema) return null; // fail-open
	if (!schema.firstTokens.has(args[0]!)) {
		return `ERROR: 未知命令/组 "${args[0]}"（schema 有效首词：${[...schema.firstTokens].slice(0, 24).sort().join("、")}${schema.firstTokens.size > 24 ? "…" : ""}）——不确定用法先 orca-help 或 agent-context --json 探查。`;
	}
	const set = schema.groups.get(args[0]!);
	if (!set || !set.size) return null; // 单段顶层命令（open/serve 等）无子命令形态
	// 子命令 = 第 1 个非 flag 元素；容忍 dotted 两段形态（tab profile set → tab profile.set）。
	// 绝不含 flag 值（rm --worktree active 的 "active" 不是子命令）。
	const first = args[1]!;
	const second = args[2] && !args[2]!.startsWith("--") ? args[2]! : "";
	const sub = set.has(first) ? first : second && set.has(`${first}.${second}`) ? `${first}.${second}` : first;
	if (set.has(sub)) return null;
	const valid = [...set].sort().join(" ");
	return `ERROR: 组 ${args[0]} 没有子命令 "${sub}"（有效：${valid.slice(0, 400)}${valid.length > 400 ? "…" : ""}）——不确定用法先用 agent-context --json 或只读命令探查（变更类命令附 --help 会出审批卡）。`;
}

/* ---------------- BRD-044 B3：worker-start 前重复派发检测（确定性零模型，fail-open） ---------------- */

/** 终态集合（workerState/dispatchStatus 任一命中即非在途；与 orca-tracker TERMINAL_OK/FAIL 同口径复制——tools 层不反向依赖 ops）。 */
const WORKER_TERMINAL = new Set([
	"succeeded", "completed", "done", "ok",
	"failed", "error", "errored", "abandoned", "stopped", "denied", "cancelled", "canceled",
]);

/** 规范化比对文本（小写 + 去空白——D6 确定性判定，零模型调用）。 */
function normalizeSpec(text: string): string {
	return (text ?? "").toLowerCase().replace(/\s+/g, " ").trim();
}

/** 相似度判定：首 80 字符互为子串（双方 ≥40 字符）或公共前缀 ≥60 字符 → 判重复。 */
function findDuplicateObjective(
	spec: string,
	candidates: Array<{ dispatchId: string; label: string }>,
): { dispatchId: string; label: string } | undefined {
	const a = normalizeSpec(spec);
	if (!a || a.length < 40) return undefined; // 文本太短不可比（--spec-file 形态无文本 → 不检测）
	for (const cand of candidates) {
		const b = normalizeSpec(cand.label);
		if (!b || b.length < 40) continue;
		if (a.includes(b.slice(0, 80)) || b.includes(a.slice(0, 80))) {
			return { dispatchId: cand.dispatchId, label: b.slice(0, 80) };
		}
		let i = 0;
		const max = Math.min(a.length, b.length);
		while (i < max && a[i] === b[i]) i += 1;
		if (i >= 60) return { dispatchId: cand.dispatchId, label: b.slice(0, 80) };
	}
	return undefined;
}

/**
 * BRD-044 B3：worker-start 出卡前重复派发检测——只读查 worker-list（在途行）→ 富化
 * task-list（worker 行的任务文本在 task-list 里，schema v1.4.320 实测 worker-list 行无
 * objective/spec）→ 比对本次 --spec 文本。相似 → 不直接出派发卡，回确认提示（模型向用户
 * 确认后重新提交走原审批链——复用既有问句形态，不新增卡型）。查询失败/无文本 fail-open 直出卡。
 * 成本有界：1 × worker-list + ≤3 run × task-list，各 15s 预算。
 */
async function detectDuplicateWorker(
	args: string[],
	run: (args2: string[], timeoutMs: number) => Promise<{ ok: boolean; exitCode: number | null; stdout: string; stderr: string; error?: string }>,
): Promise<string | null> {
	if (args[1] !== "worker-start") return null;
	const spec = flagValue(args, "--spec") ?? "";
	if (!spec.trim() || spec.length < 40) return null; // --spec-file / 短文本不检测（fail-open）
	const targetRun = flagValue(args, "--run");
	try {
		const wl = await run(["orchestration", "worker-list", "--json", "--full", "--limit", "100"], 15_000);
		if (!wl.ok) return null;
		const doc = JSON.parse(wl.stdout) as { result?: { workers?: Array<Record<string, unknown>> } };
		const workers = Array.isArray(doc?.result?.workers) ? doc.result.workers : [];
		const inflight = workers.filter((w) => {
			const s = String(w.workerState ?? w.dispatchStatus ?? "").toLowerCase();
			return s && !WORKER_TERMINAL.has(s);
		}).filter((w) => !targetRun || String(w.runId ?? "") === targetRun);
		if (!inflight.length) return null;
		// 富化在途 worker 的任务文本（task-list 绑定 run；≤3 run 有界，防止 N+1 风暴）。
		const runIds = [...new Set(inflight.map((w) => String(w.runId ?? "")).filter(Boolean))].slice(0, 3);
		const candidates: Array<{ dispatchId: string; label: string }> = [];
		for (const rid of runIds) {
			const tl = await run(["orchestration", "task-list", "--run", rid, "--json", "--full", "--brief"], 15_000);
			if (!tl.ok) continue;
			const tasks = (JSON.parse(tl.stdout) as { result?: { tasks?: Array<Record<string, unknown>> } })?.result?.tasks ?? [];
			for (const w of inflight.filter((x) => String(x.runId ?? "") === rid)) {
				const task = tasks.find((t) => String(t.id ?? "") === String(w.taskId ?? ""));
				if (!task) continue;
				for (const f of ["task_title", "title", "spec"]) {
					const v = task[f];
					if (typeof v === "string" && v.trim()) candidates.push({ dispatchId: String(w.dispatchId ?? "?"), label: v });
				}
			}
		}
		const dup = findDuplicateObjective(spec, candidates);
		if (!dup) return null;
		log.info("[orca-exec] 重复派发疑似拦截", { targetRun: targetRun ?? "", dup: dup.dispatchId.slice(0, 24), label: dup.label.slice(0, 60) });
		return `未提交审批：${targetRun ? `目标 run ${targetRun} 下` : "当前环境"}已有相似在途 worker（${dup.dispatchId} · "${dup.label}…"）。疑似重复派发——请先向用户确认是否重复派发；用户确认后重新提交同一命令（将走正常审批卡）。`;
	} catch {
		return null; // fail-open（含富化失败——不阻塞派发）
	}
}

/* ---------------- BRD-043 R2：僵死 worker 一键清理（复合宏宿主化） ---------------- */

export interface OrcaCleanupOptions {
	config: AppConfig;
	/** 测试注入：替换底层执行器。 */
	runner?: (args: string[], timeoutMs: number) => Promise<{ ok: boolean; exitCode: number | null; stdout: string; stderr: string; error?: string }>;
	/**
	 * 一张宏卡审批回调（展示将执行的完整命令序列与目标 dispatchId；返回 null = 已批准并执行完
	 * ——调用方自行返回回执；非 null = 卡文本/拒绝回执原样返回）。无审批通道 fail-closed 拒绝。
	 */
	approval?: (cardText: string, why: string) => Promise<string | null>;
}

/** 终态判定集合（与 orca-tracker TERMINAL_FAIL 同口径复制的窄集——tools 层不反向依赖 ops）。 */
const ZOMBIE_STATES = new Set(["failed", "error", "errored", "abandoned", "stopped", "denied", "cancelled", "canceled"]);

/** dispatchId 形态校验（防注入任意 flag）。 */
const DISPATCH_ID_RE = /^[\w:-]{4,128}$/;

/**
 * BRD-043 R2：僵死 worker 复合清理宏入口——检测（只读）→ 提交一张宏卡。
 *
 * 序列（D2 判据 = 仅 failed/异常态；**非 failed 态拒绝执行，防误杀在途任务**）：
 * 1. 检测：worker-show 确认目标处于失败/僵死态（只读）；
 * 2. 宏卡：approval 回调提交（managed 卡——批准后 executeManaged 调 runOrcaCleanupSteps 按序执行）；
 * 3. 清理：worker-abandon → worker-stop →（PTY 残留则）terminal close；
 * 4. 复验：worker-list 无该行，输出终态回执（已执行/失败清单 + 手工续清指引）。
 */
export async function runOrcaCleanup(
	opts: OrcaCleanupOptions,
	dispatchId: string,
): Promise<string> {
	if (!DISPATCH_ID_RE.test(dispatchId)) {
		return `ERROR: dispatchId 形态非法（应为 ctx_xxx / word 形态）: ${dispatchId.slice(0, 60)}`;
	}
	const { config } = opts;
	const run = opts.runner ?? ((args: string[], timeoutMs: number) => runOrcaCli({ bin: config.orca.bin, userDataPath: config.orca.userDataPath, timeoutMs }, args));
	// ---- ① 检测（只读）----
	const detect = await run(["orchestration", "worker-show", "--dispatch", dispatchId, "--json"], 30_000);
	if (!detect.ok) {
		return `ERROR: 检测失败（worker-show）——${detect.error ?? ((detect.stderr || detect.stdout).trim().slice(0, 160) || `exit ${detect.exitCode}`)}${staleHandleHint(detect.stderr, config)}`;
	}
	let workerState = "";
	try {
		const doc = JSON.parse(detect.stdout) as { result?: { worker?: { workerState?: unknown; state?: unknown } } };
		workerState = String(doc?.result?.worker?.workerState ?? doc?.result?.worker?.state ?? "").toLowerCase();
	} catch { /* 形态宽容：解析失败按未知态处理（fail-closed 拒绝清理） */ }
	if (!workerState || !ZOMBIE_STATES.has(workerState)) {
		return `拒绝清理：目标 worker 当前状态为 "${workerState || "未知"}"（非 failed/异常终态）——仅僵死 worker 可一键清理，防误杀在途任务。在途任务用 /orca status 观察；确需停止请单独提交 worker-stop 走常规审批。`;
	}
	// ---- ② 宏卡提交（一张卡覆盖全部序列；执行在批准后的 executeManaged/runOrcaCleanupSteps）----
	if (!opts.approval) {
		return `ERROR: 清理宏需审批通道（当前会话无）。请在审批模式的管理员会话中执行 /orca cleanup ${dispatchId}。`;
	}
	const steps = [
		`orca-ide orchestration worker-abandon --dispatch ${dispatchId}`,
		`orca-ide orchestration worker-stop --dispatch ${dispatchId}`,
		`orca-ide terminal close <handle>（PTY 残留时）`,
	];
	const cardText = [
		`僵死 worker 一键清理（目标 dispatchId ${dispatchId}，检测态 ${workerState || "未知（fail-open 按僵死处理）"}）`,
		`将按序执行：`,
		...steps.map((s, i) => `  ${i + 1}. ${s}`),
		`复验：worker-list 无该行。任一步失败停在安全态并回执已执行清单与手工续清命令。`,
	].join("\n");
	const receipt = await opts.approval(cardText, `${channelTag("orca")} 僵死 worker 复合清理宏（检测→abandon/stop/close→复验）`);
	return receipt ?? "清理宏已提交审批（批准后自动按序执行并回执结果）。";
}

/**
 * BRD-043 R2：批准后的宏执行（managed 卡 executeManaged 闭包内调用；逐条命令审计留痕）。
 * 任一步失败停在安全态（不中断已执行部分），回执明示已执行/失败清单与手工续清命令。
 */
export async function runOrcaCleanupSteps(
	opts: { config: AppConfig; runner?: OrcaCleanupOptions["runner"] },
	dispatchId: string,
): Promise<string> {
	if (!DISPATCH_ID_RE.test(dispatchId)) return `ERROR: dispatchId 形态非法。`;
	const { config } = opts;
	const run = opts.runner ?? ((args: string[], timeoutMs: number) => runOrcaCli({ bin: config.orca.bin, userDataPath: config.orca.userDataPath, timeoutMs }, args));
	const executed: string[] = [];
	const failed: string[] = [];
	const runStep = async (label: string, args: string[]): Promise<boolean> => {
		const res = await run(args, 60_000);
		const ok = res.ok;
		log.info("[orca-cleanup] 宏步骤执行", { step: label, dispatchId, ok, exitCode: res.exitCode });
		if (ok) executed.push(`${label}：成功`);
		else failed.push(`${label}：失败（${res.error ?? ((res.stderr || res.stdout).trim().slice(0, 120) || `exit ${res.exitCode}`)}）`);
		return ok;
	};
	// abandon → stop →（PTY 残留时）terminal close（abandon 失败仍试 stop：编排侧与进程侧不同语义层）。
	await runStep("worker-abandon", ["orchestration", "worker-abandon", "--dispatch", dispatchId]);
	await runStep("worker-stop", ["orchestration", "worker-stop", "--dispatch", dispatchId]);
	// terminal close：查 worker-list 残留行取终端句柄（缺失跳过——无法定位 PTY）。
	let closedPty = "";
	try {
		const wl = await run(["orchestration", "worker-list", "--json", "--full", "--limit", "100"], 30_000);
		if (wl.ok) {
			const doc = JSON.parse(wl.stdout) as { result?: { workers?: Array<{ dispatchId?: string; terminalHandle?: string }> } };
			const row = doc?.result?.workers?.find((w) => w.dispatchId === dispatchId);
			const pty = row?.terminalHandle;
			if (pty && /^[\w:-]{4,128}$/.test(pty)) {
				const closed = await runStep(`terminal close ${pty.slice(0, 20)}`, ["terminal", "close", pty]);
				if (closed) closedPty = pty;
			}
		}
	} catch { /* PTY 残留判定失败不阻塞——复验兜底 */ }
	// ---- 复验（worker-list 无该行）----
	let verified = false;
	try {
		const re = await run(["orchestration", "worker-list", "--json", "--full", "--limit", "100"], 30_000);
		if (re.ok) {
			const doc = JSON.parse(re.stdout) as { result?: { workers?: Array<{ dispatchId?: string }> } };
			verified = !doc?.result?.workers?.some((w) => w.dispatchId === dispatchId);
		}
	} catch { /* 复验失败按未验证处理 */ }
	return [
		`${verified ? ICON.ok : ICON.warn} 僵死 worker 清理${verified ? "完成（复验通过：worker-list 已无该行）" : "已执行（复验未通过——行仍在，可能需手工处理）"}`,
		`目标：${dispatchId}`,
		`执行清单：`,
		...executed.map((l) => `- ${l}`),
		...(failed.length ? [`失败清单：`, ...failed.map((l) => `- ${l}`)] : []),
		...(closedPty ? [`PTY 关闭：${closedPty.slice(0, 20)}`] : ["PTY：未定位到残留终端句柄（跳过 close）"]),
		...(verified ? [] : [`手工续清：让 bot 逐条执行 worker-abandon/worker-stop --dispatch ${dispatchId}（各走常规审批卡），必要时 worker-read 查看现场。`]),
	].join("\n");
}

export function createOrcaExecTool(opts: OrcaExecOptions): ToolDefinition {
	const { config } = opts;
	const run = opts.runner ?? ((args: string[], timeoutMs: number) => runOrcaCli({ bin: config.orca.bin, userDataPath: config.orca.userDataPath, timeoutMs }, args));
	return {
		name: "orca_exec", label: "Orca 编排 CLI",
		description: "执行 orca-ide CLI 命令（编排/终端/查询）。args 为命令词数组（如 [\"orchestration\",\"run-list\",\"--json\"]），长文本参数（--spec/--body/--question）作为单个数组元素直接传入、无需引号。orchestration 子命令自动注入 --from <桥句柄>（勿手填句柄）。只读命令（status/各 list·show·read/inbox）直接执行；变更命令（worker-start/gate-resolve/reply/terminal send 等）提交审批卡由用户批准后执行。禁止 --wait（阻塞超预算）。",
		parameters: {
			type: "object",
			properties: {
				args: { type: "array", items: { type: "string" }, minItems: 1, description: "orca-ide 命令词（含子命令与 flags），如 [\"status\",\"--json\"]" },
				from: { type: "string", description: "编排归属：\"@bridge\"（缺省，桥专属句柄）|\"none\"（不注入 --from）|显式句柄（仅 operator 边缘场景）" },
				timeoutMs: { type: "number", description: `只读命令执行预算毫秒（${MIN_TIMEOUT_MS}..${MAX_TIMEOUT_MS}，缺省 ${DEFAULT_TIMEOUT_MS}）` },
			},
			required: ["args"],
		},
		promptGuidelines: [
			"执行 orca-ide 命令一律用本工具，不要经 bash 拼 orca-ide 命令行（env 前缀/句柄/引号都已由宿主处理）。",
			"适用边界：[orca] 适用于后台异步、隔离 worktree、独立分支、多任务并行；当前工作区小改请优先 pi_code_agent（[local:pi]）。用户只说「用 claude 改代码」未指定通道时，先给推荐项并附 2 选 1 短问（1 [local:claude] vs 2 [orca]），勿静默二选一。",
			"【状态先查纪律】回答任何 orca 任务状态问题（还在跑吗/完成了吗/进展如何）前，必须先查实时数据（或 worker-list/task-list，二选一），禁止凭会话记忆或既往答复作答——会话记忆可能比实际状态旧；查到什么答什么。",
			"长文本（任务目标/正文/答复）必须跟在对应 flag 后作为独立元素传入：--objective/--spec/--body/--question——不要作位置参数（会报 Unknown command: orchestration run-create <正文>）。",
			"查询命令细节用 agent-context --json（只读白名单命令可附 --help 直跑；变更类命令附 --help 会出审批卡）；只读查询直接执行；变更命令会出审批卡——先想清楚最小必要动作再提交。",
			"【提交审批卡前必先核实命令与 flag】任何变更命令出卡前，先用 agent-context --json 或 cli.py help --search 核实组+子命令与 flag 真实存在——臆造名/过期 flag 会废掉一张卡和一轮等待（宿主已做子命令级拦截，flag 级靠这条纪律兜底）。",
			"【有界等待纪律】等待任务结果一律用有界模板（窗口 ≤96s + 循环内每 ~15s 心跳输出已等待时长与最新状态，到期未达终态即退出并报告当前状态与续查指引——模板见 orca skill「有界等待」节）；勿自写无界轮询脚本（run_shell_script 执行预算 120s，超时即被强杀）。",
			"勿用 --wait 等待答复或完成：澄清与完成通知由宿主桥推送；worker-start/dispatch 派出后宿主桥自动跟进任务进展并推送（终态即停），需要即时状态可用只读 worker-list/task-list 或 skill 的 scripts/orca-tasks。",
			// 「输出只给摘要」由 SHELL_OUTPUT_REPORT_RULE 承载（orca_exec 仅注入带工具的聊天会话，恒同屏），
			// 此处不重复陈述（BRD-049 纪律同源，避免同一规则在上下文里出现两次）。
		],
		async execute(_id: string, input: unknown) {
			const params = input as { args?: unknown; from?: unknown; timeoutMs?: unknown };
			if (!Array.isArray(params?.args) || params.args.length === 0 || !params.args.every((a) => typeof a === "string" && a.length > 0)) {
				return result("ERROR: args 必须是非空字符串数组（命令词逐个元素，长文本作为一个元素整体传入）", true);
			}
			const args = params.args as string[];
			if (args.some((a) => FORBIDDEN_FLAGS.has(a))) {
				return result("ERROR: 拒绝 --wait（可阻塞至 10 分钟，超出工具预算）。等待由宿主桥承担；需要结果时轮询 run-list/worker-read/inbox。", true);
			}
			// 体量护栏：命令行总长 ≤16KiB（与 run_shell_script 脚本上限同口径——审批 pending 持久化的有界性）。
			if (args.join(" ").length > 16 * 1024) {
				return result("ERROR: args 总长超 16KiB 上限（审批载体有界性）；超长任务文本请落盘后用 --spec-file <path> 引用", true);
			}
			const from = typeof params.from === "string" && params.from ? params.from : "@bridge";
			// 形态校验先于一切（含审批提交）：位置参数事故在出卡前拦截。
			if (args[0] === "orchestration") {
				const shapeError = validateOrchestrationShape(args);
				if (shapeError) return result(`ERROR: ${shapeError}`, true);
			}
			// --from 注入口径：仅 schema 声明接受 --from 的 orchestration 子命令、未显式给出时注入。
			// 句柄惰性解析——status/terminal/run-list 等查询不依赖桥句柄，未初始化不应阻塞。
			let finalArgs = args;
			if (args[0] === "orchestration" && FROM_COMMANDS.has(args[1] ?? "") && !args.includes("--from") && from !== "none") {
				const resolved = resolveFrom(config, from);
				if (!resolved.ok) return result(`ERROR: ${resolved.message}`, true);
				if (resolved.handle) finalArgs = [...args, "--from", resolved.handle];
			}
			const commandLine = ["orca-ide", ...finalArgs].map(shellQuote).join(" ");
			// 安全先行（不可经审批放行）：敏感目标子串 + 硬拒全词，与 bash 门禁同一套清单。
			// 扫描口径用「未加引号的 argv join」——shellQuote 把多词参数并成单个带引词会破坏
			// 硬拒整词/basename 匹配（'run dd' → 词 "dd'" 逃逸）；引号仅用于展示与审批执行行。
			const scanLine = ["orca-ide", ...finalArgs].join(" ");
			if (matchesSensitive(scanLine, config.sensitivePatterns) || matchesHardDeny(scanLine, config.shellHardDeny)) {
				return result(`ERROR: 命令命中敏感目标/硬拒清单，拒绝执行（不可经审批放行）: ${scanLine.slice(0, 200)}`, true);
			}
			// 变更类命令：不直跑——审批模式提交审批卡（宿主已注入 env 前缀与句柄，批准后由审批执行链执行，
			// 结局经审批回注续跑返回本会话）；无审批通道 fail-closed。
			if (!isReadOnly(finalArgs)) {
				if (!opts.approval) {
					return result(`ERROR: 变更类命令需审批通道（当前会话无）：${commandLine.slice(0, 200)}\n改用 run_shell_script 提交，或在审批模式的管理员会话中使用本工具。`, true);
				}
				const sub = args[0] === "orchestration" ? (args[1] ?? "") : "";
				const isDispatch = sub === "worker-start" || sub === "dispatch";
				// BRD-044 B2：出卡前命令存在性预检（orchestration 外组的臆造子命令零卡拦截——
				// #112/#113 两张废卡；schema 缓存 60s，fail-open 不阻塞）。
				const existsError = await prevalidateCommandExists(args, run);
				if (existsError) return result(existsError, true);
				// BRD-044 B3：worker-start 出卡前重复派发检测（相似在途 worker 先确认不静默双开；
				// 确定性零模型比对，查询失败 fail-open）。
				if (sub === "worker-start") {
					const dupError = await detectDuplicateWorker(args, run);
					if (dupError) return result(dupError, true);
				}
				// BRD-043 R3：出卡前 --agent 预校验（错误别名零卡零副作用拦截；fail-open 不阻塞）。
				if (isDispatch) {
					const agentError = await prevalidateAgent(args, run);
					if (agentError) return result(agentError, true);
				}
				// BRD-043 R4：worker-start 派发前轻量可行性预评估（缺省关 config.orca.preflight；
				// 不可行 verdict 直接把结论回给用户——0 卡 0 worker；split-suggested 附进审批卡 why；fail-open 走现状派发）。
				let splitHint = "";
				if (isDispatch && sub === "worker-start" && opts.preflight) {
					const spec = flagValue(args, "--spec") ?? (flagValue(args, "--spec-file") ?? "");
					try {
						const verdict = await opts.preflight(spec, flagValue(args, "--agent"));
						if (verdict?.verdict === "not-viable") {
							log.info("[orca-exec] preflight 拦截派发", { agent: flagValue(args, "--agent") ?? "", reason: verdict.reason.slice(0, 120) });
							return result(`预评估结论：不建议派发 worker（任务可行性存疑）。\n理由：${verdict.reason.slice(0, 600)}\n如确需强派，请用户明确说明「强制派发」后重新提交（本判定不阻断用户显式意愿）。`);
						}
						if (verdict?.verdict === "split-suggested" && verdict.reason) {
							splitHint = ` · 预评估建议拆分：${verdict.reason.slice(0, 120)}`;
						}
					} catch (err) {
						log.warn("[orca-exec] preflight 失败（fail-open 走现状派发）:", (err as Error).message);
					}
				}
				// BRD-038/041：任务型派发注记——出卡前开启桥的发现窗口（await 审批前注记：request 返回
				// 收据无法区分批准/拒绝；30min 窗口覆盖常规批准延迟，隔夜批准为已知边界）。
				if (opts.onMutation && isDispatch) opts.onMutation(sub);
				// BRD-043 R6：orca 派发信封命中——批准的计划内派发/答复直接执行（审计在信封命中处计数；
				// 高危族/信封外仍走逐条审批卡）。
				if (sub && opts.envelopeHit?.(sub)) {
					const res = await run(finalArgs, DEFAULT_TIMEOUT_MS);
					log.info("[orca-exec] 信封放行执行", { sub, cmd: finalArgs.join(" ").slice(0, 200), exitCode: res.error ? "spawn-error" : res.exitCode });
					if (res.error) return result(`ERROR: ${res.error}${staleHandleHint(res.error, config)}`, true);
					const stdout = res.stdout.trim();
					const parts: string[] = [];
					if (stdout) {
						// BRD-044 A3：JSON 规整缩进（阈值内逐字节不变）；超限先 compact 重试降膨胀。
						try {
							const parsed = JSON.parse(stdout) as unknown;
							let pretty = JSON.stringify(parsed, null, 1);
							if (pretty.length > MAX_OUTPUT) pretty = JSON.stringify(parsed);
							parts.push(pretty);
						} catch {
							parts.push(stdout);
						}
					}
					if (res.exitCode !== 0) {
						const errTail = res.stderr.trim().split("\n").slice(-5).join("\n");
						const agentHint = await enhanceAgentError(res.stderr, run);
						parts.push(`\n[exit ${res.exitCode}]${errTail ? `\n${errTail}` : ""}${agentHint}${staleHandleHint(res.stderr, config)}`);
						return result(parts.join("\n") || `ERROR: exit ${res.exitCode} 无输出`, true, { stateDir: config.stateDir, tool: "orca-exec" });
					}
					return result(parts.join("\n") || "(无输出)", false, { stateDir: config.stateDir, tool: "orca-exec" });
				}
				// BRD-041 R4：派发前桥健康预检——桥未启用或缺推送目标时显式告警（不静默丢澄清）。
				const bridgeWarn = isDispatch && (!config.orca.bridgeEnabled || !(config.orca.bridgeNotifyChatid || config.wecom.notifyChatid))
					? `\n${ICON.warn} 提示：企微澄清推送桥未启用或缺少通知目标，任务澄清将不会自动推送 WeCom，需手工查询 inbox。`
					: "";
				const why = `${channelTag("orca")} orca_exec 变更命令（数据根与编排句柄已由宿主注入）${splitHint}${bridgeWarn ? ` · ${ICON.warn} 推送桥未就绪` : ""}`;
				const full = config.orca.userDataPath
					? `env ORCA_USER_DATA_PATH=${shellQuote(config.orca.userDataPath)} ${commandLine}`
					: commandLine;
				try {
					const receipt = await opts.approval(full, why);
					log.info("[orca-exec] 审批已提交", { mode: "approval", cmd: full.slice(0, 200), receipt: receipt?.slice(0, 120) ?? "" });
					return result(`已提交审批（变更命令不直跑，批准后由宿主执行并回注结果）：\n${full.slice(0, 500)}\n${receipt?.slice(0, 200) ?? ""}${bridgeWarn}`);
				} catch (err) {
					log.warn("[orca-exec] 审批提交失败", { cmd: full.slice(0, 200), error: (err as Error).message });
					return result(`ERROR: 审批提交失败: ${(err as Error).message}`, true);
				}
			}
			// timeoutMs 接线：有限数字钳位到 [MIN, MAX]（越界贴边），非法（非数字/NaN）回退缺省。
			const timeoutMs = typeof params.timeoutMs === "number" && Number.isFinite(params.timeoutMs)
				? Math.min(MAX_TIMEOUT_MS, Math.max(MIN_TIMEOUT_MS, Math.floor(params.timeoutMs)))
				: DEFAULT_TIMEOUT_MS;
			const res = await run(finalArgs, timeoutMs);
			log.info("[orca-exec] 只读执行", { cmd: finalArgs.join(" ").slice(0, 200), exitCode: res.error ? "spawn-error" : res.exitCode });
			if (res.error) return result(`ERROR: ${res.error}${staleHandleHint(res.error, config)}`, true);
			const parts: string[] = [];
			const stdout = res.stdout.trim();
			if (stdout) {
				// BRD-044 A3：JSON 规整缩进（阈值内逐字节不变）；超限先 compact 重试降膨胀
				// （缩进使体积膨胀约 2–3×、20K 上限提前命中——compact 常可回内联）。
				try {
					const parsed = JSON.parse(stdout) as unknown;
					let pretty = JSON.stringify(parsed, null, 1);
					if (pretty.length > MAX_OUTPUT) pretty = JSON.stringify(parsed);
					parts.push(pretty);
				} catch {
					parts.push(stdout);
				}
			}
			if (res.exitCode !== 0) {
				const errTail = res.stderr.trim().split("\n").slice(-5).join("\n");
				// BRD-043 R3：错误增强——stderr 命中 agent 别名类错误时自动补查可用清单（覆盖预校验漏网路径）。
				const agentHint = await enhanceAgentError(res.stderr, run).catch(() => "");
				parts.push(`\n[exit ${res.exitCode}]${errTail ? `\n${errTail}` : ""}${staleHandleHint(res.stderr, config)}${agentHint}`);
				return result(parts.join("\n") || `ERROR: exit ${res.exitCode} 无输出`, true, { stateDir: config.stateDir, tool: "orca-exec" });
			}
			return result(parts.join("\n") || "(无输出)", false, { stateDir: config.stateDir, tool: "orca-exec" });
		},
	} as unknown as ToolDefinition;
}
