import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";
import { log } from "./logger.ts";
import { isPidAlive } from "../ops/service.ts";

export const SDK_PACKAGE = "@earendil-works/pi-coding-agent";
export const MEMORY_PACKAGE = "@amaster.ai/pi-memory";
/** BRD-022：宿主直用的 Claude Agent SDK（随私有运行时装载，非 pi 扩展）。 */
export const CLAUDE_AGENT_SDK_PACKAGE = "@anthropic-ai/claude-agent-sdk";

export function piRuntimeDir(stateDir: string): string {
	return path.join(stateDir, "runtime");
}

export function currentRuntime(stateDir: string): string | undefined {
	const root = piRuntimeDir(stateDir);
	const current = path.join(root, "current");
	if (!fs.existsSync(current)) return undefined;
	const releases = path.join(fs.realpathSync(stateDir), "runtime", "releases");
	const release = fs.realpathSync(current);
	if (path.dirname(release) !== releases) throw new Error(`Pi 运行时链接必须指向 ${releases} 下的版本目录`);
	return release;
}

export function runtimePackageDir(release: string, name: string): string {
	const modules = path.join(fs.realpathSync(release), "node_modules");
	const candidate = fs.realpathSync(path.join(modules, name));
	if (!candidate.startsWith(`${modules}${path.sep}`)) throw new Error(`Pi 包超出私有运行时目录：${name}`);
	return candidate;
}

const activeReleases = new Map<string, string>();
const releaseName = /^release-[a-zA-Z0-9]{6}$/;
const usersDir = (release: string): string => path.join(release, ".minipibot-users");

function leasePids(release: string): number[] {
	try {
		return fs.readdirSync(usersDir(release))
			.map((name) => Number(/^([1-9]\d*)\.[a-f0-9-]+$/.exec(name)?.[1]))
			.filter(Number.isSafeInteger);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
		throw error;
	}
}

function managedReleases(current: string): string[] {
	const dir = path.dirname(current);
	return fs.readdirSync(dir, { withFileTypes: true })
		.filter((entry) => entry.isDirectory() && releaseName.test(entry.name))
		.map((entry) => path.join(dir, entry.name));
}

function removeUnusedRelease(release: string): boolean {
	try {
		if (leasePids(release).some(isPidAlive)) return false;
		fs.rmSync(release, { recursive: true, force: true });
		return true;
	} catch (error) {
		log.warn("[sdk] 清理旧 Pi 运行时失败:", release, error);
		return false;
	}
}

/** 服务加载 SDK 后，在安装锁内删除未被使用的旧版本。 */
export function pruneOldRuntimes(stateDir: string, rollbackRuntime?: string | null): number {
	try {
		const current = currentRuntime(stateDir);
		if (!current) return 0;
		const protectedRelease = rollbackRuntime ? fs.realpathSync(rollbackRuntime) : undefined;
		return managedReleases(current).filter((release) => release !== current && release !== protectedRelease && removeUnusedRelease(release)).length;
	} catch (error) {
		log.warn("[sdk] 检查旧 Pi 运行时失败:", error);
		return 0;
	}
}

function releaseLease(file: string): void {
	try {
		fs.rmSync(file, { force: true });
	} catch (error) {
		log.warn("[sdk] 释放 Pi 运行时失败:", error);
	}
}

function activeRelease(stateDir: string): string | undefined {
	const key = path.resolve(stateDir);
	const loaded = activeReleases.get(key);
	if (loaded) return loaded;
	for (;;) {
		try {
			const release = currentRuntime(key);
			if (!release) return undefined;
			const dir = usersDir(release);
			try { fs.mkdirSync(dir); }
			catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
			const file = path.join(dir, `${process.pid}.${randomUUID()}`);
			fs.writeFileSync(file, "", { flag: "wx" });
			// 先登记再确认指针，避免更新刚切换时加载即将清理的目录。
			if (currentRuntime(key) !== release) {
				fs.rmSync(file, { force: true });
				continue;
			}
			activeReleases.set(key, release);
			process.once("exit", () => releaseLease(file));
			return release;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
	}
}

async function loadPackage(stateDir: string, name: string): Promise<unknown> {
	const release = activeRelease(stateDir);
	if (release) {
		process.env.PI_CODING_AGENT_DIR = path.join(stateDir, ".pi");
		delete process.env.PI_PACKAGE_DIR;
		const entry = fs.realpathSync(path.join(runtimePackageDir(release, name), "dist/index.js"));
		if (!entry.startsWith(`${release}${path.sep}`)) throw new Error(`Pi 包入口超出私有运行时目录：${name}`);
		return import(pathToFileURL(entry).href);
	}
	if (process.env.NODE_TEST_CONTEXT && process.env.MINIPIBOT_TEST_SDK === "1") return import(name);
	throw new Error(`Pi 运行时未安装（${piRuntimeDir(stateDir)}）。请先运行 minipibot pi install。`);
}

export type PiSdk = typeof import("@earendil-works/pi-coding-agent");
export type PiMemory = typeof import("@amaster.ai/pi-memory");

export async function loadSdk(stateDir: string): Promise<PiSdk> {
	return (await loadPackage(stateDir, SDK_PACKAGE)) as PiSdk;
}

export async function loadPiMemory(stateDir: string): Promise<PiMemory> {
	return (await loadPackage(stateDir, MEMORY_PACKAGE)) as PiMemory;
}

export function managedExtensionPaths(stateDir: string): string[] {
	const release = activeRelease(stateDir);
	if (!release) return [];
	const installed = JSON.parse(fs.readFileSync(path.join(release, "package.json"), "utf8")) as { dependencies: Record<string, string> };
	return Object.keys(installed.dependencies)
		// CLAUDE_AGENT_SDK_PACKAGE 是宿主直用依赖（BRD-022），不是 pi 扩展——不进扩展路径。
		.filter((name) => name !== SDK_PACKAGE && name !== MEMORY_PACKAGE && name !== CLAUDE_AGENT_SDK_PACKAGE)
		.map((name) => runtimePackageDir(release, name));
}
