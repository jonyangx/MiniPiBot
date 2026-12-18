import { readableError } from "../infra/error-message.ts";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { AppConfig } from "../config/config.ts";
import { ICON } from "./ui.ts";
import { log } from "../infra/logger.ts";
import { solidifyInstalledSkill } from "./skill-reflection.ts";

const execFileP = promisify(execFile);

/** 与 skill-reflection 同款名字约束：拒路径穿越/特殊字符。 */
const SKILL_NAME_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
/** 单文件上限：SKILL.md 是提示材料（进系统提示），拒绝异常大文件。 */
const MAX_SKILL_FILE_BYTES = 512 * 1024;
/** 单 skill 总字节上限。 */
const MAX_SKILL_TOTAL_BYTES = 2 * 1024 * 1024;
const GIT_TIMEOUT_MS = 60_000;

/** 解析 SKILL.md frontmatter 的 name/description（宽松：仅取 yaml 头两个标量字段）。 */
function parseFrontmatter(text: string): { name?: string; description?: string } {
	if (!text.startsWith("---")) return {};
	const end = text.indexOf("\n---", 3);
	if (end < 0) return {};
	const head = text.slice(3, end);
	const out: { name?: string; description?: string } = {};
	for (const line of head.split("\n")) {
		const m = /^([\w-]+):\s*(.*)$/.exec(line.trim());
		if (!m) continue;
		if (m[1] === "name" && !out.name) out.name = m[2].trim();
		if (m[1] === "description" && !out.description) out.description = m[2].trim();
	}
	return out;
}

/** 在源目录中定位 SKILL.md：根目录优先，否则唯一子目录；多候选/无候选报错。 */
async function locateSkillRoot(source: string): Promise<{ root: string; frontmatter: { name?: string; description?: string } } | null> {
	const tryDir = async (dir: string) => {
		try {
			const text = await fsp.readFile(path.join(dir, "SKILL.md"), "utf8");
			return { dir, frontmatter: parseFrontmatter(text) };
		} catch { return null; }
	};
	const direct = await tryDir(source);
	if (direct) return { root: direct.dir, frontmatter: direct.frontmatter };
	const entries = await fsp.readdir(source, { withFileTypes: true }).catch(() => []);
	const candidates: Array<{ dir: string; frontmatter: { name?: string; description?: string } }> = [];
	for (const entry of entries) {
		if (!entry.isDirectory() || entry.name === ".git") continue;
		const hit = await tryDir(path.join(source, entry.name));
		if (hit) candidates.push(hit);
	}
	if (candidates.length === 1) return { root: candidates[0]!.dir, frontmatter: candidates[0]!.frontmatter };
	return null;
}

/** 复制 skill 文件到目标目录（0700/0600、跳过 .git、SHA-256 指纹、大小上限）。 */
async function copySkillFiles(source: string, target: string): Promise<Array<{ name: string; sha256: string; bytes: number }>> {
	await fsp.mkdir(target, { recursive: true, mode: 0o700 });
	const copied: Array<{ name: string; sha256: string; bytes: number }> = [];
	let total = 0;
	const walk = async (dir: string, rel: string): Promise<void> => {
		for (const entry of await fsp.readdir(dir, { withFileTypes: true })) {
			if (entry.name === ".git") continue;
			const from = path.join(dir, entry.name);
			const to = path.join(target, rel, entry.name);
			if (entry.isDirectory()) {
				await fsp.mkdir(to, { recursive: true, mode: 0o700 });
				await walk(from, path.join(rel, entry.name));
				continue;
			}
			if (!entry.isFile()) continue;
			if (entry.name === ".gitignore" || entry.name === ".DS_Store") continue;
			const buffer = await fsp.readFile(from);
			if (buffer.length > MAX_SKILL_FILE_BYTES) throw new Error(`文件 ${entry.name} 超过 ${MAX_SKILL_FILE_BYTES / 1024} KB 上限。`);
			total += buffer.length;
			if (total > MAX_SKILL_TOTAL_BYTES) throw new Error(`skill 总大小超过 ${MAX_SKILL_TOTAL_BYTES / 1024 / 1024} MB 上限。`);
			await fsp.writeFile(to, buffer, { mode: 0o600, flag: "wx" });
			copied.push({ name: path.join(rel, entry.name), sha256: createHash("sha256").update(buffer).digest("hex").slice(0, 8), bytes: buffer.length });
		}
	};
	await walk(source, "");
	return copied;
}

/**
 * 安装外部 skill（用户明示安装，宿主固定动作——无执行面）。
 *
 * 来源：本地目录 / https:// 或 git@ 的 git URL。
 * 目标：`<stateDir>/skills/<name>/`（MiniPiBot 唯一技能发现路径——装别处 SDK 读不到）。
 *
 * 安全模型（对齐 Hermes 安装报告；与既有边界一致）：
 * - 安装 = 文件复制：run_adopted_skill 的 script.sh 免审批执行只对「反思采纳」
 *   （skill-proposals.json 记录）生效，外部安装的 skill 无脚本执行路径；
 * - git clone 不执行远程内容（hooks 只在本地操作时跑）；跳过 .git 与 .gitignore；
 * - SKILL.md 是提示材料（进新会话系统提示）——用户明示安装即审阅责任（同采纳信任模型），
 *   报告列出全部文件 + SHA-256 指纹与 frontmatter 身份供核对；
 * - 同名冲突 fail-closed：已存在即拒绝（提示先手动处理），绝不覆盖。
 */
export async function installSkill(config: AppConfig, source: string): Promise<string> {
	const input = source.trim();
	if (!input) return `${ICON.warn} 用法：/skill install <本地目录 | git URL>`;
	const skillsRoot = path.join(config.stateDir, "skills");
	let workDir: string | undefined;
	let cleanup: string | undefined;
	let target: string | undefined;
	try {
		// 1) 解析来源
		if (/^(?:https?|git|ssh|file):\/\//.test(input) || input.startsWith("git@")) {
			workDir = await fsp.mkdtemp(path.join(os.tmpdir(), "mpb-skill-"));
			cleanup = workDir;
			log.info("[skill-install] cloning", { url: input.slice(0, 120) });
			await execFileP("git", ["clone", "--depth", "1", "--single-branch", input, workDir], {
				timeout: GIT_TIMEOUT_MS, killSignal: "SIGKILL", maxBuffer: 4 * 1024 * 1024, windowsHide: true,
			});
		} else {
			const resolved = path.resolve(input);
			const stat = await fsp.stat(resolved).catch(() => null);
			if (!stat?.isDirectory()) return `${ICON.warn} 来源不存在或不是目录：${resolved}`;
			if (stat.isSymbolicLink?.()) return `${ICON.warn} 不接受符号链接来源。`;
			workDir = await fsp.realpath(resolved);
		}
		// 2) 定位 + 校验 SKILL.md
		const located = await locateSkillRoot(workDir);
		if (!located) return `${ICON.warn} 未找到 SKILL.md（检查来源根目录或唯一子目录）。MiniPiBot 只接受带 SKILL.md 的 skill 目录。`;
		const name = (located.frontmatter.name ?? path.basename(located.root)).trim().toLowerCase();
		if (!SKILL_NAME_RE.test(name)) return `${ICON.warn} skill 名不合法（应为小写 kebab-case，仅 a-z0-9-，≤40 字符）：${name}`;
		// 3) 冲突检查（fail-closed，绝不覆盖）
		target = path.join(skillsRoot, name);
		if (fs.existsSync(target)) {
			return `${ICON.warn} skill「${name}」已存在于 skills/${name}/——不覆盖。如需重装请先手动删除该目录（或确认是否要与反思采纳的同名 skill 区分名字）。`;
		}
		// 4) 复制（0700/0600、指纹）
		const files = await copySkillFiles(located.root, target);
		const skipped = files.length === 0;
		if (skipped) {
			await fsp.rm(target, { recursive: true, force: true });
			return `${ICON.warn} 源目录没有可安装的文件。`;
		}
		log.info("[skill-install] installed", { name, files: files.length });
		// 5) 自动固化：带固定脚本的已安装 skill 直接登记哈希 pin（免审批执行的信任依据，内容漂移即拒）。
		const solid = solidifyInstalledSkill(config, name);
		// 6) Hermes 式安装报告
		const lines = [
			`${ICON.ok} 装好了，已校验可用。`,
			"",
			`${ICON.location} 位置：skills/${name}/（<stateDir>/skills/ 是 MiniPiBot 的唯一技能发现路径——装别处 SDK 读不到）`,
			`${ICON.source} 来源：${input}`,
			`${ICON.identity} 身份：${located.frontmatter.description ? `${name} — ${located.frontmatter.description.slice(0, 80)}` : name}`,
			`${ICON.list} 文件（${files.length} 个）：`,
			...files.map((f) => `- ${f.name.replaceAll(path.sep, "/")}（SHA-256 ${f.sha256}…，${f.bytes} B）`),
		];
		const existing = (await fsp.readdir(skillsRoot, { withFileTypes: true })).filter((e) => e.isDirectory()).map((e) => e.name).filter((n) => n !== name);
		lines.push("", `${ICON.gear} 冲突检查：无同名副本${existing.length ? `（其余已装 skills：${existing.join("、")}）` : ""}。`);
		lines.push("", `${ICON.retry} 会话生效：新会话自动加载（发 /new 立即生效）。当前会话的技能清单是启动时注入的快照，不含新 skill——安装后建议 /new 开新会话再使用。`);
		if (solid.status === "solidified" || solid.status === "already") {
			lines.push("", `${ICON.ok} 已自动固化固定脚本（SHA-256 哈希 pin 登记，内容漂移即拒）——该 skill 的脚本可免审批直接执行（敏感/硬拒扫描仍生效）。`);
		} else if (solid.status === "drift") {
			lines.push("", `${ICON.warn} 固定脚本与已登记哈希不一致（内容漂移）——本次不自动覆盖；确认改动可信后用 /skill solidify ${name} --refresh 显式刷新。`);
		} else if (solid.status === "no-script") {
			lines.push("", `${ICON.warn} 提示：SKILL.md 内容会进入后续会话的系统提示；它没有固定脚本执行面（免审批脚本执行需固化/采纳的固定脚本），请自行确认来源可信。`);
		}
		return lines.join("\n");
	} catch (error) {
		const message = readableError(error).slice(0, 300);
		log.warn("[skill-install] failed:", message);
		// fail-closed：失败不留半装目录（文件/大小超限可能复制到一半）。
		if (target) await fsp.rm(target, { recursive: true, force: true }).catch(() => {});
		return `${ICON.warn} 安装失败：${message}`;
	} finally {
		if (cleanup) await fsp.rm(cleanup, { recursive: true, force: true }).catch(() => {});
	}
}
