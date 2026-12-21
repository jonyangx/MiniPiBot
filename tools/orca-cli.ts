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
import { readBridgeTerminalHandle, runOrcaCli } from "../src/ops/orca-bridge.ts";
import { log } from "../src/infra/logger.ts";
import { matchesHardDeny, matchesSensitive } from "./bash.ts";
import { channelTag, ICON } from "../src/chat/ui.ts";
import type { AppConfig } from "../src/config/config.ts";

const MAX_OUTPUT = 20_000;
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
const READONLY: string[][] = [
	["status"], ["--version"], ["--help"], ["help"], ["agent-context"],
	["repo", "list"],
	["orchestration", "inbox"], ["orchestration", "run-list"], ["orchestration", "run-show"],
	["orchestration", "task-list"], ["orchestration", "gate-list"], ["orchestration", "run-current"],
	["orchestration", "worker-list"], ["orchestration", "worker-show"], ["orchestration", "worker-read"],
	["orchestration", "brief"], ["orchestration", "dispatch-show"], ["orchestration", "request-show"],
	["terminal", "list"], ["terminal", "show"], ["terminal", "read"],
	["agent", "list"], ["agent", "installed"], ["agent", "models"],
	["bot", "asks"],
];

const result = (text: string, isError = false) => ({
	content: [{ type: "text" as const, text: text.length > MAX_OUTPUT ? `${text.slice(0, MAX_OUTPUT)}\n…（输出截断）` : text }], isError,
});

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
		return `orchestration 没有子命令 "${sub}"（有效：${[...ORCHESTRATION_SUBS].join(" ")}）——清理/重置编排状态用 reset；不确定用法先 orca-help <关键词> 查询。`;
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
}

/** POSIX shlex 单引号转义（审批命令行展示与执行共用；宿主生成，模型永不手写）。 */
function shellQuote(arg: string): string {
	return /^[A-Za-z0-9_@%+=:,./-]+$/.test(arg) ? arg : `'${arg.replace(/'/g, "'\\''")}'`;
}

/** from 解析："@bridge" → 运营者固定句柄优先、状态文件活句柄兜底；"none" → 不注入。 */
function resolveFrom(config: AppConfig, from: string): { ok: true; handle?: string } | { ok: false; message: string } {
	if (from === "none") return { ok: true };
	if (from === "@bridge") {
		const handle = config.orca.bridgeTerminalHandle ?? readBridgeTerminalHandle(config.stateDir);
		if (!handle) {
			return { ok: false, message: "桥句柄未初始化：orca-bridge.json 尚无 terminalHandle（桥默认每 60s 轮询时自动创建；确认 orca.bridgeEnabled 已开且 Orca 运行时可达后稍候重试）" };
		}
		return { ok: true, handle };
	}
	if (!/^[\w:-]{4,128}$/.test(from)) return { ok: false, message: `非法句柄形态（应用 "@bridge"，勿手填）: ${from.slice(0, 60)}` };
	return { ok: true, handle: from };
}

function isReadOnly(args: string[]): boolean {
	// --help 探查恒只读（只打印用法即退出）——变更类命令的用法查询不应出审批卡。
	if (args.includes("--help")) return true;
	return READONLY.some((prefix) => prefix.length <= args.length && prefix.every((w, i) => args[i] === w));
}

/** 陈旧句柄类错误识别：附自愈窗口指引（桥每 ≤5 轮验活重建）。 */
function staleHandleHint(stderr: string): string {
	if (/unknown terminal|no_active_sender_terminal|selector_not_found/i.test(stderr)) {
		return "\n提示：桥句柄可能刚失效（serve 重启/终端回收，自愈窗口 ≤5 分钟）——稍候重试即可拿到重建后的句柄。";
	}
	if (/runtime_unavailable|Could not read Orca runtime metadata/i.test(stderr)) {
		return "\n提示：Orca 运行时不可达（serve 可能未运行）——恢复口径见 orca skill「启动无头运行时」（HOME 必须为真实用户家目录）。";
	}
	if (/Unknown command:/i.test(stderr)) {
		return "\n提示：长文本（目标/正文/答复）必须跟在 --objective/--spec/--body/--question 等 flag 后，不能作位置参数；用法先用 orca-help 查询。";
	}
	return "";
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
			"长文本（任务目标/正文/答复）必须跟在对应 flag 后作为独立元素传入：--objective/--spec/--body/--question——不要作位置参数（会报 Unknown command: orchestration run-create <正文>）。",
			"查询命令细节用 skill 的 scripts/orca-help 或加 --help；只读查询直接执行；变更命令会出审批卡——先想清楚最小必要动作再提交。",
			"勿用 --wait 等待答复或完成：澄清与完成通知由宿主桥推送；worker-start/dispatch 派出后宿主桥自动跟进任务进展并推送（终态即停），需要即时状态可用只读 worker-list/task-list 或 skill 的 scripts/orca-tasks。",
			"输出仅供你分析：回复用户只给关键摘要与结论（SHELL_OUTPUT_REPORT_RULE 同纪律）。",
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
				// BRD-038/041：任务型派发注记——出卡前开启桥的发现窗口（await 审批前注记：request 返回
				// 收据无法区分批准/拒绝；30min 窗口覆盖常规批准延迟，隔夜批准为已知边界）。
				const sub = args[0] === "orchestration" ? (args[1] ?? "") : "";
				const isDispatch = sub === "worker-start" || sub === "dispatch";
				if (opts.onMutation && isDispatch) opts.onMutation(sub);
				// BRD-041 R4：派发前桥健康预检——桥未启用或缺推送目标时显式告警（不静默丢澄清）。
				const bridgeWarn = isDispatch && (!config.orca.bridgeEnabled || !(config.orca.bridgeNotifyChatid || config.wecom.notifyChatid))
					? `\n${ICON.warn} 提示：企微澄清推送桥未启用或缺少通知目标，任务澄清将不会自动推送 WeCom，需手工查询 inbox。`
					: "";
				const why = `${channelTag("orca")} orca_exec 变更命令（数据根与编排句柄已由宿主注入）${bridgeWarn ? ` · ${ICON.warn} 推送桥未就绪` : ""}`;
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
			if (res.error) return result(`ERROR: ${res.error}${staleHandleHint(res.error)}`, true);
			const parts: string[] = [];
			const stdout = res.stdout.trim();
			if (stdout) {
				// JSON 输出规整缩进，其余原样。
				try {
					const parsed = JSON.parse(stdout) as unknown;
					parts.push(JSON.stringify(parsed, null, 1));
				} catch {
					parts.push(stdout);
				}
			}
			if (res.exitCode !== 0) {
				const errTail = res.stderr.trim().split("\n").slice(-5).join("\n");
				parts.push(`\n[exit ${res.exitCode}]${errTail ? `\n${errTail}` : ""}${staleHandleHint(res.stderr)}`);
				return result(parts.join("\n") || `ERROR: exit ${res.exitCode} 无输出`, true);
			}
			return result(parts.join("\n") || "(无输出)");
		},
	} as unknown as ToolDefinition;
}
