import assert from "node:assert/strict";
import { test } from "node:test";
import {
	classifierPlatform,
	classifyCommand,
	commandScopeMatches,
	containsParentDir,
	hasShellMetachar,
	matchesAllowlist,
	matchesHardDeny,
	matchesReadOnly,
	matchesSensitive,
	type ClassifierPlatform,
} from "../../tools/bash.ts";
import { defaultAllowlist, defaultHardDeny, defaultSensitive } from "../../tools/guard-defaults.ts";

/**
 * BRD-013 R3：分类器平台矩阵。
 * - posix 用例为逐字节回归 pin（默认参数与显式 "posix" 等价）；
 * - windows 用例钉住元字符集/穿越/basename/敏感/只读的 Windows 口径。
 * 一切判定走显式 platform 参数——不读真实 process.platform，三平台逻辑 macOS 开发机即可覆盖。
 */

const WIN_LISTS = {
	allowlist: defaultAllowlist("win32"),
	sensitivePatterns: defaultSensitive("win32"),
	hardDeny: defaultHardDeny("win32"),
};
const LINUX_LISTS = {
	allowlist: defaultAllowlist("linux"),
	sensitivePatterns: defaultSensitive("linux"),
	hardDeny: defaultHardDeny("linux"),
};

/* ---------------- Windows：元字符（META_WINDOWS，`\` 是合法路径字符） ---------------- */

test("windows 元字符集：& | ^ < > % ! ` 引号换行拒绝；反斜杠不算元字符", () => {
	assert.equal(hasShellMetachar("dir C:\\Windows", "windows"), false, "\\ 是 Windows 合法路径字符");
	assert.equal(hasShellMetachar("dir C:\\Windows", "posix"), true, "posix 下 \\ 仍是元字符（对照 pin）");
	assert.equal(hasShellMetachar("a & b", "windows"), true);
	assert.equal(hasShellMetachar("a | b", "windows"), true);
	assert.equal(hasShellMetachar("echo a^b", "windows"), true, "^ 是 cmd 转义字符");
	assert.equal(hasShellMetachar("echo %PATH%", "windows"), true, "% 触发 cmd 变量展开");
	assert.equal(hasShellMetachar("echo done!", "windows"), true, "! 是延迟展开字符");
	assert.equal(hasShellMetachar("echo `x`", "windows"), true, "PowerShell 反引号");
	assert.equal(hasShellMetachar("echo 'x'", "windows"), true);
	assert.equal(hasShellMetachar('echo "x"', "windows"), true);
	assert.equal(hasShellMetachar("a\r\nb", "windows"), true);
	assert.equal(hasShellMetachar("a\nb", "posix"), true);
});

/* ---------------- Windows：硬拒 basename（双分隔符 + .exe/.com/.bat/.cmd 剥除） ---------------- */

test("windows 硬拒：路径+可执行后缀、大小写、UNC、posix 斜杠路径全部命中", () => {
	assert.equal(matchesHardDeny("format", ["format"], "windows"), true);
	assert.equal(matchesHardDeny("C:\\Windows\\System32\\format.com", ["format"], "windows"), true, "路径+后缀剥除命中");
	assert.equal(matchesHardDeny("FORMAT.EXE", ["format"], "windows"), true, "大小写不敏感");
	assert.equal(matchesHardDeny("\\\\server\\share\\diskpart.exe", ["diskpart"], "windows"), true, "UNC 路径命中");
	assert.equal(matchesHardDeny("C:/tools/format.exe", ["format"], "windows"), true, "posix 斜杠路径在 windows 口径同样命中");
	assert.equal(matchesHardDeny("bcdedit /set testsigning on", ["bcdedit"], "windows"), true);
	assert.equal(matchesHardDeny("C:\\Windows\\System32\\format.com", ["format"], "posix"), false, "posix 口径 basename 不剥后缀（对照 pin）");
});

/* ---------------- Windows：敏感目标（路径形态锚定 + 分隔符归一双查） ---------------- */

test("windows 敏感目标：路径锚定命中、分隔符归一、大小写；不误伤白名单命令", () => {
	assert.equal(matchesSensitive("type C:\\Windows\\System32\\config\\SAM", ["windows\\system32\\config\\sam"], "windows"), true);
	assert.equal(matchesSensitive("type C:/Users/x/.aws/credentials", [".aws\\credentials"], "windows"), true, "/→\\ 归一后命中");
	assert.equal(matchesSensitive("dir C:\\Windows\\NTDS\\NTDS.DIT", ["ntds.dit"], "windows"), true, "大小写不敏感");
	assert.equal(matchesSensitive("type C:\\Users\\x\\AppData\\Roaming\\Microsoft\\Protect\\x", ["microsoft\\protect"], "windows"), true);
	assert.equal(matchesSensitive("systeminfo", ["windows\\system32\\config\\sam"], "windows"), false, "路径锚定不误伤含 system 的命令");
	assert.equal(matchesSensitive("type C:\\Users\\x\\.ssh\\id_rsa", [".ssh"], "windows"), true, "通用敏感项在 windows 同样生效");
	assert.equal(matchesSensitive("cat .env", [".env"], "posix"), true, "posix 对照 pin");
});

/* ---------------- Windows：穿越判定（\\ / 双分隔符切段；UNC/驱动器不误报） ---------------- */

test("windows 穿越判定：..\\ 与 ../ 都拒；a..b 不算；UNC 绝对路径段内 .. 仍拒", () => {
	assert.equal(containsParentDir("type C:\\Users\\..\\..\\windows\\win.ini", "windows"), true);
	assert.equal(containsParentDir("type ..\\secret", "windows"), true);
	assert.equal(containsParentDir("type ../secret", "windows"), true, "/ 切段同样识别");
	assert.equal(containsParentDir("echo a..b", "windows"), false, "a..b 不是路径段");
	assert.equal(containsParentDir("\\\\srv\\share\\..\\x", "windows"), true);
	assert.equal(containsParentDir("cat ../etc/passwd", "posix"), true, "posix 对照 pin");
});

/* ---------------- Windows：内置只读（∪ 平台清单，head 剥路径与后缀） ---------------- */

test("windows 只读简单清单：tasklist/systeminfo/hostname/driverquery 任意参数放行", () => {
	assert.equal(matchesReadOnly("tasklist", "windows"), true);
	assert.equal(matchesReadOnly("TASKLIST /V", "windows"), true, "大小写不敏感");
	assert.equal(matchesReadOnly("systeminfo", "windows"), true);
	assert.equal(matchesReadOnly("hostname", "windows"), true);
	assert.equal(matchesReadOnly("driverquery", "windows"), true);
	assert.equal(matchesReadOnly("tasklist.exe", "windows"), true, "剥 .exe 后缀");
	assert.equal(matchesReadOnly("C:\\Windows\\System32\\tasklist.exe /v", "windows"), true, "head 剥全路径+后缀");
	assert.equal(matchesReadOnly("notepad", "windows"), false);
});

test("windows 只读子命令：reg query / sc query|qc / schtasks query / wevtutil qe 放行，写类子命令不放行", () => {
	assert.equal(matchesReadOnly("reg query HKLM\\SOFTWARE", "windows"), true);
	assert.equal(matchesReadOnly("reg delete HKLM\\SOFTWARE", "windows"), false, "delete 不在子命令名单");
	assert.equal(matchesReadOnly("reg save HKLM\\SAM out.hiv", "windows"), false);
	assert.equal(matchesReadOnly("sc query wuauserv", "windows"), true);
	assert.equal(matchesReadOnly("sc qc spooler", "windows"), true);
	assert.equal(matchesReadOnly("sc stop wuauserv", "windows"), false, "stop 是变异子命令");
	assert.equal(matchesReadOnly("schtasks query", "windows"), true);
	assert.equal(matchesReadOnly("schtasks /create /tn x /tr cmd", "windows"), false);
	assert.equal(matchesReadOnly("wevtutil qe System", "windows"), true);
	assert.equal(matchesReadOnly("wevtutil cl Application", "windows"), false, "cl 清日志不放行");
});

test("windows token 守卫：ipconfig 默认只读，/release /renew /flushdns 等变异形态不放行", () => {
	assert.equal(matchesReadOnly("ipconfig", "windows"), true);
	assert.equal(matchesReadOnly("ipconfig /all", "windows"), true);
	assert.equal(matchesReadOnly("ipconfig /flushdns", "windows"), false);
	assert.equal(matchesReadOnly("ipconfig /RELEASE", "windows"), false, "大小写不敏感");
	assert.equal(matchesReadOnly("ipconfig /renew", "windows"), false);
});

test("posix 只读对照 pin：通用清单行为不变", () => {
	assert.equal(matchesReadOnly("ls -la /tmp", "posix"), true);
	assert.equal(matchesReadOnly("/bin/ls /tmp", "posix"), true, "head basename");
	assert.equal(matchesReadOnly("git status", "posix"), true);
	assert.equal(matchesReadOnly("git push", "posix"), false);
	assert.equal(matchesReadOnly("systemctl restart nginx", "posix"), false);
	assert.equal(matchesReadOnly("journalctl -u nginx", "posix"), true);
	assert.equal(matchesReadOnly("journalctl --vacuum-size=1M", "posix"), false, "token 守卫拦清理形态");
	assert.equal(matchesReadOnly("dmesg -c", "posix"), false);
	assert.equal(matchesReadOnly("ls /tmp", "posix") && matchesReadOnly("ls /tmp"), true, "默认参数 ≡ 显式 posix");
});

/* ---------------- Windows：白名单（含 \ 路径的命令可进白名单） ---------------- */

test("windows 白名单：\\ 路径命令可匹配；元字符命令即使模式命中也拒；posix 对照", () => {
	assert.equal(matchesAllowlist("tasklist", ["tasklist"], "windows"), true);
	assert.equal(matchesAllowlist("C:\\Tools\\audit.exe /v", ["C:\\Tools\\audit.exe*"], "windows"), true, "\\ 路径命令可进白名单");
	assert.equal(matchesAllowlist("tasklist & whoami", ["tasklist*"], "windows"), false, "元字符优先于白名单");
	assert.equal(matchesAllowlist("C:\\Tools\\audit.exe /v", ["C:\\Tools\\audit.exe*"], "posix"), false, "posix 下 \\ 是元字符（对照）");
});

/* ---------------- Windows：作用域匹配（basename 剥后缀；posix 对照 pin） ---------------- */

test("windows 作用域匹配：exec 剥路径与 .exe 后缀；posix 组合 flag 对照", () => {
	assert.equal(commandScopeMatches("C:\\Tools\\cleanup.exe /tmp", "cleanup.exe /tmp", "windows"), true);
	assert.equal(commandScopeMatches("reg query HKLM\\SOFT", "reg.exe query HKLM\\SOFT", "windows"), true);
	assert.equal(commandScopeMatches("reg query HKLM\\SOFT", "reg delete HKLM\\SOFT", "windows"), false);
	assert.equal(commandScopeMatches("ls -la /tmp", "ls -al /tmp", "posix"), true, "posix 对照 pin");
	assert.equal(commandScopeMatches("ls -la /tmp", "ls /tmp", "posix"), false);
});

/* ---------------- Windows：classifyCommand 端到端矩阵 ---------------- */

test("windows classifyCommand：白名单/只读放行，白名单外转审批", () => {
	assert.equal(classifyCommand("tasklist", { ...WIN_LISTS, needsApproval: true, platform: "windows" }), "run");
	assert.equal(classifyCommand("systeminfo", { ...WIN_LISTS, needsApproval: true, platform: "windows" }), "run");
	assert.equal(classifyCommand("reg query HKLM\\SOFTWARE", { ...WIN_LISTS, needsApproval: true, platform: "windows" }), "run", "R5 只读放行");
	assert.equal(classifyCommand("C:\\Windows\\System32\\tasklist.exe", { ...WIN_LISTS, needsApproval: true, platform: "windows" }), "run");
	assert.equal(classifyCommand("notepad", { ...WIN_LISTS, needsApproval: true, platform: "windows" }), "needs-approval");
	assert.equal(classifyCommand("notepad", { ...WIN_LISTS, platform: "windows" }), "reject", "审批模式关时维持拒绝");
});

test("windows classifyCommand：硬拒清单（含路径/后缀/大小写形态）不可经审批放行", () => {
	for (const cmd of [
		"format",
		"C:\\Windows\\System32\\format.com",
		"FORMAT.EXE",
		"\\\\server\\share\\diskpart.exe",
		"bcdedit /set testsigning on",
		"stop-computer -force",
	]) {
		assert.equal(
			classifyCommand(cmd, { ...WIN_LISTS, needsApproval: true, platform: "windows" }),
			"reject-harddeny",
			cmd,
		);
	}
});

test("windows classifyCommand：敏感目标不可经审批放行（含 / 与 \\ 两种分隔符）", () => {
	for (const cmd of [
		"type C:\\Users\\x\\.ssh\\id_rsa",
		"type C:\\Windows\\System32\\config\\SAM",
		"dir C:\\Windows\\NTDS\\ntds.dit",
		"type C:/Users/x/.aws/credentials",
		"reg save HKLM\\SAM C:\\Users\\x\\AppData\\Microsoft\\Protect\\dump",
	]) {
		assert.equal(
			classifyCommand(cmd, { ...WIN_LISTS, needsApproval: true, platform: "windows" }),
			"reject-sensitive",
			cmd,
		);
	}
});

test("windows classifyCommand：元字符与穿越拒绝；CRLF 归一后行边界仍按元字符拒绝（与 posix 同口径）", () => {
	assert.equal(classifyCommand("echo %PATH%", { ...WIN_LISTS, platform: "windows" }), "reject");
	assert.equal(classifyCommand("echo a^b", { ...WIN_LISTS, platform: "windows" }), "reject");
	assert.equal(classifyCommand("type C:\\Users\\..\\secret", { ...WIN_LISTS, platform: "windows" }), "reject");
	assert.equal(
		classifyCommand("systeminfo\r\n", { ...WIN_LISTS, needsApproval: true, platform: "windows" }),
		"reject",
		"尾随换行=多行命令，拒绝（posix 对 uptime\\n 同拒，口径一致）",
	);
	assert.equal(
		classifyCommand("tasklist\r\nformat", { ...WIN_LISTS, needsApproval: true, platform: "windows" }),
		"reject",
		"夹带换行仍是多行命令，拒绝",
	);
	assert.equal(
		classifyCommand("uptime\n", { ...LINUX_LISTS, needsApproval: true }),
		"reject",
		"posix 对照 pin：原始文本含换行即拒（迁移前行为）",
	);
});

test("posix classifyCommand 逐字节回归 pin：默认参数 ≡ 显式 posix，迁移前行为不变", () => {
	const cases: Array<[string, string]> = [
		["uptime", "run"],
		["ls -la /tmp", "run"],
		["dd if=/dev/zero of=/dev/sda", "reject-harddeny"],
		["/sbin/shutdown", "reject-harddeny"],
		["nice dd", "reject-harddeny"],
		["df -h /mnt/dd", "reject-harddeny",],
		["mkfs.ext4 /dev/sda1", "reject-harddeny"],
		["cat .env", "reject-sensitive"],
		["ls; rm -rf /", "reject"],
		["cat ../../etc/passwd", "reject"],
		["C:\\Windows\\System32\\systeminfo.exe", "reject"],
	];
	for (const [cmd, expected] of cases) {
		const withDefault = classifyCommand(cmd, { ...LINUX_LISTS, needsApproval: true });
		const withExplicit = classifyCommand(cmd, { ...LINUX_LISTS, needsApproval: true, platform: "posix" });
		assert.equal(withDefault, expected, `${cmd} (default)`);
		assert.equal(withExplicit, expected, `${cmd} (explicit posix)`);
		assert.equal(withDefault, withExplicit, `${cmd} 默认参数与显式 posix 等价`);
	}
});

test("classifierPlatform 单源：与宿主平台一致（业务代码不得直接读 process.platform）", () => {
	assert.equal(classifierPlatform(), process.platform === "win32" ? "windows" : "posix");
});
