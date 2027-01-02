/**
 * BRD-059 R4（P3-1）：计划 DAG 节点的**静态校验**（fail-closed，纯函数）。
 *
 * 动机（材料 L2）：模型爱写「1. 理解代码 2. 改支付调用 3. 测试 4. 提 PR」这种复述式清单——
 * 什么时候算第 1 步完成？第 2 步改哪几个文件？全答不上。把计划数据化成节点后，**在执行第一个
 * 副作用之前**就能校验：工具是否在白名单、依赖是否只引用前序（天然无环）、变更节点有没有完成判据。
 * 计划期修一个假设错误只花 1 次调用；跑到第 12 步才发现漏了模块，白烧 12 步。
 *
 * 校验只做**拒绝**，不改写计划；全部规则确定性、零模型参与。
 */
export interface PlanNode {
	id: string;
	goal: string;
	/** 只允许引用**更早**节点：这条约束同时排除环与「引用后文」两类错误，无需图遍历 */
	depends_on?: string[];
	/** 完成判据（可验证的断言，如 `pytest tests/x.py exit_code == 0`） */
	done_condition?: string;
	/** 该节点使用的工具名（缺省 = 纯思考/汇总节点，不落工具） */
	tool?: string;
	/** 输入引用（前序节点产物/文件句柄） */
	input_ref?: string;
}

export const PLAN_NODES_MAX = 10;
const ID_RE = /^[a-z0-9][a-z0-9_-]{0,39}$/;

export type PlanNodesVerdict =
	| { ok: true; nodes: PlanNode[] }
	| { ok: false; reason: string };

function text(value: unknown): string {
	return typeof value === "string" ? value.trim() : "";
}

/**
 * 校验节点数组。`allowedTools` 为当前会话实际可用工具名（缺省/空表示「不校验工具名」——
 * 供无工具面的调用方使用；有工具面时必须给，未知工具 fail-closed）。
 */
export function validatePlanNodes(raw: unknown, allowedTools?: readonly string[]): PlanNodesVerdict {
	if (!Array.isArray(raw) || raw.length === 0) return { ok: false, reason: "nodes 需要非空数组（1..10 个节点）" };
	if (raw.length > PLAN_NODES_MAX) return { ok: false, reason: `节点数超过上限 ${PLAN_NODES_MAX}` };
	const seen = new Set<string>();
	const nodes: PlanNode[] = [];
	for (let index = 0; index < raw.length; index++) {
		const item = (raw[index] && typeof raw[index] === "object" ? raw[index] : {}) as Record<string, unknown>;
		const id = text(item.id);
		if (!id) return { ok: false, reason: `第 ${index + 1} 个节点缺少 id` };
		if (!ID_RE.test(id)) return { ok: false, reason: `节点 id 非法（${id}）：仅允许小写字母/数字/下划线/连字符，≤40 字符` };
		if (seen.has(id)) return { ok: false, reason: `节点 id 重复：${id}` };
		const goal = text(item.goal);
		if (!goal) return { ok: false, reason: `节点 ${id} 缺少 goal（这一步要达成什么）` };
		if (goal.length > 200) return { ok: false, reason: `节点 ${id} 的 goal 超过 200 字符` };
		const depsRaw = Array.isArray(item.depends_on) ? item.depends_on : [];
		const dependsOn: string[] = [];
		for (const dep of depsRaw) {
			const name = text(dep);
			if (!name) continue;
			// 只允许引用更早节点：既排除自引用/环，也排除「引用后文」这类无法静态排序的计划
			if (!seen.has(name)) return { ok: false, reason: `节点 ${id} 的 depends_on 引用了不存在或未在前面的节点：${name}（只允许引用更早的节点）` };
			dependsOn.push(name);
		}
		const tool = text(item.tool);
		const doneCondition = text(item.done_condition);
		const inputRef = text(item.input_ref);
		if (tool && allowedTools && allowedTools.length > 0 && !allowedTools.includes(tool)) {
			return { ok: false, reason: `节点 ${id} 声明的工具 ${tool} 不在本会话可用工具内（可用：${allowedTools.join("、")}）` };
		}
		// 落工具的节点必须有完成判据：否则「做完了」只能靠感觉，修复循环也失去了停止条件。
		if (tool && !doneCondition) return { ok: false, reason: `节点 ${id} 使用工具 ${tool}，必须给出 done_condition（可验证的完成判据）` };
		nodes.push({
			id,
			goal,
			...(dependsOn.length ? { depends_on: dependsOn } : {}),
			...(doneCondition ? { done_condition: doneCondition } : {}),
			...(tool ? { tool } : {}),
			...(inputRef ? { input_ref: inputRef } : {}),
		});
		seen.add(id);
	}
	return { ok: true, nodes };
}

/** 单行摘要（计划卡/回执用；不含节点正文，避免把长计划塞回上下文）。 */
export function describePlanNodes(nodes: PlanNode[]): string {
	let roots = 0;
	let withTools = 0;
	for (const node of nodes) {
		if (!node.depends_on?.length) roots++;
		if (node.tool) withTools++;
	}
	return `${nodes.length} 节点（无依赖起始 ${roots} 个、落工具 ${withTools} 个，依赖仅允许指向更早节点）`;
}

/**
 * BRD-059 R4（P3-2 的静态子集）：把已校验的节点算成**执行波次**。
 *
 * 目的与边界：
 * - 只读节点（无 tool，或 tool 属只读集）在同一波里**可并行**——它们不写盘，One Writer 自然成立；
 * - **声明了变更工具的节点恒独占一波**（该波 `parallel: false`）——不引入任何新的写协调机制，
 *   「多路并行读、写收口单路」的既有约定原样保留；
 * - 依赖只允许指向更早节点（校验期已保证），因此波次可直接由「依赖的最大波次 + 1」推出，无需图遍历。
 *
 * 当前**不驱动并行执行**：执行拓扑仍是串行，本函数只用于在计划回执里披露「哪几步可以并行」，
 * 为后续接线（delegate_task 并行 + 结果按节点归并）提供确定性输入。
 */
export interface PlanWave {
	/** 本波节点 id（顺序 = 计划声明序） */
	nodes: string[];
	/** 本波是否可并行执行（全为只读节点时才 true） */
	parallel: boolean;
}

export interface PlanWaveOptions {
	/** 只读工具集（缺省为空集 ⇒ 声明了 tool 的节点一律视为变更节点，独占一波：fail-safe） */
	readOnlyTools?: readonly string[];
}

export function planWaves(nodes: PlanNode[], opts: PlanWaveOptions = {}): PlanWave[] {
	const readOnly = new Set(opts.readOnlyTools ?? []);
	const waveOf = new Map<string, number>();
	const buckets: string[][] = [];
	const bucketSerial: boolean[] = [];
	for (const node of nodes) {
		const deps = node.depends_on ?? [];
		const start = deps.reduce((max, dep) => Math.max(max, (waveOf.get(dep) ?? -1) + 1), 0);
		const isReadOnly = !node.tool || readOnly.has(node.tool);
		// 变更节点独占一波：找到本节点可用的最小「空且非串行占用」波
		let index = start;
		if (isReadOnly) {
			// 只读节点可与同波只读节点合并；若该波已被变更节点独占则顺延
			while (bucketSerial[index]) index += 1;
		} else {
			// 变更节点：必须独占，跳过已被占用的波
			while (buckets[index]?.length) index += 1;
		}
		const bucket = buckets[index] ??= [];
		bucket.push(node.id);
		bucketSerial[index] = bucketSerial[index] || !isReadOnly;
		waveOf.set(node.id, index);
	}
	return buckets.map((ids, index) => ({ nodes: ids, parallel: ids.length > 1 && !bucketSerial[index] }));
}

/** 波次摘要（回执用）：`3 波（可并行 1 波）`。 */
export function describeWaves(waves: PlanWave[]): string {
	const parallel = waves.filter((wave) => wave.parallel).length;
	return `${waves.length} 波（可并行 ${parallel} 波）`;
}
