import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { RISK } from "../src/chat/ui.ts";
import { log } from "../src/infra/logger.ts";
import { normalizeScriptNewlines } from "../src/infra/platform.ts";

/**
 * BRD-014 R5/R6：结构化命令解析、风险分级、副作用判定与影响预览。
 *
 * 设计约束（宿主确定性，零 LLM）：
 * - 副作用判定从 BRD-006 R2 的子串匹配升级为「按 argv/管道段解析出的程序名、
 *   子命令、flag、重定向目标」判定——`tee` 只在作为程序名时算写、`>` 只在
 *   重定向目标不是 /dev/null 时算写、`steep` 不因含 tee 子串而误判；
 * - 风险分级（low/medium/high）供审批卡展示（R6）与批量决策排除（R3：
 *   `/approve all` 不含高风险项）使用；
 * - 影响预览只做只读计算（glob 展开 / git rev-list / 参数罗列），绝不执行目标命令；
 * - 分类永远先于任何智能判定：本模块不改门禁链的敏感/硬拒先行顺序，只服务
 *   reviewer 之后的展示与信封/规则的自动放行排除（删除类与网络外发类永不自动放行）。
 */

/** 单个管道/命令段的解析结果（argv 形态，引号已剥离）。 */
export interface CommandSegment {
	/** 原始段文本（小写化前的原文，截断到 2KB）。 */
	raw: string;
	/** 程序名（basename、小写）。 */
	exec: string;
	/** exec 之后的参数 token（引号已剥离、保持顺序）。 */
	tokens: string[];
	/** 第一个非 flag token（子命令语义，如 git push 的 push）。 */
	subcommand?: string;
	/** flag 集合（- 开头的 token）。 */
	flags: string[];
	/** 重定向（> >> < 2> 2>> &>）。 */
	redirects: { op: string; target: string }[];
	/** 段内含 $( )、反引号或圆括号子 shell——内部内容未解析（保守判定用）。 */
	hasSubshell: boolean;
}

export const MAX_APPROVAL_COMMAND_CHARS = 2048;
const MAX_TOKENS = 256;

/**
 * 顶层拆分命令为管道/顺序段（按 | || && ; \n 切，引号内的分隔符不切）。
 * 无正则回溯风险：纯字符扫描。子 shell 内部的分隔符不切（整段保留、标 hasSubshell）。
 */
export function parseCommandSegments(command: string): CommandSegment[] {
	const segments: CommandSegment[] = [];
	let current = "";
	let quote: string | null = null;
	let escaped = false;
	let parenDepth = 0;
	const flush = (): void => {
		const text = current.trim();
		current = "";
		if (text) segments.push(parseSegment(text));
	};
	for (let i = 0; i < command.length; i++) {
		const ch = command[i]!;
		if (escaped) { current += ch; escaped = false; continue; }
		if (ch === "\\" && quote !== "'") { current += ch; escaped = true; continue; }
		if (quote) {
			current += ch;
			if (ch === quote) quote = null;
			continue;
		}
		if (ch === '"' || ch === "'") { quote = ch; current += ch; continue; }
		if (ch === "(" || ch === "$" && command[i + 1] === "(") {
			if (ch === "$") { current += "$("; i++; parenDepth++; continue; }
			parenDepth++;
			current += ch;
			continue;
		}
		if (ch === ")" && parenDepth > 0) { parenDepth--; current += ch; continue; }
		if (parenDepth > 0) { current += ch; continue; }
		// 顶层分隔符：| || && ; 换行
		if (ch === "|" || ch === ";" || ch === "\n" || ch === "&") {
			// && 与 || 两字符运算符：跳过第二个字符
			if ((ch === "|" || ch === "&") && command[i + 1] === ch) i++;
			// `|` 也可能是重定向之外的用法——顶层按段切（stderr 简写 2>&1 已在段内处理）
			flush();
			continue;
		}
		current += ch;
	}
	flush();
	return segments;
}

const GIT_GLOBAL_VALUE_FLAGS = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--config-env", "--super-prefix"]);
const ENV_ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;
const TRANSPARENT_WRAPPERS = new Set(["env", "command", "nohup", "nice", "time", "sudo", "timeout"]);

/** 剥离前置环境变量赋值与透明包装器（env/command/nohup/nice/time/sudo/timeout），暴露真实程序名。 */
function unwrapArgv(argv: string[]): string[] {
	const out = [...argv];
	for (let guard = 0; guard < 16 && out.length > 0; guard++) {
		while (out.length > 0 && ENV_ASSIGN_RE.test(out[0]!)) out.shift();
		if (!out.length) break;
		const head = (out[0] ?? "").split(/[\\/]/).pop()?.toLowerCase() ?? "";
		if (!TRANSPARENT_WRAPPERS.has(head)) break;
		out.shift();
		// 跳过包装器自身 flag 及常见带参选项（如 timeout 10s / nice -n 5 / sudo -u root / env -u FOO）。
		while (out.length > 0) {
			const tok = out[0]!;
			if (tok === "--") { out.shift(); break; }
			if (head === "env" && ENV_ASSIGN_RE.test(tok)) { out.shift(); continue; }
			if (tok.startsWith("-")) {
				out.shift();
				if (out.length > 0 && (
					(head === "sudo" && ["-u", "-g", "-C", "-D", "-h", "-p", "-r", "-t"].includes(tok))
					|| (head === "nice" && tok === "-n")
					|| (head === "env" && ["-u", "-C", "-S"].includes(tok))
					|| (head === "timeout" && ["-k", "-s", "--kill-after", "--signal"].includes(tok))
				)) out.shift();
				continue;
			}
			if (head === "timeout" && /^\d+(?:\.\d+)?[smhd]?$/i.test(tok)) { out.shift(); continue; }
			break;
		}
	}
	return out;
}

/** 段内解析：tokenize（引号剥离）→ exec/tokens/subcommand/flags/redirects。 */
function parseSegment(raw: string): CommandSegment {
	const hasSubshell = /\$\(|`|\(/.test(raw);
	const clipped = raw.length > MAX_APPROVAL_COMMAND_CHARS ? raw.slice(0, MAX_APPROVAL_COMMAND_CHARS) : raw;
	const tokens: string[] = [];
	const redirects: { op: string; target: string }[] = [];
	let buf = "";
	let quote: string | null = null;
	let escaped = false;
	const pushBuf = (): void => {
		if (buf) tokens.push(buf);
		buf = "";
	};
	for (let i = 0; i < clipped.length; i++) {
		const ch = clipped[i]!;
		if (escaped) { buf += ch; escaped = false; continue; }
		if (ch === "\\" && quote !== "'") { escaped = true; continue; }
		if (quote) {
			if (ch === quote) quote = null; else buf += ch;
			continue;
		}
		if (ch === '"' || ch === "'") { quote = ch; continue; }
		if (/\s/.test(ch)) { pushBuf(); continue; }
		// 重定向运算符（含紧贴写法 2>/dev/null、>>file）；4 字符 2>&1 必须先于短 op 匹配
		// （"2>" 子串会抢先命中，剩余 "&1" 被误判为写盘目标——评审修复 2026-12）
		const four = clipped.slice(i, i + 4);
		const two = clipped.slice(i, i + 2);
		const three = clipped.slice(i, i + 3);
		if (four === "2>&1" || REDIRECT_OPS.has(three) || REDIRECT_OPS.has(two) || ch === ">" || ch === "<") {
			pushBuf();
			// 2>&1 复制语义不算写盘目标
			if (four === "2>&1") { i += 3; continue; }
			const op = REDIRECT_OPS.has(three) ? three : REDIRECT_OPS.has(two) ? two : ch;
			i += op.length;
			// 目标：跳过空白取下一个 token
			while (i < clipped.length && /\s/.test(clipped[i]!)) i++;
			let target = "";
			let tq: string | null = null;
			for (; i < clipped.length; i++) {
				const c = clipped[i]!;
				if (tq) { if (c === tq) tq = null; else target += c; continue; }
				if (c === '"' || c === "'") { tq = c; continue; }
				if (c === "\\" && clipped[i + 1] === "'") { target += "'"; i++; continue; }
				if (/\s/.test(c)) break;
				target += c;
			}
			if (target) {
				// &1/&2 = fd 复制（含空格写法 `2> &1`），不是写盘目标
				if (target !== "&1" && target !== "&2") redirects.push({ op, target });
			}
			continue;
		}
		buf += ch;
	}
	pushBuf();
	const argv = unwrapArgv(tokens.slice(0, MAX_TOKENS));
	const exec = (argv.shift() ?? "").split(/[\\/]/).pop()?.toLowerCase() ?? "";
	const flags: string[] = [];
	let subcommand: string | undefined;
	const rest: string[] = [];
	for (let i = 0; i < argv.length; i++) {
		const tok = argv[i]!;
		if (tok.length > 1 && tok.startsWith("-")) {
			if (!subcommand && exec === "git" && GIT_GLOBAL_VALUE_FLAGS.has(tok) && i + 1 < argv.length) {
				flags.push(`${tok}=${argv[++i]}`);
			} else {
				flags.push(tok);
			}
			continue;
		}
		if (subcommand === undefined) subcommand = tok; else rest.push(tok);
	}
	return { raw: clipped, exec, tokens: [subcommand ?? "", ...rest].filter(Boolean), subcommand, flags, redirects, hasSubshell };
}

/* ---------------- 风险分级（R6） ---------------- */

export type RiskLevel = "low" | "medium" | "high";
export type RiskCategory = "delete" | "network" | "package" | "service" | "write" | "git" | "process" | "read";

export interface RiskAssessment {
	risk: RiskLevel;
	reversible: boolean;
	category: RiskCategory;
	networkEgress?: true;
	destructive?: true;
	/** BRD-035 R4：写目标命中门禁载体（gate-loosening，永不自动放行）。 */
	gateLoosening?: true;
}

/** 写文件类程序（按程序名精确匹配——非子串）。 */
const WRITE_PROGRAMS = new Set(["rm", "rmdir", "unlink", "shred", "truncate", "mv", "cp", "dd", "chmod", "chown", "chgrp", "ln", "install", "mkfifo", "mknod", "rsync"]);
/** 删除类程序（高风险，永不自动放行）。 */
const DELETE_PROGRAMS = new Set(["rm", "rmdir", "unlink", "shred", "truncate", "dd", "shred"]);
/** 网络外发/传输类（永不自动放行）。 */
const NETWORK_PROGRAMS = new Set(["curl", "wget", "scp", "sftp", "ssh", "nc", "netcat", "telnet", "ftp", "rsync"]);
/** 包管理类（写 medium）。 */
const PACKAGE_PROGRAMS = new Set(["npm", "yarn", "pnpm", "pip", "pip3", "apt", "apt-get", "brew", "gem", "cargo", "dpkg", "rpm"]);
const PACKAGE_SUBCOMMANDS = new Set(["install", "i", "add", "uninstall", "remove", "rm", "update", "upgrade", "ci", "link", "global"]);
/** 服务管理类（写 medium）。 */
const SERVICE_PROGRAMS = new Set(["systemctl", "service", "launchctl", "sc", "supervisorctl"]);
const SERVICE_SUBCOMMANDS = new Set(["start", "stop", "restart", "enable", "disable", "mask", "unmask", "kill", "try-restart", "reload"]);
/** git 变更子命令。 */
const GIT_MUTATING = new Set(["push", "reset", "checkout", "clean", "commit", "rebase", "merge", "revert", "cherry-pick", "stash", "tag", "rm", "mv", "apply", "am"]);
/** 进程/系统管理（medium，通常不可逆）。 */
const SYSTEM_PROGRAMS = new Set(["kill", "pkill", "killall", "crontab", "useradd", "usermod", "userdel", "groupadd", "passwd", "mount", "umount", "swapon", "swapoff", "sysctl", "modprobe", "rmmod", "reboot", "shutdown", "halt", "poweroff", "mkfs", "fdisk", "parted"]);
const REDIRECT_OPS = new Set([">>", "2>>", "&>>", "2>&1", "&>", "2>", ">", "<"]);
/** shell 解释器与任意命令执行包装（保守视为高风险/不可逆，禁止自动放行）。 */
const SHELL_EXEC_PROGRAMS = new Set(["sh", "bash", "zsh", "dash", "ksh", "eval", "exec", "xargs"]);

/** 类别优先级：同级风险或多个段共存时，delete/network 永不被 git/write/process 掩盖。 */
const CATEGORY_PRIORITY: Record<RiskCategory, number> = {
	delete: 8,
	network: 7,
	process: 6,
	service: 5,
	package: 4,
	git: 3,
	write: 2,
	read: 1,
};

/** 展开组合短选项（如 -uf -> -u, -f；-i.bak 视为含 -i）。 */
function hasShortFlag(flags: string[], letter: string): boolean {
	return flags.some((f) => f.length >= 2 && f[0] === "-" && f[1] !== "-" && f.slice(1).includes(letter));
}

/** sed 原地编辑（兼容 -i、-i.bak、-Ei、--in-place）。 */
function isSedInPlace(seg: CommandSegment): boolean {
	if (seg.exec !== "sed") return false;
	return seg.flags.some((f) => f.startsWith("--in-place")) || hasShortFlag(seg.flags, "i");
}

/** find 含 -delete / -exec / -execdir / -ok。 */
function isFindMutating(seg: CommandSegment): boolean {
	if (seg.exec !== "find") return false;
	return seg.flags.some((f) => ["-delete", "-exec", "-execdir", "-ok", "-okdir"].includes(f));
}

/* ---------------- BRD-035 R4：门禁载体（gate-loosening，永不自动放行） ---------------- */

/**
 * 门禁载体判定（宿主确定性，两级集合精确匹配，不做语义猜测）：
 * - 唯一文件名（bot 状态目录专属）：basename 命中即判；
 * - 通用文件名（工作区项目可能同名）：basename 命中且路径带 `.minipibot` /
 *   `$MINIPIBOT_STATE_DIR` 线索才判——工作区项目自己的 config.json 不误伤。
 * 只看**写目标**（重定向/tee/cp·mv·install·ln·rsync 目的地/sed -i/dd of=）；
 * 读参数（cat/cp 源）不判——`cat config.json` 照常放行。
 */
const GATE_CARRIER_UNIQUE = new Set(["pairings.json", "approvals-pending.json", "sandbox-grants.json", "channels.json", "models.enabled.json", "skill-proposals.json", "skill-versions.json"]);
const GATE_CARRIER_GENERIC = new Set(["config.json", "projects.json"]);

function isGateCarrierPath(target: string): boolean {
	const lowered = target.toLowerCase();
	const base = lowered.split(/[\\/]/).pop() ?? "";
	if (GATE_CARRIER_UNIQUE.has(base)) return true;
	if (GATE_CARRIER_GENERIC.has(base) && (lowered.includes(".minipibot") || lowered.includes("$minipibot_state_dir"))) return true;
	return false;
}

/** 段级写目标门禁载体判定。 */
function segmentWritesGateCarrier(seg: CommandSegment): boolean {
	for (const r of seg.redirects) {
		if (r.op === "<") continue;
		if (isGateCarrierPath(r.target)) return true;
	}
	if (seg.exec === "tee") {
		if (seg.tokens.some((t) => t && !t.startsWith("-") && isGateCarrierPath(t))) return true;
	}
	if (seg.exec === "dd") {
		const of = seg.tokens.find((t) => t.toLowerCase().startsWith("of="));
		if (of && isGateCarrierPath(of.slice(3))) return true;
	}
	if (seg.exec === "cp" || seg.exec === "mv" || seg.exec === "install" || seg.exec === "ln" || seg.exec === "rsync") {
		const dest = [...seg.tokens].reverse().find((t) => t && !t.startsWith("-"));
		if (dest && isGateCarrierPath(dest)) return true;
	}
	if (isSedInPlace(seg)) {
		if (seg.tokens.some((t) => t && !t.startsWith("-") && isGateCarrierPath(t))) return true;
	}
	return false;
}

/** 脚本文本尽力扫描（免审批路径用：run_adopted_skill 拒写门禁载体，引导走显式审批卡）。 */
export function scriptTouchesGateCarrier(script: string): boolean {
	return normalizeScriptNewlines(script)
		.split("\n")
		.some((line) => line.trim() && parseCommandSegments(line).some(segmentWritesGateCarrier));
}

/** 段级副作用判定（结构化：程序名/子命令/flag/重定向目标）。 */
function segmentHasSideEffect(seg: CommandSegment): boolean {
	// 重定向写盘：> >> 2> &> 目标非 /dev/null 即写（2>&1 已在解析时跳过）。
	for (const r of seg.redirects) {
		if (r.op === "<") continue;
		const target = r.target.toLowerCase();
		if (target !== "/dev/null") return true;
	}
	// tee：只在作为程序名时算写；且目标全部是 /dev/null（丢弃输出）不算写。
	if (seg.exec === "tee") {
		const targets = seg.tokens.filter((t) => t && !t.startsWith("-"));
		return targets.length > 0 && targets.some((t) => t.toLowerCase() !== "/dev/null");
	}
	if (isSedInPlace(seg)) return true;
	if (isFindMutating(seg)) return true;
	if (SHELL_EXEC_PROGRAMS.has(seg.exec)) return true;
	if (DELETE_PROGRAMS.has(seg.exec)) return true;
	if (WRITE_PROGRAMS.has(seg.exec)) return true;
	if (NETWORK_PROGRAMS.has(seg.exec)) {
		// curl 无 -o/-O/-T/--upload-file/-d/-F 时通常只是读（GET）；wget/scp/ssh 一律算。
		if (seg.exec === "curl") {
			const outFlags = seg.flags.some((f) => ["-o", "-O", "-T", "--output", "--upload-file", "-d", "-F", "--form", "--data"].includes(f.toLowerCase()));
			return outFlags || seg.subcommand !== undefined;
		}
		return true;
	}
	if (PACKAGE_PROGRAMS.has(seg.exec) && seg.subcommand !== undefined && PACKAGE_SUBCOMMANDS.has(seg.subcommand)) return true;
	if (seg.exec === "git" && seg.subcommand !== undefined && GIT_MUTATING.has(seg.subcommand)) return true;
	if (SERVICE_PROGRAMS.has(seg.exec) && seg.subcommand !== undefined && SERVICE_SUBCOMMANDS.has(seg.subcommand)) return true;
	if (SYSTEM_PROGRAMS.has(seg.exec)) return true;
	// 子 shell：保守扫描高危险词（删除/格式化/外发）——普通 $(date) 不误伤。
	if (seg.hasSubshell && /\b(rm\s+-[rfR]|dd\s+if=|mkfs|shred\s|curl\s+[^|]*(-o|-T|--upload)|scp\s|rsync\s)/.test(seg.raw)) return true;
	return false;
}

/**
 * 风险分级（R6）：宿主确定性。
 * - high：删除类；`git push --force` / `git reset --hard` / `git clean`；系统级不可逆操作；
 * - medium：写文件（重定向/tee/mv/cp/chmod）、包管理、服务管理、git 变更、网络传输；
 * - low：只读与其余无副作用命令。
 * reversible 供卡片可逆性展示与 /undo 承诺（D7：只有工作区文件操作承诺可撤销）。
 */
export function assessRisk(segments: CommandSegment[]): RiskAssessment {
	let worst: RiskLevel = "low";
	let category: RiskCategory = "read";
	let reversible = true;
	let networkEgress = false;
	let destructive = false;
	let gateLoosening = false;
	const order: RiskLevel[] = ["low", "medium", "high"];
	const consider = (level: RiskLevel, cat: RiskCategory, rev: boolean): void => {
		const lv = order.indexOf(level);
		const wv = order.indexOf(worst);
		if (lv > wv) {
			worst = level;
			// 保护 delete / network 类别不被更高风险的 process/git（如 curl ... | sh）掩盖。
			if (category !== "delete" && category !== "network") category = cat;
			else if (CATEGORY_PRIORITY[cat] > CATEGORY_PRIORITY[category]) category = cat;
			if (!rev) reversible = false;
			else if (wv === 0) reversible = rev;
		} else if (lv === wv) {
			if (CATEGORY_PRIORITY[cat] > CATEGORY_PRIORITY[category]) category = cat;
			if (!rev) reversible = false;
		} else if (cat === "delete" || cat === "network") {
			if (CATEGORY_PRIORITY[cat] > CATEGORY_PRIORITY[category]) category = cat;
			if (!rev) reversible = false;
		}
	};
	for (const seg of segments) {
		if (!seg.exec) continue;
		// BRD-035 R4：写门禁载体只记旗标（不影响风险等级/主分类展示），分类继续走原分支。
		if (segmentWritesGateCarrier(seg)) gateLoosening = true;
		if (NETWORK_PROGRAMS.has(seg.exec) || seg.exec === "git" && (seg.subcommand === "push" || seg.subcommand === "send-pack")) networkEgress = true;
		if (DELETE_PROGRAMS.has(seg.exec) || isFindMutating(seg)) {
			destructive = true;
			consider("high", "delete", false);
			continue;
		}
		if (SHELL_EXEC_PROGRAMS.has(seg.exec)) { consider("high", "process", false); continue; }
		if (seg.exec === "git" && seg.subcommand) {
			const force = seg.flags.some((f) => f === "--force" || f.startsWith("--force-with-lease")) || hasShortFlag(seg.flags, "f");
			if (seg.subcommand === "push" && force) { consider("high", "git", false); continue; }
			if (seg.subcommand === "reset" && seg.flags.includes("--hard")) { destructive = true; consider("high", "git", false); continue; }
			if (seg.subcommand === "clean" && (force || hasShortFlag(seg.flags, "d") || hasShortFlag(seg.flags, "x"))) { destructive = true; consider("high", "git", false); continue; }
			if (GIT_MUTATING.has(seg.subcommand)) { consider("medium", "git", seg.subcommand !== "push"); continue; }
			continue;
		}
		if (NETWORK_PROGRAMS.has(seg.exec)) { consider("medium", "network", false); continue; }
		if (PACKAGE_PROGRAMS.has(seg.exec) && seg.subcommand && PACKAGE_SUBCOMMANDS.has(seg.subcommand)) { consider("medium", "package", true); continue; }
		if (SERVICE_PROGRAMS.has(seg.exec) && seg.subcommand && SERVICE_SUBCOMMANDS.has(seg.subcommand)) { consider("medium", "service", true); continue; }
		if (SYSTEM_PROGRAMS.has(seg.exec)) { consider("medium", "process", false); continue; }
		if (seg.exec === "tee" || isSedInPlace(seg)) { consider("medium", "write", true); continue; }
		if (seg.redirects.some((r) => r.op !== "<" && r.target.toLowerCase() !== "/dev/null")) { consider("medium", "write", true); continue; }
		if (WRITE_PROGRAMS.has(seg.exec)) { consider("medium", "write", true); continue; }
	}
	return { risk: worst, reversible, category, ...(networkEgress && { networkEgress: true }), ...(destructive && { destructive: true }), ...(gateLoosening && { gateLoosening: true as const }) };
}

/* ---------------- 副作用判定（R5：结构化 + env 追加清单 fallback） ---------------- */

/**
 * 结构化副作用判定（替代 BRD-006 R2 的纯子串匹配）：
 * - 程序名精确匹配（`steep` 不误判 `tee`）；
 * - `tee` 只在作为程序名且目标非全 /dev/null 时算写；
 * - `>` 只在重定向目标非 /dev/null 时算写；
 * - env 追加清单（MINIPIBOT_EXEC_REVIEWER_SIDE_EFFECTS，union 只增不减）保持子串
 *   语义作为 fallback——运营者显式追加的模式不受解析器限制。
 */
export function hasStructuredSideEffect(segments: CommandSegment[], extraPatterns: string[] = []): boolean {
	if (segments.some(segmentHasSideEffect)) return true;
	const extras = extraPatterns.map((p) => p.trim().toLowerCase()).filter(Boolean);
	if (!extras.length) return false;
	return segments.some((seg) => extras.some((p) => seg.raw.toLowerCase().includes(p)));
}

/* ---------------- 影响预览（R6.2：宿主只读计算，绝不执行目标命令） ---------------- */

export interface ImpactDeps {
	/** glob 展开（相对 cwd；默认内置实现，测试可注入）。 */
	expand?: (pattern: string, cwd: string) => string[];
	/** 只读辅助命令（git rev-list 等；默认 execFile，测试可注入）。 */
	run?: (argv: string[], cwd: string) => Promise<string>;
	/** 001-trash-mechanism（T012/UC-003）：trash 判定注入（卡面标注；缺省 = off 不追加任何标注——BR-005/BR-007）。 */
	trashVerdict?: (absPath: string) => CaptureVerdict;
	/** trash 保留天数（♻ 文案「保留 N 天」用；与 trashVerdict 成对注入）。 */
	trashRetentionDays?: number;
}

const IMPACT_SAMPLE = 10;
const IMPACT_MAX_ENTRIES = 500;

/**
 * 单段 glob → 正则的编译缓存：walk 对同一段在每个候选目录上重复编译同一正则
 *（星号段通配那种删除模式在宽目录树上会编译上百次）。模式串空间很小，有界 Map 即可。
 */
const GLOB_SEGMENT_CACHE = new Map<string, RegExp>();
const GLOB_SEGMENT_CACHE_MAX = 256;

function globSegmentRegex(part: string): RegExp {
	const hit = GLOB_SEGMENT_CACHE.get(part);
	if (hit) return hit;
	const rx = new RegExp(`^${part.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*\*/g, ".*").replace(/\*/g, "[^/]*").replace(/\?/g, ".")}$`);
	if (GLOB_SEGMENT_CACHE.size >= GLOB_SEGMENT_CACHE_MAX) GLOB_SEGMENT_CACHE.clear();
	GLOB_SEGMENT_CACHE.set(part, rx);
	return rx;
}

/** 有限 glob（* ? ** 字符级展开，结果数封顶 500）——不依赖实验性 fs.glob。 */
export function expandGlob(pattern: string, cwd: string): string[] {
	if (!/[*?]/.test(pattern)) return fs.existsSync(path.resolve(cwd, pattern)) ? [pattern] : [];
	// BRD-047 F26：绝对路径以根段为锚点 walk、返回绝对路径——旧实现一律按 cwd 相对解析，
	// 绝对 glob（rm -rf /var/log/x* 形态）恒 0 命中，审批影响预览报「不存在」误导审批人。
	const absolute = path.isAbsolute(pattern);
	const root = absolute ? path.parse(pattern).root : "";
	const parts = (absolute ? pattern.slice(root.length) : pattern).split(path.sep).filter(Boolean);
	const anchor = absolute ? root : cwd;
	const toResult = (rel: string): string => (absolute ? path.join(root, rel) : rel);
	// 首个通配段之前的静态前缀直接落位（statSync 跟随符号链接，OS 解析路径）——
	// 不经 dirent.isDirectory 逐段匹配（/var 这类根级符号链接条目会断链）；前缀缺失/非目录
	// 即无命中（与旧实现 readdir 失败回空同口径）。相对/绝对两形态同走此路，行为不变。
	const firstGlob = parts.findIndex((p) => /[*?]/.test(p));
	const baseRel = firstGlob > 0 ? parts.slice(0, firstGlob).join("/") : "";
	if (firstGlob > 0) {
		let stat: fs.Stats;
		try { stat = fs.statSync(path.resolve(anchor, baseRel)); } catch { return []; }
		if (!stat.isDirectory()) return [];
	}
	const results: string[] = [];
	const walk = (dir: string, idx: number, rel: string): void => {
		if (results.length >= IMPACT_MAX_ENTRIES) return;
		const part = parts[idx]!;
		if (part === "**") {
			// ** 递归：剩余模式在本层与所有子层匹配（深度封顶 8）。基路径统一用锚点相对
			// rel 累积（旧实现内层以 e.name 重解析，二层以下误落 cwd 根）。
			// 尾部 ** = 枚举前缀下全部条目（文件+目录，bash globstar 语义）——旧实现
			// 两分支同码 + 越界 walk 抛 TypeError，影响预览与 /undo 快照全空（评审修复 2026-12）。
			const trailing = idx + 1 >= parts.length;
			const collect = (relBase: string, depth: number): void => {
				if (depth > 8 || results.length >= IMPACT_MAX_ENTRIES) return;
				if (!trailing) walk(relBase, idx + 1, relBase);
				let entries: fs.Dirent[] = [];
				try { entries = fs.readdirSync(path.resolve(anchor, relBase || "."), { withFileTypes: true }); } catch { return; }
				for (const e of entries) {
					if (results.length >= IMPACT_MAX_ENTRIES) return;
					const childRel = relBase ? `${relBase}/${e.name}` : e.name;
					if (trailing) results.push(toResult(childRel));
					if (e.isDirectory()) collect(childRel, depth + 1);
				}
			};
			collect(rel, 0);
			return;
		}
		let entries: fs.Dirent[] = [];
		try { entries = fs.readdirSync(path.resolve(anchor, dir || "."), { withFileTypes: true }); } catch { return; }
		const rx = globSegmentRegex(part);
		const last = idx + 1 >= parts.length;
		for (const e of entries) {
			if (results.length >= IMPACT_MAX_ENTRIES) return;
			if (!rx.test(e.name)) continue;
			const childRel = rel ? `${rel}/${e.name}` : e.name;
			if (last) results.push(toResult(childRel));
			else if (e.isDirectory()) walk(childRel, idx + 1, childRel);
		}
	};
	walk(baseRel, firstGlob, baseRel);
	return results;
}

function defaultRun(argv: string[], cwd: string): Promise<string> {
	return new Promise((resolve) => {
		execFile(argv[0]!, argv.slice(1), { cwd, timeout: 5000, windowsHide: true }, (err, stdout) => {
			resolve(err ? "" : String(stdout).trim());
		});
	});
}

/**
 * 删除/移动命令的受影响路径（结构化，供 /undo 快照与影响预览共用）：
 * 展开每个目标（glob/目录递归有界），返回相对 cwd 的路径列表（封顶 500）。
 */
export function collectAffectedPaths(command: string, cwd: string, expand: (pattern: string) => string[] = (p) => expandGlob(p, cwd)): string[] {
	const segments = parseCommandSegments(command);
	const seg = segments[0];
	if (!seg?.exec) return [];
	if (!DELETE_PROGRAMS.has(seg.exec) && seg.exec !== "mv" && seg.exec !== "cp") return [];
	const targets = seg.tokens.filter((t) => t && !t.startsWith("-"));
	if (seg.exec === "mv" || seg.exec === "cp") targets.pop(); // 目的地不算受影响源
	if (!targets.length) return [];
	const affected: string[] = [];
	for (const target of targets.slice(0, 8)) {
		const matches = expand(target);
		if (matches.length) affected.push(...matches);
		else if (fs.existsSync(path.resolve(cwd, target))) affected.push(target);
	}
	return affected.slice(0, IMPACT_MAX_ENTRIES);
}

/**
 * 影响预览（宿主只读）：
 * - 删除/移动类：展开 glob/目录，列出受影响的条目数与前 10 个路径；
 * - git push：`git rev-list --count @{u}..HEAD`（将推送的提交数）；
 * - 包安装：包名罗列 + 是否可能改 lock 文件；
 * - 其余命令返回 undefined（卡片不显示影响段）。
 * 只做读：glob 展开 / readdir / 只读 git 查询，绝不执行目标命令本身。
 */
export async function impactPreview(command: string, cwd: string, deps: ImpactDeps = {}): Promise<string | undefined> {
	try {
		const segments = parseCommandSegments(command);
		const seg = segments[0];
		if (!seg?.exec) return undefined;
		const expand = deps.expand ?? ((p: string) => expandGlob(p, cwd));
		const run = deps.run ?? defaultRun;
		// 删除/移动：展开目标
		if (DELETE_PROGRAMS.has(seg.exec) || seg.exec === "mv" || seg.exec === "cp") {
			const affected = collectAffectedPaths(command, cwd, (p) => expand(p, cwd));
			if (!affected.length) return "目标路径不存在或为空（命令可能为空操作）。";
			const total = affected.length >= IMPACT_MAX_ENTRIES ? `${IMPACT_MAX_ENTRIES}+` : String(affected.length);
			const sample = affected.slice(0, IMPACT_SAMPLE).join("、");
			const more = affected.length > IMPACT_SAMPLE ? `（共 ${total} 项，仅显示前 ${IMPACT_SAMPLE}）` : `（共 ${total} 项）`;
			const base = `将影响：${sample}${more}`;
			// [修改] 删除/移动分支尾部拼接 trash 可恢复性标注（trashImpactAnnotation 单点）：
			// 与执行拦截共用 parseLiteralDeletionTargets + captureVerdict 同源判定——
			// 绝不出现「标了可恢复却物理删」反例（TC-0013）；off（未注入 trashVerdict）不追加（BR-005）。
			const tail = trashImpactAnnotation(command, cwd, deps);
			return tail ? `${base} ${tail}` : base;
		}
		// git push：待推送提交数（只读查询；无 upstream 等失败静默降级）
		if (seg.exec === "git" && seg.subcommand === "push") {
			const count = await run(["git", "rev-list", "--count", "@{u}..HEAD"], cwd);
			if (count && /^\d+$/.test(count) && count !== "0") return `将推送 ${count} 个提交到远端。`;
			return undefined;
		}
		// 包安装：罗列包名
		if (PACKAGE_PROGRAMS.has(seg.exec) && seg.subcommand && PACKAGE_SUBCOMMANDS.has(seg.subcommand)) {
			const names = seg.tokens.slice(1).filter((t) => t && !t.startsWith("-")).slice(0, 8);
			if (!names.length) return `将在本项目安装/更新依赖（可能修改 lock 文件与 node_modules）。`;
			return `将安装/更新：${names.join("、")}（可能修改 lock 文件与 node_modules）。`;
		}
		return undefined;
	} catch (err) {
		log.warn("[risk] impact preview failed:", (err as Error).message);
		return undefined;
	}
}

/**
 * BRD-050 R3：脚本级语义风险预览（kind === "script" 审批卡）——纯静态分析，不执行脚本。
 * - 逐行（跳过空行/注释行）parseCommandSegments 聚合 assessRisk 取最高档；
 * - 删除/移动行复用 impactPreview（trash 可恢复性标注与命令卡同源单点）逐行汇总（≤3 行）；
 * - 含动态变量拼接（$var/${..}/反引号/$( )）无法静态展开 → 诚实标注「含动态路径」
 *   （fail-closed：不因解析不出目标而虚报低风险）。
 * opts.preview=false（非本地后端）跳过逐行影响预览（保留风险档与动态路径标注）。
 */
export async function assessScriptRisk(
	script: string, cwd: string, deps: ImpactDeps = {}, opts: { preview?: boolean } = {},
): Promise<{ risk: RiskAssessment; impact?: string }> {
	const lines = script.split("\n").map((line) => line.trim()).filter((line) => line && !line.startsWith("#"));
	const risk = assessRisk(lines.flatMap((line) => parseCommandSegments(line)));
	if (risk.risk === "low") return { risk, impact: undefined };
	const preview = opts.preview !== false;
	const impacts: string[] = [];
	for (const line of lines) {
		if (impacts.length >= 3) break;
		for (const seg of parseCommandSegments(line)) {
			if (impacts.length >= 3) break;
			if (!seg.exec || (!DELETE_PROGRAMS.has(seg.exec) && seg.exec !== "mv" && seg.exec !== "cp")) continue;
			try {
				const text = preview ? await impactPreview(seg.raw, cwd, deps) : undefined;
				if (text) impacts.push(text);
			} catch { /* 单段预览失败不阻断整体（动态行已另行标注） */ }
		}
	}
	const parts: string[] = [];
	if (impacts.length) parts.push(impacts.join("；"));
	if (/\$[\w{(]|`/.test(script)) parts.push("含动态路径（变量/子命令拼接），静态预览不完整，请核对脚本正文");
	return { risk, impact: parts.length ? parts.join("；") : undefined };
}

/** 删除类判定（自动放行的硬排除：信封/规则永不覆盖删除类）。 */
export function isDeletionClass(risk: RiskAssessment): boolean {
	return risk.destructive === true || risk.category === "delete";
}

/**
 * captureVerdict —— trash 可入桶四态判定（纯函数，只读，不抛；001-trash-mechanism 已实现，
 * 行为级 TDD 证据见 .eases/001-trash-mechanism/flow-3-implement/testing/behavior-loops.md BEH-005..008）
 *
 * 签名（arch-design §4 API-001 / detail-design §2 权威形态）：
 *   captureVerdict(absPath: string, opts: { roots: string[]; enabled: boolean }): CaptureVerdict
 *   type CaptureVerdict = "recoverable" | "outside-root" | "protected" | "disabled"
 *
 * 用例引用：UC-003（删除审批卡可恢复性标注）、UC-001（界内删除经批准后可恢复执行）
 * 用例文档：docs/domains/002-reversible-deletion/usecases/001-trash-capture/usecase.md
 * 规则文档：docs/domains/002-reversible-deletion/usecases/001-trash-capture/rules.md
 * 设计依据：.eases/001-trash-mechanism/flow-2-design/detail/detail-design.md §2（判定顺序伪码）
 *
 * 新增原因：卡面标注（UC-003）与执行拦截（UC-001）必须消费同一判定来源，
 * 杜绝「标注可恢复却物理删」。两侧各自在卡面渲染时与命令启动前调用
 * （执行时重算，不信任卡面时的陈旧结论）。
 *
 * 实现步骤（detail-design §2 判定顺序，逐条对齐）：
 * 1. disabled 短路：!enabled 或 retentionDays===0 → "disabled"（零 fs 访问）。
 *    - 应用规则：BR-005（off 恒等：关闭态不产生任何额外 fs 行为）
 * 2. protected 先行（在根检查之前）：命中 SENSITIVE/HARD_DENY 形态或保护清单
 *    → "protected"。根集误配不可放开受保护目标。
 *    - 应用规则：BR-002（受保护目标永不 trash 化；「任何配置不可越」红线）
 * 3. 根边界：fs.realpathSync(absPath)（失败 → "outside-root"，fail-closed）；
 *    lstat 链上任一 symlink → 逃逸 → "outside-root"（识破 symlink 逃逸）。
 *    - 应用规则：BR-001（安全根边界）；BR-006（链接本体形态由 trashDelete 处理，
 *      本函数只做逃逸识破）
 * 4. 其余 → "recoverable"。
 *    - 应用规则：BR-008（本函数只读消费既有分类产物，绝不修改 destructive/delete
 *      分类与放行链）；BR-003（判定永不参与自动放行：删除类恒走人工审批）
 * 注：EXDEV 受限快照预算（BR-010）在 trashDelete 执行层处理，不在本判定层。
 *
 * 业务规则映射：
 * - BR-001: 安全根边界（realpath 界内才 recoverable）
 * - BR-002: 受保护目标永不 trash 化（protected 先行于根检查）
 * - BR-003: 判定永不自动放行删除类
 * - BR-005: disabled 短路零 fs 访问
 * - BR-008: 风险分类判定顺序不变
 *
 * @see collectAffectedPaths（目标展开单点，标注/拦截两侧复用其输出）
 * @see docs/domains/002-reversible-deletion/usecases/001-trash-capture/usecase.md
 */


/** 平台敏感/硬拒清单单源（guard-defaults.ts；与 bash.ts 分类器同源不同面——路径目标形态）。 */
import { defaultHardDeny, defaultSensitive, type GuardPlatform } from "./guard-defaults.ts";
import { containsPathFs, platformId } from "../src/infra/platform.ts";

/** captureVerdict 的平台档位（与 bash.ts classifierPlatform 同口径；win32 → windows 清单）。 */
function guardPlatform(): GuardPlatform {
	return platformId() === "win32" ? "win32" : platformId() === "darwin" ? "darwin" : platformId() === "linux" ? "linux" : "other";
}

/**
 * POSIX 系统保护根前缀（detail §3.1 2c；darwin 追加 /private/* 实体前缀——/etc、/var、
 * /tmp 在 darwin 是指向 /private/* 的 symlink，realpath 判定需实体形态才生效）。
 */
function protectedSystemRoots(platform: GuardPlatform): string[] {
	const common = ["/etc", "/usr", "/bin", "/sbin", "/boot", "/proc", "/sys", "/dev", "/var"];
	if (platform === "darwin") return [...common, "/private/etc", "/private/var", "/private/tmp", "/System", "/Library"];
	return common;
}

/** 敏感子串命中（与 bash.ts sensitiveHit 同口径：`.` 开头模式命中后不随 [a-z]——os.environ 类不误伤）。 */
function sensitiveHit(p: string, pat: string): boolean {
	if (!pat.startsWith(".")) return p.includes(pat);
	for (let from = 0; ; ) {
		const at = p.indexOf(pat, from);
		if (at < 0) return false;
		const after = p[at + pat.length];
		if (after === undefined || !/[a-z]/.test(after)) return true;
		from = at + 1;
	}
}

/** 路径目标敏感判定（bash.ts matchesSensitive 同口径：小写化 + win32 双分隔符归一）。 */
function pathSensitive(p: string, platform: GuardPlatform): boolean {
	const patterns = defaultSensitive(platform);
	const lower = p.toLowerCase();
	if (platform !== "win32") return patterns.some((pat) => pat !== "" && sensitiveHit(lower, pat.toLowerCase()));
	const normalized = lower.replace(/\//g, "\\");
	return patterns.some((pat) => {
		const lowered = pat.toLowerCase();
		return lowered !== "" && (sensitiveHit(lower, lowered) || sensitiveHit(normalized, lowered.replace(/\//g, "\\")));
	});
}

/** 路径目标硬拒判定（argv 全词+basename 同口径：候选 = 全路径 + basename；`*` 后缀 glob）。 */
function pathHardDenied(p: string, platform: GuardPlatform): boolean {
	const candidates = new Set<string>([p, path.basename(p)]);
	if (platform === "win32") {
		const stripped = p.replace(/\.exe$/i, "");
		candidates.add(stripped);
		candidates.add(path.basename(stripped));
	}
	return defaultHardDeny(platform).some((pattern) => {
		const negated = pattern.startsWith("!");
		const pat = negated ? pattern.slice(1) : pattern;
		const glob = pat.endsWith("*");
		const base = glob ? pat.slice(0, -1) : pat;
		for (const c of candidates) {
			const hit = glob ? c.toLowerCase().startsWith(base.toLowerCase()) : c.toLowerCase() === base.toLowerCase();
			if (hit) return !negated;
		}
		return false;
	});
}

/**
 * API-001：trash 可入桶四态判定（纯读函数：零写盘、零日志副作用；不抛——否定结论一律以
 * 返回值表达，解析失败 fail-closed → outside-root）。
 *
 * 判定顺序（detail §3.1，逐条对齐）：
 * 1. disabled 短路：!enabled 或 retentionDays===0 → "disabled"（BR-005；零 fs 访问）。
 * 2. protected 先行（BR-002「任何配置不可越」——根集误配不可放开受保护目标）：
 *    a. 敏感目标（guard-defaults 单源，basename+子串同 bash.ts 口径）；
 *    b. 硬拒清单全词（全路径 + basename；`*` 后缀 glob）；
 *    c. 平台系统保护根（POSIX 九前缀 ∪ darwin /private/* 实体前缀；resolve 输入路径与
 *       realpath 双查——darwin /etc 为 symlink，仅查字面路径会漏）；
 *    d. stateDir 本体（可选入参；trash 容器在 tmp/ 下不受影响——只保护状态根自身）。
 * 3. 边界判定（BR-001）：
 *    - lstat 目标失败（不存在）→ "outside-root"；
 *    - 逐段反链接校验（resolveSafeWorkspacePath 同款）：**祖先链**（根下至父目录）任一
 *      symlink → 逃逸 → "outside-root"（TC 逃逸样例）；
 *    - **末段 symlink 本体**不跟随（EX-005/BR-006：判定对象是本体，unlink 级）——按
 *      resolve 路径做根命中；
 *    - 末段非 symlink：realpathSync 失败 → "outside-root"；containsPathFs(root, real,
 *      {inclusive:false}) 根命中（排他：目标 === 根不算界内）。
 * 4. 其余 → "recoverable"。
 *
 * retentionDays 由调用方透传（缺省按已启用处理）；roots 契约为已 realpath 解析的生效根集
 * （builtinSafetyRoots ∪ config roots——detail §2.3），本函数对根再 realpath 兜底（失败根跳过）。
 */
export function captureVerdict(absPath: string, opts: { roots: string[]; enabled: boolean; retentionDays?: number; stateDir?: string }): CaptureVerdict {
	// 1) disabled 短路（BR-005：零 fs 访问）
	if (!opts.enabled || opts.retentionDays === 0) return "disabled";
	// 2) protected 先行（BR-002：在根检查之前，任何配置不可越）
	const platform = guardPlatform();
	try {
		const resolved = path.resolve(absPath);
		if (pathSensitive(resolved, platform)) return "protected";
		if (pathHardDenied(resolved, platform)) return "protected";
		let real: string | undefined;
		try { real = fs.realpathSync(absPath); } catch { real = undefined; }
		for (const candidate of [resolved, ...(real ? [real] : [])]) {
			for (const sysRoot of protectedSystemRoots(platform)) {
				if (containsPathFs(sysRoot, candidate, { inclusive: true })) return "protected";
			}
		}
		if (opts.stateDir && path.resolve(opts.stateDir) === resolved) return "protected";
		// 3) 边界判定（BR-001）
		let st: fs.Stats | undefined;
		try { st = fs.lstatSync(absPath, { throwIfNoEntry: false }); } catch { st = undefined; }
		if (!st) return "outside-root"; // 目标不存在：无可捕获本体（fail-closed）
		const finalIsSymlink = st.isSymbolicLink();
		for (const root of opts.roots) {
			let realRoot: string;
			try { realRoot = fs.realpathSync(root); } catch { continue; } // 解析失败的根不参与判定
			const relInside = path.relative(realRoot, resolved);
			if (!relInside || relInside === ".." || relInside.startsWith(`..${path.sep}`) || path.isAbsolute(relInside)) continue;
			// 祖先链逐段反链接（末段除外——末段本体语义见上）
			const parts = relInside.split(path.sep);
			let cursor = realRoot;
			let escaped = false;
			for (const part of parts.slice(0, -1)) {
				cursor = path.join(cursor, part);
				try {
					if (fs.lstatSync(cursor).isSymbolicLink()) { escaped = true; break; }
				} catch {
					break; // 不存在的祖先段：目标存在性已由 lstat 确认，保守停止（不再深查）
				}
			}
			if (escaped) return "outside-root"; // 中间组件 symlink 逃逸（fail-closed，即时返回）
			if (finalIsSymlink) {
				// 本体语义：不跟随末段链接；resolve 路径已验证祖先真实且界内
				return "recoverable";
			}
			if (!real) return "outside-root";
			if (containsPathFs(realRoot, real, { inclusive: false })) return "recoverable";
		}
		return "outside-root";
	} catch {
		return "outside-root"; // fail-closed：判定层任何意外按根外处理（现状物理删除语义）
	}
}

/** 入桶裁决类型（与 src/infra/trash.ts 同名类型一致；risk.ts 不 import trash.ts——依赖方向 trash/上层 → risk 单向）。 */
export type CaptureVerdict = "recoverable" | "outside-root" | "protected" | "disabled";


/** 拦截白名单：纯移除程序（shred/truncate 是内容破坏非移除、mv/cp 不属删除类——detail §3.3 不拦截）。 */
const TRASH_DELETION_PROGRAMS = new Set(["rm", "rmdir", "unlink"]);

/**
 * [新增] 字面删除形态解析（纯函数，零 fs）——snapshotForUndo（approval-exec.ts:20-38）同款保守解析：
 * 单程序白名单 rm/rmdir/unlink + 短 flag 集 + `--` 透传；含引号/替换/管道/逻辑连接符/glob 一律
 * undefined（调用方 fail-closed 走现状物理路径）。卡面标注（trashImpactAnnotation）与执行拦截
 * （approval-exec trashCaptureIntercept）共用本单点——TC-0013「绝不标了可恢复却物理删」的一致性基石。
 * 返回绝对路径（相对 cwd 归一；不做符号链接归结——逃逸识破由 captureVerdict 负责）。
 */
export function parseLiteralDeletionTargets(command: string, cwd: string): string[] | undefined {
	const trimmed = command.trim();
	if (!trimmed || !/^[\w.\/ -]+$/.test(trimmed)) return undefined;
	const [program, ...args] = trimmed.split(/ +/);
	if (!program || !TRASH_DELETION_PROGRAMS.has(program)) return undefined;
	const flags = program === "rm" ? /^[rfviR]+$/ : program === "rmdir" ? /^[p]+$/ : /(?!)/; // unlink 无 flag：任何 flag 即拒
	const targets: string[] = [];
	let readFlags = true;
	for (const arg of args) {
		if (readFlags && arg === "--") { readFlags = false; continue; }
		if (readFlags && arg.startsWith("-")) {
			if (!flags.test(arg.slice(1))) return undefined;
		} else {
			targets.push(path.resolve(cwd, arg));
		}
	}
	return targets.length ? targets : undefined;
}

/** 不可恢复标注文案（detail §3.4 口径：界外/解析失败/内容破坏统一最保守表述）。 */
const TRASH_UNRECOVERABLE_NOTE = "⚠ 含不可恢复成分（物理删除）";

/**
 * [新增] 卡面可恢复性标注（UC-003；BR-007；TC-0013 标注-执行一致性）：
 * deps.trashVerdict 未注入 = off → 返回 undefined（不追加任何标注，BR-005/BR-007/EX-008）。
 * 注入后按最保守汇总：protected 先行 → 全 recoverable → ♻ 保留 N 天；否则 ⚠ 不可恢复。
 * 判定异常 fail-closed 标不可恢复（宁可错报不可恢复，不可错报可恢复）。
 */
export function trashImpactAnnotation(command: string, cwd: string, deps: ImpactDeps = {}): string | undefined {
	if (!deps.trashVerdict) return undefined;
	const targets = parseLiteralDeletionTargets(command, cwd);
	if (!targets) return TRASH_UNRECOVERABLE_NOTE;
	let verdicts: CaptureVerdict[];
	try {
		verdicts = targets.map((t) => deps.trashVerdict!(t));
	} catch (err) {
		log.warn("[risk] trash annotation verdict failed:", (err as Error).message);
		return TRASH_UNRECOVERABLE_NOTE;
	}
	if (verdicts.some((v) => v === "protected")) return "⚠ 受保护目标（照常拒绝，不可恢复）";
	if (verdicts.every((v) => v === "recoverable")) {
		const days = deps.trashRetentionDays;
		return days && days > 0 ? `♻ 可恢复：trash 保留 ${days} 天` : TRASH_UNRECOVERABLE_NOTE;
	}
	return TRASH_UNRECOVERABLE_NOTE;
}


/** 网络外发类判定（同上）。 */
export function isNetworkExfilClass(risk: RiskAssessment): boolean {
	return risk.networkEgress === true || risk.category === "network";
}

/**
 * BRD-035 R4：门禁自改写类判定（写门禁载体——永不自动放行）。
 * 消费点全部经 requiresIndividualApproval（reviewer/信封/规则/scope 放行/bash 装配处
 * 已有调用），旗标一处生效全链排除，无需逐处改判定。
 */
export function isGateLooseningClass(risk: RiskAssessment): boolean {
	return risk.gateLoosening === true;
}

/** 外发、破坏性与门禁自改写操作必须逐次确认，与审批卡上展示的主分类无关。 */
export function requiresIndividualApproval(risk: RiskAssessment): boolean {
	return isDeletionClass(risk) || isNetworkExfilClass(risk) || isGateLooseningClass(risk);
}

/**
 * BRD-035 R4：审批通道统一「强制逐次审批」谓词（command / script 两通道同一口径）。
 * 2026-12 对抗审查 P0-1：此前 requiresIndividualApproval 只在 kind === "command" 处生效，
 * script 通道写门禁载体（config.json 等）可经 /approve always 一次入账本终身免审——同一
 * 契约两种命运。现单点收口：command 走段级判定（删除/外发/门禁载体），script 走正文
 * 门禁载体扫描（scriptTouchesGateCarrier）；其余 kind（task/repair/plan/managed/mount）
 * 本就不参与 scope 放行，恒 false 保持原行为。
 */
export function requiresIndividualForPending(kind: string, normalized: string): boolean {
	if (kind === "script") {
		if (scriptTouchesGateCarrier(normalized)) return true;
		const lines = normalizeScriptNewlines(normalized).split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));
		return requiresIndividualApproval(assessRisk(lines.flatMap((line) => parseCommandSegments(line))));
	}
	if (kind === "command") return requiresIndividualApproval(assessRisk(parseCommandSegments(normalized)));
	return false;
}

/* ---------------- BRD-043 R5：声明式只读脚本确定性判定 ---------------- */

/**
 * 只读段判定（与 tools/bash.ts matchesReadOnly 同源同口径的段级形态——risk.ts 不能反向
 * import bash.ts（bash.ts 依赖 shell-launcher/risk 形成环），故此处经注入的段只读判定器
 * 实现：调用方传 matchesReadOnly 单点，本模块只做「每段命中 + 无写结构」的组合判定。
 *
 * 判定（fail-closed 保守）：
 * - parseCommandSegments 分段（脚本正文按行拆段——与 scriptTouchesGateCarrier 同口径）；
 * - 每段：exec 在只读清单（segmentIsReadOnly 谓词注入）且无写重定向（非 < 与 /dev/null）、
 *   无副作用结构（hasStructuredSideEffect = false）、无子 shell（hasSubshell）；
 * - 任何一段不满足 → false（维持现状完整审批链）。
 * - 敏感/硬拒先行由调用方（classifyScript 层）保证，本判定不重复。
 */
export function isReadonlyScript(
	script: string,
	segmentIsReadOnly: (command: string) => boolean,
	extraSideEffectPatterns: string[] = [],
): boolean {
	const lines = normalizeScriptNewlines(script).split("\n");
	for (const line of lines) {
		const text = line.trim();
		if (!text || text.startsWith("#")) continue; // 空行/注释行跳过
		const segments = parseCommandSegments(text);
		if (!segments.length) return false; // 解析不出段（如纯 shell 控制流）→ 保守不放行
		for (const seg of segments) {
			if (!seg.exec || seg.hasSubshell) return false;
			// 写重定向（> >> 2> &> 目标非 /dev/null）→ 不放行。
			if (seg.redirects.some((r) => r.op !== "<" && r.target.toLowerCase() !== "/dev/null")) return false;
			// 副作用结构（tee/sed -i/find -delete/写程序/包/服务/git 变更/子 shell 高危词）→ 不放行。
			if (hasStructuredSideEffect([seg], extraSideEffectPatterns)) return false;
			// 命令族在只读清单（与 matchesReadOnly 同源——调用方注入单点谓词）。
			if (!segmentIsReadOnly(seg.raw)) return false;
		}
	}
	return true;
}

/** 风险等级 → 卡片图标与文案（R6.1）。 */
export function riskBadge(risk: { risk: RiskLevel; reversible: boolean }): string {
	const icon = risk.risk === "high" ? RISK.high : risk.risk === "medium" ? RISK.medium : RISK.low;
	const label = risk.risk === "high" ? "高" : risk.risk === "medium" ? "中" : "低";
	const rev = risk.reversible ? "可逆" : "不可逆";
	return `${icon} ${label}风险 · ${rev}`;
}
