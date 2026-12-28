import { readableError } from "../infra/error-message.ts";
import type { BotModel } from "../agent/session.ts";
import { channelTag, ICON } from "./ui.ts";
import { THINKING_LEVELS, type AppConfig, type ThinkingLevelValue } from "../config/config.ts";
import { createPendingPairing, pairedAdmins } from "../config/pairing.ts";
import type { SkillReflection } from "./skill-reflection.ts";
import { diagnoseNoScriptEntry, solidifyInstalledSkill } from "./skill-reflection.ts";
import { installSkill } from "./skill-install.ts";
import { REVIEW_USAGE } from "./code-review.ts";
import { appendOrcaLockHint } from "./coding-agent.ts";
import { createMemoryCommand } from "./memory-command.ts";
import { type CorrectionLearning } from "./correction-learning.ts";
import { type CommitmentTracker } from "./commitments.ts";
import { forgetEvolution, listEvolution } from "./evolution.ts";
import { soulPath } from "./soul.ts";
import type { SkillEvolution } from "./skill-evolution.ts";
import type { ApprovalGate } from "./approval.ts";
import { formatApprovalCommand } from "./approval-cards.ts";
import { statusCommand } from "./commands-report.ts";
import type { BotCommand, CommandContext } from "./commands-report.ts";

// 契约类型与 /status 渲染群已切至 commands-report.ts；转口 re-export 保持消费方 import 面不变。
export { lifetimeUsage, formatStatusModelLine } from "./commands-report.ts";
export type { BotCommand, CommandContext } from "./commands-report.ts";

/**
 * 命令注册表：宿主直答的斜杠命令（不经 LLM、单独成轮）。
 *
 * ChatRouter 只保留生命周期（串行/排队/屏障/TTL），命令的匹配与执行在此扩展——
 * 新增命令 = 实现 BotCommand 并注入 RouterOptions.commands，不再改 router 本体。
 *
 * 不进注册表的命令（各归其位，勿混）：
 * - `/update`、`/restart`：ops.ts 的 stage-0 门禁（连 SDK 会话都不建、不受轮超时约束），
 *   在 router.handle 之前由宿主拦截；
 * - `/exit`、`/quit`：终端 REPL 本地命令（src/cli/terminal-chat.ts TerminalChat）。
 */

const CONFIG_HINT = "（配置：<stateDir>/models.json 或 minipibot setup）";
const GROUP_DENY = `${ICON.deny} 群聊不支持模型命令；请在与 bot 的单聊中使用 /models、/model。`;

function markCurrent(models: readonly { provider: string; id: string }[], current?: BotModel): string {
	return models
		.map((m) => `${m.provider}/${m.id}${current?.provider === m.provider && current.id === m.id ? " （当前）" : ""}`)
		.join("\n");
}

const newSessionCommand: BotCommand = {
	matches: (text) => text.trim() === "/new",
	barrier: true,
	execute: async (ctx) => {
		if (ctx.isGroup) return `${ICON.deny} 请在单聊中使用 /new。`;
		if (!await ctx.startNewSession?.()) return `${ICON.warn} 当前无法新建会话，请稍后重试。`;
		return "新会话已开始。";
	},
};

const codingDenied = `${ICON.deny} 编码工具仅在管理员单聊和本机终端中可用。`;

const workCommand: BotCommand = {
	matches: (text) => /^\/work(?:\s|$)/.test(text.trim()),
	barrier: true,
	execute: async (ctx, text) => {
		if (!ctx.coding || ctx.isGroup) return codingDenied;
		const alias = text.trim().slice("/work".length).trim();
		try { return alias ? ctx.coding.workspace.select(alias) : ctx.coding.workspace.status(); }
		catch (error) { return `${ICON.warn} ${readableError(error)}`; }
	},
};

// BRD-025 R2：/code 子命令（status/diff/checkpoints/resume/cancel/rollback）。
// 与自由任务文本的兼容边界：子命令词后必须紧跟词边界；参数非任务 id 形态时
// 回落自由任务解析（如「/code diff 两个模块的性能差异」仍是 pi 编码任务）。
// 注意：body 已剥 "/code" 前缀（execute 内 slice），正则只匹配子命令词。
const CODE_SUBCOMMAND = /^(list|status|diff|checkpoints|resume|cancel|rollback|verify)\b(?:\s+([\s\S]*))?$/i;
const CODE_SUB_USAGE = [
	"任务子命令：",
	"  /code list — 任务定位：本会话编码任务清单（状态/最近动作/验证结果/下一步命令，忙时可查）",
	"  /code status [任务id] — 查看最近（或指定）编码任务的恢复面",
	"  /code diff [任务id] — 逐文件变更对账（已确认/冲突/缺失/已还原）",
	"  /code checkpoints [任务id] — 检查点列表与回退可用性",
	"  /code rollback [任务id] <检查点> [--yes] — 回退预览；--yes 执行",
	"  /code resume [任务id] [--confirm] — 从已确认边界续跑（--confirm 确认漂移/未知副作用）",
	"  /code verify [任务id] [--confirm] — 执行宿主验证（外部引擎任务接入宿主验收；范围/基线变化需 --confirm）",
	"  /code cancel <任务id> — 结束任务（不再续跑）",
].join("\n");

const codeCommand: BotCommand = {
	matches: (text) => /^\/code(?:\s|$)/.test(text.trim()),
	barrier: true,
	execute: async (ctx, text) => {
		if (!ctx.coding || ctx.isGroup) return codingDenied;
		const engines = ctx.coding.availableEngines?.() ?? ["pi", "claude", "agy"];
		const body = text.trim().slice("/code".length).trim();
		if (!body) return [
			`用法：/code [--bg] <任务>（${channelTag("pi")}）或 /code --engine <${engines.join("|")}> [--spec] [--clarify] [--bg] <任务>（claude 引擎 ${channelTag("claude")} 可加 --spec 进入规格流 ${channelTag("claude", "spec")}；pi 引擎 ${channelTag("pi")} 加 --clarify 开启显式交互（子会话可 ask_user 提问）；--bg 后台异步执行秒回任务卡）`,
			CODE_SUB_USAGE,
			`需要后台异步 / 隔离分支 / 多任务并行？请用 /orca（${channelTag("orca")}，或直接说「用 orca 后台开发」）。`,
		].join("\n");
		const sub = CODE_SUBCOMMAND.exec(body);
		if (sub) {
			// 捕获组 (verb) 非可选且外层 if (sub) 已判匹配成功 ⇒ 必为 string；= "" 仅为类型面收窄（不可达分支）。
			const [, verb = "", rawArg = ""] = sub;
			const arg = rawArg.replace(/--(?:confirm|yes)\b/gi, "").trim();
			const flags = { confirm: /--confirm\b/i.test(rawArg), yes: /--yes\b/i.test(rawArg) };
			if (!ctx.coding.taskCommand) return `${ICON.warn} 任务持久化入口未启用（编码面被关闭）。`;
			// 任务 id 形态校验：非 id 形态参数一律回落自由任务流（兼容「/code resume 重构 xx」
			// 「/code diff 两个模块的性能差异」这类任务文本；空参数/纯数字检查点号按子命令处理）。
			const first = arg.split(/\s+/)[0] ?? "";
			const idLike = arg === "" || /^(ct-[0-9a-z]+-[0-9a-f]+|[0-9]+)$/i.test(first);
			if (idLike) {
				try {
					return await ctx.coding.taskCommand(verb.toLowerCase(), arg, flags);
				} catch (error) { return `${ICON.warn} ${readableError(error)}`; }
			}
			// 非 id 形态：落入下方自由任务解析（engine=pi 默认）。
		}
		// BRD-034/040/051：仅从前缀位置剥离 --spec / --clarify / --bg（避免误删任务正文中的 --bg 字样）。
		let specFlag = false;
		let clarifyFlag = false;
		let bgFlag = false;
		let rest = body;
		while (true) {
			const flag = /^--(spec|clarify|bg)(?=\s|$)\s*/i.exec(rest);
			if (!flag) break;
			const name = flag[1]!.toLowerCase();
			if (name === "spec") specFlag = true;
			else if (name === "clarify") clarifyFlag = true;
			else bgFlag = true;
			rest = rest.slice(flag[0].length);
		}
		const explicit = /^--engine(?:\s|=|$)/.test(rest);
		let engine = "pi";
		let task = rest;
		if (explicit) {
			const match = /^--engine(?:\s+|=)(\S+)(?:\s+([\s\S]+))?$/.exec(rest);
			engine = match?.[1]?.toLowerCase() ?? "";
			let afterEngine = match?.[2]?.trim() ?? "";
			while (true) {
				const flag = /^--(spec|clarify|bg)(?=\s|$)\s*/i.exec(afterEngine);
				if (!flag) break;
				const name = flag[1]!.toLowerCase();
				if (name === "spec") specFlag = true;
				else if (name === "clarify") clarifyFlag = true;
				else bgFlag = true;
				afterEngine = afterEngine.slice(flag[0].length);
			}
			task = afterEngine.trim();
		}
		if (!engines.includes(engine)) return `可用引擎为 ${engines.join("、")}。`;
		if (!task) return "请在引擎名称后写明编码任务。";
		const spec = specFlag && engine === "claude";
		if (specFlag && engine !== "claude") {
			return `${ICON.warn} --spec 规格流仅 claude 引擎支持（当前引擎 ${engine}）。`;
		}
		// BRD-051 R2②：--clarify 显式交互（pi 引擎注入 ask_user；claude 引擎交互通道本就恒开，标记为 no-op）。
		const clarify = clarifyFlag && engine === "pi";
		if ((spec || clarify) && !ctx.coding.clarifyAvailable?.()) {
			return `${ICON.warn} 交互模式需要确认通道（问题卡同步等待用户答复），当前会话不可用（需企微单聊推送通道或终端）。`;
		}
		if (bgFlag) {
			if (!ctx.coding.runBackground) {
				return `${ICON.warn} 当前会话形态不支持 --bg 后台模式（需要主动推送通道），请去掉 --bg 在前台运行。`;
			}
			try {
				return await ctx.coding.runBackground(engine, task, { spec, clarify });
			} catch (error) {
				return `${ICON.warn} ${appendOrcaLockHint(readableError(error), Boolean(ctx.orca?.bridgeEnabled))}`;
			}
		}
		try {
			// BRD-035：onProgress 贯通（claude 引擎 assistant 文本/工具名 → WeCom 流式气泡 / 终端）。
			if (engine !== "pi") {
				const tag = spec ? channelTag("claude", "spec") : channelTag(engine);
				const out = await ctx.coding.executeExternal(engine, task, { signal: ctx.signal, spec, onProgress: ctx.onProgress });
				return out.includes(tag) ? out : `${ICON.agent} ${tag}\n\n${out}`;
			}
			// BRD-003 R2 方案 A：宿主直委派 pi_code_agent 子会话（不经主会话 LLM）。
			return ctx.coding.runPi ? await ctx.coding.runPi(task, { signal: ctx.signal, onProgress: ctx.onProgress, clarify }) : "Pi 编码会话未启用。";
		} catch (error) {
			return `${ICON.warn} ${appendOrcaLockHint(readableError(error), Boolean(ctx.orca?.bridgeEnabled))}`;
		}
	},
};
const orcaDenied = `${ICON.deny} Orca 编排命令仅在管理员单聊和本机终端中可用。`;

/**
 * BRD-039 R3 + BRD-043 R2：`/orca` 只读命令 + cleanup 复合宏（宿主直答，不经 LLM）。
 * 全部 orca skill 变更编排能力仍完整保留（自然语言 + `orca_exec` 审批卡）。
 */
const orcaCommand: BotCommand = {
	matches: (text) => /^\/orca(?:\s|$)/.test(text.trim()),
	barrier: true,
	execute: async (ctx, text) => {
		if (!ctx.orca || ctx.isGroup) return orcaDenied;
		const body = text.trim().slice("/orca".length).trim();
		if (!body || /^(?:help|-h|--help)$/i.test(body)) return ctx.orca.help();
		if (/^status$/i.test(body)) {
			// BRD-043 R7①：读时对账——渲染前触发桥轮询（5s 去抖），消灭「假在途 ≤1 拍」窗口。
			await ctx.orca.readSync?.();
			return ctx.orca.status();
		}
		const tasksMatch = /^tasks(?:\s+([\s\S]*))?$/i.exec(body);
		if (tasksMatch) {
			await ctx.orca.readSync?.();
			return await ctx.orca.tasks(tasksMatch[1] ?? "");
		}
		// BRD-043 R2：僵死 worker 一键清理（变更宏经一张审批卡；仅管理员单聊会话注入 cleanup 入口）。
		const cleanupMatch = /^cleanup\s+(\S+)$/i.exec(body);
		if (cleanupMatch) {
			if (!ctx.orca.cleanup) return `${ICON.warn} 当前会话未接入清理宏（需审批模式的管理员会话）。`;
			return await ctx.orca.cleanup(cleanupMatch[1]!);
		}
		return `${ICON.warn} 未知子命令 /orca ${body.split(/\s+/)[0]}\n${ctx.orca.help()}`;
	},
};

const reviewCommand: BotCommand = {
	matches: (text) => /^\/review(?:\s|$)/.test(text.trim()),
	barrier: true,
	execute: async (ctx, text) => {
		if (!ctx.coding || ctx.isGroup) return codingDenied;
		if (!ctx.coding.review) return `${ICON.warn} 评审入口未启用（编码面被关闭）。`;
		const target = text.trim().slice("/review".length).trim();
		if (target === "--help" || target === "-h") return REVIEW_USAGE;
		try {
			return await ctx.coding.review(target, { signal: ctx.signal });
		} catch (error) { return `${ICON.warn} ${readableError(error)}`; }
	},
};

/**
 * /experience：编码经验管理（BRD-027 宿主直答，不经 LLM）。
 * 无参 = 候选与已接受条目分别呈现；accept <序号> [修改内容] 接受（可修正）；reject 拒绝；
 * forget 删除已接受条目。项目×主体隔离（root = 当前工作区，主体 = chatKey）。
 */
const EXPERIENCE_USAGE = "用法：/experience [list] · /experience accept <序号> [修改内容] · /experience reject <序号> · /experience update <序号> <修改内容> · /experience forget <序号>";
const experienceCommand: BotCommand = {
	matches: (text) => /^\/experience(?:\s|$)/.test(text.trim()),
	barrier: true,
	execute: async (ctx, text) => {
		if (!ctx.coding || ctx.isGroup) return codingDenied;
		const access = ctx.coding.experience;
		if (!access) return `${ICON.info} 编码经验入口未启用（需编码面开启且 codingExperience.enabled=1）。`;
		const arg = text.trim().slice("/experience".length).trim();
		const accept = /^accept\s+(\S+)(?:\s+([\s\S]+))?$/i.exec(arg);
		if (accept) return access.accept(ctx.key, accept[1]!, accept[2]?.trim() || undefined);
		const reject = /^reject\s+(\S+)$/i.exec(arg);
		if (reject) return access.reject(ctx.key, reject[1]!);
		const update = /^update\s+(\S+)\s+([\s\S]+)$/i.exec(arg);
		if (update && access.update) return access.update(ctx.key, update[1]!, update[2]!.trim());
		const forget = /^(?:forget|delete)\s+(\S+)$/i.exec(arg);
		if (forget) return access.forget(ctx.key, forget[1]!);
		if (arg && arg !== "list" && arg !== "-h" && arg !== "--help") return EXPERIENCE_USAGE;
		if (arg === "-h" || arg === "--help") return EXPERIENCE_USAGE;
		return access.overview(ctx.key);
	},
};

const FETCH_COMMAND = /^(?:\/fetch|\/skill:fetch-url)(?:\s|$)/;
const PAGE_REQUEST = /^(?:请(?:帮我)?\s*)?(?<verb>打开|访问|读取|阅读|总结|摘要|概括)\s*[:：]?\s*(?<url>https?:\/\/\S+?)(?:\s*[，,]\s*(?:阅读(?:正文|文字)?\s*[，,、]\s*)?(?:并\s*)?(?<summary>总结(?:一下)?|摘要|概括))?[。！]?$/i;

const fetchCommand: BotCommand = {
	matches: (text) => FETCH_COMMAND.test(text.trim()) || PAGE_REQUEST.test(text.trim()),
	barrier: true,
	execute: async (ctx, text) => {
		if (!ctx.web || ctx.isGroup) return `${ICON.deny} 网页读取仅在管理员单聊和本机终端中可用。`;
		const input = text.trim();
		const page = PAGE_REQUEST.exec(input)?.groups;
		const args = input.replace(FETCH_COMMAND, "").trim();
		const option = /^--summary(?:\s+|$)/;
		// 命名组 (?<verb>) 非可选：匹配成功必为 string；?? "" 仅为类型面收窄（不可达分支，test("") 同样 false）。
		const summarize = page ? Boolean(page.summary || /^(总结|摘要|概括)$/.test(page.verb ?? "")) : option.test(args);
		const url = page?.url ?? args.replace(option, "").trim();
		if (!/^https?:\/\/\S+$/i.test(url)) return "用法：/fetch <URL> 或 /fetch --summary <URL>";
		try {
			const content = await ctx.web.read(url);
			return summarize ? await ctx.web.summarize(content) : content;
		} catch (error) { return `${ICON.warn} ${readableError(error)}`; }
	},
};

const DOC_COMMAND = /^\/doc(?:\s|$)/;
const PACK_COMMAND = /^\/pack(?:\s|$)/;

const docCommand: BotCommand = {
	matches: (text) => DOC_COMMAND.test(text.trim()),
	barrier: true,
	execute: async (ctx, text) => {
		if (!ctx.docs || ctx.isGroup) return `${ICON.deny} 文档与压缩包读取仅在管理员单聊和本机终端中可用。`;
		const arg = text.trim().replace(DOC_COMMAND, "").trim();
		const member = /(?:^|\s)--member\s+(\S+)$/i.exec(arg)?.[1];
		const target = (member ? arg.replace(/(?:^|\s)--member\s+\S+$/i, "") : arg).trim();
		if (!target) return `${ICON.info} 用法：/doc <文件|压缩包> [--member 成员名]（支持 txt/md、docx、xlsx、pdf；zip/7z/tar/gz 列表与成员预览）`;
		try {
			return await ctx.docs.read(target, member);
		} catch (error) { return `${ICON.warn} ${readableError(error)}`; }
	},
};

const packCommand: BotCommand = {
	matches: (text) => PACK_COMMAND.test(text.trim()),
	barrier: true,
	execute: async (ctx, text) => {
		if (!ctx.docs || ctx.isGroup) return `${ICON.deny} 压缩打包仅在管理员单聊和本机终端中可用。`;
		const rest = text.trim().replace(PACK_COMMAND, "").trim();
		const [source, output] = rest.split(/\s+/).filter(Boolean);
		if (!source) return `${ICON.info} 用法：/pack <文件|目录> [输出.zip|输出.gz|输出.7z]`;
		try {
			return await ctx.docs.pack(source, output);
		} catch (error) { return `${ICON.warn} ${readableError(error)}`; }
	},
};

/**
 * /thinking：查看 / 切换思考档位（off/minimal/low/medium/high/xhigh/max），即时生效。
 * 与 /model 同构：选择按 chatKey 记忆（TTL 重建 / /new 后 router 在新会话上恢复），
 * 进程重启回到配置默认（MINIPIBOT_THINKING_LEVEL）。群聊共享会话，切换影响全群——拒绝。
 */
const thinkingCommand: BotCommand = {
	matches: (text) => /^\/thinking(?:\s|$)/.test(text.trim()),
	barrier: true,
	execute: async (ctx, text) => {
		if (ctx.isGroup) return `${ICON.deny} 群聊不支持思考档位命令；请在与 bot 的单聊中使用 /thinking。`;
		const arg = text.trim().slice("/thinking".length).trim().toLowerCase();
		const selected = ctx.getSelectedThinking?.();
		if (!arg) {
			const current = selected ?? ctx.currentThinking?.() ?? "未知";
			return `${ICON.deepThinking} 当前思考档位：${current}\n可选：${THINKING_LEVELS.join(" / ")}\n用法：/thinking <档位>（off = 关闭；即时生效，会话重建后保持）`;
		}
		const level = arg as ThinkingLevelValue;
		if (!THINKING_LEVELS.includes(level)) {
			return `${ICON.info} 未知档位：${arg}。可选：${THINKING_LEVELS.join(" / ")}`;
		}
		if (!ctx.switchThinking) return `${ICON.warn} 当前会话不支持调整思考档位。`;
		try {
			const effective = ctx.switchThinking(level);
			ctx.setSelectedThinking?.(level);
			return effective === level
				? `${ICON.ok} 已设置思考档位：${level}（即时生效）`
				: `${ICON.ok} 已设置思考档位：${level}，受模型能力限制实际生效：${effective}`;
		} catch (err) {
			return `${ICON.error} 思考档位设置失败：${readableError(err)}`;
		}
	},
};

/**
 * WeCom 新 bot 配对指令（管理员 bootstrap）。仅注入 wecom 服务形态（serve.ts），终端不需要。
 * 单聊用户发「配对」/「/pair」→ 生成 6 位配对码并回复后台执行指令；
 * 后台执行 minipibot setup channel wecom pair <code> 后该 userid 成为管理员（与 env 并集）。
 */
export function pairingCommand(config: AppConfig): BotCommand {
	return {
		matches: (text) => /^(?:\/pair|配对)$/.test(text.trim()),
		barrier: true,
		execute: async (ctx) => {
			if (ctx.isGroup) return `${ICON.deny} 群聊不支持配对；请在与 bot 的单聊中发送「配对」。`;
			const userid = ctx.fromUserid;
			if (!userid) return `${ICON.warn} 无法识别发送者，请稍后重试。`;
			// 已是管理员（env ∪ 已配对）直接告知，不生成新码。
			if (config.adminUserids.includes(userid) || pairedAdmins(config.stateDir).includes(userid)) {
				return `${ICON.ok} 你已是管理员，无需配对。`;
			}
			const { code, expiresAt } = createPendingPairing(config.stateDir, userid);
			const minutes = Math.max(1, Math.round((expiresAt - Date.now()) / 60_000));
			return [
				`${ICON.status} 配对请求已受理。请在树莓派后台执行以下指令完成配对：`,
				"",
				`minipibot setup channel wecom pair ${code}`,
				"",
				`指令 ${minutes} 分钟内有效。完成后本账号（userid：${userid}）将成为管理员；下一条消息自动启用管理员工具（发送 /new 可立即切换）。`,
			].join("\n");
		},
	};
}

/**
 * BRD-042 R1：solidify 预览的 env 声明行——披露声明键与每键当前服务 env 配置状态（process.env
 * 查询）；缺失键给「运营者将值写入 <stateDir>/.env 后重启生效」指引；无声明键返回空串（零新增文案）。
 */
function solidifyEnvPreviewLine(envKeys?: string[]): string {
	if (!envKeys?.length) return "";
	const parts = envKeys.map((key) =>
		process.env[key] !== undefined
			? `${key}（已配置）`
			: `${key}（未配置——运营者将值写入 <stateDir>/.env 后重启生效）`);
	return `声明所需 env：${parts.join("、")}`;
}

/**
 * /skill：skill 反思提案的处理（adopt/skip/never/list/install）+ skill 演化子命令（skill-evolution）。
 * 提案由 SkillReflection 主动推送给用户；adopt 批准草稿并启动后台构建；
 * 注入 evolution 时其子命令优先处理（返回 null 才回落 reflection 流程）。
 */
export function skillCommand(reflection: SkillReflection, config?: AppConfig, evolution?: SkillEvolution, approval?: ApprovalGate): BotCommand {
	return {
		matches: (text) => /^\/skill(?:\s|$)/.test(text.trim()),
		barrier: true,
		execute: async (ctx, text) => {
			const input = text.trim().slice("/skill".length).trim();
			if (evolution) {
				if (ctx.isGroup) return GROUP_DENY;
				const result = await evolution.handle({ chatKey: ctx.key, fromUserid: ctx.fromUserid ?? "",
					isGroup: ctx.isGroup, canPublish: ctx.trust === "admin" || ctx.trust === "operator" }, input, approval);
				if (result !== null) return result;
			}
			const arg = input.toLowerCase();
			if (arg === "adopt") return reflection.adopt(ctx.key);
			if (arg === "skip") return reflection.skip(ctx.key);
			if (arg === "never") return reflection.never(ctx.key);
			if (arg === "list") return `${ICON.info} 已加载 skills：${reflection.listSkills().join("、") || "（无）"}`;
			if (/^solidify(?:\s|$)/.test(arg)) {
				if (ctx.isGroup) return `${ICON.deny} 群聊不支持固化 skill；请在单聊使用。`;
				if (ctx.trust !== "admin" && ctx.trust !== "operator") {
					return `${ICON.deny} 固化 skill 是全局操作（登记执行哈希、影响后续所有会话），仅管理员可用。发送「配对」可申请管理员。`;
				}
				if (!config) return `${ICON.warn} 当前形态未接入固化器。`;
				const [, name, ...args] = arg.split(/\s+/);
				const refresh = args.includes("--refresh");
				const hashes = args.filter((item) => item !== "--refresh");
				if (!name || hashes.length > 1 || (hashes[0] && !/^[a-f0-9]{64}$/.test(hashes[0]))) {
					return `${ICON.info} 用法：/skill solidify <name> [<SHA-256>] [--refresh]`;
				}
				try {
					const outcome = solidifyInstalledSkill(config, name, { refresh, expectedHash: hashes[0], authorizedBy: ctx.key });
					if (outcome.status === "missing") return `${ICON.warn} 未找到 skill「${name}」的 SKILL.md。`;
					if (outcome.status === "no-script") {
						const detail = diagnoseNoScriptEntry(config, name);
						return `${ICON.info} skill「${name}」没有可固化的固定脚本。${detail ? `\n${detail}` : ""}`;
					}
					if (outcome.status === "preview") {
						// BRD-042 R1：声明键 + 每键配置状态随预览披露（无声明键 → 零新增文案）。
						const envLine = solidifyEnvPreviewLine(outcome.envKeys);
						return [
							`固定脚本「${name}」（入口：${outcome.entry?.relative ?? "script"}）\n${formatApprovalCommand(outcome.script!)}`,
							...(envLine ? [envLine] : []),
							"授权后，管理员会话可按来源路径和脚本哈希复用此脚本。脚本可能读写文件、启动进程或访问网络。",
							`确认授权 /skill solidify ${name} ${outcome.scriptHash}`,
							`替换旧授权 /skill solidify ${name} ${outcome.scriptHash} --refresh`,
						].join("\n\n");
					}
					if (outcome.status === "drift") return `${ICON.warn} 脚本内容或已有授权发生变化。请重新预览 /skill solidify ${name}，核对后确认授权。`;
					const refreshed = ctx.startNewSession ? await ctx.startNewSession().catch(() => false) : false;
					const syncNote = refreshed
						? "已自动刷新当前会话，可直接免审批调用。"
						: "发 /new 可在当前会话立即生效。";
					if (outcome.status === "already") return `${ICON.ok} skill「${name}」的固定脚本已授权且哈希一致。${syncNote}`;
					return `${ICON.ok} 已授权 skill「${name}」的固定脚本，SHA-256 ${outcome.scriptHash}。${syncNote}`;
				} catch (error) {
					return `${ICON.warn} 固定脚本授权失败：${readableError(error)}`;
				}
			}
			if (arg.startsWith("install")) {
				if (ctx.isGroup) return `${ICON.deny} 群聊不支持安装 skill；请在单聊使用。`;
				if (ctx.trust !== "admin" && ctx.trust !== "operator") {
					return `${ICON.deny} 安装 skill 是全局操作（写入 skills/ 目录、影响后续所有会话），仅管理员可用。发送「配对」可申请管理员。`;
				}
				if (!config) return `${ICON.warn} 当前形态未接入安装器。`;
				const source = text.trim().slice("/skill".length).trim().slice("install".length).trim();
				return await installSkill(config, source);
			}
			return reflection.showPending(ctx.key);
		},
	};
}

/**
 * /correct：纠错学习（自我进化）。
 * 无参=列出已学规则；带文本=学习一条；forget <序号>=撤销。单聊 only（规则按会话隔离）。
 */
export function correctionCommand(corrections: CorrectionLearning): BotCommand {
	return {
		matches: (text) => /^\/correct(?:\s|$)/.test(text.trim()),
		barrier: true,
		execute: async (ctx, text) => {
			if (ctx.isGroup) return `${ICON.deny} 群聊不支持纠错学习；请在单聊使用。`;
			const arg = text.trim().slice("/correct".length).trim();
			const forget = /^forget\s+(\d+)$/i.exec(arg);
			if (forget) return corrections.forget(ctx.key, Number(forget[1]));
			if (!arg) return corrections.list(ctx.key);
			return await corrections.learn(ctx.key, arg);
		},
	};
}

/**
 * /evolution：进化账本（自我进化的可解释性与回滚）。admin/operator only——账本含全局摘要。
 * BRD-029 注入 extras 后增加任务复盘子命令：feedback <任务ID> <有用|需要修正> [说明]（R6，
 * 只补充评价不覆盖宿主事实）、summary（R7 本会话复盘摘要）、pause/resume（暂停自动复盘）。
 */
export interface EvolutionExtras {
	feedback: (chatKey: string, taskId: string, rating: string, note?: string) => Promise<string>;
	summary: (chatKey: string) => Promise<string>;
	pause: (chatKey: string) => string;
	resume: (chatKey: string) => string;
}

export function evolutionCommand(config: AppConfig, extras?: EvolutionExtras): BotCommand {
	return {
		matches: (text) => /^\/evolution(?:\s|$)/.test(text.trim()),
		barrier: true,
		execute: async (ctx, text) => {
			if (ctx.isGroup) return `${ICON.deny} 群聊不支持查询进化账本。`;
			if (ctx.trust !== "admin" && ctx.trust !== "operator") {
				return `${ICON.deny} 进化账本是全局记录，仅管理员可查。发送「配对」可申请管理员。`;
			}
			const arg = text.trim().slice("/evolution".length).trim();
			const feedback = /^feedback\s+(\S+)\s+(\S+)(?:\s+([\s\S]+))?$/i.exec(arg);
			if (feedback) {
				if (!extras) return `${ICON.info} 本入口未接入任务反馈。`;
				return await extras.feedback(ctx.key, feedback[1]!, feedback[2]!, feedback[3]?.trim() || undefined);
			}
			if (arg === "summary") {
				if (!extras) return `${ICON.info} 本入口未接入任务复盘摘要。`;
				return await extras.summary(ctx.key);
			}
			if (arg === "pause") return extras ? extras.pause(ctx.key) : `${ICON.info} 本入口未接入任务复盘。`;
			if (arg === "resume") return extras ? extras.resume(ctx.key) : `${ICON.info} 本入口未接入任务复盘。`;
			const forget = /^forget\s+([0-9a-f]{8})$/i.exec(arg);
			if (forget) {
				const removed = forgetEvolution(config, forget[1]!.toLowerCase());
				return removed ? `${ICON.ok} 已移除账本记录 ${removed.id}（${removed.kind}）：${removed.summary}` : `${ICON.warn} 没有这个账本 id：${forget[1]}`;
			}
			if (arg === "soul") {
				try {
					const soul = (await import("node:fs")).readFileSync(soulPath(config), "utf8");
					return `${ICON.info} 当前 SOUL.md：

${soul.slice(0, 4000)}`;
				} catch { return `${ICON.warn} SOUL.md 尚不存在。`; }
			}
			const events = listEvolution(config, 20);
			const usage = extras
				? "子命令：/evolution feedback <任务ID> <有用|需要修正> [说明] · /evolution summary · /evolution pause|resume · /evolution forget <id>"
				: "撤销：/evolution forget <id>（账本层）；/correct forget <序号>（规则层）";
			if (!events.length) return `${ICON.info} 进化账本还是空的。我会从这些途径学习：/correct 教我规则、对话中自动提取纠正、skill 采纳、/skill install。\n${usage}`;
			return [`${ICON.info} 最近的进化（${events.length} 条，新→旧）：`, ...events.map((e) => `[${e.id}] ${e.kind}：${e.summary.slice(0, 80)}（${e.at.slice(0, 10)}）`), "", usage].join("\n");
		},
	};
}

/**
 * /commitments：托付清单（主动提醒）。无参=列出；cancel <序号>=撤销。单聊 only。
 */
export function commitmentCommand(commitments: CommitmentTracker): BotCommand {
	return {
		matches: (text) => /^\/commitments?(?:\s|$)/.test(text.trim()),
		barrier: true,
		execute: async (ctx, text) => {
			if (ctx.isGroup) return `${ICON.deny} 群聊不支持托付跟踪；请在单聊使用。`;
			const arg = text.trim().replace(/^\/commitments?/, "").trim();
			const cancel = /^cancel\s+(\d+)$/i.exec(arg);
			if (cancel) return commitments.cancel(ctx.key, Number(cancel[1]));
			return commitments.list(ctx.key);
		},
	};
}

/** 默认命令注册表。 */

export function defaultCommands(): BotCommand[] {
	return [greetingCommand, ...modelCommands(), thinkingCommand, statusCommand, newSessionCommand, createMemoryCommand(), workCommand, codeCommand, orcaCommand, reviewCommand, experienceCommand, fetchCommand, docCommand, packCommand];
}

/* ---------------- 问候直答（不调模型，2026-12-07 用户需求） ---------------- */

/** 纯问候词表（整句命中才直答；"hello world"、"你好，帮我…" 不在列——照常进模型）。 */
const GREETING_WORDS = new Set([
	"hi", "hello", "hey", "yo",
	"你好", "您好", "你好呀", "您好呀", "哈喽", "哈罗",
	"在吗", "在么", "在不在", "大家好",
]);

/** 剥除尾部标点/语气符号（"你好！！！"、"hi!"、"在吗？" 均视为纯问候）。 */
function stripGreetingTrailing(text: string): string {
	return text.replace(/[\s!！?？。，．,~～.]+$/u, "").trim();
}

/** 问候直答：单聊/群聊一致；barrier 保证忙时单独成轮立即回，不与排队消息合并。 */
const greetingCommand: BotCommand = {
	matches: (text) => {
		const stripped = stripGreetingTrailing(text.trim());
		return stripped.length > 0 && GREETING_WORDS.has(stripped.toLowerCase());
	},
	barrier: true,
	execute: async () => `${ICON.hello} 在。有活直接说!`,
};

/** /models、/model：查看/切换 minipibot 自己配置的模型。 */
export function modelCommands(): BotCommand[] {
	return [
		{
			matches: (text) => /^\/models(?:\s|$)/.test(text.trim()),
			barrier: true,
			execute: async (ctx) => {
				if (ctx.isGroup) return GROUP_DENY;
				const runtime = ctx.runtime;
				if (!runtime) return `${ICON.warn} 模型命令未启用。`;
				const current = ctx.getSelectedModel() ?? ctx.currentModel();
				if (ctx.configuredModels) {
					const configured = ctx.configuredModels();
					return `${ICON.model} 已配置模型：\n${markCurrent(configured, current) || "（无）"}\n切换：/model <provider>/<model-id>${CONFIG_HINT}`;
				}
				const models = runtime.getModels();
				return `${ICON.model} 模型目录：\n${markCurrent(models, current) || "（无模型）"}\n切换：/model <provider>/<model-id>`;
			},
		},
		{
			matches: (text) => /^\/model(?:\s|$)/.test(text.trim()),
			barrier: true,
			execute: async (ctx, text) => {
				if (ctx.isGroup) return GROUP_DENY;
				const runtime = ctx.runtime;
				if (!runtime) return `${ICON.warn} 模型命令未启用。`;
				const input = text.trim();
				const current = ctx.getSelectedModel() ?? ctx.currentModel();
				if (input === "/model") {
					return `${ICON.model} 当前模型：${current ? `${current.provider}/${current.id}` : "未选择"}\n用法：/model <provider>/<model-id>；/models 查看配置列表。`;
				}
				const match = /^\/model\s+([^/\s]+)\/(\S+)$/.exec(input);
				if (!match) return `${ICON.info} 用法：/models 或 /model <provider>/<model-id>`;
				// 捕获组 (provider)(modelId) 非可选：匹配成功必为 string；= "" 仅为类型面收窄（不可达分支，空串同样查无模型走既有文案）。
				const [, provider = "", modelId = ""] = match;
				// 只允许切换 minipibot 自己配置的模型；目录里其他模型一律拒绝。
				const configured = ctx.configuredModels?.();
				if (configured && !configured.some((m) => m.provider === provider && m.id === modelId)) {
					return `${ICON.warn} 模型 ${provider}/${modelId} 不在 minipibot 配置列表中；可用：\n${configured.map((m) => `${m.provider}/${m.id}`).join("\n") || "（无）"}\n${CONFIG_HINT}`;
				}
				const model = runtime.getModel(provider, modelId);
				if (!model) return `${ICON.warn} 模型不存在：${provider}/${modelId}；用 /models 查看配置列表。`;
				try {
					await ctx.switchModel(model);
					ctx.setSelectedModel(model);
					return `${ICON.ok} 已切换模型：${model.provider}/${model.id}`;
				} catch (err) {
					return `${ICON.error} 模型切换失败：${readableError(err)}`;
				}
			},
		},
	];
}
