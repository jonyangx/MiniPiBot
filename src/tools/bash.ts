import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";

const execFileP = promisify(execFile);

/**
 * Allowlist pattern → anchored regex. "*" matches any run of characters,
 * everything else is matched literally after whitespace collapsing.
 */
export function matchesAllowlist(command: string, patterns: string[]): boolean {
	const cmd = command.trim().replace(/\s+/g, " ");
	// 禁止 shell 控制字符，即使模式含通配符也不能放行链式/替换命令。
	if (cmd === "" || /[;&|$`<>()\\\r\n'\"]/.test(command)) return false;
	return patterns.some((p) => {
		const escaped = p
			.trim()
			.replace(/\s+/g, " ")
			.replace(/[.+?^${}()|[\]\\]/g, "\\$&")
			.replace(/\*/g, ".*");
		return new RegExp(`^${escaped}$`).test(cmd);
	});
}

/**
 * Whitelisted bash tool for the ops assistant. Every command must match an
 * allowlist pattern; output is truncated; execution has a hard timeout.
 * (Structural cast: `parameters` is a plain JSON Schema object, which is
 * TypeBox-compatible; imported only as `ToolDefinition` from the SDK root.)
 */
export function createBashTool(opts: {
	allowlist: string[];
	timeoutMs?: number;
	maxOutputChars?: number;
	cwd?: string;
}): ToolDefinition {
	const timeoutMs = opts.timeoutMs ?? 120_000;
	const maxOutputChars = opts.maxOutputChars ?? 20_000;
	const parameters = {
		type: "object",
		properties: {
			command: { type: "string", description: "The shell command to run" },
		},
		required: ["command"],
	} as never;

	const truncate = (s: string): string =>
		s.length > maxOutputChars
			? `${s.slice(0, maxOutputChars)}…(truncated, ${s.length} chars total)`
			: s;

	return {
		name: "run_whitelisted_command",
		label: "Run whitelisted command",
		description: `Run a shell command on this machine. Only commands matching the operator allowlist (${opts.allowlist.join(", ")}) are accepted; anything else is rejected without running.`,
		parameters,
		execute: async (_toolCallId: string, params: unknown, signal: AbortSignal | undefined) => {
			const command = String((params as { command?: unknown }).command ?? "").trim();
			if (!matchesAllowlist(command, opts.allowlist)) {
				return textResult(
					`REJECTED: command not in allowlist. Allowed patterns: ${opts.allowlist.join("; ")}`,
				);
			}
			try {
				// 直接执行 argv，不经过 shell，不做变量、通配符或命令替换。
				const [executable, ...args] = command.split(/\s+/);
				const { stdout, stderr } = await execFileP(executable, args, {
					cwd: opts.cwd,
					timeout: timeoutMs,
					signal: signal ?? undefined,
					maxBuffer: 4 * 1024 * 1024,
					encoding: "utf8",
				});
				return textResult(truncate([stdout, stderr].filter(Boolean).join("\n") || "(no output)"));
			} catch (err) {
				const e = err as { stdout?: string; stderr?: string; killed?: boolean; message?: string };
				if (e.killed) return textResult(`TIMEOUT after ${timeoutMs}ms or aborted`);
				const output = [e.stdout, e.stderr, e.message].filter(Boolean).join("\n");
				return textResult(truncate(output || "(unknown error)"));
			}
		},
	} as unknown as ToolDefinition;
}

function textResult(text: string) {
	return { content: [{ type: "text" as const, text }], details: undefined };
}
