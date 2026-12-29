import { readableError } from "../infra/error-message.ts";
/**
 * setup 分步配置向导（provider / 模型 / 角色键）——`minipibot setup` 在交互终端（TTY）
 * 直接运行时进入；每步改动即时经领域函数落盘（addProvider/ensureModel/setModel/
 * setRoleModel/enableModel/removeProvider），向导只做菜单渲染、逐字段提问与校验重问。
 * 零外部依赖（node:readline/promises）；非 TTY / --json 保持旧一次性命令行为。
 */
import path from "node:path";
import { createInterface } from "node:readline/promises";
import { ICON, STATE } from "../chat/ui.ts";
import { EXIT, type CliContext, type CliIo } from "./framework.ts";
import {
	addProvider,
	enableModel,
	ensureModel,
	listModels,
	providerModelIds,
	readModelsJson,
	readEnabledModels,
	removeProvider,
	setModel,
	setRoleModel,
	validateBaseUrl,
	validateModelId,
	validateProviderName,
	type ModelSpec,
	type ProviderEntry,
} from "../config/setup.ts";
import { readConfigJson } from "../config/runtime-config.ts";
import { setConfigKey } from "./commands/config.ts";

/** pi models.json 支持的 API 协议（pi docs/models.md、providers.md 口径；缺省 openai-completions）。 */
const KNOWN_APIS = ["openai-completions", "openai-responses", "anthropic-messages", "google-generative-ai"];

/** 分步向导的行输入封装；EOF / Ctrl-C / 流关闭统一为 null = 中止向导。
 *  自建行队列而非 rl.question()：预写入/粘贴的多行输入在无 pending 提问时到达也不会丢行。 */
class Prompter {
	private readonly rl: ReturnType<typeof createInterface>;
	private readonly out: NodeJS.WritableStream;
	private readonly queue: string[] = [];
	private waiter: ((line: string | null) => void) | null = null;
	private closed = false;

	constructor(io: CliIo) {
		this.rl = createInterface({ input: io.stdin, output: io.stdout as never });
		this.out = io.stdout;
		this.rl.on("line", (line: string) => {
			if (this.waiter) {
				const resolve = this.waiter;
				this.waiter = null;
				resolve(line);
			} else {
				this.queue.push(line);
			}
		});
		this.rl.on("SIGINT", () => this.rl.close());
		this.rl.on("close", () => {
			this.closed = true;
			if (this.waiter) {
				const resolve = this.waiter;
				this.waiter = null;
				resolve(null);
			}
		});
	}

	line(text: string): void {
		this.out.write(`${text}\n`);
	}

	/** 单行输入；校验失败显示错误并重问。返回 null 表示用户中止（EOF/SIGINT/流关闭）。 */
	async ask(question: string, opts?: { def?: string; validate?: (v: string) => string | null }): Promise<string | null> {
		const suffix = opts?.def !== undefined ? `（回车 = ${opts.def || "跳过"}）` : "";
		for (;;) {
			const raw = await this.read(`${question}${suffix}: `);
			if (raw === null) return null;
			const value = raw.trim();
			if (!value && opts?.def !== undefined) return opts.def;
			const err = opts?.validate?.(value) ?? null;
			if (err) {
				this.line(`  ${STATE.failed} ${err}`);
				continue;
			}
			return value;
		}
	}

	/** 是/否确认（回车取默认）；null = 中止。 */
	async confirm(question: string, defYes: boolean): Promise<boolean | null> {
		const suffix = defYes ? "（Y/n）" : "（y/N）";
		for (;;) {
			const raw = await this.read(`${question}${suffix}: `);
			if (raw === null) return null;
			const v = raw.trim().toLowerCase();
			if (!v) return defYes;
			if (["y", "yes", "是"].includes(v)) return true;
			if (["n", "no", "否"].includes(v)) return false;
			this.line(`  ${STATE.failed} 请输入 y 或 n`);
		}
	}

	/** 打印编号列表并要求选择序号；单项时回车即选。返回下标；null = 中止。 */
	async choose(question: string, items: string[]): Promise<number | null> {
		this.line("");
		items.forEach((it, i) => this.line(`  ${i + 1}) ${it}`));
		for (;;) {
			const raw = await this.read(`${question}${items.length === 1 ? "（回车 = 1）" : ""}: `);
			if (raw === null) return null;
			const v = raw.trim();
			if (!v && items.length === 1) return 0;
			const n = Number(v);
			if (Number.isInteger(n) && n >= 1 && n <= items.length) return n - 1;
			this.line(`  ${STATE.failed} 请输入 1-${items.length} 的序号`);
		}
	}

	close(): void {
		this.rl.close();
	}

	/** 单行读取：优先消费队列（含 EOF 前已缓冲的多行输入），队列空且流已关闭才返回 null。 */
	private read(promptText: string): Promise<string | null> {
		this.out.write(promptText);
		const buffered = this.queue.shift();
		if (buffered !== undefined) return Promise.resolve(buffered);
		if (this.closed) return Promise.resolve(null);
		return new Promise((resolve) => {
			this.waiter = resolve;
		});
	}
}

/** 当前角色化配置概览（默认模型 / vision / imageGen / 计费门）。 */
function statusLines(ctx: CliContext): string[] {
	const config = ctx.config;
	let mediaEnabled = false;
	try {
		const doc = readConfigJson(config.stateDir) as { media?: { enabled?: unknown } };
		mediaEnabled = doc.media?.enabled === true;
	} catch {
		/* config.json 缺失/损坏 = 默认关 */
	}
	const enabled = readEnabledModels(config.stateDir);
	return [
		`默认模型: ${config.modelProvider}/${config.modelId}`,
		`视觉模型 models.vision: ${config.visionModel ?? "（未设置）"}`,
		`图片生成 models.imageGen: ${config.imageGenModel ?? "（未设置）"}`,
		`故障转移 models.fallback: ${config.fallbackModel ?? "（未设置）"}`,
		`代码评审 models.review: ${config.reviewModel ?? "（未设置）"}`,
		`图片生成计费门 media.enabled: ${mediaEnabled ? "true" : "false"}`,
		`生效列表（/models 可见）: ${enabled.length ? enabled.join("、") : "（未显式启用——回退整个 models.json 目录）"}`,
	];
}

/** 主菜单文本。 */
function menuText(): string {
	return [
		"操作菜单（每步改动即时保存）:",
		"  1) 添加 provider（OpenAI 兼容端点 / Ollama / vLLM / 代理）",
		"  2) 为已有 provider 添加模型",
		"  3) 设置默认模型（MINIPIBOT_MODEL_PROVIDER/MINIPIBOT_MODEL_ID）",
		"  4) 设置视觉模型（config.json models.vision，带图轮图片理解）",
		"  5) 设置图片生成模型（config.json models.imageGen，media 工具 generate_image）",
		"  6) 设置故障转移模型（config.json models.fallback，主模型不可用时转移）",
		"  7) 移除 provider",
		"  q) 退出",
	].join("\n");
}

/** 逐个模型收集：模型 id 行（逗号分隔）+ 每个模型的图片输入能力。返回非空规格列表；null = 中止。 */
async function collectModels(p: Prompter, label: string): Promise<ModelSpec[] | null> {
	for (;;) {
		const raw = await p.ask(`${label}（多个用逗号分隔，如 qwen2.5-coder:7b, MiniMax-H3-Image）`, {
			validate: (v: string): string | null => {
				const ids = v.split(",").map((s) => s.trim()).filter(Boolean);
				if (!ids.length) return "至少需要一个模型 id";
				for (const id of ids) {
					const err = validateModelId(id);
					if (err) return err;
				}
				return null;
			},
		});
		if (raw === null) return null;
		const ids = raw.split(",").map((s) => s.trim()).filter(Boolean);
		const specs: ModelSpec[] = [];
		for (const id of ids) {
			const vision = await p.confirm(`模型 ${id} 支持图片输入（视觉，写 pi 原生 "input":["text","image"]）?`, false);
			if (vision === null) return null;
			specs.push(vision ? { id, input: ["text", "image"] } : { id });
		}
		return specs;
	}
}

/** 编号选择 provider（models.json 现有条目）；无 provider 时提示先添加。 */
async function pickProvider(ctx: CliContext, p: Prompter): Promise<{ name: string; entry: ProviderEntry } | null> {
	const doc = readModelsJson(ctx.config.modelsJsonPath);
	const names = Object.keys(doc?.providers ?? {});
	if (!names.length) {
		p.line(`  ${STATE.failed} models.json 还没有任何 provider——先用菜单 1 添加`);
		return null;
	}
	const idx = await p.choose("选择 provider", names);
	if (idx === null) return null;
	const name = names[idx]!;
	return { name, entry: doc!.providers[name]! };
}

/** 选择 provider 下一个模型（带 input 能力标注）；无模型时提示。 */
async function pickModel(p: Prompter, providerName: string, entry: ProviderEntry): Promise<string | null> {
	const ids = providerModelIds(entry);
	if (!ids.length) {
		p.line(`  ${STATE.failed} provider "${providerName}" 下还没有模型——用菜单 2 添加`);
		return null;
	}
	const labels = ids.map((id) => {
		const models = Array.isArray(entry.models) ? entry.models : [];
		const declared = models.find((m) => typeof m === "object" && m && (m as { id: unknown }).id === id) as { input?: unknown } | undefined;
		const input = Array.isArray(declared?.input) ? (declared!.input as string[]).join(",") : "text";
		return `${id}  [input: ${input}]`;
	});
	const idx = await p.choose("选择模型", labels);
	if (idx === null) return null;
	return ids[idx]!;
}

/** 添加 provider 全流程：名称 → baseUrl → apiKey → 协议 → 模型（含视觉声明）→ 角色键跟问。 */
async function flowAddProvider(ctx: CliContext, p: Prompter): Promise<void> {
	const config = ctx.config;
	const modelsPath = config.modelsJsonPath;
	const envFile = path.join(config.stateDir, ".env");
	const name = await p.ask("provider 名称（字母/数字/_ . -，如 ollama / minimax / my-proxy）", { validate: validateProviderName });
	if (name === null) return;
	if (readModelsJson(modelsPath)?.providers[name]) {
		p.line(`  ℹ provider "${name}" 已存在——同名字段将合并（不覆盖未给出的字段）`);
	}
	const baseUrl = await p.ask("baseUrl（OpenAI 兼容 API 地址，如 https://api.minimaxi.com/v1 或 http://localhost:11434/v1）", { validate: validateBaseUrl });
	if (baseUrl === null) return;
	const apiKey = await p.ask("apiKey（推荐填 $ENV_VAR 引用环境变量避免明文落盘；本地服务无鉴权可留空）");
	if (apiKey === null) return;
	const api = await p.ask(`API 协议（可选: ${KNOWN_APIS.join(" / ")}）`, { def: "openai-completions" });
	if (api === null) return;
	const specs = await collectModels(p, "模型 id");
	if (specs === null || !specs.length) return;
	const result = addProvider(modelsPath, name, {
		baseUrl,
		apiKey: apiKey || undefined,
		api: api || undefined,
		models: specs,
	});
	p.line(`\n${ICON.ok} ${result.summary}`);
	// 向导里显式录入的模型 = 显式启用（与 --add-model 同语义），全部进生效列表。
	for (const s of specs) enableModel(config.stateDir, name, s.id);
	p.line(`   已启用进生效列表（config.json models.enabled）: ${specs.map((s) => `${name}/${s.id}`).join("、")}`);

	// 跟问 1：默认模型（setModel 写 .env）。
	const ids = specs.map((s) => s.id);
	if (await p.confirm(`把 ${name} 下的模型设为默认模型?`, true) === true) {
		const idx = await p.choose("选择默认模型", ids);
		if (idx !== null) {
			p.line(`${ICON.ok} ${setModel(modelsPath, envFile, name, ids[idx]!).summary}`);
		}
	}
	// 跟问 2：视觉模型（仅当有模型声明了图片输入）。
	const visionIds = specs.filter((s) => s.input?.includes("image")).map((s) => s.id);
	if (visionIds.length && await p.confirm("设为视觉模型（config.json models.vision，管理员单聊带图轮自动识图）?", true) === true) {
		const idx = await p.choose("选择视觉模型", visionIds);
		if (idx !== null) {
			p.line(`${ICON.ok} ${setRoleModel(config.stateDir, "vision", modelsPath, name, visionIds[idx]!).summary}`);
		}
	}
	// 跟问 3：图片生成模型（media provider 需要 provider 条目有 baseUrl+apiKey）。
	if (apiKey && await p.confirm("设为图片生成模型（config.json models.imageGen，media 工具 generate_image 使用）?", false) === true) {
		const idx = await p.choose("选择图片生成模型", ids);
		if (idx !== null) {
			p.line(`${ICON.ok} ${setRoleModel(config.stateDir, "imageGen", modelsPath, name, ids[idx]!).summary}`);
			await offerMediaGate(ctx, p);
		}
	}
}

/** media.enabled 计费门跟问（未开启时提供一键开启——费用动作默认关闭，向导也不例外）。 */
async function offerMediaGate(ctx: CliContext, p: Prompter): Promise<void> {
	let enabled = false;
	try {
		const doc = readConfigJson(ctx.config.stateDir) as { media?: { enabled?: unknown } };
		enabled = doc.media?.enabled === true;
	} catch {
		/* 缺失 = 未开启 */
	}
	if (enabled) return;
	if (await p.confirm("开启 media.enabled（图片生成计费门——开启后聊天内 generate_image 在额度内计费调用云 API）?", false) === true) {
		p.line(`${ICON.ok} ${setConfigKey(ctx.config, "media.enabled", true).summary}`);
	}
}

/** 为已有 provider 添加模型（ensureModel + enableModel）。 */
async function flowAddModel(ctx: CliContext, p: Prompter): Promise<void> {
	const config = ctx.config;
	const picked = await pickProvider(ctx, p);
	if (picked === null) return;
	const specs = await collectModels(p, `为 ${picked.name} 添加模型 id`);
	if (specs === null || !specs.length) return;
	for (const s of specs) {
		const r = ensureModel(config.modelsJsonPath, picked.name, s.id, { input: s.input });
		enableModel(config.stateDir, picked.name, s.id);
		p.line(`${ICON.ok} ${r.summary}\n   已启用进生效列表（config.json models.enabled）: ${picked.name}/${s.id}`);
	}
	if (await p.confirm("把刚添加的模型设为默认模型?", false) === true) {
		const ids = specs.map((s) => s.id);
		const idx = await p.choose("选择默认模型", ids);
		if (idx !== null) {
			p.line(`${ICON.ok} ${setModel(config.modelsJsonPath, path.join(config.stateDir, ".env"), picked.name, ids[idx]!).summary}`);
		}
	}
}

/** 通用「选 provider → 选模型 → 设角色」流程（default = setModel，其余 = setRoleModel）。 */
async function flowPickAndApply(ctx: CliContext, p: Prompter, role: "default" | "vision" | "imageGen" | "fallback"): Promise<void> {
	const config = ctx.config;
	const picked = await pickProvider(ctx, p);
	if (picked === null) return;
	const modelId = await pickModel(p, picked.name, picked.entry);
	if (modelId === null) return;
	if (role === "default") {
		p.line(`${ICON.ok} ${setModel(config.modelsJsonPath, path.join(config.stateDir, ".env"), picked.name, modelId).summary}`);
		enableModel(config.stateDir, picked.name, modelId);
		p.line(`   已启用进生效列表（config.json models.enabled）: ${picked.name}/${modelId}`);
		return;
	}
	p.line(`${ICON.ok} ${setRoleModel(config.stateDir, role, config.modelsJsonPath, picked.name, modelId).summary}`);
	if (role === "imageGen") await offerMediaGate(ctx, p);
}

/** 移除 provider（确认后经 removeProvider 落盘；yes flag 跳过确认）。 */
async function flowRemoveProvider(ctx: CliContext, p: Prompter): Promise<void> {
	const picked = await pickProvider(ctx, p);
	if (picked === null) return;
	if (!ctx.flags.yes) {
		const answer = await p.confirm(`移除 provider "${picked.name}"（配置不可恢复，模型文件不动）`, false);
		if (answer === null) return;
		if (!answer) {
			p.line("已取消。");
			return;
		}
	}
	p.line(`${ICON.ok} ${removeProvider(ctx.config.modelsJsonPath, picked.name).summary}`);
}

/**
 * setup 交互向导主循环：欢迎态（models.json 概览 + 当前角色键状态）→ 菜单 → 各流程。
 * 任一步中止（EOF/Ctrl-C）即优雅退出；已保存步骤保持生效。
 */
export async function runSetupWizard(ctx: CliContext): Promise<number> {
	const p = new Prompter(ctx.io);
	const out = ctx.io.stdout;
	const write = (text: string): void => { out.write(`${text}\n`); };
	try {
		write(`${ICON.compass} MiniPiBot 模型配置向导（provider / 模型 / 视觉与图片生成角色键）\n`);
		write(listModels(ctx.config.modelsJsonPath).summary);
		write("");
		for (const line of statusLines(ctx)) write(line);
		write("");
		for (;;) {
			write(menuText());
			const sel = await p.ask("请选择");
			if (sel === null || sel.toLowerCase() === "q") break;
			try {
				switch (sel.trim()) {
					case "1": await flowAddProvider(ctx, p); break;
					case "2": await flowAddModel(ctx, p); break;
					case "3": await flowPickAndApply(ctx, p, "default"); break;
					case "4": await flowPickAndApply(ctx, p, "vision"); break;
					case "5": await flowPickAndApply(ctx, p, "imageGen"); break;
					case "6": await flowPickAndApply(ctx, p, "fallback"); break;
					case "7": await flowRemoveProvider(ctx, p); break;
					default: write(`  ${STATE.failed} 无效选择——输入 1-7 的数字或 q 退出`);
				}
			} catch (err) {
				// 领域校验失败（如 vision 条目未声明 image）就地回显，回到菜单（fail-closed 可见，不中断向导）。
				write(`  ${STATE.failed} 操作失败: ${readableError(err)}`);
			}
			write("");
		}
		write("向导结束。已保存的改动即时写入配置文件：");
		write(`  models.json: ${ctx.config.modelsJsonPath}`);
		write(`  .env / config.json: ${path.join(ctx.config.stateDir, ".env")}、${path.join(ctx.config.stateDir, "config.json")}`);
		write("重启服务（minipibot restart）或重新运行 minipibot chat 生效；体检: minipibot doctor");
		return EXIT.ok;
	} finally {
		p.close();
	}
}
