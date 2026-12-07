#!/usr/bin/env node
// minipibot CLI 入口：以 strip-types 方式拉起 src/cli/index.ts（要求 Node >= 22.19，BRD-016 模块化入口）。
import { spawn } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));

// 终止类信号转发（2026-12-07）：shim 只是启动器，生命周期跟随 child——收到信号转投 child，
// `kill <shim-pid>` 不再孤儿化真正的 serve 进程。child 对重复投递幂等：serve.ts 关停链有
// stopping 守卫；terminal-chat 的 readline 重复 close 无副作用；交互终端 Ctrl+C 本来就是
// 进程组广播（child 先收原生一份），转发只补「显式 kill shim pid / 终端关闭 SIGHUP」的缺口。
const FORWARDED_SIGNALS = ["SIGTERM", "SIGINT", "SIGBREAK", "SIGHUP"];

function launch(args) {
	const child = spawn(process.execPath, ["--experimental-strip-types", ...args], { stdio: "inherit" });
	for (const sig of FORWARDED_SIGNALS) {
		process.on(sig, () => {
			try { child.kill(sig); } catch { /* child 已退出 */ }
		});
	}
	child.on("error", (err) => {
		console.error("[minipibot] spawn failed:", err.message);
		process.exit(1);
	});
	child.on("exit", (code, signal) => {
		if (signal) {
			// child 被信号杀死 → shim 复刻同一信号死法：先摘掉转发处理器恢复默认 disposition，
			// 再对自身重发同一信号（否则 handler 会把重发又转投给已死的 child，shim 变僵尸）。
			for (const sig of FORWARDED_SIGNALS) process.removeAllListeners(sig);
			process.kill(process.pid, signal);
			// 兜底：个别平台信号被吞（如 Windows 模拟信号或 SIG_IGN 继承）——按 128+n 约定退出码收场（不 unref，避免事件循环立刻以 0 退出）。
			const fallback = signal === "SIGINT" ? 130 : signal === "SIGHUP" ? 129 : signal === "SIGBREAK" ? 149 : 143;
			setTimeout(() => process.exit(fallback), 50);
			return;
		}
		process.exit(code ?? 0);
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
