import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { promisify } from "node:util";
import versions from "../../deploy/pi-runtime.json" with { type: "json" };
import { installBundledSkills } from "../infra/bundled-skills.ts";
import { writeJsonAtomic } from "../config/config-files.ts";
import { currentRuntime, MEMORY_PACKAGE, piRuntimeDir, runtimePackageDir, SDK_PACKAGE } from "../infra/sdk.ts";

const exec = promisify(execFile);
const PACKAGE_NAME = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/;
const PACKAGE_VERSION = /^[a-zA-Z0-9~^*][a-zA-Z0-9.+~^*-]*$/;
type Dependencies = Record<string, string>;

function dependencyMap(value: unknown): Dependencies {
	if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Pi 依赖清单必须是 JSON 对象");
	const entries = Object.entries(value);
	for (const [name, version] of entries) {
		if (!PACKAGE_NAME.test(name) || typeof version !== "string" || !PACKAGE_VERSION.test(version)) {
			throw new Error(`Pi 仅支持 npm 包名及版本或标签：${name}`);
		}
	}
	return Object.fromEntries(entries);
}

function installedDependencies(release: string | undefined): Dependencies {
	if (!release) return {};
	return dependencyMap(JSON.parse(fs.readFileSync(path.join(release, "package.json"), "utf8")).dependencies);
}

function parseSources(sources: string[]): Dependencies {
	const entries = sources.map((source) => {
		const spec = source.replace(/^npm:/, "");
		const split = spec.indexOf("@", 1);
		return split < 0 ? [spec, "latest"] : [spec.slice(0, split), spec.slice(split + 1)];
	});
	const extras = dependencyMap(Object.fromEntries(entries));
	if (Object.hasOwn(extras, SDK_PACKAGE) || Object.hasOwn(extras, MEMORY_PACKAGE)) {
		throw new Error("Pi SDK 与 pi-memory 版本由 MiniPiBot 的运行时清单管理");
	}
	return extras;
}

export async function withRuntimeLock<T>(stateDir: string, action: () => Promise<T>): Promise<T> {
	const lock = path.join(stateDir, ".pi-runtime.lock");
	let handle: number;
	try {
		handle = fs.openSync(lock, "wx", 0o600);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
		throw new Error(`已有 MiniPiBot 安装或更新在进行（${lock}）`);
	}
	try {
		fs.writeFileSync(handle, `${process.pid}\n`);
		return await action();
	} finally {
		fs.closeSync(handle);
		fs.unlinkSync(lock);
	}
}

function installedVersions(release: string): string {
	return Object.keys(installedDependencies(release)).map((name) => {
		const pkg = path.join(runtimePackageDir(release, name), "package.json");
		const version = JSON.parse(fs.readFileSync(pkg, "utf8")).version;
		return `${name}@${version}`;
	}).join("\n");
}

export function listRuntime(stateDir: string): string {
	const release = currentRuntime(stateDir);
	return release ? `${release}\n${installedVersions(release)}` : "Pi 运行时尚未安装。请运行 minipibot pi install。";
}

function runtimeEnv(stateDir: string): NodeJS.ProcessEnv {
	const env = { ...process.env, PI_CODING_AGENT_DIR: path.join(stateDir, ".pi") };
	delete (env as NodeJS.ProcessEnv).PI_PACKAGE_DIR;
	return env;
}

const VERIFY_RUNTIME = `
import { pathToFileURL } from 'node:url';
const sdk = await import(pathToFileURL(process.argv[1]));
const memory = await import(pathToFileURL(process.argv[2]));
for (const name of ['createAgentSession', 'ModelRuntime', 'ModelRegistry', 'SessionManager', 'SettingsManager', 'DefaultResourceLoader']) {
  if (typeof sdk[name] !== 'function') throw new Error('Pi SDK 缺少 ' + name);
}
for (const name of ['MemoryStore', 'createMemoryTools', 'createExtractionRunner']) {
  if (typeof memory[name] !== 'function') throw new Error('pi-memory 缺少 ' + name);
}
`;

async function verifyRuntime(release: string, env: NodeJS.ProcessEnv): Promise<void> {
	const entry = (name: string) => path.join(runtimePackageDir(release, name), "dist/index.js");
	await exec("node", ["--input-type=module", "--eval", VERIFY_RUNTIME, entry(SDK_PACKAGE), entry(MEMORY_PACKAGE)], {
		cwd: release, env, timeout: 30_000, killSignal: "SIGKILL",
	});
}

async function matchesInstalledRelease(stage: string, previous: string, env: NodeJS.ProcessEnv): Promise<boolean> {
	try {
		const lockName = "package-lock.json";
		if (!fs.readFileSync(path.join(stage, lockName)).equals(fs.readFileSync(path.join(previous, lockName)))) return false;
		installedVersions(previous);
		await verifyRuntime(previous, env);
		return true;
	} catch {
		return false;
	}
}

/** 调用方持有安装锁。构建通过后只替换 current，运行中的会话继续使用旧目录。 */
export async function installRuntime(
	stateDir: string,
	opts: { sources?: string[]; update?: boolean; manifest?: string; beforeActivate?: () => Promise<void> } = {},
): Promise<string> {
	const root = piRuntimeDir(stateDir);
	const previous = currentRuntime(stateDir);
	const currentDeps = installedDependencies(previous);
	const baseline = dependencyMap(opts.manifest ? JSON.parse(fs.readFileSync(opts.manifest, "utf8")) : versions);
	if (!baseline[SDK_PACKAGE] || !baseline[MEMORY_PACKAGE]) throw new Error("Pi 依赖清单必须包含 SDK 和 pi-memory");
	const dependencies = Object.fromEntries(Object.entries({ ...currentDeps, ...baseline, ...parseSources(opts.sources ?? []) }).sort());
	if (previous && !opts.update && JSON.stringify(dependencies) === JSON.stringify(currentDeps)) {
		installBundledSkills(stateDir);
		return listRuntime(stateDir);
	}

	const releases = path.join(root, "releases");
	fs.mkdirSync(releases, { recursive: true });
	const stage = fs.mkdtempSync(path.join(releases, "release-"));
	const pointer = path.join(root, `.current-${randomUUID()}`);
	let activated = false;
	try {
		writeJsonAtomic(path.join(stage, "package.json"), { name: "minipibot-pi-runtime", version: "1.0.0", private: true, dependencies });
		const env = runtimeEnv(stateDir);
		// npm 从 cwd 推导本地项目路径，锁文件里的依赖路径保持相对路径。
		await exec("npm", ["install", "--global=false", "--cache", path.join(root, "cache"), "--no-audit", "--no-fund"], {
			cwd: stage, env, timeout: 600_000, killSignal: "SIGKILL",
		});
		const report = installedVersions(stage);
		if (previous && await matchesInstalledRelease(stage, previous, env)) {
			installBundledSkills(stateDir);
			await opts.beforeActivate?.();
			return `私有 Pi 运行时与扩展已是最新\n${report}`;
		}
		await verifyRuntime(stage, env);
		installBundledSkills(stateDir);
		fs.symlinkSync(path.relative(root, stage), pointer);
		await opts.beforeActivate?.();
		fs.renameSync(pointer, path.join(root, "current"));
		activated = true;
		return `私有 Pi 运行时与扩展已安装：${stage}\n${report}`;
	} finally {
		fs.rmSync(pointer, { force: true });
		if (!activated) fs.rmSync(stage, { recursive: true, force: true });
	}
}

export function uninstallRuntime(stateDir: string): string {
	fs.rmSync(piRuntimeDir(stateDir), { recursive: true, force: true });
	fs.rmSync(path.join(stateDir, "extensions"), { recursive: true, force: true });
	return "已卸载私有 Pi 运行时与扩展，已保留会话、记忆和凭据。";
}

export async function runPiCommand(stateDir: string, argv: string[]): Promise<number> {
	const [action, ...args] = argv;
	if (!action || action === "list") {
		console.log(listRuntime(stateDir));
		return 0;
	}
	try {
		const summary = await withRuntimeLock(stateDir, async () => {
			if (action === "install") return installRuntime(stateDir, { sources: args });
			if (action === "update" && (!args.length || (args.length === 1 && args[0] === "--extensions"))) {
				return installRuntime(stateDir, { update: true });
			}
			if (action === "uninstall" && !args.length) return uninstallRuntime(stateDir);
			throw new Error("用法: minipibot pi install [npm:<包>...] | pi update [--extensions] | pi uninstall | pi list");
		});
		console.log(summary);
		if (action !== "uninstall") console.log("运行中的服务重启后使用新版本。");
		return 0;
	} catch (error) {
		console.error(`Pi 管理失败: ${error instanceof Error ? error.message : String(error)}`);
		return 1;
	}
}
