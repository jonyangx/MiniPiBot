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
import { atomicReplace, normalizeScriptNewlines, safeOpenNoFollow, scriptFileExt } from "../infra/platform.ts";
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
	return scriptPinFrom(readReflection(config), name);
}

function readReflection(config: AppConfig) {
	return readRuntimeSection<{ state?: Record<string, ChatReflectionState> }>(config.stateDir, "reflection", {});
}

function scriptPinFrom(doc: ReturnType<typeof readReflection>, name: string): string | undefined {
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
 * skill 整包指纹：递归收集 dir 下全部**执行相关**常规文件（相对路径 POSIX 分隔符，symlink 不跟随），
 * 按相对路径排序后依次喂 sha256（`相对路径 \0 文件字节 \0`）——solidify 账本的
 * packageHash 由此而来，执行端（resolveExecutableSkillScriptEntry）复查整包漂移。
 * 钉的对象是「已授权代码包」：入口脚本 + 其 import/shell-out 的 sibling（2026-12-22 weoa-todo
 * api_client.py 实发缺口）。**不计入**（不构成执行面，编辑不撤销执行授权）：
 * - `cache` / `__pycache__` 目录：运行时生成数据（orca-help 刷新缓存 / python 字节码），
 *   由执行自身产生，计入会「执行一次即自废授权」；
 * - `.md` 文件（SKILL.md、references/*.md 等文档）：提示/说明层，不经 run_adopted_skill 执行，
 *   用户固化时审阅的是脚本全文而非文档——2026-12-23 orca「模型与档位」节文档更新实发缺口：
 *   旧规则把 SKILL.md 计入指纹，一次文档更新即静默撤销执行授权 → run_adopted_skill 失效、
 *   模型回落审批路径。文档类变更不在授权语义内。
 * 边界 fail-open（与 readSolidified 的容错风格一致）：文件数 >512、单文件 >512KiB、
 * 总量 >4MiB 或任何读取异常 → 返回 undefined，调用方回落「仅入口哈希」旧语义。
 */
const PACKAGE_SKIP_DIRS = new Set(["cache", "__pycache__", ".git"]);
const PACKAGE_SKIP_FILES = new Set([".DS_Store", ".gitignore"]);
const PACKAGE_SKIP_SUFFIXES = [".md", ".pyc", ".pyo", ".log", ".tmp"];

function shouldSkipPackageFile(name: string): boolean {
	if (PACKAGE_SKIP_FILES.has(name)) return true;
	const lowered = name.toLowerCase();
	return PACKAGE_SKIP_SUFFIXES.some((suffix) => lowered.endsWith(suffix));
}

export function skillPackageFingerprint(dir: string): string | undefined {
	try {
		const relatives: string[] = [];
		const walk = (rel: string): boolean => {
			for (const item of fs.readdirSync(rel ? path.join(dir, rel) : dir, { withFileTypes: true })) {
				const child = rel ? `${rel}/${item.name}` : item.name;
				if (item.isDirectory()) {
					if (!PACKAGE_SKIP_DIRS.has(item.name) && !walk(child)) return false;
				} else if (item.isFile() && !shouldSkipPackageFile(item.name)) {
					if (relatives.length === PACKAGE_MAX_FILES) return false;
					relatives.push(child);
				}
			}
			return true;
		};
		if (!walk("")) return undefined;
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
	let only: string | undefined;
	let ambiguous = false;
	for (const name of listNames()) {
		if (name === "cli.py") return { relative: "scripts/cli.py", kind: "python" };
		if (!name.endsWith(".py")) continue;
		if (only !== undefined && only !== name) ambiguous = true;
		only = name;
	}
	return only && !ambiguous ? { relative: `scripts/${only}`, kind: "python" } : undefined;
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
function readAdoptedScriptRecord(config: AppConfig, name: string, reflection?: ReturnType<typeof readReflection>): InstalledScript | null {
	try {
		const pin = reflection ? scriptPinFrom(reflection, name) : findScriptPin(config, name);
		const current = pin && installedScript(config, name, false);
		if (!current) return null;
		if (current.scriptHash === pin) return current;
		const raw = createHash("sha256").update(current.script).digest("hex");
		return raw === pin ? current : null;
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

/** 固化/采纳执行通道（免审批）段落的锚点前缀：兼容旧锚点并携带入口与模式信息，入口迁移时可自动刷新。 */
const SOLIDIFY_EXEC_CHANNEL_PREFIX = "<!-- minipibot-solidify:adopted-exec-channel";
const SOLIDIFY_EXEC_CHANNEL_SECTION_RE = /\n*## 执行通道（免审批）[\s\S]*?<!-- minipibot-solidify:adopted-exec-channel(?::[^>]+)? -->\n*/;

function solidifyExecChannelMarker(entry: SkillScriptEntry, mode: "solidified" | "adopted"): string {
	return `${SOLIDIFY_EXEC_CHANNEL_PREFIX}:${entry.relative}:${entry.kind}:${mode} -->`;
}

/**
 * 固化/采纳执行通道（免审批）说明段落：
 * - 固定脚本经宿主工具 run_adopted_skill 免审批直达；python 入口支持 args 数组直传，
 *   shell 入口不接受 args（避免误传被拒后回落审批卡）。明确禁止 run_shell_script 包装执行。
 * - 区分 solidified（/skill solidify，整包指纹钉+正文敏感精确化）与 adopted（/skill adopt，建议再 solidify）。
 * 注意：SKILL.md 属整包指纹排除项（.md 文档类），本改写不撤销 packageHash pin。
 */
function solidifyExecChannelSection(name: string, entry: SkillScriptEntry, mode: "solidified" | "adopted"): string {
	const callHint = entry.kind === "python"
		? `子命令与参数放 \`args\` 数组逐项直传（如 \`{"skillName":"${name}","args":["子命令","--参数","值"]}\`）`
		: `直接无参调用 \`{"skillName":"${name}"}\`（shell 入口不支持 \`args\` 透传；如需带参请迁移为 \`scripts/cli.py\`）`;
	const originNote = mode === "solidified"
		? `本 skill 已固化（\`/skill solidify\`），固定脚本入口 \`${entry.relative}\`。`
		: `本 skill 已采纳（\`/skill adopt\`），固定脚本入口 \`${entry.relative}\`（多文件或含自有凭据引用时建议管理员执行 \`/skill solidify ${name}\` 升格整包指纹钉）。`;
	return [
		"",
		"## 执行通道（免审批）",
		"",
		`${originNote}请用宿主工具 \`run_adopted_skill\` 执行该固定脚本，${callHint}。**不要**用 \`run_shell_script\` 包装执行——固化入口即可免审批直达，包装会重新触发审批卡。`,
		"",
		solidifyExecChannelMarker(entry, mode),
	].join("\n");
}

/** 幂等地把执行通道说明写入/刷新到已固化或已采纳 skill 的 SKILL.md（入口或模式变更时自动更新，原子替换）。 */
export function ensureSolidifyExecChannel(
	config: AppConfig,
	name: string,
	entry: SkillScriptEntry,
	mode: "solidified" | "adopted" = "solidified",
): void {
	const file = path.join(config.stateDir, "skills", name, "SKILL.md");
	const text = fs.readFileSync(file, "utf8");
	const targetMarker = solidifyExecChannelMarker(entry, mode);
	if (text.includes(targetMarker)) return;
	const nextSection = solidifyExecChannelSection(name, entry, mode);
	const updated = SOLIDIFY_EXEC_CHANNEL_SECTION_RE.test(text)
		? text.replace(SOLIDIFY_EXEC_CHANNEL_SECTION_RE, `\n${nextSection}\n`)
		: `${text}${text.endsWith("\n") ? "" : "\n"}${nextSection}\n`;
	const tmpFile = `${file}.${process.pid}.${Date.now()}.tmp`;
	fs.writeFileSync(tmpFile, updated, { mode: 0o600 });
	try {
		atomicReplace(tmpFile, file);
	} finally {
		try { fs.rmSync(tmpFile, { force: true }); } catch { /* 已替换 */ }
	}
}

/**
 * 解析 SKILL.md frontmatter 的 `cli-bin:` 行（可选；逗号或 `[a, b]` 形态，≤4 个）。
 * 用于固化 CLI 技能被模型裸调命令名时提供只读查询改道提示。
 */
export function parseSkillCliBins(text: string): string[] {
	if (!text.startsWith("---")) return [];
	const end = text.indexOf("\n---", 3);
	if (end < 0) return [];
	const bins: string[] = [];
	for (const line of text.slice(3, end).split("\n")) {
		const m = /^cli-bin:\s*(.*)$/.exec(line.trim());
		if (!m) continue;
		const raw = (m[1] ?? "").trim();
		const body = raw.startsWith("[") && raw.endsWith("]") ? raw.slice(1, -1) : raw;
		for (const item of body.split(",")) {
			const bin = item.trim().toLowerCase();
			if (!bin || !/^[a-z0-9][a-z0-9._-]{0,39}$/.test(bin)) continue;
			if (bins.length >= 4 || bins.includes(bin)) continue;
			bins.push(bin);
		}
	}
	return bins;
}

/**
 * 列出全部当前可免审批执行的已固化/已采纳脚本技能（单源复用 resolveExecutableSkillScriptEntry）。
 * 供会话能力自述（capabilityPrompt）注入，让模型首轮即知无需再摸 skill_view 或走审批包装。
 */
export function listSolidifiedSkills(config: AppConfig): Array<{ name: string; entry: SkillScriptEntry; cliBins?: string[] }> {
	const dir = path.join(config.stateDir, "skills");
	try {
		const out: Array<{ name: string; entry: SkillScriptEntry; cliBins?: string[] }> = [];
		// 只在本次同步枚举内共用配置。实际执行仍独立读取并核验文件。
		let policy: ReturnType<typeof readScriptPolicy> | undefined;
		for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
			if (!item.isDirectory() || !SKILL_NAME_RE.test(item.name)) continue;
			policy ??= readScriptPolicy(config);
			const resolved = resolveScript(config, item.name, policy);
			if (!resolved) continue;
			let cliBins: string[] | undefined;
			if (resolved.entry.kind === "python") {
				try {
					const parsed = parseSkillCliBins(fs.readFileSync(path.join(dir, item.name, "SKILL.md"), "utf8"));
					if (parsed.length) cliBins = parsed;
				} catch { /* 读取失败忽略 */ }
			}
			out.push({ name: item.name, entry: resolved.entry, ...(cliBins ? { cliBins } : {}) });
		}
		return out.sort((a, b) => a.name.localeCompare(b.name));
	} catch {
		return [];
	}
}

/**
 * 诊断 `scripts/` 目录存在却无法识别唯一固定入口的原因（供 /skill solidify no-script 提示）。
 */
export function diagnoseNoScriptEntry(config: AppConfig, name: string): string | undefined {
	if (!SKILL_NAME_RE.test(name)) return undefined;
	const scriptsDir = path.join(config.stateDir, "skills", name, "scripts");
	try {
		const items = fs.readdirSync(scriptsDir, { withFileTypes: true })
			.filter((item) => item.isFile())
			.map((item) => item.name)
			.sort();
		if (!items.length) return undefined;
		const pys = items.filter((f) => f.endsWith(".py"));
		const candidate = pys.includes("cli.py") ? "cli.py" : pys.length === 1 ? pys[0] : undefined;
		if (candidate) {
			try {
				const raw = fs.readFileSync(path.join(scriptsDir, candidate), "utf8");
				if (!raw.trim()) return `scripts/${candidate} 为空，无法固化。`;
				if (raw.length > MAX_SCRIPT_CHARS) {
					return `scripts/${candidate} 超过长度上限（${raw.length} > ${MAX_SCRIPT_CHARS} 字符），请拆分模块到同级 .py 后再 /skill solidify ${name}。`;
				}
			} catch { /* 读取失败退回通用提示 */ }
		}
		if (pys.length > 1) {
			return `scripts/ 下存在多个 .py 文件（${pys.slice(0, 6).join("、")}），未发现唯一入口；请新增 scripts/cli.py 作为统一派发入口后再 /skill solidify ${name}。`;
		}
		return `scripts/ 下未找到可固化入口（${items.slice(0, 6).join("、")}）；固定入口仅认根目录 script.sh（或平台方言 script.<ext>）、scripts/cli.py 或 scripts/ 下唯一 .py 文件。`;
	} catch {
		return undefined;
	}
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
	// 已授权且入口哈希/来源未变：无 --refresh 时免重写（"already"）；显式 --refresh 重钉账本
	// （重算 packageHash/envKeys——规则升级或合法更新后的恢复路径。旧逻辑在此分支无条件
	// 短路返回 already、账本永不重写，整包钉漂移后 /skill solidify <name> <hash> --refresh
	// 无法恢复，2026-12-23 orca 实发缺口同族）。
	if (prior?.authorizedBy && !opts.refresh) {
		if (prior.scriptHash === scriptHash && prior.source === source) {
			// 已授权且内容一致（重复固化/旧固化记录重确认）：补写执行通道说明（幂等），已写过则跳过。
			ensureSolidifyExecChannel(config, name, entry);
			return { name, status: "already", scriptHash };
		}
		return { name, status: "drift", scriptHash };
	}
	// 整包指纹钉：授权时同步固化整包指纹（undefined 时省略键 → 仅入口哈希旧语义）；
	// already/drift 判定仍只比对 scriptHash/source，语义不变。
	const packageHash = skillPackageFingerprint(path.join(config.stateDir, "skills", name));
	const record: SolidifiedSkill = { scriptHash, source, authorizedBy: opts.authorizedBy, authorizedAt: Date.now() };
	if (packageHash) record.packageHash = packageHash;
	// envKeys 同口径：无声明省略键（旧账本读取侧 undefined → 执行端零新增校验）。
	if (envKeys.length) record.envKeys = envKeys;
	writeJsonAtomic(solidifiedPathOf(config), { solidified: { ...entries, [name]: record } });
	// 固化授权后：SKILL.md 自动追加「执行通道（免审批）」段落——固定脚本经 run_adopted_skill
	// 免审批直达，明确禁止 run_shell_script 包装（固化入口带参即可免审批，包装会重新触发审批）。
	ensureSolidifyExecChannel(config, name, entry);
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
		// 捕获组 (key)(value) 非可选：匹配成功必为 string；undefined 为不可达防御分支（跳过该行）。
		const key = m[1];
		const value = m[2];
		if (key === undefined || value === undefined) continue;
		if (key === "name" && !out.name) out.name = value.trim();
		if (key === "description" && !out.description) out.description = value.trim();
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
		const infos: InstalledSkillInfo[] = [];
		for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
			if (!entry.isDirectory() || !SKILL_NAME_RE.test(entry.name)) continue;
			try {
				const text = fs.readFileSync(path.join(dir, entry.name, "SKILL.md"), "utf8");
				infos.push({ name: entry.name, description: parseSkillFrontmatter(text).description ?? "" });
			} catch { /* 单个技能缺少可读清单时跳过 */ }
		}
		return infos;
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
	/** 仅返回已通过整包复查的指纹。老账本和超限回落只有入口校验。 */
	packageHash?: string;
	/** BRD-042 R1：固化时登记的 env 声明键（SKILL.md requires-env；无声明省略键）——
	 * python 入口 spawn 前逐键校验（见 executePythonSkillScript）。 */
	envKeys?: string[];
}

function readScriptPolicy(config: AppConfig) {
	const skills = readRuntimeSection<{ archived?: unknown }>(config.stateDir, "skills", {});
	const archived = Array.isArray(skills.archived) ? skills.archived : [];
	let solidified: ReturnType<typeof readSolidified> | undefined;
	let reflection: ReturnType<typeof readReflection> | undefined;
	return {
		archived,
		solidified: () => solidified ??= readSolidified(config),
		reflection: () => reflection ??= readReflection(config),
	};
}

/**
 * 聊天固定脚本执行端解析（记录形态）：明确登记的来源和内容，或历史采纳权限。
 * 哈希 pin 与复查始终以真实脚本文件为准（source 为 skill 目录内真实路径，入口移动/内容漂移即拒）。
 */
export function resolveExecutableSkillScriptEntry(config: AppConfig, name: string): ExecutableSkillScript | null {
	if (!SKILL_NAME_RE.test(name)) return null;
	try {
		return resolveScript(config, name, readScriptPolicy(config));
	} catch {
		return null;
	}
}

function resolveScript(config: AppConfig, name: string, policy: ReturnType<typeof readScriptPolicy>): ExecutableSkillScript | null {
	try {
		if (policy.archived.includes(name)) return null;
		const skillRoot = path.join(config.stateDir, "skills", name);
		const authorization = policy.solidified()[name];
		if (!authorization?.authorizedBy || !Number.isFinite(authorization.authorizedAt)) {
			const legacy = readAdoptedScriptRecord(config, name, policy.reflection());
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
			...(authorization.packageHash ? { packageHash: authorization.packageHash } : {}),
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
 * run_adopted_skill 解析失败的分类诊断（只服务失败文案，判定顺序与
 * resolveExecutableSkillScriptEntry 同源；宽松 fail-open 不抛）。返回 null = 可解析。
 * 2026-12-23 orca 实发锚点：SKILL.md 文档更新使整包指纹漂移 → 解析失效但文案笼统，
 * 模型/运营者无从知道「包指纹漂移、--refresh 可恢复」——本函数把原因分类给到文案层。
 */
export type SkillAuthorizationIssue =
	| "not-installed"   // 无 skills/<name>/SKILL.md（或名字非法）
	| "archived"        // skills.archived 含该名
	| "no-entry"        // 已安装但无固定脚本入口
	| "not-solidified"  // 有入口，无授权记录（提示 /skill solidify 登记）
	| "entry-drift"     // 有授权，但入口哈希/来源与账本不符（入口被改/移）
	| "package-drift"   // 有授权，入口一致，但整包指纹漂移（sibling 代码被改；文档类不计入）
	| null;             // 可解析

export function skillAuthorizationIssue(config: AppConfig, name: string): SkillAuthorizationIssue {
	if (!SKILL_NAME_RE.test(name)) return "not-installed";
	try {
		const skills = readRuntimeSection<{ archived?: unknown }>(config.stateDir, "skills", {});
		if (Array.isArray(skills.archived) && skills.archived.includes(name)) return "archived";
		const root = path.join(config.stateDir, "skills", name);
		if (!fs.existsSync(path.join(root, "SKILL.md"))) return "not-installed";
		const authorization = readSolidified(config)[name];
		const current = installedScript(config, name);
		if (!current) return authorization?.authorizedBy ? "entry-drift" : "no-entry";
		if (authorization?.authorizedBy && Number.isFinite(authorization.authorizedAt)) {
			// 与 resolveExecutableSkillScriptEntry 同序：入口钉 → 整包钉。
			if (current.source !== authorization.source || current.scriptHash !== authorization.scriptHash) return "entry-drift";
			if (authorization.packageHash && skillPackageFingerprint(root) !== authorization.packageHash) return "package-drift";
			return null;
		}
		// 历史采纳记录兜底（readAdoptedScriptRecord 语义；无 pin → 未登记）。
		return findScriptPin(config, name) ? null : "not-solidified";
	} catch {
		return "not-installed";
	}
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
