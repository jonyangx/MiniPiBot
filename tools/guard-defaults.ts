/**
 * BRD-013 R3：门禁清单「通用 ∪ 平台专属」的默认值单点（纯常量 + 纯函数，无依赖）。
 *
 * 语义不变量：
 * - DENY 类（硬拒/敏感）：平台专属清单只扩大 defaults 侧，config.ts 仍走 unionEnvList
 *   （默认 ∪ env，env 只增不减，空值回落平台默认）；
 * - ALLOW 类（白名单）：运营者显式设置永远覆盖默认（replace 语义，刻意为之）；
 * - Linux 默认值与跨平台改造前逐字节一致（Pi 零回退）。
 *
 * 注意：matchesSensitive 是全文子串命中——平台专属敏感项必须用路径形态锚定，
 * 裸词（如 "sam"、"system"）会误伤白名单命令（systeminfo）与无关文本。
 */

export const COMMON_HARD_DENY = [
	"mkfs*", "dd", "shutdown", "reboot", "halt", "poweroff", "fdisk", "sfdisk", "parted", "blkdiscard",
] as const;

/** macOS 磁盘/固件破坏面（按 BRD 原文 erase 星号 / apfs delete 星号口径；diskutil list 等只读走 reviewer）。 */
export const DARWIN_HARD_DENY = [
	"diskutil erase*", "diskutil apfs delete*", "csrutil", "nvram", "bless",
] as const;

/** Windows 磁盘/引导/系统破坏面（matchesHardDeny 按 argv 全词+basename+剥 .exe 后缀命中）。 */
export const WINDOWS_HARD_DENY = [
	"format", "diskpart", "bcdedit", "bcdboot", "cipher", "vssadmin", "wbadmin",
	"format-volume", "clear-disk", "stop-computer", "restart-computer",
] as const;

export const COMMON_SENSITIVE = [
	".env", ".pem", "id_rsa", ".ssh", "auth.json", "shadow", "channels.json", "credential",
	// 模型凭据面：<stateDir>/models.json 明文 provider apiKey（deploy/models.example.json 口径）+ SDK 模型缓存
	"models.json", "models-store.json",
] as const;

/** macOS 密钥面：钥匙串与 security 命令取密。 */
export const DARWIN_SENSITIVE = [
	"library/keychains", "security find-generic-password", "security find-internet-password",
] as const;

/** Windows 密钥面：SAM/SYSTEM hive、NTDS、DPAPI、云凭据（路径形态锚定，避免裸词误伤）。 */
export const WINDOWS_SENSITIVE = [
	"windows\\system32\\config\\sam", "config\\system", "ntds.dit",
	"microsoft\\credentials", "microsoft\\protect", ".aws\\credentials",
] as const;

export const LINUX_ALLOWLIST = ["uptime", "free -m", "df -h", "vcgencmd measure_temp"] as const;
export const DARWIN_ALLOWLIST = ["uptime", "df -h", "vm_stat", "sw_vers"] as const;
export const WINDOWS_ALLOWLIST = ["systeminfo", "tasklist"] as const;

export type GuardPlatform = "linux" | "darwin" | "win32" | "other";

/** 平台默认硬拒：通用 ∪ 平台专属（union 只增不减；other 平台取通用集）。 */
export function defaultHardDeny(platform: GuardPlatform): string[] {
	const platformPart = platform === "darwin" ? DARWIN_HARD_DENY
		: platform === "win32" ? WINDOWS_HARD_DENY
		: [] as readonly string[];
	return [...COMMON_HARD_DENY, ...platformPart];
}

/** 平台默认敏感目标：通用 ∪ 平台专属。 */
export function defaultSensitive(platform: GuardPlatform): string[] {
	const platformPart = platform === "darwin" ? DARWIN_SENSITIVE
		: platform === "win32" ? WINDOWS_SENSITIVE
		: [] as readonly string[];
	return [...COMMON_SENSITIVE, ...platformPart];
}

/** 平台默认白名单（Linux 与迁移前逐字节一致；vcgencmd 探测门槛不做，文档标注）。 */
export function defaultAllowlist(platform: GuardPlatform): string[] {
	if (platform === "darwin") return [...DARWIN_ALLOWLIST];
	if (platform === "win32") return [...WINDOWS_ALLOWLIST];
	return [...LINUX_ALLOWLIST];
}
