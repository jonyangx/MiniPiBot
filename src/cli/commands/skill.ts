/**
 * BRD-016 R6.1：skill 本机运维——list/install/show/remove/versions/rollback。
 * 复用 chat/skill-install.ts（安装全护栏）、chat/skill-versions.ts（版本库）、
 * chat/skill-reflection.ts（采纳状态与哈希）。remove 为破坏性操作（R8.2 --yes）。
 */
import fs from "node:fs";
import path from "node:path";
import { EXIT, confirmDestructive, type CliCommand, type CliContext } from "../framework.ts";
import { Out } from "../output.ts";
import type { AppConfig } from "../../config/config.ts";
import {
	diagnoseNoScriptEntry,
	hasInstalledScriptEntry,
	readAdoptedScript,
	resolveExecutableSkillScriptEntry,
	skillAuthorizationIssue,
	solidifyInstalledSkill,
	stripFrontmatter,
} from "../../chat/skill-reflection.ts";
import { scriptFileExt } from "../../infra/platform.ts";

/** 与 skill-install.ts 同口径（该常量未导出；此处复制定义并测试钉住一致性）。 */
const SKILL_NAME_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;

/** 平台化固定脚本文件名（win32 = script.cmd / script.ps1；POSIX = script.sh）。 */
const scriptFileName = (): string => `script.${scriptFileExt()}`;

const SKILL_DIR = (config: AppConfig): string => path.join(config.stateDir, "skills");

function skillTrustStatus(config: AppConfig, name: string): { status: string; solidified: boolean; adopted: boolean; hasScript: boolean; issue: string | null } {
	const executable = resolveExecutableSkillScriptEntry(config, name);
	const issue = executable ? null : skillAuthorizationIssue(config, name);
	const adopted = readAdoptedScript(config, name) !== null;
	const hasScript = hasInstalledScriptEntry(config, name);
	if (executable?.authorization === "solidified") {
		return { status: `已固化（${executable.entry.relative}，免审批）`, solidified: true, adopted: true, hasScript: true, issue: null };
	}
	if (adopted) {
		return { status: "已采纳脚本（legacy）", solidified: false, adopted: true, hasScript: true, issue: null };
	}
	if (issue === "package-drift") {
		return { status: "整包指纹漂移（需 solidify --refresh）", solidified: false, adopted: false, hasScript: true, issue };
	}
	if (issue === "entry-drift") {
		return { status: "入口哈希漂移（需重新 solidify）", solidified: false, adopted: false, hasScript: true, issue };
	}
	if (issue === "archived") {
		return { status: "已归档", solidified: false, adopted: false, hasScript, issue };
	}
	if (hasScript) {
		return { status: `有未固化固定脚本（可 minipibot skill solidify ${name}）`, solidified: false, adopted: false, hasScript: true, issue };
	}
	return { status: "prompt skill", solidified: false, adopted: false, hasScript: false, issue };
}

function listSkillDirs(config: AppConfig): Array<{ name: string; adopted: boolean; solidified: boolean; hasScript: boolean; issue: string | null; status: string }> {
	const root = SKILL_DIR(config);
	let entries: string[] = [];
	try { entries = fs.readdirSync(root); } catch { return []; }
	return entries.filter((name) => fs.statSync(path.join(root, name)).isDirectory()).map((name) => ({
		name,
		...skillTrustStatus(config, name),
	}));
}

function skillBody(config: AppConfig, name: string): string | null {
	try {
		const raw = fs.readFileSync(path.join(SKILL_DIR(config), name, "SKILL.md"), "utf8");
		return stripFrontmatter(raw).trim() || null;
	} catch { return null; }
}

async function runSkill(ctx: CliContext): Promise<number> {
	const out = new Out(ctx.io, ctx.flags);
	const [verb, name, ...rest] = ctx.args;
	const config = ctx.config;
	try {
		if (!verb || verb === "list") {
			const items = listSkillDirs(config);
			const rows = items.map((s): [string, string] => [s.name, s.status]);
			return out.json(items, rows.length ? `skills/（唯一挂载点 <stateDir>/skills/）:\n${rows.map(([a, b]) => `  ${a.padEnd(24)}${b}`).join("\n")}` : "（无已安装 skill）");
		}
		if (verb === "solidify") {
			const refresh = rest.includes("--refresh");
			const hashes = rest.filter((item) => item !== "--refresh");
			if (!name || !SKILL_NAME_RE.test(name) || hashes.length > 1 || (hashes[0] && !/^[a-f0-9]{64}$/.test(hashes[0]))) {
				throw new Error("用法: minipibot skill solidify <name> [<SHA-256>] [--refresh]");
			}
			const outcome = solidifyInstalledSkill(config, name, {
				refresh,
				expectedHash: hashes[0],
				authorizedBy: hashes[0] ? "cli:operator" : undefined,
			});
			if (outcome.status === "missing") throw new Error(`未找到 skill「${name}」的 SKILL.md`);
			if (outcome.status === "no-script") {
				const detail = diagnoseNoScriptEntry(config, name);
				return out.json(outcome, `skill「${name}」没有可固化的固定脚本。${detail ? `\n${detail}` : ""}`);
			}
			if (outcome.status === "preview") {
				const envLine = outcome.envKeys?.length
					? `\n声明所需 env：${outcome.envKeys.map((k) => `${k}（${process.env[k] !== undefined ? "已配置" : "未配置"}）`).join("、")}`
					: "";
				return out.json(outcome, [
					`固定脚本「${name}」（入口：${outcome.entry?.relative ?? scriptFileName()}）`,
					`SHA-256: ${outcome.scriptHash}${envLine}`,
					`确认授权: minipibot skill solidify ${name} ${outcome.scriptHash}`,
					`重钉授权: minipibot skill solidify ${name} ${outcome.scriptHash} --refresh`,
				].join("\n"));
			}
			if (outcome.status === "drift") {
				return out.error(`脚本内容或已有授权发生变化（当前 SHA-256: ${outcome.scriptHash}），请先预览后确认。`, EXIT.error);
			}
			if (outcome.status === "already") {
				return out.json(outcome, `skill「${name}」的固定脚本已授权且哈希一致（聊天会话发 /new 或等待回收生效）。`);
			}
			return out.json(outcome, `已授权 skill「${name}」的固定脚本，SHA-256 ${outcome.scriptHash}（聊天会话发 /new 立即生效）。`);
		}
		if (verb === "install") {
			const source = rest.join(" ").trim() || name;
			if (!source) throw new Error("用法: minipibot skill install <本地目录 | git URL>");
			const { installSkill } = await import("../../chat/skill-install.ts");
			const report = await installSkill(config, source);
			return out.json({ report }, report);
		}
		if (verb === "show") {
			if (!name || !SKILL_NAME_RE.test(name)) throw new Error("用法: minipibot skill show <name>");
			const body = skillBody(config, name);
			if (body === null) throw new Error(`skill ${name} 不存在（minipibot skill list 查看）`);
			const trust = skillTrustStatus(config, name);
			const executable = resolveExecutableSkillScriptEntry(config, name);
			const scriptText = executable?.script ?? readAdoptedScript(config, name);
			// 每个脚本只切一次行（旧实现每处 split 两次：一次取前 20 行、一次只为数总行数）。
			const previewOf = (text: string): string => {
				const lines = text.split("\n");
				return `${lines.slice(0, 20).join("\n")}${lines.length > 20 ? "\n…" : ""}`;
			};
			const scriptNote = executable?.authorization === "solidified"
				? `固化脚本（${executable.entry.relative}，哈希校验通过，${Buffer.byteLength(executable.script)} 字节）：\n${previewOf(executable.script)}`
				: scriptText === null
					? `（${trust.status}）`
					: `采纳脚本（legacy，哈希校验通过，${Buffer.byteLength(scriptText)} 字节）：\n${previewOf(scriptText)}`;
			return out.json({ name, body, scriptAdopted: trust.adopted, solidified: trust.solidified, issue: trust.issue, status: trust.status }, `【${name}】 · ${trust.status}\n\n${body}\n\n${scriptNote}`);
		}
		if (verb === "remove") {
			if (!name || !SKILL_NAME_RE.test(name)) throw new Error("用法: minipibot skill remove <name>");
			const dir = path.join(SKILL_DIR(config), name);
			if (!fs.existsSync(dir)) throw new Error(`skill ${name} 不存在`);
			if (!await confirmDestructive(ctx, `删除 skill ${name}（目录 ${dir}）`)) return EXIT.usage;
			fs.rmSync(dir, { recursive: true, force: true });
			return out.json({ removed: name }, `已删除 skill ${name}（运行中会话的技能清单是启动快照——建议 minipibot restart 或等会话闲置回收后生效）。`);
		}
		if (verb === "versions" || verb === "rollback") {
			const { SkillVersionStore } = await import("../../chat/skill-versions.ts");
			const store = new SkillVersionStore(config.stateDir);
			const tail = ctx.args.slice(1);
			const scopeIdx = tail.indexOf("--scope");
			const scopeKey = scopeIdx >= 0 && tail[scopeIdx + 1] ? tail[scopeIdx + 1]! : "local";
			const positional = tail.filter((arg, i) => arg !== "--scope" && (scopeIdx < 0 || i !== scopeIdx + 1));
			const targetName = positional[0];
			if (verb === "versions") {
				const items = await store.list(scopeKey);
				const filtered = targetName ? items.filter((v) => v.name === targetName) : items;
				const rows = filtered.map((v) => ({ name: v.name, version: v.version, scope: v.scope, createdAt: new Date(v.createdAt).toISOString(), summary: v.summary }));
				return out.json(rows, rows.length ? rows.map((r) => `${r.name}  ${r.version.slice(0, 8)}  ${r.createdAt}  ${r.summary}`).join("\n") : "（版本库为空——/skill adopt 与聊天侧版本管理写入；可用 --scope <chatKey> 指定会话）");
			}
			if (!targetName) throw new Error("用法: minipibot skill rollback <name> [--scope <chatKey>]");
			const rolled = await store.rollback(scopeKey, targetName);
			return out.json({ rolled: { name: rolled.name, version: rolled.version } }, `已回滚 ${targetName} → ${rolled.version.slice(0, 8)}（${rolled.summary}）。`);
		}
		throw new Error(`未知 skill 子命令: ${verb}（list | install | show | solidify | remove | versions | rollback）`);
	} catch (err) {
		const message = (err as Error).message;
		return out.error(`skill 失败: ${message}`, message.startsWith("用法:") || message.startsWith("未知") ? EXIT.usage : EXIT.error);
	}
}

export const command: CliCommand = {
	name: "skill",
	summary: "skill 管理：list/install/show/solidify/remove/versions/rollback",
	usage: "skill <list | install <目录|gitURL> | show <name> | solidify <name> [hash] [--refresh] | remove <name> | versions [name] | rollback <name>>",
	run: runSkill,
};
