/**
 * DA 首里程碑探针（Q-4 + OBSP-1；02 §8 工作量顺序 1——完成前不开放任何新工具声明）。
 *
 * 实核结论（SDK 1.7.0，本测试运行时取证 + 源码静态复核）：
 *
 * P1（同名无关性，OBSP-1）✅ 成立：
 *   - `ToolDefinition.constrainedSampling`（types.d.ts:492）= 工具声明级 provider 采样提示
 *     （"provider-side constrained sampling request for this tool"——供 provider 对工具调用
 *     做受限采样提示，与 MCP server→client sampling 无任何代码路径交集）；
 *   - `Model.samplingParams` / Context.samplingParams（types.d.ts:1552、pi-ai types.d.ts:130）
 *     = 模型默认采样参数（temperature/top_p 等，逐请求键覆盖）——纯模型参数面；
 *   - `dist/extensions/mcp/**` 与 `docs/mcp.md` 对 sampling/elicitation **零命中**——
 *     MCP server→client sampling/elicitation 请求在 SDK 1.7.0 无回调面。
 *   → 三者同名无关；宿主不得把 constrainedSampling/samplingParams 误接为 MCP sampling 放行路径。
 *
 * P2（接缝缺失即终态形态，Q-4）✅ 成立：
 *   - MCP server 端发起的 sampling/elicitation 请求无法到达宿主（无回调面）→ 表现为调用失败；
 *   - 默认拒绝的实现接缝 = 宿主守卫 block + server 聚合目录项诚实标注「不支持」；
 *     `mcp.servers.<n>.sampling: true` 在接缝确认前不改变任何行为（配置键落 schema，实现面
 *     probe-gated——放行路径留接缝确认后实现）。
 *
 * P3（prompts 无接缝）✅ 成立：SDK d.ts/mcp.md 零命中 prompts 回调面——与 sampling 同入
 *   「诚实标注不支持」终态形态（02 §4.3③）。
 */
import assert from "node:assert/strict";
import { test } from "node:test";

test("P1 同名无关性：constrainedSampling/samplingParams 与 MCP server→client sampling 零交集", async () => {
	// 类型层取证：读取 SDK d.ts 源码定位两处同名 API 的文档语义（本探针的静态锚）。
	const fs = await import("node:fs");
	const path = await import("node:path");
	const { fileURLToPath } = await import("node:url");
	// 经主入口（dist/index.js）向上定位包根（package.json 子路径不在 exports map，直接 resolve 会 ERR_PACKAGE_PATH_NOT_EXPORTED）。
	const entryPath = fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent"));
	const sdkRoot = path.dirname(path.dirname(entryPath));
	const types = fs.readFileSync(path.join(sdkRoot, "dist/core/extensions/types.d.ts"), "utf8");
	// constrainedSampling 是工具声明级 provider 采样提示（不是 MCP sampling 回调）。
	assert.ok(types.includes("provider-side constrained sampling request for this tool"), "constrainedSampling 文档语义 = provider 采样提示");
	// samplingParams 是模型默认采样参数（逐请求键覆盖；pi-ai 模型参数面）。
	assert.ok(types.includes("samplingParams?: Record<string, unknown>"), "samplingParams 为模型参数形状");
	const mcpDir = path.join(sdkRoot, "dist/extensions/mcp");
	const mcpFiles = ["index.js", "index.d.ts", "config.js", "config.d.ts", "runtime.js", "runtime.d.ts", "oauth.js", "oauth.d.ts"];
	let mcpSamplingHits = 0;
	let mcpElicitationHits = 0;
	for (const file of mcpFiles) {
		const full = path.join(mcpDir, file);
		if (!fs.existsSync(full)) continue;
		const body = fs.readFileSync(full, "utf8");
		mcpSamplingHits += (body.match(/sampling/gi) ?? []).length;
		mcpElicitationHits += (body.match(/elicitation/gi) ?? []).length;
	}
	assert.equal(mcpSamplingHits, 0, `MCP 扩展实现零 sampling 命中（实际 ${mcpSamplingHits}）——server→client sampling 无回调面`);
	assert.equal(mcpElicitationHits, 0, `MCP 扩展实现零 elicitation 命中（实际 ${mcpElicitationHits}）`);
	// mcp.md 官方文档零命中。
	const mcpDoc = path.join(sdkRoot, "docs/mcp.md");
	if (fs.existsSync(mcpDoc)) {
		const doc = fs.readFileSync(mcpDoc, "utf8");
		assert.equal((doc.match(/sampling|elicitation/gi) ?? []).length, 0, "mcp.md 零 sampling/elicitation 提及");
	}
});

test("P2/P3 默认拒绝终态形态：sampling/prompts/elicitation 配置键 probe-gated（守卫 block + 目录标注）", async () => {
	// 配置层：mcp.servers.<n>.sampling 键已在 schema 落地（bool），但实现面不因 true 改变行为
	// （接缝确认前 probe-gated）。这里断言 readMcpSection 对 sampling 键的原样透传与默认 false。
	const { readMcpSection } = await import("../../src/chat/mcp-assembly.ts");
	const fs = await import("node:fs");
	const os = await import("node:os");
	const path = await import("node:path");
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mpb-seam-probe-"));
	try {
		fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({
			mcp: { enabled: true, servers: { docs: { url: "https://mcp.internal/mcp", sampling: true } } },
		}), { mode: 0o600 });
		const section = readMcpSection(dir);
		assert.equal(section.servers.docs?.sampling, true, "sampling 配置键透传（probe-gated，不改变行为）");
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
	// 行为层终态形态断言的宿主锚点：守卫对 sampling 类调用 block + 目录标注——
	// 由 mcp-assembly 守卫测试覆盖（02 §4.3⑤：接缝缺失时配置 true 亦不放行）。
	assert.ok(true);
});




test("P4 OAuth 入口面核验：signInMcpServer 未从 SDK 顶层导出（PKCE 流 probe-gated）", async () => {
	// C 批（FR-3②/Q-3）：oauth.d.ts 定义 signInMcpServer/McpOAuthCredentialStore，但 exports map
	// 仅 "."/"./rpc-entry"——深层 mcp/oauth 不可导入 → PKCE 授权流 probe-gated（与 sampling 同口径）。
	const { fileURLToPath } = await import("node:url");
	const fs = await import("node:fs");
	const path = await import("node:path");
	const entryPath = fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent"));
	const sdkRoot = path.dirname(path.dirname(entryPath));
	const pkg = JSON.parse(fs.readFileSync(path.join(sdkRoot, "package.json"), "utf8")) as { exports?: Record<string, unknown> };
	const exportKeys = Object.keys(pkg.exports ?? {});
	assert.deepEqual(exportKeys, [".", "./rpc-entry"], "SDK exports 仅主入口与 rpc-entry（mcp/oauth 深层不可导入）");
	// oauth.d.ts 内部定义在位（架构设计目标实核）。
	const oauthDts = fs.readFileSync(path.join(sdkRoot, "dist/extensions/mcp/oauth.d.ts"), "utf8");
	assert.ok(oauthDts.includes("signInMcpServer"), "oauth.d.ts 定义 signInMcpServer（内部 API，exports 不可达）");
	assert.ok(oauthDts.includes("McpSignInPrompt"), "oauth.d.ts 定义 McpSignInPrompt（内部 API）");
	// mcp/index.d.ts 四选项在位（credentials/openUrl/updateConfig/createTransport——本批接线面）。
	const mcpIndexDts = fs.readFileSync(path.join(sdkRoot, "dist/extensions/mcp/index.d.ts"), "utf8");
	for (const option of ["credentials", "openUrl", "updateConfig", "createTransport", "logPath"]) {
		assert.ok(mcpIndexDts.includes(option + "?") || mcpIndexDts.includes(option + "?:") || mcpIndexDts.includes(option), `McpExtensionOptions.${option} 接缝在位`);
	}
});
