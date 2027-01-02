import fs from "node:fs";
import path from "node:path";
import { configuredStateDir, resolveAppConfig } from "../../config/config.ts";
import { readDotenv } from "../../config/env-file.ts";
import { applyOperatorChange, operatorField, parseConfigValue, SETTABLE_KEYS } from "../../config/operator-settings.ts";
import { HOT_ENV, importLegacySections, LEGACY_FILES, OPERATOR_SCHEMA, readConfigJson } from "../../config/runtime-config.ts";
import { switchSpecs, switchValue, type SwitchKey } from "../../config/switches.ts";
import { readJobDefinitions, type JobDef } from "../../ops/scheduler.ts";
import { EXIT } from "../framework.ts";
import type { Out } from "../output.ts";

const USAGE = "用法: minipibot config check [--set <键> <值> | --unset <键>]... [--jobs]";

/** 预检在启动装配之前执行。环境和旧段只在内存中合并，不初始化目录或写入进程环境。 */
function previewEnvironment(root: string) {
	const environment = { ...process.env };
	const dotenvKeys = new Set<string>();
	for (const name of [".env", "env"]) {
		for (const [key, value] of Object.entries(readDotenv(path.join(root, name)))) {
			if (!environment[key] && value) {
				environment[key] = value;
				dotenvKeys.add(key);
			}
		}
	}
	return { environment, dotenvKeys };
}

function unknownKeys(doc: Record<string, unknown>, jobs: boolean): string[] {
	const unknown: string[] = [];
	const identifier = (key: string) => /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(key) ? key : "（非常规键名）";
	for (const [section, value] of Object.entries(doc)) {
		const spec = Object.hasOwn(OPERATOR_SCHEMA, section) ? OPERATOR_SCHEMA[section] : undefined;
		if (!spec) {
			unknown.push(identifier(section));
			continue;
		}
		if (!value || typeof value !== "object" || Array.isArray(value)) continue;
		for (const key of Object.keys(value)) {
			const field = `${section}.${key}`;
			if (Object.hasOwn(spec, key) || field === "reflection.state" || field === "tools.groups" || (jobs && field === "jobs.list")) continue;
			unknown.push(`${section}.${identifier(key)}`);
		}
	}
	return unknown;
}

/** 只输出键名和诊断类型，启动解析器的原始错误可能带有凭据、URL 或命令。 */
function safeFailure(error: unknown): string {
	const message = error instanceof Error ? error.message : "";
	if (message.includes("不是有效 JSON")) {
		const position = /position (\d+)/.exec(message)?.[1];
		return `config.json 语法错误${position ? `，字符位置 ${position}` : ""}。`;
	}
	const keys = new Set<string>();
	for (const match of message.matchAll(/\b(?:MINIPIBOT_[A-Z0-9_]+|[a-zA-Z]+\.[a-zA-Z]+(?:\.[a-zA-Z]+)?)\b/g)) {
		const key = match[0];
		const [section, field] = key.split(".");
		if (SETTABLE_KEYS.has(key) || key.startsWith("MINIPIBOT_") || Object.hasOwn(OPERATOR_SCHEMA[section!] ?? {}, field ?? "")) keys.add(key);
	}
	return `config.json 预检失败，请检查${keys.size ? [...keys].join("、") : "配置格式及环境变量"}。`;
}

/** 在内存中构建 jobs.list，核对调度器实际读取的任务，保留 jobs 下的其他运营参数。 */
function previewJobs(root: string, doc: Record<string, unknown>): string {
	const source = path.join(root, "jobs.json");
	const target = doc.jobs as Record<string, unknown> | undefined;
	if (!fs.existsSync(source) && !fs.existsSync(path.join(root, "jobs.yaml"))) {
		if (target?.list !== undefined) throw new Error("jobs.list 已存在，缺少源文件，无法对账。");
		return "jobs.json 未创建，暂无任务需要迁移。";
	}
	let definitions;
	try { definitions = readJobDefinitions(source); }
	catch { throw new Error("任务文件无法解析，请检查 jobs.json 或 jobs.yaml。"); }
	const { jobs, ignored, parsed } = definitions;
	if (!Array.isArray(parsed?.jobs) || ignored || Object.keys(parsed).some((key) => key !== "jobs")) {
		throw new Error("任务文件含无效条目或额外字段，迁移可能丢失数据。");
	}
	const names = new Set<string>();
	for (const [i, job] of jobs.entries()) {
		if (names.has(job.name)) throw new Error(`第 ${i + 1} 项任务重名，迁移前请先处理。`);
		names.add(job.name);
		if (!job.name.trim() || !job.prompt.trim() || !Number.isSafeInteger(job.intervalMs) || job.intervalMs > 2_147_483_647
			|| Object.keys(job).some((key) => !["name", "intervalMs", "prompt"].includes(key))) {
			throw new Error(`第 ${i + 1} 项任务存在无效字段或定时间隔，迁移已阻断。`);
		}
	}
	const matches = (list: unknown) => Array.isArray(list) && list.length === jobs.length
		&& list.every((row: JobDef, i) => row && row.name === jobs[i]!.name && row.intervalMs === jobs[i]!.intervalMs
			&& row.prompt === jobs[i]!.prompt && Object.keys(row).length === 3);
	if (target?.list !== undefined && !matches(target.list)) throw new Error("jobs.list 与源任务冲突，迁移已阻断。");
	const candidate = JSON.parse(JSON.stringify({ ...target, list: jobs })) as Record<string, unknown>;
	if (!matches(candidate.list)) throw new Error("jobs.list 与源文件对账失败。");
	const status = target?.list === undefined ? "可导入" : "内容一致，无需重复导入";
	return `${path.basename(definitions.path)} → config.json jobs.list · ${jobs.length} 项 · ${status} · 保留原文件及其他 jobs 参数`;
}

export function runConfigCheck(args: string[], out: Out): number {
	const root = configuredStateDir();
	const keys = new Set<string>();
	let jobs = false;
	const warnings: string[] = [];
	const changes: string[] = [];
	let doc: Record<string, unknown>;
	const { environment, dotenvKeys } = previewEnvironment(root);
	try {
		doc = readConfigJson(root);
		importLegacySections(root, doc);
		const original = structuredClone(doc);
		for (let i = 0; i < args.length; i++) {
			const op = args[i];
			if (op === "--jobs") {
				jobs = true;
				continue;
			}
			const key = args[++i];
			if (!key || !["--set", "--unset"].includes(op!) || (op === "--set" && args[i + 1] === undefined)) return out.error(USAGE, EXIT.usage);
			if (!SETTABLE_KEYS.has(key)) return out.error("仅支持 config set 可写的运营键。");
			if (keys.has(key)) return out.error(`${key} 重复指定。`, EXIT.usage);
			keys.add(key);
			applyOperatorChange(doc, key, op === "--set" ? parseConfigValue(args[++i]!) : undefined);
		}
		const overrides = new Map<string, string>();
		resolveAppConfig(root, doc, dotenvKeys, environment, overrides);
		const unknown = unknownKeys(doc, jobs);
		if (unknown.length) warnings.push(`未知键 ${unknown.join("、")}`);
		const legacy = LEGACY_FILES.filter((name) => fs.existsSync(path.join(root, name)));
		if (legacy.length) warnings.push(`旧文件 ${legacy.join("、")}`);
		for (const key of SETTABLE_KEYS) {
			const spec = switchSpecs[key];
			const env = spec?.env ?? overrides.get(key) ?? HOT_ENV[key];
			const before = operatorField(original, key);
			const after = operatorField(doc, key);
			if (env && environment[env] && (after !== undefined || keys.has(key))) {
				warnings.push(`${key} 由 ${dotenvKeys.has(env) ? ".env" : "进程环境"} ${env} 覆盖`);
			}
			if (!keys.has(key)) continue;
			const show = (value: unknown) => value === undefined ? "未设置" : typeof value === "boolean" || typeof value === "number" ? String(value) : "已设置";
			const effective = spec ? ` · 生效值 ${switchValue(key as SwitchKey, doc, environment)}` : "";
			const timing = Object.hasOwn(HOT_ENV, key) ? "60s 热加载" : "重启或重新装配";
			changes.push(`${key} · ${show(before)} → ${show(after)}${effective} · ${timing}`);
		}
	} catch (error) { return out.error(safeFailure(error)); }
	let migration: string | undefined;
	if (jobs) {
		try { migration = previewJobs(root, doc); }
		catch (error) { return out.error((error as Error).message); }
	}
	const summary = ["配置预检通过，未写入文件。", ...changes, ...warnings, ...(migration ? [migration] : [])].join("\n");
	return out.json({ summary, changes, warnings, migration }, summary);
}
