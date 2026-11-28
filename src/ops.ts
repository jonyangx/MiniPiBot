import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { log } from "./logger.ts";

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

export interface OpsDeps {
	/** /update 的 git 仓库目录 */
	repoDir: string;
	/** /update 拉取的远端 ref（origin/<ref>） */
	updateRef: string;
	/** 触发服务重启。注入侧负责延迟执行（先让回复送达再重启），ops 不持有进程副作用。 */
	restart: () => void;
	/** 外部命令执行（测试可注入 fake）；固定 argv，不经 shell。 */
	run?: (cmd: string, args: string[], timeoutMs: number) => Promise<{ stdout: string; stderr: string }>;
}

const DEFAULT_RUN = (cmd: string, args: string[], timeoutMs: number) =>
	// 超时必杀（SIGKILL）：忽略 SIGTERM 的子进程不会悬挂 promise，/update 不会永不回复。
	execFileP(cmd, args, { timeout: timeoutMs, killSignal: "SIGKILL", maxBuffer: 4 * 1024 * 1024, encoding: "utf8" });

const truncate = (s: string, n = 1500): string =>
	s.length > n ? `${s.slice(0, n)}…(truncated, ${s.length} chars)` : s;

const GIT_TIMEOUT_MS = 120_000;
const NPM_TIMEOUT_MS = 600_000;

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
	return name === "restart" ? runRestart(deps) : runUpdate(deps);
}

/** /restart：立即触发注入的 restart（注入侧延迟退出，保证回复先送达）。 */
export function runRestart(deps: OpsDeps): string {
	deps.restart();
	return "🔄 重启指令已接受，服务将在数秒内重启（Pi 上约 5 秒后恢复）。";
}

/**
 * /update：AGENTS.md 更新流的命令化（fetch → reset --hard origin/<ref> → npm ci --omit=dev → 重启）。
 * 守卫：必须是 git 仓库；工作树必须干净（防 reset --hard 清掉未提交改动，保护开发机）；
 * 已是最新不重启；任何一步失败报错并不重启（bot 继续跑旧代码，系统未被破坏）。
 * 互斥：更新进行中再次 /update 直接拒绝（并发 git reset + npm ci 会损坏 node_modules；
 * 命令在 router 串行化之外执行，宿主层必须自锁）。
 */
let updateInFlight = false;

export async function runUpdate(deps: OpsDeps): Promise<string> {
	if (updateInFlight) {
		log.warn("[ops] update refused (already running)");
		return "⏳ 更新已在进行中，请等待本次 /update 结束后再试。";
	}
	updateInFlight = true;
	try {
		return await doRunUpdate(deps);
	} finally {
		updateInFlight = false;
	}
}

async function doRunUpdate(deps: OpsDeps): Promise<string> {
	const run = deps.run ?? DEFAULT_RUN;
	const git = (args: string[]) => run("git", ["-C", deps.repoDir, ...args], GIT_TIMEOUT_MS);
	const steps: string[] = [];
	let step = "环境检查";
	try {
		if (!fs.existsSync(path.join(deps.repoDir, ".git"))) {
			return `❌ ${deps.repoDir} 不是 git 仓库，/update 不可用（可用 MINIPIBOT_REPO_DIR 指定仓库目录）。`;
		}
		step = "git status";
		const status = await git(["status", "--porcelain"]);
		if (status.stdout.trim()) {
			const files = status.stdout.trim().split("\n").slice(0, 10).join("\n");
			log.warn("[ops] update refused (dirty tree)", { repo: deps.repoDir });
			return `❌ 工作树有未提交改动，/update 拒绝执行（reset --hard 会清掉它们）：\n${files}\n先提交或确认后重试。`;
		}
		step = "git fetch";
		await git(["fetch", "origin"]);
		steps.push("git fetch origin ✓");
		const target = `origin/${deps.updateRef}`;
		step = "版本比对";
		const head = (await git(["rev-parse", "HEAD"])).stdout.trim();
		const remote = (await git(["rev-parse", target])).stdout.trim();
		if (head === remote) {
			log.info("[ops] already up to date", { head: head.slice(0, 7) });
			return `✅ 已是最新（${head.slice(0, 7)}），无需更新。`;
		}
		step = "git reset";
		await git(["reset", "--hard", target]);
		const newHead = remote.slice(0, 7);
		steps.push(`git reset --hard ${target} → ${newHead} ✓`);
		step = "npm ci";
		await run("npm", ["ci", "--omit=dev", "--prefix", deps.repoDir], NPM_TIMEOUT_MS);
		steps.push("npm ci --omit=dev ✓");
	} catch (err) {
		const detail = err as { stderr?: string; stdout?: string; message?: string };
		const text = [detail.stderr, detail.stdout, detail.message].filter(Boolean).join("\n");
		log.error("[ops] update failed", { step, detail: truncate(text, 500) });
		// stderr 包代码围栏：防仓库内容构造的输出渲染成假"✅" markdown 误导管理员。
		return `❌ 更新在「${step}」失败，未重启（bot 继续运行旧代码）：\n\`\`\`\n${truncate(text)}\n\`\`\``;
	}
	log.info("[ops] updated, restarting", { ref: deps.updateRef, steps: steps.join(" | ") });
	deps.restart();
	return `✅ 更新完成：\n${steps.join("\n")}\n🔄 重启中，服务将在数秒内重启。`;
}
