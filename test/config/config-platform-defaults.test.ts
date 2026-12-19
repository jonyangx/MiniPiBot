import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { loadConfig, sanitizeId } from "../../src/config/config.ts";
import {
	COMMON_HARD_DENY,
	COMMON_SENSITIVE,
	DARWIN_HARD_DENY,
	DARWIN_SENSITIVE,
	defaultAllowlist,
	defaultHardDeny,
	defaultSensitive,
	LINUX_ALLOWLIST,
	WINDOWS_HARD_DENY,
	WINDOWS_SENSITIVE,
	type GuardPlatform,
} from "../../tools/guard-defaults.ts";

/**
 * BRD-013 R3：门禁默认清单平台化。
 * - Linux 默认值与跨平台改造前逐字节一致（Pi 零回退 pin）；
 * - 三平台矩阵：DENY 类 = 通用 ∪ 平台专属（只增不减）；ALLOW 类 replace；
 * - loadConfig 接线：平台默认进 unionEnvList 的 defaults 侧，env 只增不减、空值回落平台默认。
 */

/* ---------------- Linux 逐字节 pin（迁移前 config.ts 原文） ---------------- */

test("Linux 默认清单与迁移前逐字节一致（Pi 零回退）", () => {
	assert.deepEqual(defaultHardDeny("linux"), [
		"mkfs*", "dd", "shutdown", "reboot", "halt", "poweroff", "fdisk", "sfdisk", "parted", "blkdiscard",
	]);
	assert.deepEqual(defaultSensitive("linux"), [
		".env", ".pem", "id_rsa", ".ssh", "auth.json", "shadow", "channels.json", "credential",
		"models.json", "models-store.json", // 安全评审 H2：模型凭据面补入（其余项维持迁移前逐字节一致）
	]);
	assert.deepEqual(defaultAllowlist("linux"), ["uptime", "free -m", "df -h", "vcgencmd measure_temp"]);
	assert.deepEqual([...COMMON_HARD_DENY], defaultHardDeny("linux"), "common 集即 Linux 全集");
	assert.deepEqual([...COMMON_SENSITIVE], defaultSensitive("linux"));
});

/* ---------------- 三平台矩阵：DENY = 通用 ∪ 平台专属（只增不减） ---------------- */

test("硬拒清单矩阵：每平台 ⊇ 通用集，平台专属项只属于该平台", () => {
	for (const p of ["linux", "darwin", "win32", "other"] as const satisfies readonly GuardPlatform[]) {
		const deny = defaultHardDeny(p);
		for (const item of COMMON_HARD_DENY) assert.ok(deny.includes(item), `${p} 必含通用项 ${item}`);
	}
	assert.ok(defaultHardDeny("darwin").includes("csrutil"));
	assert.ok(defaultHardDeny("darwin").includes("diskutil erase*"));
	assert.ok(defaultHardDeny("win32").includes("format"));
	assert.ok(defaultHardDeny("win32").includes("bcdedit"));
	assert.ok(!defaultHardDeny("linux").includes("format"), "linux 不含 windows 专属项");
	assert.ok(!defaultHardDeny("linux").includes("csrutil"), "linux 不含 darwin 专属项");
	assert.ok(!defaultHardDeny("darwin").includes("format"), "darwin 不含 windows 专属项");
	assert.deepEqual(defaultHardDeny("other"), [...COMMON_HARD_DENY], "other 平台取通用集");
});

test("敏感目标矩阵：每平台 ⊇ 通用集；windows 密钥面必须路径形态锚定（裸词误伤面禁入）", () => {
	for (const p of ["linux", "darwin", "win32", "other"] as const satisfies readonly GuardPlatform[]) {
		const sens = defaultSensitive(p);
		for (const item of COMMON_SENSITIVE) assert.ok(sens.includes(item), `${p} 必含通用项 ${item}`);
	}
	assert.ok(defaultSensitive("darwin").includes("library/keychains"));
	assert.ok(defaultSensitive("darwin").includes("security find-generic-password"));
	assert.ok(defaultSensitive("win32").includes("windows\\system32\\config\\sam"));
	assert.ok(defaultSensitive("win32").includes("ntds.dit"));
	assert.ok(!defaultSensitive("linux").includes("ntds.dit"));
	assert.ok(!defaultSensitive("darwin").includes("ntds.dit"));
	assert.deepEqual(defaultSensitive("other"), [...COMMON_SENSITIVE]);
	// matchesSensitive 是全文子串命中——windows 项必须是路径形态（含 \ 或 .），裸词（sam/system）会误伤 systeminfo 等命令
	for (const pattern of WINDOWS_SENSITIVE) {
		assert.ok(pattern.includes("\\") || pattern.includes("."), `windows 敏感项必须路径锚定：${pattern}`);
	}
});

test("白名单矩阵：平台各自独立集合（ALLOW 类 replace 语义，不与通用集合并）", () => {
	assert.deepEqual(defaultAllowlist("darwin"), ["uptime", "df -h", "vm_stat", "sw_vers"]);
	assert.deepEqual(defaultAllowlist("win32"), ["systeminfo", "tasklist"]);
	assert.deepEqual(defaultAllowlist("linux"), [...LINUX_ALLOWLIST]);
	assert.deepEqual(defaultAllowlist("other"), [...LINUX_ALLOWLIST], "other 回落 Linux 集合");
});

/* ---------------- loadConfig 接线：平台默认进 union defaults 侧；env 只增不减 ---------------- */

type HostPlatform = GuardPlatform;
const HOST: HostPlatform = process.platform === "win32" ? "win32" : process.platform === "darwin" ? "darwin" : "linux";

const KNOBS = [
	"MINIPIBOT_STATE_DIR",
	"MINIPIBOT_SENSITIVE_PATTERNS",
	"MINIPIBOT_SHELL_HARD_DENY",
	"MINIPIBOT_BASH_ALLOWLIST",
];

function withCleanEnv(t: { after: (fn: () => Promise<void> | void) => void }, fn: () => void): void {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-config-plat-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const saved = Object.fromEntries(KNOBS.map((k) => [k, process.env[k]]));
	t.after(() => {
		for (const [key, value] of Object.entries(saved)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	});
	for (const knob of KNOBS) delete process.env[knob];
	process.env.MINIPIBOT_STATE_DIR = dir;
	fn();
}

test("loadConfig：空 env 时 DENY 清单回落平台默认全集；ALLOW 白名单为平台默认", (t) => {
	withCleanEnv(t, () => {
		const config = loadConfig();
		assert.deepEqual(config.sensitivePatterns, defaultSensitive(HOST));
		assert.deepEqual(config.shellHardDeny, defaultHardDeny(HOST));
		assert.deepEqual(config.bashAllowlist, defaultAllowlist(HOST));
	});
});

test("loadConfig：env 追加 DENY 清单只增不减（平台默认仍在，env 项并入）", (t) => {
	withCleanEnv(t, () => {
		process.env.MINIPIBOT_SENSITIVE_PATTERNS = "my-extra-secret";
		process.env.MINIPIBOT_SHELL_HARD_DENY = "my-custom-danger";
		const config = loadConfig();
		for (const item of defaultSensitive(HOST)) assert.ok(config.sensitivePatterns.includes(item), `默认项保留：${item}`);
		assert.ok(config.sensitivePatterns.includes("my-extra-secret"), "env 追加项并入");
		for (const item of defaultHardDeny(HOST)) assert.ok(config.shellHardDeny.includes(item), `默认项保留：${item}`);
		assert.ok(config.shellHardDeny.includes("my-custom-danger"));
	});
});

test("loadConfig：白名单 env 显式设置覆盖平台默认（ALLOW 类 replace 语义不变）", (t) => {
	withCleanEnv(t, () => {
		process.env.MINIPIBOT_BASH_ALLOWLIST = "date";
		assert.deepEqual(loadConfig().bashAllowlist, ["date"]);
	});
});

/* ---------------- 平台清单组装一致性（default* 即 通用 ∪ 平台专属） ---------------- */

test("default* 组装一致性：平台专属清单逐项进入对应平台默认", () => {
	for (const p of ["linux", "darwin", "win32"] as const) {
		assert.ok(defaultHardDeny(p).length >= COMMON_HARD_DENY.length);
		assert.ok(defaultSensitive(p).length >= COMMON_SENSITIVE.length);
	}
	assert.ok(DARWIN_HARD_DENY.every((x) => defaultHardDeny("darwin").includes(x)));
	assert.ok(WINDOWS_HARD_DENY.every((x) => defaultHardDeny("win32").includes(x)));
	assert.ok(DARWIN_SENSITIVE.every((x) => defaultSensitive("darwin").includes(x)));
	assert.ok(WINDOWS_SENSITIVE.every((x) => defaultSensitive("win32").includes(x)));
});

/* ---------------- sanitizeId：Windows 保留名规避（BRD-013 R4） ---------------- */

test("sanitizeId: Windows 保留名前缀加 _ 规避；常规 key 不变；确定性保持", () => {
	assert.ok(sanitizeId("con").startsWith("_con-"));
	assert.ok(sanitizeId("CON").startsWith("_CON-"));
	assert.ok(sanitizeId("nul").startsWith("_nul-"));
	assert.ok(sanitizeId("com1").startsWith("_com1-"));
	assert.ok(sanitizeId("lpt3").startsWith("_lpt3-"));
	assert.ok(!sanitizeId("con-u_1").startsWith("_"), "带连字符前缀不是保留名，不规避");
	assert.ok(!sanitizeId("bot1:u:alice").startsWith("_"), "常规 chatKey 前缀不变");
	assert.equal(sanitizeId("con"), sanitizeId("con"), "确定性");
	assert.notEqual(sanitizeId("con"), sanitizeId("nul"), "不同 key 哈希不同");
	assert.ok(sanitizeId("con").includes(sanitizeId("con").split("-").pop()!), "哈希后缀保留");
});
