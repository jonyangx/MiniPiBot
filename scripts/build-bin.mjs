#!/usr/bin/env node
// BRD-013 R7：构建脚本迁为 Node 实现（bash 版 build-bin.sh 保留薄包装）——Windows/macOS
// 无 /bin/sh 也能构建五平台产物（R7.2 发布矩阵）。逻辑与 bash 版逐段对应：
// bun 打包应用（src/cli/bin-entry.ts，define 注入 fetch-url skill 正文）→ bin-launcher.mjs
// 包装 → bun compile 单文件 → macOS ad-hoc codesign（未签名新二进制 SIGKILL exit 137）。
// 用法: npm run build:bin [-- --target=bun-linux-x64] [-- --outfile=dist/minipibot]
import { spawnSync } from "node:child_process";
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

// 版本实校（>=1.2）：旧版 bun 只报存在性会走到 bun build 里静默 exit 1。
const bunVersion = (() => {
	const res = spawnSync("bun", ["--version"], { encoding: "utf8", shell: process.platform === "win32" });
	return res.status === 0 ? res.stdout.trim() : "";
})();
if (!bunVersion) {
	console.error("[build:bin] 需要 bun（>=1.2）: https://bun.sh");
	process.exit(1);
}
const [bunMajor, bunMinor] = bunVersion.split(".").map(Number);
if (bunMajor < 1 || (bunMajor === 1 && bunMinor < 2)) {
	console.error(`[build:bin] bun 版本过旧（${bunVersion}），需要 >=1.2。升级：官方安装用 \`bun upgrade\`；npm 安装用 \`npm i -g bun@latest\`。`);
	process.exit(1);
}

// 捕获输出：bun build 失败时把 stderr 带进报错（inherit 模式下静默 exit 1 无法定位根因）。
const runBun = (args, step) => {
	const res = spawnSync("bun", args, { encoding: "utf8", shell: process.platform === "win32" });
	if (res.status !== 0) {
		const detail = [res.stderr, res.stdout].filter(Boolean).join("\n").trim();
		console.error(`[build:bin] bun ${step} 失败（exit ${res.status}${res.error ? `，${res.error.message}` : ""}）`);
		if (detail) console.error(detail);
		else console.error("[build:bin] bun 无任何输出——多为版本过旧或安装损坏，先跑 `bun --version` 与 `bun upgrade` 排查");
		process.exit(1);
	}
};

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
	runBun([
		"build", path.join(root, "src", "cli", "bin-entry.ts"),
		"--target=node", "--format=esm", `--outfile=${path.join(buildDir, "app.mjs")}`,
		`--define=MINIPIBOT_FETCH_URL_SKILL=${fetchUrlSkillJson}`,
		// BRD-022 D6：Claude Agent SDK 外置不进 bundle——平台原生二进制 optionalDependencies
		// 绝不内联（BUNFS 虚拟路径解析必坏）；二进制部署经私有运行时目录文件路径 import。
		"--external=@anthropic-ai/claude-agent-sdk",
	], "build app");
	fs.copyFileSync(path.join(root, "scripts", "bin-launcher.mjs"), path.join(buildDir, "launcher.mjs"));
	runBun([
		"build", path.join(buildDir, "launcher.mjs"),
		"--compile", "--target=bun", `--outfile=${out}`,
		...extraArgs,
	], "compile binary");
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

// bun --compile 偶发在 cwd 留下 <hash>-00000000.bun-build 临时产物（Mach-O/ELF 残段），
// 会把 git 工作树弄脏进而挡住 /update 的干净树守卫——构建前后各清一次。
for (const leftover of fs.readdirSync(root)) {
	if (/\.bun-build$/.test(leftover)) {
		try { fs.rmSync(path.join(root, leftover), { force: true }); }
		catch { /* 只尽力清理 */ }
	}
}
