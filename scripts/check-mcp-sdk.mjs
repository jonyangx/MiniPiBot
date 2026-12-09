#!/usr/bin/env node
/**
 * MCP SDK 升级就绪探针（BRD-021 R3.2 / Phase 2 门）。
 * 检查 npm 上最新 @modelcontextprotocol/sdk 的 dist 产物里
 * SUPPORTED_PROTOCOL_VERSIONS / LATEST_PROTOCOL_VERSION 是否已包含 2026-07-28 协议。
 * 退出码：0 = 已支持（触发 BRD-021 Phase 2 升级）；1 = 未支持（继续等待上游发行）；2 = 网络/解析失败（需人工看）。
 * 零依赖：仅 Node 内置 fetch。用法：`npm run check:mcp-sdk`。
 */
const PACKAGE = "@modelcontextprotocol/sdk";
const TARGET = "2026-07-28";
const URL = `https://unpkg.com/${PACKAGE}/dist/cjs/types.js`;

let text;
try {
	const res = await fetch(URL, { signal: AbortSignal.timeout(15_000), redirect: "follow" });
	if (!res.ok) {
		console.error(`[check-mcp-sdk] HTTP ${res.status}：${URL}`);
		process.exit(2);
	}
	text = await res.text();
} catch (error) {
	console.error(`[check-mcp-sdk] 网络失败：${error?.message ?? error}`);
	process.exit(2);
}

const latest = text.match(/LATEST_PROTOCOL_VERSION\s*=\s*["']([^"']+)["']/)?.[1];
const supportedRaw = text.match(/SUPPORTED_PROTOCOL_VERSIONS\s*=\s*\[([^\]]*)\]/)?.[1] ?? "";
// dist 数组首项常是 `exports.LATEST_PROTOCOL_VERSION` 引用而非字面量——先替换再提取，防漏检最新版。
const supported = [...supportedRaw.replace(/exports\.LATEST_PROTOCOL_VERSION/g, JSON.stringify(latest ?? ""))
	.matchAll(/["']([^"']+)["']/g)].map((m) => m[1]);
if (latest === undefined && supported.length === 0) {
	console.error("[check-mcp-sdk] 无法从 dist 产物解析协议版本常量（dist 布局可能已变，需人工核对）");
	process.exit(2);
}
console.log(`[check-mcp-sdk] latest=${latest ?? "?"}`);
console.log(`[check-mcp-sdk] supported=[${supported.join(", ")}]`);
if (latest === TARGET || supported.includes(TARGET)) {
	console.log(`[check-mcp-sdk] ✅ ${TARGET} 已获上游支持——可启动 BRD-021 Phase 2（SDK 升级 + 测试基线重写）`);
	process.exit(0);
}
console.log(`[check-mcp-sdk] ⏳ ${TARGET} 未获支持（最新 ${latest ?? "?"}）——继续 Phase 1 宿主层方案，等待上游发行`);
process.exit(1);
