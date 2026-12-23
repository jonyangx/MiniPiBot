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
// BRD-044 A3：/orca tasks 超限输出同样走溢出落盘（尾部行不再丢失）。
import { spillResult } from "../infra/spillover.ts";
// BRD-044 A2：验活周期常量（自愈窗口 = 5 轮 × bridgePollMs）。
import { LIVENESS_EVERY_N_TICKS, readBridgeState, type OrcaTrackedTask } from "./orca-bridge.ts";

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

/** BRD-043 R8：数据截至时刻（跟踪行/面板共用；lastEventAt 优先、缺省回落 lastPollOkAt）。 */
function dataAsOf(state: { tracked?: Array<{ lastEventAt: string }> }, diag?: { lastPollOkAt?: string }): string | undefined {
	const latest = (state.tracked ?? []).reduce<number | undefined>((acc, t) => {
		const ts = Date.parse(t.lastEventAt);
		return Number.isFinite(ts) && (acc === undefined || ts > acc) ? ts : acc;
	}, undefined);
	const pollTs = diag?.lastPollOkAt ? Date.parse(diag.lastPollOkAt) : undefined;
	const best = Number.isFinite(latest as number) ? (latest as number) : Number.isFinite(pollTs as number) ? (pollTs as number) : undefined;
	if (best === undefined) return undefined;
	const d = new Date(best);
	const p = (n: number): string => String(n).padStart(2, "0");
	return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

/** BRD-043 R8：任务行带数据截至时刻（「在途」主张自带时效戳——不误导）。 */
function taskSummaryLine(task: OrcaTrackedTask, now: number, asOf?: string): string {
	const title = redactText((task.title ?? task.dispatchId.slice(0, 16)).trim()).slice(0, 60);
	const mins = elapsedMin(task.registeredAt, now);
	return `- ${channelTag("orca", task.dispatchId)} ${title} · 已运行 ${mins} 分钟${asOf ? ` · 数据截至 ${asOf}` : ""}`;
}

/** BRD-039 R4：无参 `/code status` 文末追加的只读 `[orca]` 在途区块（无在途或未启用时返回 undefined）。 */
export function renderOrcaTrackedSection(config: Pick<AppConfig, "stateDir" | "orca">, now = Date.now()): string | undefined {
	if (!config.orca.bridgeEnabled) return undefined;
	const state = readBridgeState(config.stateDir);
	const tracked = state.tracked ?? [];
	if (!tracked.length) return undefined;
	const asOf = dataAsOf(state, state.diag);
	const lines = [
		`── 关联：${channelTag("orca")} 后台在途任务（${tracked.length} 个，详情 /orca status）──`,
		...tracked.map((t) => taskSummaryLine(t, now, asOf)),
	];
	return lines.join("\n");
}

/** BRD-039 R3 + BRD-043 R2：`/orca` / `/orca help` 帮助文案。 */
export function renderOrcaHelp(): string {
	return [
		`${ICON.info} ${channelTag("orca")} Orca 后台编排入口（隔离 worktree / 异步并行 / 分支审核合并）`,
		`与 /code 区别：当前工作区快改用 /code（${channelTag("pi")}），需求澄清出 BRD 用 /code --engine claude --spec（${channelTag("claude", "spec")}）。`,
		"只读子命令：",
		"  /orca status — 查看桥状态、句柄、跟踪任务与双 Claude 环境差异",
		"  /orca tasks [running|done|failed|all] [--date YYYY-MM-DD|today|all] [--run run_xxx] [--full] — 按日期/状态查询编排任务",
		"  /orca help — 查看本帮助",
		"操作子命令：",
		"  /orca cleanup <dispatchId> — 僵死 worker 一键清理（检测→abandon/stop/close→复验，一张审批卡；仅 failed/异常态可清理）",
		"编排操作（全部 orca skill 能力完整保留）：直接用自然语言说明任务（如「用 orca 后台开发 …」），变更命令经 orca_exec 审批卡执行。",
	].join("\n");
}

/** BRD-039 R3 + R6 + BRD-043 R1/R8 + BRD-044 A2：`/orca status` 宿主直答（零网络、零阻塞）。
 * R1：静默态按 diag.quietReason 细化（CLI 缺失/死链 ≠ serve 未运行），每类附可照抄修复指引。
 * R8：跟踪行与面板头部含「数据截至」时效戳。
 * A2：句柄三态渲染——「自愈中（失效于 <ts>，重建窗口 ≤N 秒）」vs「未初始化（从未创建）」vs「就绪」；
 * 自愈中附连续失败计数（重建失败累计），一次查询分辨「自愈中」vs「未启用」（素材验收口径）。 */
export function renderOrcaStatus(config: Pick<AppConfig, "stateDir" | "orca">, now = Date.now()): string {
	const enabled = config.orca.bridgeEnabled;
	const state = readBridgeState(config.stateDir);
	const handle = config.orca.bridgeTerminalHandle ?? state.terminalHandle;
	const tracked = state.tracked ?? [];
	const diag = state.diag;
	const asOf = dataAsOf(state, diag);
	const quietHint = diag?.quietReason === "cli-missing"
		? "orca CLI 不可用（缺失/死链，候选回退全失败）——探测清单与修复指引见 minipibot doctor（orca 组）或 skills/orca/references/sandbox-setup.md 配置清单第 2/3 条"
		: diag?.quietReason === "runtime-unavailable"
			? "Orca 运行时不可达（serve 可能未运行）——启动口径见 orca skill「启动无头运行时」"
			: "";
	const healthLabel = !enabled
		? "未启动（设 orca.bridgeEnabled=true 或 MINIPIBOT_ORCA_BRIDGE=1 开启）"
		: diag?.health === "quiet"
			? `静默（${quietHint || "Orca 不可达，恢复后自动继续"}）`
			: diag?.health === "running"
				? "运行中"
				: "已启用（待首轮轮询）";
	// BRD-044 A2：自愈中 = 已判亡（handleLostAt）且未重建成功（handleRebuiltAt 缺失）；
	// 窗口 N = 验活周期（5 轮）× bridgePollMs（与工具侧报错指引同源算法）。
	const selfHealing = !handle && Boolean(state.handleLostAt) && !state.handleRebuiltAt;
	const selfHealWindowSec = Math.max(1, Math.round((LIVENESS_EVERY_N_TICKS * (config.orca.bridgePollMs ?? 60_000)) / 1000));
	const handleLabel = !handle
		? selfHealing
			? `自愈中（失效于 ${state.handleLostAt!.slice(0, 19).replace("T", " ")}，重建窗口 ≤${selfHealWindowSec} 秒${(state.handleFailStreak ?? 0) > 1 ? ` · 连续失败 ${state.handleFailStreak}` : ""}——桥下轮轮询自动重建，勿改配置）`
			: "未初始化（从未创建；桥启用后首轮轮询自动创建）"
		: `就绪（${handle}${config.orca.bridgeTerminalHandle ? "（固定）" : "（自动保活）"}）`;
	const lines: string[] = [
		`${ICON.status} ${channelTag("orca")} 桥状态：${healthLabel}`,
		`编排句柄：${handleLabel}`,
		`最近派发注记：${state.lastMutationAt ?? "无"}`,
		`推送诊断：最近成功=${diag?.lastPushOkAt ?? "无"} · 最近失败=${diag?.lastPushErrorAt ?? "无"}${diag?.deadLetterCount ? ` · 死信=${diag.deadLetterCount}` : ""}`,
		`跟踪在途：${tracked.length} 个${asOf ? `（数据截至 ${asOf}；状态疑问先 /orca tasks 实时核对）` : ""}`,
	];
	for (const t of tracked) lines.push(taskSummaryLine(t, now, asOf));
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
		// BRD-044 A3：超限走 spillResult（桩含首尾预览 + 截断点标注 + 聊天续读指引）——
		// 尾部行不再丢失（素材实发 worktree list 截断丢 ease-mono 尾部行的同族形态）。
		if (out.length > TASKS_MAX_OUTPUT) {
			const spill = spillResult({
				stateDir: config.stateDir, tool: "orca-tasks", output: out, maxChars: TASKS_MAX_OUTPUT, previewChars: 2_000,
				hint: "续读：用 /orca tasks --run <id> --full 分页精查，或让用户用终端 read 该文件分页查看（尾部关键行已在下方尾部预览中）",
			});
			// 超阈值调用下 spill 恒有桩（落盘失败也回退纯截断桩）；防御性兜底纯截断。
			return `${ICON.info} ${channelTag("orca")} 结果超长已落盘：\n${spill?.stub ?? `${out.slice(0, TASKS_MAX_OUTPUT)}\n…（输出已截断）`}`;
		}
		return out;
	} catch (err) {
		const msg = redactText((err as Error).message).slice(0, 300);
		return `${ICON.warn} ${channelTag("orca")} 查询失败：${msg}`;
	}
}
