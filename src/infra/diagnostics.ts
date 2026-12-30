import fs from "node:fs";
import path from "node:path";
import type { AppConfig } from "../config/config.ts";
import { log } from "./logger.ts";

/**
 * BRD-012 R1：统一诊断事件流（多源运行证据的有界采集）。
 *
 * 采集点（经 emitDiagnostic 模块级 sink，避免 config 到处穿透）：
 *  - 对话轮次异常（timeout/empty/error，router onTurnResult）
 *  - 工具循环熔断（tool-breaker 首次熔断）
 *  - 编码委派失败 / 工作单阶段失败（coding-agent / task-workorder 固定失败标记处）
 *  - 启动时检测到上次非正常退出（serve beginRun prior unclean/stale-unclean）
 *  - 管理员显式上报（/reflect report）
 *
 * 存储：<stateDir>/diagnostics/events.jsonl（0600，单文件 256 KiB 上限，轮转 1 份 .old），
 * 写前脱敏（通用密钥/token 正则 + config.sensitivePatterns 命中行整体掩码）。
 * 反思时由 self-repair/reflect.ts 消费（读事件 + 日志 error 采样），不拖慢主流程。
 */

/** 单文件上限 256 KiB；超出轮转为 .old（仅保留 1 份）。 */
export const MAX_DIAGNOSTICS_BYTES = 256 * 1024;

/** 诊断事件类别。 */
export type DiagnosticKind =
	| "turn-failure"      // 对话轮次异常（timeout/empty/error）
	| "tool-breaker"      // 工具循环熔断
	| "coding-failure"    // 编码委派失败/超时
	| "workorder-failure" // 任务工作单阶段失败
	| "verify-stop"      // BRD-023：验证收口异常/修复循环停止/验收范围篡改（AC-9/AC-10 诊断链）
	| "unclean-exit"      // 上次运行非正常退出
	| "memory-pressure"   // BRD-054：内存水位跃迁（high 进入/升级 critical）
	| "user-report";      // 管理员显式问题上报

export interface DiagnosticEvent {
	at: string;
	kind: DiagnosticKind;
	summary: string;
	/** 结构化补充（reason/工具名/错误类名等，脱敏后落盘）。 */
	detail?: string;
	chatKey?: string;
}

export function diagnosticsDir(stateDir: string): string {
	return path.join(stateDir, "diagnostics");
}

export function diagnosticsFilePath(stateDir: string): string {
	return path.join(diagnosticsDir(stateDir), "events.jsonl");
}

/* ---------------- 脱敏 ---------------- */

/** 通用密钥形态：Bearer/token/api_key/密钥赋值/长十六进制与 base64ish 串。 */
const SECRET_RES: RegExp[] = [
	/\b(?:Bearer|bearer)\s+[A-Za-z0-9._~+/=-]{8,}/g,
	/\b(?:api[_-]?key|apikey|secret|token|password|passwd|authorization)\b\s*[:=]\s*["']?[^\s"',;\\]{6,}/gi,
	/\bsk-[A-Za-z0-9_-]{8,}/g,
	/\bgh[pousr]_[A-Za-z0-9]{20,}/g,
	/\b[A-Fa-f0-9]{32,}\b/g,
];

/** 对文本做密钥掩码；config.sensitivePatterns 命中的内容按子串打码。 */
export function redactText(text: string, sensitivePatterns: string[] = []): string {
	let out = text;
	for (const re of SECRET_RES) out = out.replace(re, (m) => `${m.slice(0, 4)}***`);
	for (const pattern of sensitivePatterns) {
		const p = pattern.trim();
		if (p.length < 3) continue; // 过短模式误伤面大，跳过
		const lower = out.toLowerCase();
		let idx = lower.indexOf(p.toLowerCase());
		while (idx !== -1) {
			out = out.slice(0, idx) + out.slice(idx).replace(new RegExp(escapeRegExp(out.slice(idx, idx + p.length)), "i"), (m) => `${m.slice(0, 2)}***`);
			const next = out.toLowerCase().indexOf(p.toLowerCase(), idx + 5);
			idx = next;
		}
	}
	return out.slice(0, 4000);
}

function escapeRegExp(s: string): string {
	return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/* ---------------- 写入 ---------------- */

/** 宿主直接落盘一条诊断事件（脱敏 + 有界轮转；失败仅记日志，不影响主流程）。 */
export function recordDiagnostic(config: AppConfig, event: Omit<DiagnosticEvent, "at"> & { at?: string }): void {
	const full: DiagnosticEvent = { at: event.at ?? new Date().toISOString(), ...event };
	try {
		fs.mkdirSync(diagnosticsDir(config.stateDir), { recursive: true, mode: 0o700 });
		const file = diagnosticsFilePath(config.stateDir);
		rotateIfNeeded(file);
		const line = `${JSON.stringify({
			...full,
			summary: redactText(full.summary, config.sensitivePatterns),
			detail: full.detail ? redactText(full.detail, config.sensitivePatterns) : undefined,
		})}\n`;
		fs.appendFileSync(file, line, { mode: 0o600 });
	} catch (err) {
		log.warn("[diagnostics] 事件写入失败:", (err as Error).message);
	}
}

function rotateIfNeeded(file: string): void {
	try {
		const stat = fs.statSync(file);
		if (stat.size < MAX_DIAGNOSTICS_BYTES) return;
		const old = `${file}.old`;
		fs.rmSync(old, { force: true });
		fs.renameSync(file, old);
	} catch { /* 文件不存在 = 无需轮转 */ }
}

/* ---------------- 模块级 sink（采集点无需持有 config） ---------------- */

type DiagnosticSink = (event: Omit<DiagnosticEvent, "at">) => void;

let sink: DiagnosticSink | null = null;

/** serve/cli 启动时安装 sink（闭包持 config）；进程单例。 */
export function setDiagnosticSink(fn: DiagnosticSink | null): void {
	sink = fn;
}

/** 采集点调用（无 sink 时 no-op——单测/工具形态不落盘）。 */
export function emitDiagnostic(event: Omit<DiagnosticEvent, "at">): void {
	try { sink?.(event); } catch (err) {
		log.warn("[diagnostics] sink 调用失败:", (err as Error).message);
	}
}

/* ---------------- 读取（反思输入） ---------------- */

/** 读最近 N 条诊断事件（含 .old 尾部；新在前不保证，按文件序返回最旧→最新）。 */
export function readDiagnostics(stateDir: string, limit = 200, sinceIso?: string): DiagnosticEvent[] {
	const out: DiagnosticEvent[] = [];
	const files = [`${diagnosticsFilePath(stateDir)}.old`, diagnosticsFilePath(stateDir)];
	for (const file of files) {
		let raw: string;
		try { raw = fs.readFileSync(file, "utf8"); } catch { continue; }
		for (const line of raw.split("\n")) {
			if (!line.trim()) continue;
			try { out.push(JSON.parse(line) as DiagnosticEvent); } catch { /* 坏行跳过 */ }
		}
	}
	const filtered = sinceIso
		? out.filter((e) => typeof e.at === "string" && e.at > sinceIso)
		: out;
	return filtered.slice(-limit);
}

/** 汇总为反思输入文本（类别分组、逐条一行、总量有界）。 */
export function summarizeDiagnostics(events: DiagnosticEvent[], maxChars = 8000): string {
	if (!events.length) return "（近期无诊断事件）";
	const byKind = new Map<string, number>();
	const lines: string[] = [];
	for (const e of events) {
		byKind.set(e.kind, (byKind.get(e.kind) ?? 0) + 1);
		lines.push(`- [${e.kind}] ${e.at.slice(0, 16)} ${e.summary}${e.detail ? `｜${e.detail.slice(0, 200)}` : ""}`);
	}
	const header = [...byKind.entries()].map(([k, n]) => `${k}×${n}`).join(", ");
	let body = `诊断事件统计：${header}\n${lines.join("\n")}`;
	if (body.length > maxChars) body = `${body.slice(0, maxChars)}\n…（已截断）`;
	return body;
}

/* ---------------- 日志 error 采样（反思时按模板去重计数） ---------------- */

/**
 * 读取 logs/minipibot.log（含 .1）尾部，提取 [ERROR] 行，按消息模板去重计数。
 * 模板 = 去掉时间戳/数字/引号内长文本后的首段；不搬运全量日志。
 */
export function sampleLogErrors(config: AppConfig, maxLines = 400, maxTemplates = 8, sinceIso?: string): string {
	const files = [
		path.join(config.stateDir, "logs", "minipibot.log.1"),
		path.join(config.stateDir, "logs", "minipibot.log"),
	];
	const counts = new Map<string, { count: number; sample: string }>();
	let seen = 0;
	for (const file of files) {
		let raw: string;
		try { raw = fs.readFileSync(file, "utf8"); } catch { continue; }
		const errLines = raw.split("\n").filter((l) => l.includes("[ERROR]"));
		for (const line of errLines.slice(-maxLines)) {
			if (sinceIso) {
				const matched = /^(\d{4}-\d{2}-\d{2}T[\d:.]+Z?)/.exec(line);
				if (matched && matched[1]! <= sinceIso) continue;
			}
			seen += 1;
			const template = logTemplate(line);
			const entry = counts.get(template) ?? { count: 0, sample: line.slice(0, 240) };
			entry.count += 1;
			counts.set(template, entry);
		}
	}
	if (!seen) return "（近期日志无 error 级条目）";
	const top = [...counts.entries()]
		.sort((a, b) => b[1].count - a[1].count)
		.slice(0, maxTemplates);
	return ["日志 error 采样（按模板去重计数）：",
		...top.map(([t, e]) => `- ×${e.count} ${t}｜例：${redactText(e.sample, config.sensitivePatterns).slice(0, 200)}`),
	].join("\n");
}

/** 日志行模板化：剥离 ISO 时间戳、纯数字、hex 串与引号内长内容，留稳定骨架。 */
function logTemplate(line: string): string {
	return line
		.replace(/\d{4}-\d{2}-\d{2}T[\d:.]+Z?/g, "<ts>")
		.replace(/"[^"]{12,}"/g, '"…"')
		.replace(/\b\d[\d._]*\b/g, "<n>")
		.replace(/\b[0-9a-f]{8,}\b/gi, "<hex>")
		.replace(/\s+/g, " ")
		.trim()
		.slice(0, 160);
}
