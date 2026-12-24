#!/usr/bin/env node
/**
 * BRD-012 R6/D4 + BRD-032 R4：跨平台启动看门狗（Windows / macOS / Linux 通用，零外部依赖）。
 *
 * 与 scripts/boot-guard.sh 共用同一状态协议：
 *   - 读取 <stateDir>/self-repair/active.json（phase=restarting）+ boot-ready.json；
 *   - 在就绪窗口（verifyDeadline 剩余时间 clamp [10, 300]，否则 MINIPIBOT_REPAIR_BOOT_TIMEOUT_S 缺省 30s）
 *     内轮询 boot-ready.json：匹配 repairId 且 pid 存活 → exit 0；
 *   - 快速失败（MINIPIBOT_BOOT_FAILED_FAST=1）/ 进程退出 / 超时 → 终止挂死进程树 →
 *     调用 TS `self-repair boot-rollback <repairId>` → 验证回滚结果 → 重新拉起旧版本 → exit 1。
 *
 * POSIX 保留 scripts/boot-guard.sh 作为 systemd/无 Node 极端损坏兜底；Windows 统一由本脚本承担。
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const win32 = process.platform === "win32";
const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const homeDir = os.homedir();
const stateDir = process.env.MINIPIBOT_STATE_DIR || path.join(homeDir, ".minipibot");
const defaultBin = path.join(homeDir, ".minipibot", "bin", win32 ? "minipibot.mjs" : "minipibot");
const bin = process.env.MINIPIBOT_BIN || defaultBin;
const activePath = path.join(stateDir, "self-repair", "active.json");
const readyPath = path.join(stateDir, "self-repair", "boot-ready.json");
const logFile = path.join(stateDir, "logs", "boot-guard.log");
const pollMs = Math.max(50, Number(process.env.MINIPIBOT_BOOT_GUARD_POLL_MS || 1000) || 1000);

function sleep(ms) {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

function logLine(msg) {
	try {
		fs.mkdirSync(path.dirname(logFile), { recursive: true });
		fs.appendFileSync(logFile, `${new Date().toISOString()} [boot-guard] ${msg}\n`, "utf8");
	} catch { /* best effort */ }
}

function readJson(file) {
	try {
		if (!fs.existsSync(file)) return null;
		return JSON.parse(fs.readFileSync(file, "utf8"));
	} catch {
		return null;
	}
}

function pidAlive(pid) {
	if (!Number.isSafeInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (err) {
		return err?.code === "EPERM";
	}
}

function readPidFile(file) {
	try {
		if (!fs.existsSync(file)) return 0;
		const raw = fs.readFileSync(file, "utf8").trim();
		if (!raw) return 0;
		if (raw.startsWith("{")) {
			const parsed = JSON.parse(raw);
			const n = Number(parsed?.pid);
			return Number.isSafeInteger(n) && n > 0 ? n : 0;
		}
		const n = Number(raw.split(/\s+/)[0]);
		return Number.isSafeInteger(n) && n > 0 ? n : 0;
	} catch {
		return 0;
	}
}

function replaceWithRetry(src, dest) {
	const delays = win32 ? [20, 40, 80, 160, 320, 320, 320] : [0];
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
	throw lastErr;
}

function killTarget(pid) {
	if (!pidAlive(pid)) return;
	if (win32) {
		spawnSync("taskkill", ["/pid", String(pid), "/T", "/F"], { windowsHide: true, timeout: 10_000 });
		return;
	}
	try { process.kill(pid, "SIGTERM"); } catch { /* raced */ }
}

function forceKillTarget(pid) {
	if (!pidAlive(pid)) return;
	if (win32) {
		spawnSync("taskkill", ["/pid", String(pid), "/T", "/F"], { windowsHide: true, timeout: 10_000 });
		return;
	}
	try { process.kill(pid, "SIGKILL"); } catch { /* raced */ }
}

function filesEqual(a, b) {
	try {
		return fs.readFileSync(a).equals(fs.readFileSync(b));
	} catch {
		return false;
	}
}

/**
 * F9（BRD-048）：launcher 锁 stale 清理——start.sh 崩溃（kill -9）残留的锁目录会让
 * 重拉段 start.sh `mkdir` 失败 exit 1，自动重拉永久失败。判据（与 start.sh 锁形态
 * 对齐：EXIT trap 未跑的空锁目录是常见崩溃残留；start.sh 仅在 spawn 稳定窗口内向
 * 锁内短暂写 "<pid> <identity>" pid 文件）：
 *   - 超龄兜底：锁目录 mtime 超过阈值 → 一律视为残留清理（覆盖孤儿活 pid / pid 复用
 *     等一切形态）。阈值依据：start.sh 最长合法持锁 ≈ stop 退出等待 130s + 启动稳定
 *     窗口 3s + 余量 < 3min，10min ≈ 最坏合法持锁的 3×（健康慢操作永不误判），
 *     与 verifyDeadline clamp 上界 300s 同量级；
 *   - 存活检测优先（阈值内短路）：锁内 pid 已死 → 残留即清；pid 存活且未超龄 →
 *     活操作持有不清理（含 mkdir 后尚未写 pid 的持锁窗口）。
 * 返回是否清理过；清理记录 boot-guard.log。
 */
function cleanStaleLauncherLock(lockDir, staleMs) {
	let stat;
	try {
		stat = fs.statSync(lockDir);
	} catch {
		return false;
	}
	const pid = readPidFile(path.join(lockDir, "pid"));
	const ageMs = Date.now() - stat.mtimeMs;
	// 超龄兜底一切形态；阈值内仅死 pid 残留即清——新鲜空锁（活操作 mkdir 后尚未写
	// pid 的持锁窗口）与存活 pid 持有都保留，交下方 5s 等待循环 / start.sh 自行拒绝。
	if (ageMs >= staleMs) {
		// 超龄 → 清理
	} else if (pid > 0 && !pidAlive(pid)) {
		// 阈值内但持锁者已死 → 残留即清（存活检测优先）
	} else {
		return false;
	}
	try {
		fs.rmSync(lockDir, { recursive: true, force: true });
	} catch {
		return false;
	}
	logLine(`stale launcher lock removed (age=${Math.round(ageMs / 1000)}s, pid=${pid || "none"}, threshold=${Math.round(staleMs / 1000)}s)`);
	return true;
}

/** F6（BRD-047）路径白名单判定：候选须等于锚点或位于锚点之内（resolve 归一化，`..` 逃逸形态必出锚点前缀）。 */
function isWithin(anchor, candidate) {
	const a = path.resolve(anchor);
	const c = path.resolve(candidate);
	if (c === a) return true;
	const rel = path.relative(a, c);
	return rel !== "" && !rel.startsWith(`..${path.sep}`) && rel !== ".." && !path.isAbsolute(rel);
}

function runAndLog(cmd, args, opts = {}) {
	const res = spawnSync(cmd, args, {
		encoding: "utf8",
		windowsHide: true,
		...opts,
	});
	const detail = [res.stdout, res.stderr].filter(Boolean).join("\n").trim();
	if (detail) logLine(`${path.basename(cmd)} output: ${detail.slice(0, 1000)}`);
	return res;
}

async function main() {
	const active = readJson(activePath);
	if (!active || typeof active !== "object") process.exit(0);
	const project = active.project ?? "self";
	if (project !== "self") process.exit(0);

	let fastFail = process.env.MINIPIBOT_BOOT_FAILED_FAST === "1";
	if (active.phase === "restarting") {
		// watch
	} else if (active.phase === "installing" || active.phase === "rolling-back") {
		fastFail = true;
	} else if (active.phase === "rollback-failed") {
		process.exit(1);
	} else {
		process.exit(0);
	}

	const repairId = String(active.repairId ?? "");
	const backupBinary = typeof active.backupBinary === "string" ? active.backupBinary : "";
	const fromCommit = typeof active.fromCommit === "string" ? active.fromCommit : "";
	const backupNm = typeof active.backupNodeModules === "string" ? active.backupNodeModules : "";
	const binaryPath = typeof active.binaryPath === "string" ? active.binaryPath : "";
	const modern = Boolean(
		active.installPrepared !== undefined
		|| active.runtimeBefore !== undefined
		|| active.nodeModulesBaseline !== undefined
		|| active.binaryPath !== undefined,
	);
	// F6（BRD-047）：字段驱动的 repoDir 须等于或位于信任锚点（MINIPIBOT_REPO_DIR，缺省
	// 安装根 scriptDir/..，与缺省回退链同源）之内——污染即告警并拒绝执行回滚，事务保留
	// 走 exit 1 兜底（systemd Restart=always / 人工处置）。
	const activeRepoRaw = typeof active.repoDir === "string" ? active.repoDir : "";
	const trustedAnchor = process.env.MINIPIBOT_REPO_DIR || path.resolve(scriptDir, "..");
	let repoDir;
	if (activeRepoRaw) {
		if (!isWithin(trustedAnchor, activeRepoRaw)) {
			logLine(`F6 whitelist violation: repoDir=${activeRepoRaw} not within anchor=${trustedAnchor}; refusing rollback (transaction retained)`);
			process.exit(1);
		}
		repoDir = activeRepoRaw;
	} else {
		repoDir = process.env.MINIPIBOT_REPO_DIR || path.resolve(scriptDir, "..");
	}
	// F6（BRD-047）：备份路径白名单——backupNodeModules 唯一合法落点为
	// <repoDir>/.git/minipibot-repair-backups（写端 self-repair-install.ts stashNodeModules），
	// backupBinary 唯一合法落点为 <stateDir>/self-repair/backups（写端 installBinary 的
	// selfRepairPath(stateDir, "backups", ...)）。任一非空且越界 → 告警 + 拒绝执行回滚
	//（拦截点在 rm -rf / mv / cp 全部危险动作之前），与 boot-guard.sh 同口径。
	const nmAnchor = path.join(repoDir, ".git", "minipibot-repair-backups");
	const binBackupAnchor = path.join(stateDir, "self-repair", "backups");
	if (backupNm && !isWithin(nmAnchor, backupNm)) {
		logLine(`F6 whitelist violation: backupNodeModules=${backupNm} not within ${nmAnchor}; refusing rollback (transaction retained)`);
		process.exit(1);
	}
	if (backupBinary && !isWithin(binBackupAnchor, backupBinary)) {
		logLine(`F6 whitelist violation: backupBinary=${backupBinary} not within ${binBackupAnchor}; refusing rollback (transaction retained)`);
		process.exit(1);
	}

	let timeoutMs = (Number(process.env.MINIPIBOT_REPAIR_BOOT_TIMEOUT_S || 30) || 30) * 1000;
	if (typeof active.verifyDeadline === "number" && Number.isFinite(active.verifyDeadline)) {
		const remMs = active.verifyDeadline - Date.now();
		timeoutMs = Math.min(300_000, Math.max(10_000, remMs));
	}
	if (process.env.MINIPIBOT_BOOT_GUARD_TIMEOUT_MS) {
		timeoutMs = Math.max(100, Number(process.env.MINIPIBOT_BOOT_GUARD_TIMEOUT_MS) || timeoutMs);
	}

	logLine(`watchdog armed: repairId=${repairId} timeout=${Math.round(timeoutMs / 1000)}s repo=${repoDir}`);

	let launcherPid = readPidFile(path.join(stateDir, "launcher.pid"));
	let daemonPid = readPidFile(path.join(stateDir, "minipibot.pid"));
	let launchMode = process.env.MINIPIBOT_LAUNCH_MODE || "";
	if (!launchMode) {
		if (launcherPid || fs.existsSync(path.join(stateDir, "launcher.pid"))) launchMode = "launcher";
		else if (daemonPid || fs.existsSync(path.join(stateDir, "minipibot.pid"))) launchMode = "daemon";
	}
	let targetPid = launcherPid || daemonPid;

	if (fastFail) {
		logLine("fast-fail signalled by launcher");
	} else {
		const deadline = Date.now() + timeoutMs;
		let timedOut = true;
		while (Date.now() < deadline) {
			const ready = readJson(readyPath);
			if (ready && String(ready.repairId ?? "") === repairId && pidAlive(Number(ready.pid))) {
				logLine(`boot-ready OK (pid=${ready.pid}); verify handed to new process`);
				process.exit(0);
			}
			if (!targetPid) {
				launcherPid = readPidFile(path.join(stateDir, "launcher.pid"));
				daemonPid = readPidFile(path.join(stateDir, "minipibot.pid"));
				targetPid = launcherPid || daemonPid;
			}
			if (targetPid && !pidAlive(targetPid) && !fs.existsSync(readyPath)) {
				logLine(`new process died before ready (pid=${targetPid})`);
				timedOut = false;
				break;
			}
			await sleep(pollMs);
		}
		if (timedOut) {
			logLine(`timeout waiting for boot-ready (${Math.round(timeoutMs / 1000)}s)`);
			if (targetPid && pidAlive(targetPid)) {
				logLine(`terminating hung process (pid=${targetPid})`);
				killTarget(targetPid);
				const killDeadline = Date.now() + 5_000;
				while (Date.now() < killDeadline && pidAlive(targetPid)) await sleep(250);
				if (pidAlive(targetPid)) {
					logLine(`force killing hung process (pid=${targetPid})`);
					forceKillTarget(targetPid);
				}
			}
		}
	}

	// —— 启动失败，回滚 ——
	const execTarget = binaryPath || process.env.MINIPIBOT_COMPILED_EXECUTABLE || bin;
	let binaryRestored = true;
	if (!modern && backupBinary && fs.existsSync(backupBinary) && execTarget) {
		logLine("restoring backup binary via same-dir staging + atomic replace");
		const tmpRestore = `${execTarget}.rollback.${process.pid}`;
		try {
			fs.copyFileSync(backupBinary, tmpRestore);
			if (!win32) fs.chmodSync(tmpRestore, 0o755);
			replaceWithRetry(tmpRestore, execTarget);
			logLine("binary restore OK");
		} catch (err) {
			try { fs.rmSync(tmpRestore, { force: true }); } catch { /* ignore */ }
			logLine(`binary restore FAILED: ${err?.message ?? err}`);
			binaryRestored = false;
		}
	} else if (backupBinary) {
		binaryRestored = false;
	}

	let rollbackOk = false;
	logLine("invoking self-repair boot-rollback (TS side)");
	const cliEntry = path.join(repoDir, "src", "cli", "index.ts");
	const env = { ...process.env, MINIPIBOT_STATE_DIR: stateDir, MINIPIBOT_REPO_DIR: repoDir };
	if (fs.existsSync(cliEntry)) {
		const evalCode = [
			'import { pathToFileURL } from "node:url";',
			'const [entry, repairId] = process.argv.slice(1);',
			'const { main } = await import(pathToFileURL(entry).href);',
			'process.exitCode = await main(["self-repair", "boot-rollback", repairId]);',
		].join("\n");
		const res = runAndLog(
			process.execPath,
			["--experimental-strip-types", "--input-type=module", "--eval", evalCode, "--", cliEntry, repairId],
			{ env, timeout: 120_000 },
		);
		if (res.status === 0) rollbackOk = true;
		else logLine(`boot-rollback source CLI FAILED (exit ${res.status ?? "?"})`);
	} else if (!modern && fs.existsSync(bin)) {
		const binArgs = bin.endsWith(".mjs") || bin.endsWith(".js")
			? [bin, "self-repair", "boot-rollback", repairId]
			: ["self-repair", "boot-rollback", repairId];
		const binCmd = bin.endsWith(".mjs") || bin.endsWith(".js") ? process.execPath : bin;
		const res = runAndLog(binCmd, binArgs, { env, timeout: 120_000 });
		if (res.status === 0) rollbackOk = true;
		else logLine(`boot-rollback CLI FAILED (exit ${res.status ?? "?"})`);
	} else {
		logLine(`matching boot-rollback CLI unavailable (repo=${repoDir})`);
	}

	if (rollbackOk) {
		const after = readJson(activePath);
		const headRes = fromCommit ? spawnSync("git", ["-C", repoDir, "rev-parse", "HEAD"], { encoding: "utf8", windowsHide: true }) : null;
		const headOk = !fromCommit || modern || (headRes?.status === 0 && headRes.stdout.trim() === fromCommit);
		const binOk = !backupBinary || filesEqual(backupBinary, execTarget);
		if (
			after?.phase !== "rolled-back"
			|| String(after?.repairId ?? "") !== repairId
			|| (modern && after?.rollbackVerified !== true)
			|| !headOk
			|| !binOk
		) {
			logLine("rollback CLI did not verify restoration");
			rollbackOk = false;
		}
	}

	if (!rollbackOk && !modern && binaryRestored && project === "self" && !active.nodeModulesWasAbsent && fromCommit && fs.existsSync(path.join(repoDir, ".git"))) {
		const latest = readJson(activePath);
		if (latest?.phase !== "rollback-failed") {
			logLine(`running git fallback rollback to ${fromCommit}`);
			const reset = runAndLog("git", ["-C", repoDir, "reset", "--hard", fromCommit], { timeout: 60_000 });
			const head = spawnSync("git", ["-C", repoDir, "rev-parse", "HEAD"], { encoding: "utf8", windowsHide: true });
			if (reset.status === 0 && head.stdout?.trim() === fromCommit) {
				if (backupNm) {
					const targetNm = path.join(repoDir, "node_modules");
					if (fs.existsSync(backupNm)) {
						try {
							fs.rmSync(targetNm, { recursive: true, force: true });
							replaceWithRetry(backupNm, targetNm);
						} catch (err) {
							logLine(`node_modules restore FAILED: ${err?.message ?? err}`);
							process.exit(1);
						}
					} else if (!fs.existsSync(targetNm)) {
						logLine("node_modules backup and target are both missing");
						process.exit(1);
					}
				}
				const nextDoc = { ...(latest ?? active), phase: "rolled-back" };
				const tmpActive = `${activePath}.rollback.${process.pid}`;
				try {
					fs.writeFileSync(tmpActive, `${JSON.stringify(nextDoc, null, 2)}\n`, { mode: 0o600 });
					replaceWithRetry(tmpActive, activePath);
					try { fs.rmSync(readyPath, { force: true }); } catch { /* ignore */ }
					rollbackOk = true;
					logLine("git fallback rollback OK");
				} catch (err) {
					try { fs.rmSync(tmpActive, { force: true }); } catch { /* ignore */ }
					logLine(`active.json update FAILED: ${err?.message ?? err}`);
				}
			} else {
				logLine("git reset FAILED");
			}
		}
	}

	if (!rollbackOk) {
		logLine("rollback not verified; recovery transaction retained");
		process.exit(1);
	}

	// 重新拉起旧版本（systemd 下由 exit 1 交 Restart=always；测试可通过 MINIPIBOT_BOOT_GUARD_NO_RELAUNCH=1 跳过）
	if (!process.env.INVOCATION_ID && process.env.MINIPIBOT_BOOT_GUARD_NO_RELAUNCH !== "1") {
		logLine(`relaunching previous version (mode=${launchMode || "auto"})`);
		const lockDir = path.join(stateDir, ".launcher.lock");
		// F9（BRD-048）：重拉前先做陈旧锁清理（判据与阈值依据见 cleanStaleLauncherLock 注释），
		// 下方 5s 等待循环语义不变——活锁（活操作持有）照旧等待到期后交 start.sh 自行拒绝。
		cleanStaleLauncherLock(lockDir, 600_000);
		const startPs1 = path.join(scriptDir, "start.ps1");
		const startSh = path.join(scriptDir, "start.sh");
		if (launchMode === "launcher" && win32 && fs.existsSync(startPs1)) {
			const lockEnd = Date.now() + 5_000;
			while (fs.existsSync(lockDir) && Date.now() < lockEnd) await sleep(500);
			runAndLog("powershell", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", startPs1, "start"], { env, timeout: 30_000 });
		} else if (launchMode === "launcher" && !win32 && fs.existsSync(startSh)) {
			const lockEnd = Date.now() + 5_000;
			while (fs.existsSync(lockDir) && Date.now() < lockEnd) await sleep(500);
			runAndLog("/bin/sh", [startSh, "start"], { env, timeout: 30_000 });
		} else if (fs.existsSync(bin)) {
			const isJs = bin.endsWith(".mjs") || bin.endsWith(".js") || win32;
			runAndLog(isJs ? process.execPath : bin, isJs ? [bin, "start"] : ["start"], { env, timeout: 30_000 });
		} else if (fs.existsSync(cliEntry)) {
			runAndLog(process.execPath, ["--experimental-strip-types", cliEntry, "start"], { env, timeout: 30_000 });
		}
	}
	process.exit(1);
}

main().catch((err) => {
	logLine(`fatal: ${err?.message ?? err}`);
	process.exit(1);
});
