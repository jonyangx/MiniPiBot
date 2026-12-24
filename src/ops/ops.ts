import { readableError } from "../infra/error-message.ts";
import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { log } from "../infra/logger.ts";
import { atomicReplace, platformId } from "../infra/platform.ts";
import { ICON, STATE } from "../chat/ui.ts";
import type { AppConfig } from "../config/config.ts";
import { installRuntime, npmInvocation, withRuntimeLock } from "./pi-runtime.ts";
import { fetchPrebuiltArtifact } from "./update-artifact.ts";
import {
	appInstallStamp, fileStamp, finishUpdateTransaction, hasPendingUpdate, newUpdateTransaction, opsScriptsForPlatform,
	readUpdateTransaction, recoverInterruptedUpdate, restoreUpdateTransaction, rollbackPendingUpdateBoot,
	runUpdateCommand, type UpdateTransaction, updateBinStage, updateRepoStage, writeUpdateTransaction,
} from "./update-recovery.ts";

const execFileP = promisify(execFile);

/**
 * 系统 slash 命令（/update、/restart）——宿主代码实现的固定运维动作。
 *
 * 用户安全原则：自由 shell 只能是白名单内的零风险命令；高危运维动作只以
 * 固定命令形态提供（内容不经过模型生成、逐字节固定），且仅单聊管理员可用，
 * 命中即宿主直答——不经 LLM、不创建 SDK 会话、不受轮超时约束。
 */

export type SystemCommandName = "update" | "restart";

/** trim + 小写后全等匹配（无参数形态）；其余文本返回 null（穿透给正常路由）。 */
export function parseSystemCommand(text: string): SystemCommandName | null {
	const t = text.trim().toLowerCase();
	if (t === "/update") return "update";
	if (t === "/restart") return "restart";
	return null;
}


/** /trash 子命令形态（无参/help=摘要、list [N]、restore <entryId>；聊天内无 purge——UC-009 仅 CLI）。 */
export type TrashCommand =
	| { kind: "summary" }
	| { kind: "list"; limit?: number }
	| { kind: "restore"; entryId: string };

const TRASH_ENTRY_ID_RE = /^t-[0-9a-z]+-[0-9a-f]{8}$/i;

/**
 * [新增] /trash 宿主直答解析（纯函数，零副作用）：命中三式之一返回命令对象；其余
 * （非 trash 文本/未知子式/聊天内 purge 越权形态/非法参数）返回 null 穿透正常路由。
 * 大小写不敏感；limit 限 1..99 正整数。
 */
export function parseTrashCommand(text: string): TrashCommand | null {
	const t = text.trim();
	if (!/^\/trash(?:\s|$)/i.test(t)) return null;
	const rest = t.replace(/^\/trash/i, "").trim().toLowerCase();
	if (!rest || rest === "help") return { kind: "summary" };
	const listMatch = /^list(?:\s+(\d{1,2}))?$/.exec(rest);
	if (listMatch) {
		const limit = listMatch[1] !== undefined ? Number(listMatch[1]) : undefined;
		if (limit !== undefined && !(limit >= 1 && limit <= 99)) return null;
		return { kind: "list", limit };
	}
	const restoreMatch = /^restore\s+(\S+)$/.exec(rest);
	if (restoreMatch) {
		const entryId = restoreMatch[1]!;
		if (!TRASH_ENTRY_ID_RE.test(entryId)) return null;
		return { kind: "restore", entryId };
	}
	return null;
}

function fmtTrashBytes(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
	return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

function fmtTrashTime(capturedAt: number): string {
	const d = new Date(capturedAt);
	const p = (n: number) => String(n).padStart(2, "0");
	return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/**
 * [新增] /trash list 回执渲染（与 CLI list 同源消费 TrashEntrySummary——注册表逻辑零复制）。
 * 每条：entryId · 捕获时间 · 大小 · 剩余保留天数 · 原路径清单。
 */
export function renderTrashListReply(entries: Array<{ entryId: string; capturedAt: number; origin: string; bytes: number; expiresInDays: number; originalPaths: string[] }>, retentionDays: number): string {
	if (!entries.length) return `${ICON.info} trash 暂存为空（保留 ${retentionDays} 天）。`;
	const lines = entries.map((e) =>
		`• \`${e.entryId}\` · ${fmtTrashTime(e.capturedAt)} · ${fmtTrashBytes(e.bytes)} · 剩 ${e.expiresInDays} 天 · ${e.originalPaths.join("、")}`);
	return `${ICON.info} trash 暂存 ${entries.length} 条（保留 ${retentionDays} 天）：\n${lines.join("\n")}`;
}

/**
 * [新增] /trash restore 回执渲染（BRD-001 落空文案纪律：成功只给简短回执；
 * 冲突/缺失逐项明示原因，绝不静默丢弃）。
 */
export function renderTrashRestoreReply(outcome: { entryId: string; restored: Array<{ originalPath: string }>; conflicts: Array<{ originalPath: string; reason: string }>; missing?: Array<{ originalPath: string }> }): string {
	const parts: string[] = [];
	if (outcome.restored.length) {
		parts.push(`${ICON.ok} 已恢复 ${outcome.restored.length} 项：${outcome.restored.map((r) => r.originalPath).join("、")}`);
	}
	for (const c of outcome.conflicts) {
		parts.push(`${ICON.warn} 恢复拒绝（零覆盖，条目保留可重试）：${c.originalPath} —— ${c.reason}`);
	}
	for (const miss of outcome.missing ?? []) {
		parts.push(`${ICON.warn} 载荷缺失，无法恢复：${miss.originalPath}`);
	}
	if (!parts.length) return `${ICON.warn} 恢复未产生任何效果（条目 ${outcome.entryId}）。`;
	return parts.join("\n");
}

/**
 * [新增] /trash（无参/help）摘要回执：用法 + 当前统计；关闭态恒等回执（BR-005——
 * 「未启用」明示，无可恢复性承诺字样）。
 */
export function renderTrashSummaryReply(entries: Array<{ bytes: number }>, cfg: { enabled: boolean; retentionDays: number }): string {
	if (!cfg.enabled || !(cfg.retentionDays > 0)) {
		return `${ICON.info} trash 暂存未启用（delete.trash.enabled=false 或 retentionDays=0；合法稳态）。`;
	}
	const bytes = entries.reduce((sum, e) => sum + e.bytes, 0);
	return `${ICON.info} trash 暂存：${entries.length} 条 · ${fmtTrashBytes(bytes)} · 保留 ${cfg.retentionDays} 天。\n`
		+ `用法：/trash list [N]（列表）· /trash restore <ID>（恢复至原路径）。清除请用终端 minipibot trash purge。`;
}


export interface OpsDeps {
	/** /update 的 git 仓库目录 */
	repoDir: string;
	/** /update 拉取的远端 ref（origin/<ref>） */
	updateRef: string;
	/** 触发服务重启。注入侧负责延迟执行（先让回复送达再重启），ops 不持有进程副作用。 */
	restart?: (reason: SystemCommandName) => void | Promise<void>;
	/** 服务启动成功后才清理应用更新备份。 */
	verifyRestart?: boolean;
	/**
	 * 重启方式说明（注入侧按部署形态解析，如「将执行 restart.sh」）；缺省用通用文案。
	 * 可传惰性函数：解析依赖 launcher.pid（start.sh 在进程稳定窗口后才写），装配期解析
	 * 会把脚本托管部署误判成 daemon——调度时取值才准确（2026-12-07）。
	 */
	restartLabel?: string | (() => string | undefined);
	/** 更新已安装的私有运行时，读取当前检出的应用版本所需依赖。 */
	refreshRuntime?: () => Promise<string>;
	stateDir?: string;
	compiledExecutable?: string;
	preserveDevDependencies?: boolean;
	/** 安装私有运行时的测试注入点。 */
	installRuntime?: typeof installRuntime;
	/** 步骤进度播报（进入每个更新步骤时触发，供通道流式气泡实时覆写——2026-12-22 实发：
	 * /update 全程静默 2 分钟，用户误判未生效而重发。回调异常绝不影响更新主流程。 */
	onStep?: (step: string) => void;
	/** 预构建产物拉取（BRD-013 R7.4）的测试注入点；缺省读 MINIPIBOT_UPDATE_ARTIFACT_URL 走真实现。 */
	fetchPrebuilt?: typeof fetchPrebuiltArtifact;
	/** 外部命令执行（测试可注入 fake）；固定 argv，不经 shell。 */
	run?: (cmd: string, args: string[], timeoutMs: number, cwd?: string) => Promise<{ stdout: string; stderr: string }>;
}

/** /status 的 Version 行：package.json 版本号为主；git 检出时附短哈希（部署追溯），非 git/缺文件尽力回落，不抛。 */
export function readAppVersion(repoDir: string): string {
	let version = "";
	try {
		const pkg = JSON.parse(fs.readFileSync(path.join(repoDir, "package.json"), "utf8")) as { version?: unknown };
		if (typeof pkg.version === "string" && pkg.version) version = pkg.version;
	} catch { /* package.json 缺失或损坏 → git 哈希兜底 */ }
	try {
		const short = execFileSync("git", ["-C", repoDir, "rev-parse", "--short", "HEAD"], {
			timeout: 3_000, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"],
		}).trim();
		if (short) return version ? `${version} (${short})` : short;
	} catch { /* 非 git 检出 */ }
	return version || "未知";
}

export function sourceUpdateDeps(config: AppConfig, compiledExecutable?: string): Pick<OpsDeps, "repoDir" | "updateRef" | "stateDir" | "compiledExecutable" | "preserveDevDependencies"> {
	return {
		repoDir: config.repoDir, updateRef: config.updateRef, stateDir: config.stateDir, compiledExecutable,
		// BRD-042 R5：dev 依赖保留 = selfRepair 既有口径 ∪ update.preserveDevDependencies /
		// MINIPIBOT_UPDATE_PRESERVE_DEV——本机兼做开发机时 /update 的 npm ci 不再以
		// --omit=dev 清掉 devDependencies（tsc 消失，2026-12-22 两次实发）。
		preserveDevDependencies: config.selfRepair.enabled || config.updatePreserveDevDependencies,
	};
}

const DEFAULT_RUN = (cmd: string, args: string[], timeoutMs: number, cwd?: string) => {
	// run() 边界传逻辑命令 "npm"（注入 fake 与既有断言稳定）；真实执行翻译为平台形态——
	// Windows 的 npm 是 npm.cmd（execFile 禁止无 shell 直启 .cmd/.bat），改经当前 node
	// 直跑随 Node 安装的 npm-cli.js，argv 语义不变、不经 shell。其余命令原样执行。
	if (cmd === "npm") {
		const npm = npmInvocation();
		cmd = npm.cmd;
		args = [...npm.preArgs, ...args];
	}
	return execFileP(cmd, args, { cwd, timeout: timeoutMs, killSignal: "SIGKILL", maxBuffer: 4 * 1024 * 1024, encoding: "utf8" });
};

const truncate = (s: string, n = 1500): string =>
	s.length > n ? `${s.slice(0, n)}…(truncated, ${s.length} chars)` : s;

const GIT_TIMEOUT_MS = 120_000;
const NPM_TIMEOUT_MS = 600_000;

/** 运维脚本随二进制分发（docs/INSTALL.md「更新应用」：复制新编译的 minipibot 和脚本到安装目录）。 */
/**
 * 复制运维脚本到二进制安装目录（~/.minipibot/bin）并保持 755。
 * best-effort：单文件失败 warn 跳过（旧脚本与新二进制兼容，不因脚本复制中断更新）；
 * boot-guard.sh 一并分发，start.sh 的自修看门狗检测（相邻目录）才能对脚本部署生效。
 */
export function copyOpsScripts(repoDir: string, installDir: string, scripts: readonly string[] = opsScriptsForPlatform(), stageDir?: string): { copied: string[]; failed: string[] } {
	const copied: string[] = [];
	const failed: string[] = [];
	const win32 = platformId() === "win32";
	fs.mkdirSync(installDir, { recursive: true });
	// 暂存目录收敛：传 stageDir（<stateDir>/tmp）时在 tmp/ 下建，崩溃残留随 tmp-cleanup 回收，
	// 不再以 .minipibot-scripts-* 散落在安装目录（bin/）；缺省保持旧同级暂存行为（兼容）。
	if (stageDir) fs.mkdirSync(stageDir, { recursive: true, mode: 0o700 });
	const stage = fs.mkdtempSync(stageDir ? path.join(stageDir, ".minipibot-scripts-") : path.join(installDir, ".minipibot-scripts-"));
	try {
		for (const name of scripts) {
			const dest = path.join(installDir, name);
			const src = path.join(repoDir, "scripts", name);
			try {
				if (!fs.existsSync(src) || !fs.statSync(src).isFile()) continue;
				const candidate = path.join(stage, name);
				fs.copyFileSync(src, candidate);
				if (!win32) fs.chmodSync(candidate, 0o755);
				atomicReplace(candidate, dest);
				copied.push(name);
			} catch (err) {
				log.warn("[ops] 运维脚本复制失败（跳过）", name, err);
				failed.push(name);
			}
		}
	} finally {
		try { fs.rmSync(stage, { recursive: true, force: true }); }
		catch (error) { log.warn("[ops] 无法清理运维脚本暂存目录", error); }
	}
	return { copied, failed };
}

/**
 * 门禁 + 分发：命中系统命令返回回复文案（调用方直接回复，不再进路由）；
 * 未命中或群聊返回 null（穿透给 router——群聊无工具，模型自然无法执行）。
 * 门禁：仅单聊 + 管理员（MINIPIBOT_ADMIN_USERIDS）；单聊非管理员回固定权限文案。
 */
export async function systemCommandReply(
	text: string,
	sender: { userid: string; isGroup: boolean },
	admins: string[],
	deps: OpsDeps,
): Promise<string | null> {
	const name = parseSystemCommand(text);
	if (!name || sender.isGroup) return null;
	if (!admins.includes(sender.userid)) {
		log.warn("[ops] denied", { cmd: name, userid: sender.userid });
		return "仅管理员可使用系统命令（/update、/restart）。";
	}
	log.info("[ops] system command", { cmd: name, userid: sender.userid });
	if (name === "update") return runUpdate(deps);
	const refused = restartRefusal(deps);
	if (refused) return refused;
	try {
		await triggerRestart(deps);
		return restartReply(deps);
	} catch (error) {
		return restartError(error);
	}
}

/** /restart：立即触发注入的 restart（注入侧延迟退出，保证回复先送达）。 */
export function runRestart(deps: OpsDeps): string {
	const refused = restartRefusal(deps);
	if (refused) return refused;
	void triggerRestart(deps).catch(restartError);
	return restartReply(deps);
}

function restartReply(deps: OpsDeps): string {
	const label = typeof deps.restartLabel === "function" ? deps.restartLabel() : deps.restartLabel;
	const via = label ? `，${label}` : "";
	return `${ICON.retry} 重启指令已接受${via}，服务将在数秒内重启（Pi 上约 5 秒后恢复）。`;
}

function restartError(error: unknown): string {
	log.error("[ops] restart failed", error);
	return `${ICON.error} 无法重启服务：${readableError(error)}`;
}

function restartRefusal(deps: OpsDeps): string | undefined {
	try {
		if (updateInFlight || (deps.stateDir && hasPendingUpdate(deps.stateDir))) return `${ICON.queue} 应用更新尚未结束，暂不能重启。`;
		if (restartInFlight) return `${ICON.queue} 重启已在进行中。`;
		if (!deps.restart) return `${ICON.error} 当前入口无法重启服务。`;
	} catch (error) { return restartError(error); }
}

let restartInFlight = false;

async function triggerRestart(deps: OpsDeps): Promise<void> {
	restartInFlight = true;
	try { await deps.restart?.("restart"); }
	finally { restartInFlight = false; }
}

/**
 * /update 由宿主串行执行。应用依赖和二进制保留备份，私有运行时通过版本指针切换。
 */
let updateInFlight = false;

export async function runUpdate(deps: OpsDeps): Promise<string> {
	if (updateInFlight) {
		log.warn("[ops] update refused (already running)");
		return `${ICON.queue} 更新已在进行中，请等待本次 /update 结束后再试。`;
	}
	if (restartInFlight) return `${ICON.queue} 重启已在进行中，请在服务恢复后更新。`;
	updateInFlight = true;
	try {
		const stateDir = deps.stateDir;
		if (stateDir) await recoverInterruptedUpdate(stateDir);
		const result = await (stateDir
			? withRuntimeLock(stateDir, () => doRunUpdate(deps))
			: doRunUpdate(deps));
		if (typeof result === "string") return result;
		const { steps, awaitingBoot } = result;
		if (!deps.restart) return `${ICON.ok} 更新完成：\n${steps.join("\n")}\n应用将在下次启动时生效。`;
		try {
			await deps.restart("update");
		} catch (error) {
			if (stateDir && awaitingBoot) {
				try { await rollbackPendingUpdateBoot(stateDir, { updateId: awaitingBoot }); }
				catch (rollbackError) { return `${restartError(error)}\n回滚失败：${String(rollbackError)}`; }
			}
			return restartError(error);
		}
		const label = typeof deps.restartLabel === "function" ? deps.restartLabel() : deps.restartLabel;
		const via = label ? `，${label}` : "";
		if (stateDir && awaitingBoot) {
			const tx = readUpdateTransaction(stateDir);
			if (tx?.id === awaitingBoot && tx.phase === "rolled_back") return `${ICON.error} 更新后的服务未能启动，已回滚。`;
			if (tx?.id === awaitingBoot && tx.phase === "awaiting_boot") {
				return `${ICON.retry} 更新已安装${via}，等待服务启动验证。\n${steps.join("\n")}`;
			}
			return `${ICON.ok} 更新完成，服务已通过启动验证。\n${steps.join("\n")}`;
		}
		return `${ICON.ok} 更新完成：\n${steps.join("\n")}\n${ICON.retry} 重启中${via}，服务将在数秒内重启。`;
	} catch (error) {
		return `${ICON.error} 无法开始更新：${readableError(error)}`;
	} finally {
		updateInFlight = false;
	}
}

async function doRunUpdate(deps: OpsDeps): Promise<string | { steps: string[]; awaitingBoot?: string }> {
	const run = deps.run ?? DEFAULT_RUN;
	const git = (args: string[]) => run("git", ["-C", deps.repoDir, ...args], GIT_TIMEOUT_MS);
	const checkTree = async (): Promise<string | undefined> => {
		const status = (await git(["status", "--porcelain", "--untracked-files=all"])).stdout.trim();
		if (!status) return undefined;
		const files = status.split("\n").slice(0, 10).join("\n");
		log.warn("[ops] update refused (dirty tree)", { repo: deps.repoDir });
		return `${ICON.error} 工作树有未提交改动，/update 拒绝执行：\n${files}\n请先提交或保存改动。`;
	};
	const steps: string[] = [];
	let step = "环境检查";
	// 进入每个步骤即播报（首帧秒回，杜绝长步骤静默）；回调抛错不影响更新主流程。
	const setStep = (next: string): void => {
		step = next;
		try { deps.onStep?.(next); }
		catch (error) { log.warn("[ops] update step notify failed", error); }
	};
	let restoreHead: string | undefined;
	const stateDir = deps.stateDir;
	let tx: UpdateTransaction | undefined;
	const runMutation: NonNullable<OpsDeps["run"]> = (cmd, args, timeout, cwd) => {
		if (deps.run || !stateDir || !tx) return run(cmd, args, timeout, cwd);
		if (cmd === "npm") {
			const npm = npmInvocation();
			return runUpdateCommand(stateDir, tx, npm.cmd, [...npm.preArgs, ...args], timeout, cwd);
		}
		return runUpdateCommand(stateDir, tx, cmd, args, timeout, cwd);
	};
	try {
		const previous = stateDir ? readUpdateTransaction(stateDir) : null;
		if (previous?.phase === "installing" || previous?.phase === "awaiting_boot" || previous?.phase === "rollback_pending") {
			return `${ICON.queue} 上一次应用更新尚未结束。`;
		}
		if (!fs.existsSync(path.join(deps.repoDir, ".git"))) {
			return `${ICON.error} ${deps.repoDir} 不是 git 仓库，/update 不可用（可用 MINIPIBOT_REPO_DIR 指定仓库目录）。`;
		}
		setStep("git status");
		const dirty = await checkTree();
		if (dirty) return dirty;
		const branch = `refs/heads/${deps.updateRef}`;
		const target = `refs/remotes/origin/${deps.updateRef}`;
		setStep("更新分支检查");
		await git(["check-ref-format", branch]);
		setStep("git fetch");
		await git(["fetch", "--no-tags", "origin", `+${branch}:${target}`]);
		steps.push(`git fetch origin ${deps.updateRef} ${STATE.done}`);
		// BRD-012 D2：本地自修提交（autofix/* 合入的本地发布分支提交）默认不 push——
		// 远端版本会替换本地分支尖端；检测到未推送提交时给出提示。
		setStep("版本比对");
		const head = (await git(["rev-parse", "HEAD"])).stdout.trim();
		const remote = (await git(["rev-parse", "--verify", `${target}^{commit}`])).stdout.trim();
		const unpushed = Number((await git(["rev-list", "--count", `${remote}..${head}`])).stdout.trim() || "0");
		if (unpushed > 0) {
			log.warn("[ops] update will discard local commits", { unpushed, repo: deps.repoDir });
			steps.push(`${ICON.warn} 检测到 ${unpushed} 个未推送的本地提交。更新已将应用分支切换至 origin/${deps.updateRef}。`);
		}
		const checkoutChanged = head !== remote;
		if (!checkoutChanged && !deps.refreshRuntime && !stateDir) {
			log.info("[ops] already up to date", { head: head.slice(0, 7) });
			return `${ICON.ok} 已是最新（${head.slice(0, 7)}），无需更新。`;
		}
		const executable = deps.compiledExecutable ? path.resolve(deps.compiledExecutable) : undefined;
		const stamp = stateDir ? appInstallStamp(deps.repoDir, executable) : undefined;
		const installed = stamp !== undefined && previous?.phase === "committed" && previous.revision === remote &&
			previous.repoDir === path.resolve(deps.repoDir) && previous.executable === executable && previous.appStamp === stamp &&
			previous.devDependencies === Boolean(deps.preserveDevDependencies);
		const installApp = checkoutChanged || (!!stateDir && !installed);

		setStep("更新前工作树检查");
		const currentHead = (await git(["rev-parse", "HEAD"])).stdout.trim();
		if (currentHead !== head) return `${ICON.error} 更新期间 HEAD 已变化，请确认版本后重试。`;
		const changed = await checkTree();
		if (changed) return changed;
		if (stateDir) tx = newUpdateTransaction(stateDir, deps.repoDir, head, remote, executable);
		if (checkoutChanged) {
			setStep("git reset");
			restoreHead = head;
			if (tx && stateDir) {
				tx.resetStarted = true;
				writeUpdateTransaction(stateDir, tx);
			}
			await runMutation("git", ["-C", deps.repoDir, "reset", "--keep", remote], GIT_TIMEOUT_MS);
			steps.push(`应用更新至 ${remote.slice(0, 7)}`);
		}
		if (installApp) {
			setStep("npm ci");
			if (tx && stateDir) {
				const modules = path.join(tx.repoDir, "node_modules");
				const backup = updateRepoStage(tx);
				fs.mkdirSync(backup, { mode: 0o700 });
				tx.modulesExisted = fs.existsSync(modules);
				writeUpdateTransaction(stateDir, tx);
				if (tx.modulesExisted) atomicReplace(modules, path.join(backup, "node_modules"));
			}
			const npmArgs = ["ci", deps.preserveDevDependencies ? "--include=dev" : "--omit=dev", "--no-audit", "--no-fund"];
			if (stateDir) npmArgs.push("--cache", path.join(stateDir, "tmp", "npm-cache"));
			await runMutation("npm", npmArgs, NPM_TIMEOUT_MS, deps.repoDir);
			steps.push("应用依赖已安装");
		}
		let candidate: string | undefined;
		if (tx && executable && installApp) {
			setStep("构建 MiniPiBot 二进制");
			const dir = updateBinStage(tx);
			fs.mkdirSync(dir, { mode: 0o700 });
			candidate = path.join(dir, platformId() === "win32" ? "minipibot.mjs" : "minipibot");
			// BRD-013 R7.4：产物源（MINIPIBOT_UPDATE_ARTIFACT_URL）已配置时先试预构建产物——
			// 命中即跳过设备端 bun 编译（/update 最重一步）；模块绝不 throw，任一步失败
			// 回 { fallback }，此处记 warn 走原编译路径（现有能力零回退）。未配置 = 行为不变。
			const artifactBase = process.env.MINIPIBOT_UPDATE_ARTIFACT_URL;
			let prebuilt = false;
			if (artifactBase && artifactBase.trim()) {
				const art = await (deps.fetchPrebuilt ?? fetchPrebuiltArtifact)({ baseUrl: artifactBase, stageDir: dir, expectedRev: remote });
				if ("candidate" in art) {
					candidate = art.candidate;
					prebuilt = true;
					steps.push("已拉取预构建产物（跳过本地编译）");
				} else {
					steps.push(`${ICON.warn} 预构建产物不可用（${art.fallback}），回退本地编译`);
				}
			}
			if (!prebuilt) {
				await runMutation(process.execPath, [path.join(deps.repoDir, "scripts/build-bin.mjs"), `--outfile=${candidate}`], NPM_TIMEOUT_MS, deps.repoDir);
			}
			// 产物是 node shebang 的 JS 文件——经 node 冒烟（win32 无法直接 execFile .mjs；node 忽略 shebang）。
			// 预构建来源同样冒烟：sha256/REV 校验之外仍 prove-it-works，坏产物不进部署位。
			await runMutation(process.execPath, [candidate, "help"], 30_000, deps.repoDir);
			tx.executableBefore = fileStamp(executable);
			fs.copyFileSync(executable, path.join(dir, "previous"), fs.constants.COPYFILE_EXCL);
			tx.scripts = backupOpsScripts(deps.repoDir, path.dirname(executable), dir);
		} else if (tx && installApp && !executable) {
			// 构建分支被跳过的唯一缺因是 executable 未解析到：如实披露，杜绝「更新成功但二进制陈旧」的静默结果。
			steps.push(`${ICON.warn} 未定位到已部署二进制（MINIPIBOT_COMPILED_EXECUTABLE 与部署记录均无），本次未构建/替换二进制；二进制部署请先设 MINIPIBOT_COMPILED_EXECUTABLE 或先启动服务生成部署记录`);
		}
		if (stateDir && tx) {
			setStep("Pi 运行时与扩展");
			const pending = tx;
			if (candidate) {
				// 自投递缺口收口（2026-12-22 实发：E404 修复已上 main，旧进程仍以内存态旧代码
				// 执行运行时安装而失败——/update 的每一步必须用目标版本代码，修复自身才能随
				// 本次 /update 生效）。新二进制在场：经新 dist 子进程安装（runMutation 登记
				// worker，本进程死亡可被恢复逻辑收割）；--in-update 免锁免 pending 门——
				// 运行时锁由本进程持有，pending 事务也是本进程所有。
				pending.runtimeMayHaveChanged = true;
				writeUpdateTransaction(stateDir, pending);
				const installed = await runMutation(
					process.execPath,
					[candidate, "pi", "update", "--manifest", path.join(deps.repoDir, "deploy/pi-runtime.json"), "--in-update"],
					NPM_TIMEOUT_MS + 120_000, deps.repoDir,
				);
				steps.push(installed.stdout.trim() || "Pi 运行时与扩展已安装");
			} else {
				// 无新二进制（同 HEAD 修复安装 / 部署位未解析）：进程内安装，行为不变。
				steps.push(await (deps.installRuntime ?? installRuntime)(stateDir, {
					update: true,
					manifest: path.join(deps.repoDir, "deploy/pi-runtime.json"),
				}));
			}
			// 二进制替换与运维脚本分发统一在运行时安装成功后执行（原 beforeActivate 主体）；
			// 指针切换先行于替换的失败窗口由事务回滚覆盖（runtimeBefore / executableBefore）。
			pending.executableBackedUp = Boolean(executable && candidate);
			writeUpdateTransaction(stateDir, pending);
			if (executable && candidate) {
				atomicReplace(candidate, executable);
				// win32：.exe → .mjs 内容替换令既有计划任务 Command 失效，按新 XML 幂等重注册。
				if (platformId() === "win32" && stateDir) {
					const { refreshWindowsTask } = await import("./service-install.ts");
					const refreshed = await refreshWindowsTask({ stateDir });
					if (refreshed.code !== 0) steps.push(`${ICON.warn} 计划任务重注册失败：${refreshed.output}`);
				}
				const installDir = path.dirname(executable);
				const scripts = opsScriptsForPlatform().filter((name) => pending.scripts?.[name] !== undefined);
				// 暂存目录收敛（分支增量）：stageDir 指 <stateDir>/tmp，崩溃残留随 tmp-cleanup 回收。
				const { copied, failed } = copyOpsScripts(deps.repoDir, installDir, scripts, stateDir ? path.join(stateDir, "tmp") : undefined);
				if (copied.length) steps.push(`运维脚本已更新至 ${installDir}（${copied.join("、")}）`);
				if (failed.length) steps.push(`${ICON.warn} 运维脚本复制失败：${failed.join("、")}（沿用旧版本，不影响本次更新）`);
			}
			pending.appStamp = appInstallStamp(deps.repoDir, executable);
			pending.devDependencies = Boolean(deps.preserveDevDependencies);
			log.info("[ops] update installed", { ref: deps.updateRef, revision: remote, steps: steps.join(" | ") });
			if (deps.verifyRestart && deps.restart) {
				writeUpdateTransaction(stateDir, { ...pending, phase: "awaiting_boot" });
				return { steps, awaitingBoot: pending.id };
			}
			finishUpdateTransaction(stateDir, pending, "committed");
		} else if (deps.refreshRuntime) {
			setStep("Pi 运行时与扩展");
			steps.push(await deps.refreshRuntime());
		}
	} catch (err) {
		const detail = err as { stderr?: string; stdout?: string; message?: string };
		const text = readableError(err) + "\n" + [detail.stderr, detail.stdout].filter(Boolean).join("\n");
		let recovery = "";
		try {
			if (stateDir && tx) await restoreUpdateTransaction(stateDir, tx, deps.run ? git : undefined);
			else if (restoreHead) await git(["reset", "--keep", restoreHead]);
		} catch (rollbackError) {
			recovery = `\n回滚失败：${readableError(rollbackError)}`;
		}
		log.error("[ops] update failed", { step, detail: truncate(text, 500), recovery });
		return `${ICON.error} 更新在「${step}」失败，未重启：\n\`\`\`\n${truncate(text)}${recovery}\n\`\`\``;
	}
	return { steps };
}

function backupOpsScripts(repoDir: string, installDir: string, stage: string): UpdateTransaction["scripts"] {
	const saved: NonNullable<UpdateTransaction["scripts"]> = {};
	const backups = path.join(stage, "scripts");
	fs.mkdirSync(backups, { mode: 0o700 });
	for (const name of opsScriptsForPlatform()) {
		if (!fs.existsSync(path.join(repoDir, "scripts", name))) continue;
		const dest = path.join(installDir, name);
		try {
			const info = fs.lstatSync(dest, { throwIfNoEntry: false });
			if (info && !info.isFile() && !info.isSymbolicLink()) throw new Error("目标不是运维脚本文件");
			if (info) fs.cpSync(dest, path.join(backups, name), { verbatimSymlinks: true });
			saved[name] = Boolean(info);
		} catch (error) { log.warn("[ops] 运维脚本无法备份，保留现有版本", name, error); }
	}
	return saved;
}
