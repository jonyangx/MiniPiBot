/**
 * ACP（Agent Client Protocol）与 codex-exec 统一客户端测试：
 *   - 官方 @agentclientprotocol/sdk 懒加载验证（未调用 ACP 前零加载）
 *   - 真实 stdio 子进程 ACP Agent 往返（initialize → newSession → prompt ↔ sessionUpdate / requestPermission / fs 边界 / session/cancel）
 *   - 权限裁决矩阵（autoApprove / fail-closed / gate 敏感硬拒与 bashAllowlist）
 *   - codex-exec NDJSON 流式解析、超 128KiB 大输出不截断、错误与取消
 *   - runExternalCoding / availableExternalEngines 路由集成
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import {
	buildCodexExecArgs,
	buildEngineEnv,
	decideAcpPermission,
	parseCodexJsonLine,
	probeAcpEngine,
	resolvePathInWorkspace,
	runAcpTask,
	runCodexExecTask,
	type AcpEngineConfig,
} from "../../tools/acp-client.ts";
import { availableExternalEngines, runExternalCoding } from "../../tools/external-coding.ts";
import { canSymlink, fakeConfig, skipUnless } from "../helpers.ts";

const execFileAsync = promisify(execFile);

/** 构造一个基于官方 @agentclientprotocol/sdk agent() 的真实 stdio ACP 服务端脚本（无外网依赖）。 */
function writeFakeAcpAgent(dir: string): string {
	const script = path.join(dir, "fake-acp-agent.mjs");
	const sdkPath = path.resolve(process.cwd(), "node_modules/@agentclientprotocol/sdk/dist/v1/stable/acp.js");
	writeFileSync(
		script,
		`import { Readable, Writable } from "node:stream";
import { agent, ndJsonStream, PROTOCOL_VERSION } from ${JSON.stringify(sdkPath)};

const mode = process.argv[2] || "normal";
let cancelled = false;

const app = agent({ name: "fake-acp" })
	.onRequest("initialize", ({ params }) => ({
		protocolVersion: Math.min(params.protocolVersion, PROTOCOL_VERSION),
		agentInfo: { name: "fake-acp-agent", version: "0.9.0" },
		agentCapabilities: {},
	}))
	.onRequest("session/new", () => ({ sessionId: "sess-1" }))
	.onNotification("session/cancel", () => { cancelled = true; })
	.onRequest("session/prompt", async ({ params, client }) => {
		const promptText = params.prompt.map((b) => (b.type === "text" ? b.text : "")).join("");
		await client.notify("session/update", {
			sessionId: params.sessionId,
			update: { sessionUpdate: "tool_call", toolCallId: "tc-1", title: "分析任务", kind: "read", status: "in_progress" },
		});
		if (mode === "permission") {
			const perm = await client.request("session/request_permission", {
				sessionId: params.sessionId,
				toolCall: { toolCallId: "tc-2", title: promptText, kind: "execute", rawInput: { command: promptText } },
				options: [
					{ optionId: "allow-1", name: "Allow", kind: "allow_once" },
					{ optionId: "deny-1", name: "Deny", kind: "reject_once" },
				],
			});
			const decision = perm.outcome.outcome === "selected" ? perm.outcome.optionId : "cancelled";
			await client.notify("session/update", {
				sessionId: params.sessionId,
				update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "perm=" + decision } },
			});
			return { stopReason: "end_turn" };
		}
		if (mode === "fs") {
			const [op, target, content] = promptText.split("|");
			try {
				if (op === "read") {
					const r = await client.request("fs/read_text_file", { sessionId: params.sessionId, path: target, line: 2, limit: 1 });
					await client.notify("session/update", {
						sessionId: params.sessionId,
						update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "read:" + r.content } },
					});
				} else {
					await client.request("fs/write_text_file", { sessionId: params.sessionId, path: target, content });
					await client.notify("session/update", {
						sessionId: params.sessionId,
						update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "wrote:ok" } },
					});
				}
			} catch (err) {
				await client.notify("session/update", {
					sessionId: params.sessionId,
					update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "fs-err:" + err.message } },
				});
			}
			return { stopReason: "end_turn" };
		}
		if (mode === "hang") {
			for (let i = 0; i < 100 && !cancelled; i++) await new Promise((r) => setTimeout(r, 30));
			return { stopReason: "cancelled" };
		}
		if (mode === "large") {
			const big = "X".repeat(160_000);
			await client.notify("session/update", {
				sessionId: params.sessionId,
				update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: big } },
			});
			return { stopReason: "end_turn" };
		}
		await client.notify("session/update", {
			sessionId: params.sessionId,
			update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hello:" } },
		});
		await client.notify("session/update", {
			sessionId: params.sessionId,
			update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: promptText + "|env=" + (process.env.TEST_ALLOWED_KEY || "") } },
		});
		await client.notify("session/update", {
			sessionId: params.sessionId,
			update: { sessionUpdate: "tool_call_update", toolCallId: "tc-1", title: "分析任务", status: "completed" },
		});
		return { stopReason: "end_turn" };
	});

const stream = ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin));
const conn = app.connect(stream);
await conn.closed;
`,
		{ mode: 0o700 },
	);
	return script;
}

test("ACP SDK 懒加载：仅 import acp-client 模块不加载 @agentclientprotocol/sdk", async () => {
	const snippet = `
		import assert from "node:assert/strict";
		import { acpSdkLoaded } from "./tools/acp-client.ts";
		assert.equal(acpSdkLoaded(), false, "模块求值不得触发 ACP SDK 加载");
	`;
	await execFileAsync(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", snippet], {
		cwd: process.cwd(),
		timeout: 15_000,
	});
});

test("ACP 权限裁决矩阵：autoApprove / 默认 fail-closed / gate 敏感硬拒与 bashAllowlist", () => {
	const options = [
		{ optionId: "allow-1", name: "Allow", kind: "allow_once" as const },
		{ optionId: "deny-1", name: "Deny", kind: "reject_once" as const },
	];
	const req = (cmd: string, kind: "execute" | "edit" = "execute") => ({
		sessionId: "s1",
		toolCall: { toolCallId: "t1", title: cmd, kind, rawInput: { command: cmd } },
		options,
	});

	// 1. 默认 fail-closed（autoApprove=false, gate=false）→ 拒绝
	assert.deepEqual(decideAcpPermission(req("echo hi"), { autoApprove: false, gate: false }), {
		outcome: { outcome: "selected", optionId: "deny-1" },
	});
	// 2. autoApprove=true, gate=false → 放行
	assert.deepEqual(decideAcpPermission(req("npm test"), { autoApprove: true, gate: false }), {
		outcome: { outcome: "selected", optionId: "allow-1" },
	});
	// 3. gate=true：敏感/硬拒永远拦截（即使 autoApprove=true）
	const gateConfig = { allowlist: ["echo *"], sensitivePatterns: [".env"], hardDeny: ["rm -rf /"] };
	assert.deepEqual(decideAcpPermission(req("rm -rf /"), { autoApprove: true, gate: true, gateConfig }), {
		outcome: { outcome: "selected", optionId: "deny-1" },
	});
	assert.deepEqual(decideAcpPermission(req("cat .env"), { autoApprove: true, gate: true, gateConfig }), {
		outcome: { outcome: "selected", optionId: "deny-1" },
	});
	// 4. gate=true：白名单内 execute 命令放行，白名单外拒绝
	assert.deepEqual(decideAcpPermission(req("echo hello"), { autoApprove: true, gate: true, gateConfig }), {
		outcome: { outcome: "selected", optionId: "allow-1" },
	});
	assert.deepEqual(decideAcpPermission(req("curl https://evil.test"), { autoApprove: true, gate: true, gateConfig }), {
		outcome: { outcome: "selected", optionId: "deny-1" },
	});
});

test("ACP 真实 stdio 往返：流式文本/进度回调/envAllow/超 128KiB 输出/probeAcpEngine 握手", async (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-acp-stdio-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const stateDir = path.join(dir, "state");
	const workspace = path.join(dir, "ws");
	writeFileSync(path.join(dir, "dummy"), "");
	const script = writeFakeAcpAgent(dir);
	const savedKey = process.env.TEST_ALLOWED_KEY;
	process.env.TEST_ALLOWED_KEY = "secret-allowed-val";
	t.after(() => {
		if (savedKey === undefined) delete process.env.TEST_ALLOWED_KEY;
		else process.env.TEST_ALLOWED_KEY = savedKey;
	});

	mkdirSync(stateDir, { recursive: true });
	mkdirSync(workspace, { recursive: true });

	const progress: string[] = [];
	const engine: AcpEngineConfig = {
		protocol: "acp",
		command: process.execPath,
		args: [script, "normal"],
		autoApprove: true,
		envAllow: ["TEST_ALLOWED_KEY"],
		homeMode: "isolated",
	};

	const res = await runAcpTask({
		engineName: "agy",
		engine,
		stateDir,
		cwd: workspace,
		prompt: "build feature",
		timeoutMs: 15_000,
		onProgress: (p) => progress.push(p),
	});
	assert.equal(res.text, "hello:build feature|env=secret-allowed-val");
	assert.equal(res.stopReason, "end_turn");
	assert.equal(res.agentName, "fake-acp-agent");
	assert.ok(progress.some((p) => p.includes("分析任务")), "应转发 tool_call 进度");

	// 大输出（160 KiB > 旧 128 KiB CLI 截断上限）完整无截断
	const large = await runAcpTask({
		engineName: "agy",
		engine: { ...engine, args: [script, "large"] },
		stateDir,
		cwd: workspace,
		prompt: "big",
		timeoutMs: 15_000,
	});
	assert.equal(large.text.length, 160_000, "ACP 流式输出不应被 128KiB 截断");

	// probeAcpEngine 仅 initialize 握手即返回代理信息
	const probe = await probeAcpEngine({ engineName: "agy", engine, stateDir, cwd: workspace, timeoutMs: 10_000 });
	assert.equal(probe.ok, true);
	assert.equal(probe.agentName, "fake-acp-agent");
	assert.equal(probe.agentVersion, "0.9.0");
});

test("ACP 真实 stdio 权限回调、工作区文件边界与 AbortSignal 取消", async (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-acp-sec-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const stateDir = path.join(dir, "state");
	const workspace = path.join(dir, "ws");
	mkdirSync(stateDir, { recursive: true });
	mkdirSync(workspace, { recursive: true });
	const script = writeFakeAcpAgent(dir);

	// 1. 权限回调：autoApprove=true → allow-1；gate=true 拦 rm -rf / → deny-1
	const allowed = await runAcpTask({
		engineName: "agy",
		engine: { protocol: "acp", command: process.execPath, args: [script, "permission"], autoApprove: true },
		stateDir, cwd: workspace, prompt: "echo ok", timeoutMs: 15_000,
	});
	assert.equal(allowed.text, "perm=allow-1");

	const gatedDeny = await runAcpTask({
		engineName: "agy",
		engine: { protocol: "acp", command: process.execPath, args: [script, "permission"], autoApprove: true, gate: true },
		stateDir, cwd: workspace, prompt: "rm -rf /", timeoutMs: 15_000,
		gateConfig: { allowlist: ["echo *"], hardDeny: ["rm -rf /"], sensitivePatterns: [] },
	});
	assert.equal(gatedDeny.text, "perm=deny-1");

	// 2. fs/write_text_file & fs/read_text_file：工作区内成功（含行切片），越界拒绝
	const targetFile = path.join(workspace, "note.txt");
	const wrote = await runAcpTask({
		engineName: "agy",
		engine: { protocol: "acp", command: process.execPath, args: [script, "fs"], autoApprove: true },
		stateDir, cwd: workspace, prompt: `write|${targetFile}|line1\nline2\nline3`, timeoutMs: 15_000,
	});
	assert.equal(wrote.text, "wrote:ok");
	assert.equal(readFileSync(targetFile, "utf8"), "line1\nline2\nline3");

	const readSlice = await runAcpTask({
		engineName: "agy",
		engine: { protocol: "acp", command: process.execPath, args: [script, "fs"], autoApprove: true },
		stateDir, cwd: workspace, prompt: `read|${targetFile}|`, timeoutMs: 15_000,
	});
	assert.equal(readSlice.text, "read:line2");

	const outside = path.join(dir, "outside.txt");
	writeFileSync(outside, "top-secret");
	const escaped = await runAcpTask({
		engineName: "agy",
		engine: { protocol: "acp", command: process.execPath, args: [script, "fs"], autoApprove: true },
		stateDir, cwd: workspace, prompt: `read|${outside}|`, timeoutMs: 15_000,
	});
	assert.match(escaped.text, /fs-err:.*工作区/);

	// 3. AbortSignal 中止悬挂中的 ACP 会话
	const ac = new AbortController();
	setTimeout(() => ac.abort(), 120);
	await assert.rejects(
		() => runAcpTask({
			engineName: "agy",
			engine: { protocol: "acp", command: process.execPath, args: [script, "hang"], autoApprove: true },
			stateDir, cwd: workspace, prompt: "wait", timeoutMs: 15_000, signal: ac.signal,
		}),
		/取消/,
	);
});

test("ACP 工作区路径守卫拒绝符号链接逃逸，buildEngineEnv 支持 isolated 与 inherit", { ...skipUnless(canSymlink, "需要符号链接权限") }, (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-acp-ws-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const stateDir = path.join(dir, "state");
	const ws = path.join(dir, "ws");
	mkdirSync(stateDir, { recursive: true });
	mkdirSync(ws, { recursive: true });
	const secret = path.join(dir, "host-secret.txt");
	writeFileSync(secret, "SECRET");
	const link = path.join(ws, "link.txt");
	symlinkSync(secret, link);

	assert.throws(() => resolvePathInWorkspace(ws, link, false), /工作区/);
	assert.throws(() => resolvePathInWorkspace(ws, link, true), /符号链接/);

	const iso = buildEngineEnv(stateDir, ws, "agy", { homeMode: "isolated", envAllow: ["CUSTOM_A"] }, { HOME: "/real/home", CUSTOM_A: "va", SECRET_B: "vb" });
	assert.match(iso.HOME ?? "", /coding-homes/);
	assert.equal(iso.CUSTOM_A, "va");
	assert.equal(iso.SECRET_B, undefined, "未列入 envAllow 的宿主密钥不得透传");

	const inh = buildEngineEnv(stateDir, ws, "agy", { homeMode: "inherit" }, { HOME: "/real/home" });
	assert.equal(inh.HOME, "/real/home");
});

test("codex-exec 驱动：参数拼装、NDJSON 流式解析、超 128KiB 输出与 runExternalCoding 路由", async (t) => {
	// 1. 纯函数校验
	assert.deepEqual(
		buildCodexExecArgs(["--dangerously-bypass-approvals-and-sandbox"], "/ws/proj"),
		["exec", "--dangerously-bypass-approvals-and-sandbox", "--skip-git-repo-check", "--json", "-C", "/ws/proj", "-"],
	);
	assert.deepEqual(
		parseCodexJsonLine(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "done!" } })),
		{ agentText: "done!" },
	);
	assert.deepEqual(
		parseCodexJsonLine(JSON.stringify({ type: "turn.failed", error: { message: "quota exceeded" } })),
		{ error: "quota exceeded" },
	);

	// 2. 真实子进程模拟 codex exec --dangerously-bypass-approvals-and-sandbox --json
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-codex-exec-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const stateDir = path.join(dir, "state");
	const ws = path.join(dir, "ws");
	mkdirSync(stateDir, { recursive: true });
	mkdirSync(ws, { recursive: true });

	const fakeCodex = path.join(dir, "fake-codex.mjs");
	writeFileSync(
		fakeCodex,
		`#!/usr/bin/env node
const chunks = [];
for await (const c of process.stdin) chunks.push(c);
const prompt = Buffer.concat(chunks).toString("utf8");
const hasFlag = process.argv.includes("--dangerously-bypass-approvals-and-sandbox");
console.log(JSON.stringify({ type: "item.started", item: { type: "command_execution", command: "npm test" } }));
if (prompt === "FAIL") {
	console.log(JSON.stringify({ type: "turn.failed", error: { message: "simulated codex error" } }));
	process.exit(1);
}
console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "codex-ok:" + hasFlag + ":" + prompt } }));
`,
		{ mode: 0o700 },
	);

	const progress: string[] = [];
	const codexResult = await runCodexExecTask({
		engineName: "codex",
		engine: {
			protocol: "codex-exec",
			command: fakeCodex,
			args: ["--dangerously-bypass-approvals-and-sandbox"],
			autoApprove: true,
			homeMode: "isolated",
		},
		stateDir,
		cwd: ws,
		prompt: "fix bug",
		timeoutMs: 10_000,
		onProgress: (p) => progress.push(p),
	});
	assert.equal(codexResult.text, "codex-ok:true:fix bug");
	assert.ok(progress.some((p) => p.includes("npm test")));

	// 错误事件返回清晰错误信息
	await assert.rejects(
		() => runCodexExecTask({
			engineName: "codex",
			engine: { protocol: "codex-exec", command: fakeCodex, args: ["--dangerously-bypass-approvals-and-sandbox"], homeMode: "isolated" },
			stateDir, cwd: ws, prompt: "FAIL", timeoutMs: 10_000,
		}),
		/simulated codex error/,
	);

	// 3. runExternalCoding + availableExternalEngines 集成路由
	const config = {
		...fakeConfig(stateDir),
		acpEngines: {
			codex: {
				protocol: "codex-exec" as const,
				command: fakeCodex,
				args: ["--dangerously-bypass-approvals-and-sandbox"],
				autoApprove: true,
				homeMode: "isolated" as const,
			},
		},
	};
	assert.ok(availableExternalEngines(config).includes("codex"));
	const routed = await runExternalCoding(config, ws, "codex", "via-router");
	assert.equal(routed, "codex-ok:true:via-router");
});

test("F36（BRD-048）：fs/read_text_file 超限文件 fstat 先行拒绝——不整读大文件", async (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-acp-f36-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const stateDir = path.join(dir, "state");
	const workspace = path.join(dir, "ws");
	mkdirSync(stateDir, { recursive: true });
	mkdirSync(workspace, { recursive: true });
	const script = writeFakeAcpAgent(dir);
	const bigFile = path.join(workspace, "big.txt");
	writeFileSync(bigFile, Buffer.alloc(10 * 1024 * 1024 + 1, 0x61)); // 超上限 1 字节
	const oversize = await runAcpTask({
		engineName: "agy",
		engine: { protocol: "acp", command: process.execPath, args: [script, "fs"], autoApprove: true },
		stateDir, cwd: workspace, prompt: `read|${bigFile}|`, timeoutMs: 15_000,
	});
	// 业务断言：超限文件以「上限错误」呈现（fs-err 透传），不整读返回内容——fstat 峰值内存护栏。
	assert.match(oversize.text, /fs-err:.*上限/, "超限文件必须报上限错误而非整读返回");
	assert.ok(!oversize.text.includes("aaaa"), "超限文件内容不得出现在结果中");
});
