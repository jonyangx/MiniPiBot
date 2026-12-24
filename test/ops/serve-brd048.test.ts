import assert from "node:assert/strict";
import { test } from "node:test";
import type { MemoryAdmin } from "../../src/chat/memory-admin.ts";
import { createMemoryAdminCache, MEMORY_ADMIN_CACHE_CAP } from "../../src/ops/serve.ts";

/**
 * BRD-048 F19：serveMain 的 memoryAdmins Map（chatKey → Promise<MemoryAdmin> 缓存）
 * 无界增长——长 uptime × 不设上限的会话 chatKey 数，缓存只增不减（评审 F19）。
 *
 * 修复选型（读访问模式后裁定 LRU 上限而非 sweeper 淘汰）：访问点是「每轮答复
 * memoryCandidates.observe 命中 persist 时 get / miss 才 set」——近期度隐含在访问
 * 序里，Map 插入序 + get 命中重插即天然 LRU，零定时器；且驱逐安全：MemoryAdmin
 * 不持独占资源，createMemoryAdmin 重建时 loadFromDisk 从盘恢复（MEMORY.md/USER.md
 * 是唯一真值源），驱逐只是一次重建成本。
 *
 * 语义保持面（本文件一并通过的用例反钉）：memoryAdminFor 失败路径 delete 后可
 * 重建、/clear（serve-inbound）clear() 清盘原样透传。
 */

const adminOf = (): Promise<MemoryAdmin> => new Promise<MemoryAdmin>(() => {});
const keyOf = (n: number): string => `bot:u:user${n}`;

test("F19：缓存超上界必须有界——超限插入驱逐最旧条目（RED：无界 Map size=6 > 上界 4）", () => {
	const cache = createMemoryAdminCache(4);
	for (let i = 0; i < 6; i++) cache.set(keyOf(i), adminOf());
	assert.ok(cache.size <= 4, `缓存无界增长（评审 F19）：插入 6 个会话后 size=${cache.size}，上界 4`);
	assert.equal(cache.has(keyOf(0)), false, "最旧条目应被驱逐");
	assert.equal(cache.has(keyOf(5)), true, "最新条目应保留");
});

test("F19：get 命中刷新近期度——被触碰的旧条目不被驱逐（LRU 非 FIFO）", () => {
	const cache = createMemoryAdminCache(3);
	for (let i = 0; i < 3; i++) cache.set(keyOf(i), adminOf());
	assert.ok(cache.get(keyOf(0)) !== undefined, "命中应返回缓存值");
	cache.set(keyOf(3), adminOf()); // 超帽插入
	assert.equal(cache.has(keyOf(0)), true, "get 触碰过的条目应保持近期");
	assert.equal(cache.has(keyOf(1)), false, "未触碰的最旧条目被驱逐");
});

test("F19：失败删除与 /clear 清盘语义保持——delete/clear 原样透传", () => {
	const cache = createMemoryAdminCache(8);
	const failing = Promise.reject(new Error("创建失败"));
	failing.catch(() => {}); // 真实链路里 memoryAdminFor 的失败 promise 由调用方 await；测试侧平抑 unhandled rejection
	cache.set(keyOf(1), failing);
	cache.set(keyOf(2), adminOf());
	cache.delete(keyOf(1)); // memoryAdminFor 失败路径：删条目让下次 get 重新触发工厂
	assert.equal(cache.has(keyOf(1)), false, "失败条目删除后应可重建");
	cache.clear(); // /clear（serve-inbound.ts）清盘路径
	assert.equal(cache.size, 0);
});

test("F19：上界常量显式导出且有据（不低于缺省会话帽、不超同库有界缓存先例过多）", () => {
	assert.equal(Number.isInteger(MEMORY_ADMIN_CACHE_CAP), true, "上界必须是整数");
	assert.ok(MEMORY_ADMIN_CACHE_CAP >= 16, "不得低于缺省并发会话帽（maxActiveSessions=16）——活跃会话的 admin 永不驱逐是底线");
	assert.ok(MEMORY_ADMIN_CACHE_CAP <= 1024, "不得超出同库进程内有界缓存先例量级（wecom msgid 去重 LRU 512）过多");
});
