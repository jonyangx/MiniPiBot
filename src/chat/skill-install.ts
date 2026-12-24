import { readableError } from "../infra/error-message.ts";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { AppConfig } from "../config/config.ts";
import { safeOpenAsyncNoFollow } from "../infra/platform.ts";
import { ICON } from "./ui.ts";
import { log } from "../infra/logger.ts";
import { parseSkillFrontmatter, resolveSkillScriptEntry } from "./skill-reflection.ts";

const execFileP = promisify(execFile);
const SKILL_NAME_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
const MAX_SKILL_FILE_BYTES = 512 * 1024;
const MAX_SKILL_TOTAL_BYTES = 2 * 1024 * 1024;
const MAX_SKILL_ENTRIES = 512;
const GIT_TIMEOUT_MS = 60_000;
const SENSITIVE_SKILL_PATTERNS = [".env", ".pem", "id_rsa", "auth.json", "credential", "shadow"];

export function isSensitiveSkillPath(relative: string): boolean {
	const lowered = relative.toLowerCase();
	return SENSITIVE_SKILL_PATTERNS.some((pattern) => lowered.includes(pattern));
}

export interface SkillPackage {
	name: string;
	description?: string;
	fingerprint: string;
	files: ReadonlyMap<string, { content: Buffer; hash: string }>;
}

async function locateSkillRoot(source: string): Promise<string | undefined> {
	const hasSkill = async (dir: string) => (await fsp.lstat(path.join(dir, "SKILL.md")).catch(() => null))?.isFile() ?? false;
	if (await hasSkill(source)) return source;
	const candidates: string[] = [];
	for (const entry of await fsp.readdir(source, { withFileTypes: true })) {
		if (!entry.isDirectory() || entry.name === ".git") continue;
		const child = path.join(source, entry.name);
		if (await hasSkill(child)) candidates.push(child);
	}
	return candidates.length === 1 ? candidates[0] : undefined;
}

/** 捕获实际安装的字节，预览与安装统一使用相同的文件边界和包摘要。 */
export async function readSkillPackage(source: string): Promise<SkillPackage> {
	if (!(await fsp.lstat(source)).isDirectory()) throw new Error("Skill 来源必须是实际目录。");
	const root = await fsp.realpath(source);
	const files = new Map<string, { content: Buffer; hash: string }>();
	let total = 0;
	let entries = 0;
	const walk = async (directory: string, relative: string): Promise<void> => {
		for (const entry of await fsp.readdir(directory, { withFileTypes: true })) {
			if (++entries > MAX_SKILL_ENTRIES) throw new Error("Skill 包文件数超出上限。");
			if (entry.name === ".git" || entry.name === ".gitignore" || entry.name === ".DS_Store") continue;
			const file = path.join(directory, entry.name);
			const name = relative ? relative + "/" + entry.name : entry.name;
			if (isSensitiveSkillPath(name)) continue;
			if (!entry.isFile() && !entry.isDirectory()) continue;
			const real = await fsp.realpath(file);
			if (real !== file || !real.startsWith(root + path.sep)) throw new Error("Skill 包路径已变化。");
			if (entry.isDirectory()) {
				await walk(real, name);
				continue;
			}
			const handle = await safeOpenAsyncNoFollow(real, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
			try {
				const stat = await handle.stat();
				const limit = Math.min(MAX_SKILL_FILE_BYTES, MAX_SKILL_TOTAL_BYTES - total);
				if (!stat.isFile() || stat.size > limit) throw new Error(`文件 ${name} 或 Skill 包大小超过上限。`);
				const buffer = Buffer.allocUnsafe(stat.size + 1);
				let bytes = 0;
				while (bytes < buffer.length) {
					const { bytesRead } = await handle.read(buffer, bytes, buffer.length - bytes, bytes);
					if (!bytesRead) break;
					bytes += bytesRead;
				}
				if (bytes !== stat.size) throw new Error(`文件 ${name} 在捕获期间发生变化。`);
				const content = buffer.subarray(0, bytes);
				total += bytes;
				files.set(name, { content, hash: createHash("sha256").update(content).digest("hex") });
			} finally {
				await handle.close();
			}
		}
	};
	await walk(root, "");
	const skill = files.get("SKILL.md");
	if (!skill) throw new Error("未找到 SKILL.md。");
	const frontmatter = parseSkillFrontmatter(skill.content.toString("utf8"));
	const name = (frontmatter.name ?? path.basename(root)).trim().toLowerCase();
	if (!SKILL_NAME_RE.test(name)) throw new Error("Skill 名不合法，应为小写 kebab-case，最多 40 字符。");
	const manifest = [...files.keys()].sort().map((file) => [file, files.get(file)!.hash]);
	const fingerprint = createHash("sha256").update(JSON.stringify(manifest)).digest("hex");
	return { name, description: frontmatter.description, fingerprint, files };
}

/** 一次发布已捕获的包，失败时只清理本次暂存目录。 */
export async function installSkillPackage(config: AppConfig, skill: SkillPackage, source: string, authorize?: () => boolean): Promise<string> {
	const skillsRoot = path.join(config.stateDir, "skills");
	const target = path.join(skillsRoot, skill.name);
	await fsp.mkdir(skillsRoot, { recursive: true, mode: 0o700 });
	// 暂存目录收敛到 <stateDir>/tmp/skill-install-XXXX（与 skills/ 同文件系统，rename 原子性不变）。
	// 进程在暂存与 rename 之间被杀时残留物留在 tmp/ 下随 tmp-cleanup 过期回收，
	// 不再以 .install-* 伪 skill 目录的形式散落在 skills/ 根（会被技能扫描误认）。
	const stageBase = path.join(config.stateDir, "tmp", "skill-install-");
	await fsp.mkdir(path.dirname(stageBase), { recursive: true, mode: 0o700 });
	const staged = await fsp.mkdtemp(stageBase);
	try {
		for (const [name, { content }] of skill.files) {
			const file = path.join(staged, name);
			await fsp.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
			await fsp.writeFile(file, content, { mode: 0o600, flag: "wx" });
		}
		try {
			fs.lstatSync(target);
			throw new Error(`skill「${skill.name}」已存在于 skills/${skill.name}/，请先处理同名目录（安装不覆盖）。`);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
		if (authorize?.() === false) throw new Error("安装来源或会话授权已变化。");
		fs.renameSync(staged, target);
	} finally {
		await fsp.rm(staged, { recursive: true, force: true }).catch(() => {});
	}

	const { name, description, fingerprint, files } = skill;
	log.info("[skill-install] installed", { name, files: files.size });
	// 固定脚本入口判定与固化/执行链同源（resolveSkillScriptEntry 单点）：
	// 根目录约定入口（script.<ext>/script.sh）优先，scripts/cli.py（或 scripts/ 下唯一 .py）兜底。
	const entry = resolveSkillScriptEntry(
		(relative) => files.has(relative),
		() => [...files.keys()]
			.map((file) => /^scripts\/([^/]+)$/.exec(file)?.[1] ?? "")
			.filter((base) => base.endsWith(".py")),
	);
	const hasScript = entry !== undefined;
	// 2026-12-22 orca 实发：SKILL.md 指引模型「运行本 skill 目录下的 scripts/orca-help」——该脚本不在
	// 固定入口约定内（只认根 script.<ext>/script.sh → scripts/cli.py → scripts/ 唯一 .py），聊天内无
	// 免审批通道，模型照做即弹审批卡白耗多轮，装时无人提醒。装时即警：SKILL.md 引用了包内存在、但非
	// 固定入口的 scripts/ 路径 → 报告出警告（引用的路径不在包内则不警，文档笔误不算断头路）。
	const skillMd = files.get("SKILL.md")?.content.toString("utf8") ?? "";
	const strayScriptRefs = [...new Set(skillMd.match(/scripts\/[A-Za-z0-9._-]+/g) ?? [])].filter(
		(ref) => files.has(ref) && ref !== entry?.relative,
	);
	return [
		`${ICON.ok} 装好了，已校验可用。`,
		`${ICON.location} 位置：skills/${name}/`,
		`${ICON.source} 来源：${source}`,
		`${ICON.identity} 身份：${description ? `${name} — ${description.slice(0, 80)}` : name}`,
		`包 SHA-256 ${fingerprint}`,
		`${ICON.list} 文件（${files.size} 个）：`,
		...[...files].map(([file, { content, hash }]) => `- ${file}（SHA-256 ${hash.slice(0, 8)}…，${content.length} B）`),
		`${ICON.gear} 冲突检查：无同名副本。`,
		`${ICON.retry} 会话生效：新会话自动加载（发 /new 立即生效）。`,
		...(hasScript ? [`固定脚本等待授权。发送 /skill solidify ${name} 查看脚本与授权指纹。`] : []),
		...strayScriptRefs.map(
			(ref) =>
				`${ICON.warn} SKILL.md 引用 ${ref}——非固定入口：聊天内执行会走审批（终端工具口径），模型请勿在聊天内尝试运行。`,
		),
	].join("\n");
}

export async function installSkill(config: AppConfig, source: string): Promise<string> {
	const input = source.trim();
	if (!input) return `${ICON.warn} 用法：/skill install <本地目录 | git URL>`;
	let checkout: string | undefined;
	try {
		if (/^(?:https?|git|ssh|file):\/\//.test(input) || input.startsWith("git@")) {
			checkout = await fsp.mkdtemp(path.join(os.tmpdir(), "mpb-skill-"));
			await execFileP("git", ["clone", "--depth", "1", "--single-branch", "--", input, checkout], {
				timeout: GIT_TIMEOUT_MS, killSignal: "SIGKILL", maxBuffer: 4 * 1024 * 1024, windowsHide: true,
			});
		}
		const sourceRoot = checkout ?? path.resolve(input);
		const stat = await fsp.lstat(sourceRoot).catch(() => null);
		if (stat?.isSymbolicLink()) throw new Error("不接受符号链接来源。");
		if (!stat?.isDirectory()) throw new Error("来源不存在或不是目录。");
		const root = await locateSkillRoot(sourceRoot);
		if (!root) throw new Error("未找到 SKILL.md（检查来源根目录或唯一子目录）。");
		return await installSkillPackage(config, await readSkillPackage(root), input);
	} catch (error) {
		const message = readableError(error).slice(0, 300);
		log.warn("[skill-install] failed:", message);
		return `${ICON.warn} 安装失败：${message}`;
	} finally {
		if (checkout) await fsp.rm(checkout, { recursive: true, force: true }).catch(() => {});
	}
}
