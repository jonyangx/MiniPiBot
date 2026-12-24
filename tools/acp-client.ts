import { readableError } from "../src/infra/error-message.ts";
/**
 * 外部编码代理 ACP（Agent Client Protocol）与 codex-exec 统一客户端：
 * - 官方 `@agentclientprotocol/sdk` 按需懒加载（未使用 ACP 引擎时零加载、零内存开销）；
 * - 支持 `protocol: "acp"`（如 `agy acp --dangerously-skip-permissions`、`codex-acp` 及任意 ACP 代理）
 *   与 `protocol: "codex-exec"`（直接驱动原生 `codex --dangerously-bypass-approvals-and-sandbox` 的 JSONL 流式模式）；
 * - 完整覆盖：initialize → session/new → session/prompt ↔ session/update 流式进度 →
 *   session/request_permission 权限裁决（autoApprove / 宿主安全门禁）→ workspace 边界受控文件 IO →
 *   AbortSignal / 超时先发 session/cancel 再 killTree 回收进程组。
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { Readable, Writable } from "node:stream";
import type {
	PermissionOption,
	RequestPermissionRequest,
	RequestPermissionResponse,
	SessionUpdate,
} from "@agentclientprotocol/sdk";
import { log } from "../src/infra/logger.ts";
import { codingEnv, killTree, platformId } from "../src/infra/platform.ts";
import { classifyCommand } from "./bash.ts";
import { engineSpawnSpec } from "./coding-exec.ts";
import { classifyScript } from "./script-shell.ts";

export type AcpSdkModule = typeof import("@agentclientprotocol/sdk");

export type AcpEngineProtocol = "acp" | "codex-exec" | "cli";

export interface AcpEngineConfig {
	protocol: AcpEngineProtocol;
	command: string;
	args: string[];
	/** 自动放行权限请求（对应 --dangerously-skip-permissions / --dangerously-bypass-approvals-and-sandbox） */
	autoApprove?: boolean;
	/** 启用宿主门禁链：request_permission 先过敏感/硬拒 + bashAllowlist 校验 */
	gate?: boolean;
	/** 允许从宿主 process.env 白名单透传的环境变量名（严禁明文写入 config.json） */
	envAllow?: string[];
	/** HOME 策略：isolated = <stateDir>/coding-homes/<name>（默认）；inherit = 继承当前用户 HOME（复用本机登录态） */
	homeMode?: "isolated" | "inherit";
	/** 可选引擎级超时（覆盖 codingTimeoutMs） */
	timeoutMs?: number;
}

export interface AcpGateConfig {
	allowlist: string[];
	sensitivePatterns?: string[];
	hardDeny?: string[];
}

export interface AcpTaskOptions {
	engineName: string;
	engine: AcpEngineConfig;
	stateDir: string;
	cwd: string;
	prompt: string;
	timeoutMs: number;
	signal?: AbortSignal;
	onProgress?: (text: string) => void;
	gateConfig?: AcpGateConfig;
	appVersion?: string;
}

export interface AcpTaskResult {
	text: string;
	stopReason: string;
	agentName?: string;
	agentVersion?: string;
}

// ---- SDK 懒加载（与 mcp.ts / claude-sdk.ts 同口径）----

let sdkPromise: Promise<AcpSdkModule> | null = null;

/** 测试观测点：@agentclientprotocol/sdk 是否已加载（未调用 ACP 引擎前必须为 false）。 */
export function acpSdkLoaded(): boolean {
	return sdkPromise !== null;
}

export function loadAcpSdk(): Promise<AcpSdkModule> {
	if (!sdkPromise) {
		sdkPromise = import("@agentclientprotocol/sdk").catch((err) => {
			sdkPromise = null;
			throw err;
		});
	}
	return sdkPromise;
}

// ---- 环境与工作区安全辅助 ----

function isolatedEngineHome(stateDir: string, engineName: string): string {
	const state = fs.realpathSync(stateDir);
	const homes = path.join(state, "coding-homes");
	fs.mkdirSync(homes, { recursive: true, mode: 0o700 });
	if (fs.realpathSync(homes) !== homes) throw new Error("编码引擎主目录不允许使用符号链接。");
	const home = path.join(homes, engineName);
	fs.mkdirSync(home, { recursive: true, mode: 0o700 });
	if (fs.realpathSync(home) !== home) throw new Error("编码引擎主目录不允许使用符号链接。");
	return home;
}

/** 构造外部引擎子进程环境变量（最小白名单基座 + homeMode + envAllow）。 */
export function buildEngineEnv(
	stateDir: string,
	cwd: string,
	engineName: string,
	engine: Pick<AcpEngineConfig, "homeMode" | "envAllow">,
	hostEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
	const env = codingEnv(cwd, { env: hostEnv });
	// 宿主 node 自定义安装位（如 /data/soft/node/bin）不在编码白名单 PATH 上，而引擎子进程
	// 常见 `#!/usr/bin/env node` shebang——追加运行中解释器所在目录保证可达（标准安装位
	// /usr/bin、/usr/local/bin 时为无害重复）。只影响引擎子进程，不动 codingEnv 冻结契约。
	const nodeDir = path.dirname(process.execPath);
	if (env.PATH && !env.PATH.split(path.delimiter).includes(nodeDir)) {
		env.PATH = `${env.PATH}${path.delimiter}${nodeDir}`;
	}
	if (engine.homeMode === "inherit") {
		env.HOME = hostEnv.HOME || os.homedir();
		for (const key of ["USER", "LOGNAME", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA"]) {
			if (hostEnv[key]) env[key] = hostEnv[key];
		}
	} else {
		env.HOME = isolatedEngineHome(stateDir, engineName);
	}
	for (const key of engine.envAllow ?? []) {
		if (hostEnv[key] !== undefined && hostEnv[key] !== "") env[key] = hostEnv[key];
	}
	return env;
}

/** 工作区路径安全边界校验（拒绝符号链接逃逸出 workspaceRoot）。 */
export function resolvePathInWorkspace(workspaceRoot: string, requestedPath: string, forWrite = false): string {
	const rootReal = fs.realpathSync(workspaceRoot);
	const resolved = path.isAbsolute(requestedPath) ? path.resolve(requestedPath) : path.resolve(rootReal, requestedPath);
	const inside = (candidate: string): boolean => candidate === rootReal || candidate.startsWith(`${rootReal}${path.sep}`);
	if (!forWrite) {
		const real = fs.realpathSync(resolved);
		if (!inside(real)) throw new Error(`路径越出当前工作区：${requestedPath}`);
		return real;
	}
	// 写文件：沿父目录向上找到最近已存在目录，校验其 realpath 在工作区内，且目标自身不得是符号链接。
	if (fs.existsSync(resolved)) {
		if (fs.lstatSync(resolved).isSymbolicLink()) throw new Error(`禁止写入符号链接：${requestedPath}`);
		const real = fs.realpathSync(resolved);
		if (!inside(real)) throw new Error(`路径越出当前工作区：${requestedPath}`);
		return real;
	}
	let cursor = path.dirname(resolved);
	while (!fs.existsSync(cursor)) {
		const parent = path.dirname(cursor);
		if (parent === cursor) break;
		cursor = parent;
	}
	const baseReal = fs.realpathSync(cursor);
	if (!inside(baseReal)) throw new Error(`目标目录越出当前工作区：${requestedPath}`);
	const rel = path.relative(cursor, resolved);
	const normalized = path.resolve(baseReal, rel);
	if (!inside(normalized)) throw new Error(`路径越出当前工作区：${requestedPath}`);
	return normalized;
}

// ---- 权限裁决（纯函数，单测全矩阵覆盖）----

function pickOption(options: PermissionOption[], kinds: Array<PermissionOption["kind"]>): PermissionOption | undefined {
	for (const kind of kinds) {
		const found = options.find((o) => o.kind === kind);
		if (found) return found;
	}
	return undefined;
}

function extractCommandText(toolCall: RequestPermissionRequest["toolCall"]): string {
	const raw = toolCall.rawInput;
	if (raw && typeof raw === "object" && !Array.isArray(raw)) {
		const rec = raw as Record<string, unknown>;
		for (const key of ["command", "cmd", "script"]) {
			if (typeof rec[key] === "string" && rec[key].trim()) return rec[key].trim();
		}
		if (Array.isArray(rec.command) && rec.command.every((x) => typeof x === "string")) {
			return (rec.command as string[]).join(" ").trim();
		}
	}
	return typeof toolCall.title === "string" ? toolCall.title.trim() : "";
}

/**
 * ACP `session/request_permission` 裁决策略：
 * - gate=true：先过敏感/硬拒扫描（命中一律拒），execute 类再过 bashAllowlist（未命中拒）；
 * - autoApprove=true：选择 allow_once / allow_always；
 * - 其余默认 fail-closed：选择 reject_once / reject_always / cancelled。
 */
export function decideAcpPermission(
	params: RequestPermissionRequest,
	opts: { autoApprove: boolean; gate: boolean; gateConfig?: AcpGateConfig },
): RequestPermissionResponse {
	const reject = (): RequestPermissionResponse => {
		const opt = pickOption(params.options, ["reject_once", "reject_always"]);
		return opt ? { outcome: { outcome: "selected", optionId: opt.optionId } } : { outcome: { outcome: "cancelled" } };
	};
	const allow = (): RequestPermissionResponse => {
		const opt = pickOption(params.options, ["allow_once", "allow_always"]);
		return opt ? { outcome: { outcome: "selected", optionId: opt.optionId } } : { outcome: { outcome: "cancelled" } };
	};

	if (opts.gate) {
		const cmdText = extractCommandText(params.toolCall);
		const scriptGuards = {
			sensitivePatterns: opts.gateConfig?.sensitivePatterns ?? [],
			hardDeny: opts.gateConfig?.hardDeny ?? [],
		};
		if (cmdText) {
			const verdict = classifyScript(cmdText, scriptGuards);
			if (verdict === "reject-harddeny" || verdict === "reject-sensitive") return reject();
		}
		if (params.toolCall.kind === "execute") {
			const checked = classifyCommand(cmdText, {
				allowlist: opts.gateConfig?.allowlist ?? [],
				sensitivePatterns: opts.gateConfig?.sensitivePatterns,
				hardDeny: opts.gateConfig?.hardDeny,
			});
			if (checked !== "run") return reject();
			return allow();
		}
		return opts.autoApprove ? allow() : reject();
	}

	return opts.autoApprove ? allow() : reject();
}

// ---- ACP session/update 文本与进度提取 ----

function textFromUpdate(update: SessionUpdate): string {
	if (update.sessionUpdate !== "agent_message_chunk") return "";
	const block = update.content;
	if (block && block.type === "text" && typeof block.text === "string") return block.text;
	return "";
}

function progressFromUpdate(engineName: string, update: SessionUpdate): string | null {
	if (update.sessionUpdate === "tool_call") {
		const title = update.title || update.kind || "工具调用";
		return `[${engineName}] ${title}`;
	}
	if (update.sessionUpdate === "tool_call_update" && (update.status === "completed" || update.status === "failed")) {
		const title = update.title || update.toolCallId;
		return `[${engineName}] ${title}（${update.status}）`;
	}
	return null;
}

// ---- ACP 标准客户端执行 ----

/** F36（BRD-048）：read_text_file 读取上限——fstat 先行（stat-first 峰值内存护栏，同 media
 * validateUploadSize 口径），超限拒绝不整读。2GB Pi 上引擎误请求大文件的内存尖峰防护。 */
export const ACP_READ_TEXT_FILE_MAX_BYTES = 10 * 1024 * 1024;

/** F36：行切片流式跳读——readline 逐行扫到目标窗即停，不整读字符串再 split（双倍内存）。
 * CRLF 按 crlfDelay: Infinity 确定性归一为单行界（与旧 split("\n") 的差异：不再残留 \r）。 */
async function readTextFileSlice(filePath: string, line: number, limit?: number): Promise<string> {
	const start = Math.max(1, Math.floor(line));
	const take = limit == null ? Number.POSITIVE_INFINITY : Math.max(0, Math.floor(limit));
	if (take === 0) return "";
	const input = fs.createReadStream(filePath, { encoding: "utf8" });
	const reader = createInterface({ input, crlfDelay: Infinity });
	try {
		const lines: string[] = [];
		let index = 1;
		for await (const text of reader) {
			if (index >= start) lines.push(text);
			index++;
			if (lines.length >= take) break;
		}
		return lines.join("\n");
	} finally {
		reader.close();
		if (!input.destroyed) input.destroy();
	}
}

export async function runAcpTask(opts: AcpTaskOptions): Promise<AcpTaskResult> {
	if (opts.signal?.aborted) throw new Error(`${opts.engineName} 任务已取消。`);
	const sdk = await loadAcpSdk();
	const cwdReal = fs.realpathSync(opts.cwd);
	const env = buildEngineEnv(opts.stateDir, cwdReal, opts.engineName, opts.engine);
	const spec = engineSpawnSpec(opts.engine.command, opts.engine.args);
	const child = spawn(spec.program, spec.args, {
		cwd: cwdReal,
		env,
		detached: platformId() !== "win32",
		windowsHide: true,
		stdio: ["pipe", "pipe", "pipe"],
		windowsVerbatimArguments: spec.windowsVerbatimArguments,
	});

	let stderrTail = "";
	child.stderr?.on("data", (chunk: Buffer) => {
		stderrTail = (stderrTail + chunk.toString("utf8")).slice(-4096);
	});
	child.stdin?.on("error", () => {});

	const spawnError = new Promise<never>((_resolve, reject) => {
		child.once("error", (err) => reject(new Error(`${opts.engineName} 启动失败：${err.message}`)));
	});
	// 防止 spawnError 未被 race 消费时触发 unhandledRejection
	void spawnError.catch(() => {});

	const outputStream = Writable.toWeb(child.stdin!) as unknown as WritableStream<Uint8Array>;
	const inputStream = Readable.toWeb(child.stdout!) as unknown as ReadableStream<Uint8Array>;
	const stream = sdk.ndJsonStream(outputStream, inputStream);

	const autoApprove = opts.engine.autoApprove === true;
	const gate = opts.engine.gate === true;

	const acpClient = sdk.client({ name: "minipibot" })
		.onRequest("session/request_permission", ({ params }) =>
			decideAcpPermission(params, { autoApprove, gate, gateConfig: opts.gateConfig }),
		)
		.onRequest("fs/read_text_file", async ({ params }) => {
			let safePath: string;
			try { safePath = resolvePathInWorkspace(cwdReal, params.path, false); }
			catch (err) { throw sdk.RequestError.invalidParams(undefined, (err as Error).message); }
			// F36（BRD-048）：fstat 限额先行（不整读超限文件）；带 line/limit 走流式跳读——
			// 消除「无上限整读 + split 双倍内存」的 Pi 内存尖峰。
			let stat: fs.Stats;
			try { stat = fs.statSync(safePath); }
			catch (err) { throw sdk.RequestError.invalidParams(undefined, readableError(err)); }
			if (!stat.isFile()) throw sdk.RequestError.invalidParams(undefined, "不是常规文件。");
			if (stat.size > ACP_READ_TEXT_FILE_MAX_BYTES) {
				throw sdk.RequestError.invalidParams(undefined, `文件 ${stat.size}B 超过 read_text_file 上限 ${ACP_READ_TEXT_FILE_MAX_BYTES}B（fstat 峰值内存护栏——不整读）。`);
			}
			if (params.line != null || params.limit != null) {
				return { content: await readTextFileSlice(safePath, params.line ?? 1, params.limit ?? undefined) };
			}
			return { content: await fs.promises.readFile(safePath, "utf8") };
		})
		.onRequest("fs/write_text_file", ({ params }) => {
			let safePath: string;
			try { safePath = resolvePathInWorkspace(cwdReal, params.path, true); }
			catch (err) { throw sdk.RequestError.invalidParams(undefined, (err as Error).message); }
			fs.mkdirSync(path.dirname(safePath), { recursive: true });
			fs.writeFileSync(safePath, params.content, "utf8");
			return {};
		});

	let activeSessionId: string | undefined;
	let activeAgentCtx: { notify: (method: "session/cancel", params: { sessionId: string }) => Promise<void> } | undefined;
	let abortError: Error | undefined;
	let graceTimer: NodeJS.Timeout | undefined;
	let connectionRef: { close: (err?: unknown) => void } | undefined;

	const triggerCancel = (err: Error) => {
		if (abortError) return;
		abortError = err;
		if (activeSessionId && activeAgentCtx) {
			void activeAgentCtx.notify("session/cancel", { sessionId: activeSessionId }).catch(() => {});
		}
		graceTimer = setTimeout(() => {
			connectionRef?.close(err);
			if (child.pid) killTree(child.pid);
		}, 1500);
		graceTimer.unref?.();
	};

	const timeoutMs = opts.engine.timeoutMs ?? opts.timeoutMs;
	const timeoutTimer = setTimeout(() => triggerCancel(new Error(`${opts.engineName} ACP 执行超时（${Math.round(timeoutMs / 1000)}s）。`)), timeoutMs);
	const onAbort = () => triggerCancel(new Error(`${opts.engineName} ACP 任务已取消。`));
	opts.signal?.addEventListener("abort", onAbort, { once: true });

	try {
		const work = (async (): Promise<AcpTaskResult> => {
			const connection = acpClient.connect(stream);
			connectionRef = connection;
			activeAgentCtx = connection.agent;
			try {
				const init = await connection.agent.request("initialize", {
					protocolVersion: sdk.PROTOCOL_VERSION,
					clientCapabilities: { fs: { readTextFile: true, writeTextFile: true } },
					clientInfo: { name: "minipibot", version: opts.appVersion ?? "1.0.1" },
				});
				const agentName = init.agentInfo?.name;
				const agentVersion = init.agentInfo?.version;
				log.info("[acp] initialized", { engine: opts.engineName, agentName, agentVersion, protocolVersion: init.protocolVersion });

				return await connection.agent.buildSession(cwdReal).withSession(async (session) => {
					activeSessionId = session.sessionId;
					if (abortError) throw abortError;
					const promptPromise = session.prompt(opts.prompt);
					void promptPromise.catch(() => {});
					const chunks: string[] = [];
					let stopReason = "end_turn";
					while (true) {
						const msg = await session.nextUpdate();
						if (msg.kind === "stop") {
							stopReason = msg.stopReason;
							break;
						}
						const delta = textFromUpdate(msg.update);
						if (delta) chunks.push(delta);
						const progress = progressFromUpdate(opts.engineName, msg.update);
						if (progress) opts.onProgress?.(progress);
					}
					await promptPromise;
					if (abortError) throw abortError;
					return { text: chunks.join(""), stopReason, agentName, agentVersion };
				});
			} finally {
				connection.close();
			}
		})();

		const result = await Promise.race([work, spawnError]);
		return result;
	} catch (err) {
		if (abortError) throw abortError;
		const detail = readableError(err);
		const suffix = stderrTail.trim() ? `（stderr: ${stderrTail.trim().slice(-300)}）` : "";
		throw new Error(`${opts.engineName} ACP 执行失败：${detail}${suffix}`);
	} finally {
		clearTimeout(timeoutTimer);
		if (graceTimer) clearTimeout(graceTimer);
		opts.signal?.removeEventListener("abort", onAbort);
		try { child.stdin?.end(); } catch { /* ignore */ }
		if (child.pid) killTree(child.pid);
	}
}

/** ACP 引擎连通性握手探测（仅 initialize，供 doctor / 诊断使用）。 */
export async function probeAcpEngine(opts: {
	engineName: string;
	engine: AcpEngineConfig;
	stateDir: string;
	cwd: string;
	timeoutMs?: number;
}): Promise<{ ok: boolean; agentName?: string; agentVersion?: string; protocolVersion?: number; error?: string }> {
	const sdk = await loadAcpSdk();
	const cwdReal = fs.realpathSync(opts.cwd);
	const env = buildEngineEnv(opts.stateDir, cwdReal, opts.engineName, opts.engine);
	let spec: ReturnType<typeof engineSpawnSpec>;
	try {
		spec = engineSpawnSpec(opts.engine.command, opts.engine.args);
	} catch (err) {
		return { ok: false, error: readableError(err) };
	}
	const child = spawn(spec.program, spec.args, {
		cwd: cwdReal, env, detached: platformId() !== "win32", windowsHide: true, stdio: ["pipe", "pipe", "pipe"],
		windowsVerbatimArguments: spec.windowsVerbatimArguments,
	});
	child.stdin?.on("error", () => {});
	const spawnErr = new Promise<never>((_, reject) => child.once("error", reject));
	void spawnErr.catch(() => {});
	const stream = sdk.ndJsonStream(
		Writable.toWeb(child.stdin!) as unknown as WritableStream<Uint8Array>,
		Readable.toWeb(child.stdout!) as unknown as ReadableStream<Uint8Array>,
	);
	const timeoutMs = opts.timeoutMs ?? 10_000;
	let timer: NodeJS.Timeout | undefined;
	const timeout = new Promise<never>((_, reject) => {
		timer = setTimeout(() => reject(new Error(`initialize 握手超时（${timeoutMs}ms）`)), timeoutMs);
	});
	void timeout.catch(() => {});
	const acpClient = sdk.client({ name: "minipibot-probe" });
	const conn = acpClient.connect(stream);
	try {
		const init = await Promise.race([
			conn.agent.request("initialize", {
				protocolVersion: sdk.PROTOCOL_VERSION,
				clientCapabilities: {},
				clientInfo: { name: "minipibot", version: "probe" },
			}),
			spawnErr,
			timeout,
		]);
		return {
			ok: true,
			agentName: init.agentInfo?.name,
			agentVersion: init.agentInfo?.version,
			protocolVersion: init.protocolVersion,
		};
	} catch (err) {
		return { ok: false, error: readableError(err) };
	} finally {
		if (timer) clearTimeout(timer);
		conn.close();
		try { child.stdin?.end(); } catch { /* ignore */ }
		if (child.pid) killTree(child.pid);
	}
}

// ---- Codex 原生 exec JSONL 驱动（直接支持 codex --dangerously-bypass-approvals-and-sandbox）----

export interface CodexJsonEvent {
	agentText?: string;
	progress?: string;
	error?: string;
}

/** 解析 `codex exec --json` 单行 JSONL 事件（纯函数，单测矩阵）。 */
export function parseCodexJsonLine(line: string): CodexJsonEvent | null {
	const trimmed = line.trim();
	if (!trimmed.startsWith("{")) return null;
	let obj: Record<string, unknown>;
	try { obj = JSON.parse(trimmed) as Record<string, unknown>; }
	catch { return null; }
	const type = typeof obj.type === "string" ? obj.type : "";
	if (type === "error") {
		const msg = typeof obj.message === "string" ? obj.message : JSON.stringify(obj);
		return { error: msg };
	}
	if (type === "turn.failed") {
		const errObj = obj.error as { message?: unknown } | undefined;
		return { error: typeof errObj?.message === "string" ? errObj.message : "codex turn failed" };
	}
	const item = obj.item && typeof obj.item === "object" ? (obj.item as Record<string, unknown>) : undefined;
	if (!item) return null;
	const itemType = typeof item.type === "string" ? item.type : "";
	if (type === "item.completed" && itemType === "agent_message" && typeof item.text === "string") {
		return { agentText: item.text };
	}
	if (type === "item.started" && itemType === "command_execution" && typeof item.command === "string") {
		return { progress: `[codex] 执行命令：${item.command.slice(0, 80)}` };
	}
	if (type === "item.completed" && itemType === "file_change") {
		return { progress: "[codex] 已更新文件" };
	}
	return null;
}

/** 组装 `codex exec` 参数：补齐 exec / --skip-git-repo-check / --json / -C <cwd> / -（stdin）。 */
export function buildCodexExecArgs(configuredArgs: string[], cwd: string): string[] {
	const base = configuredArgs[0] === "exec" ? [...configuredArgs] : ["exec", ...configuredArgs];
	if (!base.includes("--skip-git-repo-check")) base.push("--skip-git-repo-check");
	if (!base.includes("--json")) base.push("--json");
	if (!base.includes("-C") && !base.includes("--cd")) base.push("-C", cwd);
	if (base[base.length - 1] !== "-") base.push("-");
	return base;
}

/** 原生 `codex exec --dangerously-bypass-approvals-and-sandbox --json` 流式执行器（无 128KiB 截断）。 */
export async function runCodexExecTask(opts: AcpTaskOptions): Promise<AcpTaskResult> {
	if (opts.signal?.aborted) throw new Error(`${opts.engineName} 任务已取消。`);
	const cwdReal = fs.realpathSync(opts.cwd);
	const env = buildEngineEnv(opts.stateDir, cwdReal, opts.engineName, opts.engine);
	const args = buildCodexExecArgs(opts.engine.args, cwdReal);
	const spec = engineSpawnSpec(opts.engine.command, args);
	const child = spawn(spec.program, spec.args, {
		cwd: cwdReal,
		env,
		detached: platformId() !== "win32",
		windowsHide: true,
		stdio: ["pipe", "pipe", "pipe"],
		windowsVerbatimArguments: spec.windowsVerbatimArguments,
	});

	const timeoutMs = opts.engine.timeoutMs ?? opts.timeoutMs;
	return await new Promise<AcpTaskResult>((resolve, reject) => {
		let failure: Error | undefined;
		let lineBuf = "";
		let stderrTail = "";
		const messages: string[] = [];
		let eventError: string | undefined;

		const stop = (err: Error) => {
			failure ??= err;
			if (child.pid) killTree(child.pid);
			child.stdout?.destroy();
			child.stderr?.destroy();
		};
		const timer = setTimeout(() => stop(new Error(`${opts.engineName} 执行超时（${Math.round(timeoutMs / 1000)}s）。`)), timeoutMs);
		const onAbort = () => stop(new Error(`${opts.engineName} 任务已取消。`));
		opts.signal?.addEventListener("abort", onAbort, { once: true });

		const processLine = (line: string): void => {
			const ev = parseCodexJsonLine(line);
			if (!ev) return;
			if (ev.agentText) messages.push(ev.agentText);
			if (ev.progress) opts.onProgress?.(ev.progress);
			if (ev.error) eventError = ev.error;
		};

		child.stdout?.on("data", (chunk: Buffer) => {
			lineBuf += chunk.toString("utf8");
			let idx: number;
			while ((idx = lineBuf.indexOf("\n")) >= 0) {
				processLine(lineBuf.slice(0, idx));
				lineBuf = lineBuf.slice(idx + 1);
			}
		});
		child.stderr?.on("data", (chunk: Buffer) => {
			stderrTail = (stderrTail + chunk.toString("utf8")).slice(-4096);
		});
		child.stdin?.on("error", () => {});
		child.stdin?.end(opts.prompt);
		child.once("error", (err) => { failure ??= new Error(`${opts.engineName} 启动失败：${err.message}`); });
		child.once("close", (code) => {
			clearTimeout(timer);
			opts.signal?.removeEventListener("abort", onAbort);
			if (lineBuf.trim()) processLine(lineBuf);
			if (failure) { reject(failure); return; }
			if (code !== 0 || eventError) {
				const detail = eventError || stderrTail.trim().slice(-300) || `退出码 ${code ?? "未知"}`;
				reject(new Error(`${opts.engineName} 执行失败：${detail}`));
				return;
			}
			const text = messages.join("\n\n").trim();
			if (!text) {
				reject(new Error(`${opts.engineName} 没有返回可识别的任务结果。`));
				return;
			}
			resolve({ text, stopReason: "end_turn", agentName: opts.engineName });
		});
	});
}
