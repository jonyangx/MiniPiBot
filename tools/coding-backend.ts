import { readableError } from "../src/infra/error-message.ts";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import type { AppConfig } from "../src/config/config.ts";
import { log } from "../src/infra/logger.ts";
import { checkShellReady, hostShellEnv, platformId, shellCommandSpec, windowsToWslPath, type PlatformId } from "../src/infra/platform.ts";
import { codingEnv, runProcess } from "./coding-exec.ts";
import { readRemoteConfig, remoteReadiness, createSshRemoteBackend } from "./remote-backend.ts";
import { createSandboxCodingBackend, resolveCodingSandbox, type MountAccess } from "./coding-sandbox.ts";

/**
 * 编码执行后端抽象（参照 Hermes terminal.backend；docker 容器后端已于 2026-12 应用户要求移除）：
 *
 * 门禁链判定（敏感/硬拒 → auto-reviewer → 审批，tools/coding-exec.ts 步骤 1–3）在
 * 后端选择之前、对全部后端一致——「命令被谁批准」与「命令在哪里执行」正交，后端不改变
 * 任何批准语义。后端只接管执行段：拿到已批准的命令，决定它在哪个隔离边界里跑。
 *
 * - local：平台 shell 直跑宿主（POSIX bash -c 逐字节不变；win32 cmd.exe 批处理；默认）；Pi 2GB 档默认。
 * - wsl：Windows 经 WSL 发行版执行（BRD-013 R5.3，Linux 语义）。
 * - ssh：远端主机执行（BRD-008 C FR-4）。
 *
 * 不进后端抽象：pi-coding 文件工具（工作区目录即挂载卷，宿主侧视角一致）；外部引擎
 * claude/agy 与 claude_code 子 claude 内部 Bash（既有已知边界，接口预留）。
 */

export interface CodingExecutionRunOptions {
	/** 命令工作目录 = workspace root。 */
	cwd: string;
	timeoutMs: number;
	signal?: AbortSignal;
	onData?: (data: Buffer) => void;
}

export interface CodingExecutionBackend {
	/** 后端名（local/wsl/ssh）：pi-coding 选路据 local 判断是否套 bwrap 沙箱。 */
	name?: string;
	approvalTarget?: string;
	approvalTargetLabel?: string;
	bindApprovalTarget?(cwd: string, signal?: AbortSignal): Promise<CodingExecutionBackend>;
	/** 执行已批准的命令；实现方决定执行位置与隔离边界。超时/取消按既有语义 reject。 */
	run(command: string, opts: CodingExecutionRunOptions): Promise<{ exitCode: number | null }>;
	/** 闲置资源回收钩子（ssh 连接池等；60s sweeper 调用，local 后端无）。 */
	sweep?(now?: number): Promise<void>;
}

/** CLI 子进程包装类型（wsl/ssh 后端的 runner 注入缝；测试 fake 用）。 */
export interface BackendCliRunOptions {
	timeoutMs: number;
	signal?: AbortSignal;
	onData?: (data: Buffer) => void;
}

export type BackendCliRunner = (args: string[], opts: BackendCliRunOptions) => Promise<{ code: number | null; stdout: string; stderr: string }>;

/** local 后端：平台 shell 直跑宿主（POSIX bash -c 逐字节不变；win32 cmd.exe 批处理；超时 SIGKILL 进程组、输出截断、流式 onData）。 */
export function localCodingBackend(): CodingExecutionBackend & { name: "local" } {
	return {
		name: "local",
		async run(command, opts) {
			// Windows 原生经 cmd.exe 批处理执行（2026-12 弃 git-bash）；POSIX 沿用 bash -c（逐字节不变）。
			const ready = checkShellReady();
			if (!ready.ok) throw new Error(ready.reason); // fail-closed：shell/PATH 不可用立即报可读错误，0 进程创建
			const exec = shellCommandSpec(command, os.tmpdir());
			try {
				const result = await runProcess(exec.spec.program, exec.spec.args, {
					cwd: opts.cwd, timeoutMs: opts.timeoutMs, signal: opts.signal, onData: opts.onData,
					env: codingEnv(opts.cwd),
					windowsVerbatimArguments: exec.spec.windowsVerbatimArguments,
				});
				return { exitCode: result.code };
			} finally {
				if (exec.tempFile) fs.rmSync(exec.tempFile, { force: true });
			}
		},
	};
}

/* ---------------- BRD-013 R5.3：WSL2 后端（Windows 原生形态的 Linux 语义执行面） ---------------- */

export interface WslBackendOptions {
	/** WSL 发行版名（缺省 = 默认发行版，不带 -d）。 */
	distro?: string;
	/** wsl CLI（默认 wsl.exe；测试/非默认安装路径可覆写）。 */
	wslCli?: string;
	/** 默认 runProcess 包装；测试注入 fake。 */
	runner?: BackendCliRunner;
}

/** wsl.exe 命令行（纯函数，测试 pin）：`[-d <distro>] --cd <wslCwd> -- bash --noprofile --norc -c <command>`。 */
export function wslCommandArgs(distro: string | undefined, cwdWsl: string, command: string): string[] {
	return [
		...(distro ? ["-d", distro] : []),
		"--cd", cwdWsl,
		"--", "/bin/bash", "--noprofile", "--norc", "-c", command,
	];
}

const WSL_LIST_ARGS = ["--list", "--verbose"];
const WSL_LIST_TIMEOUT_MS = 3000;

function readWslDistributions(wslCli: string, cwd: string, signal?: AbortSignal): Promise<string> {
	return new Promise((resolve, reject) => {
		execFile(wslCli, WSL_LIST_ARGS, {
			cwd, signal, timeout: WSL_LIST_TIMEOUT_MS, windowsHide: true, encoding: "buffer", maxBuffer: 128 * 1024,
		}, (err, stdout) => {
			if (err) { reject(err); return; }
			try {
				const encoding = stdout.includes(0) || (stdout[0] === 0xff && stdout[1] === 0xfe) ? "utf-16le" : "utf-8";
				resolve(new TextDecoder(encoding, { fatal: true }).decode(stdout));
			} catch (error) {
				reject(error);
			}
		});
	});
}

/**
 * WSL2 编码后端：编码命令在 WSL 发行版内以 bash 运行（Linux 语义——管道/路径/权限与
 * Tier 1 一致；发行版内若装 bubblewrap 且 MINIPIBOT_SANDBOX=on 还可获得文件系统围栏）。
 * 工作区路径经 windowsToWslPath 互转（/mnt/<drive> 访问 NTFS 性能较差——doctor 提示放
 * WSL 文件系统内）；发行版内路径（\\wsl.localhost\…）不经 /mnt 直达。
 * fail-closed：WSL 不可用（wsl.exe 缺失 / 无发行版 / 探测失败）明确报错不执行，绝不静默回退
 * local——静默降级会让「以为在 WSL 里」的会话直跑 Windows 宿主，方向性错误。
 * 已知边界：宿主超时 killTree 杀的是 wsl.exe 客户端，发行版内 bash 可能延迟退出。
 */
export function createWslCodingBackend(opts: WslBackendOptions = {}): CodingExecutionBackend & { name: "wsl" } {
	const wslCli = opts.wslCli ?? "wsl.exe";
	// 非 Windows 宿主 + 未注入 runner → 配置错误（fail-closed）；注入 runner 的单测与平台无关。
	const posixGuard = platformId() !== "win32" && !opts.runner;
	/** WSL 可用性懒探测（首命令时一次；失败缓存——不逐命令重试拖慢报错路径）。 */
	let unavailable: string | undefined;
	async function probe(runner: BackendCliRunner, timeoutMs: number): Promise<void> {
		if (unavailable) throw new Error(unavailable);
		try {
			// wsl.exe 输出为 UTF-16（版本相关），只看退出码不读内容。
			const res = await runner(["--status"], { timeoutMs: Math.min(timeoutMs, 10_000) });
			if (res.code !== 0) {
				unavailable = `WSL 编码后端不可用（wsl --status exit ${res.code}）；请 wsl --install 后重试，绝不回退 local`;
				throw new Error(unavailable);
			}
		} catch (err) {
			unavailable ??= `WSL 编码后端不可用：${readableError(err)}；绝不回退 local`;
			throw new Error(unavailable);
		}
	}
	return {
		name: "wsl",
		approvalTarget: opts.distro ? targetFingerprint([opts.distro]) : undefined,
		approvalTargetLabel: opts.distro,
		bindApprovalTarget: opts.distro ? undefined : async (cwd, signal) => {
			const missingDefault = "无法确定 WSL 默认发行版，请核对 wsl --list --verbose 或配置 MINIPIBOT_WSL_DISTRO。";
			let stdout: string;
			try {
				if (posixGuard) throw new Error("WSL 仅支持 Windows 宿主");
				if (opts.runner) {
					const list = await opts.runner(WSL_LIST_ARGS, { timeoutMs: WSL_LIST_TIMEOUT_MS, signal });
					if (list.code !== 0) throw new Error("WSL 列表命令失败");
					stdout = list.stdout;
				} else {
					stdout = await readWslDistributions(wslCli, cwd, signal);
				}
			} catch (error) {
				if (signal?.aborted) throw error;
				throw new Error(missingDefault, { cause: error });
			}
			// WSL marks the default row with '*', then prints name, state and version.
			const rows = stdout.split(/\r?\n/).filter((line) => /^[ \t]*\*/.test(line));
			const distro = rows.length === 1 ? /^[ \t]*\*[ \t]+(.+?)[ \t]{2,}\S+[ \t]+[12][ \t]*$/.exec(rows[0]!)?.[1] : undefined;
			if (!distro) throw new Error(missingDefault);
			return createWslCodingBackend({ ...opts, distro });
		},
		async run(command, runOpts) {
			if (posixGuard) {
				throw new Error("WSL 编码后端仅支持 Windows 宿主（POSIX 部署请用 MINIPIBOT_CODING_BACKEND=local）");
			}
			const runner: BackendCliRunner = opts.runner ?? ((args, runOpts2) => runProcess(wslCli, args, {
				cwd: runOpts.cwd, timeoutMs: runOpts2.timeoutMs, signal: runOpts2.signal, onData: runOpts2.onData, env: hostShellEnv(runOpts.cwd),
			}));
			await probe(runner, runOpts.timeoutMs);
			let cwdWsl: string;
			try {
				cwdWsl = windowsToWslPath(runOpts.cwd);
			} catch (err) {
				throw new Error(`WSL 编码后端：工作区路径无法映射进发行版（UNC 不支持）: ${readableError(err)}`);
			}
			const result = await runner(wslCommandArgs(opts.distro || undefined, cwdWsl, command), {
				timeoutMs: runOpts.timeoutMs, signal: runOpts.signal, onData: runOpts.onData,
			});
			return { exitCode: result.code };
		},
	};
}

/* ---------------- BRD-013 R5：Windows 原生编码执行面闸门（Tier 3 兜底） ---------------- */

/**
 * Windows 原生无 bwrap（gate-only）——编码执行面默认关闭，运营者显式确认风险后才开放：
 * - MINIPIBOT_CODING_BACKEND=wsl：编码命令进 WSL 发行版（推荐，Linux 语义 + 可叠 bwrap）；
 * - MINIPIBOT_CODING_NATIVE_CONFIRM=1：确知无沙箱兜底、坚持原生执行（win32 经 cmd.exe 批处理）。
 * 非 win32 恒允许（Pi/macOS 不受影响，Linux 零回退）。assembly 据此撤 pi_code_agent 与 /code。
 */
export function windowsCodingFaceGate(opts?: {
	platform?: PlatformId; backend?: string; confirm?: string;
}): { allowed: boolean; reason?: string } {
	const platform = opts?.platform ?? platformId();
	if (platform !== "win32") return { allowed: true };
	if (opts?.backend === "wsl") return { allowed: true };
	if (opts?.confirm === "1") return { allowed: true };
	return {
		allowed: false,
		reason: "Windows 原生编码执行面默认关闭：本平台无沙箱兜底（gate-only）。推荐在 WSL 内运行本服务（Tier 1 同级），"
			+ "或设 MINIPIBOT_CODING_BACKEND=wsl 经发行版执行；确需原生执行请设 MINIPIBOT_CODING_NATIVE_CONFIRM=1 显式确认风险。",
	};
}

/** 后端单例（每进程每配置一份）。 */
let cachedBackend: { key: string; backend: CodingExecutionBackend } | undefined;

/**
 * BRD-014 R1 执行上下文快照（data，非闭包）：编码命令请求审批时记录的执行环境，
 * 批准后严格按快照执行——治「请求在工作区 + 编码后端，批准后在 stateDir + 宿主 shell」
 * 的执行上下文漂移。可 JSON 序列化（pending 持久化/重启恢复依赖）。
 */
export interface ExecutionSnapshot {
	/** 请求时的工作区 root（批准时校验：目录仍在且与当前注册一致）。 */
	workspaceRoot: string;
	/** 命令工作目录（= workspace root）。 */
	cwd: string;
	/** 请求时的执行后端名（local/wsl/ssh）。 */
	backend: string;
	backendTarget?: string;
	backendTargetLabel?: string;
	/** 编码超时预算（600s 档，而非聊天轮 120s）。 */
	timeoutMs: number;
}

export function sameExecutionSnapshot(a?: ExecutionSnapshot, b?: ExecutionSnapshot): boolean {
	return a === b || !!a && !!b && a.workspaceRoot === b.workspaceRoot && a.cwd === b.cwd
		&& a.backend === b.backend && a.backendTarget === b.backendTarget && a.timeoutMs === b.timeoutMs;
}

function targetFingerprint(parts: unknown[]): string {
	return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

export function codingEntryGate(config: AppConfig, external = false): { allowed: boolean; reason?: string } {
	const sandbox = resolveCodingSandbox(config);
	if (config.sandboxMode === "on" && (external || !sandbox.active)) {
		return { allowed: false, reason: external ? "强制沙箱模式禁止启动未隔离的外部引擎。" : `强制沙箱不可用：${sandbox.reason}` };
	}
	return windowsCodingFaceGate({ backend: external ? "local" : config.codingBackend, confirm: process.env.MINIPIBOT_CODING_NATIVE_CONFIRM });
}

export function resolveEffectiveCodingBackend(config: AppConfig, access?: MountAccess): CodingExecutionBackend {
	const gate = codingEntryGate(config);
	if (!gate.allowed) throw new Error(gate.reason);
	const backend = resolveCodingBackend(config);
	if (backend.name !== "local") return backend;
	const sandbox = resolveCodingSandbox(config);
	if (!sandbox.active) return backend;
	const fingerprint = () => targetFingerprint([sandbox.authority.active(access), sandbox.net, sandbox.authority.config.mask]);
	const active = createSandboxCodingBackend(sandbox.authority, { net: sandbox.net, access });
	const approvalTarget = fingerprint();
	return {
		...active, approvalTarget,
		async run(command, opts) {
			if (fingerprint() !== approvalTarget) throw new Error("沙箱挂载授权已变化，请重新提交命令。");
			return active.run(command, opts);
		},
	};
}

/**
 * R1 快照有效性校验：工作区目录仍在，且（提供当前 root 时）与当前注册的工作区一致。
 * 任一失效返回失败原因；通过返回 undefined。执行仍走 resolveCodingBackend 的后端
 * （批准只改变「准入」，不改变「执行视图」）。
 */
export function snapshotInvalidReason(
	snapshot: ExecutionSnapshot,
	currentRoot: string | undefined,
): string | undefined {
	try {
		const root = fs.realpathSync(snapshot.workspaceRoot);
		const cwd = fs.realpathSync(snapshot.cwd);
		if (!fs.statSync(root).isDirectory() || !fs.statSync(cwd).isDirectory()) return "工作区或执行目录已失效";
		const relative = path.relative(root, cwd);
		if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return "执行目录已越出工作区";
	} catch {
		return `工作区或执行目录已不存在（${snapshot.cwd}）`;
	}
	if (currentRoot !== undefined && currentRoot !== snapshot.workspaceRoot) {
		return `工作区已切换（当前 ${currentRoot}，请求时 ${snapshot.workspaceRoot}）`;
	}
	return undefined;
}

/** 按配置解析编码执行后端（local 默认 / wsl、ssh opt-in）；pi-coding bash 工具与 sweeper 共用。 */
export function resolveCodingBackend(config: Pick<AppConfig, "codingBackend"> & { wslDistro?: string; stateDir?: string }): CodingExecutionBackend {
	const remote = config.codingBackend === "ssh" ? readRemoteConfig(config.stateDir ?? "") : undefined;
	const readiness = remote ? remoteReadiness(remote) : undefined;
	const key = JSON.stringify([config.codingBackend, config.wslDistro, remote, readiness?.ready]);
	if (cachedBackend?.key === key) return cachedBackend.backend;
	let backend: CodingExecutionBackend;
	if (config.codingBackend === "wsl") {
		backend = createWslCodingBackend({ distro: config.wslDistro || undefined });
	} else if (remote && readiness) {
		// BRD-008 C（FR-4）：ssh 远端后端（GATE3 REWORK QA-2）——门禁链在前（B 正交性）。
		// 凭据未配齐（readiness 不通过）→ 明确告警回落 local（远端语义失败不回退的是运行期——
		// 配置缺失属部署态；BR-005 的「0 次回退」约束连接失败路径）。
		if (!readiness.ready) {
			log.warn("[coding] ssh backend unavailable:", readiness.reason ?? "?");
			backend = localCodingBackend();
		} else {
			backend = { ...createSshRemoteBackend({ config: remote }), approvalTarget: targetFingerprint([remote.host, remote.port, remote.user, remote.authorizedDir]) };
		}
	} else {
		backend = localCodingBackend();
	}
	cachedBackend = { key, backend };
	log.info("[coding] execution backend:", config.codingBackend);
	return backend;
}

/** 测试隔离：重置后端单例缓存（配置变更/用例间）。 */
export function resetCodingBackendCache(): void {
	cachedBackend = undefined;
}

/* ---------------- BRD-008 B（FR-8）：执行环境披露与解释 ---------------- */

/** 后端能力披露（静态；每后端一行可读描述——BRD R08 能力语义）。 */
export interface BackendCapabilities {
	name: "local" | "wsl" | "ssh";
	/** 文件持久化语义。 */
	filePersistence: string;
	/** 命令执行语义。 */
	commandExecution: string;
	/** 进程生命周期语义（含已知边界）。 */
	processLifecycle: string;
	/** 网络语义。 */
	network: string;
	/** 状态语义（环境即状态/回收）。 */
	stateSemantics: string;
}

export function backendCapabilities(name: "local" | "wsl" | "ssh"): BackendCapabilities {
	if (name === "ssh") {
		return {
			name: "ssh",
			filePersistence: "远端主机文件系统（authorizedDir 内）",
			commandExecution: "ssh <host> 远端 shell（门禁链在前）",
			processLifecycle: "本地 ssh 客户端进程组 SIGKILL + 远端 timeout 兜底",
			network: "远端主机网络",
			stateSemantics: "连接复用池闲置回收；workspace 在远端卷",
		};
	}
	if (name === "wsl") {
		return {
			name: "wsl",
			filePersistence: "WSL 发行版文件系统（Windows 侧经 \\\\wsl.localhost 路径互转）",
			commandExecution: "wsl.exe --cd <wslCwd> -- bash -c（发行版内 bash 语义）",
			processLifecycle: "wsl.exe 客户端进程组 SIGKILL + 发行版内进程随会话回收（已知边界）",
			network: "WSL 发行版网络（NAT/镜像模式由 WSL 配置决定）",
			stateSemantics: "发行版常驻（环境即状态）；探测失败 fail-closed 不回退 local",
		};
	}
	return {
		name: "local",
		filePersistence: "宿主工作区卷（即写即持久）",
		commandExecution: "宿主 shell 直跑（cwd=工作区）",
		processLifecycle: "宿主 detached 进程组；超时/取消 SIGKILL 进程组必杀",
		network: "宿主网络（bwrap 沙箱激活时按 net 策略）",
		stateSemantics: "无容器状态；进程退出即回收",
	};
}

/** 降级/不可用原因枚举（/status 与 doctor --tools 解释用；诊断只读不构造连接）。 */
export type BackendDegradation =
	| { code: "sandbox_gate_only"; detail: string };

export interface BackendProbe {
	available: boolean;
	reason?: string;
	degradations: BackendDegradation[];
}

/**
 * 运行时探测（只读）：local probe 恒可用（bwrap 缺席 → 附注 gate-only 降级）；
 * wsl/ssh 可用性由各自执行路径 fail-closed 把关（探测不构造连接）。
 */
export async function probeBackend(config: { codingBackend: string; stateDir?: string }): Promise<BackendProbe> {
	const degradations: BackendDegradation[] = [];
	// local：恒可用；沙箱缺席时附注 gate-only 降级（延迟 import 避免循环依赖）。
	const sandboxMode = (config as { sandboxMode?: string }).sandboxMode;
	if (sandboxMode === "off") {
		// 显式关闭：降级原因可辨（不依赖沙箱探测）。
		degradations.push({ code: "sandbox_gate_only", detail: "已关闭（MINIPIBOT_SANDBOX=off）：命令仅门禁链把关，无文件系统视图围栏" });
	} else {
		try {
			const { resolveCodingSandbox } = await import("./coding-sandbox.ts");
			const sandbox = resolveCodingSandbox(config as import("../src/config/config.ts").AppConfig);
			if (!sandbox.active) {
				degradations.push({ code: "sandbox_gate_only", detail: `bwrap 缺席（${sandbox.reason}）：命令仅门禁链把关，无文件系统视图围栏` });
			}
		} catch { /* 沙箱探测失败不阻塞 local 可用性 */ }
	}
	return { available: true, degradations };
}

/** /status Backend 行（当前生效后端 + 降级原因——诊断只读）。 */
export async function backendStatusLine(config: { codingBackend: string; stateDir?: string }): Promise<string> {
	const probe = await probeBackend(config);
	const notes = probe.degradations.map((entry) => `${entry.code}（${entry.detail}）`).join("；");
	return `${config.codingBackend}（生效${notes ? `；${notes}` : ""}）`;
}
