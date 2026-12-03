#!/usr/bin/env node
// minipibot CLI 入口：以 strip-types 方式拉起 src/cli/index.ts（要求 Node >= 22.19，BRD-016 模块化入口）。
import { spawn } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));

// BRD-015 D3：`gateway mcp-stdio` 是纯协议转发薄壳——直接拉起 src/gateway/mcp-stdio.ts，
// 绝不加载 CLI 主入口的完整进程装配（更不会加载 Pi SDK / 创建第二个 ModelRuntime）。
if (process.argv[2] === "gateway" && process.argv[3] === "mcp-stdio") {
	const stdio = join(here, "..", "src", "gateway", "mcp-stdio.ts");
	const child = spawn(process.execPath, ["--experimental-strip-types", stdio, ...process.argv.slice(2)], {
		stdio: "inherit",
	});
	child.on("exit", (code, signal) => {
		if (signal) process.kill(process.pid, signal);
		else process.exit(code ?? 0);
	});
} else {
	// BRD-016：命令级懒加载入口（framework + 命令表，重模块仅命令内动态 import）。
	const cli = join(here, "..", "src", "cli", "index.ts");
	const child = spawn(process.execPath, ["--experimental-strip-types", cli, ...process.argv.slice(2)], {
		stdio: "inherit",
	});
	child.on("exit", (code, signal) => {
		if (signal) process.kill(process.pid, signal);
		else process.exit(code ?? 0);
	});
}
