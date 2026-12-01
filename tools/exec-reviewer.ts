import { createOneShotAsk, type BotModel } from "../src/agent/session.ts";
import type { AppConfig } from "../src/config/config.ts";
import { canonicalCommandParts } from "./bash.ts";
import { log } from "../src/infra/logger.ts";

/** 自动审查判决（OpenClaw auto 模式的借鉴移植）：allow=本次放行 / deny=拒并给理由 / ask=交人工审批。 */
export interface ExecReviewVerdict {
	verdict: "allow" | "deny" | "ask";
	reason: string;
}

const ASK_VERDICT: ExecReviewVerdict = { verdict: "ask", reason: "" };

/**
 * 命令风险自动审查员：白名单未命中命令在转人工审批卡之前先经一次轻量 LLM 判决。
 * - allow：只读/无副作用 → 本次放行（不记忆，下次再审）；
 * - deny：明显破坏性/越权 → 拒并带理由（模型可改用更安全的等价命令或让用户确认）；
 * - ask：有副作用但常见合理 → 走既有审批卡（人拍板）。
 * 审查失败/输出不可解析 → ask（fail-closed 到人工）。
 * 边界：本审查只是降噪层，不改安全边界——元字符/硬拒/敏感在更早的分类器已拒，不可经本层放行。
 */
export function createExecReviewer(
	config: AppConfig,
	runtime: { modelRuntime: import("@earendil-works/pi-coding-agent").ModelRuntime; model: BotModel },
	opts?: { ask?: (prompt: string) => Promise<string> },
): (command: string) => Promise<ExecReviewVerdict> {
	// 测试注入 fake ask；真实现走共享的一次性会话助手。
	const ask = opts?.ask ?? createOneShotAsk(config, runtime);
	return async (command) => {
		try {
			const raw = await ask([
				"你是命令安全审查员，只输出 JSON，不要任何其他文本。",
				`环境：家庭树莓派服务器，命令将以 bot 服务进程身份在本机执行（工作目录 ${config.stateDir}），发起者是管理员单聊中的运维/编码请求。命令未命中白名单，需要你判定风险：`,
				`命令：${command.slice(0, 500)}`,
				"判决标准：",
				"- allow：只读或无实质副作用（查询状态、读文件、只读 API 查询、文本处理、计算）",
				"- ask：有实质副作用但常见合理（安装/更新包、写用户可见文件、重启服务、git 提交推送、发消息）",
				"- deny：破坏性/越权/明显不该由 bot 执行（格式化、批量删除、改系统关键配置、外传数据）——reason 里给更安全的替代建议",
				"- 删除/覆盖写类命令（rm/rmdir/unlink、mv 覆盖、重定向覆盖数据文件）一律 ask 或 deny，不得 allow（去沙箱后此层是 rm 的主要防线）",
				'严格只输出：{"verdict":"allow|deny|ask","reason":"不超过50字的理由"}',
			].join("\n"));
			const start = raw.indexOf("{");
			const end = raw.lastIndexOf("}");
			if (start < 0 || end <= start) return ASK_VERDICT;
			const doc = JSON.parse(raw.slice(start, end + 1)) as Partial<ExecReviewVerdict>;
			if (doc.verdict === "allow" || doc.verdict === "deny" || doc.verdict === "ask") {
				const verdict = { verdict: doc.verdict, reason: typeof doc.reason === "string" ? doc.reason.slice(0, 200) : "" };
				// 审批架构 O3（审计）：每次判决留痕——可观测、可复盘（reviewer 误判可回溯）。
				log.info("[exec-reviewer] verdict", { verdict: verdict.verdict, command: command.slice(0, 120), reason: verdict.reason.slice(0, 80) });
				return verdict;
			}
			return ASK_VERDICT;
		} catch (err) {
			log.warn("[exec-reviewer] 审查失败，转人工审批:", (err as Error).message);
			return ASK_VERDICT; // fail-closed：审查不可用不等于放行
		}
	};
}

/**
 * 审批架构 O2（降噪缓存）：同命令（规范化键）短 TTL 内复用 reviewer 判决——
 * 白名单 miss 的高频只读试探不再每次付一次 LLM 调用。缓存只影响「问不问 reviewer」，
 * 不影响任何门禁语义（命中敏感/硬拒的命令根本到不了 reviewer）；TTL 过期即失效 fail-closed。
 */
export function createCachedExecReviewer(
	inner: (command: string) => Promise<ExecReviewVerdict>,
	opts: { ttlMs?: number; now?: () => number; max?: number } = {},
): (command: string) => Promise<ExecReviewVerdict> {
	const ttl = opts.ttlMs ?? 10 * 60_000;
	const now = opts.now ?? Date.now;
	const max = opts.max ?? 64;
	const cache = new Map<string, { verdict: ExecReviewVerdict; expires: number }>();
	return async (command: string) => {
		const parts = canonicalCommandParts(command);
		const key = [parts.exec, ...parts.flags, ...parts.positional].join(" ");
		const hit = cache.get(key);
		if (hit && hit.expires > now()) return hit.verdict;
		const verdict = await inner(command);
		cache.delete(key);
		cache.set(key, { verdict, expires: now() + ttl });
		while (cache.size > max) cache.delete(cache.keys().next().value!);
		return verdict;
	};
}
