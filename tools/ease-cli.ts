/**
 * ease_exec 受管工具（BRD-052 R6）：模型执行 ease-cli 的唯一入口（orca_exec 同款范式）。
 *
 * 解决的面（对应 BRD-052 RC7 与固化入口边界）：
 * 1. **桥侧单点**：只读查询直跑（READONLY 白名单 = skills/ease SKILL.md 固化派发表同口径
 *    ——命令词钉死、值位开放），模型不再经 run_shell_script 拼 ease-cli 命令行；
 * 2. **引号/长文本**：JSON 数组参数直接成 argv（--content 等长文本免引号转义进脚本审批链）；
 * 3. **跟踪注记**：`task create` 派发出卡前注记（桥 30min 发现窗口内经 session list 差分
 *    注册跟踪）；`session send/answer --session-id <id>` 直接登记跟踪该会话。
 *
 * 安全边界（orca_exec 同不变量）：
 * - **敏感/硬拒先行**（子串/全词匹配命令行，不可经审批放行——与 bash 门禁同一套清单）；
 * - **变更命令**（task create/answer/pause/resume/cancel/retry、session send/answer、
 *   chat 变更、issue create、init、/login 等）不经工具直跑：审批模式会话经 approval 回调
 *   提交审批卡（宿主生成完整命令行，批准后由既有审批执行链执行，结局回注续跑）；无审批
 *   通道 fail-closed 拒绝并给可行动指引；
 * - 仅 admin/operator 会话注入；16KiB 体量护栏；`task watch --timeout` ≤96（有界等待纪律）。
 */
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { runEaseCli } from "../src/ops/ease-bridge.ts";
import { log } from "../src/infra/logger.ts";
import { spillResult } from "../src/infra/spillover.ts";
import { matchesHardDeny, matchesSensitive } from "./bash.ts";
import { channelTag, ICON } from "../src/chat/ui.ts";
import type { AppConfig } from "../src/config/config.ts";

const MAX_OUTPUT = 20_000;
const SPILL_HINT = "续读：session messages / task messages 支持 --limit 分页，可用 ease_exec 带更大 --limit 续查（尾部关键行已在下方尾部预览中）";
const DEFAULT_TIMEOUT_MS = 60_000;
const MIN_TIMEOUT_MS = 5_000;
const MAX_TIMEOUT_MS = 180_000;
/** 有界等待纪律上限：task watch 窗口 ≤96s（与 orca skill 有界等待模板同数值）。 */
const MAX_WATCH_TIMEOUT_S = 96;

/**
 * 只读直跑白名单（skills/ease SKILL.md「任务查询/命令参考」只读面同口径；未列出的
 * 子命令一律走变更路径）。维护纪律：ease-cli 升级时按 agent-context schema 核对更新
 * （BRD-052 R10——版本协商落地前为手动重钉窗口）。
 * `session find`/`dpms` 携带位置参数（编号/系统名）——白名单按前缀匹配，值位开放。
 */
const READONLY: string[][] = [
	["status"], ["whoami"], ["agent-context"], ["help"], ["-V"], ["--help"], ["-h"], ["version"],
	["session", "list"], ["session", "get"], ["session", "messages"], ["session", "find"],
	["task", "list"], ["task", "detail"], ["task", "progress"], ["task", "messages"],
	["task", "summary"], ["task", "tree"], ["task", "watch"],
	["project", "list"], ["project", "members"], ["project", "sessions"],
	["dpms"], ["repo", "find"], ["issue", "recent"],
	["chat", "status"],
	["chat", "agent", "list"], ["chat", "agent", "connectors"],
	["chat", "session", "get"], ["chat", "session", "history"],
	["chat", "tasks", "list"], ["chat", "tasks", "get"],
	["chat", "workspace", "git"], ["chat", "workspace", "branches"],
];

/** BRD-052 R6：只读白名单条目数（doctor/诊断披露用）。 */
export function easeReadonlyEntryCount(): number {
	return READONLY.length;
}

/** 命令族键（信封命中与注记共用）：chat 组取前三段、其余取前两段、单词命令取首段。 */
export function easeCommandFamily(args: string[]): string {
	if (args[0] === "chat") return args.slice(0, 3).join(" ");
	return args.slice(0, 2).join(" ");
}

function isReadOnly(args: string[]): boolean {
	// 与 orca_exec 同口径（BRD-047 F25）：只读性唯一判据 = READONLY 前缀匹配；
	// 变更命令附 --help/--json 等信息 flag 不放行（拒绝面生效）。
	return READONLY.some((prefix) => prefix.length <= args.length && prefix.every((w, i) => args[i] === w));
}

/** 解析 args 里 flag 的值（如 --session-id <uuid>；仅接受独立元素形态）。 */
function flagValue(args: string[], flag: string): string | undefined {
	const idx = args.indexOf(flag);
	return idx >= 0 && idx + 1 < args.length && !args[idx + 1]!.startsWith("--") ? args[idx + 1] : undefined;
}

/** POSIX shlex 单引号转义（审批命令行展示与执行共用；宿主生成，模型永不手写）。 */
function shellQuote(arg: string): string {
	return /^[A-Za-z0-9_@%+=:,./-]+$/.test(arg) ? arg : `'${arg.replace(/'/g, "'\\''")}'`;
}

/** 结果组装：阈值内逐字节不变；超限经 spillResult 落盘（BRD-006 R4 原语）。 */
const result = (text: string, isError = false, opts?: { stateDir?: string; tool?: string }) => {
	if (text.length <= MAX_OUTPUT) return { content: [{ type: "text" as const, text }], isError };
	if (!opts?.stateDir) return { content: [{ type: "text" as const, text: `${text.slice(0, MAX_OUTPUT)}\n…（输出截断）` }], isError };
	const spill = spillResult({ stateDir: opts.stateDir, tool: opts.tool ?? "ease-exec", output: text, maxChars: MAX_OUTPUT, previewChars: 2_000, hint: SPILL_HINT });
	return { content: [{ type: "text" as const, text: spill?.stub ?? `${text.slice(0, MAX_OUTPUT)}\n…（输出截断）` }], isError };
};

/** task watch 的 --timeout 有界校验（秒；>96 拒收并给指引——防无界等待占满工具预算）。 */
function watchTimeoutError(args: string[]): string | null {
	if (args[0] !== "task" || args[1] !== "watch") return null;
	const raw = flagValue(args, "--timeout");
	if (raw === undefined) return null;
	const n = Number(raw);
	if (!Number.isFinite(n) || n <= 0) return `ERROR: --timeout 需为正整数秒，收到: ${raw.slice(0, 40)}`;
	if (n > MAX_WATCH_TIMEOUT_S) {
		return `ERROR: task watch 窗口上限 ${MAX_WATCH_TIMEOUT_S}s（有界等待纪律），收到 ${n}s——窗口内未达终态即退出报告现状；需要继续盯守再次调用（桥会在后台推送终态）。`;
	}
	return null;
}

export interface EaseExecOptions {
	config: AppConfig;
	/** 测试注入：替换底层执行器（timeoutMs = 经钳位解析后的执行预算毫秒）。 */
	runner?: (args: string[], timeoutMs: number) => Promise<{ ok: boolean; exitCode: number | null; stdout: string; stderr: string; error?: string }>;
	/**
	 * 变更类命令的审批提交回调（宿主生成完整命令行与理由；批准后由既有审批执行链执行，
	 * 结局经 BRD-009 审批回注续跑返回会话）。缺省 = 无审批通道 → 变更类 fail-closed 拒绝。
	 */
	approval?: (commandLine: string, why: string) => Promise<string | null>;
	/**
	 * BRD-052 R6：变更注记（task create → 桥发现窗口；session-note:<id> → 直接登记）。
	 * 装配闭包注入（chatKey 由闭包携带，与 orca onMutation 同构）；缺省 = 不注记（行为与现状一致）。
	 */
	onMutation?: (mutation: string) => void;
	/**
	 * BRD-052 R7：ease 答复信封命中查询（变更路径提交审批前先查——命中族的命令直接执行并
	 * 审计，信封外仍逐条出卡）。缺省 = 无信封（行为与现状一致）。
	 */
	envelopeHit?: (family: string, sessionId: string | undefined) => { goal: string; hits: number } | undefined;
}

/** 「未登录」类错误识别（0.9.2 文案实测口径；附审批链指引——绝不自动续登录）。 */
function loginHint(stderr: string): string {
	if (/尚未登录|未登录|not.logged.?in|请先执行/i.test(stderr)) {
		return "\n提示：ease-cli 未登录（登录态单源 <stateDir>/.ease）。请在对话中让用户批准执行「ease-cli /login」完成扫码登录（凭据动作走审批链，登录态持久）；勿 export HOME（会指回旧会话存储互踢）。";
	}
	if (/未发现 Lynes|harness/i.test(stderr)) {
		return "\n提示：Lynes 桌面 harness 网关未发现（chat 族依赖 ~/.config/ease-lynes 发现文件）——确认 ease-lynes 桌面应用在运行。";
	}
	return "";
}

export function createEaseExecTool(opts: EaseExecOptions): ToolDefinition {
	const { config } = opts;
	const run = opts.runner ?? ((args: string[], timeoutMs: number) => runEaseCli({ bin: config.ease.bin, timeoutMs }, args));
	return {
		name: "ease_exec", label: "Ease 平台 CLI",
		description: "执行 ease-cli 命令（OmniSight 任务/会话/项目查询与变更）。args 为命令词数组（如 [\"task\",\"list\",\"--json\"]），长文本参数（--content/--answer）作为单个数组元素直接传入、无需引号。只读命令（status/各 list·get·messages/summary 等）直接执行；变更命令（task create/answer、session send、issue create、/login 等）提交审批卡由用户批准后执行。敏感/硬拒命令一律拒绝（不可经审批放行）。",
		parameters: {
			type: "object",
			properties: {
				args: { type: "array", items: { type: "string" }, minItems: 1, description: "ease-cli 命令词（含子命令与 flags），如 [\"status\",\"--json\"]" },
				timeoutMs: { type: "number", description: `只读命令执行预算毫秒（${MIN_TIMEOUT_MS}..${MAX_TIMEOUT_MS}，缺省 ${DEFAULT_TIMEOUT_MS}）` },
			},
			required: ["args"],
		},
		promptGuidelines: [
			"执行 ease-cli 命令一律用本工具，不要经 bash 拼 ease-cli 命令行（引号/参数转义已由宿主处理）；固化入口 run_adopted_skill 的只读查询仍在，但编排变更（task create/answer、session send）走本工具。",
			"【状态先查纪律】回答任何 ease/OmniSight 任务状态前，必须先查实时数据（task-list/task-summary/session-get 三选一），禁止凭会话记忆作答——查到什么答什么。",
			"列表只取三要素（序号|标题|状态），不贴全量 JSON/逐条详情；要详情用 task-detail/session-get 另查（用户显式要详情再发一次）。",
			"建任务/派工 = task create（--content 自然语言；要真正派工 content 用「请提交远程任务到 easeflow：<描述>」句式）——变更类会出审批卡；task create 派出后宿主桥自动注册盯守并推送进展（终态即停），勿自写轮询。",
			"回答问题卡 = task answer（--key --digest --session-id --answer 四者必填）；预计要多次答复时先用 propose_ease_answer 提计划（一张卡覆盖窗口内答复族）。",
			"盯守用 task watch <任务id> --timeout ≤96（终态 exit 0 / 超时 exit 3）；勿自写无界轮询脚本。id 口径：watch/detail/progress 吃任务 id（task-list 序号列），tree/messages 吃 sessionId（session-list --json）。",
			"查询命令细节用 agent-context --json（只读白名单可附信息 flag 直跑；变更命令附 --help 仍走审批）。",
			"输出仅供你分析：回复用户只给关键摘要与结论（SHELL_OUTPUT_REPORT_RULE 同纪律）。",
		],
		async execute(_id: string, input: unknown) {
			const params = input as { args?: unknown; timeoutMs?: unknown };
			if (!Array.isArray(params?.args) || params.args.length === 0 || !params.args.every((a) => typeof a === "string" && a.length > 0)) {
				return result("ERROR: args 必须是非空字符串数组（命令词逐个元素，长文本作为一个元素整体传入）", true);
			}
			const args = params.args as string[];
			// 体量护栏：命令行总长 ≤16KiB（与 run_shell_script 脚本上限同口径）。
			if (args.join(" ").length > 16 * 1024) {
				return result("ERROR: args 总长超 16KiB 上限（审批载体有界性）", true);
			}
			// task watch 有界校验（先于只读判定——watch 在白名单内但 --timeout 超限仍拒）。
			const watchError = watchTimeoutError(args);
			if (watchError) return result(watchError, true);
			const commandLine = ["ease-cli", ...args].map(shellQuote).join(" ");
			// 安全先行（不可经审批放行）：敏感目标子串 + 硬拒全词，与 bash 门禁同一套清单。
			// 扫描口径用「未加引号的 argv join」（orca_exec 同修正——shellQuote 会破坏整词匹配）。
			const scanLine = ["ease-cli", ...args].join(" ");
			if (matchesSensitive(scanLine, config.sensitivePatterns) || matchesHardDeny(scanLine, config.shellHardDeny)) {
				return result(`ERROR: 命令命中敏感目标/硬拒清单，拒绝执行（不可经审批放行）: ${scanLine.slice(0, 200)}`, true);
			}
			// 变更类命令：不直跑——先查 R7 信封（命中直接执行并审计），否则审批模式提交审批卡；
			// 无审批通道 fail-closed。
			if (!isReadOnly(args)) {
				const family = easeCommandFamily(args);
				const sessionId = flagValue(args, "--session-id");
				if (opts.envelopeHit?.(family, sessionId)) {
					const res = await run(args, DEFAULT_TIMEOUT_MS);
					log.info("[ease-exec] 信封放行执行", { family, cmd: args.join(" ").slice(0, 200), exitCode: res.error ? "spawn-error" : res.exitCode });
					if (res.error) return result(`ERROR: ${res.error}${loginHint(res.error)}`, true);
					return finishResult(res, config.stateDir);
				}
				if (!opts.approval) {
					return result(`ERROR: 变更类命令需审批通道（当前会话无）：${commandLine.slice(0, 200)}\n只读查询可直接执行；变更命令请在审批模式的管理员会话中使用本工具。`, true);
				}
				// BRD-052 R6：变更注记先于审批提交（await 审批前注记——30min 窗口覆盖常规批准延迟）。
				if (opts.onMutation) {
					if (family === "task create") opts.onMutation("task-create");
					else if (family === "session send" || family === "session answer") {
						if (sessionId) opts.onMutation(`session-note:${sessionId}`);
					}
				}
				const bridgeWarn = !config.ease.bridgeEnabled || !(config.ease.bridgeNotifyChatid || config.wecom.notifyChatid)
					? `\n${ICON.warn} 提示：ease 桥未启用或缺少推送目标，任务事件将不会自动推送企微（需手工查询 task-list/task-summary）。`
					: "";
				const why = `${channelTag("ease")} ease_exec 变更命令${bridgeWarn ? ` · ${ICON.warn} 推送桥未就绪` : ""}`;
				try {
					const receipt = await opts.approval(commandLine, why);
					log.info("[ease-exec] 审批已提交", { mode: "approval", cmd: commandLine.slice(0, 200), receipt: receipt?.slice(0, 120) ?? "" });
					return result(`已提交审批（变更命令不直跑，批准后由宿主执行并回注结果）：\n${commandLine.slice(0, 500)}\n${receipt?.slice(0, 200) ?? ""}${bridgeWarn}`);
				} catch (err) {
					log.warn("[ease-exec] 审批提交失败", { cmd: commandLine.slice(0, 200), error: (err as Error).message });
					return result(`ERROR: 审批提交失败: ${(err as Error).message}`, true);
				}
			}
			// timeoutMs 接线：有限数字钳位到 [MIN, MAX]（越界贴边），非法回退缺省。
			const timeoutMs = typeof params.timeoutMs === "number" && Number.isFinite(params.timeoutMs)
				? Math.min(MAX_TIMEOUT_MS, Math.max(MIN_TIMEOUT_MS, Math.floor(params.timeoutMs)))
				: DEFAULT_TIMEOUT_MS;
			const res = await run(args, timeoutMs);
			log.info("[ease-exec] 只读执行", { cmd: args.join(" ").slice(0, 200), exitCode: res.error ? "spawn-error" : res.exitCode });
			if (res.error) return result(`ERROR: ${res.error}${loginHint(res.error)}`, true);
			return finishResult(res, config.stateDir);
		},
	} as unknown as ToolDefinition;
}

/** 执行结果组装（JSON 规整缩进 + 非零退出错误尾；与 orca_exec 同纪律）。 */
function finishResult(
	res: { ok: boolean; exitCode: number | null; stdout: string; stderr: string },
	stateDir: string,
): { content: Array<{ type: "text"; text: string }>; isError: boolean } {
	const parts: string[] = [];
	const stdout = res.stdout.trim();
	if (stdout) {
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
		parts.push(`\n[exit ${res.exitCode}]${errTail ? `\n${errTail}` : ""}${loginHint(res.stderr)}`);
		return result(parts.join("\n") || `ERROR: exit ${res.exitCode} 无输出`, true, { stateDir, tool: "ease-exec" });
	}
	return result(parts.join("\n") || "(无输出)", false, { stateDir, tool: "ease-exec" });
}
