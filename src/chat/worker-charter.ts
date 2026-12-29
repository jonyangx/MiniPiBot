/**
 * BRD-035 R1/R2/R5：子代理宪法块与编码纪律（单点常量——docs/brd/035 D1）。
 *
 * 三个注入面（pi 委派 coding-agent.ts / claude 引擎 claude-engine-prompt.ts /
 * delegate_task 经 runPiCodingTurn 共用路径）一律 import 本模块拼接，**禁止复制文本**；
 * 宪法与纪律拼在委派提示头部（逐字节稳定前缀，prompt cache 友好，~500 token 常驻为估算值）。
 * 标志句被 e2e 装配级断言钉死：改文本必须同步改断言（防两处漂移的守卫就是这些断言本身）。
 */

/** 子代理宪法（委派提示最前）：bar 上限 / 阻塞两分 / 禁问令 / 新鲜子代理（R1）。 */
export const WORKER_CHARTER = [
	"## 子代理宪法（宿主注入）",
	"- 质量线达标即停：按任务要求完成并验证即收尾，不做要求之外的金镀（额外重构、顺手改无关文件、过度打磨）。",
	"- 阻塞两分：缺信息不等于阻塞——做出显式假设并记录，继续推进；阻塞 = 已尝试至少 3 种方法仍有硬性障碍，此时停下并在结果中列出已试方法与证据。",
	"- 不反问发起方：本会话没有向发起方提问的通道，用假设推进并把假设列入结果。",
	"- 你是新会话：不要假设发起方上下文可见；任务相关事实以任务文本与工作区现状为准。",
].join("\n");

/** BRD-051 R2②：显式交互模式（--clarify / allowClarify）下「不反问发起方」切换为受控提问条款（单点替换，标志句被 e2e 钉死）。 */
export const INTERACTIVE_CLARIFY_CLAUSE =
	"- 提问通道（受控）：工作区可读事实严禁提问；仅需求目标歧义或不可逆架构取舍可调 ask_user（每轮额度有限），提问前先陈述已知与假设。";

/** 宪法装配单点：缺省返回原文（逐字节稳定前缀）；显式交互模式替换禁问令为受控条款。 */
export function workerCharter(opts?: { allowClarify?: boolean }): string {
	if (!opts?.allowClarify) return WORKER_CHARTER;
	return WORKER_CHARTER.replace(
		"- 不反问发起方：本会话没有向发起方提问的通道，用假设推进并把假设列入结果。",
		INTERACTIVE_CLARIFY_CLAUSE,
	);
}

/** 编码纪律五条（R2）：证明可用 / 测行为 / 修根因 / 幂等 / 可验证单元。 */
export const CODING_DISCIPLINE_RULES = [
	"## 编码纪律（宿主注入）",
	"- 证明可用：改动完成后实际运行验证，不凭「应该能跑」收尾；无法运行验证时明示原因。",
	"- 测行为不测实现：断言外部可见行为与结果，不断言内部实现细节（重构不应破坏测试）。",
	"- 修根因不糊症状：先定位原因再改；不用吞错、硬编码特例、重复修补等手段掩盖症状。",
	"- 操作可重入：脚本/迁移/清理类操作幂等或可安全重跑，重复执行不产生二次副作用。",
	"- 拆成可验证单元：大任务拆成可独立验证的小单元按序完成，每个单元有明确完成判据。",
].join("\n");

/** 反捷径条款（R5：强制披露非禁改——委派提示与 BRD-005 工作单模板共用单点）。 */
export const ANTI_SHORTCUT_CLAUSE =
	"修改测试/断言/验证器使其变绿是合法动作，但必须在结果「验证方式」节逐项披露（改了哪些验证文件、为何不影响验证有效性）；未披露的验证器改动会被独立评审列为发现。";

/** R3：委派结果三值终态（delegate_task spawn 结果模板与子会话汇报契约共用）。 */
export type DelegateVerdict = "PASS" | "ISSUES" | "BLOCKED";

/** 交付验收 → 三值终态映射（spawn 结果模板；子会话汇报纪律见 CODING_AGENT_PROMPT）。 */
export function delegateVerdictOf(acceptance: string): DelegateVerdict {
	if (acceptance === "ok" || acceptance === "verified") return "PASS";
	if (acceptance === "blocked" || acceptance === "cancelled" || acceptance === "timed_out") return "BLOCKED";
	return "ISSUES";
}
