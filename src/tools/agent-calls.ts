import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";

const MAX_OUTPUT = 20_000;
const result = (text: string, isError = false) => ({
	content: [{ type: "text" as const, text: text.slice(0, MAX_OUTPUT) }], isError,
});

export interface A2AAgentConfig { name: string; baseUrl: string; token?: string }

/** A2A 0.3 JSON-RPC client. A task response is returned with its status, not claimed completed. */
export function createA2ATool(agents: A2AAgentConfig[]): ToolDefinition {
	// SAFETY: plain JSON Schema is accepted by the SDK tool adapter.
	return {
		name: "a2a_call", label: "A2A agent call",
		description: `Delegate to configured A2A agents: ${agents.map(a => a.name).join(", ")}. Task replies may still be working or input-required.`,
		parameters: { type: "object", properties: { agent: { type: "string" }, message: { type: "string" } }, required: ["agent", "message"] },
		async execute(_id: string, input: unknown, signal?: AbortSignal) {
			const params = input as { agent?: unknown; message?: unknown };
			if (typeof params?.agent !== "string" || typeof params.message !== "string" || !params.message.trim()) return result("ERROR: agent 与 message 必填", true);
			const target = agents.find(a => a.name === params.agent);
			if (!target) return result("ERROR: 未知 agent", true);
			const abort = signal ? AbortSignal.any([signal, AbortSignal.timeout(60_000)]) : AbortSignal.timeout(60_000);
			const headers: Record<string, string> = { "content-type": "application/json" };
			if (target.token) headers.authorization = `Bearer ${target.token}`;
			try {
				const base = new URL(target.baseUrl);
			// card 探测（两个 well-known 路径都 404/不可达时按不可达处理）
			const card = await (async () => {
				for (const location of [".well-known/agent-card.json", ".well-known/agent.json"]) {
					try {
						const res = await fetch(new URL(location, base), { headers, signal: abort, redirect: "error" });
						if (res.status === 404) continue;
						if (!res.ok) throw new Error(`agent card HTTP ${res.status}`);
						return (await res.json()) as { url?: string };
					} catch (err) {
						if ((err as Error).message.startsWith("agent card")) throw err;
					}
				}
				return undefined;
			})();
			if (!card) throw new Error("agent card 不可达");
				const endpoint = new URL(card.url ?? base.href, base);
				if (endpoint.origin !== base.origin) throw new Error("agent card endpoint 必须与配置地址同源");
				const id = randomUUID();
				const response = await fetch(endpoint, {
					method: "POST", headers, signal: abort, redirect: "error",
					body: JSON.stringify({ jsonrpc: "2.0", id, method: "message/send", params: {
						configuration: { blocking: true },
						message: { kind: "message", role: "user", messageId: randomUUID(), parts: [{ kind: "text", text: params.message }] },
					} }),
				});
				if (!response.ok) throw new Error(`message/send HTTP ${response.status}`);
				const rpc = await response.json() as { id?: string; error?: { message?: string }; result?: unknown };
				if (rpc.error) throw new Error(`a2a error: ${rpc.error.message}`);
				if (rpc.id !== id || rpc.result === undefined) throw new Error("无效的 JSON-RPC 响应");
				return result(JSON.stringify(rpc.result));
			} catch (error) { return result(`ERROR: a2a_call 失败: ${(error as Error).message}`, true); }
		},
	} as unknown as ToolDefinition;
}

export interface ClaudeCodeToolOptions {
	workdirs: string[];
	bin?: string;
	/** Fixed by the operator, never by the model. */
	permissionMode?: "plan" | "default" | "acceptEdits";
	timeoutMs?: number;
}

/** Cwd selection is a launch restriction, not a filesystem sandbox for Claude. */
export function createClaudeCodeTool(opts: ClaudeCodeToolOptions): ToolDefinition {
	let busy = false;
	// SAFETY: plain JSON Schema is accepted by the SDK tool adapter.
	return {
		name: "claude_code", label: "Claude Code (local CLI)",
		description: `Run a coding task via local Claude CLI. Allowed starting directories: ${opts.workdirs.join(", ")}. Claude retains its own permission checks.`,
		parameters: { type: "object", properties: { task: { type: "string" }, workdir: { type: "string" } }, required: ["task"], additionalProperties: false },
		async execute(_id: string, input: unknown, signal?: AbortSignal) {
			const params = input as { task?: unknown; workdir?: unknown; "permission-mode"?: unknown };
			if (typeof params?.task !== "string" || !params.task.trim()) return result("ERROR: task 必填", true);
			if (!opts.workdirs.length) return result("ERROR: 未配置任何允许的工作目录", true);
			if (params["permission-mode"] !== undefined) return result("ERROR: 权限模式只能由运营者配置", true);
			if (params.workdir !== undefined && typeof params.workdir !== "string") return result("ERROR: 无效工作目录", true);
			const requested = path.resolve(params.workdir ?? opts.workdirs[0]);
			if (!opts.workdirs.some(w => requested === path.resolve(w) || requested.startsWith(path.resolve(w) + path.sep))) return result("ERROR: workdir 不在白名单内", true);
			if (!fs.existsSync(requested)) return result(`ERROR: 工作目录不存在: ${requested}`, true);
			const cwd = fs.realpathSync(requested);
			if (!fs.statSync(cwd).isDirectory() || !opts.workdirs.some(w => {
				const root = fs.realpathSync(w);
				return cwd === root || cwd.startsWith(root + path.sep);
			})) return result("ERROR: workdir 不在白名单内（符号链接）", true);
			if (busy) return result("ERROR: Claude CLI 正在执行其他任务，请稍后重试", true);
			busy = true;
			try {
				const stdout = await new Promise<string>((resolve, reject) => {
					const child = execFile(opts.bin ?? "claude", ["-p", "--output-format", "json", "--permission-mode", opts.permissionMode ?? "acceptEdits", "--max-turns", "30"],
						{ cwd, signal, timeout: opts.timeoutMs ?? 120_000, killSignal: "SIGKILL", maxBuffer: 2 * 1024 * 1024 },
						(error, output) => error ? reject(new Error(`Claude CLI 未完成（${signal?.aborted ? "已取消" : "进程失败或超时"}）`)) : resolve(output));
					// stdin prevents option injection and avoids exposing task text in process arguments.
					child.stdin?.on("error", () => {});
					child.stdin?.end(params.task);
				});
				const reply = JSON.parse(stdout) as { result?: string; is_error?: boolean; permission_denials?: unknown[] };
				return result(JSON.stringify({ result: reply.result, permissionDenials: reply.permission_denials ?? [], isError: Boolean(reply.is_error) }), Boolean(reply.is_error));
			} catch (error) { return result(`ERROR: ${(error as Error).message}`, true); }
			finally { busy = false; }
		},
	} as unknown as ToolDefinition;
}
