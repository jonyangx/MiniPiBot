import { spawnSync } from "node:child_process";
import fs, { constants, promises as fsp } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

/**
 * BRD-013 R1：平台差异唯一来源。
 *
 * 硬规则：除本文件与测试外，业务代码禁止直接读 `process.platform`（test/infra/platform-guard.test.ts
 * 扫描守卫）。所有函数的第一形态是「显式传入平台/依赖」，默认值才是真实环境——与既有
 * resolveBackend(exists, platform) / probeBwrap(platform) 同构，macOS 开发机即可单测覆盖 win32 分支。
 *
 * Linux 零回退：POSIX 分支与迁移前行为逐字节一致（LINUX_PATH/MAC_PATH/codingEnv 原文迁入）；
 * 探测全部一次并缓存（resetPlatformInfoCache 供测试隔离）。
 */

export type PlatformId = "linux" | "darwin" | "win32" | "other";

/** 同步子进程调用结果（icacls/whoami/taskkill 等注入缝）。 */
export interface RunResult {
	status: number | null;
	stdout: string;
	stderr: string;
}
export type SyncRunner = (cmd: string, args: string[], opts?: { timeoutMs?: number }) => RunResult;

const defaultSyncRunner: SyncRunner = (cmd, args, opts) => {
	const res = spawnSync(cmd, args, { encoding: "utf8", timeout: opts?.timeoutMs ?? 10_000, windowsHide: true });
	return { status: res.status, stdout: res.stdout ?? "", stderr: res.stderr ?? "" };
};

function normalizePlatform(raw: string): PlatformId {
	return raw === "linux" || raw === "darwin" || raw === "win32" ? raw : "other";
}

/* ------------------------------------------------------------------ */
/* 探测信息（启动一次、缓存）                                           */
/* ------------------------------------------------------------------ */

export interface PlatformInfo {
	os: PlatformId;
	arch: string;
	/** WSL 环境（WSL_DISTRO_NAME env 或 /proc/version 含 microsoft）。 */
	isWSL: boolean;
	/** 容器内（/.dockerenv）。 */
	isContainer: boolean;
	/** systemd 可用（/run/systemd/system）。 */
	hasSystemd: boolean;
	/** 文件系统大小写敏感（tmp 下建 probe 后 stat 大小写变体探测一次）。 */
	caseSensitiveFs: boolean;
}

export interface PlatformProbeDeps {
	platform: PlatformId;
	arch: string;
	env: NodeJS.ProcessEnv;
	exists: (p: string) => boolean;
	readText: (p: string) => string;
	tmpdir: () => string;
}

function probeCaseSensitiveFs(tmpdir: () => string): boolean {
	// 探测失败（tmpdir 不可写等）→ 默认按大小写敏感处理：对包含判断是 fail-closed 方向
	// （大小写变体路径会被拒，不会放行越界）。APFS/NTFS 逐目录例外由 doctor 呈现。
	const probe = path.join(tmpdir(), `mpb-cs-${Math.random().toString(36).slice(2)}`);
	let fd: number;
	try {
		fd = fs.openSync(probe, "wx");
		fs.closeSync(fd);
	} catch {
		return true;
	}
	try {
		fs.statSync(probe.toUpperCase());
		return false; // 大小写变体命中 → 不敏感
	} catch {
		return true;
	} finally {
		fs.rmSync(probe, { force: true });
	}
}

function computePlatformInfo(deps?: Partial<PlatformProbeDeps>): PlatformInfo {
	const env = deps?.env ?? process.env;
	const osId = deps?.platform ?? normalizePlatform(process.platform);
	const exists = deps?.exists ?? ((p: string) => fs.existsSync(p));
	const readText = deps?.readText ?? ((p: string) => fs.readFileSync(p, "utf8"));
	const isWSL = osId === "linux"
		&& (Boolean(env.WSL_DISTRO_NAME) || (() => {
			try { return readText("/proc/version").toLowerCase().includes("microsoft"); } catch { return false; }
		})());
	return {
		os: osId,
		arch: deps?.arch ?? process.arch,
		isWSL,
		isContainer: osId === "linux" && exists("/.dockerenv"),
		hasSystemd: osId === "linux" && exists("/run/systemd/system"),
		caseSensitiveFs: deps?.tmpdir ? probeCaseSensitiveFs(deps.tmpdir) : probeCaseSensitiveFs(() => os.tmpdir()),
	};
}

let cachedInfo: PlatformInfo | null = null;

/** 平台探测（启动一次、缓存；传入 deps 时按注入值新鲜计算、不读写缓存——测试缝）。 */
export function platformInfo(deps?: Partial<PlatformProbeDeps>): PlatformInfo {
	if (deps) return computePlatformInfo(deps);
	cachedInfo ??= computePlatformInfo();
	return cachedInfo;
}

/** 热路径快查（读缓存，无 syscall）。 */
export function platformId(): PlatformId {
	return platformInfo().os;
}

/**
 * BRD-013 发布矩阵键：`<platform>-<arch>`（linux-arm64 / win32-x64 / darwin-arm64）——
 * /update 预构建产物布局 `<base>/<platformArchKey>/` 与发布产物目录同名。
 * 未知平台归一 other；arch 归一为 [a-z0-9_]（异常值回退 unknown，键格式恒稳定）。
 * 显式传参 = 注入缝（按目标平台取键，不必是当前平台）。
 */
export function platformArchKey(deps?: { platform?: string; arch?: string }): string {
	const os = normalizePlatform(deps?.platform ?? process.platform);
	const arch = (deps?.arch ?? process.arch).toLowerCase().replace(/[^a-z0-9_]/g, "") || "unknown";
	return `${os}-${arch}`;
}

export function isPosix(): boolean {
	return platformId() !== "win32";
}

/** 测试隔离：清空本模块全部缓存（平台信息 / SID / 代码页）。 */
export function resetPlatformInfoCache(): void {
	cachedInfo = null;
	sidCache = undefined;
	consoleDecoder = undefined;
}

/* ------------------------------------------------------------------ */
/* 可执行解析（BRD-013 R1）                                             */
/* ------------------------------------------------------------------ */

export interface ExecutableResolution {
	/** spawn 程序（win32 .cmd/.bat 时为本体路径，需经 cmd.exe 调用）。 */
	cmd: string;
	preArgs: string[];
	/** true 时必须以 spawn("cmd.exe", cmdExeCommandLine(...), { windowsVerbatimArguments: true }) 调用。 */
	viaCmdExe: boolean;
}

function hasDirComponent(name: string): boolean {
	return name.includes("/") || name.includes("\\");
}

function extOf(name: string): string {
	const base = name.split(/[\\/]/).pop() ?? "";
	const dot = base.lastIndexOf(".");
	return dot > 0 ? base.slice(dot).toLowerCase() : "";
}

/** PATHEXT 语义：带目录成分 → 在该目录补扩展名；裸名 → 扫 PATH 逐目录×扩展名。 */
function resolveWin32Executable(name: string, opts: {
	pathEnv?: string; pathExt?: string; exists?: (p: string) => boolean;
}): ExecutableResolution {
	const exists = opts.exists ?? ((p: string) => fs.existsSync(p));
	const rawPathExt = opts.pathExt ?? process.env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD";
	const exts = rawPathExt
		.split(";").map((e) => e.trim().toLowerCase()).filter((e) => e.startsWith("."));
	const current = extOf(name);
	if (hasDirComponent(name)) {
		if (current === ".cmd" || current === ".bat") return { cmd: name, preArgs: [], viaCmdExe: true };
		if (current) return { cmd: name, preArgs: [], viaCmdExe: false };
		for (const ext of exts) {
			const candidate = `${name}${ext}`;
			if (exists(candidate)) {
				const extLower = ext.toLowerCase();
				return extLower === ".cmd" || extLower === ".bat"
					? { cmd: candidate, preArgs: [], viaCmdExe: true }
					: { cmd: candidate, preArgs: [], viaCmdExe: false };
			}
		}
		throw new Error(`找不到可执行文件: ${name}`);
	}
	const rawPathEnv = opts.pathEnv ?? process.env.PATH ?? process.env.Path ?? "";
	const dirs = rawPathEnv.split(";").map((d) => d.trim().replace(/^"|"$/g, "")).filter(Boolean);
	for (const dir of dirs) {
		for (const ext of exts) {
			const candidate = path.win32.join(dir, name + ext);
			if (!exists(candidate)) continue;
			const extLower = ext.toLowerCase();
			return extLower === ".cmd" || extLower === ".bat"
				? { cmd: candidate, preArgs: [], viaCmdExe: true }
				: { cmd: candidate, preArgs: [], viaCmdExe: false };
		}
	}
	throw new Error(`PATH 上找不到可执行文件: ${name}`);
}

/**
 * 按平台解析外部命令。POSIX 原样返回（spawn 语义不变）；win32 按 PATHEXT 扫 PATH，
 * .cmd/.bat（CVE-2024-27980 后不能直接 spawn）经 cmd.exe 包装（见 cmdExeCommandLine）。
 */
export function resolveExecutable(name: string, opts?: {
	platform?: PlatformId; pathEnv?: string; pathExt?: string; exists?: (p: string) => boolean;
}): ExecutableResolution {
	const platform = opts?.platform ?? platformId();
	if (platform !== "win32") return { cmd: name, preArgs: [], viaCmdExe: false };
	return resolveWin32Executable(name, {
		pathEnv: opts?.pathEnv,
		pathExt: opts?.pathExt,
		exists: opts?.exists,
	});
}

export interface SpawnSpec {
	program: string;
	args: string[];
	windowsVerbatimArguments: boolean;
}

/**
 * 统一跨平台子进程启动规格（BRD-032 R1）：POSIX 原样 argv；win32 经 resolveExecutable 解析，
 * .cmd/.bat 包装为 `cmd.exe /d /s /c`（windowsVerbatimArguments=true，不经自由 shell 拼接）。
 */
export function spawnSpec(executable: string, args: string[], opts?: {
	platform?: PlatformId; pathEnv?: string; pathExt?: string; exists?: (p: string) => boolean;
}): SpawnSpec {
	const resolution = resolveExecutable(executable, opts);
	const fullArgs = [...resolution.preArgs, ...args];
	if (!resolution.viaCmdExe) return { program: resolution.cmd, args: fullArgs, windowsVerbatimArguments: false };
	const line = cmdExeCommandLine(resolution.cmd, fullArgs);
	return { program: line[0]!, args: line.slice(1), windowsVerbatimArguments: true };
}

/* ------------------------------------------------------------------ */
/* cmd.exe 命令行构造（仅 .cmd/.bat 目标）                               */
/* ------------------------------------------------------------------ */

/**
 * MS CRT list2cmdline 引号规则（cmd.exe /c 解析 argv 的反解析口径）：
 * 空串/含空白/含引号 → 引号包裹；反斜杠字面保留，但引号前的连续反斜杠翻倍再补 1，尾随翻倍。
 * fail-closed：`%`（cmd 环境变量展开无行内转义）与换行直接拒——受控调用点（npm/claude）
 * 从不产生这类参数，静默变义比报错更危险。
 */
export function cmdExeQuoteArg(arg: string): string {
	if (/[\r\n]/.test(arg)) throw new Error("cmd.exe 参数不能包含换行符");
	if (arg.includes("%")) throw new Error(`cmd.exe 参数不能包含 %（环境变量展开无法安全转义）: ${arg.slice(0, 60)}`);
	const needsQuoting = arg === "" || /[\s"&|<>^()!]/.test(arg);
	if (!needsQuoting) return arg;
	let out = '"';
	let run = 0;
	for (const ch of arg) {
		if (ch === "\\") { run++; continue; }
		if (ch === '"') { out += "\\".repeat(run * 2 + 1) + '"'; run = 0; continue; }
		out += "\\".repeat(run) + ch;
		run = 0;
	}
	out += "\\".repeat(run * 2) + '"';
	return out;
}

/**
 * 构造 `cmd.exe /d /s /c "<quoted line>"` 参数：/d 忽略注册表 AutoRun；/s 使 cmd 只剥
 * 最外层一对引号（内层引号完整传给目标程序）。调用方必须用 windowsVerbatimArguments: true
 * spawn，否则 Node 会对已构造好的引号再做一层转义。
 */
export function cmdExeCommandLine(program: string, args: string[], opts?: { cmdExe?: string }): string[] {
	const line = [cmdExeQuoteArg(program), ...args.map(cmdExeQuoteArg)].join(" ");
	return [opts?.cmdExe ?? "cmd.exe", "/d", "/s", "/c", `"${line}"`];
}

/* ------------------------------------------------------------------ */
/* 进程树终止（BRD-013 R1）                                             */
/* ------------------------------------------------------------------ */

/** POSIX 进程组 SIGKILL（负 pid，ESRCH 吞掉，同 coding-exec 原语义）；win32 taskkill 树杀。 */
export function killTree(pid: number, opts?: { platform?: PlatformId; spawnSync?: typeof spawnSync }): void {
	if (!Number.isSafeInteger(pid) || pid <= 0) return;
	const platform = opts?.platform ?? platformId();
	if (platform === "win32") {
		const run = opts?.spawnSync ?? spawnSync;
		run("taskkill", ["/pid", String(pid), "/T", "/F"], { timeout: 10_000, windowsHide: true });
		return;
	}
	try {
		process.kill(-pid, "SIGKILL");
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "ESRCH") {
			try { process.kill(pid, "SIGKILL"); } catch { /* 进程已退出 */ }
		}
	}
}

/* ------------------------------------------------------------------ */
/* 文件权限（BRD-013 R4）                                               */
/* ------------------------------------------------------------------ */

let sidCache: string | undefined;

/**
 * 解析 whoami.exe（win32）：优先 System32 绝对路径——git-bash 的 coreutils whoami 在 PATH
 * 前置时遮蔽系统版（GNU whoami 不接受 /user 参数，SID 解析失败会连锁导致 restrictToOwner
 * 的 grant 步骤跳过、文件留空 DACL——2026-12 空 DACL 事故根因之一）。
 */
function windowsWhoamiExecutable(): string {
	if (platformId() !== "win32") return "whoami";
	const systemRoot = process.env.SystemRoot ?? "C:\\WINDOWS";
	const candidate = path.win32.join(systemRoot, "System32", "whoami.exe");
	return fs.existsSync(candidate) ? candidate : "whoami";
}

/** 当前用户 SID（win32；首用 whoami 解析并缓存）。 */
export function currentWindowsSid(run: SyncRunner = defaultSyncRunner): string {
	sidCache ??= (() => {
		const res = run(windowsWhoamiExecutable(), ["/user", "/fo", "csv", "/nh"]);
		const m = /S-1-5(?:-\d+)+/.exec(res.stdout);
		if (!m) throw new Error(`无法确定当前用户 SID: ${(res.stderr || res.stdout).trim().slice(0, 200)}`);
		return m[0];
	})();
	return sidCache;
}

function runOrThrow(run: SyncRunner, cmd: string, args: string[], what: string): void {
	const res = run(cmd, args);
	if ((res.status ?? 1) !== 0) {
		const detail = (res.stderr || res.stdout || "").trim().slice(0, 200);
		throw new Error(`${what}失败（exit ${res.status ?? "?"}）${detail ? `: ${detail}` : ""}`);
	}
}

/**
 * 密钥/状态文件「仅属主可读」：POSIX chmod（现行为）；win32 icacls 只授予当前用户并切断继承。
 * **顺序必须是 grant 先、inheritance:r 后**（2026-12-15/16 空 DACL 事故的修复定案）：
 * 先写显式属主 ACE，再切继承——即使第二步失败，文件仍保留属主 ACE 可访问（未完全收紧，
 * 安全方向无损）；反序时一旦 grant 失败（如 whoami 被 git-bash 遮蔽致 SID 解析失败），
 * 继承已切断的文件只剩空 DACL，属主也无法打开（拒绝服务 + 事故现场）。
 * 失败 throw——调用方分级：安全关键路径（.env/auth.json/channels.json）log.error + doctor 呈现；
 * 普通状态文件吞错（同现状 chmod 失败不致命）。
 */
export function restrictToOwner(p: string, opts?: {
	dir?: boolean; platform?: PlatformId; run?: SyncRunner; sid?: string;
}): void {
	const platform = opts?.platform ?? platformId();
	if (platform !== "win32") {
		fs.chmodSync(p, opts?.dir ? 0o700 : 0o600);
		return;
	}
	const run = opts?.run ?? defaultSyncRunner;
	const sid = opts?.sid ?? currentWindowsSid(run);
	runOrThrow(run, "icacls", [p, "/grant:r", `*${sid}:${opts?.dir ? "(OI)(CI)F" : "F"}`], `收紧 ACL（仅当前用户）: ${p}`);
	runOrThrow(run, "icacls", [p, "/inheritance:r"], `收紧 ACL（切断继承）: ${p}`);
}

/** icacls 输出中「任意同机用户可读」的标志（名称 + well-known SID 双口径）。 */
const ACL_SHARED_HINTS = [
	"everyone", "builtin\\users", "authenticated users",
	"s-1-1-0", "s-1-5-11", "s-1-5-32-545", "s-1-5-7",
];

/** SDDL 允许 ACE 中代表共享/低权组的主体标识（跨 Windows 系统语言恒定）。 */
const SDDL_SHARED_TRUSTEES = new Set([
	"WD", // Everyone
	"AU", // Authenticated Users
	"BU", // BUILTIN\Users
	"AN", // Anonymous
	"BG", // BUILTIN\Guests
	"IU", // Interactive Users
	"S-1-1-0",
	"S-1-5-11",
	"S-1-5-32-545",
	"S-1-5-7",
]);

/**
 * 语言无关的 Windows SDDL DACL 检查（BRD-032 R1）：
 * 仅解析 `D:`（DACL）中的允许型 ACE（A/OA）；存在面向共享组（WD/AU/BU/AN 等）的授予即 false。
 * SDDL 缺失 DACL 或格式异常一律 false（fail-closed）。
 */
export function isSddlOwnerOnly(sddl: string): boolean {
	const daclMatch = /D:[^:(]*((?:\([^)]*\))+)/.exec(sddl.trim());
	if (!daclMatch?.[1]) return false;
	const aces = [...daclMatch[1].matchAll(/\(([^)]+)\)/g)].map((m) => m[1]!);
	if (aces.length === 0) return false;
	for (const ace of aces) {
		const parts = ace.split(";");
		if (parts.length < 6) return false;
		const type = parts[0]!.toUpperCase();
		const trustee = parts[5]!.toUpperCase();
		if ((type === "A" || type === "OA") && SDDL_SHARED_TRUSTEES.has(trustee)) return false;
	}
	return true;
}

function readWindowsSddl(p: string): string | null {
	const res = spawnSync("powershell", [
		"-NoProfile", "-Command", "(Get-Acl -LiteralPath $env:MINIPIBOT_ACL_PATH).Sddl",
	], {
		encoding: "utf8",
		timeout: 5_000,
		windowsHide: true,
		env: mergeEnv(process.env, { MINIPIBOT_ACL_PATH: p }, { platform: "win32" }),
	});
	const out = (res.stdout ?? "").trim();
	return res.status === 0 && out ? out : null;
}

/**
 * isOwnerOnly 判定：POSIX 看剩余 mode 位（doctor 现口径）；win32 优先经跨语言 SDDL
 * 检查 DACL（BRD-032 R1，不依赖系统区域文本），PowerShell 不可用时回退 icacls 输出解析。
 * 查询异常一律 false（fail-closed）。
 */
export function isOwnerOnly(p: string, opts?: {
	platform?: PlatformId; readOut?: () => string; readSddl?: () => string | null; stat?: () => fs.Stats;
}): boolean {
	const platform = opts?.platform ?? platformId();
	if (platform !== "win32") {
		try {
			const st = opts?.stat ? opts.stat() : fs.statSync(p);
			return (st.mode & 0o077) === 0;
		} catch {
			return false;
		}
	}
	if (opts?.readSddl) {
		const sddl = opts.readSddl();
		return sddl ? isSddlOwnerOnly(sddl) : false;
	}
	if (opts?.readOut) {
		const out = opts.readOut();
		if (!out.toLowerCase().includes("successfully processed")) return false;
		const lowered = out.toLowerCase();
		return !ACL_SHARED_HINTS.some((hint) => lowered.includes(hint));
	}
	const sddl = readWindowsSddl(p);
	if (sddl) return isSddlOwnerOnly(sddl);
	const res = defaultSyncRunner("icacls", [p]);
	// 退出码 0 跨系统语言可靠（中文/日文 Windows 不输出英文 "successfully processed"）。
	if (res.status !== 0 || !res.stdout.trim()) return false;
	const lowered = res.stdout.toLowerCase();
	return !ACL_SHARED_HINTS.some((hint) => lowered.includes(hint));
}

/* ------------------------------------------------------------------ */
/* nofollow 打开（BRD-013 R4）                                          */
/* ------------------------------------------------------------------ */

function errnoError(code: string, p: string, message: string): NodeJS.ErrnoException {
	const err = new Error(`${message}: ${p}`) as NodeJS.ErrnoException;
	err.code = code;
	err.path = p;
	return err;
}

/**
 * Windows nofollow 路径比对归一（BRD-032 R1）：统一分隔符为 `\`、消除冗余 `.`/`..` 与尾斜杠、
 * 驱动器字母归一大写（`c:` → `C:`），避免 `C:/a/b` 或 `c:\a\b` 在合法文件上误报 ELOOP；
 * 其余目录/文件名字符原样保留（junction/挂载点解析到不同目标仍被拒）。
 */
function canonicalWin32ComparePath(p: string): string {
	const normalized = path.win32.normalize(p.replace(/\//g, "\\"));
	const withoutTrailing = normalized.length > 3 && normalized.endsWith("\\") && !normalized.endsWith(":\\")
		? normalized.replace(/\\+$/, "")
		: normalized;
	return withoutTrailing.replace(/^([a-z]):/, (_, drive: string) => `${drive.toUpperCase()}:`);
}

/**
 * 防软链逃逸打开：POSIX open(flags | O_NOFOLLOW)（task-trace 的 `?? 0` 兜底迁入单点）；
 * Windows 无 O_NOFOLLOW——先 lstat 拒 symlink，再 realpathSync.native 比对拒 junction/挂载点
 * （规范分隔符与驱动器字母大小写后比对，不等于即拒，fail-closed），最后普通打开。
 */
export function safeOpenNoFollow(p: string, flags: number, opts?: {
	platform?: PlatformId; realpath?: (p: string) => string;
}): number {
	const platform = opts?.platform ?? platformId();
	if (platform !== "win32") return fs.openSync(p, flags | (constants.O_NOFOLLOW ?? 0));
	const resolved = path.isAbsolute(p) ? p : path.resolve(p);
	const st = fs.lstatSync(resolved);
	if (st.isSymbolicLink()) throw errnoError("ELOOP", p, "路径包含符号链接/junction，拒绝打开");
	const real = (opts?.realpath ?? ((q: string) => fs.realpathSync.native(q)))(resolved);
	if (canonicalWin32ComparePath(real) !== canonicalWin32ComparePath(resolved)) {
		throw errnoError("ELOOP", p, "路径经 realpath 解析后发生变化（链接/挂载点），拒绝打开");
	}
	return fs.openSync(resolved, flags);
}

/**
 * safeOpenNoFollow 的 FileHandle 异步形态（pi-coding 的 read/write 工具用 fs.promises.open）。
 * Windows：先 lstat 拒 symlink；存在文件再 realpathSync.native 比对拒 junction/挂载点
 * （fail-closed）；带 O_CREAT 的打开在目标不存在时直接创建（lstat ENOENT 放行，残余 TOCTOU 与
 * 改造前 Windows 无防护一致，属于收窄而非放宽）。
 */
export async function safeOpenAsyncNoFollow(p: string, flags: number, mode?: number, opts?: {
	platform?: PlatformId; realpath?: (p: string) => string;
}): Promise<FileHandle> {
	const platform = opts?.platform ?? platformId();
	if (platform !== "win32") return fsp.open(p, flags | (constants.O_NOFOLLOW ?? 0), mode);
	const resolved = path.isAbsolute(p) ? p : path.resolve(p);
	const creates = (flags & constants.O_CREAT) !== 0;
	let st: fs.Stats;
	try {
		st = fs.lstatSync(resolved);
	} catch (err) {
		if (creates && (err as NodeJS.ErrnoException).code === "ENOENT") return fsp.open(resolved, flags, mode);
		throw err;
	}
	if (st.isSymbolicLink()) throw errnoError("ELOOP", p, "路径包含符号链接/junction，拒绝打开");
	const real = (opts?.realpath ?? ((q: string) => fs.realpathSync.native(q)))(resolved);
	if (canonicalWin32ComparePath(real) !== canonicalWin32ComparePath(resolved)) {
		throw errnoError("ELOOP", p, "路径经 realpath 解析后发生变化（链接/挂载点/大小写差异），拒绝打开");
	}
	return fsp.open(resolved, flags, mode);
}

/* ------------------------------------------------------------------ */
/* 环境变量合并与目录同步能力（BRD-032 R1/R2）                           */
/* ------------------------------------------------------------------ */

/**
 * 跨平台环境变量合并：POSIX 直接浅拷贝合并（零额外开销）；win32 按大小写不敏感去重
 * （例如 base 含 `Path` 而 patch 设 `PATH` 时清除旧 `Path`，防止产生重复键）。
 */
export function mergeEnv(
	base: NodeJS.ProcessEnv,
	patch: Record<string, string | undefined>,
	opts?: { platform?: PlatformId },
): NodeJS.ProcessEnv {
	const platform = opts?.platform ?? platformId();
	if (platform !== "win32") {
		const out: NodeJS.ProcessEnv = { ...base };
		for (const [k, v] of Object.entries(patch)) {
			if (v === undefined) delete out[k];
			else out[k] = v;
		}
		return out;
	}
	const out: NodeJS.ProcessEnv = {};
	const keyMap = new Map<string, string>();
	for (const [k, v] of Object.entries(base)) {
		if (v === undefined) continue;
		const lower = k.toLowerCase();
		const prev = keyMap.get(lower);
		if (prev !== undefined && prev !== k) delete out[prev];
		keyMap.set(lower, k);
		out[k] = v;
	}
	for (const [k, v] of Object.entries(patch)) {
		const lower = k.toLowerCase();
		const prev = keyMap.get(lower);
		if (prev !== undefined) delete out[prev];
		if (v === undefined) {
			keyMap.delete(lower);
		} else {
			keyMap.set(lower, k);
			out[k] = v;
		}
	}
	return out;
}

export type DirSyncResult =
	| { supported: true }
	| { supported: false; reason: string };

/**
 * 平台目录 fsync 封装（BRD-032 R1/R2）：
 * - POSIX：open(dir, "r") + fsyncSync（真实 IO 失败直接 throw，与迁移前逐字节一致）；
 * - win32：Windows 不支持对目录句柄执行 fsync（openSync 恒抛 EPERM），显式返回
 *   `{ supported: false }`，供 durable-write / tool-audit 在单点区分「平台无目录同步」与真实 IO 错误。
 */
export function syncDirIfSupported(dir: string, opts?: {
	platform?: PlatformId; fsyncDir?: (dir: string) => void;
}): DirSyncResult {
	if (opts?.fsyncDir) {
		opts.fsyncDir(dir);
		return { supported: true };
	}
	const platform = opts?.platform ?? platformId();
	if (platform === "win32") {
		return { supported: false, reason: "Windows 不支持目录级 fsync（已完成文件级 fsync 与原子替换）" };
	}
	const fd = fs.openSync(dir, "r");
	try {
		fs.fsyncSync(fd);
	} finally {
		fs.closeSync(fd);
	}
	return { supported: true };
}

/** 外部依赖缺失时的按平台安装指引（BRD-032 R3）。 */
export function externalToolInstallHint(
	tool: "pdftotext" | "7z" | "git" | "bun",
	platform: PlatformId = platformId(),
): string {
	if (platform === "win32") {
		switch (tool) {
			case "pdftotext": return "请安装 Poppler（winget install oschwartz10612.Poppler 或 scoop install poppler）并确保 pdftotext.exe 在 PATH";
			case "7z": return "请安装 7-Zip（winget install 7zip.7zip 或 scoop install 7zip）并确保 7z.exe 在 PATH";
			case "git": return "请安装 Git for Windows（winget install Git.Git）";
			case "bun": return "请安装 Bun（winget install Oven-sh.Bun 或 irm bun.sh/install.ps1 | iex）";
		}
	}
	if (platform === "darwin") {
		switch (tool) {
			case "pdftotext": return "请安装 Poppler（brew install poppler）";
			case "7z": return "请安装 7-Zip（brew install sevenzip 或 p7zip）";
			case "git": return "请安装 Git（xcode-select --install 或 brew install git）";
			case "bun": return "请安装 Bun（brew install oven-sh/tap/bun）";
		}
	}
	switch (tool) {
		case "pdftotext": return "请安装 Poppler（sudo apt install poppler-utils）";
		case "7z": return "请安装 7-Zip（sudo apt install p7zip-full 或 7zip）";
		case "git": return "请安装 Git（sudo apt install git）";
		case "bun": return "请安装 Bun（https://bun.sh）";
	}
}

/* ------------------------------------------------------------------ */
/* 原子替换（BRD-013 R4）                                               */
/* ------------------------------------------------------------------ */

/** Windows EPERM/EBUSY 重试退避（指数封顶，总预算 ~1.9s ≤ 2s——杀毒/索引器/log tail 占用窗口）。 */
const WIN32_REPLACE_RETRY_DELAYS_MS = [10, 20, 40, 80, 160, 320, 320, 320, 320, 320];

function toWin32LongPath(p: string): string {
	if (p.length < 260 || p.startsWith("\\\\?\\")) return p;
	const abs = path.resolve(p);
	if (abs.startsWith("\\\\")) return `\\\\?\\UNC\\${abs.slice(2)}`;
	return `\\\\?\\${abs}`;
}

function sleepSync(ms: number): void {
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * tmp+rename 原子替换：POSIX 单次 rename（与现状逐字节一致）；win32 遇 EPERM/EBUSY/EACCES
 * （目标被其他句柄打开——杀毒软件/索引器/日志 tail 常见）有界重试，结构性错误（ENOENT 等）
 * 立即抛；预算耗尽抛含目标路径的明确错误。
 */
export function atomicReplace(tmp: string, target: string, opts?: {
	platform?: PlatformId; rename?: (a: string, b: string) => void; sleep?: (ms: number) => void;
}): void {
	const platform = opts?.platform ?? platformId();
	const rename = opts?.rename ?? ((a: string, b: string) => fs.renameSync(a, b));
	const sleep = opts?.sleep ?? sleepSync;
	if (platform !== "win32") {
		try {
			rename(tmp, target);
		} catch (err) {
			// EXDEV：tmp 与目标跨文件系统（如 /tmp tmpfs）——复制到目标同目录暂存再落位，
			// 最终 rename 仍同设备原子；保留源文件权限位（产物执行位不因兜底丢失）。
			if ((err as NodeJS.ErrnoException).code !== "EXDEV") throw err;
			const staged = path.join(path.dirname(path.resolve(target)), `.${path.basename(target)}.exdev-${process.pid}-${Date.now()}`);
			fs.copyFileSync(tmp, staged);
			fs.chmodSync(staged, fs.statSync(tmp).mode & 0o777);
			try {
				rename(staged, target);
			} catch (retryErr) {
				try { fs.rmSync(staged, { force: true }); } catch { /* 尽力清理 */ }
				throw retryErr;
			}
		}
		return;
	}
	const longTmp = toWin32LongPath(tmp);
	const longTarget = toWin32LongPath(target);
	let last: unknown;
	for (const delay of WIN32_REPLACE_RETRY_DELAYS_MS) {
		try {
			rename(longTmp, longTarget);
			return;
		} catch (err) {
			const code = (err as NodeJS.ErrnoException).code;
			if (code !== "EPERM" && code !== "EBUSY" && code !== "EACCES") throw err;
			last = err;
			sleep(delay);
		}
	}
	throw new Error(`原子替换失败（目标被其他程序占用）: ${target}`, { cause: last });
}

/* ------------------------------------------------------------------ */
/* shell 与编码环境（BRD-013 R3）                                        */
/* ------------------------------------------------------------------ */

/** LINUX_PATH（coding-exec.ts 原文迁入）。 */
const LINUX_CODING_PATH = "/usr/bin:/bin:/usr/local/bin";
/** MAC_PATH（coding-exec.ts 原文迁入）。 */
const MAC_CODING_PATH = "/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin:/usr/local/bin";

/**
 * 编码命令 PATH 白名单（不含 "."）：POSIX 与迁移前逐字节一致；
 * win32 = SystemRoot 三段（system32 / 根 / Wbem）。
 */
export function codingPath(opts?: { platform?: PlatformId; systemRoot?: string }): string {
	const platform = opts?.platform ?? platformId();
	if (platform === "linux") return LINUX_CODING_PATH;
	if (platform === "darwin") return MAC_CODING_PATH;
	const systemRoot = opts?.systemRoot ?? "C:\\WINDOWS";
	return [
		path.win32.join(systemRoot, "System32"),
		systemRoot,
		path.win32.join(systemRoot, "System32", "Wbem"),
	].join(";");
}

/**
 * Environment for host shell tools. Never inherit service credentials or the caller's PATH.
 * win32：PATH 在最小白名单（System32/根/Wbem）之上追加 WindowsPowerShell\v1.0（cmd 恒在
 * System32；PowerShell 兜底方言也需该段），ComSpec/PATHEXT 缺失时补默认值（PATH 完整性兜底）。
 */
export function hostShellEnv(cwd = process.cwd()): NodeJS.ProcessEnv {
	const { SystemRoot, ComSpec, PATHEXT, windir, MINIPIBOT_STATE_DIR } = process.env;
	const stateDir = MINIPIBOT_STATE_DIR ?? cwd;
	if (platformId() !== "win32") {
		return {
			PATH: codingPath({ systemRoot: SystemRoot }),
			HOME: cwd, TMPDIR: cwd, LANG: "C.UTF-8",
			MINIPIBOT_STATE_DIR: stateDir,
		};
	}
	const root = SystemRoot ?? "C:\\WINDOWS";
	return {
		PATH: `${codingPath({ systemRoot: root })};${path.win32.join(root, "System32", "WindowsPowerShell", "v1.0")}`,
		HOME: cwd, TMPDIR: cwd, LANG: "C.UTF-8",
		MINIPIBOT_STATE_DIR: stateDir,
		SystemRoot: root,
		ComSpec: ComSpec ?? path.win32.join(root, "System32", "cmd.exe"),
		PATHEXT: PATHEXT ?? ".COM;.EXE;.BAT;.CMD",
		windir: windir ?? root,
		TEMP: cwd, TMP: cwd,
	};
}

/* ------------------------------------------------------------------ */
/* Shell 方言（2026-12 用户拍板：win32 弃 git-bash，改 cmd.exe/PowerShell） */
/* ------------------------------------------------------------------ */

export type ShellKind = "bash" | "cmd" | "powershell";

export interface ResolvedShell {
	kind: ShellKind;
	/** shell 本体可执行路径（win32 = ComSpec 绝对路径或 powershell.exe；POSIX = /bin/bash）。 */
	executable: string;
	/** shell 本体所在目录（PATH 校验/展示）。 */
	dir: string;
	/** 需追加到执行 PATH 的目录（cmd 恒空——System32 已含；powershell 需 WindowsPowerShell\v1.0）。 */
	extraPathDirs: string[];
}

/**
 * 解析平台 shell（BRD-013 R6）：POSIX 固定 /bin/bash（与迁移前逐字节一致）；
 * win32 = ComSpec（cmd.exe，恒在、零额外启动开销）优先，ComSpec 缺失/失效回退
 * powershell.exe（标准位置 → PATH），两者皆不可用 throw（fail-closed，可读原因）。
 */
export function resolveShell(opts?: {
	platform?: PlatformId; comSpec?: string; pathEnv?: string; pathExt?: string; exists?: (p: string) => boolean;
}): ResolvedShell {
	const platform = opts?.platform ?? platformId();
	if (platform !== "win32") return { kind: "bash", executable: "/bin/bash", dir: "/bin", extraPathDirs: [] };
	const exists = opts?.exists ?? ((p: string) => fs.existsSync(p));
	const comSpec = opts?.comSpec ?? process.env.ComSpec;
	if (comSpec && exists(comSpec)) {
		return { kind: "cmd", executable: comSpec, dir: path.win32.dirname(comSpec), extraPathDirs: [] };
	}
	// ComSpec 缺失/失效 → PowerShell 兜底（Win10+ 恒在）。
	const systemRoot = process.env.SystemRoot ?? "C:\\WINDOWS";
	const standardDir = path.win32.join(systemRoot, "System32", "WindowsPowerShell", "v1.0");
	const dirs = [standardDir, ...(opts?.pathEnv ?? process.env.PATH ?? "").split(";").map((d) => d.trim()).filter(Boolean)];
	for (const dir of dirs) {
		const candidate = path.win32.join(dir, "powershell.exe");
		if (exists(candidate)) {
			return { kind: "powershell", executable: candidate, dir, extraPathDirs: [dir] };
		}
	}
	throw new Error(
		"未找到 Windows shell：ComSpec（cmd.exe）不可用且 powershell.exe 不在标准位置与 PATH 上——请检查系统环境变量与 PATH。",
	);
}

/** 当前平台 shell 方言（resolveShell 的 kind；win32 shell 损坏时 throw——无法执行脚本的形态）。 */
export function shellKind(opts?: {
	platform?: PlatformId; comSpec?: string; pathEnv?: string; pathExt?: string; exists?: (p: string) => boolean;
}): ShellKind {
	return resolveShell(opts).kind;
}

/** 脚本文件扩展名：POSIX .sh；win32 cmd 方言 .cmd；PowerShell 兜底 .ps1。 */
export function scriptFileExt(opts?: {
	platform?: PlatformId; comSpec?: string; pathEnv?: string; pathExt?: string; exists?: (p: string) => boolean;
}): "sh" | "cmd" | "ps1" {
	const kind = shellKind(opts);
	return kind === "bash" ? "sh" : kind === "cmd" ? "cmd" : "ps1";
}

/**
 * 脚本文件内容（方言化 + 静默执行）：
 * - bash：LF 归一正文 + 尾换行（与迁移前逐字节一致）；
 * - cmd：`@echo off` 抑制命令回显（静默）+ CRLF 行尾 + 尾部 `exit /b %errorlevel%` 显式透传退出码；
 * - powershell：`$ErrorActionPreference="Stop"` + CRLF 行尾（末行原生命令的退出码由 PS 自动透传）。
 */
export function scriptFileContent(text: string, opts?: {
	platform?: PlatformId; comSpec?: string; pathEnv?: string; pathExt?: string; exists?: (p: string) => boolean;
}): string {
	const kind = shellKind(opts);
	const body = normalizeScriptNewlines(text).trim();
	if (kind === "cmd") return `@echo off\r\n${body.replace(/\n/g, "\r\n")}\r\nexit /b %errorlevel%\r\n`;
	if (kind === "powershell") return `$ErrorActionPreference = "Stop"\r\n${body.replace(/\n/g, "\r\n")}\r\n`;
	return `${body}\n`;
}

/** 执行脚本文件的 spawn 规格：bash [file]（逐字节不变）；cmd 经 cmd.exe /d /s /c（windowsVerbatimArguments）；ps1 经 powershell -File。 */
export function shellScriptSpec(scriptFile: string, opts?: {
	platform?: PlatformId; comSpec?: string; pathEnv?: string; pathExt?: string; exists?: (p: string) => boolean;
}): SpawnSpec {
	const shell = resolveShell(opts);
	if (shell.kind === "cmd") {
		const line = cmdExeCommandLine(scriptFile, [], { cmdExe: shell.executable });
		return { program: line[0]!, args: line.slice(1), windowsVerbatimArguments: true };
	}
	if (shell.kind === "powershell") {
		return {
			program: shell.executable,
			args: ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", scriptFile],
			windowsVerbatimArguments: false,
		};
	}
	return { program: "/bin/bash", args: [scriptFile], windowsVerbatimArguments: false };
}

/**
 * 命令串 → 临时批处理文件（仅 win32）：CRLF + `@echo off` 静默 + 尾部 `exit /b %errorlevel%`
 * 显式透传退出码（BRD-028 退出码真实口径）。命令原文 verbatim 写入（cmd 方言的 `%VAR%`
 * 在批处理内本就会展开；URL 中的 `%20` 属 cmd 方言作者职责，宿主不做二次转义）。
 * POSIX 返回 null（命令串沿用 bash -c 直跑）。调用方负责 finally/结算后删除文件。
 */
export function writeCommandBatchFile(command: string, dir: string, opts?: { platform?: PlatformId }): string | null {
	if ((opts?.platform ?? platformId()) !== "win32") return null;
	const file = path.join(dir, `mpb-cmd-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.cmd`);
	const body = normalizeScriptNewlines(command).trim().replace(/\n/g, "\r\n");
	fs.writeFileSync(file, `@echo off\r\n${body}\r\nexit /b %errorlevel%\r\n`, { mode: 0o600, flag: "wx" });
	return file;
}

export interface ShellCommandExecution {
	/** spawn 规格：POSIX bash --noprofile --norc -c（逐字节不变）；win32 临时批处理经 cmd.exe /d /s /c。 */
	spec: SpawnSpec;
	/** win32 临时批处理文件（调用方结算后删除）；POSIX 无。 */
	tempFile?: string;
	shell: ResolvedShell;
}

/** 执行 shell 命令串的完整规格（编码/作业面——命令允许管道/重定向等方言语法，不走 argv 直跑）。 */
export function shellCommandSpec(command: string, dir: string, opts?: {
	platform?: PlatformId; comSpec?: string; pathEnv?: string; pathExt?: string; exists?: (p: string) => boolean;
}): ShellCommandExecution {
	const platform = opts?.platform ?? platformId();
	if (platform !== "win32") {
		return {
			spec: { program: "/bin/bash", args: ["--noprofile", "--norc", "-c", command], windowsVerbatimArguments: false },
			shell: { kind: "bash", executable: "/bin/bash", dir: "/bin", extraPathDirs: [] },
		};
	}
	const tempFile = writeCommandBatchFile(command, dir, { platform });
	const winOpts = {
		platform, comSpec: opts?.comSpec, pathEnv: opts?.pathEnv, pathExt: opts?.pathExt, exists: opts?.exists,
	};
	return {
		spec: shellScriptSpec(tempFile!, winOpts),
		tempFile: tempFile ?? undefined,
		shell: resolveShell(winOpts),
	};
}

/**
 * 执行前 PATH/shell 完整性校验（fail-closed，可读原因）：shell 本体（ComSpec/powershell/bash）
 * 可解析、可选脚本文件存在。调用方（脚本/作业/编码启动器）spawn 前调用，PATH 配置问题
 * 立即给出可读错误而非神秘 ENOENT。
 */
export function checkShellReady(opts?: {
	platform?: PlatformId; scriptFile?: string; comSpec?: string; pathEnv?: string; pathExt?: string; exists?: (p: string) => boolean;
}): { ok: true; shell: ResolvedShell } | { ok: false; reason: string } {
	try {
		const shell = resolveShell(opts);
		if (opts?.scriptFile) {
			const exists = opts.exists ?? ((p: string) => fs.existsSync(p));
			if (!exists(opts.scriptFile)) {
				return { ok: false, reason: `脚本文件不存在或无法访问：${opts.scriptFile}` };
			}
		}
		return { ok: true, shell };
	} catch (err) {
		return { ok: false, reason: (err as Error).message };
	}
}

/**
 * 平台默认 shell 路径（兼容 API）：POSIX /bin/bash（与迁移前一致）；win32 = resolveShell 的
 * 可执行路径（ComSpec 优先，PowerShell 兜底）。新代码请用 shellScriptSpec/shellCommandSpec。
 */
export function defaultShell(opts?: {
	platform?: PlatformId; comSpec?: string; pathEnv?: string; pathExt?: string; exists?: (p: string) => boolean;
}): string {
	return resolveShell(opts).executable;
}

/** Windows 编码 PATH 的 git 追加段（<Git>\cmd；标准安装位置 → git-bash 推导 → PATH 扫描）。 */
export function windowsGitCmdDir(opts?: {
	platform?: PlatformId; pathEnv?: string; exists?: (p: string) => boolean;
}): string | null {
	const platform = opts?.platform ?? platformId();
	if (platform !== "win32") return null;
	const exists = opts?.exists ?? ((p: string) => fs.existsSync(p));
	for (const candidate of ["C:\\Program Files\\Git\\cmd\\git.exe", "C:\\Program Files (x86)\\Git\\cmd\\git.exe"]) {
		if (exists(candidate)) return path.win32.dirname(candidate);
	}
	// git-bash 推导（旧安装形态：bin\bash.exe → cmd\git.exe）。
	for (const bash of ["C:\\Program Files\\Git\\bin\\bash.exe", "C:\\Program Files (x86)\\Git\\bin\\bash.exe"]) {
		if (!exists(bash)) continue;
		const gitDir = path.win32.dirname(path.win32.dirname(bash));
		const candidate = path.win32.join(gitDir, "cmd", "git.exe");
		if (exists(candidate)) return path.win32.join(gitDir, "cmd");
	}
	// PATH 扫描 git.exe（Git for Windows 默认不带 PATH 的场景兜底）。
	const pathEnv = opts?.pathEnv ?? process.env.PATH ?? "";
	for (const dir of pathEnv.split(";").map((d) => d.trim().replace(/^"|"$/g, "")).filter(Boolean)) {
		if (exists(path.win32.join(dir, "git.exe"))) return dir;
	}
	return null;
}

/** 运营者追加的编码 env 键（MINIPIBOT_CODING_ENV_ALLOW，union 只增不减）。 */
function extraEnvKeys(raw: string | undefined): string[] {
	return (raw ?? "").split(",").map((k) => k.trim()).filter(Boolean);
}

/**
 * 编码命令环境。POSIX 与迁移前逐字节一致（固定白名单 PATH、HOME 钉工作区）；
 * win32 不再继承宿主全部 env（密钥不再带入）——最小白名单 SystemRoot/ComSpec/PATHEXT/windir
 * + 精简 PATH（白名单 + npm 全局 + git cmd + 工作区），TEMP/TMP/HOME 钉工作区。
 * 追加通道：MINIPIBOT_CODING_ENV_ALLOW（逗号分隔键名，只增不减）。
 */
export function codingEnv(home: string, opts?: { platform?: PlatformId; env?: NodeJS.ProcessEnv }): NodeJS.ProcessEnv {
	const platform = opts?.platform ?? platformId();
	if (platform !== "win32") {
		const linux = platform === "linux";
		return { PATH: linux ? LINUX_CODING_PATH : MAC_CODING_PATH, HOME: home, TMPDIR: home, LANG: "C.UTF-8", TERM: "dumb" };
	}
	const env = opts?.env ?? process.env;
	const picked: NodeJS.ProcessEnv = {};
	const allow = [
		"SystemRoot", "ComSpec", "PATHEXT", "windir", "PROCESSOR_ARCHITECTURE",
		"NUMBER_OF_PROCESSORS", "USERNAME", "COMPUTERNAME",
		...extraEnvKeys(env.MINIPIBOT_CODING_ENV_ALLOW),
	];
	for (const key of allow) {
		const value = env[key];
		if (value !== undefined && value !== "") picked[key] = value;
	}
	const pathParts = [codingPath({ platform: "win32", systemRoot: env.SystemRoot })];
	if (env.APPDATA) pathParts.push(path.win32.join(env.APPDATA, "npm"));
	try {
		const gitCmd = windowsGitCmdDir({ platform });
		if (gitCmd) pathParts.push(gitCmd);
	} catch {
		/* bash 不可用时不追加 git 段 */
	}
	pathParts.push(home);
	return {
		...picked,
		PATH: pathParts.join(";"),
		TEMP: home,
		TMP: home,
		HOME: home,
		TMPDIR: home,
		LANG: "C.UTF-8",
		TERM: "dumb",
	};
}

/* ------------------------------------------------------------------ */
/* 文件名与路径比较（BRD-013 R4）                                        */
/* ------------------------------------------------------------------ */

const WIN_RESERVED_NAME = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;

/**
 * Windows 落盘文件名兜底：非法字符替换为 _、去结尾点/空格、保留名（含扩展名形态
 * CON.txt/NUL）加 _ 前缀。POSIX 上除非法字符替换外不改变正常文件名。
 */
export function sanitizeFilename(name: string): string {
	let s = name.replace(/[<>:"/\\|?*\u0000-\u001f]/g, "_").replace(/[. ]+$/g, "");
	if (s === "") s = "_";
	if (WIN_RESERVED_NAME.test(s)) s = `_${s}`;
	return s;
}

/** 目录符号链接类型：win32 用 junction（免特权），POSIX 用 dir。 */
export function dirSymlinkType(platform: PlatformId = platformId()): "junction" | "dir" {
	return platform === "win32" ? "junction" : "dir";
}

/**
 * 文件系统大小写感知的包含判断（workspaces containsPath 语义 + 平台规则）：
 * caseSensitive 默认取平台探测；不敏感时两侧 toLowerCase 后再 path.relative。
 * 默认排他：root === file 不算包含（沙箱校验点已显式 === 短路，等值走专门分支）；
 * inclusive: true 时相等也算包含（workspaces.containsPath 原语义，workspace===home 拒绝依赖它）。
 */
export function containsPathFs(
	root: string,
	file: string,
	opts?: { caseSensitive?: boolean; inclusive?: boolean },
): boolean {
	const caseSensitive = opts?.caseSensitive ?? platformInfo().caseSensitiveFs;
	const r = caseSensitive ? root : root.toLowerCase();
	const f = caseSensitive ? file : file.toLowerCase();
	const rel = path.relative(r, f);
	if (opts?.inclusive) return !rel.startsWith("..") && !path.isAbsolute(rel);
	return !!rel && !rel.startsWith("..") && !path.isAbsolute(rel);
}

/* ------------------------------------------------------------------ */
/* 进程身份（BRD-013 R2，修 pid 复用误判）                               */
/* ------------------------------------------------------------------ */

export interface ProcessIdentityDeps {
	platform?: PlatformId;
	/** linux：/proc/<pid>/stat 注入。 */
	readText?: (p: string) => string;
	/** darwin：ps -o lstart= 注入。 */
	ps?: (pid: number) => string | null;
	/** win32：powershell StartTime.Ticks 注入。 */
	powershell?: (pid: number) => string | null;
}

function psLstart(pid: number): string | null {
	const res = spawnSync("ps", ["-p", String(pid), "-o", "lstart="], {
		encoding: "utf8",
		timeout: 3000,
		env: { ...process.env, LC_ALL: "C" },
	});
	const out = (res.stdout ?? "").trim();
	return (res.status === 0 && out) ? out : null;
}

function powershellTicks(pid: number): string | null {
	const res = spawnSync("powershell", [
		"-NoProfile", "-Command", `(Get-Process -Id ${pid}).StartTime.Ticks`,
	], { encoding: "utf8", timeout: 3000, windowsHide: true });
	const out = (res.stdout ?? "").trim();
	return (res.status === 0 && out) ? out : null;
}

/**
 * 进程身份指纹（启动时间戳口径，与 start.sh 的 ps lstart 同源）：null = 已死或无法确认
 * ——**fail-closed：null 绝不当作本尊**，stop/kill 动作必须拒绝（修「pid 复用误判 live/盲杀」）。
 * linux: /proc/<pid>/stat 最后 ')' 后第 19 token（starttime，第 22 字段）；
 * darwin: ps lstart；win32: powershell StartTime.Ticks（3s 超时）。
 */
export function processIdentity(pid: number, opts?: ProcessIdentityDeps): string | null {
	if (!Number.isSafeInteger(pid) || pid <= 0) return null;
	const platform = opts?.platform ?? platformId();
	if (platform === "linux") {
		const read = opts?.readText ?? ((p: string) => fs.readFileSync(p, "utf8"));
		let raw: string;
		try {
			raw = read(`/proc/${pid}/stat`);
		} catch {
			return null;
		}
		const close = raw.lastIndexOf(")");
		if (close < 0) return null;
		const fields = raw.slice(close + 1).trim().split(/\s+/);
		// fields[0] = state（第 3 字段），starttime = 第 22 字段 → 偏移 19。
		return fields[19] ?? null;
	}
	if (platform === "darwin") return (opts?.ps ?? psLstart)(pid);
	if (platform === "win32") return (opts?.powershell ?? powershellTicks)(pid);
	return null;
}

/* ------------------------------------------------------------------ */
/* 控制台输出解码（BRD-013 R3.6）                                       */
/* ------------------------------------------------------------------ */

let consoleDecoder: TextDecoder | null | undefined;

function probeConsoleDecoder(run: SyncRunner): TextDecoder | null {
	try {
		const res = run("cmd.exe", ["/d", "/c", "chcp"]);
		const page = /(\d+)/.exec(res.stdout)?.[1];
		if (!page || page === "65001") return null;
		const enc = page === "936" ? "gbk" : page === "950" ? "big5" : null;
		if (!enc) return null;
		return new TextDecoder(enc); // full-ICU（官方 Windows 构建）支持 gbk/big5；不支持则抛错
	} catch {
		return null;
	}
}

/**
 * Windows 原生命令输出按活动代码页解码（chcp 探测一次缓存；936→gbk、950→big5、65001/未知→utf8；
 * TextDecoder 不可用回退 utf8）。POSIX 恒 utf8。注入 run 时不读写缓存（测试隔离）。
 */
export function decodeConsoleOutput(buf: Buffer, opts?: { platform?: PlatformId; run?: SyncRunner }): string {
	const platform = opts?.platform ?? platformId();
	if (platform !== "win32") return buf.toString("utf8");
	if (opts?.run) {
		const decoder = probeConsoleDecoder(opts.run);
		return decoder ? decoder.decode(buf) : buf.toString("utf8");
	}
	consoleDecoder ??= probeConsoleDecoder(defaultSyncRunner);
	return consoleDecoder ? consoleDecoder.decode(buf) : buf.toString("utf8");
}

/* ------------------------------------------------------------------ */
/* 脚本文本与杂项                                                       */
/* ------------------------------------------------------------------ */

/** CRLF → LF 归一（孤 \r 也归 \n）：Windows 提交的脚本进 bash 前必须先归一。 */
export function normalizeScriptNewlines(text: string): string {
	return text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

/** self-repair tsc 二进制名：win32 是 tsc.cmd。 */
export function tscBinName(platform: PlatformId = platformId()): string {
	return platform === "win32" ? "tsc.cmd" : "tsc";
}

/* ------------------------------------------------------------------ */
/* 路径互转（BRD-013 R5：容器 /workspace 与 WSL 后端）                    */
/* ------------------------------------------------------------------ */

/**
 * Windows 路径 → WSL 路径：`C:\a\b` → `/mnt/c/a/b`；`\\wsl.localhost\<distro>\p`（或 `\\wsl$`）
 * → 发行版内路径 `/p`。UNC（`\\server\share`）不支持——fail-closed 抛错。
 */
export function windowsToWslPath(win: string): string {
	const wslRoot = /^\\\\wsl(?:\$|\.localhost)\\([^\\]+)(?:\\(.*))?$/i.exec(win);
	if (wslRoot) {
		const rest = (wslRoot[2] ?? "").replace(/\\/g, "/").replace(/\/+$/, "");
		return `/${rest}`;
	}
	const drive = /^([a-zA-Z]):(?:[\\/](.*))?$/.exec(win);
	if (drive) {
		const rest = (drive[2] ?? "").replace(/\/+/g, "/").replace(/\\+/g, "\\").replace(/\\/g, "/").replace(/\/+$/, "");
		return `/mnt/${drive[1]!.toLowerCase()}${rest ? `/${rest}` : ""}`;
	}
	throw new Error(`无法把 Windows 路径转换为 WSL 路径: ${win}`);
}

/** WSL 路径 → Windows 路径：`/mnt/c/a` → `C:\a`；发行版内路径 → `\\wsl.localhost\<distro>\p`。 */
export function wslToWindowsPath(wsl: string, opts?: { distro?: string }): string {
	const m = /^\/mnt\/([a-zA-Z])(?:\/(.*))?$/.exec(wsl);
	if (m) {
		const rest = (m[2] ?? "").replace(/\//g, "\\");
		return `${m[1]!.toUpperCase()}:\\${rest}`;
	}
	const distro = opts?.distro;
	if (!distro) throw new Error("WSL 发行版内路径转 Windows 路径需要发行版名（MINIPIBOT_WSL_DISTRO）");
	const rest = wsl.replace(/^\/+/, "").replace(/\//g, "\\");
	return `\\\\wsl.localhost\\${distro}\\${rest}`;
}


/**
 * 可执行文件探测（显式路径候选）：死链 symlink 用 lstat 识别（existsSync 会跟随链接判不存在）。
 * 此前 orca-cli-resolve 与 ease-cli-resolve 各存一份逐字相同的实现，收敛到平台层单点。
 */
export function probeExecutable(candidate: string): { ok: true } | { ok: false; error: string } {
	try {
		const stat = fs.lstatSync(candidate);
		if (stat.isSymbolicLink()) {
			try { fs.statSync(candidate); }
			catch (err) { return { ok: false, error: `死链（目标不存在：${(err as Error).message.split(" ")[0] ?? "ENOENT"}）` }; }
		}
		fs.accessSync(candidate, fs.constants.X_OK);
		return { ok: true };
	} catch (err) {
		const e = err as NodeJS.ErrnoException;
		return { ok: false, error: e.code === "ENOENT" ? "不存在" : e.code === "EACCES" ? "无执行权限" : (e.message ?? "不可用").slice(0, 60) };
	}
}
