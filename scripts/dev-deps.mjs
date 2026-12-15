#!/usr/bin/env node
/**
 * worktree 开发便利件：deps 引导（BRD-032 R5/D1 单一真相源；scripts/dev-deps.sh 转发至此）。
 *
 * 主 checkout = 唯一 deps checkout；其余 worktree 借用其 node_modules——每次运行比对
 * package-lock.json：逐字节一致才借（POSIX 符号链接 / Windows 目录 junction，免管理员与开发者模式）；
 * 不一致（分支改了依赖）降级本地一次性 npm ci。已存在的真实 node_modules 一律不动。
 *
 * 退出码：0 成功；1 运营类错误；2 配置/引导类提示。
 * 环境变量：MINIPIBOT_DEPS_CHECKOUT 覆盖 deps checkout（缺省 = git worktree list 主 checkout）。
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const win32 = process.platform === "win32";
const scriptDir = path.dirname(fileURLToPath(import.meta.url));

function resolveRepoRoot() {
	const res = spawnSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8", windowsHide: true });
	if (res.status === 0 && res.stdout?.trim()) return path.resolve(res.stdout.trim());
	return path.resolve(scriptDir, "..");
}

function sameDir(a, b) {
	const ra = path.resolve(a);
	const rb = path.resolve(b);
	return win32 ? ra.toLowerCase() === rb.toLowerCase() : ra === rb;
}

function isDir(p) {
	try { return fs.statSync(p).isDirectory(); } catch { return false; }
}

function isFile(p) {
	try { return fs.statSync(p).isFile(); } catch { return false; }
}

function lstatOrNull(p) {
	try { return fs.lstatSync(p); } catch { return null; }
}

function locksMatch(a, b) {
	const fa = path.join(a, "package-lock.json");
	const fb = path.join(b, "package-lock.json");
	if (!isFile(fa) || !isFile(fb)) return false;
	try { return fs.readFileSync(fa).equals(fs.readFileSync(fb)); } catch { return false; }
}

function runNpmCi(cwd) {
	const args = ["ci", "--no-fund", "--no-audit"];
	if (win32) {
		const npmCli = path.join(path.dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js");
		if (isFile(npmCli)) {
			const res = spawnSync(process.execPath, [npmCli, ...args], { cwd, stdio: "inherit", windowsHide: true });
			return res.status ?? 1;
		}
		const res = spawnSync("cmd.exe", ["/d", "/s", "/c", "npm ci --no-fund --no-audit"], { cwd, stdio: "inherit", windowsHide: true });
		return res.status ?? 1;
	}
	const res = spawnSync("npm", args, { cwd, stdio: "inherit" });
	return res.status ?? 1;
}

function removeLink(linkPath) {
	const st = lstatOrNull(linkPath);
	if (!st) return;
	// Windows junction 用 rmdir/rmSync 移除链接本身，绝不跟随删除目标目录内容。
	if (win32) fs.rmSync(linkPath, { force: true });
	else fs.unlinkSync(linkPath);
}

const R = resolveRepoRoot();
if (!isFile(path.join(R, "package.json")) || !isDir(path.join(R, "src"))) {
	console.error(`dev-deps: ${R} 不是 MiniPiBot 检出（缺 package.json/src）`);
	process.exit(2);
}
if (!isFile(path.join(R, "package-lock.json"))) {
	console.error(`dev-deps: ${R} 缺 package-lock.json，请直接运行: npm install`);
	process.exit(2);
}

const NM = path.join(R, "node_modules");

let D = (process.env.MINIPIBOT_DEPS_CHECKOUT || "").trim();
if (!D) {
	const wt = spawnSync("git", ["-C", R, "worktree", "list", "--porcelain"], { encoding: "utf8", windowsHide: true });
	if (wt.status === 0 && wt.stdout) {
		const line = wt.stdout.split(/\r?\n/).find((l) => l.startsWith("worktree "));
		if (line) D = line.slice("worktree ".length).trim();
	}
}
if (D) D = path.resolve(D);

// 主 checkout 自身（R==D 或 D 解析不到）：只保证本地 node_modules 存在，不做借用。
if (!D || sameDir(R, D)) {
	if (isDir(NM)) process.exit(0);
	console.error(`dev-deps: ${R} 缺 node_modules，请先运行: npm install`);
	process.exit(2);
}

function missingBranch() {
	if (isDir(path.join(D, "node_modules")) && locksMatch(R, D)) {
		fs.symlinkSync(path.join(D, "node_modules"), NM, win32 ? "junction" : "dir");
		console.log(`dev-deps: 借用 ${D} 的 node_modules（锁一致）`);
		return 0;
	}
	console.log(`dev-deps: 无法借用 ${D}（锁不一致或未安装依赖），本 worktree 一次性本地安装（npm ci）…`);
	return runNpmCi(R);
}

// 守卫矩阵——分支序固定：symlink/junction → 真实目录 → 其他存在实体 → 缺失。
const nmLstat = lstatOrNull(NM);
if (nmLstat?.isSymbolicLink()) {
	let targetRoot = "";
	try {
		const rawTarget = fs.readlinkSync(NM);
		const absTarget = path.resolve(R, rawTarget);
		targetRoot = path.dirname(absTarget);
	} catch {
		targetRoot = "";
	}
	if (targetRoot && isDir(NM) && locksMatch(R, targetRoot)) {
		console.log(`dev-deps: 借用 ${targetRoot} 的 node_modules（锁一致）`);
		process.exit(0);
	}
	removeLink(NM);
	process.exit(missingBranch());
}

if (nmLstat?.isDirectory()) {
	process.exit(0); // 真实目录：原样使用。
}

if (nmLstat) {
	console.error(`dev-deps: ${NM} 既非目录亦非符号链接，请手动处理后重试`);
	process.exit(1);
}

if (!isDir(path.join(D, "node_modules"))) {
	console.error(`dev-deps: deps checkout ${D} 尚未安装依赖，请先在该目录运行: npm install`);
	process.exit(1);
}

process.exit(missingBranch());
