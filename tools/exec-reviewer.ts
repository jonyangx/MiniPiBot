import { createOneShotAsk, type BotModel } from "../src/agent/session.ts";
import type { AppConfig } from "../src/config/config.ts";
import { canonicalCommandParts } from "./bash.ts";
import { hasStructuredSideEffect, parseCommandSegments } from "./risk.ts";
import { log } from "../src/infra/logger.ts";

/**
 * 自动审查判决（OpenClaw auto 模式的借鉴移植）：allow=本次放行 / deny=拒并给理由 / ask=交人工审批。
 * BRD-031 R2：判决带证据标注 basis——reviewer 的 allow 恒为 LLM 推断（确定性白名单/只读命中
 * 在更早分类器，到不了本层），basis 区分「readonly（指认只读形态）/ no-side-effect（逐段确认
 * 无副作用）/ inferred（未指认）」；deny 的 reason 必须指认风险类别。缓存与审计格式不变。
 */
export interface ExecReviewVerdict {
	verdict: "allow" | "deny" | "ask";
	reason: string;
	/** 证据标注（allow 专用语义；deny/ask 为 inferred）。宿主缺省补 inferred，不因缺失改判。 */
	basis?: "readonly" | "no-side-effect" | "inferred";
}

const ASK_VERDICT: ExecReviewVerdict = { verdict: "ask", reason: "" };

const BASIS_LABEL: Record<NonNullable<ExecReviewVerdict["basis"]>, string> = {
	readonly: "推断·只读形态",
	"no-side-effect": "推断·无副作用",
	inferred: "推断",
};

/** allow 判决的 note 证据前缀（BRD-031 R2：判决 note 必须可辨「确定性命中 vs 推断安全」）。 */
export function annotateVerdictReason(verdict: ExecReviewVerdict): ExecReviewVerdict {
	if (verdict.verdict !== "allow") return verdict;
	const basis = verdict.basis ?? "inferred";
	return { ...verdict, basis, reason: `【${BASIS_LABEL[basis]}】${verdict.reason}` };
}

/**
 * BRD-006 R2：副作用后置校验清单（宿主维护，不信任模型输出）。
 * reviewer 判 allow 但命令文本命中任一模式 → 自动升 ask（附降级理由）。
 * union 语义：env 追加只增不减（同 MINIPIBOT_SENSITIVE_PATTERNS）；空值回落默认。
 */
const DEFAULT_SIDE_EFFECT_PATTERNS = [
	"rm ", "rmdir ", "unlink ", "shred ", "truncate ",
	"mv ", "cp ", "dd ", "tee ", "chmod ", "chown ", "chgrp ", "ln ",
	">", "tee", "sed -i", "install ",
	"apt ", "apt-get ", "npm install", "npm i ", "yarn add", "pnpm add", "pip install", "pip3 install", "brew install",
	"git push", "git reset", "git checkout", "git clean", "git commit", "git rebase", "git stash",
	"curl -o", "curl --output", "wget ", "scp ", "rsync ", "sftp ",
	"ssh ", "nc ", "netcat ", "telnet ",
	"systemctl restart", "systemctl stop", "systemctl start", "systemctl enable", "systemctl disable",
	"reboot", "shutdown", "halt", "poweroff", "mkfs", "fdisk", "parted",
	"kill ", "pkill ", "killall ", "crontab ", "useradd ", "usermod ", "passwd ",
];

/** 命令文本是否命中副作用模式（大小写不敏感子串，行级拆分后逐行判）。 */
export function hasSideEffectPattern(command: string, extra: string[] = []): boolean {
	const patterns = [...DEFAULT_SIDE_EFFECT_PATTERNS, ...extra.map((p) => p.trim()).filter(Boolean)];
	const lines = command.toLowerCase().split(/[\r\n;]+/).map((line) => line.trim()).filter(Boolean);
	return patterns.some((pattern) => lines.some((line) => line.includes(pattern)));
}

/**
 * 侧效果后置校验：reviewer 判 allow 时调用——具副作用的 allow 降级为 ask（D2 裁定：不信任模型输出）。
 * BRD-014 R5 起主判定为结构化解析（程序名精确匹配——`steep` 不误判 `tee`、GET curl 不误判）；
 * env 追加清单（MINIPIBOT_EXEC_REVIEWER_SIDE_EFFECTS）保持子串 fallback（运营者显式模式不受解析器限制）。
 * 默认子串清单不再参与 allow 降级（评审修复 2026-12：裸 `tee`/`>` 子串误伤 grep committee 等只读查询）；
 * hasSideEffectPattern 保留供运营者诊断与既有测试。
 */
export function downgradeAllowIfSideEffect(
	verdict: ExecReviewVerdict,
	command: string,
	extra: string[] = [],
): ExecReviewVerdict {
	if (verdict.verdict !== "allow") return verdict;
	if (!hasStructuredSideEffect(parseCommandSegments(command), extra)) return verdict;
	const reason = `模型判 allow 但命令具副作用（写/删/装包/提交/网络外发类），已升级人工确认。原判理由：${verdict.reason || "（无）"}`;
	log.info("[exec-reviewer] allow downgraded to ask (structured side-effect)", { command: command.slice(0, 120) });
	return { verdict: "ask", reason };
}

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
				"- deny：破坏性/越权/明显不该由 bot 执行（格式化、批量删除、改系统关键配置、外传数据）——reason 里指认触发风险的具体类别（删除/覆盖写/装包改机/数据外传/越权破坏）并给更安全的替代建议",
				"- 删除/覆盖写类命令（rm/rmdir/unlink、mv 覆盖、重定向覆盖数据文件）一律 ask 或 deny，不得 allow（去沙箱后此层是 rm 的主要防线）",
				'- 证据标注 basis：allow 必须二选一——"readonly"（指认只读形态：查询/读文件/文本处理/计算）或 "no-side-effect"（逐段确认无写/删/装包/网络外发）；指认不出就判 ask，不得凭感觉 allow',
				'严格只输出：{"verdict":"allow|deny|ask","basis":"readonly|no-side-effect|inferred","reason":"不超过50字的理由（allow 的 reason 写明依据；deny 的 reason 指认风险类别）"}',
			].join("\n"));
			const start = raw.indexOf("{");
			const end = raw.lastIndexOf("}");
			if (start < 0 || end <= start) return ASK_VERDICT;
			const doc = JSON.parse(raw.slice(start, end + 1)) as Partial<ExecReviewVerdict>;
			if (doc.verdict === "allow" || doc.verdict === "deny" || doc.verdict === "ask") {
				// basis 仅 allow 携带语义（deny/ask 不需要证据标注，保持对象形状与历史一致）。
				const basis = doc.basis === "readonly" || doc.basis === "no-side-effect" || doc.basis === "inferred" ? doc.basis : "inferred";
				const parsed: ExecReviewVerdict = doc.verdict === "allow"
					? { verdict: "allow", reason: typeof doc.reason === "string" ? doc.reason.slice(0, 200) : "", basis }
					: { verdict: doc.verdict, reason: typeof doc.reason === "string" ? doc.reason.slice(0, 200) : "" };
				// deny 无理由 = 判决不可核查 → fail-closed 转人工（BRD-031 R2：deny 理由必须指认类别）。
				if (parsed.verdict === "deny" && !parsed.reason.trim()) return ASK_VERDICT;
				// BRD-006 R2：宿主后置校验——allow 但命令具副作用模式 → 升 ask（不信任模型输出）。
				const verdict = downgradeAllowIfSideEffect(parsed, command, config.execReviewerSideEffects);
				// BRD-031 R2：allow 的 note 带证据前缀（推断安全 vs 确定性命中可辨）。
				const annotated = annotateVerdictReason(verdict);
				// 审批架构 O3（审计）：每次判决留痕——可观测、可复盘（reviewer 误判可回溯）。
				log.info("[exec-reviewer] verdict", { verdict: annotated.verdict, basis: annotated.basis, command: command.slice(0, 120), reason: annotated.reason.slice(0, 80) });
				return annotated;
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
