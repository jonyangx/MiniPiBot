import fs from "node:fs";
import { createHash } from "node:crypto";
import type { AppConfig } from "../src/config/config.ts";
import { log } from "../src/infra/logger.ts";
import { codingEnv, runProcess } from "./coding-exec.ts";

/**
 * BRD-003 R6 编码执行后端抽象（参照 Hermes terminal.backend）：
 *
 * 门禁链判定（敏感/硬拒 → auto-reviewer → 审批，tools/coding-exec.ts 步骤 1–3）在
 * 后端选择之前、对全部后端一致——「命令被谁批准」与「命令在哪里执行」正交，后端不改变
 * 任何批准语义。后端只接管执行段：拿到已批准的命令，决定它在哪个隔离边界里跑。
 *
 * - local：bash -c 直跑宿主（现状行为，默认）；Pi 2GB 档默认。
 * - docker：每 workspace root 一个持久容器（Hermes 式：首次 run -d 创建长驻容器
 *   `sleep infinity`，后续命令经 docker exec 路由进同一容器——依赖安装、目录切换、
 *   编译产物跨委派保留，环境即状态）。opt-in（dockerd 常驻开销，2GB 档不推荐）。
 *
 * 不进后端抽象：pi-coding 文件工具（工作区目录即挂载卷，宿主侧视角一致）；外部引擎
 * claude/agy 与 claude_code 子 claude 内部 Bash（既有已知边界，接口预留）。
 */

export interface CodingExecutionRunOptions {
	/** 命令工作目录 = workspace root（容器内同路径挂载，路径视图一致）。 */
	cwd: string;
	timeoutMs: number;
	signal?: AbortSignal;
	onData?: (data: Buffer) => void;
}

export interface CodingExecutionBackend {
	/** 后端名（local/docker/sandbox）：pi-coding 选路据 local 判断是否套 bwrap 沙箱。 */
	name?: string;
	/** 执行已批准的命令；实现方决定执行位置与隔离边界。超时/取消按既有语义 reject。 */
	run(command: string, opts: CodingExecutionRunOptions): Promise<{ exitCode: number | null }>;
	/** 闲置容器停机（docker 后端；60s sweeper 调用，local 后端无）。 */
	sweep?(now?: number): Promise<void>;
}

/** local 后端：bash -c 直跑宿主（超时 SIGKILL 进程组、输出截断、流式 onData）。 */
export function localCodingBackend(): CodingExecutionBackend & { name: "local" } {
	return {
		name: "local",
		async run(command, opts) {
			// Windows（开发机/git-bash）经 PATH 解析 bash；POSIX 平台为系统 bash。
			const bash = process.platform === "win32" ? "bash" : "/bin/bash";
			const result = await runProcess(bash, ["--noprofile", "--norc", "-c", command], {
				cwd: opts.cwd, timeoutMs: opts.timeoutMs, signal: opts.signal, onData: opts.onData,
				env: codingEnv(opts.cwd),
			});
			return { exitCode: result.code };
		},
	};
}

export interface DockerCliRunOptions {
	timeoutMs: number;
	signal?: AbortSignal;
	onData?: (data: Buffer) => void;
}

export type DockerCliRunner = (args: string[], opts: DockerCliRunOptions) => Promise<{ code: number | null; stdout: string; stderr: string }>;

/** 容器名：workspace root 哈希（同 root 跨委派/跨进程重启复用同一容器）。 */
export function codingContainerName(root: string): string {
	return `minipibot-coding-${createHash("sha256").update(root).digest("hex").slice(0, 12)}`;
}

const CONTAINER_LABEL = "minipibot.root";

/** docker run 加固 flags（Hermes 式默认加固，验收逐项 pin）：只读根 fs + tmpfs /tmp、drop all caps、禁提权、PID 上限、仅工作区卷可写、不挂 docker socket、HOME 钉在工作区卷。 */
export function dockerRunArgs(name: string, root: string, image: string): string[] {
	return [
		"run", "-d", "--name", name,
		"--read-only",
		"--tmpfs", "/tmp:rw,noexec,nosuid,size=64m",
		"--cap-drop=ALL",
		"--security-opt", "no-new-privileges",
		"--pids-limit", "256",
		"--label", `${CONTAINER_LABEL}=${root}`,
		"--volume", `${root}:${root}:rw`,
		"--workdir", root,
		"--env", `HOME=${root}`,
		"--env", "LANG=C.UTF-8",
		"--env", "TERM=dumb",
		image,
		"sleep", "infinity",
	];
}

export interface DockerBackendOptions {
	image: string;
	/** docker CLI（默认 PATH 上的 docker）；测试注入 fake runner 时无关。 */
	dockerCli?: string;
	/** 容器闲置停机阈值（默认 = 会话闲置 TTL 15min）；stop 不 rm，环境状态保留。 */
	idleTtlMs?: number;
	/** 默认 runProcess 包装（docker CLI 子进程）；测试注入 fake。 */
	runner?: DockerCliRunner;
	now?: () => number;
}

/**
 * docker 持久会话容器后端。生命周期：
 * - 首次命令 inspect 无容器 → `docker run -d`（加固 flags + 工作区卷）长驻；
 * - 容器存在但 stopped → `docker start`（环境状态保留）；
 * - 后续全部命令 `docker exec` 路由进同一容器；
 * - 进程重启后容器仍在：inspect 复检 Running 即收养（重置闲置计时）；
 * - 闲置超 TTL → `docker stop`（不 rm）；workspace 目录消失 → 每日 prune `docker rm -f`
 *   （workspace 在宿主卷，容器删除不丢文件）。
 * fail-closed：docker CLI/daemon 不可用 → 明确报错不执行，绝不静默回退 local
 * （静默降级会让「以为有沙箱」的会话直跑宿主，方向性错误）。
 */
export function createDockerCodingBackend(opts: DockerBackendOptions): CodingExecutionBackend & { name: "docker" } {
	if (!opts.image) throw new Error("docker 编码后端需要 MINIPIBOT_CODING_DOCKER_IMAGE（arm64 基础镜像）");
	const docker = opts.dockerCli ?? "docker";
	// Windows 部署 fail-closed：真实 docker 调用在 Windows 开发形态不可用（容器内路径视图与宿主不一致）；
	// 注入 runner 的单测路由逻辑与平台无关，不受此限制。
	const windowsGuard = process.platform === "win32" && !opts.runner;
	// docker exec 的容器内进程不受宿主进程组 SIGKILL 波及；宿主侧只杀 docker CLI 客户端，
	// 容器内命令可能继续运行（已知边界，与外部引擎同档声明）。
	const runner: DockerCliRunner = opts.runner ?? ((args, runOpts) => runProcess(docker, args, {
		cwd: "/", timeoutMs: runOpts.timeoutMs, signal: runOpts.signal, onData: runOpts.onData, env: { ...process.env },
	}));
	const idleTtlMs = opts.idleTtlMs ?? 15 * 60_000;
	const now = opts.now ?? Date.now;
	/** 已知容器 → 最近使用时刻（用于闲置 stop；进程重启后 inspect 复检时收养）。 */
	const lastUsed = new Map<string, number>();

	async function inspectRunning(name: string, timeoutMs: number): Promise<"running" | "stopped" | "missing" | "unavailable"> {
		try {
			const state = await runner(["inspect", "-f", "{{.State.Running}}", name], { timeoutMs: Math.min(timeoutMs, 10_000) });
			if (state.code !== 0) return "missing";
			return state.stdout.trim() === "true" ? "running" : "stopped";
		} catch (error) {
			// daemon 未起 / docker CLI 不存在：明确报错方向（不区分细节），绝不回退 local。
			throw new Error(`docker 编码后端不可用（无法检查容器）：${(error as Error).message}`);
		}
	}

	return {
		name: "docker",
		async run(command, runOpts) {
			if (windowsGuard) {
				throw new Error("docker 编码后端仅支持 POSIX 部署（Windows 开发形态请用 MINIPIBOT_CODING_BACKEND=local）");
			}
			const name = codingContainerName(runOpts.cwd);
			const state = await inspectRunning(name, runOpts.timeoutMs);
			if (state === "missing") {
				log.info("[coding-docker] creating persistent container", { name, root: runOpts.cwd });
				const created = await runner(dockerRunArgs(name, runOpts.cwd, opts.image), { timeoutMs: runOpts.timeoutMs, signal: runOpts.signal });
				if (created.code !== 0) throw new Error(`docker 编码容器创建失败：${(created.stderr || created.stdout || `exit ${created.code}`).slice(0, 400)}`);
			} else if (state === "stopped") {
				const started = await runner(["start", name], { timeoutMs: runOpts.timeoutMs, signal: runOpts.signal });
				if (started.code !== 0) throw new Error(`docker 编码容器启动失败：${(started.stderr || `exit ${started.code}`).slice(0, 400)}`);
			}
			lastUsed.set(name, now());
			// 命令经 exec 路由进同一容器（环境即状态）；HOME 钉在工作区卷（可写）。
			const result = await runner([
				"exec", "--workdir", runOpts.cwd,
				"--env", `HOME=${runOpts.cwd}`, "--env", "LANG=C.UTF-8", "--env", "TERM=dumb",
				name, "/bin/bash", "--noprofile", "--norc", "-c", command,
			], { timeoutMs: runOpts.timeoutMs, signal: runOpts.signal, onData: runOpts.onData });
			return { exitCode: result.code };
		},
		async sweep(sweepNow = Date.now()) {
			for (const [name, used] of [...lastUsed]) {
				if (sweepNow - used < idleTtlMs) continue;
				lastUsed.delete(name);
				try {
					const stopped = await runner(["stop", name], { timeoutMs: 30_000 });
					if (stopped.code === 0) log.info("[coding-docker] idle container stopped", { name });
				} catch (error) {
					log.warn("[coding-docker] idle stop failed:", { name, message: (error as Error).message });
				}
			}
		},
	};
}

/**
 * 每日容器清理：label 记录 workspace root，root 已消失（scratch 被 tmp 清理、项目下线）
 * 的容器 `docker rm -f`——容器删除不丢文件（workspace 在宿主卷）。挂 60s sweeper 的
 * 每日节流（同 tempCleaner 模式）。返回本次 prune 数（诊断/测试用）。
 */
export function createCodingContainerPruner(opts: { dockerCli?: string; runner?: DockerCliRunner; hour?: number; now?: () => number }): { maybeRun(): Promise<{ ran: boolean; pruned: number }> } {
	const runner: DockerCliRunner = opts.runner ?? ((args, runOpts) => runProcess(opts.dockerCli ?? "docker", args, { cwd: "/", timeoutMs: runOpts.timeoutMs, env: { ...process.env } }));
	const hour = opts.hour ?? 4;
	const now = opts.now ?? Date.now;
	let lastRunDate = "";
	return {
		async maybeRun(): Promise<{ ran: boolean; pruned: number }> {
			const date = new Date(now());
			const key = `${date.getFullYear()}-${date.getMonth() + 1}-${date.getDate()}`;
			if (date.getHours() < hour || key === lastRunDate) return { ran: false, pruned: 0 };
			lastRunDate = key;
			let pruned = 0;
			try {
				const listed = await runner(["ps", "-a", "--filter", "name=minipibot-coding-", "--format", "{{.Names}}"], { timeoutMs: 30_000 });
				if (listed.code !== 0) return { ran: true, pruned: 0 };
				for (const name of listed.stdout.split("\n").map((line) => line.trim()).filter(Boolean)) {
					const meta = await runner(["inspect", "-f", `{{index .Config.Labels "${CONTAINER_LABEL}"}}`, name], { timeoutMs: 10_000 });
					const root = meta.stdout.trim();
					// root 仍在宿主 → 保留（容器环境状态还有用）；root 消失 → 容器无主，rm -f。
					if (root && !fs.existsSync(root)) {
						const removed = await runner(["rm", "-f", name], { timeoutMs: 30_000 });
						if (removed.code === 0) {
							pruned += 1;
							log.info("[coding-docker] pruned container of missing workspace", { name, root });
						}
					}
				}
			} catch (error) {
				// docker 不可用（含 local 后端部署）：静默跳过——prune 是维护任务，不是故障。
				log.info("[coding-docker] prune skipped:", (error as Error).message);
			}
			return { ran: true, pruned };
		},
	};
}

/** 后端单例（每进程每配置一份；docker 容器名/闲置状态是进程级语义）。 */
let cachedBackend: { key: string; backend: CodingExecutionBackend } | undefined;

/** 按配置解析编码执行后端（local 默认 / docker opt-in）；pi-coding bash 工具与 sweeper 共用。 */
export function resolveCodingBackend(config: Pick<AppConfig, "codingBackend" | "codingDockerImage" | "stateDir">): CodingExecutionBackend {
	const key = `${config.codingBackend}:${config.codingDockerImage}`;
	if (cachedBackend?.key === key) return cachedBackend.backend;
	let backend: CodingExecutionBackend;
	if (config.codingBackend === "docker") {
		backend = createDockerCodingBackend({ image: config.codingDockerImage });
	} else if (config.codingBackend === "ssh") {
		// BRD-008 C（FR-4）：ssh 远端后端（GATE3 REWORK QA-2）——门禁链在前（B 正交性）。
		const { readRemoteConfig, remoteReadiness, createSshRemoteBackend } = require("./remote-backend.ts") as typeof import("./remote-backend.ts");
		const remote = readRemoteConfig((config as { stateDir?: string }).stateDir ?? "");
		if (!remoteReadiness(remote).ready) {
			log.warn("[coding] ssh backend unavailable:", remoteReadiness(remote).reason ?? "?");
			backend = localCodingBackend(); // schema fail-closed：不可用 ssh 回落 local（配置缺失→local 非回退 BR-005——显式 ssh 可用时走 ssh）
		} else {
			backend = createSshRemoteBackend({ config: remote });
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
	name: "local" | "docker" | "ssh";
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

export function backendCapabilities(name: "local" | "docker" | "ssh"): BackendCapabilities {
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
	if (name === "docker") {
		return {
			name: "docker",
			filePersistence: "容器卷同路径挂载（stop 保留、rm 丢失；workspace 消失每日 prune）",
			commandExecution: "docker exec 进工作区持久容器（环境即状态：依赖安装跨委派保留）",
			processLifecycle: "容器内 exec 进程（宿主侧只杀 docker CLI 客户端——容器内命令可能继续运行，已知边界）",
			network: "容器默认网桥（share-net）",
			stateSemantics: "容器按 workspace 持久；闲置超 TTL stop（不 rm）；宿主重启后 inspect 收养且闲置计时重置",
		};
	}
	return {
		name: "local",
		filePersistence: "宿主工作区卷（即写即持久）",
		commandExecution: "bash -c 直跑宿主（cwd=工作区）",
		processLifecycle: "宿主 detached 进程组；超时/取消 SIGKILL 进程组必杀",
		network: "宿主网络（bwrap 沙箱激活时按 net 策略）",
		stateSemantics: "无容器状态；进程退出即回收",
	};
}

/** 降级/不可用原因枚举（/status 与 doctor --tools 解释用；诊断只读不构造连接）。 */
export type BackendDegradation =
	| { code: "sandbox_gate_only"; detail: string }
	| { code: "docker_image_missing"; detail: string }
	| { code: "docker_daemon_unavailable"; detail: string }
	| { code: "docker_windows_unsupported"; detail: string };

export interface BackendProbe {
	available: boolean;
	reason?: string;
	degradations: BackendDegradation[];
}

/**
 * 运行时探测（只读）：docker probe = `docker version --format` ping（≤3s，只读查询——
 * 与 A「诊断不起连接/进程」一致）；local probe 恒可用（bwrap 缺席 → 附注 gate-only 降级）。
 * 显式 docker 失败即失败，不回退 local（BR-005，fail-closed 语义已在执行路径钉住）。
 */
export async function probeBackend(config: { codingBackend: string; codingDockerImage: string; stateDir?: string }, runner?: DockerCliRunner): Promise<BackendProbe> {
	const degradations: BackendDegradation[] = [];
	if (config.codingBackend === "docker") {
		if (!config.codingDockerImage) {
			return { available: false, reason: "docker_image_missing：MINIPIBOT_CODING_DOCKER_IMAGE 未配置（docker 后端必配）", degradations: [{ code: "docker_image_missing", detail: "MINIPIBOT_CODING_DOCKER_IMAGE 为空" }] };
		}
		if (process.platform === "win32" && !runner) {
			return { available: false, reason: "docker_windows_unsupported：Windows 开发形态不支持 docker 后端", degradations: [{ code: "docker_windows_unsupported", detail: "process.platform === win32" }] };
		}
		try {
			const probeRunner = runner ?? ((args, runOpts) => runProcess("docker", args, { cwd: "/", timeoutMs: runOpts.timeoutMs, env: { ...process.env } }));
			const version = await probeRunner(["version", "--format", "{{.Server.Version}}"], { timeoutMs: 3000 });
			if (version.code !== 0) {
				return { available: false, reason: `docker_daemon_unavailable：daemon 不可达（exit ${version.code}）`, degradations: [{ code: "docker_daemon_unavailable", detail: "docker version ping 失败" }] };
			}
			return { available: true, degradations };
		} catch (error) {
			return { available: false, reason: `docker_daemon_unavailable：${(error as Error).message}`, degradations: [{ code: "docker_daemon_unavailable", detail: (error as Error).message.slice(0, 200) }] };
		}
	}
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

/** /status Backend 行（三元组：可用后端/当前生效/降级原因——诊断只读）。 */
export async function backendStatusLine(config: { codingBackend: string; codingDockerImage: string; stateDir?: string }): Promise<string> {
	const probe = await probeBackend(config);
	const effective = config.codingBackend;
	if (effective === "docker") {
		return probe.available
			? `docker（生效；镜像 ${config.codingDockerImage}）；local 可用`
			: `docker（生效但不可用：${probe.reason}）——显式选择不回退 local（BR-005）；local 可用`;
	}
	const notes = probe.degradations.map((entry) => `${entry.code}（${entry.detail}）`).join("；");
	return `local（生效${notes ? `；${notes}` : ""}）；docker 需显式配置（MINIPIBOT_CODING_BACKEND=docker + 镜像）`;
}
