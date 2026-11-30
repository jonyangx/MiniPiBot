import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { matchesHardDeny, matchesSensitive } from "./bash.ts";
import { log } from "../src/infra/logger.ts";

const execFileP = promisify(execFile);

/**
 * 脚本 shell 审批执行（run_shell_script）。
 *
 * 需求：模型判断任务需要 shell 脚本时，不再把脚本源码贴给用户手动执行——
 * 而是提交本工具，经用户审批（/approve，复用 ApprovalGate 三级作用域与 TTL）后
 * 由宿主**创建临时脚本文件并以 bash 执行**，回执输出。
 *
 * 安全边界（与白名单 bash 同向 fail-closed）：
 * - 仅管理员单聊 + 审批模式（assembly 注入处保证）；群聊/普通用户不注入。
 * - 敏感目标与硬拒清单对脚本**文本**做尽力扫描（任意 shell 理论可混淆——
 *   真实门禁是「管理员会话 + 用户逐脚本显式审批」，与单命令审批同一信任模型），
 *   命中即拒、不可经审批放行；执行前由 runShellScript 再查一次（纵深防御）。
 * - 脚本文件 0600、专用 tmp/scripts/（0700）目录，执行完立即删除；
 *   超时 SIGKILL 必杀、输出截断，与白名单 bash 工具同一套护栏。
 */

/** 脚本长度上限（字符）：防滥用面，脚本应小而聚焦。 */
export const MAX_SCRIPT_CHARS = 16 * 1024;

export type ScriptVerdict = "run" | "reject" | "reject-sensitive" | "reject-harddeny";

/** 脚本文本尽力分类：空/超长 → reject；硬拒/敏感命中即拒（不可经审批放行）。 */
export function classifyScript(
	script: string,
	opts: { sensitivePatterns?: string[]; hardDeny?: string[] },
): ScriptVerdict {
	const text = script.trim();
	if (!text || text.length > MAX_SCRIPT_CHARS) return "reject";
	if (matchesHardDeny(text, opts.hardDeny ?? [])) return "reject-harddeny";
	if (matchesSensitive(text, opts.sensitivePatterns ?? [])) return "reject-sensitive";
	return "run";
}

const truncate = (s: string, max: number): string =>
	s.length > max ? `${s.slice(0, max)}…(truncated, ${s.length} chars total)` : s;

/**
 * 创建临时脚本文件并以 bash 执行（审批通过后的执行路径；serve.ts 的
 * ApprovalGate.executeScript 与工具本体共用，保证两处行为一致）。
 * 执行前再次做敏感/硬拒扫描（纵深防御）。
 */
export async function runShellScript(
	opts: {
		tmpDir: string;
		cwd: string;
		timeoutMs?: number;
		maxOutputChars?: number;
		sensitivePatterns?: string[];
		hardDeny?: string[];
	},
	script: string,
): Promise<string> {
	const timeoutMs = opts.timeoutMs ?? 120_000;
	const maxOutputChars = opts.maxOutputChars ?? 20_000;
	const verdict = classifyScript(script, opts);
	if (verdict === "reject-harddeny") return "FORBIDDEN: 脚本命中硬拒绝清单（系统级破坏命令），任何配置都不能放行。";
	if (verdict === "reject-sensitive") return "DENIED: 脚本命中敏感目标（密钥/凭据文件），拒绝执行。";
	if (verdict === "reject") return `REJECTED: 脚本为空或超过长度上限（${MAX_SCRIPT_CHARS} 字符）。`;
	const dir = path.join(opts.tmpDir, "scripts");
	fs.mkdirSync(dir, { recursive: true });
	try { fs.chmodSync(dir, 0o700); } catch { /* chmod 失败不致命 */ }
	const file = path.join(dir, `script-${randomUUID()}.sh`);
	try {
		fs.writeFileSync(file, `${script.trim()}\n`, { mode: 0o600, flag: "wx" });
		log.info("[script] executing approved script", { bytes: script.length, timeoutMs });
		try {
			const { stdout, stderr } = await execFileP("bash", [file], {
				cwd: opts.cwd,
				timeout: timeoutMs,
				// 超时必杀：脚本可起后台/孙进程，绝不悬挂。
				killSignal: "SIGKILL",
				maxBuffer: 4 * 1024 * 1024,
				encoding: "utf8",
			});
			const output = [stdout, stderr].filter(Boolean).join("\n") || "(no output)";
			return `脚本已执行完成：\n${truncate(output, maxOutputChars)}`;
		} catch (err) {
			const e = err as { stdout?: string; stderr?: string; killed?: boolean; code?: string | number; message?: string };
			if (e.killed) return `脚本执行超时（${timeoutMs}ms）已强制终止。`;
			const output = [e.stdout, e.stderr, e.message].filter(Boolean).join("\n");
			const reason = e.code !== undefined && e.code !== "" ? `退出码 ${e.code}` : "未知错误";
			return `脚本执行失败（${reason}）：\n${truncate(output || "(no output)", maxOutputChars)}`;
		}
	} finally {
		try { fs.rmSync(file, { force: true }); } catch { /* 清理失败不影响结果 */ }
	}
}

function textResult(text: string) {
	return { content: [{ type: "text" as const, text }], details: undefined };
}

/**
 * run_shell_script 工具：模型提交完整 bash 脚本 → onNeedsApproval（审批卡或
 * 已放行 null）→ 放行后 runShellScript 创建文件执行。promptGuidelines 引导
 * 模型优先用本工具，而不是把脚本源码贴进回复。
 */
export function createScriptShellTool(opts: {
	tmpDir: string;
	cwd: string;
	timeoutMs?: number;
	maxOutputChars?: number;
	sensitivePatterns?: string[];
	hardDeny?: string[];
	/** 审批钩子：返回审批卡文本（等待用户）或 null（会话/永久已放行，直接执行）。 */
	onNeedsApproval: (script: string) => Promise<string | null>;
}): ToolDefinition {
	const parameters = {
		type: "object",
		properties: {
			script: { type: "string", description: "Complete bash script to run. Keep it small and focused; it runs only after the user approves it." },
		},
		required: ["script"],
		// SAFETY: 纯 JSON Schema 对象，SDK 工具适配器按原样校验参数。
	} as never;
	return {
		name: "run_shell_script",
		label: "Run shell script (requires user approval)",
		description: "Submit a complete shell script for a complex multi-step task. The user must approve it via /approve (or /deny); once approved the script is created and executed automatically and the output is returned. Instead of pasting script code into your reply and asking the user to run it manually, always use this tool for script-sized tasks.",
		promptGuidelines: [
			"需要 shell 脚本完成复杂任务时，用 run_shell_script 工具提交完整脚本（用户审批后自动创建并执行）；不要把脚本源码粘贴到回复里让用户手动执行。",
		],
		parameters,
		execute: async (_toolCallId: string, params: unknown) => {
			const script = String((params as { script?: unknown }).script ?? "").trim();
			if (!script) return textResult("REJECTED: 脚本为空。请提供完整的 bash 脚本。");
			const verdict = classifyScript(script, opts);
			if (verdict === "reject-harddeny") {
				return textResult("FORBIDDEN: 脚本命中硬拒绝清单（系统级破坏命令），任何配置都不能放行。");
			}
			if (verdict === "reject-sensitive") {
				return textResult("DENIED: 脚本命中敏感目标（密钥/凭据文件），拒绝执行。");
			}
			if (verdict === "reject") {
				return textResult(`REJECTED: 脚本超过长度上限（${MAX_SCRIPT_CHARS} 字符）。请精简脚本或拆分任务。`);
			}
			// 审批：返回审批卡文本（本轮不执行，等用户 /approve）；null = 已放行直接执行。
			const card = await opts.onNeedsApproval(script);
			if (card !== null) return textResult(card);
			return textResult(await runShellScript(opts, script));
		},
		// SAFETY: 工具对象为字面量（name/label/description/parameters/execute），结构与 SDK ToolDefinition 契约一致。
	} satisfies ToolDefinition;
}

/**
 * 已采纳 skill 固定脚本执行（run_adopted_skill）。
 *
 * 需求（用户 2026-12 拍板）：skill 反思沉淀的固定脚本，**采纳即审批**——用户在聊天里
 * 看过完整草稿并 `/skill adopt`，等同逐脚本审批的「永久」作用域，此后执行不再打扰。
 *
 * 信任模型（与 run_shell_script 同向，但审批前置到采纳时刻）：
 * - resolveScript 由 assembly 注入：读 `<stateDir>/skills/<name>/script.sh` 并校验采纳时
 *   记录的 sha256（内容漂移即拒，OpenClaw 式绑定防 TOCTOU/事后改脚本）；
 * - 执行复用 runShellScript 全部护栏：敏感/硬拒扫描（命中即拒——采纳也不免除此二层）、
 *   超时 SIGKILL、输出截断、临时文件即用即删；
 * - 注入范围与 run_shell_script 相同（管理员单聊 + 审批模式）；群聊/普通用户不注入。
 */
export function createRunAdoptedSkillTool(opts: {
	tmpDir: string;
	cwd: string;
	timeoutMs?: number;
	maxOutputChars?: number;
	sensitivePatterns?: string[];
	hardDeny?: string[];
	/** 读取已采纳 skill 脚本（含哈希校验）；返回 null = 未采纳/无脚本/内容已漂移。 */
	resolveScript: (name: string) => string | null;
}): ToolDefinition {
	const parameters = {
		type: "object",
		properties: {
			skillName: { type: "string", description: "The name of an adopted skill (see /skill). Its fixed script runs without re-approval because the user reviewed and adopted it." },
		},
		required: ["skillName"],
		// SAFETY: 纯 JSON Schema 对象，SDK 工具适配器按原样校验参数。
	} as never;
	return {
		name: "run_adopted_skill",
		label: "Run adopted skill script (pre-approved)",
		description: "Execute the fixed script of an adopted skill. The user already reviewed and adopted the skill, so this runs without a new approval; the stored script is hash-checked and passes the same safety scan (sensitive/hard-deny) as scripts. Use this for recurring tasks that have been distilled into a skill.",
		promptGuidelines: [
			"用户已采纳的 skill 固定脚本用 run_adopted_skill 执行（免审批、哈希校验）；不要把脚本源码粘贴到回复里让用户手动执行。",
		],
		parameters,
		execute: async (_toolCallId: string, params: unknown) => {
			const name = String((params as { skillName?: unknown }).skillName ?? "").trim();
			if (!name) return textResult("REJECTED: 请提供 skillName（已采纳 skill 名字，/skill 可查看）。");
			const script = opts.resolveScript(name);
			if (script === null) {
				return textResult(
					`未找到可执行的已采纳脚本「${name}」（未采纳 / 无固定脚本 / 内容已被修改）。请用 /skill 查看已采纳列表，或让反思重新生成。`,
				);
			}
			return textResult(await runShellScript(opts, script));
		},
		// SAFETY: 工具对象为字面量，结构与 SDK ToolDefinition 契约一致。
	} satisfies ToolDefinition;
}
