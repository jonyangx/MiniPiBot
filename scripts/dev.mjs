#!/usr/bin/env node
/**
 * worktree 开发便利件：deps 引导 → 槽位隔离 → Pi 运行时确保 → 启动 CLI
 * （BRD-032 R5/D1 单一真相源；scripts/dev.sh 转发至此）。
 *
 * 用法: node scripts/dev.mjs [minipibot 参数…]        # 无参数 = chat
 *   MINIPIBOT_CHAT_SLOT=n    并行实例隔离：状态目录切到 ~/.minipibot-slot-n（会话/记忆/配置
 *                            完全独立；.env 首次自动从 ~/.minipibot/.env 播种）。显式
 *                            MINIPIBOT_STATE_DIR / --state-dir 时槽位不接管。
 *   MINIPIBOT_DEPS_CHECKOUT  覆盖 deps checkout（缺省 = git worktree list 主 checkout）。
 * 退出码：跟随 CLI；参数/配置错误为 2（对齐 CLI 退出码契约）。
 */
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
// F10（BRD-048）：信号转发/退出码映射收敛到 forward-signals.mjs 单一逻辑源。
// dev 是开发便利 wrapper——child 被信号杀死后以 signalExitCode 的 128+n 码正常退出，
// 不 re-raise（与历史 bin shim 的 re-raise 语义差异；shim 已移除，产品入口 dist/minipibot
// 由系统 Node 直接解释、无 wrapper 层）。SIGHUP 143→129 / SIGBREAK 143→149 是 F10 的
// 行为修正（对齐 128+n 全表，此前仅 130/143 两类）。
import { FORWARDED_SIGNALS, forwardSignals, signalExitCode } from "./forward-signals.mjs";

const win32 = process.platform === "win32";
const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const homeDir = os.homedir();

function resolveRepoRoot() {
	const res = spawnSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8", windowsHide: true });
	if (res.status === 0 && res.stdout?.trim()) return path.resolve(res.stdout.trim());
	return path.resolve(scriptDir, "..");
}

function tightenFile(filePath) {
	if (!win32) {
		try { fs.chmodSync(filePath, 0o600); } catch { /* ignore */ }
		return;
	}
	try {
		// git-bash 的 coreutils whoami 遮蔽系统版时拒绝 /user——优先 System32 绝对路径。
		const systemRoot = process.env.SystemRoot ?? "C:\\WINDOWS";
		const whoami = fs.existsSync(path.join(systemRoot, "System32", "whoami.exe")) ? path.join(systemRoot, "System32", "whoami.exe") : "whoami";
		const who = spawnSync(whoami, ["/user", "/fo", "csv", "/nh"], { encoding: "utf8", windowsHide: true, timeout: 5_000 });
		const sid = /S-1-5(?:-\d+)+/.exec(who.stdout || "")?.[0];
		if (!sid) return;
		// 先 grant 后切继承（空 DACL 事故定案）：grant 失败时文件仍可访问，不会留空 DACL。
		spawnSync("icacls", [filePath, "/grant:r", `*${sid}:F`], { windowsHide: true, timeout: 5_000 });
		spawnSync("icacls", [filePath, "/inheritance:r"], { windowsHide: true, timeout: 5_000 });
	} catch { /* best effort */ }
}

const R = resolveRepoRoot();
const env = { ...process.env };

// 1) deps 引导（单一逻辑源：scripts/dev-deps.mjs）。
const depsRes = spawnSync(process.execPath, [path.join(R, "scripts", "dev-deps.mjs")], {
	cwd: R, env, stdio: "inherit",
});
if ((depsRes.status ?? 1) !== 0) process.exit(depsRes.status ?? 1);

// 2) 槽位隔离。
const args = process.argv.slice(2);
const slot = (env.MINIPIBOT_CHAT_SLOT || "").trim();
if (slot) {
	if (!/^\d+$/.test(slot)) {
		console.error(`dev: MINIPIBOT_CHAT_SLOT 必须为纯数字（收到: ${slot}）`);
		process.exit(2);
	}
	const explicitStateDir = Boolean(env.MINIPIBOT_STATE_DIR)
		|| args.some((a) => a === "--state-dir" || a.startsWith("--state-dir="));
	if (explicitStateDir) {
		console.log(`dev: 检测到显式状态目录，槽位 ${slot} 本次不生效`);
	} else {
		const slotDir = path.join(homeDir, `.minipibot-slot-${slot}`);
		env.MINIPIBOT_STATE_DIR = slotDir;
		fs.mkdirSync(slotDir, { recursive: true });
		const srcEnv = path.join(homeDir, ".minipibot", ".env");
		const dstEnv = path.join(slotDir, ".env");
		if (fs.existsSync(srcEnv) && !fs.existsSync(dstEnv)) {
			fs.copyFileSync(srcEnv, dstEnv);
			tightenFile(dstEnv);
			console.log(`dev: 槽位 ${slot} 已从 ~/.minipibot/.env 播种 .env`);
		}
		console.log(`dev: 槽位 ${slot} → ${slotDir}（会话/记忆/配置独立）`);
	}
}

// 3) 缺省命令 chat。
const cliArgs = args.length > 0 ? args : ["chat"];

// 4) Pi 运行时确保——仅对加载 SDK 的命令触发。
const stateDir = env.MINIPIBOT_STATE_DIR || path.join(homeDir, ".minipibot");
const needRuntime = ["chat", "ask", "run", "start"].includes(cliArgs[0])
	|| (cliArgs[0] === "job" && cliArgs[1] === "run");
if (needRuntime && !fs.existsSync(path.join(stateDir, "runtime", "current"))) {
	console.log(`dev: ${stateDir} 缺 Pi 运行时，自动执行 pi install（每状态目录一次性）…`);
	const installRes = spawnSync(process.execPath, ["--experimental-strip-types", path.join(R, "src", "cli", "index.ts"), "pi", "install"], {
		cwd: R, env, stdio: "inherit",
	});
	if ((installRes.status ?? 1) !== 0) process.exit(installRes.status ?? 1);
}

// 5) 启动（源码入口按路径解析 → 在 worktree 里跑即跑 worktree 代码；bin/minipibot.js shim
// 已移除——产品统一入口 dist/minipibot 是打包产物，dev 面绝不跑它，防止误跑陈旧 bundle）。
const child = spawn(process.execPath, ["--experimental-strip-types", path.join(R, "src", "cli", "index.ts"), ...cliArgs], {
	cwd: R, env, stdio: "inherit",
});
forwardSignals(child, FORWARDED_SIGNALS);
child.on("error", (err) => {
	console.error("dev: 启动失败:", err.message);
	process.exit(1);
});
child.on("exit", (code, signal) => {
	if (signal) process.exit(signalExitCode(signal));
	process.exit(code ?? 0);
});
