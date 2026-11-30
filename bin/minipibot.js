#!/usr/bin/env node
// minipibot CLI 入口：以 strip-types 方式拉起 src/cli.ts（要求 Node >= 22.19）。
import { spawn } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const cli = join(dirname(fileURLToPath(import.meta.url)), "..", "src", "cli", "cli.ts");
const child = spawn(process.execPath, ["--experimental-strip-types", cli, ...process.argv.slice(2)], {
	stdio: "inherit",
});
child.on("exit", (code, signal) => {
	if (signal) process.kill(process.pid, signal);
	else process.exit(code ?? 0);
});
