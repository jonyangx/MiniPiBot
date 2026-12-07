import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { promisify } from "node:util";
import versions from "../../deploy/pi-runtime.json" with { type: "json" };
import { installBundledSkills } from "../infra/bundled-skills.ts";
import { writeJsonAtomic } from "../config/config-files.ts";
import { currentRuntime, MEMORY_PACKAGE, piRuntimeDir, runtimePackageDir, SDK_PACKAGE } from "../infra/sdk.ts";
import { platformId, processIdentity } from "../infra/platform.ts";
import { log } from "../infra/logger.ts";

const exec = promisify(execFile);
const PACKAGE_NAME = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/;
const PACKAGE_VERSION = /^[a-zA-Z0-9~^*][a-zA-Z0-9.+~^*-]*$/;
type Dependencies = Record<string, string>;

// BRD-002：release 的 dependencies 可含 npm 写回的 file: 规格（本地 tarball/目录安装）。
function isDependencyVersion(version: string): boolean {
	return PACKAGE_VERSION.test(version) || version.startsWith("file:");
}

function dependencyMap(value: unknown): Dependencies {
	if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Pi 依赖清单必须是 JSON 对象");
	const entries = Object.entries(value);
	for (const [name, version] of entries) {
		if (!PACKAGE_NAME.test(name) || typeof version !== "string" || !isDependencyVersion(version)) {
			throw new Error(`Pi 仅支持 npm 包名及版本或标签（或 file: 本地规格）：${name}`);
		}
	}
	return Object.fromEntries(entries);
}

function installedDependencies(release: string | undefined): Dependencies {
	if (!release) return {};
	return dependencyMap(JSON.parse(fs.readFileSync(path.join(release, "package.json"), "utf8")).dependencies);
}

function resolveLocalPath(value: string, original: string): string {
	const expanded = value === "~" || value.startsWith("~/") ? path.join(os.homedir(), value.slice(1)) : value;
	const hostPath = path.resolve(expanded);
	let stat: fs.Stats;
	try {
		stat = fs.statSync(hostPath);
	} catch {
		throw new Error(`本地扩展路径不存在：${original}（解析为 ${hostPath}）`);
	}
	if (stat.isDirectory()) {
		if (!fs.existsSync(path.join(hostPath, "package.json"))) throw new Error(`本地目录缺少 package.json（不是 npm 包形态）：${original}`);
	} else if (!/\.(?:tgz|tar\.gz)$/i.test(hostPath)) {
		throw new Error(`本地 tarball 只支持 .tgz/.tar.gz：${original}`);
	}
	return hostPath;
}

/**
 * BRD-002 R1 来源分类（导出供测试）：npm registry 包（npm: 前缀或裸 name[@version]）或
 * 本地来源（绝对路径 / ./ ../ ~/ / file: 前缀的 .tgz tarball 或含 package.json 的目录）；
 * URL/协议形态（http(s)、git+）一律拒——扩展安装是运营者本机信任操作，不做远程拉取。
 */
export function classifySources(sources: string[]): { registry: Dependencies; localPaths: string[] } {
	const registry: Record<string, string> = {};
	const localPaths: string[] = [];
	for (const source of sources) {
		const spec = source.trim();
		if (!spec) throw new Error("扩展来源不能为空");
		if (/^[a-z][a-z0-9+.-]*:\/\//i.test(spec) || /^(?:git\+|https?:)/i.test(spec)) {
			throw new Error(`扩展来源仅支持 npm 包与本地路径（不接受 URL/协议）：${source}`);
		}
		if (spec.startsWith("file:")) {
			localPaths.push(resolveLocalPath(spec.slice("file:".length), source));
			continue;
		}
		if (path.isAbsolute(spec) || spec === "~" || spec.startsWith("~/") || spec.startsWith("./") || spec.startsWith("../")) {
			localPaths.push(resolveLocalPath(spec, source));
			continue;
		}
		const npmSpec = spec.startsWith("npm:") ? spec.slice("npm:".length) : spec;
		const split = npmSpec.indexOf("@", 1);
		const [name, version] = split < 0 ? [npmSpec, "latest"] : [npmSpec.slice(0, split), npmSpec.slice(split + 1)];
		Object.assign(registry, dependencyMap({ [name]: version }));
	}
	return { registry, localPaths };
}

/** 依赖合成（导出供测试）：current ∪ baseline ∪ registry 后剔除 remove；SDK/memory 由清单管理不可移除。 */
export function resolveDependencies(currentDeps: Dependencies, baseline: Dependencies, registry: Dependencies, remove: string[] = []): Dependencies {
	const extras = { ...registry };
	if (Object.hasOwn(extras, SDK_PACKAGE) || Object.hasOwn(extras, MEMORY_PACKAGE)) {
		throw new Error("Pi SDK 与 pi-memory 版本由 MiniPiBot 的运行时清单管理");
	}
	const removable = new Set(Object.keys(currentDeps).filter((name) => name !== SDK_PACKAGE && name !== MEMORY_PACKAGE));
	const unknown = remove.filter((name) => !removable.has(name));
	if (unknown.length) {
		throw new Error(`未安装或不可移除的扩展：${unknown.join("、")}（可移除：${[...removable].sort().join("、") || "无"}；SDK 与 pi-memory 由清单管理）`);
	}
	const removed = new Set(remove);
	return Object.fromEntries(Object.entries({ ...currentDeps, ...baseline, ...extras }).filter(([name]) => !removed.has(name)).sort());
}

/** R1 同名冲突（导出供测试）：本地 file: 来源覆盖 registry 来源的包名即冲突，fail-closed 以显式移除为先。 */
export function localConflicts(declared: Dependencies, staged: Dependencies): string[] {
	return Object.keys(staged).filter((name) => name in declared && staged[name].startsWith("file:") && !declared[name].startsWith("file:"));
}

function lockOwnerAlive(pid: number, identity?: string): boolean {
	try { process.kill(pid, 0); }
	catch (error) { return (error as NodeJS.ErrnoException).code !== "ESRCH"; }
	const currentIdentity = identity ? processIdentity(pid) : null;
	return currentIdentity === null || currentIdentity === identity;
}

function reapRuntimeLock(lock: string): boolean {
	try {
		if (!fs.lstatSync(lock).isDirectory()) {
			const legacy = fs.readFileSync(lock, "utf8").trim();
			if (!/^[1-9]\d*$/.test(legacy) || lockOwnerAlive(Number(legacy))) return false;
			fs.unlinkSync(lock);
			return true;
		}
		const entries = fs.readdirSync(lock);
		if (entries.length) {
			const [entry] = entries;
			const pid = Number(/^owner-([1-9]\d*)-[a-f0-9-]+$/.exec(entry)?.[1]);
			if (entries.length !== 1 || !Number.isSafeInteger(pid)) return false;
			const owner = path.join(lock, entry);
			if (lockOwnerAlive(pid, fs.readFileSync(owner, "utf8").trim())) return false;
			fs.unlinkSync(owner);
		}
		// A concurrent acquirer publishes its directory with a unique owner already inside.
		// rmdir only removes an empty directory and cannot remove that acquirer's lock.
		fs.rmdirSync(lock);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "ENOENT";
	}
}

export async function withRuntimeLock<T>(stateDir: string, action: () => Promise<T>): Promise<T> {
	const lock = path.join(stateDir, ".pi-runtime.lock");
	const stage = fs.mkdtempSync(path.join(stateDir, ".pi-runtime-lock-"));
	const owner = `owner-${process.pid}-${randomUUID()}`;
	let held = false;
	try {
		fs.writeFileSync(path.join(stage, owner), processIdentity(process.pid) ?? "", { mode: 0o600 });
		for (let attempt = 0; attempt < 4; attempt++) {
			try {
				fs.renameSync(stage, lock);
				held = true;
				break;
			} catch (error) {
				if (!["EEXIST", "ENOTEMPTY", "ENOTDIR", "EPERM", "EACCES"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
				if (!reapRuntimeLock(lock)) break;
			}
		}
		if (!held) throw new Error(`已有 MiniPiBot 安装或更新在进行（${lock}）`);
		return await action();
	} finally {
		try {
			if (held) {
				fs.unlinkSync(path.join(lock, owner));
				try { fs.rmdirSync(lock); }
				catch (error) {
					if (!["ENOENT", "ENOTEMPTY", "EEXIST", "EPERM"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
				}
			} else fs.rmSync(stage, { recursive: true, force: true });
		} catch (error) { log.warn("[pi] 安装锁清理失败", error); }
	}
}

function installedVersions(release: string): string {
	return Object.keys(installedDependencies(release)).map((name) => {
		const pkg = path.join(runtimePackageDir(release, name), "package.json");
		const version = JSON.parse(fs.readFileSync(pkg, "utf8")).version;
		return `${name}@${version}`;
	}).join("\n");
}

/** R6 安装报告：实际解析版本 + 来源/漂移标记（与 installedVersions 同源读 node_modules）。 */
export function runtimeReport(release: string): string {
	const deps = installedDependencies(release);
	return Object.keys(deps).map((name) => {
		const pkg = path.join(runtimePackageDir(release, name), "package.json");
		const version = JSON.parse(fs.readFileSync(pkg, "utf8")).version;
		const spec = deps[name];
		const mark = spec.startsWith("file:") ? "（本地）" : spec === "latest" || /[\^~*]/.test(spec) ? "（范围，更新时可能漂移）" : "";
		return `${name}@${version}${mark}`;
	}).join("\n");
}

export function listRuntime(stateDir: string): string {
	const release = currentRuntime(stateDir);
	return release ? `${release}\n${runtimeReport(release)}` : "Pi 运行时尚未安装。请运行 minipibot pi install。";
}

function runtimeEnv(stateDir: string): NodeJS.ProcessEnv {
	const env = { ...process.env, PI_CODING_AGENT_DIR: path.join(stateDir, ".pi") };
	// npm 的 replace-registry-host 默认 npmjs：packument 取自 registry.npmjs.org（用户 scope
	// 覆盖）时，tarball URL 的 npmjs host 会被改写为默认 registry 的 host——公司镜像没有
	// 该包即 404（用户实测：@amaster.ai tarball 被改写到内网镜像后安装失败）。私有运行时
	// 安装钉死 never：tarball 始终从 packument 声明的 host 直取，行为不随机器 npm 配置漂移。
	(env as NodeJS.ProcessEnv).NPM_CONFIG_REPLACE_REGISTRY_HOST = "never";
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

// BRD-002 R2：npm install 成功 ≠ 扩展可用——每个非 SDK/memory 依赖在激活前逐个冒烟
//（裸导入经 cwd=stage 的 node_modules 解析；指名失败包）。任一失败整 stage 回滚。
const VERIFY_EXTENSIONS = `
for (const name of process.argv.slice(1)) {
  try {
    const mod = await import(name);
    if (!mod || typeof mod !== 'object') throw new Error('无导出');
  } catch (error) {
    throw new Error('扩展加载失败: ' + name + ' → ' + (error && error.message));
  }
}
`;

/** 导出供测试：BRD-002 R2 扩展冒烟（生产由 installRuntime 在激活前调用）。 */
export async function verifyExtensions(stage: string, names: string[], env: NodeJS.ProcessEnv): Promise<void> {
	if (!names.length) return;
	try {
		await exec("node", ["--input-type=module", "--eval", VERIFY_EXTENSIONS, ...names], {
			cwd: stage, env, timeout: 30_000, killSignal: "SIGKILL",
		});
	} catch (error) {
		const err = error as { stderr?: string; message?: string };
		const raw = (err.stderr ?? err.message ?? String(error)).trim();
		// 定向指引（用户实测）：入口是裸 TS 的包（无 JS 构建）装进 node_modules 后，
		// Node 无条件拒绝类型剥离（无 flag 可解）——就算跳过冒烟，真实会话经 SDK 加载
		// 扩展也会以同样方式失败。指名入口文件并给出两条可行路径。
		const tsEntry = /Stripping types is currently unsupported for files under node_modules, for "([^"]+)"/.exec(raw)?.[1];
		const detail = tsEntry
			? `扩展入口是 TypeScript 源码且无 JS 构建产物（${tsEntry}）——Node 不对 node_modules 下的 .ts 做类型剥离（无开关可解），装进运行时也无法被会话加载。请改用提供 JS 构建产物的版本，或把扩展改放 <stateDir>/extensions/（不在 node_modules 下，可加载 .ts）。`
			: raw;
		throw new Error(`扩展冒烟验证失败，本次激活已回滚（旧运行时继续服务）：${detail}`);
	}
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

/**
 * npm 的可执行形态：Windows 上 npm 是 npm.cmd，execFile 不带 shell 无法启动（Node 自
 * CVE-2024-27980 起禁止直启 .cmd/.bat，spawn "npm" 即 ENOENT）——改用当前 node 直跑随
 * Node 发行版自带的 npm-cli.js，argv 语义不变、不经 shell。POSIX 维持 npm。
 * 导出供 ops.ts 的 DEFAULT_RUN（/update 的 npm ci）与测试共享。
 */
export function npmInvocation(): { cmd: string; preArgs: string[] } {
	if (platformId() !== "win32") return { cmd: "npm", preArgs: [] };
	const cli = path.join(path.dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js");
	if (!fs.existsSync(cli)) {
		throw new Error(`Windows 下未找到随 Node 安装的 npm-cli.js（${cli}）；请使用官方 Node.js 发行版（node.exe 所在目录含 node_modules/npm）`);
	}
	return { cmd: process.execPath, preArgs: [cli] };
}

/**
 * 预建 current 指针（尚未激活）。POSIX 用相对符号链接（stateDir 整体迁移不失效）；
 * Windows 无管理员/开发者模式时目录符号链接 EPERM，junction 免特权可创建（目标须
 * 绝对路径，stage 本就是绝对路径）。导出供测试。
 */
export function stageRuntimePointer(root: string, stage: string, pointer: string): void {
	if (platformId() === "win32") fs.symlinkSync(stage, pointer, "junction");
	else fs.symlinkSync(path.relative(root, stage), pointer);
}

/**
 * 激活 current 指针：rename 原子替换旧链接。Windows 的 junction 是目录重解析点，
 * rename 覆盖已存在的 current 链接会 EPERM——退化为先移除旧链接再 rename：lstat
 * 确认旧 current 是链接本身才 rmSync（对链接只删链接、绝不递归目标内容；真实目录
 * 维持失败语义）。取舍：Windows 更新路径短暂非原子（窗口期进程崩溃则 current 缺失，
 * 重跑 pi install 幂等恢复）；POSIX 保持单次 rename，行为与历史完全一致。
 */
export function activateRuntimePointer(root: string, pointer: string): void {
	const current = path.join(root, "current");
	try {
		fs.renameSync(pointer, current);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		// 仅 win32 的「覆盖已存在目录链接」类错误走兜底，其余照旧抛出。
		if (platformId() !== "win32" || (code !== "EPERM" && code !== "EEXIST" && code !== "ENOTEMPTY")) throw error;
		let stat: fs.Stats | undefined;
		try {
			stat = fs.lstatSync(current);
		} catch (lstatError) {
			if ((lstatError as NodeJS.ErrnoException).code !== "ENOENT") throw lstatError;
		}
		// lstat 对 junction 报 isSymbolicLink()=true；旧 current 是真实目录（或竞争消失）
		// 时维持失败语义，绝不删除目录内容。
		if (!stat?.isSymbolicLink()) {
			throw new Error(`无法替换 Pi 运行时指针 ${current}：Windows rename EPERM 且目标不是可移除的目录链接`);
		}
		const backup = path.join(root, `.previous-${randomUUID()}`);
		fs.renameSync(current, backup);
		try {
			fs.renameSync(pointer, current);
		} catch (activationError) {
			fs.renameSync(backup, current);
			throw activationError;
		}
		try { fs.rmSync(backup, { force: true }); }
		catch (cleanupError) { log.warn("[pi] 旧运行时指针清理失败", cleanupError); }
	}
}

/** 调用方持有安装锁。构建通过后只替换 current，运行中的会话继续使用旧目录。 */
export async function installRuntime(
	stateDir: string,
	opts: { sources?: string[]; update?: boolean; manifest?: string; beforeActivate?: () => Promise<void>; remove?: string[] } = {},
): Promise<string> {
	const root = piRuntimeDir(stateDir);
	const previous = currentRuntime(stateDir);
	const currentDeps = installedDependencies(previous);
	const baseline = dependencyMap(opts.manifest ? JSON.parse(fs.readFileSync(opts.manifest, "utf8")) : versions);
	if (!baseline[SDK_PACKAGE] || !baseline[MEMORY_PACKAGE]) throw new Error("Pi 依赖清单必须包含 SDK 和 pi-memory");
	const { registry, localPaths } = classifySources(opts.sources ?? []);
	const dependencies = resolveDependencies(currentDeps, baseline, registry, opts.remove ?? []);
	if (previous && !opts.update && JSON.stringify(dependencies) === JSON.stringify(currentDeps) && !localPaths.length) {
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
		// BRD-002 R1：本地来源（tarball/目录）经 npm install --save 装入，npm 以包内真实
		// name 把 file: 规格写回 package.json（别名登记）；registry 依赖照旧由声明解析。
		// --install-links 必须加：npm 对 file: 目录依赖默认建符号链接（realpath 越出
		// node_modules，触发 runtimePackageDir 防逃逸拒绝），该开关改为打包解出真实副本。
		const installArgs = ["install", "--global=false", "--cache", path.join(root, "cache"), "--no-audit", "--no-fund"];
		if (localPaths.length || Object.values(dependencies).some((version) => version.startsWith("file:"))) installArgs.push("--install-links");
		if (localPaths.length) installArgs.push("--save", ...localPaths);
		const npm = npmInvocation();
		await exec(npm.cmd, [...npm.preArgs, ...installArgs], {
			cwd: stage, env, timeout: 600_000, killSignal: "SIGKILL",
		});
		// R1 约束：本地包覆盖已装 registry 包名 = 同名不同源，fail-closed 以显式移除为先
		//（本地→本地同路径重装是幂等升级，不拦）。
		const staged = installedDependencies(stage);
		const conflicts = localConflicts(dependencies, staged);
		if (conflicts.length) {
			throw new Error(`本地扩展与已装 registry 包同名冲突：${conflicts.join("、")}（先 minipibot pi remove ${conflicts.join(" ")} 再安装本地来源）`);
		}
		const report = runtimeReport(stage);
		if (previous && await matchesInstalledRelease(stage, previous, env)) {
			installBundledSkills(stateDir);
			await opts.beforeActivate?.();
			return `私有 Pi 运行时与扩展已是最新\n${report}`;
		}
		// R2：激活前逐个冒烟非 SDK/memory 依赖——坏扩展整 stage 回滚、current 不动。
		await verifyExtensions(stage, Object.keys(staged).filter((name) => name !== SDK_PACKAGE && name !== MEMORY_PACKAGE), env);
		await verifyRuntime(stage, env);
		installBundledSkills(stateDir);
		stageRuntimePointer(root, stage, pointer);
		await opts.beforeActivate?.();
		activateRuntimePointer(root, pointer);
		activated = true;
		return `私有 Pi 运行时与扩展已安装：${stage}\n${report}`;
	} finally {
		for (const target of [pointer, path.join(root, "cache"), ...(activated ? [] : [stage])]) {
			try { fs.rmSync(target, { recursive: true, force: true }); }
			catch (error) { log.warn("[pi] 运行时暂存文件清理失败", target, error); }
		}
	}
}

export function uninstallRuntime(stateDir: string): string {
	fs.rmSync(piRuntimeDir(stateDir), { recursive: true, force: true });
	// BRD-002 R4：extensions/ 是运营者手工资产（unmanaged 本地扩展），不随卸载删除。
	return "已卸载私有 Pi 运行时（managed 扩展随 release 移除）；extensions/ 下运营者手放的本地扩展已保留，会话、记忆和凭据未动。";
}

// BRD-016 R2.2：CLI 参数解析与打印已迁至 src/cli/commands/pi.ts——本文件回归纯安装库。
