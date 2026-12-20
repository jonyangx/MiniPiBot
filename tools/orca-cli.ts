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
 * 安全边界：仅 admin/operator 会话注入（与 a2a_call/claude_code 同档）；`--wait`
 * 族阻塞 flag 拒收（轮转超时纪律）；输出截断；fail-closed 错误结构化返回。
 */
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { readBridgeTerminalHandle, runOrcaCli } from "../src/ops/orca-bridge.ts";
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

const result = (text: string, isError = false) => ({
	content: [{ type: "text" as const, text: text.length > MAX_OUTPUT ? `${text.slice(0, MAX_OUTPUT)}\n…（输出截断）` : text }], isError,
});

export interface OrcaExecOptions {
	config: AppConfig;
	/** 测试注入：替换底层执行器。 */
	runner?: (args: string[]) => Promise<{ ok: boolean; exitCode: number | null; stdout: string; stderr: string; error?: string }>;
}

/** from 解析："@bridge" → 状态文件活句柄；"none" → 不注入；其余按显式句柄透传。 */
function resolveFrom(config: AppConfig, from: string): { ok: true; handle?: string } | { ok: false; message: string } {
	if (from === "none") return { ok: true };
	if (from === "@bridge") {
		const handle = readBridgeTerminalHandle(config.stateDir);
		if (!handle) {
			return { ok: false, message: "桥句柄未初始化：orca-bridge.json 尚无 terminalHandle（桥默认每 60s 轮询时自动创建；确认 orca.bridgeEnabled 已开且 Orca 运行时可达后稍候重试）" };
		}
		return { ok: true, handle };
	}
	if (!/^[\w:-]{4,128}$/.test(from)) return { ok: false, message: `非法句柄形态（应用 "@bridge"，勿手填）: ${from.slice(0, 60)}` };
	return { ok: true, handle: from };
}

export function createOrcaExecTool(opts: OrcaExecOptions): ToolDefinition {
	const { config } = opts;
	const run = opts.runner ?? ((args: string[]) => runOrcaCli({ bin: config.orca.bin, userDataPath: config.orca.userDataPath, timeoutMs: DEFAULT_TIMEOUT_MS }, args));
	return {
		name: "orca_exec", label: "Orca 编排 CLI",
		description: "执行 orca-ide CLI 命令（编排/终端/查询）。args 为命令词数组（如 [\"orchestration\",\"run-list\",\"--json\"]），长文本参数（--spec/--body/--question）作为单个数组元素直接传入、无需引号。orchestration 子命令自动注入 --from <桥句柄>（勿手填句柄）。查询用 list/show/read/get；启动 worker 用 orchestration worker-start。禁止 --wait（阻塞超预算）。",
		parameters: {
			type: "object",
			properties: {
				args: { type: "array", items: { type: "string" }, minItems: 1, description: "orca-ide 命令词（含子命令与 flags），如 [\"status\",\"--json\"]" },
				from: { type: "string", description: "编排归属：\"@bridge\"（缺省，桥专属句柄）|\"none\"（不注入 --from）|显式句柄（仅 operator 边缘场景）" },
				timeoutMs: { type: "number", description: `执行预算毫秒（${MIN_TIMEOUT_MS}..${MAX_TIMEOUT_MS}，缺省 ${DEFAULT_TIMEOUT_MS}）` },
			},
			required: ["args"],
		},
		promptGuidelines: [
			"执行 orca-ide 命令一律用本工具，不要经 bash 拼 orca-ide 命令行（env 前缀/句柄/引号都已由宿主处理）。",
			"查询命令细节用 skill 的 scripts/orca-help 或加 --help；查询类（status/list/show/read）直接执行，变更类（run-create/worker-start/gate-resolve/reply/deny）在管理员会话内可用。",
			"勿用 --wait 等待答复或完成：澄清与完成通知由宿主桥推送，需要时轮询 run-list/worker-read。",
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
			const from = typeof params.from === "string" && params.from ? params.from : "@bridge";
			// --from 注入口径：仅 schema 声明接受 --from 的 orchestration 子命令、未显式给出时注入。
			// 句柄惰性解析——status/terminal/run-list 等查询不依赖桥句柄，未初始化不应阻塞。
			let finalArgs = args;
			if (args[0] === "orchestration" && FROM_COMMANDS.has(args[1] ?? "") && !args.includes("--from") && from !== "none") {
				const resolved = resolveFrom(config, from);
				if (!resolved.ok) return result(`ERROR: ${resolved.message}`, true);
				if (resolved.handle) finalArgs = [...args, "--from", resolved.handle];
			}
			const timeoutMs = typeof params.timeoutMs === "number" && Number.isFinite(params.timeoutMs)
				? Math.min(MAX_TIMEOUT_MS, Math.max(MIN_TIMEOUT_MS, Math.floor(params.timeoutMs)))
				: DEFAULT_TIMEOUT_MS;
			const res = await run(finalArgs);
			if (res.error) return result(`ERROR: ${res.error}`, true);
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
				parts.push(`\n[exit ${res.exitCode}]${errTail ? `\n${errTail}` : ""}`);
				return result(parts.join("\n") || `ERROR: exit ${res.exitCode} 无输出`, true);
			}
			return result(parts.join("\n") || "(无输出)");
		},
	} as unknown as ToolDefinition;
}
