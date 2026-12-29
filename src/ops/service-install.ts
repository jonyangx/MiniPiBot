import { readableError } from "../infra/error-message.ts";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { platformId, type PlatformId } from "../infra/platform.ts";
import type { AppConfig } from "../config/config.ts";
import { sendControlCommand } from "./control-channel.ts";
import { recordForcedStop } from "./recovery.ts";
import {
	daemonStart,
	daemonStatus,
	daemonStop,
	isPidAlive,
	readPidFile,
	restartService,
	resolveBackend,
	SERVICE_NAME,
	type Backend,
} from "./service.ts";

/**
 * 服务托管（BRD-013 R2）：按平台把 MiniPiBot 安装为系统常驻服务。
 * - linux：systemd（既有 unit + resolveBackend 收编；安装输出 unit 文件）
 * - darwin：launchd LaunchAgent（~/Library/LaunchAgents；bootstrap gui/$UID，旧 macOS 回退 load）
 * - win32：任务计划程序（D2 用户拍板：不引入 WinSW/NSSM；XML 定义 + schtasks /Create）
 * - 其余：内置守护进程（daemon 后端转调 service.ts，不做安装动作）
 *
 * 服务命令统一 `minipibot service install|uninstall|start|stop|restart|status`；
 * 顶层 start/stop/restart/status 内部转调本模块（行为向后兼容）。
 */

export type ServiceBackendId = "systemd" | "launchd" | "schtasks" | "daemon";

export interface ServiceCommandResult {
	code: number;
	/** 面向用户的输出（CLI 直接打印）。 */
	output: string;
}

export interface ServiceBackend {
	id: ServiceBackendId;
	install(config: AppConfig): Promise<ServiceCommandResult>;
	uninstall(config: AppConfig): Promise<ServiceCommandResult>;
	start(config: AppConfig): Promise<ServiceCommandResult>;
	stop(config: AppConfig): Promise<ServiceCommandResult>;
	restart(config: AppConfig): Promise<ServiceCommandResult>;
	status(config: AppConfig): Promise<ServiceCommandResult>;
}

/** 有 systemd 且装了 unit（或正在 install）→ systemd；darwin → launchd；win32 → schtasks；其余 daemon。 */
export function resolveServiceBackend(
	platform: PlatformId = platformId(),
	exists: (p: string) => boolean = fs.existsSync,
	opts?: { forInstall?: boolean },
): ServiceBackend {
	if (platform === "linux") {
		if (!exists("/run/systemd/system")) return daemonBackend;
		if (opts?.forInstall) return systemdBackend;
		return exists(`/etc/systemd/system/${SERVICE_NAME}.service`) || exists(`/usr/lib/systemd/system/${SERVICE_NAME}.service`)
			? systemdBackend
			: daemonBackend;
	}
	if (platform === "darwin") return launchdBackend;
	if (platform === "win32") return schtasksBackend;
	return daemonBackend;
}

/* ---------------- daemon 后端（转调 service.ts；无安装动作） ---------------- */

export const daemonBackend: ServiceBackend = {
	id: "daemon",
	async install() {
		return { code: 0, output: "daemon 后端无需安装（`minipibot start` 即内置守护进程模式）" };
	},
	async uninstall() {
		return { code: 0, output: "daemon 后端无需卸载" };
	},
	async start(config) {
		return { code: await daemonStart(config), output: "" };
	},
	async stop(config) {
		return { code: await daemonStop(config), output: "" };
	},
	async restart(config) {
		return { code: await restartService(config, "daemon"), output: "" };
	},
	async status(config) {
		return { code: daemonStatus(config), output: "" };
	},
};

/* ---------------- systemd 后端（unit 已在部署时提供；install/uninstall 落盘/删除 unit 文件） ---------------- */

/** systemd unit 内容（纯函数便于金表测试；ExecStart 由运行形态推导）。 */
export function systemdUnit(): string {
	return `[Unit]
Description=MiniPiBot (WeCom AI bot on Pi)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory=${process.cwd()}
ExecStart=${process.execPath} --experimental-strip-types ${path.resolve(import.meta.dirname ?? ".", "../index.ts")}
Restart=always
RestartSec=5
Environment=MINIPIBOT_STATE_DIR=%h/.minipibot

[Install]
WantedBy=default.target
`;
}

export const systemdBackend: ServiceBackend = {
	id: "systemd",
	async install(config) {
		const unitDir = "/etc/systemd/system";
		const unit = path.join(unitDir, `${SERVICE_NAME}.service`);
		try {
			fs.mkdirSync(unitDir, { recursive: true });
			fs.writeFileSync(unit, systemdUnit(), { mode: 0o644 });
		} catch (err) {
			return { code: 1, output: `systemd 服务文件写入失败：${readableError(err)}` };
		}
		const code = run(["systemctl", "daemon-reload"], ["systemctl", "--user", "daemon-reload"]);
		void config;
		return { code, output: `unit 已写入 ${unit}（daemon-reload exit ${code}）` };
	},
	async uninstall() {
		const unit = `/etc/systemd/system/${SERVICE_NAME}.service`;
		try { fs.rmSync(unit, { force: true }); } catch (err) {
			return { code: 1, output: `systemd 服务文件删除失败：${readableError(err)}` };
		}
		run(["systemctl", "daemon-reload"], ["systemctl", "--user", "daemon-reload"]);
		return { code: 0, output: `unit 已删除：${unit}` };
	},
	async start() {
		return { code: run(["systemctl", "start", SERVICE_NAME], ["systemctl", "--user", "start", SERVICE_NAME]), output: "" };
	},
	async stop() {
		return { code: run(["systemctl", "stop", SERVICE_NAME], ["systemctl", "--user", "stop", SERVICE_NAME]), output: "" };
	},
	async restart() {
		return { code: run(["systemctl", "restart", SERVICE_NAME], ["systemctl", "--user", "restart", SERVICE_NAME]), output: "" };
	},
	async status() {
		return { code: run(["systemctl", "status", SERVICE_NAME], ["systemctl", "--user", "status", SERVICE_NAME]), output: "" };
	},
};

/** systemctl 转发：系统级失败且非 root → sudo 重试；用户级失败 → --user 重试。 */
function run(args: string[], fallback: string[]): number {
	const bin = args[0];
	const fallbackBin = fallback[0];
	// 防御守卫：调用方恒传 systemctl 字面量开头的非空数组，二者不可能 undefined；undefined 分支与命令失败路径一致（返回非零退出码）。
	if (bin === undefined || fallbackBin === undefined) return 1;
	let res = spawnSync(bin, args.slice(1), { stdio: "inherit" });
	if ((res.status ?? 1) !== 0) {
		if (typeof process.getuid === "function" && process.getuid() !== 0) {
			res = spawnSync("sudo", args, { stdio: "inherit" });
		}
		if ((res.status ?? 1) !== 0) res = spawnSync(fallbackBin, fallback.slice(1), { stdio: "inherit" });
	}
	return res.status ?? 1;
}

/* ---------------- launchd 后端（darwin） ---------------- */

export const LAUNCHD_LABEL = "org.minipibot.bot";

/** launchd plist 内容（纯函数便于金表测试）。 */
export function launchdPlist(config: AppConfig): string {
	const entry = path.resolve(import.meta.dirname ?? ".", "../index.ts");
	const executable = process.env.MINIPIBOT_COMPILED_EXECUTABLE;
	const toolPath = [path.dirname(process.execPath), process.env.PATH].filter(Boolean).join(path.delimiter);
	const program = executable
		? `\t<key>ProgramArguments</key>\n\t<array>\n\t\t<string>${xmlEscape(executable)}</string>\n\t\t<string>run</string>\n\t</array>\n`
		: `\t<key>ProgramArguments</key>\n\t<array>\n\t\t<string>${xmlEscape(process.execPath)}</string>\n\t\t<string>--experimental-strip-types</string>\n\t\t<string>${xmlEscape(entry)}</string>\n\t\t<string>run</string>\n\t</array>\n`;
	return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
\t<key>Label</key>\n\t<string>${LAUNCHD_LABEL}</string>
${program}\t<key>RunAtLoad</key>\n\t<true/>
\t<key>KeepAlive</key>\n\t<true/>
\t<key>WorkingDirectory</key>\n\t<string>${xmlEscape(config.repoDir)}</string>
\t<key>EnvironmentVariables</key>
\t<dict>
\t\t<key>MINIPIBOT_STATE_DIR</key>
\t\t<string>${xmlEscape(config.stateDir)}</string>
\t\t<key>PATH</key>
\t\t<string>${xmlEscape(toolPath)}</string>
\t</dict>
\t<key>StandardOutPath</key>
\t<string>${xmlEscape(path.join(config.stateDir, "logs", "launchd.out.log"))}</string>
\t<key>StandardErrorPath</key>
\t<string>${xmlEscape(path.join(config.stateDir, "logs", "launchd.err.log"))}</string>
</dict>
</plist>
`;
}

function xmlEscape(s: string): string {
	return s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
}

function launchdPlistPath(): string {
	return path.join(os.homedir(), "Library", "LaunchAgents", `${LAUNCHD_LABEL}.plist`);
}

/** launchctl 转发；非 0 退出 throw（调用方转 result）。 */
function launchctl(args: string[]): void {
	const res = spawnSync("launchctl", args, { encoding: "utf8", timeout: 15_000 });
	if ((res.status ?? 1) !== 0) throw new Error(`launchctl ${args.join(" ")} 失败（exit ${res.status}）: ${(res.stderr ?? "").trim().slice(0, 200)}`);
}

/** 当前 uid（Windows 无 getuid——launchd/schtasks 分支只在对应平台执行，兜底 0 仅类型安全）。 */
function currentUid(): number {
	return typeof process.getuid === "function" ? process.getuid() : 0;
}

export const launchdBackend: ServiceBackend = {
	id: "launchd",
	async install(config) {
		const plist = launchdPlistPath();
		try {
			fs.mkdirSync(path.dirname(plist), { recursive: true });
			fs.writeFileSync(plist, launchdPlist(config), { mode: 0o644 });
		} catch (err) {
			return { code: 1, output: `plist 写入失败：${readableError(err)}` };
		}
		try {
			bootstrapLaunchd(plist);
		} catch (err) {
			return { code: 1, output: `plist 已写入但加载失败：${readableError(err)}` };
		}
		return { code: 0, output: `LaunchAgent 已安装并加载：${plist}` };
	},
	async uninstall() {
		const plist = launchdPlistPath();
		try { bootoutLaunchd(LAUNCHD_LABEL); } catch { /* 未加载视作已卸载 */ }
		try { fs.rmSync(plist, { force: true }); } catch (err) {
			return { code: 1, output: `plist 删除失败：${readableError(err)}` };
		}
		return { code: 0, output: `LaunchAgent 已卸载：${plist}` };
	},
	async start(config) {
		try {
			launchctl(["kickstart", `-k`, `gui/${currentUid()}/${LAUNCHD_LABEL}`]);
			return { code: 0, output: `已启动 ${LAUNCHD_LABEL}` };
		} catch (err) {
			void config;
			return { code: 1, output: `启动失败（先 install）：${readableError(err)}` };
		}
	},
	async stop() {
		try {
			launchctl(["kill", "SIGTERM", `gui/${currentUid()}/${LAUNCHD_LABEL}`]);
			return { code: 0, output: "已发送 SIGTERM（launchd KeepAlive 会等待退出，不自动拉起 kill 中的实例）" };
		} catch (err) {
			return { code: 1, output: `停止失败：${readableError(err)}` };
		}
	},
	async restart(config) {
		const stopped = await this.stop(config);
		if (stopped.code !== 0) return stopped;
		await new Promise((r) => setTimeout(r, 1_000));
		return this.start(config);
	},
	async status(config) {
		try {
			launchctl(["print", `gui/${currentUid()}/${LAUNCHD_LABEL}`]);
			return { code: 0, output: "" };
		} catch {
			void config;
			return { code: 3, output: "未运行（LaunchAgent 未加载）" };
		}
	},
};

function bootstrapLaunchd(plist: string): void {
	const uid = typeof process.getuid === "function" ? process.getuid() : null;
	if (uid !== null) {
		try {
			launchctl(["bootstrap", `gui/${uid}`, plist]); // macOS 10.11+ 现代路径
			return;
		} catch { /* 旧 macOS 回退 load */ }
	}
	launchctl(["load", "-w", plist]);
}

function bootoutLaunchd(label: string): void {
	const uid = typeof process.getuid === "function" ? process.getuid() : null;
	if (uid !== null) {
		try {
			launchctl(["bootout", `gui/${uid}/${label}`]);
			return;
		} catch { /* 旧 macOS 回退 unload */ }
	}
	launchctl(["unload", "-w", path.join(os.homedir(), "Library", "LaunchAgents", `${label}.plist`)]);
}

/* ---------------- schtasks 后端（win32，D2：任务计划程序） ---------------- */

export const SCHTASKS_TASK = "MiniPiBot";

/** 任务 XML（纯函数便于金表测试）：登录/开机触发、失败重启 ×3、无时限、交互令牌+最低权限。 */
export function schtasksTaskXml(config: AppConfig): string {
	const executable = process.env.MINIPIBOT_COMPILED_EXECUTABLE;
	// 产物是 node shebang 的 JS 文件：任务计划程序无法按文件关联执行 .mjs，
	// Command 恒为 node，产物路径作为首个带引号参数（xmlEscape 转义内嵌引号）。
	const command = process.execPath;
	const args = executable
		? `"${executable}" run`
		: `--experimental-strip-types "${path.resolve(import.meta.dirname ?? ".", "../index.ts")}" run`;
	return `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
\t<Triggers>
\t\t<LogonTrigger><Enabled>true</Enabled></LogonTrigger>
\t\t<BootTrigger><Enabled>true</Enabled></BootTrigger>
\t</Triggers>
\t<Principals>
\t\t<Principal id="Author"><LogonType>InteractiveToken</LogonType><RunLevel>LeastPrivilege</RunLevel></Principal>
\t</Principals>
\t<Settings>
\t\t<MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
\t\t<DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
\t\t<StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
\t\t<ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
\t\t<RestartOnFailure><Interval>PT1M</Interval><Count>3</Count></RestartOnFailure>
\t</Settings>
\t<Actions Context="Author">
\t\t<Exec>
\t\t\t<Command>${xmlEscape(command)}</Command>
\t\t\t<Arguments>${xmlEscape(args)}</Arguments>
\t\t\t<WorkingDirectory>${xmlEscape(config.stateDir)}</WorkingDirectory>
\t\t</Exec>
\t</Actions>
</Task>
`;
}

/** schtasks 转发；非 0 退出 throw。 */
function schtasks(args: string[]): string {
	const res = spawnSync("schtasks", args, { encoding: "utf8", timeout: 20_000, windowsHide: true });
	if ((res.status ?? 1) !== 0) throw new Error(`schtasks ${args[0]} 失败（exit ${res.status}）: ${(res.stderr ?? res.stdout ?? "").trim().slice(0, 200)}`);
	return res.stdout ?? "";
}

/**
 * win32 原地替换产物后重注册计划任务（幂等 /F 覆盖）：
 * 旧版 .exe → 新版 .mjs 的内容替换使既有任务 Command 指向的文件类型失效，
 * 必须按新 XML（Command=node）重建。仅 win32 调用。
 * install 后端仅触碰 stateDir（XML 落盘路径），故接受结构化子集。
 */
export async function refreshWindowsTask(config: Pick<AppConfig, "stateDir">): Promise<{ code: number; output: string }> {
	return schtasksBackend.install(config as AppConfig);
}

export const schtasksBackend: ServiceBackend = {
	id: "schtasks",
	async install(config) {
		const xmlPath = path.join(config.stateDir, `${SCHTASKS_TASK}.task.xml`);
		try {
			fs.mkdirSync(config.stateDir, { recursive: true });
			// XML 声明 UTF-16 → 写 UTF-16LE + BOM（schtasks /XML 对无 BOM 的 UTF-16 解析报错）。
			fs.writeFileSync(xmlPath, Buffer.from(`\uFEFF${schtasksTaskXml(config)}`, "utf16le"));
			schtasks(["/Create", `/TN`, SCHTASKS_TASK, "/F", `/XML`, xmlPath]);
		} catch (err) {
			return { code: 1, output: `任务注册失败：${readableError(err)}` };
		}
		return { code: 0, output: `计划任务已注册（登录/开机自启，失败重启 ×3）：${SCHTASKS_TASK}` };
	},
	async uninstall() {
		try {
			schtasks(["/Delete", `/TN`, SCHTASKS_TASK, "/F"]);
		} catch (err) {
			return { code: 1, output: `任务删除失败：${readableError(err)}` };
		}
		return { code: 0, output: `计划任务已删除：${SCHTASKS_TASK}` };
	},
	async start() {
		try {
			schtasks(["/Run", `/TN`, SCHTASKS_TASK]);
			return { code: 0, output: `已启动 ${SCHTASKS_TASK}` };
		} catch (err) {
			return { code: 1, output: `启动失败（先 install）：${readableError(err)}` };
		}
	},
	// BRD-013 R2：控制通道优先优雅关停（/End 是 TerminateProcess 强杀）；15s 未退 /End + recordForcedStop。
	async stop(config) {
		const graceful = await sendControlCommand(config, "shutdown", { reason: "schtasks stop" }).catch(() => ({ ok: false, detail: "通道异常" }));
		if (graceful.ok) {
			const pid = readPidFile(config);
			const deadline = Date.now() + 15_000;
			while (pid && isPidAlive(pid) && Date.now() < deadline) {
				await new Promise((r) => setTimeout(r, 300));
			}
			if (pid && isPidAlive(pid)) {
				recordForcedStop(config, "schtasks stop 优雅关停超时", { pid });
				try { schtasks(["/End", `/TN`, SCHTASKS_TASK]); } catch { /* 进程已退/任务未装 */ }
			}
			return { code: 0, output: "已走控制通道优雅关停" };
		}
		try {
			schtasks(["/End", `/TN`, SCHTASKS_TASK]);
		} catch (err) {
			return { code: 1, output: `停止失败：${readableError(err)}` };
		}
		const pid = readPidFile(config);
		if (pid && isPidAlive(pid)) recordForcedStop(config, "schtasks /End 强制终止", { pid });
		return { code: 0, output: `已请求终止 ${SCHTASKS_TASK}` };
	},
	async restart(config) {
		const stopped = await this.stop(config);
		if (stopped.code !== 0) return stopped;
		await new Promise((r) => setTimeout(r, 1_000));
		return this.start(config);
	},
	async status() {
		try {
			const out = schtasks(["/Query", `/TN`, SCHTASKS_TASK, "/FO", "LIST"]);
			return { code: 0, output: out.trim() };
		} catch {
			return { code: 3, output: "未安装（计划任务不存在）" };
		}
	},
};

/** service 命令入口（CLI 转调）：按平台解析后端并执行动词。 */
export async function runServiceCommand(config: AppConfig, verb: string): Promise<number> {
	const verbs = ["install", "uninstall", "start", "stop", "restart", "status"] as const;
	type Verb = (typeof verbs)[number];
	if (!(verbs as readonly string[]).includes(verb)) {
		console.log(`未知动词 ${verb}——可用: install | uninstall | start | stop | restart | status`);
		return 1;
	}
	const backend = resolveServiceBackend(platformId(), fs.existsSync, { forInstall: verb === "install" });
	const result = await backend[verb as Verb](config);
	if (result.output) console.log(result.output);
	return result.code;
}

/** 顶层 start/stop/restart/status 的后端收口（原 resolveBackend 语义 + launchd/schtasks）。 */
export function serviceBackendForTopLevel(platform: PlatformId = platformId(), exists: (p: string) => boolean = fs.existsSync): Backend | "launchd" | "schtasks" {
	const id = resolveServiceBackend(platform, exists).id;
	return id === "daemon" ? resolveBackend(exists, platform) : id;
}
