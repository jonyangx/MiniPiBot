/**
 * Gateway 多 caller 凭据（BRD-015 R7.1）——`MINIPIBOT_GATEWAY_CALLERS`（仅 env，config.json 零新键）。
 * 格式：JSON 数组 `[{"name":"ci-bot","tokenEnv":"CI_BOT_TOKEN","protocols":["mcp"],"skills":["a","b"]},…]`
 *   - `protocols` 缺省 = 不限协议（全部已启用协议可访问）；
 *   - `skills` 缺省 = 继承协议暴露名单不裁剪；配置则裁剪为子集（目录/agent card/MCP tools list
 *     按调用方投影，越权与名单外同路径拒绝——不泄漏存在性）；
 *   - 真实 token 在 `tokenEnv` 指向的环境变量里（未设 = 该 caller 未配置，匹配时跳过）。
 * 解析 fail-closed：非数组/缺 name/name 非法或重复/tokenEnv 非法/含 token 等明文凭据键 → throw
 * （调用方：serve 装配与 doctor 体检——凭据配置错误宁可 gateway 不可用，绝不静默降级）。
 */

/** named caller 凭据（token 永不在本结构——只有 env 变量名）。 */
export interface GatewayCaller {
	readonly name: string;
	/** 恒定时间比较用的 token 所在环境变量名 */
	readonly tokenEnv: string;
	/** 允许的协议子集（缺省 = 不限；当前白名单 a2a/mcp——新增协议在此显式扩） */
	readonly protocols?: readonly string[];
	/** 允许的 skill 子集（缺省 = 继承协议名单） */
	readonly skills?: readonly string[];
}

const CALLER_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;
const ENV_NAME_RE = /^[A-Z_][A-Z0-9_]{0,63}$/;
const SKILL_NAME_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const KNOWN_PROTOCOLS = ["a2a", "mcp"];

/** 解析 MINIPIBOT_GATEWAY_CALLERS（空/未设 → []）；非法配置 throw（fail-closed，报错指名条目）。 */
export function parseGatewayCallers(raw: string | undefined): GatewayCaller[] {
	if (raw === undefined || raw.trim() === "") return [];
	let data: unknown;
	try {
		data = JSON.parse(raw);
	} catch (err) {
		throw new Error(`MINIPIBOT_GATEWAY_CALLERS 不是合法 JSON: ${(err as Error).message}`);
	}
	if (!Array.isArray(data)) throw new Error("MINIPIBOT_GATEWAY_CALLERS 必须是 JSON 数组");
	const seen = new Set<string>();
	const out: GatewayCaller[] = [];
	for (const [i, item] of data.entries()) {
		const at = (field: string): string => `MINIPIBOT_GATEWAY_CALLERS[${i}]${field}`;
		if (!item || typeof item !== "object" || Array.isArray(item)) throw new Error(at(" 必须是对象"));
		const rec = item as Record<string, unknown>;
		// 裸 token 键显式拒绝（R7.1 安全不变量：token 永不进配置/env 值里只有间接引用）。
		for (const key of Object.keys(rec)) {
			if (/token/i.test(key) && key !== "tokenEnv") {
				throw new Error(`${at(`.${key}`)} 拒绝明文凭据：token 仅允许经 tokenEnv 引用环境变量`);
			}
		}
		const name = rec.name;
		if (typeof name !== "string" || !CALLER_NAME_RE.test(name)) {
			throw new Error(`${at(".name")} 缺失或非法（限字母/数字/连字符/下划线，≤64 字符）`);
		}
		if (seen.has(name)) throw new Error(`${at(".name")} 重复: ${name}`);
		seen.add(name);
		const tokenEnv = rec.tokenEnv;
		if (typeof tokenEnv !== "string" || !ENV_NAME_RE.test(tokenEnv)) {
			throw new Error(`${at(".tokenEnv")} 缺失或非法（须为大写环境变量名，如 CI_BOT_TOKEN）`);
		}
		let protocols: string[] | undefined;
		if (rec.protocols !== undefined) {
			if (!Array.isArray(rec.protocols) || rec.protocols.length === 0
				|| !rec.protocols.every((p) => typeof p === "string" && KNOWN_PROTOCOLS.includes(p))) {
				throw new Error(`${at(".protocols")} 仅允许 ${KNOWN_PROTOCOLS.join("/")}`);
			}
			protocols = rec.protocols as string[];
		}
		let skills: string[] | undefined;
		if (rec.skills !== undefined) {
			if (!Array.isArray(rec.skills) || rec.skills.length === 0
				|| !rec.skills.every((s) => typeof s === "string" && SKILL_NAME_RE.test(s))) {
				throw new Error(`${at(".skills")} 必须是非空 skill 名字符串数组`);
			}
			skills = [...new Set(rec.skills as string[])];
		}
		out.push({ name, tokenEnv, protocols, skills });
	}
	return out;
}

/** 该 caller 是否可访问指定协议（protocols 缺省 = 不限）。 */
export function callerAllowsProtocol(caller: GatewayCaller, protocol: string): boolean {
	return !(caller.protocols ?? []).length || (caller.protocols ?? []).includes(protocol);
}

/**
 * 该 caller 在指定协议上的生效 skill 名单（R7.1 投影单源，A2A/MCP 适配器共用）：
 * caller.skills 缺省 = 继承协议名单不裁剪；配置则取与协议名单的**交集**——caller 配置
 * 永远不可能扩权超出协议名单（skills 里的名单外名字只会被静默裁掉，doctor 负责提示）。
 * 投影纪律：目录/agent card/tools list 按此名单裁剪；越权调用与名单外**同路径拒绝**
 * （错误文案只回显生效名单，不泄漏调用方视野外的存在性）。
 */
export function callerEffectiveSkills(caller: GatewayCaller | undefined, protocolSkills: readonly string[]): string[] {
	const subset = caller?.skills;
	if (!subset || subset.length === 0) return [...protocolSkills];
	const allowed = new Set(subset);
	return protocolSkills.filter((s) => allowed.has(s));
}
