#!/usr/bin/env node
// BRD-013 R7：构建脚本迁为 Node 实现（bash 版 build-bin.sh 保留薄包装）——Windows/macOS
// 无 /bin/sh 也能构建五平台产物（R7.2 发布矩阵）。逻辑与 bash 版逐段对应：
// bun 打包应用（src/cli/bin-entry.ts，define 注入 fetch-url skill 正文）→ bin-launcher.mjs
// 包装 → bun compile 单文件 → macOS ad-hoc codesign（未签名新二进制 SIGKILL exit 137）。
// 用法: npm run build:bin [-- --target=bun-linux-x64] [-- --outfile=dist/minipibot]
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import { tmpdir as os_tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
process.chdir(root);

const which = (name) => {
	const res = spawnSync(name, ["--version"], { encoding: "utf8", shell: process.platform === "win32" });
	return res.status === 0;
};

if (!which("bun")) {
	console.error("[build:bin] 需要 bun（>=1.2）: https://bun.sh");
	process.exit(1);
}

// 解析构建参数（构建脚本入口 src/cli/bin-entry.ts 使用无守卫的 main()）。
const extraArgs = [];
let out = path.join("dist", process.platform === "win32" ? "minipibot.exe" : "minipibot");
for (const arg of process.argv.slice(2)) {
	if (arg.startsWith("--outfile=")) out = arg.slice("--outfile=".length);
	else if (arg.startsWith("--target=") || arg.startsWith("--compile-executable-path=")) extraArgs.push(arg);
}

fs.mkdirSync(path.dirname(out), { recursive: true });
const buildDir = fs.mkdtempSync(path.join(os_tmpdir(), "minipibot-build-"));
try {
	const fetchUrlSkillJson = JSON.stringify(fs.readFileSync(path.join(root, "skills", "fetch-url", "SKILL.md"), "utf8"));
	execFileSync("bun", [
		"build", path.join(root, "src", "cli", "bin-entry.ts"),
		"--target=node", "--format=esm", `--outfile=${path.join(buildDir, "app.mjs")}`,
		`--define=MINIPIBOT_FETCH_URL_SKILL=${fetchUrlSkillJson}`,
	], { stdio: "inherit", shell: process.platform === "win32" });
	fs.copyFileSync(path.join(root, "scripts", "bin-launcher.mjs"), path.join(buildDir, "launcher.mjs"));
	execFileSync("bun", [
		"build", path.join(buildDir, "launcher.mjs"),
		"--compile", "--target=bun", `--outfile=${out}`,
		...extraArgs,
	], { stdio: "inherit", shell: process.platform === "win32" });
} finally {
	fs.rmSync(buildDir, { recursive: true, force: true });
}

// macOS 对未签名新二进制会 SIGKILL（exit 137）—— ad-hoc 签名即可，无需开发者证书。
if (process.platform === "darwin") {
	const res = spawnSync("codesign", ["-s", "-", out], { encoding: "utf8" });
	if ((res.status ?? 1) !== 0) console.error(`[build:bin] codesign 失败，运行时可能需手动: codesign -s - ${out}`);
}

const size = (fs.statSync(out).size / 1024 / 1024).toFixed(1);
console.log(`[build:bin] 已生成 ${out} (${size}MB)`);
