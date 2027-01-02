import { readableError } from "../infra/error-message.ts";
/**
 * BRD-016 R1/R2：CLI 主入口——全局参数解析 → 懒加载分发 → 退出码收口。
 *
 * 懒加载不变量（R1.2/D5）：本文件只静态导入 framework/output 与**轻量**命令模块元数据；
 * 重模块（serve/WeCom SDK/Pi SDK/ModelRuntime）只允许出现在各命令 run() 内的动态 import
 * 中。分发表使用**字面量箭头函数**（D5）——bun build 可静态分析打包，运行时才加载模块体。
 *
 * `self-repair` 命令在配置加载前拦截（BRD-012：坏配置不能堵死回滚通道，零 SDK 依赖）。
 * `gateway mcp-stdio` 由 dist/minipibot 入口（bin-entry.ts）最早分派直跑薄壳（D3）；
 * 源码形态（dev/`--experimental-strip-types` 直拉本入口）走 gateway 命令的懒加载分支兜底。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EXIT, matchCommand, parseGlobalFlags, renderHelp, type CliCommand, type CliIo, defaultIo } from "./framework.ts";
import { Out } from "./output.ts";
import { loadConfig, resolveDefaultRepoDir } from "../config/config.ts";
import { platformId } from "../infra/platform.ts";

type LoadedModule = { commands: CliCommand[] } | { command: CliCommand };

/** R1.2/D5：命令 → 模块加载器（字面量 import，保证 bun build 完整打包且运行时按需懒加载）。 */
const LOADERS = {
	service: (): Promise<LoadedModule> => import("./commands/service.ts"),
	config: (): Promise<LoadedModule> => import("./commands/config.ts"),
	chat: (): Promise<LoadedModule> => import("./commands/chat.ts"),
	"ops-state": (): Promise<LoadedModule> => import("./commands/ops-state.ts"),
	tmp: (): Promise<LoadedModule> => import("./commands/tmp.ts"),
	backup: (): Promise<LoadedModule> => import("./commands/backup.ts"),
	runlog: (): Promise<LoadedModule> => import("./commands/runlog.ts"),
	review: (): Promise<LoadedModule> => import("./commands/review.ts"),
	// [修改] LOADERS 增加 trash 加载器（./commands/trash.ts，懒加载不变量同款——轻命令
	// 零重模块加载）；COMMANDS 表 tmp 域之后注册 trash。purge 默认演练，--yes 才实删
	// （BR-018）；restore 仅消费 trash.ts 模块（BR-016/017 由模块侧零覆盖语义保证）。
	// 用例文档：docs/domains/002-reversible-deletion/usecases/003-restore-observability/usecase.md
	trash: (): Promise<LoadedModule> => import("./commands/trash.ts"),
	evolution: (): Promise<LoadedModule> => import("./commands/evolution.ts"),
	doctor: (): Promise<LoadedModule> => import("./commands/doctor.ts"),
	pi: (): Promise<LoadedModule> => import("./commands/pi.ts"),
	skill: (): Promise<LoadedModule> => import("./commands/skill.ts"),
	memory: (): Promise<LoadedModule> => import("./commands/memory.ts"),
	gateway: (): Promise<LoadedModule> => import("./commands/gateway.ts"),
	swarm: (): Promise<LoadedModule> => import("./commands/swarm.ts"),
} as const;

type LoaderKey = keyof typeof LOADERS;

/** 按需懒加载命令代理：help/version/未知命令完全不加载任何命令模块体（R1.2）。 */
function lazy(moduleKey: LoaderKey, meta: Omit<CliCommand, "run">): CliCommand {
	return {
		...meta,
		run: async (ctx) => {
			const mod = await LOADERS[moduleKey]();
			const target = "command" in mod
				? (mod.command.name === meta.name ? mod.command : undefined)
				: mod.commands.find((c) => c.name === meta.name);
			if (!target) throw new Error(`内部错误：模块 ${moduleKey} 未导出命令 ${meta.name}`);
			return target.run(ctx);
		},
	};
}

/** 顶层命令元数据表（零重模块静态导入）。 */
export const COMMANDS: CliCommand[] = [
	// service 域
	lazy("service", { name: "start", summary: "启动服务（systemd → systemctl；否则内置守护进程；编译二进制回退前台运行）" }),
	lazy("service", { name: "run", summary: "前台运行服务（SIGTERM/SIGINT 优雅退出）" }),
	lazy("service", { name: "stop", summary: "停止服务（控制通道优雅关停优先，SIGTERM 兜底）" }),
	lazy("service", { name: "restart", summary: "重启服务（改配置/代码后必须执行）" }),
	lazy("service", { name: "status", summary: "查看运行状态（pid/后端/版本/上次退出归因/模型/通道/Gateway）", options: [{ name: "--json", boolean: true, description: "结构化状态载荷" }] }),
	lazy("service", { name: "logs", summary: "查看服务日志尾部（默认 50 行）", usage: "[-n 条数] [-f|--follow] [--level debug|info|warn|error] [--source main|restart]" }),
	lazy("service", { name: "update", summary: "本机更新（git fetch → reset → npm ci → 运行时刷新 → 重启）", usage: "[--dry-run] [--no-restart]" }),
	lazy("service", { name: "version", summary: "打印版本信息", options: [{ name: "--json", boolean: true, description: "结构化版本载荷" }] }),
	lazy("service", { name: "service", summary: "服务托管（按平台解析：systemd / launchd / 任务计划程序 / 内置守护进程）", usage: "service <install|uninstall|start|stop|restart|status>" }),
	// chat / ask（heavy）
	lazy("chat", { name: "chat", heavy: true, summary: "本机终端与 bot 对话（持久会话、流式输出、/exit 退出）", usage: "[--fresh] [--model <provider/id>] [--thinking <档位>]" }),
	lazy("chat", { name: "ask", aliases: [], heavy: true, summary: "非交互单轮问答（默认无工具纯问答；管道友好，退出码 0/1）", usage: "[提问] [--tools|--no-tools] [--session <名称>] [--timeout <秒>] [--json]" }),
	// config / setup 域
	lazy("config", { name: "model", summary: "模型目录管理（models.json + 生效列表 + 角色键）", usage: "[list | set <p> <m> | set-vision <p>/<m> | set-image <p>/<m> | set-fallback <p>/<m> | set-review <p>/<m> | clear-vision | clear-image | clear-fallback | clear-review | add-provider <n> | add-model <p> <m> | import <文件> | remove <p>]" }),
	lazy("config", { name: "channel", summary: "通道配置（企微智能机器人凭据/开关/配对）", usage: "<wecom> [pair <配对码> | --bot-id ID | --secret SECRET | --notify-chatid ID | --enable | --disable]" }),
	lazy("config", { name: "job", summary: "定时任务管理（run 手动试跑会加载模型运行时）", usage: "[list | add <name> --every <间隔> --prompt <文本> | remove <name> | run <name> [--notify]]" }),
	lazy("config", { name: "hook", summary: "钩子管理（hooks.json；改完即生效）", usage: "[list | add <id> --event <事件> (--cmd <程序> | --url <https://…>) | remove <id>]" }),
	lazy("config", { name: "config", summary: "配置文件、开关与 config.json 运营参数", usage: "[files | switches [<k>] | check [--set <k> <v> | --unset <k>]... [--jobs] | show | get <k> | set <k> <v> | unset <k>]" }),
	lazy("config", { name: "project", summary: "自修项目注册表管理（BRD-012）", usage: "[list | add | show | remove]" }),
	lazy("config", { name: "workspace", summary: "编码工作区管理（workspaces.json；全量安全校验）", usage: "[list | add <别名> <绝对路径> | remove <别名>]" }),
	lazy("config", { name: "sandbox", summary: "编码沙箱查看与永久授权撤销（BRD-004）", usage: "[status | mounts | revoke <路径>]" }),
	lazy("config", { name: "admin", summary: "管理员查看/配对/移除（env ∪ pairings.json 动态并集）", usage: "[list | pair <配对码> | remove <userid>]" }),
	lazy("config", { name: "setup", summary: "兼容入口：模型/通道/任务/钩子/项目/A2A/ACP/config 配置（交互终端直接运行进入分步模型配置向导）", usage: "[wizard | --set <provider> <modelId> | --add-provider <name> | --add-model <provider> <modelId> | --import-models <文件> | --remove <provider> | job|hook|channel|config|project|gateway|a2a|acp ...]" }),
	// skill / memory / ops-state / evolution / gateway / doctor / pi
	lazy("skill", { name: "skill", summary: "skill 管理：list/install/show/remove/versions/rollback", usage: "skill <list | install <目录|gitURL> | show <name> | remove <name> | versions [name] | rollback <name>>" }),
	lazy("memory", { name: "memory", summary: "长期记忆运维：status/list/search/clear/reindex（BRD-011 同源）", usage: "memory <status | list --scope <chatKey> | search <关键词> [--scope <chatKey>] | clear --scope <chatKey> | reindex>" }),
	lazy("ops-state", { name: "session", summary: "会话目录查看与清理（运行中服务拒绝 clear——D4）", usage: "session <list | clear --scope <chatKey> | --all [--yes]>" }),
	lazy("ops-state", { name: "approval", summary: "持久审批管理（approval.always + approval.rules）", usage: "approval <list | revoke <序号|rule-id> | clear [--yes]>" }),
	lazy("ops-state", { name: "task", summary: "工作单查看与离线取消（BRD-005）", usage: "task <list | status [id] | cancel <id>>" }),
	lazy("tmp", { name: "tmp", summary: "tmp/ 临时目录占用查看与手动清理（BRD-018 F2；clean 与每日 sweeper 同语义）", usage: "tmp <status | clean [--days N] [--yes]>" }),
	lazy("review", { name: "review", summary: "评审器校准：历史评审回执的契约合规体检（BRD-059 R5，只读）", usage: "review audit [--limit N]" }),
	lazy("runlog", { name: "runlog", summary: "编码类 run 的事件时间线与重放预演（BRD-059 R1，只读）", usage: "runlog <list [--limit N] | show <runId> [--from N] | replay <runId> [--from N]>" }),
	lazy("backup", { name: "backup", summary: "备份状态、校验完整性并恢复到新目录", usage: "backup <create [--sessions] [--include-credentials] | list | verify ID | restore ID [--dry-run | --to DIR --yes]> [--dir DIR]" }),
	lazy("trash", { name: "trash", summary: "删除暂存条目查看/恢复/清除（trash 未启用时提示未启用）", usage: "trash <list [N] | restore <entryId> | purge [--yes]>" }),
	lazy("evolution", { name: "evolution", summary: "进化账本审计与回滚（BRD-012 同源 evolution.jsonl）", usage: "evolution [list [--limit N] | forget <id>]" }),
	lazy("evolution", { name: "reflect", summary: "自修反思挂载点（status/list/show 只读；编排动作指引服务侧）", usage: "reflect [status | list | show <id>]" }),
	lazy("gateway", { name: "gateway", summary: "对外服务网关：status（监听/名单/接入示例）· mcp-stdio（stdio↔loopback 转发薄壳）", usage: "gateway [status | mcp-stdio [--port <端口>] [--token <env 名>]]" }),
	lazy("swarm", { name: "swarm", summary: "bot-swarm-dsh 出站协同桥状态与连通测试（BRD-053）", usage: "swarm <status|test> [--json]", options: [{ name: "--json", boolean: true, description: "输出结构化 JSON" }] }),
	lazy("doctor", { name: "doctor", summary: "体检：环境/配置/服务/磁盘/日志/平台逐项诊断并给建议", usage: "[--fix] [--json]" }),
	lazy("pi", { name: "pi", summary: "私有 Pi 运行时管理（SDK 与扩展安装/切换/卸载）", usage: "pi [list | install [npm:<包>|<本地.tgz|目录>...] | remove <包名>... | update [--extensions] | uninstall]" }),
];

/** 兼容旧入口（test/cli.test.ts 断言不变）：已知命令大小写不敏感，未知/空返回 null。 */
export function parseCommand(argv: string[]): string | null {
	const cmd = (argv[0] ?? "").trim().toLowerCase();
	if (cmd === "help") return "help";
	return COMMANDS.some((c) => c.name === cmd || c.aliases?.includes(cmd)) ? cmd : null;
}

/** --json/--quiet 时短命命令不把库日志混进 stdout（R8.3）：文件日志照常落盘，stdout 镜像关闭。 */
async function quietLogs(config: { stateDir: string; logMaxBytes: number; logFiles: number }, flags: { json: boolean; quiet: boolean }): Promise<void> {
	if (!flags.json && !flags.quiet) return;
	const { log } = await import("../infra/logger.ts");
	log.init({
		dir: path.join(config.stateDir, "logs"),
		level: (process.env.MINIPIBOT_LOG_LEVEL as "debug" | "info" | "warn" | "error") ?? "info",
		maxBytes: config.logMaxBytes,
		maxFiles: config.logFiles,
		mirrorStdout: false,
	});
}

export async function main(argv: string[], io: CliIo = defaultIo()): Promise<number> {
	const { flags, rest } = parseGlobalFlags(argv);
	const out = new Out(io, flags);
	// R1.3：命令动词之前的未知全局 flag → 退出码 2（命令级 flag 在动词之后，不受影响）。
	if (flags.unknown.length) {
		const hint = `未知全局选项: ${flags.unknown.join(" ")}（全局支持 -h/-v/--json/-q/--yes/--state-dir；命令选项请写在命令之后）`;
		io.stderr.write(`${hint}\n`);
		if (flags.json) io.stdout.write(`${JSON.stringify({ ok: false, error: hint }, null, 2)}\n`);
		return EXIT.usage;
	}
	// 全局 -v/--version（不需要配置）。
	if (flags.version && !rest.length) {
		io.stdout.write(`${renderVersion()}\n`);
		return EXIT.ok;
	}
	// --state-dir 临时覆写（在 self-repair 拦截前生效，确保 self-repair 也遵守 --state-dir）。
	if (flags.stateDir) process.env.MINIPIBOT_STATE_DIR = flags.stateDir;
	// BRD-012：self-repair 在配置加载前拦截（坏配置不堵死回滚通道；零 SDK 依赖）。
	if ((rest[0] ?? "").trim().toLowerCase() === "self-repair") {
		return await runSelfRepairCli(rest.slice(1), io);
	}
	// help（顶层或任何 --help 无命令时）。
	if (!rest.length || (rest[0] === "help" && rest.length === 1)) {
		io.stdout.write(`${renderHelp(null)}\n`);
		io.stdout.write(renderCommandList());
		return rest.length ? EXIT.ok : EXIT.usage;
	}
	const matched = matchCommand(COMMANDS, rest);
	if (!matched) {
		const hint = `未知命令: ${rest[0]}（minipibot help 查看命令列表）`;
		io.stderr.write(`${hint}\n`);
		if (flags.json) io.stdout.write(`${JSON.stringify({ ok: false, error: hint }, null, 2)}\n`);
		return EXIT.usage;
	}
	// 提取命令动词之后的已知全局 flag（如 `minipibot status --json`、`minipibot admin remove u1 --yes`）。
	const commandArgs: string[] = [];
	for (let i = 0; i < matched.rest.length; i++) {
		const a = matched.rest[i]!;
		if (a === "--") { commandArgs.push(...matched.rest.slice(i + 1)); break; }
		if (a === "--json") { flags.json = true; continue; }
		if (a === "-q" || a === "--quiet") { flags.quiet = true; continue; }
		if (a === "--yes" || a === "-y") { flags.yes = true; continue; }
		if (a === "--state-dir") { flags.stateDir = matched.rest[++i] ?? ""; continue; }
		if (a.startsWith("--state-dir=")) { flags.stateDir = a.slice("--state-dir=".length); continue; }
		commandArgs.push(a);
	}
	if (flags.stateDir) process.env.MINIPIBOT_STATE_DIR = flags.stateDir;
	// 子命令级 --help：渲染该命令用法，退出码 0（R1.3）。
	if (flags.help || commandArgs.some((a) => a === "--help" || a === "-h")) {
		io.stdout.write(`${renderHelp(matched.command, matched.trail.slice(0, -1))}\n`);
		return EXIT.ok;
	}
	// 预检必须在 loadConfig 前运行，避免坏配置阻断诊断，也避免初始化和迁移写盘。
	if (matched.command.name === "config" && commandArgs[0] === "check") {
		const { runConfigCheck } = await import("./commands/config-check.ts");
		return runConfigCheck(commandArgs.slice(1), new Out(io, flags));
	}
	let config;
	try {
		config = loadConfig();
	} catch (err) {
		return out.error(`配置无效（检查 MINIPIBOT_* 环境变量）: ${readableError(err)}`);
	}
	// 重命令不静默库日志（chat/ask/job run 本身有输出语义）；轻命令在 --json/--quiet 下隔离。
	if (!matched.command.heavy) await quietLogs(config, flags);
	try {
		return await matched.command.run({
			io,
			args: commandArgs,
			flags,
			config,
			path: matched.trail,
		});
	} catch (err) {
		return out.error(`minipibot ${(matched.trail.join(" "))} 异常: ${readableError(err)}`);
	}
}

function renderCommandList(): string {
	const lines = COMMANDS.map((c) => `  ${c.name.padEnd(12)}${c.summary}`);
	return `\n命令:\n${lines.join("\n")}\n\n任一命令加 --help 查看子命令与选项；--json 获得机器可读输出。\n`;
}

function renderVersion(): string {
	return `minipibot ${readPkgVersion()} · Node ${process.version} · ${platformId()}/${process.arch}`;
}

declare const MINIPIBOT_PACKAGE_VERSION: string | undefined;

function readPkgVersion(): string {
	if (typeof MINIPIBOT_PACKAGE_VERSION === "string") return MINIPIBOT_PACKAGE_VERSION;
	try {
		const pkgPath = new URL("../../package.json", import.meta.url);
		return (JSON.parse(fs.readFileSync(pkgPath, "utf8")) as { version?: string }).version ?? "unknown";
	} catch { return "unknown"; }
}

/** BRD-012：self-repair 子命令（boot-rollback 零 SDK 负载 / status）。自 cli.ts 原样迁入。 */
async function runSelfRepairCli(argv: string[], io: CliIo): Promise<number> {
	const verb = (argv[0] ?? "").trim().toLowerCase();
	const stateDir = process.env.MINIPIBOT_STATE_DIR || path.join(os.homedir(), ".minipibot");
	const repoDir = process.env.MINIPIBOT_REPO_DIR || resolveDefaultRepoDir(process.cwd());
	if (verb === "boot-rollback") {
		const posArgs = argv.slice(1).filter((a) => !a.startsWith("--"));
		const flagRepairId = /--repair-id[= ](\S+)/.exec(argv.join(" "))?.[1];
		const repairId = flagRepairId ?? (posArgs[0]?.startsWith("rep-") ? posArgs[0] : undefined);
		const reasonArgs = flagRepairId ? posArgs : (repairId ? posArgs.slice(1) : posArgs);
		const reason = reasonArgs.join(" ") || "boot watchdog rollback";
		try {
			const { runBootRollbackCli } = await import("../ops/self-repair-install.ts");
			return await runBootRollbackCli(stateDir, repoDir, reason, repairId);
		} catch (err) {
			io.stderr.write(`[self-repair] ${err}\n`);
			return 1;
		}
	}
	if (verb === "status") {
		const { readTransaction } = await import("../ops/self-repair-store.ts");
		const tx = readTransaction(stateDir);
		io.stdout.write(tx ? `${JSON.stringify(tx, null, 2)}\n` : "无活动自修事务。\n");
		return 0;
	}
	io.stderr.write("用法：minipibot self-repair boot-rollback [repairId] | status\n");
	return EXIT.usage;
}

// 源码模式直跑守卫（编译版由 bin-entry.ts 调用 main）。
if (!process.env.MINIPIBOT_COMPILED_EXECUTABLE && process.argv[1] && import.meta.url === (await import("node:url")).pathToFileURL(path.resolve(process.argv[1])).href) {
	main(process.argv.slice(2))
		.then((code) => process.exit(code))
		.catch((err: unknown) => {
			console.error("[cli]", err);
			process.exit(1);
		});
}
