import { redactText } from "../infra/redact.ts";
import { classifyEaseStatus } from "../ops/ease-bridge.ts";
import type { TaskRun } from "../ops/task-performance.ts";
import { executeAdoptedSkill, type AdoptedSkillOptions, type ShellScriptResult } from "../../tools/script-shell.ts";
import type { ExecutableSkillScript } from "./skill-script-trust.ts";
import type { SkillVersion } from "./skill-versions.ts";

/** 解析、验收或展示规则变更时递增，避免合并不同规则的执行证据。 */
export const QUERY_RULE_VERSION = "query-v1";
export const PROGRESS_RULE = "ease-cli --query task-progress";
export const PROGRESS_CHECK = "保留任务 ID 和已核实的状态，省略标题，失败时保留处理指引";

export function queryVersion(packageHash: string | undefined, compact = false): string {
	return `${QUERY_RULE_VERSION}${compact ? "-compact" : ""}:${packageHash ?? "未核验整包"}`;
}

type SkillQuery = {
	skill: "ease-cli" | "orca";
	action: "status" | "task-list" | "task-progress" | "task-detail" | "session-get";
	id?: string;
};

/** 仅接受完整的单一查询。带附加指令、多个目标或上下文引用的消息交给正常会话。 */
export function parseSkillQuery(input: string): SkillQuery | undefined {
	const text = input.trim().replace(/[?？。]$/, "");
	if (/^(?:请)?(?:查(?:看|询|一下)?|看看)?\s*orca\s*(?:全景|状态|运行状态)$/i.test(text)) {
		return { skill: "orca", action: "status" };
	}
	const query = /^(?:请)?(?:查(?:看|询|一下)?|看看)?\s*ease(?:-cli)?\s*(.+)$/i.exec(text)?.[1];
	if (!query) return;
	if (/^(?:服务|连接|运行)?状态$/.test(query)) return { skill: "ease-cli", action: "status" };
	if (/^任务列表$/.test(query)) return { skill: "ease-cli", action: "task-list" };
	const match = /^(任务|会话)\s*([a-z0-9:_-]{1,64})?\s*(?:的)?(进度|状态|详情)$/i.exec(query);
	if (!match) return;
	const [, kind, id, what] = match;
	if (kind === "会话") return { skill: "ease-cli", action: "session-get", id };
	return { skill: "ease-cli", action: what === "详情" ? "task-detail" : "task-progress", id };
}

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const TASK_REF = /^(?:A:[a-z0-9]{4,12}|T-[a-z0-9-]{1,40})$/i;

function jsonObject(text: string): Record<string, unknown> | undefined {
	try {
		const data = JSON.parse(text);
		if (data && typeof data === "object" && !Array.isArray(data)) return data;
	} catch { /* CLI 输出异常，交给验收分支 */ }
}

function summarize(query: SkillQuery, output: string, compact: boolean): string | undefined {
	if (query.skill === "orca") {
		const data = jsonObject(output);
		if (!data || typeof data.activeWorkers !== "number" || !Number.isSafeInteger(data.activeWorkers) || data.activeWorkers < 0 || !Array.isArray(data.tasks)) return;
		return `Orca 活跃 worker ${data.activeWorkers} 个，今日及在途任务 ${data.tasks.length} 个。`;
	}
	if (query.action === "task-list") {
		if (output.trim() === "[]") return "Ease 暂无任务。";
		const lines = output.trim().split("\n");
		const count = /^共 (\d+) 条/.exec(lines[0]!)?.[1];
		if (!count) return;
		const rows = lines.slice(1).filter((line) => line.split(" | ").length === 3);
		if (!rows.length || rows.length !== Number(count)) return;
		const items = rows.slice(0, 10).map((line) => redactText(line).slice(0, 180));
		return [`Ease 任务共 ${count} 条`, ...items, ...(rows.length > 10 ? ["仅显示前 10 条。"] : [])].join("\n");
	}
	const data = jsonObject(output);
	const state = data?.status ?? data?.state ?? output.match(/(?:状态|进度)[：:]\s*([^\n]+)/)?.[1];
	if (typeof state !== "string" || !state.trim()) return;
	const hideTitle = compact && query.action === "task-progress";
	const title = !hideTitle && typeof data?.title === "string" ? data.title.slice(0, 80) : "";
	return redactText([query.id, title, state.slice(0, 100)].filter(Boolean).join(" · "));
}

export type SkillQueryResult = { text: string; issue?: NonNullable<TaskRun["skillCall"]>["issue"]; retries: number; cancelled?: boolean };

export function queryParameterError(query: SkillQuery): string | undefined {
	const { action, id } = query;
	if (action === "session-get" && !UUID.test(id ?? "")) return "请提供完整的 Ease 会话 sessionId（UUID）。";
	if ((action === "task-detail" || action === "task-progress") && !TASK_REF.test(id ?? "") && !UUID.test(id ?? "")) {
		return "请提供 Ease 任务 ID（A:短引用、T-编号或完整任务 UUID）。";
	}
}

export async function runSkillQuery(
	query: SkillQuery, run: (args: string[]) => Promise<ShellScriptResult>, signal: AbortSignal, compact = false,
): Promise<SkillQueryResult> {
	const { id, skill, action } = query;
	let retries = 0;
	const fail = (issue: SkillQueryResult["issue"], text: string): SkillQueryResult => ({ issue, text, retries });
	const invalid = queryParameterError(query);
	if (invalid) return fail("参数", invalid);
	const execute = async (args: string[]) => {
		const result = await run(args);
		if (signal.aborted || retries || result.status !== "failed" || /尚未登录|\/login/.test(result.text)
			|| !/ECONNRESET|EAI_AGAIN|ETIMEDOUT/.test(result.text)) return result;
		retries++;
		return run(args);
	};
	const error = (result: ShellScriptResult): SkillQueryResult | undefined => {
		if (signal.aborted || result.status === "cancelled") return { text: "查询已中止。", retries, cancelled: true };
		if (result.status === "rejected") return fail(result.text.includes("env 键") ? "环境" : "授权", result.text);
		if (skill === "ease-cli" && /尚未登录|请先执行.*\/login/.test(result.text)) return fail("登录", "Ease 尚未登录，请先通过审批执行 ease-cli /login。");
		if (result.status !== "ok") return fail("执行", result.status === "timeout" ? "查询超时，请检查服务状态。" : "查询失败，请检查 CLI 和服务状态。");
		if (result.truncated) return fail("验收", "查询输出被截断，请缩小查询范围。");
	};
	if (skill === "ease-cli") {
		const probe = await execute(["status", "--json"]);
		const problem = error(probe);
		if (problem) return problem;
		const data = jsonObject(probe.output ?? "");
		const { state } = classifyEaseStatus({ state: typeof data?.state === "string" ? data.state : undefined });
		if (state === "recovering") return fail("登录", "Ease 服务可达，请检查登录状态。");
		if (state === "unreachable") return fail("环境", "Ease 服务不可达，请检查服务是否启动。");
		if (state !== "healthy") return fail("验收", "无法确认 Ease 服务状态。");
		if (action === "status") return { text: "Ease 服务正常。", retries };
	}
	const args = [action, ...(id ? [id] : []), ...(skill === "orca" || action === "task-detail" || action === "session-get" ? ["--json"] : [])];
	const result = await execute(args);
	const problem = error(result);
	if (problem) return problem;
	const text = summarize(query, result.output ?? "", compact);
	return text ? { text, retries } : fail("验收", "查询已执行，但输出缺少可核实的状态信息。");
}

/** 直答与试跑共用逐次授权复查，探针、重试和查询不能跨包。 */
export function executeFixedQuery(
	query: SkillQuery, target: ExecutableSkillScript, options: AdoptedSkillOptions<SkillVersion>, signal: AbortSignal, compact: boolean,
): Promise<SkillQueryResult> {
	const queryOptions: AdoptedSkillOptions<SkillVersion> = {
		...options, onOutcome: undefined, onRejected: undefined,
		resolveScript: (name) => {
			const current = options.resolveScript(name);
			if (!current || typeof current === "string" || current.authorization !== "solidified") return null;
			if (current.packageHash !== target.packageHash || current.script !== target.script || current.source !== target.source) return null;
			return current;
		},
	};
	return runSkillQuery(query, (args) =>
		executeAdoptedSkill(queryOptions, { skillName: query.skill, args }, signal, true), signal, compact);
}

/** 真实试跑前用同一组固定输入核对两版规则，不访问外部服务。 */
export async function verifyProgressRules(signal: AbortSignal): Promise<boolean> {
	const progress = parseSkillQuery("查 Ease 任务 A:1234 的进度")!;
	const ok = (output: string): ShellScriptResult => ({ status: "ok", text: "", output });
	for (const compact of [false, true]) {
		const calls: string[] = [];
		const result = await runSkillQuery(progress, async (args) => {
			calls.push(args.join(" "));
			return ok(args[0] === "status" ? '{"state":"healthy"}' : '{"title":"示例任务","status":"进行中"}');
		}, signal, compact);
		const expected = compact ? "A:1234 · 进行中" : "A:1234 · 示例任务 · 进行中";
		if (result.text !== expected || calls.join("|") !== "status --json|task-progress A:1234") return false;
		for (const input of ["查 Ease 任务进度", "查 Ease 会话 A:1234 详情"]) {
			const invalid = await runSkillQuery(parseSkillQuery(input)!, async () => { throw new Error("非法参数触发了查询"); }, signal, compact);
			if (invalid.issue !== "参数") return false;
		}
		if (parseSkillQuery("查 Ease 任务 A:1234 进度并取消")) return false;
		for (const [response, issue] of [
			[{ ...ok("状态：进行中"), truncated: true }, "验收"],
			[{ status: "rejected", text: "无权执行" }, "授权"],
			[{ status: "failed", text: "尚未登录" }, "登录"],
		] as const) {
			const failure = await runSkillQuery(progress, async (args) => args[0] === "status" ? ok('{"state":"healthy"}') : response, signal, compact);
			if (failure.issue !== issue) return false;
		}
	}
	return true;
}
