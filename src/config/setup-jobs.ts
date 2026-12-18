import fs from "node:fs";
import {
	legacyYamlPath,
	parseLegacyYamlObject,
	readConfigObject,
	removeLegacyYaml,
	writeJsonAtomic,
} from "./config-files.ts";
import type { SetupResult } from "./setup.ts";

/** 解析时间间隔字符串（如 "30m"、"1h"、"90s"、纯毫秒数）。非法返回 null。 */
export function parseInterval(raw: string): number | null {
	const m = /^(\d+)\s*(ms|s|m|h)?$/i.exec(raw.trim());
	if (!m) return null;
	const n = Number(m[1]);
	if (!Number.isSafeInteger(n) || n <= 0) return null;
	const unit = (m[2] ?? "ms").toLowerCase();
	const mult = ((): number => {
		if (unit === "s") return 1000;
		if (unit === "m") return 60_000;
		if (unit === "h") return 3_600_000;
		return 1;
	})();
	const ms = n * mult;
	return ms > 0 && Number.isSafeInteger(ms) ? ms : null;
}

interface JobFile {
	jobs?: Array<{ name?: unknown; intervalMs?: unknown; prompt?: unknown }>;
	[key: string]: unknown;
}

function writeJobFile(jobsPath: string, file: JobFile): void {
	writeJsonAtomic(jobsPath, file);
	removeLegacyYaml(jobsPath);
}

function readJobFile(jobsPath: string): JobFile {
	try {
		const doc = readConfigObject(jobsPath);
		if (!doc) return {};
		return doc as JobFile;
	} catch {
		return {};
	}
}

/** 迁移期回退读取：json 路径无 jobs 内容（不存在/损坏/空列表）时读旧 yaml。 */
function readJobFileWithLegacy(jobsPath: string): { file: JobFile; legacyPath: string } {
	const file = readJobFile(jobsPath);
	const hasJobs = Array.isArray(file.jobs) && file.jobs.length > 0;
	const legacy = legacyYamlPath(jobsPath);
	if (!hasJobs && legacy && fs.existsSync(legacy)) {
		const legacyFile = readJobFileYaml(legacy);
		if (Array.isArray(legacyFile.jobs) && legacyFile.jobs.length > 0) return { file: legacyFile, legacyPath: legacy };
	}
	return { file, legacyPath: legacy ?? jobsPath };
}

/** 兼容读旧 jobs.yaml（迁移期）：复用极简 YAML 解析。 */
function readJobFileYaml(p: string): JobFile {
	try {
		const parsed = parseLegacyYamlObject(fs.readFileSync(p, "utf8")) as JobFile | null;
		return parsed ?? {};
	} catch {
		return {};
	}
}

/** 列出 jobs.json 中的任务概览（兼容读旧 jobs.yaml）。 */
export function listJobs(jobsPath: string): SetupResult {
	const { file } = readJobFileWithLegacy(jobsPath);
	const jobs = Array.isArray(file.jobs) ? file.jobs : [];
	const lines: string[] = [`jobs.json: ${jobsPath}`];
	if (!jobs.length) {
		lines.push("  （无任务 — minipibot setup job add <name> --every 1h --prompt <文本> 添加）");
	} else {
		for (const j of jobs) {
			const name = typeof j.name === "string" ? j.name : "（无效条目）";
			const ms = typeof j.intervalMs === "number" ? j.intervalMs : 0;
			const prompt = typeof j.prompt === "string" ? j.prompt.slice(0, 60) : "";
			lines.push(`  ${name} — 每 ${ms ? `${ms / 1000}s` : "?"}${prompt ? `：${prompt}${j.prompt && String(j.prompt).length > 60 ? "…" : ""}` : ""}`);
		}
	}
	lines.push("  提示：需要 WECOM_NOTIFY_CHATID 才能推送结果（setup channel wecom --notify-chatid …）");
	return { action: "job", targetPath: jobsPath, summary: lines.join("\n") };
}

/** 添加（或覆盖同名）定时任务；写入 jobs.json 并删除同名旧 jobs.yaml（迁移）。interval 已预解析为毫秒。 */
export function addJob(
	jobsPath: string,
	name: string,
	intervalMs: number,
	prompt: string,
): SetupResult {
	if (!/^[A-Za-z0-9_-]+$/.test(name)) throw new Error(`任务名只能含字母/数字/下划线/连字符: "${name}"`);
	if (!prompt.trim()) throw new Error("prompt 不能为空");
	// 旧 jobs.yaml 存在时先迁移到 json 之上再修改，避免双文件分叉。
	const { file, legacyPath: legacy } = readJobFileWithLegacy(jobsPath);
	const jobs = Array.isArray(file.jobs) ? file.jobs.filter((j) => j && typeof j === "object") : [];
	const existed = jobs.some((j) => j.name === name);
	const entry = { name, intervalMs, prompt };
	const others = jobs.filter((j) => j.name !== name);
	file.jobs = [...others, entry];
	writeJobFile(jobsPath, file);
	try { if (legacy !== jobsPath) fs.unlinkSync(legacy); } catch { /* 旧文件不存在无需处理 */ }
	return {
		action: "job",
		targetPath: jobsPath,
		summary: `任务 "${name}" 已${existed ? "覆盖" : "添加"}（每 ${(intervalMs / 1000).toFixed(0)}s）写入 ${jobsPath}\n  重启服务（minipibot restart）生效`,
	};
}

/** 移除一个定时任务（不存在报错）。 */
export function removeJob(jobsPath: string, name: string): SetupResult {
	const { file, legacyPath: legacy } = readJobFileWithLegacy(jobsPath);
	const jobs = Array.isArray(file.jobs) ? file.jobs : [];
	if (!jobs.some((j) => j && j.name === name)) throw new Error(`任务 "${name}" 不存在`);
	file.jobs = jobs.filter((j) => j && j.name !== name);
	writeJobFile(jobsPath, file);
	try { if (legacy !== jobsPath) fs.unlinkSync(legacy); } catch { /* 旧文件不存在无需处理 */ }
	return { action: "job", targetPath: jobsPath, summary: `任务 "${name}" 已移除（重启服务生效）` };
}
