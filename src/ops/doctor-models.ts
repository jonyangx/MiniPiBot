import { readableError } from "../infra/error-message.ts";
import type { AppConfig } from "../config/config.ts";
import { pairedAdmins } from "../config/pairing.ts";
import { staleLegacyFiles, validateConfigJson } from "../config/runtime-config.ts";
import { modelInputCapabilities, parseModelsJson, validateSelection } from "../config/setup.ts";
import { readMediaConfig } from "../../tools/media.ts";
import type { DoctorCheck, DoctorContext } from "./doctor-types.ts";

/** 深度模型探测（按需动态 import session.ts，保持 doctor 冷启动轻量化）。 */
export async function defaultModelProbe(config: AppConfig, apiKey?: string) {
	const { createBotRuntime } = await import("../agent/session.ts");
	const { model } = await createBotRuntime(config, apiKey, { inMemoryModelStore: true });
	return { provider: model.provider, id: model.id };
}

function collectEnvRefs(value: unknown, refs: Set<string>): void {
	if (typeof value === "string") {
		// 捕获组必参与，非空匹配时恒有定义；undefined 分支跳过（与无引用一致，原式会存入 undefined）。
		for (const m of value.matchAll(/\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?/g)) {
			const name = m[1];
			if (name !== undefined) refs.add(name);
		}
	} else if (Array.isArray(value)) {
		for (const v of value) collectEnvRefs(v, refs);
	} else if (value && typeof value === "object") {
		for (const v of Object.values(value)) collectEnvRefs(v, refs);
	}
}

/** 模型目录、凭据、深度可用性与角色化模型键（vision/imageGen/fallback）体检。 */
export async function modelDoctorChecks(config: AppConfig, ctx: DoctorContext): Promise<DoctorCheck[]> {
	const checks: DoctorCheck[] = [];
	const providerKey = `${config.modelProvider.toUpperCase()}_API_KEY`;
	const envKey = ctx.env[providerKey];
	const modelsJsonExists = ctx.exists(config.modelsJsonPath);
	let modelsJsonOk = false;
	if (modelsJsonExists) {
		try {
			const parsed = JSON.parse(ctx.readText(config.modelsJsonPath)) as { providers?: Record<string, unknown> };
			const providerCount = Object.keys(parsed.providers ?? {}).length;
			if (providerCount === 0) throw new Error("providers 为空");
			modelsJsonOk = true;
			const refs = new Set<string>();
			collectEnvRefs(parsed.providers, refs);
			const missingRefs = [...refs].filter((name) => ctx.env[name] === undefined);
			checks.push({
				id: "models-json", label: "models.json", status: missingRefs.length ? "warn" : "ok",
				detail: `${config.modelsJsonPath}（${providerCount} 个 provider）`
					+ (missingRefs.length ? `；缺失环境变量: $${missingRefs.join(", $")}` : ""),
				suggestion: missingRefs.length ? "在 env/环境变量里补上缺失的 key，或改用字面量" : undefined,
			});
		} catch (err) {
			checks.push({
				id: "models-json", label: "models.json", status: "error",
				detail: `${config.modelsJsonPath} 解析失败: ${readableError(err)}`,
				suggestion: "修正 JSON 语法（参考 deploy/models.example.json）",
			});
		}
	}
	if (!modelsJsonOk && !envKey) {
		checks.push({
			id: "model-credentials", label: "模型凭据", status: "error",
			detail: `既无 ${config.modelsJsonPath} 也无 ${providerKey}`,
			suggestion: `export ${providerKey}=sk-...，或复制 deploy/models.example.json 为 <stateDir>/models.json`,
		});
	} else if (!modelsJsonOk) {
		checks.push({ id: "model-credentials", label: "模型凭据", status: "ok", detail: `${providerKey} 已设置（无 models.json）` });
	}

	try {
		const model = await ctx.modelProbe(config, envKey);
		checks.push({ id: "model-probe", label: "模型可用", status: "ok", detail: `已解析 ${model.provider}/${model.id}` });
	} catch (err) {
		checks.push({
			id: "model-probe", label: "模型可用", status: "error",
			detail: `模型解析失败: ${readableError(err)}`,
			suggestion: "检查凭据 / MINIPIBOT_MODEL_PROVIDER+MODEL_ID / models.json 后重启",
		});
	}

	const roleDetails: string[] = [];
	let roleStatus: "ok" | "warn" = "ok";
	let roleSuggestion: string | undefined;
	const parsed = modelsJsonExists ? (() => {
		try { return parseModelsJson(ctx.readText(config.modelsJsonPath)); } catch { return null; }
	})() : null;
	if (config.visionModel) {
		const sep = config.visionModel.indexOf("/");
		const provider = sep > 0 ? config.visionModel.slice(0, sep) : "";
		const id = sep > 0 ? config.visionModel.slice(sep + 1) : "";
		const err = !parsed ? "models.json 不可读" : validateSelection(parsed, provider, id);
		if (err) {
			roleStatus = "warn";
			roleDetails.push(`vision=${config.visionModel} 无效（${err}）——图片理解回退当前模型`);
		} else {
			const caps = modelInputCapabilities(parsed!, provider, id);
			if (!caps || !caps.includes("image")) {
				roleStatus = "warn";
				roleDetails.push(`vision=${config.visionModel} 条目未声明 image 输入${caps ? `（input=[${caps.join(",")}]）` : ""}——请在 models.json 补 "input": ["text","image"]`);
				roleSuggestion = roleSuggestion ?? `编辑 ${config.modelsJsonPath}，给 ${provider} 的 ${id} 条目加 "input": ["text","image"]`;
			} else {
				roleDetails.push(`vision=${config.visionModel}（图片理解）`);
			}
		}
	}
	if (config.imageGenModel) {
		const sep = config.imageGenModel.indexOf("/");
		const provider = sep > 0 ? config.imageGenModel.slice(0, sep) : "";
		const entry = parsed?.providers[provider];
		const baseUrl = typeof entry?.baseUrl === "string" && entry.baseUrl ? entry.baseUrl : undefined;
		const rawKey = typeof entry?.apiKey === "string" ? entry.apiKey : "";
		const apiKey = rawKey.startsWith("$") ? ctx.env[rawKey.slice(1)] : rawKey;
		if (!entry || !baseUrl || !apiKey) {
			roleStatus = "warn";
			roleDetails.push(`imageGen=${config.imageGenModel} 不生效（provider 条目需 baseUrl 与可解析的 apiKey）`);
			roleSuggestion = roleSuggestion ?? `编辑 ${config.modelsJsonPath}，给 ${provider} 条目补 baseUrl/apiKey（apiKey 支持 "$ENV_NAME"）`;
		} else {
			const mediaEnabled = readMediaConfig(config.stateDir).enabled;
			if (!mediaEnabled) {
				roleStatus = "warn";
				roleDetails.push(`imageGen=${config.imageGenModel} 已配但 media.enabled=false——generate_image 不生效（计费缺省 disabled）`);
				roleSuggestion = roleSuggestion ?? "在 config.json media 段设 \"enabled\": true 开启图片生成";
			} else {
				roleDetails.push(`imageGen=${config.imageGenModel}（图片生成，额度内免审批）`);
			}
		}
	}
	if (config.fallbackModel) {
		const sep = config.fallbackModel.indexOf("/");
		const provider = sep > 0 ? config.fallbackModel.slice(0, sep) : "";
		const id = sep > 0 ? config.fallbackModel.slice(sep + 1) : "";
		const err = !parsed ? "models.json 不可读" : validateSelection(parsed, provider, id);
		if (err) {
			roleStatus = "warn";
			roleDetails.push(`fallback=${config.fallbackModel} 无效（${err}）——故障转移不可用，主模型失败即轮失败`);
			roleSuggestion = roleSuggestion ?? `检查 ${config.fallbackModel} 是否在 ${config.modelsJsonPath} 中（需重启生效）`;
		} else if (provider === config.modelProvider && id === config.modelId) {
			roleStatus = "warn";
			roleDetails.push(`fallback=${config.fallbackModel} 与主模型相同——无转移效果（跳过注册）`);
			roleSuggestion = roleSuggestion ?? "minipibot model set-fallback <provider>/<modelId> 指定与主模型不同的模型";
		} else {
			roleDetails.push(`fallback=${config.fallbackModel}（主模型不可用时故障转移，按会话黏贴）`);
		}
	}
	if (config.reviewModel) {
		const sep = config.reviewModel.indexOf("/");
		const provider = sep > 0 ? config.reviewModel.slice(0, sep) : "";
		const id = sep > 0 ? config.reviewModel.slice(sep + 1) : "";
		const err = !parsed ? "models.json 不可读" : validateSelection(parsed, provider, id);
		if (err) {
			roleStatus = "warn";
			roleDetails.push(`review=${config.reviewModel} 无效（${err}）——评审回退当前模型`);
			roleSuggestion = roleSuggestion ?? `检查 ${config.reviewModel} 是否在 ${config.modelsJsonPath} 中（需重启生效）`;
		} else {
			roleDetails.push(`review=${config.reviewModel}（独立代码评审，BRD-026）`);
		}
	}
	if (!roleDetails.length) roleDetails.push("未配置角色模型键（vision/imageGen/fallback/review）——文字与图片均走默认模型");
	checks.push({ id: "model-roles", label: "角色模型", status: roleStatus, detail: roleDetails.join("；"), suggestion: roleSuggestion });
	return checks;
}

/** runtime config.json、企业微信凭据、管理员配对与审批模式体检。 */
export function configAndAccessDoctorChecks(config: AppConfig): DoctorCheck[] {
	const checks: DoctorCheck[] = [];
	const schemaErrors = validateConfigJson(config.stateDir);
	if (schemaErrors.length) {
		checks.push({
			id: "runtime-config", label: "config.json", status: "error",
			detail: schemaErrors.join("；"),
			suggestion: "修正 config.json 的键类型后重启（fail-closed：非法配置不静默忽略）",
		});
	} else {
		const stale = staleLegacyFiles(config.stateDir);
		checks.push({
			id: "runtime-config", label: "config.json",
			status: stale.length ? "warn" : "ok",
			detail: stale.length
				? `已合并为 config.json；旧副本仍在盘上：${stale.join("、")}（确认无需回滚后可删除）`
				: "单一配置载体，schema 校验通过",
		});
	}
	const { enabled, botId, secret } = config.wecom;
	if (!enabled) {
		checks.push({ id: "wecom", label: "企业微信通道", status: "info", detail: "未启用（离线模式，仅定时任务）" });
	} else if (!botId || !secret) {
		checks.push({
			id: "wecom", label: "企业微信通道", status: "error", detail: "已启用但缺凭据",
			suggestion: "设置 WECOM_BOT_ID / WECOM_BOT_SECRET，或 MINIPIBOT_WECOM_ENABLED=0 走离线模式",
		});
	} else {
		checks.push({ id: "wecom", label: "企业微信通道", status: "ok", detail: `已启用（botId=${botId}）` });
	}
	// skill 反思双车道体检：关闭提示；轨迹阈值过低（<3）≈ 每轮都算复杂轮，LLM 调用成本高。
	if (!config.skillReflection) {
		checks.push({ id: "skill-reflection", label: "skill 反思", status: "info", detail: "已关闭（MINIPIBOT_SKILL_REFLECTION / reflection.enabled）" });
	} else if (config.skillReflectionToolCalls < 3) {
		checks.push({
			id: "skill-reflection", label: "skill 反思", status: "warn",
			detail: `轨迹反思阈值过低（reflection.toolCalls=${config.skillReflectionToolCalls}）：近半数轮次会触发一次 LLM 复盘`,
			suggestion: "调高 reflection.toolCalls（默认 10，Hermes 式事后审查的经验值）或保持轮数节奏即可",
		});
	} else {
		checks.push({ id: "skill-reflection", label: "skill 反思", status: "ok", detail: `轮数节奏 ${config.skillReflectionTurns} 轮；轨迹阈值 ${config.skillReflectionToolCalls} 次工具调用` });
	}
	return checks;
}

export function adminAndApprovalDoctorChecks(config: AppConfig): DoctorCheck[] {
	const envAdmins = config.adminUserids.length;
	const paired = pairedAdmins(config.stateDir).length;
	const hasAdmin = envAdmins + paired > 0;
	return [
		hasAdmin
			? { id: "admin", label: "管理员", status: "ok", detail: `env ${envAdmins} 个 + 配对 ${paired} 个（会话工具/审批/系统命令均需要管理员）` }
			: {
				id: "admin", label: "管理员", status: "warn",
				detail: "尚未配置任何管理员（MINIPIBOT_ADMIN_USERIDS 为空、无配对记录）——单聊会话只有 memory 工具，天气/脚本/系统命令都不可用",
				suggestion: "在单聊发送「配对」→ 按回复在后台执行 minipibot setup channel wecom pair <码>；或 .env 配 MINIPIBOT_ADMIN_USERIDS=<企微userid> 后重启",
			},
		{
			id: "approval", label: "命令审批", status: config.approvalMode === "admin" ? "ok" : "info",
			detail: `approvalMode=${config.approvalMode}${config.approvalMode === "off" ? "（白名单外命令直接拒绝；run_shell_script 不注入）" : "（run_shell_script 脚本审批执行可用）"}`,
		},
	];
}
