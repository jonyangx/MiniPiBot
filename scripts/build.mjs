#!/usr/bin/env node
/**
 * 构建独立单文件产物并部署到 <stateDir>/bin/（BRD-032 R5/D1 单一真相源；scripts/build.sh 转发至此）。
 *
 * POSIX 部署：minipibot + start.sh / stop.sh / restart.sh / boot-guard.sh
 * Windows 部署：minipibot.mjs + start.ps1 / start.bat / stop.bat / restart.bat / boot-guard.mjs
 * 注意：替换正在运行的二进制前请先停止服务（stop.sh / stop.bat）。
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const win32 = process.platform === "win32";
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const stateDir = process.env.MINIPIBOT_STATE_DIR || path.join(os.homedir(), ".minipibot");
const binDir = path.join(stateDir, "bin");
const artifactName = win32 ? "minipibot.mjs" : "minipibot";
const opsScripts = win32
	? ["start.ps1", "start.bat", "stop.bat", "restart.bat", "boot-guard.mjs"]
	: ["start.sh", "stop.sh", "restart.sh", "boot-guard.sh"];

function replaceWithRetry(src, dest) {
	const delays = win32 ? [10, 20, 40, 80, 160, 320, 320, 320] : [0];
	let lastErr;
	for (const d of delays) {
		try {
			fs.renameSync(src, dest);
			return;
		} catch (err) {
			lastErr = err;
			if (!win32 || (err?.code !== "EPERM" && err?.code !== "EBUSY" && err?.code !== "EACCES")) throw err;
			Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, d);
		}
	}
	throw new Error(`无法替换 ${dest}（可能被占用）: ${lastErr?.message ?? lastErr}`);
}

const build = spawnSync(process.execPath, [path.join(root, "scripts", "build-bin.mjs"), ...process.argv.slice(2)], {
	cwd: root, stdio: "inherit",
});
if ((build.status ?? 1) !== 0) process.exit(build.status ?? 1);

const distFile = path.join(root, "dist", artifactName);
if (!fs.existsSync(distFile)) {
	console.error(`[build] 未找到构建产物: ${distFile}`);
	process.exit(1);
}

fs.mkdirSync(binDir, { recursive: true });
const stageDir = fs.mkdtempSync(path.join(binDir, ".minipibot-deploy-"));
try {
	const stagedBin = path.join(stageDir, artifactName);
	fs.copyFileSync(distFile, stagedBin);
	if (!win32) fs.chmodSync(stagedBin, 0o755);
	replaceWithRetry(stagedBin, path.join(binDir, artifactName));

	for (const name of opsScripts) {
		const src = path.join(root, "scripts", name);
		if (!fs.existsSync(src)) continue;
		const staged = path.join(stageDir, name);
		fs.copyFileSync(src, staged);
		if (!win32) fs.chmodSync(staged, 0o755);
		replaceWithRetry(staged, path.join(binDir, name));
	}
} finally {
	fs.rmSync(stageDir, { recursive: true, force: true });
}

console.log(`[build] 已部署: ${path.join(binDir, artifactName)}（运维脚本: ${opsScripts.join(", ")}）`);
