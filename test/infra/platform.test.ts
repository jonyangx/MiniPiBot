import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import {
	atomicReplace,
	checkShellReady,
	codingEnv,
	codingPath,
	cmdExeCommandLine,
	cmdExeQuoteArg,
	containsPathFs,
	decodeConsoleOutput,
	defaultShell,
	dirSymlinkType,
	externalToolInstallHint,
	isOwnerOnly,
	isPosix,
	isSddlOwnerOnly,
	killTree,
	mergeEnv,
	normalizeScriptNewlines,
	platformId,
	platformInfo,
	processIdentity,
	resolveShell,
	restrictToOwner,
	resetPlatformInfoCache,
	resolveExecutable,
	safeOpenAsyncNoFollow,
	safeOpenNoFollow,
	sanitizeFilename,
	scriptFileContent,
	scriptFileExt,
	shellCommandSpec,
	shellScriptSpec,
	spawnSpec,
	syncDirIfSupported,
	tscBinName,
	windowsGitCmdDir,
	windowsToWslPath,
	wslToWindowsPath,
	type ResolvedShell,
	type SyncRunner,
} from "../../src/infra/platform.ts";
import { isWindows, skipUnless } from "../helpers.ts";

const isRoot = typeof process.getuid === "function" && process.getuid() === 0;

/* ---------------- 平台信息 ---------------- */

test("platformInfo: 注入三平台探测矩阵", () => {
	const win = platformInfo({
		platform: "win32", arch: "x64", env: { WSL_DISTRO_NAME: "" } as NodeJS.ProcessEnv,
		exists: () => true, readText: () => "", tmpdir: () => os.tmpdir(),
	});
	assert.equal(win.os, "win32");
	assert.equal(win.isWSL, false);
	assert.equal(win.hasSystemd, false); // systemd 探测仅 Linux——非 Linux 短路为 false
	assert.equal(win.isContainer, false);

	const wsl = platformInfo({
		platform: "linux", arch: "x86_64", env: {},
		exists: () => false, readText: () => "Linux version 5.15.153.1-microsoft-standard-WSL2", tmpdir: () => os.tmpdir(),
	});
	assert.equal(wsl.isWSL, true);
	assert.equal(wsl.isContainer, false);
	assert.equal(wsl.hasSystemd, false);

	const docker = platformInfo({
		platform: "linux", arch: "aarch64", env: { WSL_DISTRO_NAME: "Ubuntu" },
		exists: (p) => p === "/.dockerenv" || p === "/run/systemd/system", readText: () => "Linux version 6.1.0", tmpdir: () => os.tmpdir(),
	});
	assert.equal(docker.isWSL, true); // env 优先于 /proc/version
	assert.equal(docker.isContainer, true);
	assert.equal(docker.hasSystemd, true);

	const other = platformInfo({
		platform: "other", arch: "x64", env: {},
		exists: () => true, readText: () => "", tmpdir: () => os.tmpdir(),
	});
	assert.equal(other.os, "other");
	assert.equal(other.isContainer, false);
	assert.equal(other.hasSystemd, false);
});

test("platformInfo: caseSensitiveFs 探测与 containsPathFs 默认值同源", () => {
	const info = platformInfo();
	assert.equal(typeof info.caseSensitiveFs, "boolean");
	// containsPathFs 不传 caseSensitive 时应取平台探测值——同一对路径在两种显式取值下
	// 若结果不同，默认值必等于其中之一（同源性验证）。
	const explicitTrue = containsPathFs("/home/w", "/Home/W/sub", { caseSensitive: true });
	const explicitFalse = containsPathFs("/home/w", "/Home/W/sub", { caseSensitive: false });
	assert.notEqual(explicitTrue, explicitFalse);
	const byDefault = containsPathFs("/home/w", "/Home/W/sub");
	assert.equal(byDefault, info.caseSensitiveFs ? explicitTrue : explicitFalse);
});

test("platformId/isPosix 读缓存且与真实平台一致", () => {
	assert.equal(platformId(), platformInfo().os);
	assert.equal(isPosix(), process.platform !== "win32");
});

/* ---------------- cmd.exe 转义金表 ---------------- */

test("cmdExeQuoteArg: MS CRT list2cmdline 金表", () => {
	assert.equal(cmdExeQuoteArg(""), '""');
	assert.equal(cmdExeQuoteArg("abc"), "abc");
	assert.equal(cmdExeQuoteArg("a b"), '"a b"');
	assert.equal(cmdExeQuoteArg("C:\\Program Files\\Git\\bin\\bash.exe"), '"C:\\Program Files\\Git\\bin\\bash.exe"');
	assert.equal(cmdExeQuoteArg('a"b'), '"a\\"b"');
	assert.equal(cmdExeQuoteArg("a\\b"), "a\\b");
	assert.equal(cmdExeQuoteArg("a b\\"), '"a b\\\\"'); // 尾随反斜杠在引号串内翻倍
	assert.equal(cmdExeQuoteArg('a b\\"'), '"a b\\\\\\""'); // 尾部 \" → \\ + \"
	assert.equal(cmdExeQuoteArg('pre "q" post'), '"pre \\"q\\" post"');
	assert.throws(() => cmdExeQuoteArg("a%b"), /%/);
	assert.throws(() => cmdExeQuoteArg("a\nb"), /换行/);
});

test("cmdExeCommandLine: /d /s /c 外层引号", () => {
	const argv = cmdExeCommandLine("C:\\tools\\npm.cmd", ["install", "left-pad"]);
	assert.deepEqual(argv, ["cmd.exe", "/d", "/s", "/c", '"C:\\tools\\npm.cmd install left-pad"']);
});

/* ---------------- resolveExecutable ---------------- */

test("resolveExecutable: posix 原样返回（spawn 语义不变）", () => {
	assert.deepEqual(resolveExecutable("git", { platform: "linux" }), { cmd: "git", preArgs: [], viaCmdExe: false });
	assert.deepEqual(resolveExecutable("/usr/bin/7z", { platform: "darwin" }), { cmd: "/usr/bin/7z", preArgs: [], viaCmdExe: false });
});

test("resolveExecutable: win32 按 PATHEXT 扫 PATH，.cmd/.bat 标记 viaCmdExe", () => {
	const exists = (p: string) => p === "C:\\tools\\npm.cmd" || p === "C:\\bin\\git.exe";
	const npm = resolveExecutable("npm", { platform: "win32", pathEnv: "C:\\bin;C:\\tools", pathExt: ".exe;.cmd", exists });
	assert.equal(npm.cmd, "C:\\tools\\npm.cmd");
	assert.equal(npm.viaCmdExe, true);
	const git = resolveExecutable("git", { platform: "win32", pathEnv: "C:\\bin;C:\\tools", pathExt: ".exe;.cmd", exists });
	assert.deepEqual(git, { cmd: "C:\\bin\\git.exe", preArgs: [], viaCmdExe: false });
	assert.throws(() => resolveExecutable("missing", { platform: "win32", pathEnv: "C:\\bin", pathExt: ".EXE", exists }), /找不到/);
	const abs = resolveExecutable("C:\\x\\claude.cmd", { platform: "win32", exists: () => true });
	assert.equal(abs.viaCmdExe, true);
	const absExe = resolveExecutable("C:\\x\\bun.exe", { platform: "win32", exists: () => true });
	assert.equal(absExe.viaCmdExe, false);
});

/* ---------------- killTree ---------------- */

test("killTree: posix 进程组 SIGKILL（ESRCH 吞掉）", () => {
	killTree(999_999_999, { platform: "linux" }); // 不存在的进程组：断言不抛
});

test("killTree: win32 taskkill /T /F 注入断言", () => {
	const calls: Array<{ cmd: string; args: string[] }> = [];
	const fake = ((cmd: string, args: string[]) => {
		calls.push({ cmd, args });
		return { status: 0, stdout: "", stderr: "" };
	}) as unknown as typeof spawnSync;
	killTree(4242, { platform: "win32", spawnSync: fake });
	assert.equal(calls.length, 1);
	assert.equal(calls[0]!.cmd, "taskkill");
	assert.deepEqual(calls[0]!.args, ["/pid", "4242", "/T", "/F"]);
});

/* ---------------- atomicReplace ---------------- */

test("atomicReplace: posix 单次 rename", () => {
	const calls: string[][] = [];
	atomicReplace("t1", "t2", { platform: "linux", rename: (a, b) => { calls.push([a, b]); } });
	assert.deepEqual(calls, [["t1", "t2"]]);
});

test("atomicReplace: posix EXDEV 跨设备兜底——复制到目标同目录暂存再落位，保留权限位", () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mpb-exdev-"));
	try {
		const tmp = path.join(dir, "candidate");
		fs.writeFileSync(tmp, "new content\n");
		fs.chmodSync(tmp, 0o755);
		const target = path.join(dir, "sub", "minipibot");
		fs.mkdirSync(path.dirname(target));
		const exdev = Object.assign(new Error("cross-device link not permitted"), { code: "EXDEV" });
		let renames = 0;
		atomicReplace(tmp, target, {
			platform: "linux",
			rename: (a, b) => {
				renames++;
				if (renames === 1) throw exdev;
				fs.renameSync(a, b);
			},
		});
		assert.equal(fs.readFileSync(target, "utf8"), "new content\n");
		assert.equal(fs.statSync(target).mode & 0o777, 0o755, "产物执行位不因兜底丢失");
		// 暂存文件已落位为目标；目录内不残留 .exdev-* 残段
		assert.equal(fs.readdirSync(path.dirname(target)).filter((n) => n.includes(".exdev-")).length, 0);
		// 结构性错误（非 EXDEV）仍然立即抛
		assert.throws(() => atomicReplace(tmp, path.join(dir, "other"), {
			platform: "linux",
			rename: () => { throw Object.assign(new Error("gone"), { code: "ENOENT" }); },
		}), /gone/);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("atomicReplace: win32 EPERM 重试后成功", () => {
	let attempts = 0;
	const sleeps: number[] = [];
	atomicReplace("t", "target", {
		platform: "win32",
		rename: () => {
			attempts++;
			if (attempts < 3) {
				const e = new Error("busy") as NodeJS.ErrnoException;
				e.code = "EPERM";
				throw e;
			}
		},
		sleep: (ms) => sleeps.push(ms),
	});
	assert.equal(attempts, 3);
	assert.deepEqual(sleeps, [10, 20]);
});

test("atomicReplace: win32 预算耗尽抛明确错误", () => {
	const e = new Error("locked") as NodeJS.ErrnoException;
	e.code = "EBUSY";
	assert.throws(
		() => atomicReplace("t", "state/config.json", { platform: "win32", rename: () => { throw e; }, sleep: () => {} }),
		/被其他程序占用.*config\.json/,
	);
});

test("atomicReplace: win32 结构性错误立即抛不重试", () => {
	let attempts = 0;
	const e = new Error("gone") as NodeJS.ErrnoException;
	e.code = "ENOENT";
	assert.throws(() => atomicReplace("t", "x", { platform: "win32", rename: () => { attempts++; throw e; }, sleep: () => {} }), /gone/);
	assert.equal(attempts, 1);
});

/* ---------------- restrictToOwner / isOwnerOnly ---------------- */

test("restrictToOwner: posix chmod 0600/0700", { skip: isRoot }, () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mpb-plat-"));
	try {
		const file = path.join(dir, "secret.txt");
		fs.writeFileSync(file, "x", { mode: 0o666 });
		fs.chmodSync(file, 0o666);
		restrictToOwner(file, { platform: "linux" });
		assert.equal(fs.statSync(file).mode & 0o777, 0o600);
		const sub = path.join(dir, "d");
		fs.mkdirSync(sub);
		fs.chmodSync(sub, 0o755);
		restrictToOwner(sub, { platform: "linux", dir: true });
		assert.equal(fs.statSync(sub).mode & 0o777, 0o700);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("restrictToOwner: win32 icacls 序列——grant 先于切继承（空 DACL 事故定案）+ SID 注入", () => {
	const calls: Array<{ cmd: string; args: string[] }> = [];
	const run: SyncRunner = (cmd, args) => {
		calls.push({ cmd, args });
		return { status: 0, stdout: "", stderr: "" };
	};
	restrictToOwner("C:\\mpb\\.env", { platform: "win32", run, sid: "S-1-5-21-1-2-1001" });
	assert.deepEqual(calls, [
		{ cmd: "icacls", args: ["C:\\mpb\\.env", "/grant:r", "*S-1-5-21-1-2-1001:F"] },
		{ cmd: "icacls", args: ["C:\\mpb\\.env", "/inheritance:r"] },
	]);
	calls.length = 0;
	restrictToOwner("C:\\mpb", { platform: "win32", run, sid: "S-1-5-21-1-2-1001", dir: true });
	assert.equal(calls[0]!.args[2], "*S-1-5-21-1-2-1001:(OI)(CI)F");
});

test("restrictToOwner: win32 icacls 失败 throw", () => {
	const run: SyncRunner = () => ({ status: 2, stdout: "", stderr: "Access is denied." });
	assert.throws(() => restrictToOwner("C:\\x", { platform: "win32", run, sid: "S-1-5-21-1" }), /Access is denied/);
});

/**
 * 空 DACL 事故回归守卫（BRD-031 R5：真实历史错误，2026-12-15/16 两次复发）：
 * grant 失败（如 whoami 被 git-bash 遮蔽致 SID 解析失败）时，反序代码已切继承、
 * 文件留空 DACL 属主也无法打开；新顺序下 grant 先失败即 throw、切继承未执行、文件保持可读。
 */
test("restrictToOwner: win32 grant 失败时文件保持可读（空 DACL 回归守卫）", { ...skipUnless(isWindows, "需真实 icacls（win32 宿主）") }, (t) => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mpb-acl-"));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	const file = path.join(dir, "secret.txt");
	fs.writeFileSync(file, "x");
	// 透传真实 icacls 执行，但 /grant:r 一律模拟失败（SID 解析失败的等价场景）。
	const real: SyncRunner = (cmd, args, opts) => {
		const res = spawnSync(cmd, args, { encoding: "utf8", timeout: opts?.timeoutMs ?? 10_000, windowsHide: true });
		return { status: res.status, stdout: res.stdout ?? "", stderr: res.stderr ?? "" };
	};
	const failingGrant: SyncRunner = (cmd, args, opts) =>
		args.includes("/grant:r") ? { status: 1, stdout: "", stderr: "simulated grant failure" } : real(cmd, args, opts);
	// grant 被拦截不真正执行，SID 只需语法合法（无需真实 whoami——避免测试环境 PATH/whoami 干扰）。
	assert.throws(() => restrictToOwner(file, { platform: "win32", sid: "S-1-5-21-999-1-1", run: failingGrant }));
	// grant 失败 → 切继承未执行 → 文件保持（继承的）ACL 可读；反序代码会在此读到 EACCES/EPERM。
	assert.equal(fs.readFileSync(file, "utf8"), "x");
});

test("isOwnerOnly: posix mode 位", { skip: isRoot }, () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mpb-plat-"));
	try {
		const file = path.join(dir, "f");
		fs.writeFileSync(file, "x");
		fs.chmodSync(file, 0o600);
		assert.equal(isOwnerOnly(file, { platform: "linux" }), true);
		fs.chmodSync(file, 0o644);
		assert.equal(isOwnerOnly(file, { platform: "linux" }), false);
		assert.equal(isOwnerOnly(path.join(dir, "missing"), { platform: "linux" }), false);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("isOwnerOnly: win32 icacls 输出解析（fail-closed）", () => {
	const ownerOnly = [
		"C:\\mpb\\.env NT AUTHORITY\\SYSTEM:(F)",
		"  BUILTIN\\Administrators:(F)",
		"  DESKTOP\\jon:(F)",
		"Successfully processed 1 files",
	].join("\n");
	assert.equal(isOwnerOnly("C:\\mpb\\.env", { platform: "win32", readOut: () => ownerOnly }), true);
	assert.equal(isOwnerOnly("C:\\mpb\\.env", { platform: "win32", readOut: () => ownerOnly.replace("DESKTOP\\jon:(F)", "Everyone:(F)") }), false);
	assert.equal(isOwnerOnly("C:\\mpb\\.env", { platform: "win32", readOut: () => ownerOnly.replace("DESKTOP\\jon:(F)", "S-1-5-32-545:(F)") }), false);
	assert.equal(isOwnerOnly("C:\\mpb\\.env", { platform: "win32", readOut: () => " Access is denied. " }), false);
});

/* ---------------- safeOpenNoFollow ---------------- */

test("safeOpenNoFollow: posix O_NOFOLLOW 正常打开/软链拒", () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mpb-plat-"));
	try {
		const file = path.join(dir, "f");
		fs.writeFileSync(file, "data");
		const fd = safeOpenNoFollow(file, fs.constants.O_RDONLY, { platform: "linux" });
		assert.ok(fd >= 0);
		fs.closeSync(fd);
		const link = path.join(dir, "link");
		fs.symlinkSync(file, link);
		assert.throws(() => safeOpenNoFollow(link, fs.constants.O_RDONLY, { platform: "linux" }), (e: NodeJS.ErrnoException) => e.code === "ELOOP");
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("safeOpenNoFollow: win32 分支 lstat + realpath 注入", () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mpb-plat-"));
	try {
		const file = path.join(dir, "f");
		fs.writeFileSync(file, "data");
		const fd = safeOpenNoFollow(file, fs.constants.O_RDONLY, { platform: "win32", realpath: (p) => p }); // 恒等 realpath → 打开成功
		fs.closeSync(fd);
		assert.throws(
			() => safeOpenNoFollow(file, fs.constants.O_RDONLY, { platform: "win32", realpath: (p) => `${p}?` }),
			(e: NodeJS.ErrnoException) => e.code === "ELOOP", // realpath 变化 → junction/挂载点口径拒
		);
		const link = path.join(dir, "link");
		fs.symlinkSync(file, link);
		assert.throws(
			() => safeOpenNoFollow(link, fs.constants.O_RDONLY, { platform: "win32", realpath: (p) => p }),
			(e: NodeJS.ErrnoException) => e.code === "ELOOP", // 真实 symlink → lstat 拒
		);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

/* ---------------- codingPath / codingEnv ---------------- */

test("codingPath: POSIX 逐字节与迁移前一致", () => {
	assert.equal(codingPath({ platform: "linux" }), "/usr/bin:/bin:/usr/local/bin");
	assert.equal(codingPath({ platform: "darwin" }), "/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin:/usr/local/bin");
	assert.equal(codingPath({ platform: "win32", systemRoot: "C:\\WINDOWS" }), "C:\\WINDOWS\\System32;C:\\WINDOWS;C:\\WINDOWS\\System32\\Wbem");
});

test("codingEnv: POSIX 与迁移前逐字节一致", () => {
	assert.deepEqual(codingEnv("/w", { platform: "linux" }), { PATH: "/usr/bin:/bin:/usr/local/bin", HOME: "/w", TMPDIR: "/w", LANG: "C.UTF-8", TERM: "dumb" });
	assert.deepEqual(codingEnv("/w", { platform: "darwin" }), { PATH: "/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin:/usr/local/bin", HOME: "/w", TMPDIR: "/w", LANG: "C.UTF-8", TERM: "dumb" });
});

test("codingEnv: win32 最小白名单——宿主密钥不带入", () => {
	const env = codingEnv("C:\\w", {
		platform: "win32",
		env: {
			SystemRoot: "C:\\WINDOWS", ComSpec: "C:\\WINDOWS\\system32\\cmd.exe",
			PATHEXT: ".COM;.EXE", ANTHROPIC_API_KEY: "sk-secret", PATH: "C:\\leaked;C:\\paths",
			APPDATA: "C:\\Users\\x\\AppData\\Roaming",
		} as NodeJS.ProcessEnv,
	});
	assert.ok(env.PATH!.startsWith("C:\\WINDOWS\\System32;"));
	assert.ok(env.PATH!.includes("AppData\\Roaming\\npm")); // npm 全局段
	assert.ok(env.PATH!.endsWith("C:\\w")); // 工作区在末尾
	assert.equal(env.PATH!.includes("C:\\leaked"), false);
	assert.equal(env.ANTHROPIC_API_KEY, undefined);
	assert.equal(env.SystemRoot, "C:\\WINDOWS");
	assert.equal(env.PATHEXT, ".COM;.EXE");
	assert.equal(env.TEMP, "C:\\w");
	assert.equal(env.TMP, "C:\\w");
	assert.equal(env.HOME, "C:\\w");
	assert.equal(env.LANG, "C.UTF-8");
});

test("codingEnv: win32 MINIPIBOT_CODING_ENV_ALLOW 追加白名单", () => {
	const env = codingEnv("C:\\w", {
		platform: "win32",
		env: { MYVAR: "yes", HTTP_PROXY: "http://p", MINIPIBOT_CODING_ENV_ALLOW: "MYVAR,HTTP_PROXY" } as NodeJS.ProcessEnv,
	});
	assert.equal(env.MYVAR, "yes");
	assert.equal(env.HTTP_PROXY, "http://p");
	const strict = codingEnv("C:\\w", { platform: "win32", env: { MYVAR: "yes" } as NodeJS.ProcessEnv });
	assert.equal(strict.MYVAR, undefined);
});

/* ---------------- resolveShell / defaultShell / windowsGitCmdDir ---------------- */

test("defaultShell: posix 固定 /bin/bash", () => {
	assert.equal(defaultShell({ platform: "linux" }), "/bin/bash");
	assert.equal(defaultShell({ platform: "darwin" }), "/bin/bash");
});

const WIN_PS_EXE = "C:\\WINDOWS\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";

test("resolveShell: win32 ComSpec 优先、PowerShell 兜底、双不可用 throw", () => {
	const comSpec = "C:\\WINDOWS\\System32\\cmd.exe";
	const exists = (p: string) => p === comSpec || p === WIN_PS_EXE;
	// ComSpec 存在 → cmd 方言（零额外 PATH 段）
	assert.equal(defaultShell({ platform: "win32", comSpec, exists }), comSpec);
	assert.deepEqual(resolveShell({ platform: "win32", comSpec, exists }), {
		kind: "cmd", executable: comSpec, dir: "C:\\WINDOWS\\System32", extraPathDirs: [],
	});
	// ComSpec 缺失/失效 → PowerShell 兜底（标准位置 + WindowsPowerShell 段）
	const psOnly = (p: string) => p === WIN_PS_EXE;
	const ps = resolveShell({ platform: "win32", comSpec: undefined, exists: psOnly });
	assert.equal(ps.kind, "powershell");
	assert.equal(ps.executable, WIN_PS_EXE);
	assert.deepEqual(ps.extraPathDirs, ["C:\\WINDOWS\\System32\\WindowsPowerShell\\v1.0"]);
	// 双不可用 → throw（fail-closed 可读原因）
	assert.throws(() => defaultShell({ platform: "win32", comSpec: undefined, exists: () => false }), /Windows shell/);
});

test("scriptFileExt / scriptFileContent: 方言化扩展名与静默内容", () => {
	assert.equal(scriptFileExt({ platform: "linux" }), "sh");
	const comSpec = "C:\\WINDOWS\\System32\\cmd.exe";
	const cmdExists = (p: string) => p === comSpec;
	assert.equal(scriptFileExt({ platform: "win32", comSpec, exists: cmdExists }), "cmd");
	const psExists = (p: string) => p === WIN_PS_EXE;
	assert.equal(scriptFileExt({ platform: "win32", comSpec: undefined, exists: psExists }), "ps1");
	// bash：LF 归一 + 尾换行（与迁移前逐字节一致）
	assert.equal(scriptFileContent("echo a\r\n echo b ", { platform: "linux" }), "echo a\n echo b\n");
	// cmd：@echo off 静默 + CRLF 行尾 + 显式退出码透传
	assert.equal(
		scriptFileContent("echo a\r\necho b", { platform: "win32", comSpec, exists: cmdExists }),
		"@echo off\r\necho a\r\necho b\r\nexit /b %errorlevel%\r\n",
	);
	// powershell：ErrorActionPreference 兜底 + CRLF 行尾
	assert.equal(
		scriptFileContent("Write-Output 'a'", { platform: "win32", comSpec: undefined, exists: psExists }),
		"$ErrorActionPreference = \"Stop\"\r\nWrite-Output 'a'\r\n",
	);
});

test("shellScriptSpec: POSIX bash [file]；win32 cmd /d /s /c 包裹（windowsVerbatimArguments）", () => {
	assert.deepEqual(shellScriptSpec("/tmp/a.sh", { platform: "linux" }), {
		program: "/bin/bash", args: ["/tmp/a.sh"], windowsVerbatimArguments: false,
	});
	const comSpec = "C:\\WINDOWS\\System32\\cmd.exe";
	const cmd = shellScriptSpec("C:\\dir\\script.cmd", { platform: "win32", comSpec, exists: (p) => p === comSpec });
	assert.deepEqual(cmd, {
		program: comSpec, args: ["/d", "/s", "/c", "\"C:\\dir\\script.cmd\""], windowsVerbatimArguments: true,
	});
	const ps = shellScriptSpec("C:\\s.ps1", { platform: "win32", comSpec: undefined, exists: (p) => p === WIN_PS_EXE });
	assert.deepEqual(ps, {
		program: WIN_PS_EXE,
		args: ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", "C:\\s.ps1"],
		windowsVerbatimArguments: false,
	});
});

test("shellCommandSpec: POSIX bash -c 逐字节；win32 临时批处理（CRLF + 静默 + 退出码）", (t) => {
	const posix = shellCommandSpec("echo hi", "/tmp", { platform: "linux" });
	assert.deepEqual(posix.spec, {
		program: "/bin/bash", args: ["--noprofile", "--norc", "-c", "echo hi"], windowsVerbatimArguments: false,
	});
	assert.equal(posix.tempFile, undefined);
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mpb-cmd-"));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	const comSpec = "C:\\WINDOWS\\System32\\cmd.exe";
	const win = shellCommandSpec("echo hi", dir, { platform: "win32", comSpec, exists: (p) => p === comSpec });
	assert.ok(win.tempFile, "win32 应生成临时批处理文件");
	assert.ok(win.tempFile!.startsWith(path.join(dir, "mpb-cmd-")), "临时批处理文件名前缀");
	assert.ok(win.tempFile!.endsWith(".cmd"));
	assert.equal(fs.readFileSync(win.tempFile!, "utf8"), "@echo off\r\necho hi\r\nexit /b %errorlevel%\r\n");
	assert.deepEqual(win.spec, {
		program: comSpec, args: ["/d", "/s", "/c", `"${win.tempFile}"`], windowsVerbatimArguments: true,
	});
	assert.equal(win.shell.kind, "cmd");
});

test("checkShellReady: shell 可解析/脚本存在；缺失给可读原因（fail-closed）", () => {
	const comSpec = "C:\\WINDOWS\\System32\\cmd.exe";
	const expected: ResolvedShell = { kind: "cmd", executable: comSpec, dir: "C:\\WINDOWS\\System32", extraPathDirs: [] };
	assert.deepEqual(checkShellReady({ platform: "win32", comSpec, exists: (p) => p === comSpec }), { ok: true, shell: expected });
	assert.equal(checkShellReady({ platform: "win32", comSpec: undefined, exists: () => false }).ok, false);
	const withFile = checkShellReady({ platform: "linux", scriptFile: "/tmp/x.sh", exists: (p) => p === "/tmp/x.sh" });
	assert.equal(withFile.ok, true);
	const missing = checkShellReady({ platform: "linux", scriptFile: "/tmp/nope.sh", exists: () => false });
	assert.equal(missing.ok, false);
	assert.match((missing as { reason: string }).reason, /不存在|无法访问/);
});

test("windowsGitCmdDir: 标准安装 → git-bash 推导 → PATH 扫描", () => {
	const standard = (p: string) => p === "C:\\Program Files\\Git\\cmd\\git.exe";
	assert.equal(windowsGitCmdDir({ platform: "win32", exists: standard }), "C:\\Program Files\\Git\\cmd");
	// git-bash 推导（旧安装形态）
	const viaBash = (p: string) => p === "C:\\Program Files\\Git\\bin\\bash.exe" || p === "C:\\Program Files\\Git\\cmd\\git.exe";
	assert.equal(windowsGitCmdDir({ platform: "win32", exists: viaBash }), "C:\\Program Files\\Git\\cmd");
	// PATH 扫描 git.exe（Git 未带标准安装位置）
	const pathOnly = (p: string) => p === "C:\\tools\\git.exe";
	assert.equal(windowsGitCmdDir({ platform: "win32", exists: pathOnly, pathEnv: "C:\\tools" }), "C:\\tools");
	// 无 git → null；非 win32 → null
	assert.equal(windowsGitCmdDir({ platform: "win32", exists: () => false, pathEnv: "C:\\tools" }), null);
	assert.equal(windowsGitCmdDir({ platform: "linux", exists: () => true }), null);
});

/* ---------------- sanitizeFilename / dirSymlinkType ---------------- */

test("sanitizeFilename: Windows 保留名/非法字符矩阵", () => {
	assert.equal(sanitizeFilename("CON"), "_CON");
	assert.equal(sanitizeFilename("con.txt"), "_con.txt");
	assert.equal(sanitizeFilename("NUL"), "_NUL");
	assert.equal(sanitizeFilename("com1"), "_com1");
	assert.equal(sanitizeFilename("lpt9.log"), "_lpt9.log");
	assert.equal(sanitizeFilename("aux"), "_aux");
	assert.equal(sanitizeFilename("report.md"), "report.md");
	assert.equal(sanitizeFilename("a<b>c:d\"e/f\\g|h?i*j"), "a_b_c_d_e_f_g_h_i_j");
	assert.equal(sanitizeFilename("trailing dots..."), "trailing dots");
	assert.equal(sanitizeFilename(""), "_");
	assert.equal(sanitizeFilename("normal-name_1.0.json"), "normal-name_1.0.json");
});

test("dirSymlinkType: win32 junction / posix dir", () => {
	assert.equal(dirSymlinkType("win32"), "junction");
	assert.equal(dirSymlinkType("linux"), "dir");
	assert.equal(dirSymlinkType("darwin"), "dir");
});

/* ---------------- containsPathFs ---------------- */

test("containsPathFs: 大小写敏感/不敏感双分支", () => {
	assert.equal(containsPathFs("/home/w", "/home/w/sub/f.ts", { caseSensitive: true }), true);
	assert.equal(containsPathFs("/home/w", "/home/other/f.ts", { caseSensitive: true }), false);
	assert.equal(containsPathFs("/home/w", "/home/w", { caseSensitive: true }), false); // root===file 不算包含
	assert.equal(containsPathFs("/home/w", "/home/w/../w2/f", { caseSensitive: true }), false);
	assert.equal(containsPathFs("/home/w", "/Home/W/sub", { caseSensitive: true }), false);
	assert.equal(containsPathFs("/home/w", "/Home/W/sub", { caseSensitive: false }), true);
});

test("containsPathFs: win32 驱动器大小写归一（仅 Windows 宿主——path 模块语义随宿主）", { ...skipUnless(isWindows, "path.relative 的反斜杠语义仅 Windows 宿主") }, () => {
	assert.equal(containsPathFs("C:\\Users\\x\\ws", "c:\\users\\x\\ws\\a.txt", { caseSensitive: false }), true);
	assert.equal(containsPathFs("C:\\Users\\x\\ws", "C:\\Users\\x\\other", { caseSensitive: false }), false);
});

/* ---------------- processIdentity ---------------- */

test("processIdentity: linux /proc/stat starttime 解析", () => {
	// ')' 后 fields[0]=state(第3字段)，starttime=第22字段 → 偏移 19（state 后恰 18 个 filler）
	const stat = (pid: number, comm: string, start: string): string =>
		`${pid} (${comm}) S ${Array(18).fill("0").join(" ")} ${start} 0 0 0\n`;
	assert.equal(processIdentity(123, { platform: "linux", readText: () => stat(123, "bash", "999") }), "999");
	assert.equal(processIdentity(123, { platform: "linux", readText: () => { throw new Error("gone"); } }), null);
	assert.equal(processIdentity(456, { platform: "linux", readText: () => stat(456, "a)b(c", "777") }), "777"); // comm 含 ')' → 取最后一个
});

test("processIdentity: darwin ps / win32 powershell 注入", () => {
	assert.equal(processIdentity(1, { platform: "darwin", ps: () => "Mon Dec  3 10:00:00 2026" }), "Mon Dec  3 10:00:00 2026");
	assert.equal(processIdentity(1, { platform: "darwin", ps: () => null }), null);
	assert.equal(processIdentity(1, { platform: "win32", powershell: () => "133900000000000000" }), "133900000000000000");
	assert.equal(processIdentity(1, { platform: "win32", powershell: () => null }), null);
});

/* ---------------- decodeConsoleOutput ---------------- */

test("decodeConsoleOutput: posix 恒 utf8；win32 chcp 注入", () => {
	const buf = Buffer.from("你好", "utf8");
	assert.equal(decodeConsoleOutput(buf, { platform: "linux" }), "你好");
	const gbk = Buffer.from([0xc4, 0xe3, 0xba, 0xc3]); // "你好" 的 GBK 编码
	const run: SyncRunner = () => ({ status: 0, stdout: "Active code page: 936\n", stderr: "" });
	assert.equal(decodeConsoleOutput(gbk, { platform: "win32", run }), "你好");
	const utf8Run: SyncRunner = () => ({ status: 0, stdout: "Active code page: 65001\n", stderr: "" });
	assert.equal(decodeConsoleOutput(buf, { platform: "win32", run: utf8Run }), "你好");
	const failRun: SyncRunner = () => ({ status: 1, stdout: "", stderr: "no" });
	assert.equal(decodeConsoleOutput(buf, { platform: "win32", run: failRun }), "你好");
});

/* ---------------- 脚本归一与杂项 ---------------- */

test("normalizeScriptNewlines: CRLF/孤 CR 归 LF", () => {
	assert.equal(normalizeScriptNewlines("a\r\nb\rc\n"), "a\nb\nc\n");
	assert.equal(normalizeScriptNewlines("clean\n"), "clean\n");
});

test("tscBinName: win32 tsc.cmd", () => {
	assert.equal(tscBinName("win32"), "tsc.cmd");
	assert.equal(tscBinName("linux"), "tsc");
	assert.equal(tscBinName("darwin"), "tsc");
});

/* ---------------- 路径互转 ---------------- */

test("windowsToWslPath: 驱动器/UNC/wsl$ 矩阵", () => {
	assert.equal(windowsToWslPath("C:\\a\\b.txt"), "/mnt/c/a/b.txt");
	assert.equal(windowsToWslPath("C:\\"), "/mnt/c");
	assert.equal(windowsToWslPath("c:"), "/mnt/c");
	assert.equal(windowsToWslPath("D:/x/y"), "/mnt/d/x/y");
	assert.equal(windowsToWslPath("\\\\wsl.localhost\\Ubuntu\\home\\u"), "/home/u");
	assert.equal(windowsToWslPath("\\\\wsl$\\Debian\\"), "/");
	assert.throws(() => windowsToWslPath("\\\\server\\share\\x"), /无法/);
});

test("wslToWindowsPath: /mnt 反向与发行版内路径", () => {
	assert.equal(wslToWindowsPath("/mnt/c/a/b"), "C:\\a\\b");
	assert.equal(wslToWindowsPath("/mnt/d"), "D:\\");
	assert.equal(wslToWindowsPath("/home/u", { distro: "Ubuntu" }), "\\\\wsl.localhost\\Ubuntu\\home\\u");
	assert.throws(() => wslToWindowsPath("/home/u"), /发行版/);
});

/* ---------------- 缓存复位 ---------------- */

test("resetPlatformInfoCache: 复位后重新探测结果一致", () => {
	const before = platformId();
	resetPlatformInfoCache();
	assert.equal(platformId(), before);
});

/* ---------------- safeOpenAsyncNoFollow（BRD-013 R4：pi-coding FileHandle 形态） ---------------- */

test("safeOpenAsyncNoFollow: posix O_NOFOLLOW 正常打开/软链拒；win32 分支注入 realpath", async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mpb-plat-"));
	try {
		const file = path.join(dir, "f");
		fs.writeFileSync(file, "data");
		const h1 = await safeOpenAsyncNoFollow(file, fs.constants.O_RDONLY, undefined, { platform: "linux" });
		assert.equal((await h1.stat()).isFile(), true);
		await h1.close();
		const link = path.join(dir, "link");
		fs.symlinkSync(file, link);
		await assert.rejects(
			() => safeOpenAsyncNoFollow(link, fs.constants.O_RDONLY, undefined, { platform: "linux" }),
			(e: NodeJS.ErrnoException) => e.code === "ELOOP",
		);
		// win32 分支：恒等 realpath 打开成功；realpath 变化拒（junction/挂载点/大小写口径）
		const h2 = await safeOpenAsyncNoFollow(file, fs.constants.O_RDONLY, undefined, { platform: "win32", realpath: (p) => p });
		await h2.close();
		await assert.rejects(
			() => safeOpenAsyncNoFollow(file, fs.constants.O_RDONLY, undefined, { platform: "win32", realpath: (p) => `${p}?` }),
			(e: NodeJS.ErrnoException) => e.code === "ELOOP",
		);
		// O_CREAT + 目标不存在：直接创建（ENOENT 放行分支）
		const fresh = path.join(dir, "new-f");
		const h3 = await safeOpenAsyncNoFollow(fresh, fs.constants.O_WRONLY | fs.constants.O_CREAT, 0o600, { platform: "win32" });
		await h3.close();
		assert.ok(fs.existsSync(fresh), "O_CREAT 不存在目标已创建");
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

/* ---------------- containsPathFs inclusive 语义（BRD-013 R4） ---------------- */

test("containsPathFs: 默认排他（相等不算）、inclusive 相等算包含（workspaces 原语义）", () => {
	assert.equal(containsPathFs("/a/b", "/a/b"), false, "默认：root === file 不算包含");
	assert.equal(containsPathFs("/a/b", "/a/b/c"), true);
	assert.equal(containsPathFs("/a/b", "/a/b/../x"), false);
	assert.equal(containsPathFs("/a/b", "/a/b", { inclusive: true }), true, "inclusive：相等算包含");
	assert.equal(containsPathFs("/a/b", "/a/b/c", { inclusive: true }), true);
	assert.equal(containsPathFs("/a/b", "/a/x", { inclusive: true }), false);
	assert.equal(containsPathFs("/a/b", "/A/B/C", { caseSensitive: false }), true, "大小写不敏感折叠");
	assert.equal(containsPathFs("/a/b", "/a/B/c", { caseSensitive: true }), false, "敏感模式不折叠");
});

test("containsPathFs: caseSensitive 默认平台探测（默认值与探测同源，敏感宿主为不包含）", () => {
	// 期望值取探测结果而非硬编码平台：macOS APFS 默认大小写不敏感（默认含）、linux
	// ext4 敏感（默认不含）、win32 不敏感（默认含）——原断言按平台硬编码且方向写反，
	// 只在大小写不敏感宿主上巧合通过。
	const caseSensitive = platformInfo().caseSensitiveFs;
	assert.equal(containsPathFs("/a/b", "/a/B/c"), caseSensitive ? false : true);
});

/* ---------------- BRD-032 R1 新增与缺陷回归 ---------------- */

test("resolveExecutable: win32 缺省回退 process.env.PATH / PATHEXT（BRD-032 R1 回归）", () => {
	const origPath = process.env.PATH;
	const origExt = process.env.PATHEXT;
	try {
		process.env.PATH = "C:\\win-tools;C:\\win-bin";
		process.env.PATHEXT = ".EXE;.CMD";
		const exists = (p: string) => p === "C:\\win-tools\\demo.cmd";
		const res = resolveExecutable("demo", { platform: "win32", exists });
		assert.deepEqual(res, { cmd: "C:\\win-tools\\demo.cmd", preArgs: [], viaCmdExe: true });
	} finally {
		if (origPath === undefined) delete process.env.PATH; else process.env.PATH = origPath;
		if (origExt === undefined) delete process.env.PATHEXT; else process.env.PATHEXT = origExt;
	}
});

test("spawnSpec: POSIX 原样；win32 .exe 直跑、.cmd 包装 cmd.exe /d /s /c", () => {
	assert.deepEqual(spawnSpec("git", ["status"], { platform: "linux" }), {
		program: "git", args: ["status"], windowsVerbatimArguments: false,
	});
	const exists = (p: string) => p === "C:\\bin\\git.exe" || p === "C:\\tools\\npm.cmd";
	const exe = spawnSpec("git", ["status"], { platform: "win32", pathEnv: "C:\\bin;C:\\tools", pathExt: ".EXE;.CMD", exists });
	assert.deepEqual(exe, { program: "C:\\bin\\git.exe", args: ["status"], windowsVerbatimArguments: false });
	const cmd = spawnSpec("npm", ["run", "build"], { platform: "win32", pathEnv: "C:\\bin;C:\\tools", pathExt: ".EXE;.CMD", exists });
	assert.equal(cmd.program, "cmd.exe");
	assert.equal(cmd.windowsVerbatimArguments, true);
	assert.deepEqual(cmd.args.slice(0, 3), ["/d", "/s", "/c"]);
	assert.ok(cmd.args[3]!.includes("C:\\tools\\npm.cmd"));
});

test("isSddlOwnerOnly & isOwnerOnly(readSddl): 跨语言 SDDL 判定（fail-closed）", () => {
	const ownerSddl = "O:S-1-5-21-1-2-1001G:S-1-5-21-1-2-513D:PAI(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FA;;;S-1-5-21-1-2-1001)";
	assert.equal(isSddlOwnerOnly(ownerSddl), true);
	assert.equal(isOwnerOnly("C:\\mpb\\.env", { platform: "win32", readSddl: () => ownerSddl }), true);
	assert.equal(isSddlOwnerOnly(`${ownerSddl}(A;;FR;;;WD)`), false, "Everyone (WD) 必须拒");
	assert.equal(isSddlOwnerOnly(`${ownerSddl}(A;;FR;;;BU)`), false, "BUILTIN\\Users (BU) 必须拒");
	assert.equal(isSddlOwnerOnly(`${ownerSddl}(A;;FR;;;AU)`), false, "Authenticated Users (AU) 必须拒");
	assert.equal(isSddlOwnerOnly(`${ownerSddl}(A;;FR;;;S-1-5-32-545)`), false, "Users SID 必须拒");
	assert.equal(isSddlOwnerOnly("O:SYG:SY"), false, "无 DACL fail-closed");
	assert.equal(isOwnerOnly("C:\\mpb\\.env", { platform: "win32", readSddl: () => null }), false);
});

test("safeOpenNoFollow: win32 分隔符与驱动器字母归一不误报 ELOOP，真实偏移仍拒", async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mpb-plat-"));
	try {
		const file = path.join(dir, "f");
		fs.writeFileSync(file, "data");
		// 模拟 realpath 返回反斜杠形式（调用方含正斜杠）→ 归一后相等，放行
		const asBackslash = (p: string) => p.replace(/\//g, "\\");
		const fd = safeOpenNoFollow(file, fs.constants.O_RDONLY, { platform: "win32", realpath: asBackslash });
		fs.closeSync(fd);
		const h = await safeOpenAsyncNoFollow(file, fs.constants.O_RDONLY, undefined, { platform: "win32", realpath: asBackslash });
		await h.close();
		// 真实目标变化（junction 指向别处）仍拒
		assert.throws(
			() => safeOpenNoFollow(file, fs.constants.O_RDONLY, { platform: "win32", realpath: (p) => `${asBackslash(p)}.else` }),
			(e: NodeJS.ErrnoException) => e.code === "ELOOP",
		);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("mergeEnv: win32 大小写不敏感去重；POSIX 保留原键", () => {
	const win = mergeEnv({ Path: "C:\\old", FOO: "1", KEEP: "y" }, { PATH: "C:\\new", foo: undefined }, { platform: "win32" });
	assert.equal(win.PATH, "C:\\new");
	assert.equal("Path" in win, false, "旧 Path 键应被清除");
	assert.equal("FOO" in win, false, "undefined 删除应按大小写不敏感匹配");
	assert.equal(win.KEEP, "y");
	const posix = mergeEnv({ Path: "/old", KEEP: "y" }, { PATH: "/new" }, { platform: "linux" });
	assert.equal(posix.Path, "/old");
	assert.equal(posix.PATH, "/new");
});

test("syncDirIfSupported: win32 显式返回 supported=false；POSIX 正常 fsync", () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mpb-dirsync-"));
	try {
		const win = syncDirIfSupported(dir, { platform: "win32" });
		assert.equal(win.supported, false);
		const posix = syncDirIfSupported(dir, { platform: "linux" });
		assert.equal(posix.supported, true);
		// 注入故障时直接透传异常
		assert.throws(() => syncDirIfSupported(dir, { platform: "win32", fsyncDir: () => { throw new Error("disk err"); } }), /disk err/);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("externalToolInstallHint: 三平台提示包含对应包管理器", () => {
	assert.match(externalToolInstallHint("pdftotext", "win32"), /winget|scoop/);
	assert.match(externalToolInstallHint("7z", "win32"), /winget|scoop/);
	assert.match(externalToolInstallHint("pdftotext", "darwin"), /brew/);
	assert.match(externalToolInstallHint("pdftotext", "linux"), /apt/);
});
