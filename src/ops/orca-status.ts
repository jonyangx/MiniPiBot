/**
 * BRD-039：Orca 只读状态渲染、跨通道聚合片段、双 Claude 环境差异与 orca-tasks 安全查询。
 *
 * - 零副作用：status / help / tracked 摘要仅读 `<stateDir>/orca-bridge.json`，不触网、不阻塞。
 * - 保留全部 orca skill 能力：变更类编排（worker-start/reply/deny/worktree rm…）仍经自然语言 + orca_exec 审批卡。
 * - 脱敏纪律：绝不读取或打印 `.claude/settings.json` 内容，仅展示路径与权限模式说明。
 */
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { AppConfig } from "../config/config.ts";
import { redactText } from "../infra/redact.ts";
import { channelTag, ICON } from "../chat/ui.ts";
import { readBridgeState, type OrcaTrackedTask } from "./orca-bridge.ts";

const execFileAsync = promisify(execFile);
const TASKS_TIMEOUT_MS = 30_000;
const TASKS_MAX_OUTPUT = 12_000;
const ALLOWED_STATUS_RE = /^[a-zA-Z0-9_\u4e00-\u9fa5][a-zA-Z0-9_\u4e00-\u9fa5-]{0,31}$/;
const ALLOWED_DATE_RE = /^(?:today|all|\d{4}-\d{2}-\d{2})$/i;
const ALLOWED_RUN_RE = /^run_[a-zA-Z0-9_-]{1,64}$/;
const MAX_TASKS_TOKENS = 12;

function elapsedMin(iso: string, now: number): number {
	const t = Date.parse(iso);
	return Number.isFinite(t) ? Math.max(1, Math.round((now - t) / 60_000)) : 0;
}

function taskSummaryLine(task: OrcaTrackedTask, now: number): string {
	const title = redactText((task.title ?? task.dispatchId.slice(0, 16)).trim()).slice(0, 60);
	const mins = elapsedMin(task.registeredAt, now);
	return `- ${channelTag("orca", task.dispatchId)} ${title} · 已运行 ${mins} 分钟`;
}

/** BRD-039 R6：双 Claude 环境差异摘要（只读路径检查，绝不读密钥值）。 */
export function describeDualClaudeEnv(stateDir: string, exists: (p: string) => boolean = fs.existsSync): string[] {
	const localHome = path.join(stateDir, "coding-homes", "claude");
	const localCopy = path.join(localHome, ".claude", "settings.json");
	const localSeed = path.join(os.homedir(), ".claude", "settings.json");
	const orcaSettings = path.join(stateDir, ".claude", "settings.json");
	return [
		`${channelTag("claude")} HOME=${localHome} · 凭据源=${localSeed}（${exists(localSeed) ? "在位" : "缺失"}，副本${exists(localCopy) ? "在位" : "未生成"}） · 权限=acceptEdits（可选 MINIPIBOT_CLAUDE_GATE=1）`,
		`${channelTag("orca")} HOME=${stateDir}（沙箱） · 凭据=${orcaSettings}（${exists(orcaSettings) ? "在位" : "缺失"}） · 权限=bypassPermissions`,
	];
}

/** BRD-039 R4：/status 单行摘要（仅在 orca.bridgeEnabled=true 时返回；关闭态返回 undefined 零噪音）。 */
export function orcaStatusLine(config: Pick<AppConfig, "stateDir" | "orca">): string | undefined {
	if (!config.orca.bridgeEnabled) return undefined;
	const state = readBridgeState(config.stateDir);
	const count = state.tracked?.length ?? 0;
	const handleOk = Boolean(config.orca.bridgeTerminalHandle || state.terminalHandle);
	return `${channelTag("orca")} 桥已启用（句柄${handleOk ? "就绪" : "待初始化"} · 跟踪 ${count}）`;
}

/** BRD-039 R4：无参 `/code status` 文末追加的只读 `[orca]` 在途区块（无在途或未启用时返回 undefined）。 */
export function renderOrcaTrackedSection(config: Pick<AppConfig, "stateDir" | "orca">, now = Date.now()): string | undefined {
	if (!config.orca.bridgeEnabled) return undefined;
	const tracked = readBridgeState(config.stateDir).tracked ?? [];
	if (!tracked.length) return undefined;
	const lines = [
		`── 关联：${channelTag("orca")} 后台在途任务（${tracked.length} 个，详情 /orca status）──`,
		...tracked.map((t) => taskSummaryLine(t, now)),
	];
	return lines.join("\n");
}

/** BRD-039 R3：`/orca` / `/orca help` 帮助文案。 */
export function renderOrcaHelp(): string {
	return [
		`${ICON.info} ${channelTag("orca")} Orca 后台编排入口（隔离 worktree / 异步并行 / 分支审核合并）`,
		`与 /code 区别：当前工作区快改用 /code（${channelTag("pi")}），需求澄清出 BRD 用 /code --engine claude --spec（${channelTag("claude", "spec")}）。`,
		"只读子命令：",
		"  /orca status — 查看桥状态、句柄、跟踪任务与双 Claude 环境差异",
		"  /orca tasks [running|done|failed|all] [--date YYYY-MM-DD|today|all] [--run run_xxx] [--full] — 按日期/状态查询编排任务",
		"  /orca help — 查看本帮助",
		"编排操作（全部 orca skill 能力完整保留）：直接用自然语言说明任务（如「用 orca 后台开发 …」），变更命令经 orca_exec 审批卡执行。",
	].join("\n");
}

/** BRD-039 R3 + R6：`/orca status` 宿主直答（零网络、零阻塞）。 */
export function renderOrcaStatus(config: Pick<AppConfig, "stateDir" | "orca">, now = Date.now()): string {
	const enabled = config.orca.bridgeEnabled;
	const state = readBridgeState(config.stateDir);
	const handle = config.orca.bridgeTerminalHandle ?? state.terminalHandle;
	const tracked = state.tracked ?? [];
	const diag = state.diag;
	const healthLabel = !enabled
		? "未启动（设 orca.bridgeEnabled=true 或 MINIPIBOT_ORCA_BRIDGE=1 开启）"
		: diag?.health === "quiet"
			? "静默（Orca 不可达，恢复后自动继续）"
			: diag?.health === "running"
				? "运行中"
				: "已启用（待首轮轮询）";
	const lines: string[] = [
		`${ICON.status} ${channelTag("orca")} 桥状态：${healthLabel}`,
		`编排句柄：${handle ? `${handle}${config.orca.bridgeTerminalHandle ? "（固定）" : "（自动保活）"}` : "未初始化"}`,
		`最近派发注记：${state.lastMutationAt ?? "无"}`,
		`推送诊断：最近成功=${diag?.lastPushOkAt ?? "无"} · 最近失败=${diag?.lastPushErrorAt ?? "无"}${diag?.deadLetterCount ? ` · 死信=${diag.deadLetterCount}` : ""}`,
		`跟踪在途：${tracked.length} 个`,
	];
	for (const t of tracked) lines.push(taskSummaryLine(t, now));
	const pendingAsks = state.pendingAsks ?? [];
	if (pendingAsks.length) {
		lines.push(`待答澄清/升级指针：${pendingAsks.length} 条${pendingAsks.length > 5 ? "（显示最近 5 条）" : ""}`);
		for (const ask of pendingAsks.slice(-5)) {
			lines.push(`- ${channelTag("orca")} ${ask.msgId}（${String(ask.type ?? "ask")}）· ${redactText(String(ask.title ?? ask.msgId)).slice(0, 50)}`);
		}
	}
	lines.push("", "双 Claude 环境差异：", ...describeDualClaudeEnv(config.stateDir));
	return lines.join("\n");
}

/** 定位 orca-tasks 脚本（已安装 stateDir/skills 优先，其次仓库 skills）。 */
function resolveOrcaTasksScript(config: Pick<AppConfig, "stateDir" | "repoDir">): string | undefined {
	const candidates = [
		path.join(config.stateDir, "skills", "orca", "scripts", "orca-tasks"),
		path.join(config.repoDir, "skills", "orca", "scripts", "orca-tasks"),
	];
	return candidates.find((p) => fs.existsSync(p));
}

/** 解析并严格白名单化 `/orca tasks` 参数（只读查询，防注入任意 flag）。 */
export function parseOrcaTasksArgs(rawArg: string): { ok: true; args: string[] } | { ok: false; error: string } {
	const tokens = rawArg.trim().split(/\s+/).filter(Boolean);
	if (tokens.length > MAX_TASKS_TOKENS) return { ok: false, error: `参数过多（最多 ${MAX_TASKS_TOKENS} 项）。` };
	const args: string[] = [];
	let statusSet = false;
	let fullSet = false;
	for (let i = 0; i < tokens.length; i++) {
		const tok = tokens[i]!;
		if (tok === "--full") {
			if (!fullSet) { args.push("--full"); fullSet = true; }
			continue;
		}
		if (tok === "--status" || tok === "--date" || tok === "--run") {
			const val = tokens[++i];
			if (!val) return { ok: false, error: `${tok} 缺少参数值。` };
			if (tok === "--status") {
				if (statusSet) return { ok: false, error: "重复指定了 --status。" };
				if (!ALLOWED_STATUS_RE.test(val)) return { ok: false, error: `非法状态过滤：${val}` };
				args.push(tok, val);
				statusSet = true;
			} else if (tok === "--date") {
				if (!ALLOWED_DATE_RE.test(val)) return { ok: false, error: `非法日期过滤（需 YYYY-MM-DD / today / all）：${val}` };
				args.push(tok, val.toLowerCase());
			} else {
				if (!ALLOWED_RUN_RE.test(val)) return { ok: false, error: `非法 run id：${val}` };
				args.push(tok, val);
			}
			continue;
		}
		if (!tok.startsWith("-") && !statusSet && ALLOWED_STATUS_RE.test(tok)) {
			args.push("--status", tok);
			statusSet = true;
			continue;
		}
		return { ok: false, error: `不支持的参数：${tok}（用法：/orca tasks [running|done|failed|all] [--date YYYY-MM-DD|today|all] [--run run_xxx] [--full]）` };
	}
	return { ok: true, args };
}

/** BRD-039 R3：执行只读 `orca-tasks` 脚本查询。 */
export async function runOrcaTasksQuery(
	config: Pick<AppConfig, "stateDir" | "repoDir" | "orca">,
	rawArg: string,
	runner?: (script: string, args: string[], env: NodeJS.ProcessEnv) => Promise<{ stdout: string; stderr: string }>,
): Promise<string> {
	const parsed = parseOrcaTasksArgs(rawArg);
	if (!parsed.ok) return `${ICON.warn} ${parsed.error}`;
	const script = resolveOrcaTasksScript(config);
	if (!script) return `${ICON.warn} 未找到 orca-tasks 查询脚本（请确认 skills/orca 已安装）。`;
	const env: NodeJS.ProcessEnv = { ...process.env };
	if (config.orca.userDataPath) env.ORCA_USER_DATA_PATH = config.orca.userDataPath;
	try {
		const res = runner
			? await runner(script, parsed.args, env)
			: await execFileAsync("python3", [script, ...parsed.args], {
				env, timeout: TASKS_TIMEOUT_MS, maxBuffer: 256 * 1024, windowsHide: true,
			});
		const stdout = (res.stdout || "").trim();
		const stderr = (res.stderr || "").trim();
		const out = redactText([stdout, stdout && stderr ? `警告：${stderr}` : stderr].filter(Boolean).join("\n"));
		if (!out) return `${ICON.info} ${channelTag("orca")} 未查到匹配任务。`;
		return out.length > TASKS_MAX_OUTPUT ? `${out.slice(0, TASKS_MAX_OUTPUT)}\n…（输出已截断）` : out;
	} catch (err) {
		const msg = redactText((err as Error).message).slice(0, 300);
		return `${ICON.warn} ${channelTag("orca")} 查询失败：${msg}`;
	}
}
