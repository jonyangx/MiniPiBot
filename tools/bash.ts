import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";

const execFileP = promisify(execFile);

/**
 * 线性 glob 匹配：按 "*" 分段顺序扫描，无正则回溯——超长输入 + 多通配模式也只花
 * O(段数×长度) 时间（评审实测：旧 "*"→".*" 翻译在 2 通配 × 4KB 不匹配输入上阻塞
 * 事件循环 ~36s）。语义与旧翻译一致：* 匹配任意字符序列（含空），其余按字面匹配。
 */
export function globMatch(pattern: string, text: string): boolean {
	const segs = pattern.split("*");
	if (segs.length === 1) return text === segs[0];
	let pos = 0;
	const first = segs[0] ?? "";
	if (first) {
		if (!text.startsWith(first)) return false;
		pos = first.length;
	}
	const last = segs[segs.length - 1] ?? "";
	// 尾段被 endsWith 钉在末尾；中间段的最早出现不得侵入尾段的钉住区。
	const endLimit = text.length - last.length;
	for (let i = 1; i < segs.length - 1; i++) {
		const seg = segs[i] ?? "";
		if (!seg) continue;
		const found = text.indexOf(seg, pos);
		if (found < 0 || found + seg.length > endLimit) return false;
		pos = found + seg.length;
	}
	if (last) return text.endsWith(last) && endLimit >= pos;
	return true;
}

/**
 * Allowlist pattern → anchored match. "*" matches any run of characters,
 * everything else is matched literally after whitespace collapsing.
 */
export function matchesAllowlist(command: string, patterns: string[]): boolean {
	const cmd = command.trim().replace(/\s+/g, " ");
	// 禁止 shell 控制字符，即使模式含通配符也不能放行链式/替换命令。
	if (cmd === "" || /[;&|$`<>()\\\r\n'\x22]/.test(command)) return false;
	return patterns.some((p) => globMatch(p.trim().replace(/\s+/g, " "), cmd));
}

/** 敏感目标子串命中（大小写不敏感）。fail-closed：".env" 也命中 ".env.example"。 */
export function matchesSensitive(command: string, patterns: string[]): boolean {
	const cmd = command.toLowerCase();
	return patterns.some((p) => p !== "" && cmd.includes(p.toLowerCase()));
}

/**
 * 硬拒清单：argv **全词**及其 basename 匹配（/sbin/shutdown → shutdown；
 * nice dd / sudo nice reboot 等任意深度包装器均拦）。代价是参数 basename
 * 撞词也拒（`df -h /mnt/dd` 被拒）——fail-closed 方向，按零风险原则可接受。
 * `*` 仅作后缀通配（mkfs* → mkfs.ext4）。全词探测同时覆盖 busybox/toybox
 * 多调用二进制（busybox mkfs.ext4 → mkfs.ext4 本身就是 argv 词）。
 */
export function matchesHardDeny(command: string, patterns: string[]): boolean {
	const candidates = new Set<string>();
	for (const w of command.trim().split(/\s+/)) {
		const word = w.toLowerCase();
		if (!word) continue;
		candidates.add(word);
		const base = word.split("/").pop();
		if (base) candidates.add(base);
	}
	if (candidates.size === 0) return false;
	return patterns.some((p) => {
		const pat = p.trim().toLowerCase();
		if (!pat) return false;
		return pat.endsWith("*")
			? [...candidates].some((c) => c.startsWith(pat.slice(0, -1)))
			: candidates.has(pat);
	});
}

/** 相对路径穿越：任一 token 的路径段含 ".."（a..b 不算）。白名单内也不放行。 */
export function containsParentDir(command: string): boolean {
	return command.trim().split(/\s+/).some((tok) => tok.split("/").includes(".."));
}

/** 超长命令直接拒绝：多通配白名单 + 无上限输入存在多项式回溯（ReDoS），也压滥用面。 */
export const MAX_COMMAND_CHARS = 4096;

export type CommandVerdict = "run" | "reject" | "reject-sensitive" | "reject-harddeny" | "needs-approval";

/**
 * 三级分类（shell 安全原则）：元字符 → 硬拒清单 → 敏感目标 → 白名单。
 * 硬拒/敏感优先于白名单：白名单放行不了密钥读取与系统破坏命令；
 * 元字符拒绝任何配置都不可绕过。
 */
export function classifyCommand(
	command: string,
	opts: { allowlist: string[]; sensitivePatterns?: string[]; hardDeny?: string[]; needsApproval?: boolean },
): CommandVerdict {
	const cmd = command.trim().replace(/\s+/g, " ");
	if (cmd === "" || /[;&|$`<>()\\\r\n'\x22]/.test(command)) return "reject";
	if (command.length > MAX_COMMAND_CHARS) return "reject";
	if (matchesHardDeny(cmd, opts.hardDeny ?? [])) return "reject-harddeny";
	if (matchesSensitive(cmd, opts.sensitivePatterns ?? [])) return "reject-sensitive";
	if (containsParentDir(cmd)) return "reject";
	if (matchesAllowlist(command, opts.allowlist)) return "run";
	// 审批模式：白名单外命令不直接拒绝，转交审批层（敏感/硬拒/元字符已在上方先行拦截，不可批）。
	return opts.needsApproval ? "needs-approval" : "reject";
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
	/** 敏感目标子串（命中即拒，白名单也不可越过）；不传 = 不启用该层 */
	sensitivePatterns?: string[];
	/** 硬拒清单（argv 首词，`*` 后缀通配；任何配置不可越过）；不传 = 不启用该层 */
	hardDeny?: string[];
	/** 审批模式：白名单外命令转 needs-approval 而非直接拒绝 */
	needsApprovalVerdict?: boolean;
	/** 审批钩子：返回审批卡文本（等待用户）或 null（会话/永久已放行，直接执行）；why = 审查理由（Hermes 式 Why it was flagged） */
	onNeedsApproval?: (command: string, why?: string) => Promise<string | null>;
	/** 自动审查钩子（auto-reviewer）：白名单未命中且进入审批前先经 LLM 判决；
	 * allow=本次放行 / deny=拒并给理由 / ask=转人工审批卡。审查失败时钩子自身应回 ask。 */
	onMissReview?: (command: string) => Promise<{ verdict: "allow" | "deny" | "ask"; reason: string }>;
}): ToolDefinition {
	const timeoutMs = opts.timeoutMs ?? 120_000;
	const maxOutputChars = opts.maxOutputChars ?? 20_000;
	const parameters = {
		type: "object",
		properties: {
			command: { type: "string", description: "The shell command to run" },
		},
		required: ["command"],
		// SAFETY: 纯 JSON Schema 对象，SDK 工具适配器按原样校验参数。
	} as never;

	const truncate = (s: string): string =>
		s.length > maxOutputChars
			? `${s.slice(0, maxOutputChars)}…(truncated, ${s.length} chars total)`
			: s;

	return {
		name: "run_whitelisted_command",
		label: "Run whitelisted command",
		description: `Run a shell command on this machine. Only commands matching the operator allowlist (${opts.allowlist.join(", ")}) are accepted; anything else is rejected without running. Commands touching sensitive files (keys/credentials) or system-destructive commands are always rejected, even if allowlisted.`,
		promptGuidelines: ["本工具仅用于系统状态与诊断命令（uptime/df/free 等）；读取文件内容用 read_document 等文档工具，不要用 cat/grep 走本工具——那会白耗用户一次审批或直接被拒。", "修改文件或启动器前先读取原内容确认结构，不要凭猜测改动；不确定的参数或路径先向用户确认。", "命令执行异常时，先根据退出信息定位问题和已产生的副作用；通过本工具尝试合规的修正并核验结果。"],
		parameters,
		execute: async (_toolCallId: string, params: unknown, signal: AbortSignal | undefined) => {
			const command = String((params as { command?: unknown }).command ?? "").trim();
			const verdict = classifyCommand(command, {
				allowlist: opts.allowlist,
				sensitivePatterns: opts.sensitivePatterns,
				hardDeny: opts.hardDeny,
				needsApproval: opts.needsApprovalVerdict,
			});
			if (verdict === "reject-harddeny") {
				return textResult("FORBIDDEN: 命令命中硬拒绝清单（系统级破坏命令），任何配置都不能放行。");
			}
			if (verdict === "reject-sensitive") {
				return textResult("DENIED: 命令命中敏感目标（密钥/凭据文件），拒绝执行。");
			}
			if (verdict === "needs-approval") {
				let allowed = false;
				let reviewReason: string | undefined;
				if (opts.onMissReview) {
					// auto-reviewer：机器审查先于人工（allow 本次放行 / deny 拒并给理由 / ask 转人工）。
					// 只是降噪层：元字符/硬拒/敏感在更早的分类器已拒，不经此层。
					const review = await opts.onMissReview(command);
					if (review.verdict === "allow") allowed = true;
					if (review.verdict === "ask") reviewReason = review.reason;
					else if (review.verdict === "deny") {
						return textResult(
							`DENY: 自动审查拒绝执行该命令${review.reason ? `（${review.reason}）` : ""}。可改用更安全的等价命令，或让用户确认后重试。`,
						);
					}
				}
				if (!allowed) {
					if (!opts.onNeedsApproval) {
						return textResult(`REJECTED: command not in allowlist. Allowed patterns: ${opts.allowlist.join("; ")}`);
					}
					// ask 判决理由随命令进审批卡（Hermes 式 Why it was flagged）。
					const prompt = await opts.onNeedsApproval(command, reviewReason);
					if (prompt !== null) return textResult(prompt);
					allowed = true; // 会话/永久已放行 → 继续按 argv 直跑
				}
				if (!allowed) {
					return textResult(
						`REJECTED: command not in allowlist. Allowed patterns: ${opts.allowlist.join("; ")}`,
					);
				}
			} else if (verdict !== "run") {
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
					// 超时必杀：忽略 SIGTERM 的子进程不会悬挂 promise（无外部看门狗时关停会被拖住）。
					killSignal: "SIGKILL",
					signal: signal ?? undefined,
					maxBuffer: 4 * 1024 * 1024,
					encoding: "utf8",
				});
				return textResult(truncate([stdout, stderr].filter(Boolean).join("\n") || "(no output)"));
			} catch (err) {
				const e = err as { stdout?: string; stderr?: string; killed?: boolean; code?: string | number; message?: string };
				const output = [e.stderr, e.stdout, e.message].filter(Boolean).join("\n");
				if (signal?.aborted) return textResult(`ABORTED\n${truncate(output)}`);
				if (e.killed) return textResult(`TIMEOUT after ${timeoutMs}ms\n${truncate(output)}`);
				return textResult(`命令执行失败${e.code === undefined ? "" : `（退出码 ${e.code}）`}：\n${truncate(output || "(unknown error)")}`);
			}
		},
		// SAFETY: 工具对象为字面量（name/label/description/parameters/execute），结构与 SDK ToolDefinition 契约一致。
	} satisfies ToolDefinition;
}

function textResult(text: string) {
	return { content: [{ type: "text" as const, text }], details: undefined };
}
