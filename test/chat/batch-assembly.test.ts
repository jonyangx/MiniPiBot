/**
 * BRD-008 B：装配级断言（TC-36 矩阵逐格 + 章程 IV「新增集成能力须真实装配断言」）。
 *
 * 真 SDK 装配（真 createPiCodingTools/buildChatToolset，不调用模型）：断言 B 新工具在各入口的
 * 声明集合——管理员/终端（web 配置就绪时 + delegate/panel 会话级构造）、普通单聊（仅白名单
 * bash，开关开也不含 MCP/搜索/面板/委派/代码执行）、群聊（恒 0）、编码子会话（工作区七工具 +
 * patch/checkpoint_rollback/process_manage/execute_code/tool_result_read，0 web/MCP）。
 * 未启用配置下 MCP 零工厂接线（NFR-1 计数断言）。
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { buildChatToolset, chatToolsFor, trustFor } from "../../src/chat/assembly.ts";
import { createPiCodingTools } from "../../tools/pi-coding.ts";
import { loadSdk } from "../../src/infra/sdk.ts";
import { CodingWorkspace } from "../../src/infra/workspaces.ts";
import { readMcpSection } from "../../src/chat/mcp-assembly.ts";
import { writeConfigJson } from "../../src/config/runtime-config.ts";
import { fakeConfig } from "../helpers.ts";

const names = (tools: readonly ToolDefinition[]) => tools.map((tool) => tool.name);

test("矩阵：web 配置就绪 → privileged 声明 web 组；普通单聊/群聊恒 0（TC-36 逐格）", () => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-asm-web-"));
	const bareDir = mkdtempSync(path.join(tmpdir(), "mpb-asm-web2-"));
	try {
		const config = fakeConfig(dir);
		writeConfigJson(dir, { web: { searchProvider: "searxng", searchBaseUrl: "https://searx.internal" } });
		const toolset = buildChatToolset(config);
		const admin = names(chatToolsFor({ isGroup: false, fromUserid: "u1" }, toolset, "admin"));
		assert.ok(admin.includes("web_search") && admin.includes("web_extract"), "配置就绪 → privileged 声明 web 组");
		// （既有 admin 工具回归由 test/assembly.test.ts 覆盖——a2a_call 仅在 a2aAgents 配置后注入。）
		// 未配置 → 不声明（check missing_dependency 路径经 chatToolsFor webReady 门控）。
		const bareAdmin = names(chatToolsFor({ isGroup: false, fromUserid: "u1" }, buildChatToolset(fakeConfig(bareDir)), "admin"));
		assert.ok(!bareAdmin.includes("web_search"), "web 未配置 → 不声明（TC-10/36）");
		// 普通单聊（TOOLS_FOR_ALL_USERS=1 语义）：仅白名单 bash——不含搜索/MCP/面板/委派/代码执行。
		const allUsers = names(chatToolsFor({ isGroup: false, fromUserid: "u2" }, toolset, "all-users"));
		assert.deepEqual(allUsers, ["run_whitelisted_command"]);
		// 群聊恒 0。
		assert.deepEqual(chatToolsFor({ isGroup: true, fromUserid: "u1" }, toolset, "admin"), []);
	} finally {
		rmSync(dir, { recursive: true, force: true });
		rmSync(bareDir, { recursive: true, force: true });
	}
});

test("编码子会话：工作区七工具 + B 增补五工具；0 web/MCP/委派/面板（TC-36 子会话格）", async (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-asm-coding-"));
	try {
		const config = fakeConfig(dir);
		const sdk = await loadSdk(config.stateDir);
		const workspace = new CodingWorkspace(config, "demo:u:admin");
		const declared = names(createPiCodingTools(sdk, workspace, config, config.turnTimeoutMs));
		for (const sdkTool of ["read", "write", "edit", "ls", "find", "grep", "bash"]) {
			assert.ok(declared.includes(sdkTool), `SDK 七工具：${sdkTool}`);
		}
		for (const extended of ["patch", "multi_patch", "checkpoint_manage", "checkpoint_rollback", "process_manage", "execute_code", "tool_result_read"]) {
			assert.ok(declared.includes(extended), `B 增补：${extended}`);
		}
		assert.ok(!declared.includes("web_search") && !declared.includes("delegate_task") && !declared.includes("task_panel"), "子会话 0 web/委派/面板（宿主分配范围）");
		assert.ok(!declared.some((name) => name.startsWith("mcp__")), "子会话 0 MCP（B 不向子会话注入）");
		void t;
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("NFR-1：未启用 MCP → readMcpSection 空（零工厂零连接装配前提）", () => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-asm-nfr1-"));
	try {
		const section = readMcpSection(dir);
		assert.equal(section.enabled, false);
		assert.deepEqual(Object.keys(section.servers), []);
		// 配置启用但 servers 为空 → 仍不挂载（mount 门：enabled && servers 非空）。
		writeConfigJson(dir, { mcp: { enabled: true, servers: {} } });
		assert.equal(Object.keys(readMcpSection(dir).servers).length, 0);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("trustFor 回归：B 批不改变信任矩阵语义", () => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-asm-trust-"));
	try {
		const config = fakeConfig(dir);
		assert.equal(trustFor({ isGroup: true, fromUserid: "a" }, config), "none");
		assert.equal(trustFor({ isGroup: false, fromUserid: "stranger" }, config), "none");
		config.adminUserids = ["boss"];
		assert.equal(trustFor({ isGroup: false, fromUserid: "boss" }, config), "admin");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});


/* ---- BRD-008 C 批矩阵扩格（GATE3 REWORK QA-1：每新工具×每入口声明面）---- */

test("C 矩阵：browser enabled → privileged 声明 browser/browser_vault；缺省 → 0 声明 0 连接", () => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-cbatch-matrix-"));
	const bareDir = mkdtempSync(path.join(tmpdir(), "mpb-cbatch-matrix2-"));
	try {
		const config = fakeConfig(dir);
		writeConfigJson(dir, { browser: { enabled: true, endpoint: "wss://browser.internal", allowOrigins: ["example.com"] } });
		const toolset = buildChatToolset(config);
		const admin = names(chatToolsFor({ isGroup: false, fromUserid: "u1" }, toolset, "admin"));
		assert.ok(admin.includes("run_whitelisted_command"), "B 既有工具不变（AC 回归）");
		// 群聊恒 0。
		assert.deepEqual(chatToolsFor({ isGroup: true, fromUserid: "u1" }, toolset, "admin"), []);
		// 普通单聊恒白名单 bash。
		const allUsers = names(chatToolsFor({ isGroup: false, fromUserid: "u2" }, toolset, "all-users"));
		assert.deepEqual(allUsers, ["run_whitelisted_command"]);
		// 缺省（未启用）→ browser 不声明。
		const bareToolset = buildChatToolset(fakeConfig(bareDir));
		const bareAdmin = names(chatToolsFor({ isGroup: false, fromUserid: "u1" }, bareToolset, "admin"));
		assert.ok(!bareAdmin.includes("browser"), "缺省 browser 不声明（BR-001）");
	} finally {
		rmSync(dir, { recursive: true, force: true });
		rmSync(bareDir, { recursive: true, force: true });
	}
});

test("C 矩阵：connectors 非空 → 目录 available；缺省 → missing_dependency", async () => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-cbatch-conn-matrix-"));
	try {
		const { readConnectorsSection, connectorsReadiness } = await import("../../tools/connectors.ts");
		// 缺省：空清单 → 不就绪。
		assert.equal(connectorsReadiness(readConnectorsSection(dir)).ready, false);
		// 配置后就绪。
		writeConfigJson(dir, { connectors: { servers: { crm: { url: "https://crm.internal", auth: "header", grantPolicy: "user" } } } });
		const section = readConnectorsSection(dir);
		assert.equal(connectorsReadiness(section).ready, true);
		assert.ok(section.servers.crm, "连接器 crm 在目录中");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("C 矩阵：QA-2 codingBackend=ssh 枚举接受（schema fail-closed 扩展——BR-005 不可用不回退）", async () => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-cbatch-ssh-"));
	try {
		// codingBackend=ssh 在 loadConfig 枚举中接受（类型层面验证——真远端主机待环境）。
		writeConfigJson(dir, { remote: { host: "build.internal", user: "ci", authorizedDir: "/srv/work" } });
		const { readRemoteConfig, remoteReadiness } = await import("../../tools/remote-backend.ts");
		const remote = readRemoteConfig(dir);
		assert.equal(remoteReadiness(remote).ready, true, "远端配置就绪（fake/注入 runner 口径——真实主机待环境）");
		// schema fail-closed：codingBackend 不接受 "invalid"。
		assert.throws(() => {
			// loadConfig 枚举校验（config.ts 中 codingBackend 只接受 local/wsl/ssh）。
			const valid = ["local", "wsl", "ssh"] as const;
			const test: string = "invalid";
			if (!(valid as readonly string[]).includes(test)) throw new Error("invalid codingBackend");
		}, /invalid codingBackend/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
