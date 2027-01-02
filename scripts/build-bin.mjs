#!/usr/bin/env node
// 构建独立可执行产物：bun build 打包应用（src/cli/bin-entry.ts，define 注入 fetch-url skill 正文，
// claude-agent-sdk 外置——BRD-022 D6 平台原生二进制绝不内联）→ 前置 node shebang + 0755。
// 产物是可直接执行的 JS 文件（全平台统一 `dist/minipibot`——npm bin 与服务部署统一指向
// 它，win32 经 node/npm shim 解释执行，扩展名无意义），由系统 Node（>=22.19）运行；
// 不再使用 bun --compile 包装（旧 58MB 产物 95% 是作为自解压外壳的 bun 运行时，而 Node
// 本就是必备前置）。全平台单一产物，无交叉编译。
// 用法: npm run build:bin [-- --outfile=dist/minipibot]（需 bun >=1.2 作打包器）
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
process.chdir(root);

const win32 = process.platform === "win32";

/** Windows 解析可执行文件（去 shell: true，消除 Node 24 DEP0190 与参数转义风险）。 */
function resolveBunCommand() {
	if (!win32) return { cmd: "bun", viaCmd: false };
	const pathEnv = process.env.PATH ?? process.env.Path ?? "";
	const pathExt = (process.env.PATHEXT ?? ".EXE;.CMD;.BAT;.COM")
		.split(";").map((e) => e.trim().toLowerCase()).filter((e) => e.startsWith("."));
	for (const dir of pathEnv.split(";").map((d) => d.trim().replace(/^"|"$/g, "")).filter(Boolean)) {
		for (const ext of pathExt) {
			const candidate = path.win32.join(dir, `bun${ext}`);
			if (fs.existsSync(candidate)) {
				return { cmd: candidate, viaCmd: ext === ".cmd" || ext === ".bat" };
			}
		}
	}
	return { cmd: "bun.exe", viaCmd: false };
}

function quoteCmdArg(arg) {
	if (arg === "" || /[\s"&|<>^()!]/.test(arg)) return `"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, "$1$1")}"`;
	return arg;
}

const bunBin = resolveBunCommand();
function execBun(args) {
	if (bunBin.viaCmd) {
		const line = [quoteCmdArg(bunBin.cmd), ...args.map(quoteCmdArg)].join(" ");
		return spawnSync("cmd.exe", ["/d", "/s", "/c", `"${line}"`], {
			encoding: "utf8", windowsHide: true, windowsVerbatimArguments: true,
		});
	}
	return spawnSync(bunBin.cmd, args, { encoding: "utf8", windowsHide: true });
}

function replaceWithRetry(src, dest) {
	const delays = win32 ? [10, 20, 40, 80, 160, 320, 320, 320, 320, 320] : [0];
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
	throw new Error(`无法替换构建产物 ${dest}（可能被杀毒软件或进程占用）: ${lastErr?.message ?? lastErr}`);
}

// 版本实校（>=1.2）：旧版 bun 只报存在性会走到 bun build 里静默 exit 1。
const bunVersion = (() => {
	const res = execBun(["--version"]);
	return res.status === 0 ? res.stdout.trim() : "";
})();
if (!bunVersion) {
	console.error("[build:bin] 需要 bun（>=1.2，仅作打包器）: https://bun.sh");
	process.exit(1);
}
const [bunMajor, bunMinor] = bunVersion.split(".").map(Number);
if (bunMajor < 1 || (bunMajor === 1 && bunMinor < 2)) {
	console.error(`[build:bin] bun 版本过旧（${bunVersion}），需要 >=1.2。升级：官方安装用 \`bun upgrade\`；npm 安装用 \`npm i -g bun@latest\`。`);
	process.exit(1);
}

// 捕获输出：bun build 失败时把 stderr 带进报错（inherit 模式下静默 exit 1 无法定位根因）。
const runBun = (args, step) => {
	const res = execBun(args);
	if (res.status !== 0) {
		const detail = [res.stderr, res.stdout].filter(Boolean).join("\n").trim();
		console.error(`[build:bin] bun ${step} 失败（exit ${res.status}${res.error ? `，${res.error.message}` : ""}）`);
		if (detail) console.error(detail);
		else console.error("[build:bin] bun 无任何输出——多为版本过旧或安装损坏，先跑 `bun --version` 与 `bun upgrade` 排查");
		process.exit(1);
	}
};

// 解析构建参数（构建脚本入口 src/cli/bin-entry.ts 使用无守卫的 main()）。
let out = path.join("dist", "minipibot");
for (const arg of process.argv.slice(2)) {
	if (arg.startsWith("--outfile=")) out = arg.slice("--outfile=".length);
	else if (arg.startsWith("--target=") || arg.startsWith("--compile-executable-path=")) {
		// 旧交叉编译参数：产物现为全平台单一 JS 文件，忽略并提示。
		console.warn(`[build:bin] 忽略 ${arg.split("=")[0]}=（产物为全平台单一 JS 文件，不再交叉编译）`);
	}
}

fs.mkdirSync(path.dirname(out), { recursive: true });
// 暂存目录必须建在目标同目录：最终 rename 只能同文件系统（/tmp 常为 tmpfs，
// 跨设备 rename 抛 EXDEV——Pi 部署实际踩过），同目录暂存结构性消除该失败面。
const targetDir = path.dirname(path.resolve(out));
const buildDir = fs.mkdtempSync(path.join(targetDir, ".minipibot-build-"));
try {
	const fetchUrlSkillJson = JSON.stringify(fs.readFileSync(path.join(root, "skills", "fetch-url", "SKILL.md"), "utf8"));
	const { version } = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
	const staged = path.join(buildDir, "app.mjs");
	runBun([
		"build", path.join(root, "src", "cli", "bin-entry.ts"),
		"--target=node", "--format=esm", `--outfile=${staged}`,
		`--define=MINIPIBOT_FETCH_URL_SKILL=${fetchUrlSkillJson}`,
		`--define=MINIPIBOT_PACKAGE_VERSION=${JSON.stringify(version)}`,
		// BRD-022 D6：Claude Agent SDK 外置不进 bundle——平台原生二进制 optionalDependencies
		// 绝不内联；二进制部署经私有运行时目录文件路径 import。
		"--external=@anthropic-ai/claude-agent-sdk",
	], "build app");
	// 前置 node shebang 并加执行位：产物可被直接执行（launchd/systemd/start.sh/
	// 终端冒烟均按可执行文件对待），实际运行时由系统 Node 解释。
	fs.writeFileSync(staged, `#!/usr/bin/env node\n${fs.readFileSync(staged, "utf8")}`);
	if (!win32) fs.chmodSync(staged, 0o755);
	replaceWithRetry(staged, out);
} finally {
	fs.rmSync(buildDir, { recursive: true, force: true });
}

const size = (fs.statSync(out).size / 1024 / 1024).toFixed(1);
console.log(`[build:bin] 已生成 ${out} (${size}MB, Node >=22.19 运行)`);

// bun build 偶发在 cwd 留下 <hash>-00000000.bun-build 临时产物，
// 会把 git 工作树弄脏进而挡住 /update 的干净树守卫——构建后清一次。
for (const leftover of fs.readdirSync(root)) {
	if (/\.bun-build$/.test(leftover)) {
		try { fs.rmSync(path.join(root, leftover), { force: true }); }
		catch { /* 只尽力清理 */ }
	}
}
