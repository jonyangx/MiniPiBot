#!/usr/bin/env node
// minipibot CLI 入口：以 strip-types 方式拉起 src/cli/index.ts（要求 Node >= 22.19，BRD-016 模块化入口）。
// F5（BRD-047）：shim 头部 Node 版本守卫——旧 Node 下 `--experimental-strip-types` 报晦涩
// "bad option"（<22.6 无该 flag；22.6–22.18 strip-types 语义不完整），engines 仅在 npm install
// 时告警（npm i -g 甚至不告警），用户第一入口拿到的是与版本无关的语法错误堆栈。守卫在
// 任何子进程拉起之前执行；代码形态保持旧 Node 可解析（纯字符串拼接 + Number 字段比较，
// 无新语法；下方既有 `code ?? 0` 亦改写为等价三元，把本文件可解析下限压至 ESM 支持下限）。
// MINIPIBOT_TEST_NODE_VERSION 为测试注入口径（同 MINIPIBOT_TEST_SDK 测试钩子先例），
// 生产环境无人设置即读真实 process.versions.node。
const versionRaw =
	(process.env && process.env.MINIPIBOT_TEST_NODE_VERSION) ||
	(process.versions && process.versions.node) ||
	"";
const versionParts = String(versionRaw).split(".");
const versionMajor = Number(versionParts[0]);
const versionMinor = Number(versionParts[1] || 0);
const versionOk = Boolean(versionRaw)
	&& (versionMajor > 22 || (versionMajor === 22 && versionMinor >= 19));
if (!versionOk) {
	console.error(
		"[minipibot] 需要 Node >= 22.19.0（当前 " + (versionRaw || "未知")
		+ "）——请升级 Node 后重试: https://nodejs.org",
	);
	process.exit(1);
}
import { spawn } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
// F10（BRD-048）：信号转发/退出码映射收敛到 scripts/forward-signals.mjs 单一逻辑源
//（与 scripts/dev.mjs 同源；dev 面差异——不 re-raise、以 128+n 码退出——见模块头注释）。
import { FORWARDED_SIGNALS, forwardSignals, removeSignalForwarding, signalExitCode } from "../scripts/forward-signals.mjs";

const here = dirname(fileURLToPath(import.meta.url));

// 终止类信号转发（2026-12-07）：shim 只是启动器，生命周期跟随 child——收到信号转投 child，
// `kill <shim-pid>` 不再孤儿化真正的 serve 进程。child 对重复投递幂等：serve.ts 关停链有
// stopping 守卫；terminal-chat 的 readline 重复 close 无副作用；交互终端 Ctrl+C 本来就是
// 进程组广播（child 先收原生一份），转发只补「显式 kill shim pid / 终端关闭 SIGHUP」的缺口。

function launch(args) {
	const child = spawn(process.execPath, ["--experimental-strip-types", ...args], { stdio: "inherit" });
	forwardSignals(child, FORWARDED_SIGNALS);
	child.on("error", (err) => {
		console.error("[minipibot] spawn failed:", err.message);
		process.exit(1);
	});
	child.on("exit", (code, signal) => {
		if (signal) {
			// child 被信号杀死 → shim 复刻同一信号死法：先摘掉转发处理器恢复默认 disposition，
			// 再对自身重发同一信号（否则 handler 会把重发又转投给已死的 child，shim 变僵尸）。
			removeSignalForwarding(FORWARDED_SIGNALS);
			process.kill(process.pid, signal);
			// 兜底：个别平台信号被吞（如 Windows 模拟信号或 SIG_IGN 继承）——按 128+n 约定退出码收场（不 unref，避免事件循环立刻以 0 退出）。
			const fallback = signalExitCode(signal);
			setTimeout(() => process.exit(fallback), 50);
			return;
		}
		// `code != null ? code : 0` 等价于 `??`，但可解析下限更老（F5：守卫报错路径本身须在旧 Node 可解析）。
		process.exit(code != null ? code : 0);
	});
}

if (process.argv[2] === "gateway" && process.argv[3] === "mcp-stdio") {
	// BRD-015 D3：`gateway mcp-stdio` 是纯协议转发薄壳——直接拉起 src/gateway/mcp-stdio.ts，
	// 绝不加载 CLI 主入口的完整进程装配（更不会加载 Pi SDK / 创建第二个 ModelRuntime）。
	launch([join(here, "..", "src", "gateway", "mcp-stdio.ts"), ...process.argv.slice(2)]);
} else {
	// BRD-016：命令级懒加载入口（framework + 命令表，重模块仅命令内动态 import）。
	launch([join(here, "..", "src", "cli", "index.ts"), ...process.argv.slice(2)]);
}
