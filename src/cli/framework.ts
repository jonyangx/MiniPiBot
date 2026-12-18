/**
 * BRD-016 R1：零依赖轻量 CLI 框架（不引入 commander/yargs/oclif）。
 * 只做：声明式命令元数据、argv/flag 解析、子命令 --help 自动渲染、退出码常量、
 * 破坏性操作确认（--yes 护栏，R8.2）。业务规则一律在命令层与领域层。
 *
 * 退出码契约（R1.4）：0 成功 / 1 运行时错误 / 2 参数错误或未知命令（附用法提示）/
 * 3 status 未运行（LSB）或 doctor 存在 error 项。
 */
import type { AppConfig } from "../config/config.ts";

export const EXIT = { ok: 0, error: 1, usage: 2, notRunning: 3 } as const;
export type ExitCode = (typeof EXIT)[keyof typeof EXIT];

/** R8.4：io 注入缝——全量命令单测在内存中运行，不 fork 子进程。 */
export interface CliIo {
	stdin: NodeJS.ReadableStream;
	stdout: NodeJS.WritableStream;
	stderr: NodeJS.WritableStream;
	/** 交互终端判定（破坏性操作无 --yes 时 TTY 询问、非 TTY 拒绝）。 */
	isTTY: boolean;
}

export function defaultIo(): CliIo {
	return { stdin: process.stdin, stdout: process.stdout, stderr: process.stderr, isTTY: process.stdout.isTTY === true };
}

/** 全局 flag 解析结果（R1.3）。 */
export interface CliFlags {
	help: boolean;
	version: boolean;
	json: boolean;
	quiet: boolean;
	yes: boolean;
	/** --state-dir <path>：临时覆写 MINIPIBOT_STATE_DIR（优先级高于环境变量）。 */
	stateDir?: string;
	/** 未知 flag（命令层自行声明之外的全局未知项 → 退出码 2）。 */
	unknown: string[];
}

export interface CliOption {
	name: string;
	/** 布尔 flag（不带值）；false = 取值选项。 */
	boolean?: boolean;
	description: string;
}

export interface CliContext {
	io: CliIo;
	/** 本命令（含子命令路径）之后的剩余参数（flag 已剥离全局项）。 */
	args: string[];
	flags: CliFlags;
	config: AppConfig;
	/** 全局命令路径（如 ["setup", "job"]），用于帮助渲染与错误提示。 */
	path: string[];
}

export interface CliCommand {
	name: string;
	aliases?: string[];
	summary: string;
	/** 命令级 usage 行（帮助里显示；缺省自动生成）。 */
	usage?: string;
	description?: string;
	options?: CliOption[];
	subcommands?: CliCommand[];
	/** 需要加载 AppConfig（绝大多数命令）；false = config 前运行（help/version/self-repair）。 */
	needsConfig?: boolean;
	/** 重命令（加载 Pi SDK / ModelRuntime：chat、ask、job run）——冷启动保证不覆盖（R7）。 */
	heavy?: boolean;
	run: (ctx: CliContext) => Promise<number>;
}

/** 解析全局 flag：遇首个非 flag 位置参数即停止（子命令与位置参数属于命令层）。 */
export function parseGlobalFlags(argv: string[]): { flags: CliFlags; rest: string[] } {
	const flags: CliFlags = { help: false, version: false, json: false, quiet: false, yes: false, unknown: [] };
	const rest: string[] = [];
	for (let i = 0; i < argv.length; i++) {
		const a = argv[i]!;
		if (a === "-h" || a === "--help") flags.help = true;
		else if (a === "-v" || a === "--version") flags.version = true;
		else if (a === "--json") flags.json = true;
		else if (a === "-q" || a === "--quiet") flags.quiet = true;
		else if (a === "--yes" || a === "-y") flags.yes = true;
		else if (a === "--state-dir") flags.stateDir = argv[++i] ?? "";
		else if (a.startsWith("--state-dir=")) flags.stateDir = a.slice("--state-dir=".length);
		else if (a.startsWith("-") && a !== "-") flags.unknown.push(a);
		else { rest.push(...argv.slice(i)); break; }
	}
	return { flags, rest };
}

/** 按命令路径逐级匹配（name/aliases 大小写不敏感）。 */
export function matchCommand(table: CliCommand[], path: string[]): { command: CliCommand; rest: string[]; trail: string[] } | null {
	let list = table;
	let command: CliCommand | undefined;
	const trail: string[] = [];
	let i = 0;
	while (i < path.length) {
		const token = (path[i] ?? "").toLowerCase();
		const next = list.find((c) => c.name === token || c.aliases?.includes(token));
		if (!next) break;
		command = next;
		trail.push(next.name);
		i++;
		if (next.subcommands?.length) {
			list = next.subcommands;
		} else {
			break; // 叶子命令：剩余 token 全部留给命令层（位置参数）
		}
	}
	if (!command) return null;
	return { command, rest: path.slice(i), trail };
}

function usageLine(cmd: CliCommand, trail: string[]): string {
	const head = [...trail, cmd.name].join(" ");
	if (!cmd.usage) {
		const subs = cmd.subcommands?.length ? ` <子命令>` : "";
		return `用法: minipibot ${head}${subs} [选项]`;
	}
	// usage 模板已自带命令名（如 "memory <status | ...>"）则不重复。
	const firstToken = cmd.usage.trim().split(/\s+/)[0] ?? "";
	const body = firstToken === cmd.name ? cmd.usage : `${head} ${cmd.usage}`;
	return `用法: minipibot ${body}`;
}

/** 结构化帮助渲染（R1.3：任一级 `--help` 自动生成）。 */
export function renderHelp(cmd: CliCommand | null, trail: string[] = []): string {
	if (!cmd) {
		return "MiniPiBot CLI\n\n用法: minipibot <命令> [子命令] [选项]\n\n全局选项:\n  -h, --help           显示帮助（任一级命令可用）\n  -v, --version        打印版本信息\n  --json               机器可读 JSON 输出（{ok, data} / {ok:false, error}）\n  --state-dir <path>   临时覆写状态目录（优先于 MINIPIBOT_STATE_DIR）\n  -q, --quiet          静默非必要提示\n  --yes                跳过破坏性操作确认（非交互脚本必传）\n\n命令见 `minipibot help`。\n";
	}
	const lines: string[] = [];
	lines.push(usageLine(cmd, trail));
	lines.push("");
	lines.push(`${cmd.summary}`);
	if (cmd.description) lines.push("", cmd.description);
	if (cmd.subcommands?.length) {
		lines.push("", "子命令:");
		const width = Math.max(...cmd.subcommands.map((s) => s.name.length + (s.aliases?.length ? s.aliases.join("|").length + 1 : 0)));
		for (const s of cmd.subcommands) {
			const label = `${s.name}${s.aliases?.length ? `|${s.aliases.join("|")}` : ""}`;
			lines.push(`  ${label.padEnd(width + 2)} ${s.summary}`);
		}
	}
	const globals: CliOption[] = [
		{ name: "--json", boolean: true, description: "机器可读 JSON 输出" },
		{ name: "-q, --quiet", boolean: true, description: "静默非必要提示" },
		{ name: "--yes", boolean: true, description: "跳过破坏性操作确认（脚本必传）" },
	];
	const opts = [...(cmd.options ?? []), ...globals];
	if (opts.length) {
		lines.push("", "选项:");
		const width = Math.max(...opts.map((o) => o.name.length));
		for (const o of opts) lines.push(`  ${o.name.padEnd(width + 2)} ${o.description}`);
	}
	lines.push("", "通用: -h, --help 显示本帮助；--state-dir <path> 覆写状态目录。");
	return lines.join("\n");
}

/**
 * R8.2：破坏性操作护栏——非 TTY 且无 --yes 一律拒绝（退出码 2）；
 * 交互终端询问确认（默认拒绝）。
 */
export async function confirmDestructive(ctx: CliContext, label: string): Promise<boolean> {
	if (ctx.flags.yes) return true;
	if (!ctx.io.isTTY) {
		ctx.io.stderr.write(` refusal: ${label} 是破坏性操作——非交互环境必须显式传 --yes。\n`);
		return false;
	}
	ctx.io.stdout.write(`${label}？此操作不可撤销。输入 y 确认，其他任意键取消：`);
	const answer = await new Promise<string>((resolve) => {
		const { stdin, stdout } = ctx.io;
		stdout.write("");
		let buf = "";
		const onData = (chunk: Buffer | string) => {
			buf += chunk.toString();
			if (buf.includes("\n")) {
				stdin.removeListener("data", onData);
				resolve(buf.trim().toLowerCase());
			}
		};
		stdin.on("data", onData);
	});
	return answer === "y" || answer === "yes";
}
