import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import embeddedApp from "./app.mjs" with { type: "file" };

// Bun 的独立产物无法解析外部 Pi SDK 的依赖树。让内嵌的应用在 Node 内加载私有 SDK。
const dir = mkdtempSync(path.join(tmpdir(), "minipibot-app-"));
try {
	const entry = path.join(dir, "app.mjs");
	writeFileSync(entry, readFileSync(embeddedApp), { mode: 0o600 });
	const worker = spawn("node", [entry, ...process.argv.slice(2)], {
		stdio: "inherit",
		env: { ...process.env, MINIPIBOT_COMPILED_EXECUTABLE: process.execPath },
	});
	const stop = (signal) => { worker.kill(signal); };
	process.on("SIGINT", stop);
	process.on("SIGTERM", stop);
	try {
		process.exitCode = await new Promise((resolve, reject) => {
			worker.once("error", reject);
			worker.once("exit", (code, signal) => resolve(code ?? (signal === "SIGINT" ? 130 : 143)));
		});
	} finally {
		process.off("SIGINT", stop);
		process.off("SIGTERM", stop);
	}
} catch (error) {
	console.error("MiniPiBot 二进制需要 Node.js 22.19 或更高版本。", error.message);
	process.exitCode = 1;
} finally {
	rmSync(dir, { recursive: true, force: true });
}
