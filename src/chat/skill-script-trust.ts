/**
 * skill 固化信任根基：solidify 账本（skill-proposals.json solidified 表）读写、整包指纹、
 * 固定脚本入口解析（resolveSkillScriptEntry 单点）、requires-env 声明解析与采纳记录解析
 * ——免审批执行链（tools/script-shell.ts、gateway、CLI 三方消费）的信任单点。
 * 自 skill-reflection.ts 切出（2026-12 >800 行重构）；依赖方向单向：skill-reflection → 本文件，
 * 本文件不回引 skill-reflection。
 */

import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { readRuntimeSection } from "../config/runtime-config.ts";
import { writeJsonAtomic } from "../config/config-files.ts";
import type { AppConfig } from "../config/config.ts";
import { normalizeScriptNewlines, safeOpenNoFollow, scriptFileExt } from "../infra/platform.ts";
import { MAX_SCRIPT_CHARS } from "../../tools/script-shell.ts";

/** skill 名字：小写 kebab-case，≤40 字符（拒路径穿越/特殊字符）。 */
export const SKILL_NAME_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;

/** 已采纳 skills 状态：name + 采纳时脚本哈希（内容漂移即拒）。 */
export interface AdoptedSkill { name: string; scriptHash?: string }
export interface ChatReflectionState {
	adopted: (AdoptedSkill | string)[]; // string 旧格式兼容读取
	rejected: string[];
	/** /skill skip 时间戳（skip 冷却依据；旧状态无此字段 = 未冷却）。 */
	skippedAt?: number;
	/** 每日提案计数（proposalDay = 本地日期串，跨天重置）。 */
	proposalDay?: string;
	proposalCount?: number;
}

/* ---------------- 已安装 skill 固化（solidify）：脚本哈希 + 整包指纹 pin = 免审批执行的信任依据 ---------------- */

/** 固化记录（skill-proposals.json solidified.<name>）。packageHash 可选：整包指纹钉
 * （2026-12-22 weoa-todo 实发缺口后新增）——旧账本无此键 → 仅入口哈希旧语义，行为不变。
 * envKeys 可选（BRD-042 R1）：固化时从 SKILL.md frontmatter（requires-env）登记的所需 env 键
 * ——旧账本无此键 → 执行端无 env 声明校验，行为不变。 */
interface SolidifiedSkill { scriptHash: string; authorizedBy: string; authorizedAt: number; source: string; packageHash?: string; envKeys?: string[] }

function solidifiedPathOf(config: AppConfig): string {
	return path.join(config.stateDir, "skill-proposals.json");
}

function readSolidified(config: AppConfig): Record<string, SolidifiedSkill> {
	try {
		const doc = JSON.parse(fs.readFileSync(solidifiedPathOf(config), "utf8")) as { solidified?: Record<string, SolidifiedSkill> };
		return doc?.solidified && typeof doc.solidified === "object" ? doc.solidified : {};
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
		throw error;
	}
}

export function findScriptPin(config: AppConfig, name: string): string | undefined {
	if (!SKILL_NAME_RE.test(name)) return undefined;
	const doc = readRuntimeSection<{ state?: Record<string, ChatReflectionState> }>(config.stateDir, "reflection", {});
	for (const state of Object.values(doc?.state ?? {})) {
		for (const entry of state?.adopted ?? []) {
			if (typeof entry === "object" && entry?.name === name && entry.scriptHash) return entry.scriptHash;
		}
	}
	return undefined;
}

/** 整包指纹边界（fail-open）：超限即放弃整包钉，回落「仅入口哈希」旧语义——不因此拒绝正常固化。 */
const PACKAGE_MAX_FILES = 512;
const PACKAGE_MAX_FILE_BYTES = 512 * 1024;
const PACKAGE_MAX_TOTAL_BYTES = 4 * 1024 * 1024;

/**
 * skill 整包指纹：递归收集 dir 下全部常规文件（相对路径 POSIX 分隔符，symlink 不跟随），
 * 按相对路径排序后依次喂 sha256（`相对路径 \0 文件字节 \0`）——solidify 账本的
 * packageHash 由此而来，执行端（resolveExecutableSkillScriptEntry）复查整包漂移。
 * 跳过名为 `cache` 的目录：运行时生成数据（如 orca-help 刷新缓存）不应触发整包漂移拒绝。
 * 边界 fail-open（与 readSolidified 的容错风格一致）：文件数 >512、单文件 >512KiB、
 * 总量 >4MiB 或任何读取异常 → 返回 undefined，调用方回落「仅入口哈希」旧语义。
 */
export function skillPackageFingerprint(dir: string): string | undefined {
	try {
		const relatives: string[] = [];
		const walk = (rel: string): void => {
			for (const item of fs.readdirSync(rel ? path.join(dir, rel) : dir, { withFileTypes: true })) {
				const child = rel ? `${rel}/${item.name}` : item.name;
				if (item.isDirectory()) {
					if (item.name !== "cache") walk(child);
				} else if (item.isFile()) {
					relatives.push(child);
				}
			}
		};
		walk("");
		if (relatives.length > PACKAGE_MAX_FILES) return undefined;
		relatives.sort();
		const hash = createHash("sha256");
		let total = 0;
		for (const rel of relatives) {
			const fd = safeOpenNoFollow(path.join(dir, rel), fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
			try {
				const stat = fs.fstatSync(fd);
				if (!stat.isFile() || stat.size > PACKAGE_MAX_FILE_BYTES) return undefined;
				total += stat.size;
				if (total > PACKAGE_MAX_TOTAL_BYTES) return undefined;
				const bytes = Buffer.alloc(stat.size);
				if (fs.readSync(fd, bytes, 0, stat.size, 0) !== stat.size) return undefined;
				hash.update(rel);
				hash.update("\0");
				hash.update(bytes);
				hash.update("\0");
			} finally {
				fs.closeSync(fd);
			}
		}
		return hash.digest("hex");
	} catch {
		return undefined;
	}
}

/* ---------------- 固定脚本入口解析（单点：安装报告 hasScript / installedScript / 执行端共用） ---------------- */

export type SkillScriptEntryKind = "shell" | "python";

export interface SkillScriptEntry {
	/** 相对 skill 根目录的入口路径（POSIX 分隔符，与 SkillPackage 文件名同口径）。 */
	relative: string;
	kind: SkillScriptEntryKind;
}

/** scripts/ 目录（仅一层，不递归）python 入口判定：cli.py 优先；无 cli.py 时唯一 .py 才认（多 .py 歧义不猜）。 */
export function pythonEntryUnderScripts(listNames: () => string[]): SkillScriptEntry | undefined {
	const pys = [...new Set(listNames().filter((name) => name.endsWith(".py")))].sort();
	if (pys.includes("cli.py")) return { relative: "scripts/cli.py", kind: "python" };
	return pys.length === 1 ? { relative: `scripts/${pys[0]}`, kind: "python" } : undefined;
}

/**
 * 固定脚本入口判定单点（安装报告 hasScript 与固化/执行链一致性的根基）：
 * 优先级 = 根目录约定入口（平台方言 script.<ext> → legacy script.sh，既有语义不变）
 * → scripts/cli.py → scripts/ 下唯一 .py 入口（scripts/ 结构 skill 的固定脚本，如 weoa-todo）。
 * python 入口仅在无根目录 shell 入口时生效——既有已固化 skill 的解析结果逐字节不变。
 */
export function resolveSkillScriptEntry(
	hasFile: (relative: string) => boolean,
	listScriptsDirNames: () => string[] = () => [],
): SkillScriptEntry | undefined {
	for (const base of [...new Set([`script.${scriptFileExt()}`, "script.sh"])]) {
		if (hasFile(base)) return { relative: base, kind: "shell" };
	}
	return pythonEntryUnderScripts(listScriptsDirNames);
}

interface InstalledScript { script: string; scriptHash: string; source: string; entry: SkillScriptEntry }

function installedScript(config: AppConfig, name: string, requireManifest = true): InstalledScript | undefined {
	if (!SKILL_NAME_RE.test(name)) return undefined;
	const root = path.join(config.stateDir, "skills");
	const dir = path.join(root, name);
	if (!fs.lstatSync(root).isDirectory() || !fs.lstatSync(dir).isDirectory()) return undefined;
	if (requireManifest && !fs.lstatSync(path.join(dir, "SKILL.md")).isFile()) return undefined;
	// 入口优先级单点（resolveSkillScriptEntry）：根目录 shell 入口优先，scripts/ python 入口兜底。
	const entry = resolveSkillScriptEntry(
		(relative) => {
			try {
				return fs.statSync(path.join(dir, relative)).isFile();
			} catch {
				return false;
			}
		},
		() => {
			try {
				return fs.readdirSync(path.join(dir, "scripts"), { withFileTypes: true })
					.filter((item) => item.isFile()).map((item) => item.name);
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
				throw error;
			}
		},
	);
	if (!entry) return undefined;
	const file = path.join(dir, entry.relative);
	let fd: number;
	try {
		fd = safeOpenNoFollow(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
	try {
		const stat = fs.fstatSync(fd);
		if (!stat.isFile() || stat.size > MAX_SCRIPT_CHARS * 4) return undefined;
		const bytes = Buffer.alloc(stat.size + 1);
		const length = fs.readSync(fd, bytes, 0, bytes.length, 0);
		if (length !== stat.size) return undefined;
		const script = bytes.subarray(0, length).toString("utf8");
		if (!script.trim() || script.length > MAX_SCRIPT_CHARS) return undefined;
		return { script, scriptHash: createHash("sha256").update(normalizeScriptNewlines(script)).digest("hex"), source: fs.realpathSync(file), entry };
	} finally {
		fs.closeSync(fd);
	}
}

/** 仅从历史采纳记录读取固定脚本（记录形态，含入口信息），供 Gateway 等采纳入口使用。 */
function readAdoptedScriptRecord(config: AppConfig, name: string): InstalledScript | null {
	try {
		const pin = findScriptPin(config, name);
		const current = pin && installedScript(config, name, false);
		if (!current) return null;
		const raw = createHash("sha256").update(current.script).digest("hex");
		return current.scriptHash === pin || raw === pin ? current : null;
	} catch {
		return null;
	}
}

/** 仅从历史采纳记录读取固定脚本文本，供 Gateway 等采纳入口使用。 */
export function readAdoptedScript(config: AppConfig, name: string): string | null {
	return readAdoptedScriptRecord(config, name)?.script ?? null;
}

export interface SolidifyOutcome {
	name: string;
	status: "solidified" | "already" | "drift" | "missing" | "no-script" | "preview";
	scriptHash?: string;
	script?: string;
	/** 解析出的固定脚本入口（预览卡展示入口路径，python 入口执行语义见 resolveExecutableSkillScriptEntry）。 */
	entry?: SkillScriptEntry;
	/** BRD-042 R1：预览一并披露的 env 声明键（SKILL.md requires-env；无声明省略键）。 */
	envKeys?: string[];
}

export function solidifyInstalledSkill(
	config: AppConfig,
	rawName: string,
	opts?: { refresh?: boolean; expectedHash?: string; authorizedBy?: string },
): SolidifyOutcome {
	const name = rawName.trim().toLowerCase();
	if (!SKILL_NAME_RE.test(name) || !fs.existsSync(path.join(config.stateDir, "skills", name, "SKILL.md"))) {
		return { name, status: "missing" };
	}
	const current = installedScript(config, name);
	if (!current) return { name, status: "no-script" };
	const { script, scriptHash, source, entry } = current;
	// BRD-042 R1（动机锚点：2026-12-22 审批卡 #568——weoa-todo 需要 AAS_CLI_PASSPHRASE，env 需求
	// 当时无声明通道）：env 声明随固化入账——预览披露 + 执行前校验（见 executePythonSkillScript）。
	const envKeys = readSkillEnvKeys(config, name);
	const entries = readSolidified(config);
	const prior = entries[name];
	if (!opts?.expectedHash || !opts.authorizedBy) {
		return { name, status: "preview", script, scriptHash, entry, ...(envKeys.length ? { envKeys } : {}) };
	}
	if (opts.expectedHash !== scriptHash) return { name, status: "drift", scriptHash };
	if (prior?.authorizedBy && prior.scriptHash === scriptHash && prior.source === source) return { name, status: "already", scriptHash };
	if (prior?.authorizedBy && !opts.refresh) return { name, status: "drift", scriptHash };
	// 整包指纹钉：授权时同步固化整包指纹（undefined 时省略键 → 仅入口哈希旧语义）；
	// already/drift 判定仍只比对 scriptHash/source，语义不变。
	const packageHash = skillPackageFingerprint(path.join(config.stateDir, "skills", name));
	const record: SolidifiedSkill = { scriptHash, source, authorizedBy: opts.authorizedBy, authorizedAt: Date.now() };
	if (packageHash) record.packageHash = packageHash;
	// envKeys 同口径：无声明省略键（旧账本读取侧 undefined → 执行端零新增校验）。
	if (envKeys.length) record.envKeys = envKeys;
	writeJsonAtomic(solidifiedPathOf(config), { solidified: { ...entries, [name]: record } });
	return { name, status: "solidified", scriptHash };
}

/** BRD-042 R1：读 SKILL.md frontmatter 声明的 env 键（requires-env）。读取/解析失败按
 * 未声明处理（宽松 fail-open——声明是引导层，不因此阻断固化本身）。 */
function readSkillEnvKeys(config: AppConfig, name: string): string[] {
	try {
		return parseSkillEnvKeys(fs.readFileSync(path.join(config.stateDir, "skills", name, "SKILL.md"), "utf8"));
	} catch {
		return [];
	}
}

/** 解析 SKILL.md frontmatter 的 name/description（宽松：仅取 yaml 头两个标量字段）。 */
export function parseSkillFrontmatter(text: string): { name?: string; description?: string } {
	if (!text.startsWith("---")) return {};
	const end = text.indexOf("\n---", 3);
	if (end < 0) return {};
	const out: { name?: string; description?: string } = {};
	for (const line of text.slice(3, end).split("\n")) {
		const m = /^([\w-]+):\s*(.*)$/.exec(line.trim());
		if (!m) continue;
		if (m[1] === "name" && !out.name) out.name = m[2].trim();
		if (m[1] === "description" && !out.description) out.description = m[2].trim();
	}
	return out;
}

/** 固化 env 声明键上限（BRD-042 R1）：声明面有界——有效键去重后至多 8 个，超出丢弃。 */
const MAX_SKILL_ENV_KEYS = 8;

/**
 * BRD-042 R1（动机锚点：2026-12-22 审批卡 #568——weoa-todo 需要 AAS_CLI_PASSPHRASE，env 需求
 * 当时无声明通道，模型被迫为任意执行面包装 `export …`）：从 SKILL.md frontmatter 头部解析
 * `requires-env:` 行声明的 env 键，把 env 需求变成固化契约的一部分（预览披露 + 入账 + 执行前校验）。
 * 与 parseSkillFrontmatter（只取 name/description 两个标量字段）独立实现，不改动既有解析。
 * 宽松解析不抛：容忍 `KEY1,KEY2` 与 `[KEY1, KEY2]` 两种形态；每键校验
 * /^[A-Z_][A-Z0-9_]*$/，非法键忽略；无 frontmatter / 无该行 → 空数组。
 */
export function parseSkillEnvKeys(text: string): string[] {
	if (!text.startsWith("---")) return [];
	const end = text.indexOf("\n---", 3);
	if (end < 0) return [];
	const keys: string[] = [];
	for (const line of text.slice(3, end).split("\n")) {
		const m = /^requires-env:\s*(.*)$/.exec(line.trim());
		if (!m) continue;
		const raw = (m[1] ?? "").trim();
		// [KEY1, KEY2] 流序列形态剥方括号；KEY1,KEY2 裸形态原样——两种都按逗号切分。
		const body = raw.startsWith("[") && raw.endsWith("]") ? raw.slice(1, -1) : raw;
		for (const key of body.split(",")) {
			const k = key.trim();
			if (!k || !/^[A-Z_][A-Z0-9_]*$/.test(k)) continue;
			if (keys.length >= MAX_SKILL_ENV_KEYS || keys.includes(k)) continue;
			keys.push(k);
		}
	}
	return keys;
}

export interface InstalledSkillInfo { name: string; description: string }

/** 全部已安装 skill（skills/<name>/SKILL.md）：名字 + 描述（反思去重与提示用）。 */
export function installedSkillInfos(config: AppConfig): InstalledSkillInfo[] {
	const dir = path.join(config.stateDir, "skills");
	try {
		return fs.readdirSync(dir, { withFileTypes: true })
			.filter((entry) => entry.isDirectory() && SKILL_NAME_RE.test(entry.name))
			.map((entry) => {
				try {
					const text = fs.readFileSync(path.join(dir, entry.name, "SKILL.md"), "utf8");
					return { name: entry.name, description: parseSkillFrontmatter(text).description ?? "" };
				} catch { return null; }
			})
			.filter((info): info is InstalledSkillInfo => info !== null);
	} catch {
		return [];
	}
}

/** 执行端解析结果：脚本文本 + 入口信息（python 入口按真实文件执行，见 tools/script-shell.ts）。 */
export interface ExecutableSkillScript {
	script: string;
	/** 真实脚本文件绝对路径（哈希 pin 与执行前复查的对象）。 */
	source: string;
	entry: SkillScriptEntry;
	/** skill 根目录绝对路径（python 入口 cwd 约定：对齐运营者在 skill 根手动执行）。 */
	skillRoot: string;
	/** 授权来源（BRD-042 R2）：solidified = solidify 账本（运营者全文审阅 + 哈希/整包指纹钉）；
	 * legacy = 历史采纳记录回落。执行端据此精确化正文敏感扫描（见 tools/script-shell.ts）。 */
	authorization: "solidified" | "legacy";
	/** BRD-042 R1：固化时登记的 env 声明键（SKILL.md requires-env；无声明省略键）——
	 * python 入口 spawn 前逐键校验（见 executePythonSkillScript）。 */
	envKeys?: string[];
}

/**
 * 聊天固定脚本执行端解析（记录形态）：明确登记的来源和内容，或历史采纳权限。
 * 哈希 pin 与复查始终以真实脚本文件为准（source 为 skill 目录内真实路径，入口移动/内容漂移即拒）。
 */
export function resolveExecutableSkillScriptEntry(config: AppConfig, name: string): ExecutableSkillScript | null {
	if (!SKILL_NAME_RE.test(name)) return null;
	try {
		const skills = readRuntimeSection<{ archived?: unknown }>(config.stateDir, "skills", {});
		if (Array.isArray(skills.archived) && skills.archived.includes(name)) return null;
		const skillRoot = path.join(config.stateDir, "skills", name);
		const authorization = readSolidified(config)[name];
		if (!authorization?.authorizedBy || !Number.isFinite(authorization.authorizedAt)) {
			const legacy = readAdoptedScriptRecord(config, name);
			// BRD-042 R2：授权来源随记录下发——legacy 走完整敏感扫描（精确化只豁免 solidified）。
			return legacy ? { script: legacy.script, source: legacy.source, entry: legacy.entry, skillRoot, authorization: "legacy" } : null;
		}
		const current = installedScript(config, name);
		if (!current || current.source !== authorization.source || current.scriptHash !== authorization.scriptHash) return null;
		// 整包指纹钉（2026-12-22 weoa-todo 实发缺口）：哈希 pin 只钉入口文件，sibling import
		// （如 scripts/api_client.py）漂移即改变「已授权代码」的实际行为——账本带 packageHash 时
		// 复查整包指纹，漂移即拒（引导重新 /skill solidify --refresh）；旧账本无 packageHash
		// → 仅入口哈希旧语义，行为逐字节不变。
		if (authorization.packageHash && skillPackageFingerprint(skillRoot) !== authorization.packageHash) return null;
		// envKeys 读取侧轻校验（账本宿主单写，此处只防手改/损坏形态进执行面）。
		const envKeys = (authorization.envKeys ?? []).filter((k) => typeof k === "string" && /^[A-Z_][A-Z0-9_]*$/.test(k));
		return {
			script: current.script,
			source: current.source,
			entry: current.entry,
			skillRoot,
			authorization: "solidified",
			...(envKeys.length ? { envKeys } : {}),
		};
	} catch {
		return null;
	}
}

/** 聊天固定脚本文本解析（既有字符串契约：Gateway/CLI/测试沿用）。 */
export function resolveExecutableSkillScript(config: AppConfig, name: string): string | null {
	return resolveExecutableSkillScriptEntry(config, name)?.script ?? null;
}

/**
 * 已安装且有固定脚本入口、但未必已固化（#568 改道判定：installed 档提示 /skill solidify）。
 * 判定单点复用 installedScript（不复制入口优先级逻辑）；skills 根缺失等 IO 异常按
 * 「未安装」处理——本函数只服务改道提示层，fail-open 不抛出。
 */
export function hasInstalledScriptEntry(config: AppConfig, name: string): boolean {
	try {
		return installedScript(config, name) !== undefined;
	} catch {
		return false;
	}
}
