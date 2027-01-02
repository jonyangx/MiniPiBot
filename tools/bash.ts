import path from "node:path";
import { textResult } from "./result.ts";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { launchValidatedCommand } from "./shell-launcher.ts";
import { containsPathFs, normalizeScriptNewlines, platformId } from "../src/infra/platform.ts";
import { countLines, spillResult } from "../src/infra/spillover.ts";
import { log } from "../src/infra/logger.ts";
import type { SolidifiedWrapperHint } from "./script-shell.ts";

/* ------------------------------------------------------------------ */
/* BRD-013 R3：分类器平台化（默认 posix → 现路径行为逐字节不变）           */
/* ------------------------------------------------------------------ */

export type ClassifierPlatform = "posix" | "windows";

/** 分类器平台单源：业务代码一律经此取值，不得直接读宿主平台全局（守卫测试钉住）。 */
export function classifierPlatform(): ClassifierPlatform {
	return platformId() === "win32" ? "windows" : "posix";
}

/** POSIX 元字符（与迁移前 :43/:220 两处重复正则逐字符一致，统一为单点）。 */
const META_POSIX = /[;&|$`<>()\\\r\n'\x22]/;
/** Windows：`\` 是合法路径分隔符不再算元字符；新增 cmd 展开字符 `^ % !` 与 PowerShell 反引号。 */
const META_WINDOWS = /[;&|^<>%\r\n'\x22`!]/;

export function hasShellMetachar(command: string, platform: ClassifierPlatform = "posix"): boolean {
	return platform === "windows" ? META_WINDOWS.test(command) : META_POSIX.test(command);
}

/** Windows 可执行后缀（matchesHardDeny/matchesReadOnly 的 basename 归一口径）。 */
const WIN_EXE_SUFFIX = /\.(exe|com|bat|cmd)$/;

/** Windows basename 归一：双分隔符切段 + 剥 .exe/.com/.bat/.cmd（`format.com` → format，`.exe` 绕过封死）。 */
function win32Basename(word: string): string {
	let base = word.split(/[\\/]/).pop() ?? "";
	if (WIN_EXE_SUFFIX.test(base)) base = base.slice(0, -4);
	return base;
}

/**
 * 线性 glob 匹配：按 "*" 分段顺序扫描，无正则回溯——超长输入 + 多通配模式也只花
 * O(段数×长度) 时间（评审实测：旧 "*"→".*" 翻译在 2 通配 × 4KB 不匹配输入上阻塞
 * 事件循环 ~36s）。语义与旧翻译一致：* 匹配任意字符序列（含空），其余按字面匹配。
 */
const GLOB_SEG_CACHE = new Map<string, string[]>();
const GLOB_SEG_CACHE_MAX = 128;

/** 允许清单模式的段切分（纯函数、模式集合很小）：每命令 4 个模式不再各切一次。 */
function globSegments(pattern: string): string[] {
	const hit = GLOB_SEG_CACHE.get(pattern);
	if (hit) return hit;
	const segs = pattern.split("*");
	if (GLOB_SEG_CACHE.size >= GLOB_SEG_CACHE_MAX) GLOB_SEG_CACHE.clear();
	GLOB_SEG_CACHE.set(pattern, segs);
	return segs;
}

export function globMatch(pattern: string, text: string): boolean {
	const segs = globSegments(pattern);
	if (segs.length === 1) return text === segs[0];
	let pos = 0;
	const first = segs[0] ?? "";
	if (first) {
		if (!text.startsWith(first)) return false;
		pos = first.length;
	}
	const last = segs[segs.length - 1] ?? "";
	// 尾段被 endsWith 钉在末尾；中间段的最早出现不得侵入尾段的钉住区。
	const endLimit = text.length - last.length;
	for (let i = 1; i < segs.length - 1; i++) {
		const seg = segs[i] ?? "";
		if (!seg) continue;
		const found = text.indexOf(seg, pos);
		if (found < 0 || found + seg.length > endLimit) return false;
		pos = found + seg.length;
	}
	if (last) return text.endsWith(last) && endLimit >= pos;
	return true;
}

/**
 * Allowlist pattern → anchored match. "*" matches any run of characters,
 * everything else is matched literally after whitespace collapsing.
 */
export function matchesAllowlist(
	command: string,
	patterns: string[],
	platform: ClassifierPlatform = "posix",
	/** classifyCommand 已算好的归一串（省略则自行归一——对外语义不变）。 */
	normalized?: string,
): boolean {
	const cmd = normalized ?? command.trim().replace(/\s+/g, " ");
	// 禁止 shell 控制字符，即使模式含通配符也不能放行链式/替换命令（按平台元字符集）。
	// 调用方已判定过元字符时（normalized 由 classifyCommand 传入，其前置分支已 reject）可跳过重扫。
	if (cmd === "" || (normalized === undefined && hasShellMetachar(command, platform))) return false;
	return patterns.some((p) => globMatch(p.trim().replace(/\s+/g, " "), cmd));
}

/** dotfile 模式（"." 开头）命中后不得紧跟字母——os.environ 的 ".env" 是 Python API
 * 子串而非凭据文件（2026-12-22 实发：middleware-a2a 固化脚本整份被拒执行）；文件形态
 * （.env / .env.local / .env.example）与行尾命中保持不变。其余模式维持全子串命中。 */
function sensitiveHit(cmd: string, pat: string): boolean {
	return sensitiveHitIndex(cmd, pat) >= 0;
}

/** sensitiveHit 的定位形态（B2 判据披露复用同一语义，勿在别处复制边界规则）：首个命中位置，未命中 -1。 */
function sensitiveHitIndex(cmd: string, pat: string): number {
	if (!pat.startsWith(".")) return cmd.indexOf(pat);
	for (let from = 0; ; ) {
		const at = cmd.indexOf(pat, from);
		if (at < 0) return -1;
		const after = cmd[at + pat.length];
		if (after === undefined || !/[a-z]/.test(after)) return at;
		from = at + 1;
	}
}

/**
 * B2（2026-12-22 运行编号 6ceab423 实发）：敏感命中的判据披露——首个命中 pattern 及其 1 基行号。
 * 此前拒绝文案只报「DENIED: 脚本命中敏感目标」，不说哪个 pattern、哪一行，排查需人工重放
 * classifyScript。判定语义与 matchesSensitive 完全同源（同 lowercase、同 dotfile 字母边界、
 * windows 同分隔符归一双查）：本函数返回非 undefined ⟺ matchesSensitive 为 true。
 * 「首个」= 命中位置最早（并列取清单靠前者）；行号按命中位置前的换行数计数（CRLF 的 \r 同行不影响）。
 */
export function describeSensitiveHit(
	command: string,
	patterns: string[],
	platform: ClassifierPlatform = "posix",
): { pattern: string; line: number } | undefined {
	const cmd = command.toLowerCase();
	// windows：`/` 与 `\` 等效双查（与 matchesSensitive 同口径）；归一只换分隔符，换行布局不变，行号同源。
	const normalized = platform === "windows" ? cmd.replace(/\//g, "\\") : cmd;
	let bestPattern: string | undefined;
	let bestAt = -1;
	for (const p of patterns) {
		const pat = p.toLowerCase();
		if (pat === "") continue;
		let at = sensitiveHitIndex(cmd, pat);
		if (at < 0 && platform === "windows") at = sensitiveHitIndex(normalized, pat.replace(/\//g, "\\"));
		if (at >= 0 && (bestAt < 0 || at < bestAt)) {
			bestAt = at;
			bestPattern = p;
		}
	}
	if (bestPattern === undefined || bestAt < 0) return undefined;
	return { pattern: bestPattern, line: countLines(cmd.slice(0, bestAt)) };
}

/** 敏感目标子串命中（大小写不敏感）。fail-closed：".env" 也命中 ".env.example"；
 * dotfile 模式不命中嵌在标识符里的 API 子串（os.environ），见 sensitiveHit。 */
export function matchesSensitive(
	command: string,
	patterns: string[],
	platform: ClassifierPlatform = "posix",
	/** 调用方已小写的命令（省略则自行小写；结果逐字节一致）。 */
	lowered?: string,
): boolean {
	const cmd = lowered ?? command.toLowerCase();
	if (platform !== "windows") return patterns.some((p) => p !== "" && sensitiveHit(cmd, p.toLowerCase()));
	// windows：`/` 与 `\` 等效——原串 ∪ 分隔符归一串双查，模式同步归一
	const normalized = cmd.replace(/\//g, "\\");
	return patterns.some((p) => {
		const pat = p.toLowerCase();
		if (pat === "") return false;
		return sensitiveHit(cmd, pat) || sensitiveHit(normalized, pat.replace(/\//g, "\\"));
	});
}

/**
 * 硬拒清单：argv **全词**及其 basename 匹配（/sbin/shutdown → shutdown；
 * nice dd / sudo nice reboot 等任意深度包装器均拦）。代价是参数 basename
 * 撞词也拒（`df -h /mnt/dd` 被拒）——fail-closed 方向，按零风险原则可接受。
 * `*` 仅作后缀通配（mkfs* → mkfs.ext4）。全词探测同时覆盖 busybox/toybox
 * 多调用二进制（busybox mkfs.ext4 → mkfs.ext4 本身就是 argv 词）。
 */
/** 硬拒候选集（argv 全词 + basename）单点构造——matchesHardDeny 与 describeHardDenyHit 共用，勿复制。 */
function hardDenyCandidates(command: string, platform: ClassifierPlatform, lowered?: string): Set<string> {
	const candidates = new Set<string>();
	// 按空白与 shell 分隔符/子 shell 符切词（防脚本/编码通道中 `echo;reboot`、`$(shutdown)` 等粘连绕过）。
	// 整串小写一次，替代逐词 toLowerCase（长脚本上是数千次重复分配；小写化不会引入分隔符，
	// 故「先整串小写再切」与「先切再逐词小写」结果逐字一致）。
	for (const w of (lowered ?? command.toLowerCase()).trim().split(/[\s;|&()$`]+/)) {
		// 2026-12-26 实发缺口修复：shell 引号是语法不是词的一部分——剥首尾引号，使
		// `bash -c "mkfs.ext4 …"` 的硬拒词与裸词同口径（此前带引号候选从全文扫描逃逸，可经审批放行）。
		// 仅在含引号时走 replace（绝大多数词不含）。
		const word = w.includes('"') || w.includes("'") ? w.replace(/^["']+/, "").replace(/["']+$/, "") : w;
		if (!word) continue;
		candidates.add(word);
		// basename 取最后一段：免去 split("/") 的数组分配（"a/" → "" 语义与 split.pop() 一致）。
		if (platform === "windows") {
			const base = win32Basename(word);
			if (base) candidates.add(base);
		} else {
			const slash = word.lastIndexOf("/");
			const base = slash >= 0 ? word.slice(slash + 1) : word;
			if (base) candidates.add(base);
		}
	}
	return candidates;
}

/**
 * 多词硬拒模式（如 macOS `diskutil erase*` / `diskutil apfs delete*`）匹配：
 * 按命令段切分并规整 token（剥引号 + 首词取 basename），在每段任意起始位置滑动窗口匹配多词序列
 * （支持 `sudo /usr/sbin/diskutil eraseDisk …` 等包装前缀；末尾 `*` 为末词前缀通配）。
 */
/** 多词硬拒的分段视图（命令分段 + 段内 token 归一化）——按调用构造一次，供所有多词模式共享。 */
interface HardDenySegments {
	segments: Array<{ raw: string[]; norm: string[] }>;
}

function hardDenySegments(command: string, platform: ClassifierPlatform): HardDenySegments {
	const segments: Array<{ raw: string[]; norm: string[] }> = [];
	for (const seg of command.split(/[;\n|&()`]+/)) {
		const raw = seg.trim().split(/\s+/).map((w) => w.toLowerCase().replace(/^["']+/, "").replace(/["']+$/, "")).filter(Boolean);
		if (!raw.length) continue;
		const norm = raw.map((tok) => (platform === "windows" ? win32Basename(tok) : tok.split("/").pop()) || tok);
		segments.push({ raw, norm });
	}
	return { segments };
}

/**
 * 多词硬拒模式匹配。`view` 为同一次 describeHardDenyHit 调用内共享的分段视图——旧实现对每个
 * 多词模式都重切整个命令并逐词归一化（O(模式数 × 命令长度)），长脚本上按模式数成倍放大。
 */
function matchMultiWordHardDeny(view: HardDenySegments, pat: string): string | undefined {
	const patWords = pat.split(/\s+/).filter(Boolean);
	if (patWords.length < 2) return undefined;
	const lastPat = patWords[patWords.length - 1]!;
	const wildcard = lastPat.endsWith("*");
	const lastPrefix = wildcard ? lastPat.slice(0, -1) : lastPat;
	for (const { raw: rawTokens, norm: normTokens } of view.segments) {
		if (rawTokens.length < patWords.length) continue;
		for (let i = 0; i <= normTokens.length - patWords.length; i++) {
			let ok = true;
			for (let j = 0; j < patWords.length - 1; j++) {
				if (normTokens[i + j] !== patWords[j] && rawTokens[i + j] !== patWords[j]) { ok = false; break; }
			}
			if (!ok) continue;
			const tail = normTokens[i + patWords.length - 1]!;
			const rawTail = rawTokens[i + patWords.length - 1]!;
			const tailMatch = wildcard
				? tail.startsWith(lastPrefix) || rawTail.startsWith(lastPrefix)
				: tail === lastPrefix || rawTail === lastPrefix;
			if (tailMatch) return rawTokens.slice(i, i + patWords.length).join(" ");
		}
	}
	return undefined;
}

export function matchesHardDeny(
	command: string,
	patterns: string[],
	platform: ClassifierPlatform = "posix",
	/** 调用方已小写的命令（省略则自行小写；结果逐字节一致）。 */
	lowered?: string,
): boolean {
	return describeHardDenyHit(command, patterns, platform, lowered) !== undefined;
}

/**
 * B2（2026-12-22 运行编号 6ceab423 实发）：硬拒命中的判据披露——首个命中 pattern 命中的
 * argv 全词/basename 或多词短语。候选集构造与 matchesHardDeny 完全同源：返回非 undefined ⟺ matchesHardDeny 为 true。
 */
export function describeHardDenyHit(
	command: string,
	patterns: string[],
	platform: ClassifierPlatform = "posix",
	lowered?: string,
): { word: string } | undefined {
	if (patterns.length === 0) return undefined; // 空清单：不建候选集（长脚本上白扫一遍）
	const candidates = hardDenyCandidates(command, platform, lowered);
	if (candidates.size === 0) return undefined;
	let view: HardDenySegments | undefined; // 多词模式共享的分段视图（仅在有此类模式时才构造）
	for (const p of patterns) {
		const pat = p.trim().toLowerCase();
		if (!pat) continue;
		if (/\s/.test(pat)) {
			view ??= hardDenySegments(command, platform);
			const hit = matchMultiWordHardDeny(view, pat);
			if (hit) return { word: hit };
			continue;
		}
		if (pat.endsWith("*")) {
			// 通配前缀在模式级算一次（旧实现在候选循环内每词重算 pat.slice）
			const prefix = pat.slice(0, -1);
			for (const c of candidates) if (c.startsWith(prefix)) return { word: c };
			continue;
		}
		// 精确匹配走 Set 查找（旧实现线性扫全部候选）：命中值与「首个等值候选」逐字相同
		if (candidates.has(pat)) return { word: pat };
	}
	return undefined;
}

/** 相对路径穿越：任一 token 的路径段含 ".."（a..b 不算）。白名单内也不放行。
 * windows：按 `\` `/` 双分隔符切段；驱动器前缀/UNC 属绝对路径 token，段内 `..` 同样拒。 */
/** JS `\s` 等价的字符判定（与 split(/\s+/) 同口径）：逐字符扫描时使用，避免逐字符正则。 */
function isJsSpaceCode(c: number): boolean {
	return c === 32 || (c >= 9 && c <= 13) || c === 0x00a0 || c === 0x1680
		|| (c >= 0x2000 && c <= 0x200a) || c === 0x2028 || c === 0x2029 || c === 0x202f
		|| c === 0x205f || c === 0x3000 || c === 0xfeff;
}

export function containsParentDir(command: string, platform: ClassifierPlatform = "posix"): boolean {
	// 逐字符扫描替代「split 全串 + 逐 token split 路径段」：命令 ≤4KB 时省下数千个临时字符串，
	// 语义与 `token.split(sep).includes("..")` 逐位一致（段边界 = 空白 ∪ 路径分隔符；段恰为 ".."）。
	const windows = platform === "windows";
	const len = command.length;
	let start = 0;
	for (let i = 0; i <= len; i++) {
		const atEnd = i === len;
		const c = atEnd ? 32 : command.charCodeAt(i);
		const boundary = atEnd || isJsSpaceCode(c) || c === 0x2f /* / */ || (windows && c === 0x5c) /* \ */;
		if (!boundary) continue;
		if (i - start === 2 && command.charCodeAt(start) === 0x2e && command.charCodeAt(start + 1) === 0x2e) return true;
		start = i + 1;
	}
	return false;
}

/** 裸 `~` / `~/...`（win32 含 `~\...`）token 检测：argv 直跑工具不会展开波浪号。 */
export function hasTildePath(command: string, platform: ClassifierPlatform = "posix"): boolean {
	// 同款免分配扫描：token 边界 = 空白；判定 tok === "~" 或 tok 以 "~/"（win32 另含 "~\\"）开头。
	const windows = platform === "windows";
	const len = command.length;
	let start = -1;
	for (let i = 0; i <= len; i++) {
		const atEnd = i === len;
		const c = atEnd ? 32 : command.charCodeAt(i);
		const space = atEnd || isJsSpaceCode(c);
		if (!space) {
			if (start < 0) start = i;
			continue;
		}
		if (start >= 0) {
			const size = i - start;
			if (size === 1 && command.charCodeAt(start) === 0x7e /* ~ */) return true;
			if (size >= 2 && command.charCodeAt(start) === 0x7e && (command.charCodeAt(start + 1) === 0x2f || (windows && command.charCodeAt(start + 1) === 0x5c))) return true;
			start = -1;
		}
	}
	return false;
}

/** 接受文件路径参数的只读命令（用于绝对路径目录边界校验；ps/df/systemctl 等系统信息命令不在内）。 */
const PATH_SCOPED_READ_ONLY = new Set([
	"ls", "cat", "head", "tail", "wc", "file", "stat", "du",
	"grep", "egrep", "fgrep", "zgrep", "rg", "diff", "cmp",
	"md5sum", "sha1sum", "sha256sum", "cksum", "readlink", "realpath",
	"cut", "uniq", "comm", "column", "tac", "rev", "join", "paste",
]);

/** 常见虚拟/空设备只读路径精确白名单（不放行整棵 /proc/，防 /proc/self/environ 泄密与 /proc/1/root 越界）。 */
const ALLOWED_VIRTUAL_READ_PATHS = new Set([
	"/dev/null",
	"/proc/meminfo",
	"/proc/cpuinfo",
	"/proc/loadavg",
	"/proc/uptime",
	"/proc/version",
	"/proc/stat",
	"/proc/mounts",
]);

function isAllowedVirtualReadPath(target: string, platform: ClassifierPlatform): boolean {
	if (platform === "windows") return false;
	return ALLOWED_VIRTUAL_READ_PATHS.has(target);
}

function isAbsoluteToken(tok: string, platform: ClassifierPlatform): boolean {
	if (platform === "windows") return /^(?:[a-zA-Z]:[\\/]|\\\\)/.test(tok);
	return tok.startsWith("/");
}

/**
 * 校验只读命令的路径参数是否越出允许根目录集合（roots）。
 * 返回首个越界路径 token；全部在允许根内（或命令非文件类只读）返回 undefined。
 * 刻意只收窄「内置只读免审路径」——运营者显式 allowlist 放行的命令不受此限。
 */
export function findDisallowedReadOnlyPath(
	command: string,
	roots: readonly string[],
	cwd?: string,
	platform: ClassifierPlatform = "posix",
): string | undefined {
	if (!roots.length) return undefined;
	const argv = command.trim().replace(/\s+/g, " ").split(" ").filter(Boolean);
	let head = (argv[0] ?? "").split(platform === "windows" ? /[\\/]/ : "/").pop()?.toLowerCase() ?? "";
	if (platform === "windows" && WIN_EXE_SUFFIX.test(head)) head = head.slice(0, -4);
	if (!PATH_SCOPED_READ_ONLY.has(head)) return undefined;
	const isGrepLike = head === "grep" || head === "egrep" || head === "fgrep" || head === "zgrep" || head === "rg";
	let skippedPattern = !isGrepLike;
	const args = argv.slice(1);
	for (let i = 0; i < args.length; i++) {
		const raw = args[i]!;
		if (raw === "--") continue;
		if (raw.startsWith("-")) {
			// grep -e <pat> / --regexp=<pat> 已提供模式，后续位置参数全是路径。
			if (isGrepLike && (raw === "-e" || raw === "--regexp" || raw.startsWith("--regexp="))) skippedPattern = true;
			if (isGrepLike && (raw === "-f" || raw === "--file") && args[i + 1]) {
				const f = args[++i]!;
				if (isAbsoluteToken(f, platform) && !isAllowedVirtualReadPath(f, platform)) {
					const ok = roots.some((root) => containsPathFs(root, f, { inclusive: true }));
					if (!ok) return f;
				}
			}
			continue;
		}
		if (raw === "~" || raw.startsWith("~/") || (platform === "windows" && raw.startsWith("~\\"))) return raw;
		// 对 grep/rg：首个非 flag 参数若不是绝对路径，视为模式串跳过。
		if (!skippedPattern && !isAbsoluteToken(raw, platform)) {
			skippedPattern = true;
			continue;
		}
		if (isAbsoluteToken(raw, platform)) {
			if (isAllowedVirtualReadPath(raw, platform)) continue;
			const ok = roots.some((root) => containsPathFs(root, raw, { inclusive: true }));
			if (!ok) return raw;
		} else if (cwd) {
			const resolved = platform === "windows" ? path.win32.resolve(cwd, raw) : path.resolve(cwd, raw);
			const ok = roots.some((root) => containsPathFs(root, resolved, { inclusive: true }));
			if (!ok) return raw;
		}
	}
	return undefined;
}

/**
 * R5 内置只读放行清单（BRD-001）：宿主维护的无副作用诊断/读取命令，在白名单与
 * auto-reviewer 之前直接放行——管理员聊天会话没有只读文件工具，ls/cat/grep 走 bash
 * 是唯一途径，不应每次都付一次 reviewer LLM 调用或审批卡。
 *
 * 分层：
 * - 简单只读：任意参数都无副作用（敏感/硬拒/元字符/父目录穿越已在更早层拦截）；
 * - 子命令白名单：`git status`/`systemctl status` 只读，`git push`/`systemctl restart` 不在名单；
 * - token 守卫：journalctl/dmesg 默认只读，但 --rotate/--vacuum/-c 等变异 token 命中即不算只读。
 * 刻意不收录：find（-delete）、sort（-o 写文件）、date（-s 改时钟）、env/nohup/xargs（可拉起任意进程）、
 * ip/ifconfig（可改网络）、ping（网络出口）——凡有任一参数形态可产生副作用的命令一律不进清单。
 */
const READ_ONLY_SIMPLE = new Set([
	"ls", "pwd", "cat", "head", "tail", "wc", "file", "stat", "du", "df", "free", "ps", "uptime",
	"who", "w", "whoami", "id", "groups", "uname", "arch", "nproc", "lscpu", "lsblk",
	"pidof", "pgrep", "vmstat", "iostat", "lsof", "ss", "netstat",
	"which", "whereis", "locale",
	"echo", "printf", "seq", "sleep", "true", "false",
	"grep", "egrep", "fgrep", "zgrep", "diff", "cmp",
	// BRD-043 R5：jq 纯过滤（stdin→stdout 变换，无副作用形态）——与 matchesReadOnly 同源同口径扩展。
	"jq",
	"md5sum", "sha1sum", "sha256sum", "cksum", "basename", "dirname", "readlink", "realpath",
	"cut", "tr", "uniq", "comm", "column", "tac", "rev", "join", "paste",
]);

/** 子命令级只读：仅当第一个参数（子命令）在名单内才视为只读。 */
const READ_ONLY_SUBCOMMANDS = new Map<string, Set<string>>([
	["git", new Set(["status", "log", "diff", "show"])],
	["systemctl", new Set(["status", "is-active", "is-enabled", "is-failed", "list-units", "list-unit-files", "list-timers", "list-dependencies", "show", "cat"])],
]);

/**
 * [BRD-052 流面迁移 2027-01-01] ease-cli 只读族（子命令级白名单，fail-closed）：
 * 上游 omnisight skill（/opt/ease-lynes/resources/skills/omnisight/ease-cli，COMMANDS.md
 * 0.9.2 只读面）同源口径——聊天内只读查询经 bash 内置只读免审直达（替代已删除的
 * vendored skills/ease Python 派发表：命令词钉死、值位只填值）。
 * 刻意不收录（变更面一律走审批链）：task create/answer/choose/pause/resume/cancel/
 * retry/terminate、task delegation cancel/digest、cleanup run、team/project/issue create、
 * init、/login、/logout。全局 flag（-o/--output＋值、--json、-h/-V）先行剥离再判族。
 */
const EASE_CLI_READONLY_TOP = new Set(["status", "whoami", "agent-context", "guide", "help"]);
const EASE_CLI_READONLY_GROUPS = new Map<string, Set<string>>([
	["task", new Set(["list", "detail", "progress", "summary", "pending", "messages", "tree", "watch", "watch-stream", "locate", "diagnose"])],
	["project", new Set(["list", "members", "sessions"])],
	["team", new Set(["list", "get", "sessions"])],
	["repo", new Set(["find"])],
	["issue", new Set(["recent"])],
	["self-heal", new Set(["audit"])],
	["cleanup", new Set(["preview", "report"])],
]);

function isEaseCliReadonly(tokens: string[]): boolean {
	// 剥离全局 flag（commander 全局项只能出现在子命令前）：-o/--output 吃值，--json/-h/-V 单体。
	let i = 0;
	for (; i < tokens.length; i++) {
		const tok = tokens[i]!;
		if (tok === "-o" || tok === "--output") { i += 1; continue; }
		if (tok === "--json" || tok === "-h" || tok === "--help" || tok === "-V" || tok === "--version") continue;
		break;
	}
	const group = (tokens[i] ?? "").toLowerCase();
	const sub = (tokens[i + 1] ?? "").toLowerCase();
	if (EASE_CLI_READONLY_TOP.has(group)) return true;
	const subs = EASE_CLI_READONLY_GROUPS.get(group);
	if (subs === undefined) return false;
	if (group === "task" && sub === "delegation") return (tokens[i + 2] ?? "").toLowerCase() === "status"; // 三层：仅 delegation status 只读
	return subs.has(sub);
}

/** token 守卫：返回 true 表示本次调用的参数全部只读。 */
const READ_ONLY_TOKEN_GUARDS = new Map<string, (tokens: string[]) => boolean>([
	// journalctl 清理/信号类变异：--rotate/--flush/--vacuum-*/--relinquish-var/--sync/--signal
	["journalctl", (tokens) => !tokens.some((tok) =>
		["--rotate", "--flush", "--sync", "--signal", "--relinquish-var"].includes(tok) || tok.startsWith("--vacuum"))],
	// dmesg 清内核环缓冲/改控制台日志级：-c/--read-clear/--console-level
	["dmesg", (tokens) => !tokens.some((tok) => tok === "-c" || tok === "--read-clear" || tok.startsWith("--console-level"))],
	// rg --pre / --pre-glob 可拉起外部预处理器执行任意命令，命中即非只读
	["rg", (tokens) => !tokens.some((tok) => tok === "--pre" || tok.startsWith("--pre=") || tok === "--pre-glob" || tok.startsWith("--pre-glob="))],
	// [BRD-052 流面迁移] ease-cli 只读族（task/project/team/repo/issue/self-heal/cleanup 查询面；
	// 变更类 create/answer/choose/terminate 等不在族内 → 走审批链）
	["ease-cli", isEaseCliReadonly],
]);

/* BRD-013 R3：Windows 平台专属只读清单（∪ 通用清单，只增不减）。 */
const WIN_READ_ONLY_SIMPLE = new Set(["tasklist", "systeminfo", "hostname", "driverquery"]);
const WIN_READ_ONLY_SUBCOMMANDS = new Map<string, Set<string>>([
	["reg", new Set(["query"])],
	["sc", new Set(["query", "qc", "qdescription", "qfailure"])],
	["schtasks", new Set(["query"])],
	["wevtutil", new Set(["qe"])],
]);
const WIN_READ_ONLY_TOKEN_GUARDS = new Map<string, (tokens: string[]) => boolean>([
	// ipconfig 的变异形态：/release /renew /flushdns /registerdns /setclassid /setdns 任一命中即非只读
	["ipconfig", (tokens) => !tokens.some((tok) =>
		["/release", "/renew", "/flushdns", "/registerdns", "/setclassid", "/setdns"].includes(tok.toLowerCase()))],
]);

/** 内置只读判定：head 取 basename（/bin/ls ≡ ls）；大小写不敏感。
 * BRD-013 R3：windows 在通用清单之上 ∪ 平台专属清单（清单只增不减），head 同样剥路径与可执行后缀。 */
export function matchesReadOnly(
	command: string,
	platform: ClassifierPlatform = "posix",
	/** classifyCommand 已算好的归一串（省略则自行归一——对外语义不变）。 */
	normalized?: string,
): boolean {
	const argv = (normalized ?? command.trim().replace(/\s+/g, " ")).split(" ").filter(Boolean);
	let head = (argv[0] ?? "").split(platform === "windows" ? /[\\/]/ : "/").pop()?.toLowerCase() ?? "";
	if (platform === "windows" && WIN_EXE_SUFFIX.test(head)) head = head.slice(0, -4);
	if (!head) return false;
	if (platform === "windows") {
		if (WIN_READ_ONLY_SIMPLE.has(head)) return true;
		const guard = WIN_READ_ONLY_TOKEN_GUARDS.get(head);
		if (guard) return guard(argv.slice(1));
		const subs = WIN_READ_ONLY_SUBCOMMANDS.get(head);
		if (subs !== undefined && subs.has((argv[1] ?? "").toLowerCase())) return true;
	}
	if (READ_ONLY_SIMPLE.has(head)) return true;
	const guard = READ_ONLY_TOKEN_GUARDS.get(head);
	if (guard) return guard(argv.slice(1));
	const subs = READ_ONLY_SUBCOMMANDS.get(head);
	if (subs === undefined || !subs.has((argv[1] ?? "").toLowerCase())) return false;
	// git diff --output=<file> 可写盘、--ext-diff 可执行外部 diff 程序，均非只读。
	if (head === "git" && (argv[1] ?? "").toLowerCase() === "diff") {
		if (argv.slice(2).some((tok) => tok === "--output" || tok.startsWith("--output=") || tok === "--ext-diff")) return false;
	}
	return true;
}

/** 位置参数路径形态归一：./ 前缀与尾部 / 不改变语义（/tmp/ ≡ /tmp ≡ ./tmp）。 */
function normalizeArgToken(tok: string): string {
	let t = tok;
	while (t.startsWith("./")) t = t.slice(2);
	if (t.length > 1) t = t.replace(/\/+$/, "");
	return t;
}

export interface CommandParts {
	exec: string;
	flags: string[];
	positional: string[];
}

/**
 * R4 作用域匹配的规范化（BRD-001）：可执行文件取 basename、flag 集排序、位置参数保序
 * + 路径形态归一。仅用于「用户已明示放行」的命令匹配（/approve session|always），
 * 不参与放行判定本身——分类器（元字符/硬拒/敏感/穿越）永远先于作用域匹配运行。
 */
export function canonicalCommandParts(command: string, platform: ClassifierPlatform = "posix"): CommandParts {
	const argv = command.trim().replace(/\s+/g, " ").split(" ").filter(Boolean);
	let exec = (argv.shift() ?? "").split(platform === "windows" ? /[\\/]/ : "/").pop()?.toLowerCase() ?? "";
	if (platform === "windows" && WIN_EXE_SUFFIX.test(exec)) exec = exec.slice(0, -4);
	const flags: string[] = [];
	const positional: string[] = [];
	for (const tok of argv) (tok.length > 1 && tok.startsWith("-") ? flags : positional).push(normalizeArgToken(tok));
	flags.sort();
	return { exec, flags, positional };
}

/** 纯信息类 flag（输出措辞/帮助/版本），不改变命令语义：追加它们不算新命令。 */
function isHarmlessFlag(flag: string): boolean {
	if (flag.startsWith("--")) {
		const long = flag.toLowerCase();
		return long === "--help" || long === "--version" || long === "--verbose" || long === "--quiet";
	}
	// 已分解的短 flag（单字母）
	return flag.length === 2 && "hvqV".includes(flag[1]!);
}

/**
 * flag 集合展开比较：组合短 flag 分解为单字母（-la → {l,a}），长 flag 保留整体。
 * 使 `ls -la` ≡ `ls -l -a` ≡ `ls -al`，且 `-la` → `-lav` 的增量可逐字母判定是否纯信息类。
 */
function expandFlags(flags: string[]): Set<string> {
	const out = new Set<string>();
	for (const flag of flags) {
		if (flag.startsWith("--") || flag.length <= 2) out.add(flag);
		else for (const ch of flag.slice(1)) out.add(`-${ch}`);
	}
	return out;
}

/**
 * 作用域匹配（R4）：同可执行文件 + 同位置参数（保序归一）即同一命令；flag 集相同，
 * 或候选仅多出纯信息类 flag（-v/-h/--help/--version/-q 等）也算同一命令。
 * 刻意 fail-closed：任何位置参数变化（换文件 mv a b → mv a b c）或语义性 flag
 * （find -delete、-f、-y）都不匹配——作用域放行绝不因文本方差扩大执行面。
 */
export function commandScopeMatches(approved: string, candidate: string, platform: ClassifierPlatform = "posix"): boolean {
	const a = canonicalCommandParts(approved, platform);
	const b = canonicalCommandParts(candidate, platform);
	if (a.exec !== b.exec) return false;
	if (a.positional.join(" ") !== b.positional.join(" ")) return false;
	const fa = expandFlags(a.flags);
	const fb = expandFlags(b.flags);
	if (fa.size === fb.size && [...fa].every((f) => fb.has(f))) return true;
	if (fb.size <= fa.size) return false;
	return [...fa].every((f) => fb.has(f))
		&& [...fb].filter((f) => !fa.has(f)).every(isHarmlessFlag);
}

/** 超长命令直接拒绝：多通配白名单 + 无上限输入存在多项式回溯（ReDoS），也压滥用面。 */
export const MAX_COMMAND_CHARS = 4096;

export type CommandVerdict = "run" | "reject" | "reject-sensitive" | "reject-harddeny" | "needs-approval";

/**
 * 三级分类（shell 安全原则）：元字符 → 硬拒清单 → 敏感目标 → 白名单。
 * 硬拒/敏感优先于白名单：白名单放行不了密钥读取与系统破坏命令；
 * 元字符拒绝任何配置都不可绕过。
 * BRD-013 R3：platform 默认 posix（现行为逐字节不变）；windows 先 CRLF→LF 归一再分类，
 * 元字符/穿越/basename/敏感子串按 Windows 口径（tools/bash.ts 平台矩阵测试钉住）。
 */
export function classifyCommand(
	command: string,
	opts: {
		allowlist: string[]; sensitivePatterns?: string[]; hardDeny?: string[]; needsApproval?: boolean;
		platform?: ClassifierPlatform; allowReadOnly?: boolean;
	},
): CommandVerdict {
	const platform = opts.platform ?? "posix";
	// windows：先 CRLF→LF 归一再分类；元字符检查取**归一后未折叠**文本——行边界（\n）不被
	// 空白折叠吞掉（posix 同口径：原始文本含换行即拒）。posix 分支 normalized === command（逐字节不变）。
	const normalized = platform === "windows" ? normalizeScriptNewlines(command) : command;
	const cmd = normalized.trim().replace(/\s+/g, " ");
	if (cmd === "" || hasShellMetachar(normalized, platform)) return "reject";
	if (command.length > MAX_COMMAND_CHARS) return "reject";
	if (matchesHardDeny(cmd, opts.hardDeny ?? [], platform)) return "reject-harddeny";
	if (matchesSensitive(cmd, opts.sensitivePatterns ?? [], platform)) return "reject-sensitive";
	if (containsParentDir(cmd, platform)) return "reject";
	if (matchesAllowlist(platform === "windows" ? cmd : command, opts.allowlist, platform, platform === "windows" ? undefined : cmd)) return "run";
	// R5 内置只读放行（BRD-001）：ls/cat/grep 等无副作用诊断命令免审免卡，
	// 在白名单与 reviewer/审批之前直接放行；敏感/硬拒/穿越已在上方先行拦截。
	if (opts.allowReadOnly !== false && matchesReadOnly(cmd, platform, cmd)) return "run";
	// 审批模式：白名单外命令不直接拒绝，转交审批层（敏感/硬拒/元字符已在上方先行拦截，不可批）。
	return opts.needsApproval ? "needs-approval" : "reject";
}

/** 仅允许单行、无父目录穿越的命令进入固定入口识别。 */
export function commandWrapperHint(
	command: string, wrapperHint: ((command: string) => SolidifiedWrapperHint | null) | undefined,
	platform: ClassifierPlatform, guards: { sensitivePatterns?: string[]; hardDeny?: string[] },
): SolidifiedWrapperHint | null {
	if (!wrapperHint || command.length > MAX_COMMAND_CHARS || /[\r\n]/.test(command) || containsParentDir(command, platform)) return null;
	if (hasShellMetachar(command, platform)) {
		if (matchesHardDeny(command, guards.hardDeny ?? [], platform)) return { kind: "blocked", text: "FORBIDDEN: 命令命中硬拒绝清单。" };
		if (matchesSensitive(command, guards.sensitivePatterns ?? [], platform)) return { kind: "blocked", text: "DENIED: 命令命中敏感目标。" };
	}
	return wrapperHint(command);
}

/** 白名单命令、只读诊断和固定技能入口共用的命令工具。 */
export function createBashTool(opts: {
	allowlist: string[];
	timeoutMs?: number;
	maxOutputChars?: number;
	cwd?: string;
	authorize?: () => boolean;
	allowReadOnly?: boolean;
	/** BRD-006 R4：溢出落盘目录（<stateDir>）；传入后输出超 toolResultMaxChars 时写 spillover 文件返回桩，不再纯截断。 */
	stateDir?: string;
	/** BRD-006 R4：溢出阈值（默认 100K 字符，建议传 config.toolResultMaxChars）。 */
	resultMaxChars?: number;
	/** 敏感目标子串（命中即拒，白名单也不可越过）；不传 = 不启用该层 */
	sensitivePatterns?: string[];
	/** 硬拒清单（argv 首词，`*` 后缀通配；任何配置不可越过）；不传 = 不启用该层 */
	hardDeny?: string[];
	/** 审批模式：白名单外命令转 needs-approval 而非直接拒绝 */
	needsApprovalVerdict?: boolean;
	/** 审批钩子：返回审批卡文本（等待用户）或 null（会话/永久已放行，直接执行）；why = 审查理由（Hermes 式 Why it was flagged） */
	onNeedsApproval?: (command: string, why?: string) => Promise<string | null>;
	/** 已固化技能入口调用改道（#568 同族：防止模型经 run_whitelisted_command 直跑 skills/<name>/scripts/... 触发审批卡）。 */
	wrapperHint?: (command: string) => SolidifiedWrapperHint | null;
	/** 可选：命中固化纯包装 redirect 时透明委派执行（复用 run_adopted_skill 全套门禁；返回 null 回退引导文案）。 */
	executeRedirect?: (skill: string, args: readonly string[], signal?: AbortSignal) => Promise<string | null>;
	/** 只读免审允许的根目录集合（动态现读；传入后内置只读命令越界路径不再免审直放，杜绝扫盘 /root /opt /srv 等）。 */
	readonlyRoots?: () => readonly string[];
	/** 自动审查钩子（auto-reviewer）：白名单未命中且进入审批前先经 LLM 判决；
	 * allow=本次放行 / deny=拒并给理由 / ask=转人工审批卡。审查失败时钩子自身应回 ask。 */
	onMissReview?: (command: string) => Promise<{ verdict: "allow" | "deny" | "ask"; reason: string }>;
}): ToolDefinition {
	const timeoutMs = opts.timeoutMs ?? 120_000;
	const maxOutputChars = opts.maxOutputChars ?? 20_000;
	// BRD-006 R4：超阈值的完整输出落盘返回桩（写入失败回退纯截断）；未配置 stateDir = 维持旧行为。
	const withSpillover = (output: string): string => {
		const spilled = opts.stateDir
			? spillResult({ stateDir: opts.stateDir, tool: "bash", output, maxChars: opts.resultMaxChars })
			: undefined;
		if (spilled) return spilled.stub;
		return truncate(output);
	};
	const parameters = {
		type: "object",
		properties: {
			command: { type: "string", description: "The shell command to run" },
		},
		required: ["command"],
		// SAFETY: 纯 JSON Schema 对象，SDK 工具适配器按原样校验参数。
	} as never;

	const truncate = (s: string): string =>
		s.length > maxOutputChars
			? `${s.slice(0, maxOutputChars)}…(truncated, ${s.length} chars total)`
			: s;

	const baseHome = opts.cwd ?? opts.stateDir;
	const homePathHint = baseHome ? `${baseHome}/<指定目录>` : "<stateDir>/<指定目录>";
	return {
		name: "run_whitelisted_command",
		label: "Run whitelisted command",
		description: `Run a shell command on this machine. Operator-allowlisted commands run directly; common read-only diagnostic commands (ls/cat/grep/ps/systemctl status/...) are always allowed without approval; anything else is rejected or requires the user's approval. Commands touching sensitive files (keys/credentials) or system-destructive commands are always rejected, even if allowlisted.`,
		// 单源纪律：改前先读原内容（SESSION_RULES）、路径/$HOME 约定（宿主 homeAnchorRule）、
		// 输出只给摘要（SHELL_OUTPUT_REPORT_RULE 或本工具 line 4，子会话无宿主段）均不得在此重复陈述——
		// 同一规则在上下文里出现两次只会稀释注意力并白烧 token。路径约定由 chat/定时任务宿主段承载，
		// CLI 侧（ask --tools / job run）由调用方补 homeAnchorRule 承接同一语义。
		promptGuidelines: ["只读诊断命令（ls/cat/grep/ps/systemctl status/git log 等）直接可用、无需审批；修改状态的命令需要用户审批——先想清楚最小必要命令再提交。", "已固化的 skill 固定脚本优先经 `run_adopted_skill` 执行（免审批），不要经本工具直跑 `skills/<name>/scripts/...`。", "命令执行异常时，先根据退出信息定位问题和已产生的副作用；通过本工具尝试合规的修正并核验结果。", "命令输出仅供你分析：回复用户只给关键摘要，不要原样返回 JSON/Markdown 原文、临时结果或中间文件。"],
		parameters,
		execute: async (_toolCallId: string, params: unknown, signal: AbortSignal | undefined) => {
			const command = String((params as { command?: unknown }).command ?? "").trim();
			const allowlist = opts.allowlist;
			const verdict = classifyCommand(command, {
				allowlist,
				sensitivePatterns: opts.sensitivePatterns,
				hardDeny: opts.hardDeny,
				needsApproval: opts.needsApprovalVerdict, allowReadOnly: opts.allowReadOnly,
				platform: classifierPlatform(), // BRD-013 R3：分类平台单源（进程生命周期内恒定）
			});
			if (verdict === "reject-harddeny") {
				return textResult("FORBIDDEN: 命令命中硬拒绝清单（系统级破坏命令），任何配置都不能放行。");
			}
			if (verdict === "reject-sensitive") {
				return textResult("DENIED: 命令命中敏感目标（密钥/凭据文件），拒绝执行。");
			}
			const platform = classifierPlatform();
			// 固定入口即使命中白名单也走授权复查。带引号的调用只允许改道，绝不交给 shell。
			const hint = commandWrapperHint(command, opts.wrapperHint, platform, opts);
			if (hint?.kind === "blocked") return textResult(hint.text);
			if (hint?.kind === "redirect") {
				if (opts.authorize?.() === false) return textResult("DENIED: 当前会话的执行权限已变化。");
				log.warn("[script] wrapper-redirected", { channel: "bash", skill: hint.skill });
				if (opts.executeRedirect) {
					const direct = await opts.executeRedirect(hint.skill, hint.args ?? [], signal);
					if (direct !== null) return textResult(direct);
				}
				return textResult(hint.text);
			}
			if (verdict === "needs-approval") {
				if (hasTildePath(command, classifierPlatform())) {
					return textResult(
						`REJECTED: 本工具按 argv 直跑，不会展开 \`~\`。请改用相对路径（如 \`skills/<name>\`）或字面路径 \`${homePathHint}\`。`,
					);
				}
				let allowed = false;
				let reviewReason: string | undefined = hint?.kind === "hint" ? hint.text : undefined;
				if (opts.onMissReview) {
					// auto-reviewer：机器审查先于人工（allow 本次放行 / deny 拒并给理由 / ask 转人工）。
					// 只是降噪层：元字符/硬拒/敏感在更早的分类器已拒，不经此层。
					const review = await opts.onMissReview(command);
					if (review.verdict === "allow") allowed = true;
					if (review.verdict === "ask") reviewReason = [hint?.kind === "hint" ? hint.text : undefined, review.reason].filter(Boolean).join("\n") || undefined;
					else if (review.verdict === "deny") {
						return textResult(
							`DENY: 自动审查拒绝执行该命令${review.reason ? `（${review.reason}）` : ""}。可改用更安全的等价命令，或让用户确认后重试。`,
						);
					}
				}
				if (!allowed) {
					if (!opts.onNeedsApproval) {
						return textResult(`REJECTED: command not in allowlist. Allowed patterns: ${allowlist.join("; ")}`);
					}
					// ask 判决理由随命令进审批卡（Hermes 式 Why it was flagged）。
					const prompt = await opts.onNeedsApproval(command, reviewReason);
					if (prompt !== null) return textResult(prompt);
					allowed = true; // 会话/永久已放行 → 继续按 argv 直跑
				}
				if (!allowed) {
					return textResult(
						`REJECTED: command not in allowlist. Allowed patterns: ${allowlist.join("; ")}`,
					);
				}
			} else if (verdict !== "run") {
				if (!containsParentDir(command, platform)) {
					if (hasShellMetachar(command, platform)) {
						return textResult(
							`REJECTED: 本工具按 argv 直跑，不支持 shell 元字符或变量展开（如 \`$\`、引号、\`&&\`、管道）。请改用相对路径（如 \`skills/<name>\`）或字面路径 \`${homePathHint}\`；确需 shell 语法请使用 run_shell_script。`,
						);
					}
				}
				return textResult(
					`REJECTED: command not in allowlist. Allowed patterns: ${allowlist.join("; ")}`,
				);
			} else {
				if (!matchesAllowlist(command, allowlist, platform)) {
					// 仅收窄「内置只读免审路径」（运营者显式 allowlist 不受此限）：拒裸 `~` 与越界绝对路径，杜绝发散扫盘。
					if (hasTildePath(command, platform)) {
						return textResult(
							`REJECTED: 本工具按 argv 直跑，不会展开 \`~\`。请改用相对路径（如 \`skills/<name>\`）或字面路径 \`${homePathHint}\`。`,
						);
					}
					const roots = opts.readonlyRoots?.();
					if (roots?.length) {
						const disallowed = findDisallowedReadOnlyPath(command, roots, opts.cwd, platform);
						if (disallowed) {
							return textResult(
								`REJECTED: 只读免审路径越界（\`${disallowed}\`）——仅允许免审读取 ${roots.join("、")} 内的路径（当前工作目录：${opts.cwd ?? baseHome ?? "默认"}）。不要探测无关系统目录；若目标确实在允许范围外，请先向用户确认路径。`,
							);
						}
					}
				}
			}
			try {
				if (opts.authorize?.() === false) return textResult("DENIED: 当前会话的执行权限已变化。");
				// 直接执行 argv，不经过 shell，不做变量、通配符或命令替换。
				// BRD-028 R2：与审批后执行共用统一启动器（同一份已校验 argv 启动）。
				const result = await launchValidatedCommand(command, {
					cwd: opts.cwd, timeoutMs, signal: signal ?? undefined, maxBuffer: 4 * 1024 * 1024,
				});
				if (result.aborted) return textResult(`ABORTED\n${truncate(result.output)}`);
				if (result.killed) return textResult(`TIMEOUT after ${timeoutMs}ms\n${truncate(result.output)}`);
				if (result.exitCode !== 0) {
					const reason = result.exitCode === null ? "进程被信号终止" : `退出码 ${result.exitCode}`;
					const out = truncate(result.output || "(unknown error)");
					const cwdHint = opts.cwd && /No such file or directory|cannot access|ENOENT/i.test(result.output)
						? `\n（当前工作目录：${opts.cwd}；不要发散探测 /root、/opt、/srv、/data 等无关目录。）`
						: "";
					return textResult(`命令执行失败（${reason}）：\n${out}${cwdHint}`);
				}
				return textResult(withSpillover(result.output || "(no output)"));
			} catch (err) {
				const e = err as { stdout?: string; stderr?: string; killed?: boolean; code?: string | number; message?: string };
				const output = [e.stderr, e.stdout, e.message].filter(Boolean).join("\n");
				if (signal?.aborted) return textResult(`ABORTED\n${truncate(output)}`);
				if (e.killed) return textResult(`TIMEOUT after ${timeoutMs}ms\n${truncate(output)}`);
				return textResult(`命令执行失败${e.code === undefined ? "" : `（退出码 ${e.code}）`}：\n${truncate(output || "(unknown error)")}`);
			}
		},
		// SAFETY: 工具对象为字面量（name/label/description/parameters/execute），结构与 SDK ToolDefinition 契约一致。
	} satisfies ToolDefinition;
}

