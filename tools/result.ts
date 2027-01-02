/**
 * 工具结果形状单点（SDK AgentToolResult 兼容：details 必填）。
 *
 * 此前 `textResult` 在 tools/bash.ts、tools/script-shell.ts、tools/coding-sandbox.ts、
 * src/chat/coding-agent.ts、src/chat/code-review.ts、src/chat/assembly-privileged.ts（两处）
 * 各存一份同码实现（6 份 1 行函数）；收敛到这里后，形状变更只改一处。
 */
export type ToolResult = { content: Array<{ type: "text"; text: string }>; details: unknown; isError?: boolean };

export function textResult(text: string, isError = false, details?: unknown): ToolResult {
	return { content: [{ type: "text" as const, text }], details: details ?? undefined, ...(isError ? { isError: true } : {}) };
}
