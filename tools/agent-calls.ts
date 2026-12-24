import { readableError } from "../src/infra/error-message.ts";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { claudeGateEnabled, claudeMaxTurnsFromEnv, createClaudeSdkCanUseTool, runClaudeSdkTask, type ClaudeSdkGateConfig } from "./claude-sdk.ts";

const MAX_OUTPUT = 20_000;
const result = (text: string, isError = false) => ({
	content: [{ type: "text" as const, text: text.slice(0, MAX_OUTPUT) }], isError,
});

export interface A2AAgentConfig { name: string; baseUrl: string; token?: string }

/**
 * A2A 0.3/0.2 共享出站发送原语（a2a_call 与 message_agent 共用）：
 * 1) 探测 /.well-known/agent-card.json（0.3）→ /.well-known/agent.json（0.2）；
 * 2) 校验 card.url 与配置 baseUrl 同源（SSRF 防护）；
 * 3) POST JSON-RPC message/send（blocking: true），合并 signal 与超时预算；
 * 4) 校验 HTTP 状态、rpc.error、rpc.id 回显与 rpc.result 非空。
 */
export async function sendA2aMessage(
	target: A2AAgentConfig,
	message: string,
	signal?: AbortSignal,
	timeoutMs = 60_000,
): Promise<string> {
	const abort = signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs);
	const headers: Record<string, string> = { "content-type": "application/json" };
	if (target.token) headers.authorization = `Bearer ${target.token}`;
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
			message: { kind: "message", role: "user", messageId: randomUUID(), parts: [{ kind: "text", text: message }] },
		} }),
	});
	if (!response.ok) throw new Error(`message/send HTTP ${response.status}`);
	const rpc = await response.json() as { id?: string; error?: { message?: string }; result?: unknown };
	if (rpc.error) throw new Error(`a2a error: ${rpc.error.message}`);
	if (rpc.id !== id || rpc.result === undefined) throw new Error("无效的 JSON-RPC 响应");
	return JSON.stringify(rpc.result);
}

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
			try {
				return result(await sendA2aMessage(target, params.message, signal));
			} catch (error) { return result(`ERROR: a2a_call 失败: ${readableError(error)}`, true); }
		},
	} as unknown as ToolDefinition;
}

export interface ClaudeCodeToolOptions {
	workdirs: string[];
	/** 逃生舱（BRD-022 R1）：显式路径传给 SDK pathToClaudeCodeExecutable；缺省用 SDK 捆绑二进制。 */
	bin?: string;
	/** Fixed by the operator, never by the model. */
	permissionMode?: "plan" | "default" | "acceptEdits";
	/** 额外放行给子 claude 的工具（如 "Bash"）；默认 acceptEdits 只覆盖文件编辑，不含 shell。 */
	allowedTools?: string[];
	/** 任务工作区根目录（默认 <stateDir>/tmp）：未显式指定 workdir 时在此新建任务子目录执行 */
	taskWorkspace?: string;
	/** 最大 agent 轮数（缺省读 MINIPIBOT_CLAUDE_MAX_TURNS，再回落 200）。 */
	maxTurns?: number;
	timeoutMs?: number;
	/** 私有运行时解析基座（二进制部署传 stateDir；源码部署可不传）。 */
	stateDir?: string;
	/** R4 门禁配置（MINIPIBOT_CLAUDE_GATE=1 时生效）：子 claude 的 Bash 过宿主门禁链。 */
	gate?: ClaudeSdkGateConfig;
}

/** Cwd selection is a launch restriction, not a filesystem sandbox for Claude. */
export function createClaudeCodeTool(opts: ClaudeCodeToolOptions): ToolDefinition {
	let busy = false;
	// SAFETY: plain JSON Schema is accepted by the SDK tool adapter.
	return {
		name: "claude_code", label: "Claude Code (Agent SDK)",
		description: `Run a coding task via the local Claude Agent SDK. Allowed starting directories: ${opts.workdirs.join(", ")}. For new/standalone tasks omit workdir: the task runs in a fresh auto-created directory under the task workspace, keeping generated files isolated and easy to clean. Only pass workdir to target an existing subdirectory (never a listed root). Claude retains its own permission checks.`,
		parameters: { type: "object", properties: { task: { type: "string" }, workdir: { type: "string" } }, required: ["task"], additionalProperties: false },
		async execute(_id: string, input: unknown, signal?: AbortSignal) {
			const params = input as { task?: unknown; workdir?: unknown; "permission-mode"?: unknown };
			if (typeof params?.task !== "string" || !params.task.trim()) return result("ERROR: task 必填", true);
			if (!opts.workdirs.length) return result("ERROR: 未配置任何允许的工作目录", true);
			if (params["permission-mode"] !== undefined) return result("ERROR: 权限模式只能由运营者配置", true);
		if (params.workdir !== undefined && typeof params.workdir !== "string") return result("ERROR: 无效工作目录", true);
		// 未显式指定 workdir 时：在 taskWorkspace（默认白名单首目录）下新建任务子目录执行，
		// 生成的代码/产物集中在 tmp 类目录，便于清理，不污染既有项目。
		let requested: string;
		if (params.workdir === undefined && opts.taskWorkspace) {
			try {
				fs.mkdirSync(opts.taskWorkspace, { recursive: true });
				requested = path.join(opts.taskWorkspace, `task-${Date.now()}-${Math.floor(Math.random() * 1e6)}`);
				fs.mkdirSync(requested);
			} catch (err) {
				return result(`ERROR: 任务工作区创建失败: ${readableError(err)}`, true);
			}
		} else {
			const base = params.workdir ?? opts.workdirs[0];
			// 不变量：函数入口已挡空白名单（!opts.workdirs.length 提前返回）⇒ 首目录必存在；
			// 缺失为不可达防御分支，复用入口同款错误文案。
			if (base === undefined) return result("ERROR: 未配置任何允许的工作目录", true);
			requested = path.resolve(base);
		}
			if (!opts.workdirs.some(w => requested === path.resolve(w) || requested.startsWith(path.resolve(w) + path.sep))) return result("ERROR: workdir 不在白名单内", true);
			// 任务工作区启用时禁止以白名单根目录为 workdir：防止模型把生成物落在根目录
			// （新任务应省略 workdir 走 taskWorkspace 自动目录，或指定已存在的子目录）。
			if (opts.taskWorkspace && opts.workdirs.some(w => requested === path.resolve(w))) {
				return result(`ERROR: workdir 不能是白名单根目录（生成物会污染根目录）。新任务请省略 workdir（自动在 ${opts.taskWorkspace} 下创建任务目录），或指定已存在的子目录`, true);
			}
			let cwd: string;
			try {
				if (!fs.existsSync(requested)) return result(`ERROR: 工作目录不存在: ${requested}`, true);
				cwd = fs.realpathSync(requested);
				if (!fs.statSync(cwd).isDirectory() || !opts.workdirs.some(w => {
					const root = fs.realpathSync(w);
					return cwd === root || cwd.startsWith(root + path.sep);
				})) return result("ERROR: workdir 不在白名单内（符号链接）", true);
			} catch (err) {
				// 竞态：目录在校验与 realpath 间被删/权限变化；realpathSync 抛错不能冒泡出工具边界。
				return result(`ERROR: 工作目录不可访问: ${readableError(err)}`, true);
			}
			if (busy) return result("ERROR: Claude 正在执行其他任务，请稍后重试", true);
			// bin 预检放在 busy 锁外：早返回不复位锁会把工具进程级永久卡死（评审 finding）。
			// 仅对显式路径预检（逃生舱 pathToClaudeCodeExecutable；缺省用 SDK 捆绑二进制）。
			if (path.isAbsolute(opts.bin ?? "")) {
				try {
					if (!fs.existsSync(opts.bin ?? "")) {
						return result(`ERROR: 找不到 claude 可执行文件（${opts.bin}）；请确认已安装，或修正 bin 路径`, true);
					}
				} catch {
					/* existsSync 异常（如权限）留给 SDK 兜底 */
				}
			}
			busy = true;
			try {
				// BRD-022 R4：MINIPIBOT_CLAUDE_GATE=1 时不预授权 Bash（从 allowedTools 剔除），
				// 改经 canUseTool 门禁链（敏感/硬拒先行不可放行 → 只读/白名单放行 → 其余 fail-closed）。
				const gateOn = claudeGateEnabled();
				const allowedTools = gateOn ? (opts.allowedTools ?? []).filter((t) => !t.startsWith("Bash")) : opts.allowedTools;
				const canUseTool = gateOn ? createClaudeSdkCanUseTool(opts.gate ?? { allowlist: [] }) : undefined;
				// BRD-022 R1：任务文本经 prompt 传入（SDK 无 argv 拼装面，选项注入面消失）；
				// 超时/外部中止经 AbortController 贯通（映射旧 execFile timeout+SIGKILL 语义）。
				const r = await runClaudeSdkTask({
					stateDir: opts.stateDir,
					cwd,
					prompt: params.task,
					permissionMode: opts.permissionMode,
					maxTurns: opts.maxTurns ?? claudeMaxTurnsFromEnv(),
					allowedTools,
					canUseTool,
					timeoutMs: opts.timeoutMs ?? 120_000,
					signal,
					pathToClaudeCodeExecutable: opts.bin,
					label: "claude_code",
				});
				if (r.subtype !== "success") {
					return result(`ERROR: Claude 任务未正常完成（${r.subtype}）${r.errorMessage ? `：${r.errorMessage}` : ""}`, true);
				}
				return result(JSON.stringify({ result: r.result, workdir: cwd, permissionDenials: r.permissionDenials, isError: r.isError }), r.isError);
			} catch (error) { return result(`ERROR: ${readableError(error)}`, true); }
			finally { busy = false; }
		},
	} as unknown as ToolDefinition;
}
