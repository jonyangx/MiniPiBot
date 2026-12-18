import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { AppConfig } from "../config/config.ts";
import { log } from "../infra/logger.ts";
import type { BotModel } from "../agent/session.ts";

/**
 * 角色化模型解析单点（多模型自适应切换 2026-12）。
 *
 * config.json `models.vision` / `models.imageGen`（env MINIPIBOT_VISION_MODEL /
 * MINIPIBOT_IMAGEGEN_MODEL 覆盖，loadConfig 已分层）→ pi 模型目录里的 BotModel。
 *
 * 故障语义分工：配置期 fail-closed（格式非法 loadConfig 拒启）；运行期 fail-open——
 * 键缺失 / 目录无此模型 / 能力不符一律 warn + 返回 undefined，调用方回退现行为
 * （selected/runtime 模型），绝不因角色配置错误中断通话。模型目录在启动时加载一次，
 * 改角色键需重启生效（与 models.* 口径一致）。
 */

export interface RoleResolveOptions {
	/** 要求模型 input 能力声明包含该能力（vision 传 "image"）。 */
	requireInput?: "image" | "text";
	/** 日志/告警标签（"vision" / "imageGen"）。 */
	label?: string;
}

/**
 * 角色键 → 已注册 BotModel。键缺失/解析失败/目录无此模型/能力不符 → undefined（warn）。
 * 目录查询走 runtime.getModel（内存目录）。
 */
export function resolveRoleModel(
	runtime: ModelRuntime,
	roleKey: string | undefined,
	opts?: RoleResolveOptions,
): BotModel | undefined {
	const label = opts?.label ?? "model";
	if (!roleKey) return undefined;
	const sep = roleKey.indexOf("/");
	const provider = sep > 0 ? roleKey.slice(0, sep) : "";
	const id = sep > 0 ? roleKey.slice(sep + 1) : "";
	if (!provider || !id) {
		log.warn(`[model-roles] ${label} 角色键非法（应为 provider/id）:`, roleKey);
		return undefined;
	}
	let model: BotModel | undefined;
	try {
		model = runtime.getModel(provider, id) as BotModel | undefined;
	} catch (err) {
		log.warn(`[model-roles] ${label} 模型目录查询失败:`, (err as Error).message);
		return undefined;
	}
	if (!model) {
		log.warn(`[model-roles] ${label} 模型 ${roleKey} 不在模型目录中（改 models.json 后需重启）`);
		return undefined;
	}
	if (opts?.requireInput && !model.input.includes(opts.requireInput)) {
		log.warn(`[model-roles] ${label} 模型 ${roleKey} 的 input 声明为 [${model.input.join(",")}]，不含 "${opts.requireInput}"——请在 models.json 补 "input": ["text","${opts.requireInput}"]`);
		return undefined;
	}
	return model;
}

/** 图片理解视觉模型解析（config.visionModel → 目录校验 input 含 "image"）。undefined = 未配置/无效，调用方回退现行为。 */
export function resolveVisionModel(config: AppConfig, runtime: ModelRuntime): BotModel | undefined {
	return resolveRoleModel(runtime, config.visionModel, { requireInput: "image", label: "vision" });
}
/** BRD-026：独立代码评审模型解析（config.reviewModel，无额外能力要求）。undefined = 未配置/无效，评审子会话回退运行时模型。 */
export function resolveReviewModel(config: AppConfig, runtime: ModelRuntime): BotModel | undefined {
	return resolveRoleModel(runtime, config.reviewModel, { label: "review" });
}
