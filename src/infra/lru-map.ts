/**
 * 插入序 LRU Map（F19/BRD-048 选型：访问序即近期度，零定时器）。
 * - get 命中即刷新近期度（delete + set 重插——Map 迭代序恒为插入序）；
 * - set 使条目数超上界时驱逐迭代序最前（最久未触碰）条目；
 * - delete / clear / 遍历原样透传（使用点的失败重建与清盘路径依赖此语义）。
 *
 * 驱逐安全前提（使用点自证）：缓存值不持独占资源、可由工厂从持久层重建——
 * serve.ts memoryAdmins 即如此（createMemoryAdmin 重建时 loadFromDisk 从盘恢复，
 * MEMORY.md/USER.md 是唯一真值源）。
 */
export class LruMap<K, V> extends Map<K, V> {
	private readonly cap: number;

	constructor(cap: number) {
		if (!Number.isInteger(cap) || cap < 1) throw new Error(`LruMap cap must be a positive integer, got ${cap}`);
		super();
		this.cap = cap;
	}

	override get(key: K): V | undefined {
		if (!super.has(key)) return undefined;
		const value = super.get(key) as V;
		super.delete(key);
		super.set(key, value);
		return value;
	}

	override set(key: K, value: V): this {
		if (super.has(key)) super.delete(key);
		else if (this.size >= this.cap) {
			const oldest = super.keys().next();
			if (!oldest.done) super.delete(oldest.value);
		}
		super.set(key, value);
		return this;
	}
}
