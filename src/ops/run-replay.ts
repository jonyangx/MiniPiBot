import type { CodingTaskRecord } from "../chat/coding-task-store.ts";
import { readRun, type RunEventType } from "./run-log.ts";

/**
 * BRD-059 R1（P6）：重放预演 → **只读重跑**的计划构建（纯函数 + 注入读取，便于单测）。
 *
 * 三条不可协商的边界（这是「回放不能变成第二个执行面」的落地）：
 * 1. **只读**：重跑固定走只读工具面（编码子会话 readOnly 模式，物理移除写/执行工具）；
 * 2. **显式**：必须 `--confirm` 才执行；不带则只给预演（现状）；
 * 3. **有据**：提示词来源可追溯——显式 `--prompt` > 编码任务记录的 goal > run 日志的 run_start 摘要；
 *    没有工作区身份（任务记录的 workspaceRoot）就拒绝——绝不在未知目录上跑只读分析。
 *
 * 这里只做「能不能重放、用什么提示词/工作区」的确定性判定，模型调用在 CLI 侧按 `--confirm` 门槛发起。
 */
export interface ReplayPlan {
	runId: string;
	fromSeq: number;
	/** 重跑用的提示词（已附加只读重放说明） */
	prompt: string;
	/** 提示词来源（可追溯：便于判断"重放的是不是同一件事"） */
	promptSource: "explicit" | "task-record" | "run-start";
	taskId?: string;
	workspaceRoot: string;
	/** 该 run 此前已有的事件数（预览用） */
	priorEvents: number;
	/** run 日志已被轮转截断（更早事件不可见，重放基线不完整） */
	rotated: boolean;
}

export type ReplayVerdict = { ok: true; plan: ReplayPlan } | { ok: false; reason: string };

/** 只读重放固定前缀：让模型明确这是"复现与归因"，不是继续施工。 */
export const REPLAY_PREFIX =
	"【只读重放 · 宿主发起】以下是原始任务目标。本轮为**只读复现**：只许读取与检索（read/grep/find），"
	+ "严禁任何写文件、改配置、跑会改变状态的命令。请按目标复述你当初会怎么走，并指出若换一个变量（如某条工具约束）结果会否不同；"
	+ "如发现原结论依赖已无法复核的信息，直接说明「不可复核」。";

const EVENT_TYPES_OF_INTEREST: RunEventType[] = ["run_start", "tool_result", "model_output", "stop"];

export function buildReplayPlan(opts: {
	stateDir: string;
	runId: string;
	fromSeq?: number;
	/** 显式 --prompt 内容（CLI 已读文件） */
	explicitPrompt?: string;
	/** 注入的编码任务记录读取器（CLI 侧用 CodingTaskStore；单测可注入替身） */
	readTask?: (runId: string) => Pick<CodingTaskRecord, "id" | "goal" | "workspaceRoot"> | undefined;
}): ReplayVerdict {
	const runId = opts.runId.trim();
	if (!runId) return { ok: false, reason: "需要 runId（`runlog list` 查看）" };
	const page = readRun(opts.stateDir, runId);
	const fromSeq = Math.max(0, Math.trunc(opts.fromSeq ?? 0));
	if (!page.events.length) {
		return { ok: false, reason: `run ${runId} 无事件（日志不存在或已按轮转上限删除）——无法重建重放基线` };
	}
	if (page.events.every((event) => !EVENT_TYPES_OF_INTEREST.includes(event.type))) {
		return { ok: false, reason: `run ${runId} 没有可重放的决策/工具事件` };
	}
	const task = opts.readTask?.(runId);
	const explicit = opts.explicitPrompt?.trim();
	const startDetail = page.events.find((event) => event.type === "run_start")?.detail?.trim();
	const basePrompt = explicit && explicit.length > 0
		? explicit
		: task?.goal?.trim()
			? task.goal.trim()
			: startDetail ?? "";
	if (!basePrompt) {
		return { ok: false, reason: "拿不到原始任务（run_start 摘要为空且无任务记录）——用 --prompt <文件> 显式指定重放目标" };
	}
	const workspaceRoot = task?.workspaceRoot?.trim();
	if (!workspaceRoot) {
		return { ok: false, reason: `找不到 run ${runId} 的工作区身份（任务记录缺失）——只读重放需要明确工作区，拒绝在未知目录执行` };
	}
	return {
		ok: true,
		plan: {
			runId,
			fromSeq,
			prompt: `${REPLAY_PREFIX}\n\n原始任务：${basePrompt}`,
			promptSource: explicit ? "explicit" : task?.goal ? "task-record" : "run-start",
			...(task?.id ? { taskId: task.id } : {}),
			workspaceRoot,
			priorEvents: page.events.filter((event) => event.seq <= fromSeq).length,
			rotated: page.rotated,
		},
	};
}
