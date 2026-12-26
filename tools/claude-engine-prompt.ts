/**
 * BRD-034 D3：claude 引擎宿主提示契约（单点组装——禁止调用方各写一份）。
 *
 * 现状（BRD-034 §2.1）：/code claude 的 prompt = 用户任务文本逐字节直传，宿主零指引。
 * 本模块改为「契约 + 任务文本」；token 纪律 ≤2KiB；无交互 sink 时省略交互节；
 * --spec 仅在交互可用时生效（规格流的澄清/确认卡依赖 ask_user）。
 * BRD-035 R1/R2/R5：宪法块与编码纪律拼在契约最前（稳定前缀，单点 worker-charter.ts）。
 */
import { workerCharter, CODING_DISCIPLINE_RULES, ANTI_SHORTCUT_CLAUSE } from "../src/chat/worker-charter.ts";

const BASE_RULES = [
	"## 工作约定（宿主注入）",
	"- 你在用户的编码工作区中执行任务；改动保持在任务相关范围内。",
	"- 最终回复只给关键摘要：做了什么、关键变化/结论、验证结果、未决项；不要粘贴原始输出、日志或完整文件内容。",
].join("\n");

const INTERACT_RULES = [
	"## 用户确认（ask_user）",
	"- 遇到需要用户拍板的分歧（需求歧义、方案选型、破坏性取舍、缺少凭据/外部资源）时调用 ask_user：一次只问一个问题，choices 给候选方案短标签（最多 8 个；「0 取消」由宿主自动追加，不要自带）。",
	"- 能通过读代码/文档/试验自查的问题不要问用户；同一分歧不要重复出卡。",
	"- 答复为【用户答复】时严格按该决定继续；答复为【未确认】（超时/取消）时不得臆测关键分歧：停止当前步骤，最终回复列出「未决项 + 已完成 + 下一步」。",
	"- 答复为【转为异步】或【问题额度用尽】时：基于已知信息继续并显式标注假设，或结束本轮并汇总待确认项。",
].join("\n");

const SPEC_RULES = [
	"## 规格流（--spec）",
	"- 阶段协议：需求澄清（ask_user 逐问）→ BRD 文档落盘 → BRD 确认卡 → 设计 → 编码 → 验证/总结。",
	"- BRD 文档：写入 <workspace>/docs/brd/NNN-<slug>.md（NNN = 扫描 docs/brd/ 现有最大编号 + 1），章节：背景 / 需求澄清记录（问+答）/ 需求条目 / 非目标 / 验收口径 / 未决项。",
	"- BRD 确认卡：文档落盘后用 ask_user 请求确认（选项如「确认，进入设计/编码」/「修改需求」）；未获确认不得进入设计/编码。",
	"- 存在未确认问题时：文档状态标「草案」并保留未决项节，不得进入设计/编码；最终回复列明未决项与文档路径。",
].join("\n");

export interface ClaudeEnginePromptOptions {
	/** 交互 sink 在场（ask_user 已注入）。 */
	interact?: boolean;
	/** --spec 规格流（仅在 interact 同时为真时生效）。 */
	spec?: boolean;
}

/** 组装引擎 prompt：宪法/纪律（BRD-035）+ 契约节 + 空行分隔 + 任务原文。 */
export function buildClaudeEnginePrompt(task: string, opts?: ClaudeEnginePromptOptions): string {
	const sections = [
		// BRD-051 R2②：交互 sink 在场时禁问令换受控提问条款（单点 workerCharter；否则 claude prompt
		// 同时携带「没有向发起方提问的通道」与 ask_user 纪律，自相矛盾）。
		workerCharter({ allowClarify: Boolean(opts?.interact) }),
		CODING_DISCIPLINE_RULES,
		`## 验证器改动披露（宿主注入）\n- ${ANTI_SHORTCUT_CLAUSE}`,
		BASE_RULES,
	];
	if (opts?.interact) sections.push(INTERACT_RULES);
	if (opts?.interact && opts?.spec) sections.push(SPEC_RULES);
	return `${sections.join("\n\n")}\n\n---\n\n${task}`;
}
