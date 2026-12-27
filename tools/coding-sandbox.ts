import { readableError } from "../src/infra/error-message.ts";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { readRuntimeSection, updateConfigJson } from "../src/config/runtime-config.ts";
import type { AppConfig } from "../src/config/config.ts";
import { log } from "../src/infra/logger.ts";
import { containsPath, workspaceRoots } from "../src/infra/workspaces.ts";
import { globMatch } from "./bash.ts";
import { runProcess } from "./coding-exec.ts";
import { platformId } from "../src/infra/platform.ts";

/**
 * BRD-004 编码沙箱：bwrap 三层挂载模型（Hermes 式外部目录授权）。
 *
 * 门禁链在前（敏感/硬拒 → reviewer → 审批，准入判断不变），沙箱在后（视图判断）：
 * 命令被放行之后能摸到什么由挂载表决定，不由命令文本决定——审批防意外不防盲批，
 * 沙箱补上「审批放行之后」的文件系统围栏。
 *
 * 四层挂载（顺序即语义，后挂载覆盖先挂载）：
 *   1. 基础只读层（系统目录 ro-bind + proc/dev/tmpfs；绝不挂 /home）
 *   2. workspace（--bind <root> /workspace --chdir /workspace）
 *   3. 外部授权（静态 sandbox.json + 动态授权卡，RO/RW，统一 /ext/<alias> 前缀）
 *   4. 敏感遮蔽（必须最后：文件 → --ro-bind /dev/null；目录 → --tmpfs；RW 授权目录 .git/hooks → --tmpfs）
 *
 * 平台：macOS sandbox-exec 已被 Apple 弃用（Darwin 24+ 实测 EPERM）——降级 gate-only；
 * Linux 需 bubblewrap（apt install bubblewrap，内核非特权 userns）。
 */

export type MountMode = "ro" | "rw";

export interface SandboxMountRule {
	/** 宿主绝对路径（加载时已 realpath 解析，防符号链接逃逸）。 */
	host: string;
	/** 沙箱内挂载点（/ext/<alias> 前缀，不向模型暴露宿主目录结构）。 */
	sandbox: string;
	mode: MountMode;
}

export interface SandboxConfig {
	ro: SandboxMountRule[];
	rw: SandboxMountRule[];
	/** 每授权目录内的文件名 glob 追加项（与 MINIPIBOT_SENSITIVE_PATTERNS union，只增不减）。 */
	mask: string[];
}

const LINUX_PATH = "/usr/bin:/bin:/usr/local/bin";
const CONTAINER_PREFIX = "/ext";

/* ---------------- R1：声明式静态授权（sandbox.json） ---------------- */

function toRule(entry: [string, unknown], mode: MountMode): SandboxMountRule {
	const value = entry[1];
	if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`sandbox.json ${mode} 条目必须是对象：${JSON.stringify(entry)}`);
	const record = value as Record<string, unknown>;
	const host = typeof record.host === "string" ? record.host.trim() : "";
	const sandbox = typeof record.sandbox === "string" ? record.sandbox.trim() : "";
	if (!host || !sandbox) throw new Error(`sandbox.json ${mode} 条目缺少 host/sandbox：${JSON.stringify(entry)}`);
	if (!path.isAbsolute(host)) throw new Error(`sandbox.json host 必须是绝对路径：${host}`);
	if (!path.isAbsolute(sandbox) || sandbox.split(/[\\/]/).includes("..") || !sandbox.startsWith(`${CONTAINER_PREFIX}/`)) {
		throw new Error(`sandbox.json sandbox 必须是 ${CONTAINER_PREFIX}/ 下的绝对路径且不含 ..：${sandbox}`);
	}
	return { host, sandbox, mode };
}

/** 挂载黑名单（realpath 解析后比对）：系统凭据、docker socket、MiniPiBot 自身状态、应用仓库。 */
export function sandboxBlacklist(stateDir: string, repoDir?: string): string[] {
	const entries = ["/etc/shadow", path.join(os.homedir(), ".ssh"), "/var/run/docker.sock", realpathSyncSafe(stateDir)];
	if (repoDir) entries.push(realpathSyncSafe(repoDir));
	return entries;
}

/** realpath fail-safe（不存在返回原路径）。 */
function realpathSyncSafe(p: string): string {
	try { return fs.realpathSync(p); } catch { return p; }
}

function workspaceRootsSafe(stateDir: string): string[] {
	try { return workspaceRoots(stateDir); } catch { return []; }
}

/** 解析并校验单个 host：必须存在、realpath 解析后不命中黑名单、不与已收目录/工作区互相嵌套。 */
export function validateMountHost(
	host: string,
	opts: { stateDir: string; repoDir?: string; taken: string[]; workspaces?: string[] },
): string {
	const exists = fs.existsSync(host);
	if (!exists) throw new Error(`挂载目录不存在：${host}`);
	let resolved: string;
	try { resolved = fs.realpathSync(host); } catch (error) { throw new Error(`挂载目录不可解析：${host}（${readableError(error)}）`); }
	// R1：黑名单先于形态校验——黑名单命中应报黑名单（文件形态如 /etc/shadow 不应先撞
	// “必须是目录”），跨平台行为一致且不泄露多余探测信息。
	const blacklist = sandboxBlacklist(opts.stateDir, opts.repoDir);
	for (const banned of blacklist) {
		if (resolved === banned || containsPath(resolved, banned) || containsPath(banned, resolved)) {
			throw new Error(`挂载目标命中黑名单（系统凭据/容器接口/MiniPiBot 状态/应用仓库不可授权）：${host} → ${resolved}`);
		}
	}
	if (!fs.statSync(resolved).isDirectory()) throw new Error(`挂载目标必须是目录：${host}`);
	for (const ws of opts.workspaces ?? []) {
		if (resolved === ws || containsPath(resolved, ws) || containsPath(ws, resolved)) {
			throw new Error(`挂载目录与工作区互相嵌套：${host} ↔ ${ws}`);
		}
	}
	for (const takenEntry of opts.taken) {
		if (resolved === takenEntry) throw new Error(`挂载目录重复：${host} ↔ ${takenEntry}`);
		if (containsPath(resolved, takenEntry) || containsPath(takenEntry, resolved)) {
			throw new Error(`挂载目录互相嵌套：${host} ↔ ${takenEntry}`);
		}
	}
	return resolved;
}

/**
 * 加载 `<stateDir>/sandbox.json`（config-files JSON 惯例；缺失 = 空配置）。
 * fail-closed：任何非法条目抛错并指名条目（服务启动失败，运营者修正后重启）。
 */
export function loadSandboxConfig(stateDir: string, opts: { repoDir?: string; sensitivePatterns?: string[] } = {}): SandboxConfig {
	const file = path.join(stateDir, "sandbox.json");
	const empty: SandboxConfig = { ro: [], rw: [], mask: [...new Set(opts.sensitivePatterns ?? [])].filter(Boolean) };
	if (!fs.existsSync(file)) return empty;
	let doc: unknown;
	try { doc = JSON.parse(fs.readFileSync(file, "utf8")); } catch (error) {
		throw new Error(`sandbox.json 不是有效 JSON：${readableError(error)}`);
	}
	if (!doc || typeof doc !== "object" || Array.isArray(doc)) throw new Error("sandbox.json 必须是对象（ro/rw/mask）");
	const record = doc as Record<string, unknown>;
	const taken: string[] = [];
	const workspaces = workspaceRoots(stateDir);
	const parse = (mode: MountMode): SandboxMountRule[] => {
		const raw = record[mode];
		if (raw === undefined) return [];
		if (!Array.isArray(raw)) throw new Error(`sandbox.json ${mode} 必须是数组`);
		const rules: SandboxMountRule[] = [];
		for (const item of raw) {
			const rule = toRule([mode, item], mode);
			// R1：realpath 解析后再校验（软链指向 ~/.ssh 也逃不掉）；嵌套/黑名单/工作区互斥。
			rule.host = validateMountHost(rule.host, { stateDir, repoDir: opts.repoDir, taken, workspaces });
			taken.push(rule.host);
			rules.push(rule);
		}
		return rules;
	};
	const ro = parse("ro");
	const rw = parse("rw");
	const maskRaw = record.mask;
	if (maskRaw !== undefined && !Array.isArray(maskRaw)) throw new Error("sandbox.json mask 必须是字符串数组");
	const mask = Array.isArray(maskRaw) ? maskRaw.map((m) => String(m).trim()).filter(Boolean) : [];
	// union 语义（对齐 MINIPIBOT_SENSITIVE_PATTERNS）：mask 追加默认敏感集，只增不减。
	const patterns = [...new Set([...(opts.sensitivePatterns ?? []), ...mask])].filter(Boolean);
	log.info("[coding-sandbox] static mounts loaded", { ro: ro.length, rw: rw.length, mask: mask.length });
	return { ro, rw, mask: patterns };
}

/* ---------------- R3：动态授权（MountAuthority：静态 + 动态 + 持久三源） ---------------- */

const GRANTS_CAP = 100;
const ONCE_TTL_MS = 10 * 60_000;
const SESSION_TTL_MS = 30 * 60_000;

/** 确定性沙箱别名：/ext/<basename-去连字>-<hash6>（同 host 恒定，异 host 不撞）。 */
export function sandboxAlias(host: string): string {
	// 同一路径的不同写法（macOS /var → /private/var、./ 等）必须得到同一别名：
	// 授权表存 realpath，工具/测试常拿原始路径，不一致会导致挂载表 miss。
	const canonical = realpathSyncSafe(host);
	const base = path.basename(canonical).replace(/[^a-zA-Z0-9._-]/g, "").replace(/^-+/, "") || "dir";
	let hash = 0;
	for (const ch of canonical) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0;
	return `${CONTAINER_PREFIX}/${base.slice(0, 32).toLowerCase()}-${hash.toString(36).slice(0, 6)}`;
}

/**
 * 挂载授权单一来源：静态 sandbox.json + 动态授权卡（once/session TTL）+ 持久 sandbox-grants.json。
 * isGranted/active 供沙箱挂载表构建；grant 供审批放行回调（敏感遮蔽 union 语义不因授权失效——
 * 遮蔽在挂载表构建时对全部授权目录追加，见 buildBwrapArgs）。
 */
export interface MountAccess {
	chatKey: string;
	workspaceRoot: string;
}

function accessKey(access: MountAccess): string {
	return JSON.stringify([access.chatKey, realpathSyncSafe(access.workspaceRoot)]);
}

function parsePersistentGrants(section: unknown): Array<{ host: string; mode: MountMode; at: number }> {
	const grants = (section as { grants?: unknown } | null | undefined)?.grants;
	if (!Array.isArray(grants)) return [];
	const result: Array<{ host: string; mode: MountMode; at: number }> = [];
	for (const item of grants as Array<{ host?: unknown; mode?: unknown; at?: unknown } | null>) {
		if (typeof item?.host !== "string" || (item.mode !== "ro" && item.mode !== "rw")) continue;
		result.push({ host: item.host, mode: item.mode, at: typeof item.at === "number" ? item.at : 0 });
		if (result.length >= GRANTS_CAP) break;
	}
	return result;
}

export class MountAuthority {
	private readonly dynamic = new Map<string, { rule: SandboxMountRule; chatKey: string; scopeKey: string; once: boolean; expires: number }>();
	readonly config: SandboxConfig;
	private readonly stateDir: string;
	private readonly repoDir?: string;
	private readonly now: () => number;

	constructor(opts: { stateDir: string; repoDir?: string; config: SandboxConfig; now?: () => number }) {
		this.stateDir = opts.stateDir;
		this.repoDir = opts.repoDir;
		this.config = opts.config;
		this.now = opts.now ?? Date.now;
	}

	private loadPersistent(): Array<{ host: string; mode: MountMode; at: number }> {
		return parsePersistentGrants(readRuntimeSection(this.stateDir, "sandbox", {}));
	}

	/** 黑名单/嵌套校验（request_workspace_mount 工具与 grant 共用；通过返回 realpath）。 */
	validate(host: string): string {
		const target = realpathSyncSafe(host);
		return validateMountHost(host, { stateDir: this.stateDir, repoDir: this.repoDir,
			taken: this.allHosts().filter((entry) => entry !== target), workspaces: workspaceRootsSafe(this.stateDir) });
	}

	private allHosts(persistent = this.loadPersistent()): string[] {
		return [...this.config.ro.map((r) => r.host), ...this.config.rw.map((r) => r.host), ...persistent.map((g) => g.host),
			...[...this.dynamic.values()].filter((entry) => entry.expires > this.now()).map((entry) => entry.rule.host)];
	}

	/** 该 host 当前是否已授权（静态/动态/持久任一覆盖；目录形式授权不递归子路径——授权按目录粒度）。 */
	isGranted(host: string, access?: MountAccess, mode: MountMode = "ro"): boolean {
		const resolved = realpathSyncSafe(host);
		return this.active(access).some((rule) => rule.host === resolved && (mode === "ro" || rule.mode === "rw"));
	}

	/** 授权生效（审批放行回调）。always → 持久化；once/session → TTL 动态。黑名单/与其他目录嵌套命中抛错；同 host 重复授权是更新不是冲突。 */
	grant(host: string, mode: MountMode, opts: { scope: "once" | "session" | "always"; access?: MountAccess }): SandboxMountRule {
		const target = realpathSyncSafe(host);
		const mountRule = (persistent: ReturnType<typeof parsePersistentGrants>): SandboxMountRule => {
			const resolved = validateMountHost(host, {
				stateDir: this.stateDir, repoDir: this.repoDir,
				taken: this.allHosts(persistent).filter((h) => realpathSyncSafe(h) !== target),
				workspaces: workspaceRootsSafe(this.stateDir),
			});
			return { host: resolved, sandbox: sandboxAlias(resolved), mode };
		};
		let rule: SandboxMountRule;
		if (opts.scope === "always") {
			rule = updateConfigJson(this.stateDir, (doc, save) => {
				const current = doc.sandbox;
				const section = current && typeof current === "object" && !Array.isArray(current) ? current : {};
				const grants = parsePersistentGrants(section);
				const mount = mountRule(grants);
				const existing = grants.findIndex((g) => g.host === mount.host);
				const entry = { host: mount.host, mode, at: this.now() };
				if (existing >= 0) grants[existing] = entry;
				else grants.push(entry);
				doc.sandbox = { ...section, grants: grants.slice(-GRANTS_CAP) };
				save();
				return mount;
			});
		} else {
			rule = mountRule(this.loadPersistent());
			if (!opts.access) throw new Error("临时挂载必须绑定会话和工作区。");
			const scopeKey = accessKey(opts.access);
			const key = JSON.stringify([scopeKey, rule.host]);
			this.dynamic.delete(key);
			this.dynamic.set(key, { rule, chatKey: opts.access.chatKey, scopeKey, once: opts.scope === "once", expires: this.now() + (opts.scope === "session" ? SESSION_TTL_MS : ONCE_TTL_MS) });
			while (this.dynamic.size > GRANTS_CAP) {
				const oldest = this.dynamic.keys().next();
				if (oldest.done) break;
				this.dynamic.delete(oldest.value);
			}
		}
		log.info("[coding-sandbox] mount granted", { host: rule.host, mode, scope: opts.scope, sandbox: rule.sandbox });
		return rule;
	}

	/** 当前生效的授权挂载（静态 + 动态未过期 + 持久；同 host RW 覆盖 RO；去重）。 */
	active(access?: MountAccess): SandboxMountRule[] {
		const byHost = new Map<string, SandboxMountRule>();
		const add = (rule: SandboxMountRule) => {
			try {
				if (fs.realpathSync(rule.host) !== rule.host) return;
				if (byHost.get(rule.host)?.mode !== "rw") byHost.set(rule.host, rule);
			} catch { /* 目录消失或已变更 */ }
		};
		for (const rule of [...this.config.ro, ...this.config.rw]) add(rule);
		for (const grant of this.loadPersistent()) {
			try {
				validateMountHost(grant.host, { stateDir: this.stateDir, repoDir: this.repoDir, taken: [] });
				add({ host: grant.host, sandbox: sandboxAlias(grant.host), mode: grant.mode });
			} catch { /* 旧授权现已不符合挂载策略 */ }
		}
		const scoped = access && accessKey(access);
		for (const [key, entry] of this.dynamic) {
			if (entry.expires <= this.now()) this.dynamic.delete(key);
			else if (scoped === entry.scopeKey) add(entry.rule);
		}
		return [...byHost.values()];
	}

	consumeOnce(access: MountAccess, mounts: SandboxMountRule[]): void {
		const scoped = accessKey(access);
		for (const mount of mounts) {
			const key = JSON.stringify([scoped, mount.host]);
			if (this.dynamic.get(key)?.once) this.dynamic.delete(key);
		}
	}

	revokeChat(chatKey: string): void {
		for (const [key, entry] of this.dynamic) {
			if (entry.chatKey === chatKey) this.dynamic.delete(key);
		}
	}

	clearTemporary(): void {
		this.dynamic.clear();
	}

	/** 授权计数（/status Sandbox 行）。 */
	grantCount(): number {
		return this.active().length;
	}
}

/* ---------------- R2：bwrap 挂载构造（顺序即语义） ---------------- */

/** bwrap 二进制路径（探测与执行单源；apt/deb 安装位）。 */
const BWRAP_BIN = "/usr/bin/bwrap";

/** 授权目录遮蔽扫描条目上限（跨挂载累计；原 2 万口径不变）。 */
const MASK_SCAN_ENTRY_LIMIT = 20_000;
/** 遮蔽扫描缓存容量（授权目录数有界：静态 + 持久 grants ≤100 + 动态 TTL；上限仅防御性）。 */
const MASK_SCAN_CACHE_CAP = 128;

/**
 * F29（BRD-047 性能组）：授权目录遮蔽扫描缓存——每条沙箱命令启动不再同步重扫整棵
 * 授权目录（≤2 万条目的 opendirSync/readSync 同步遍历阻塞事件循环）。命中条件 =
 * (host, mode, mask) 同键且目录 mtimeMs 未变；mtime 变化（条目增删/改名）即失效重扫。
 * 失效粒度为顶层 host 目录 mtime：嵌套子目录内部变更不改 host mtime，不在察觉范围
 * （遮蔽以启动时扫描为准的既定口径）。抛错路径（超条目上限 / 目录内符号链接）不写
 * 缓存，下次照常重扫复现原错误。
 */
interface MaskScanCacheEntry {
	/** 扫描过的所有目录（含顶层与子目录）的 mtimeMs：任一子目录新增/修改敏感文件即失效重扫。 */
	dirMtimes: Array<{ path: string; mtimeMs: number }>;
	/** 本次扫描读到的条目数（跨挂载累计上限的对账口径）。 */
	entries: number;
	/** 第 4 层待追加的 argv 片段（["--tmpfs", target] / ["--ro-bind", "/dev/null", target]）。 */
	fragments: string[][];
}

const maskScanCache = new Map<string, MaskScanCacheEntry>();

function maskScanCacheKey(mount: SandboxMountRule, maskPatterns: string[]): string {
	// mode 参与 key（RW 独有 .git/hooks 遮蔽）；maskPatterns 参与 key（不同敏感集产生不同遮蔽表）。
	return JSON.stringify([mount.host, mount.mode, maskPatterns]);
}

/** 目录 mtime 读取（失效判定缝）；不存在/不可读返回 undefined → 跳过缓存照常实扫。 */
function statMtimeMsSafe(p: string): number | undefined {
	try { return fs.statSync(p).mtimeMs; } catch { return undefined; }
}

/** 基础只读层（旧沙箱层清单复用）：存在才挂；resolv.conf 仅 share-net 时需要。 */
const BASE_READ_ONLY_DIRS = ["/usr", "/bin", "/lib", "/lib64", "/etc/ld.so.cache", "/etc/ssl/certs", "/etc/hosts", "/etc/nsswitch.conf"];

export interface BwrapRequest {
	/** workspace root（realpath；bwrap 按绑定路径匹配，符号链接会让词法路径永不命中）。 */
	root: string;
	/** bash -c 命令文本（external 模式忽略）。 */
	command?: string;
	/** 生效授权挂载（MountAuthority.active()，已过滤与 root 嵌套项）。 */
	mounts: SandboxMountRule[];
	/** 敏感遮蔽 pattern（默认敏感集 ∪ sandbox.json mask）。 */
	maskPatterns: string[];
	/** share-net（默认开）；false → --unshare-net 且不挂 resolv.conf。 */
	net: boolean;
	/** R5 外部引擎：/engine-home（RW 凭据种子）+ /engine（引擎二进制 ro-bind）。 */
	external?: { executable: string; args: string[]; home: string; input?: string };
	/** R4 包管理缓存：宿主 ~/.npm、~/.cache/pip 存在时 RW 挂入固定沙箱路径并注入 env。 */
	cacheMounts?: boolean;
}

/** 敏感名匹配：默认敏感子串集 ∪ sandbox.json mask glob（大小写不敏感）。 */
export function isMaskedName(name: string, maskPatterns: string[]): boolean {
	if (!name) return false;
	const lower = name.toLowerCase();
	return maskPatterns.some((p) => p && (lower.includes(p.toLowerCase()) || globMatch(p.toLowerCase(), lower)));
}

/**
 * 构造 bwrap argv 与沙箱内环境。四层顺序即语义：
 * 基础只读 → workspace → 授权挂载 → 敏感遮蔽（最后挂载覆盖先挂载——遮蔽在授权之后追加，
 * 授权扩大视图、遮蔽在授权之上收窄，任何授权不能豁免遮蔽）。
 */
export function bwrapInvocation(req: BwrapRequest): { program: string; args: string[]; env: NodeJS.ProcessEnv } {
	const external = req.external;
	// spawn 契约：program 单独返回，args 不含 program——bwrap 把首个非 `--` 开头的参数当
	// 沙箱内命令（`bwrap [OPTION…] COMMAND…`），program 混进 args 会让全部挂载选项被当成
	// 命令参数吞掉，最终 execvp /usr/bin/bwrap: No such file or directory。
	const args = ["--die-with-parent", "--unshare-user", "--unshare-pid", "--unshare-ipc", "--unshare-uts", "--cap-drop", "ALL"];
	if (!req.net) args.push("--unshare-net");
	// 第 1 层：基础只读系统层。
	for (const dir of BASE_READ_ONLY_DIRS) {
		if (fs.existsSync(dir)) args.push("--ro-bind", dir, dir);
	}
	if (req.net && fs.existsSync("/etc/resolv.conf")) args.push("--ro-bind", "/etc/resolv.conf", "/etc/resolv.conf");
	args.push("--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp");
	// 第 2 层：workspace。
	args.push("--bind", req.root, "/workspace", "--chdir", "/workspace");
	let npmCacheMounted = false;
	let pipCacheMounted = false;
	if (req.cacheMounts && !external) {
		// R4：宿主包管理缓存 RW 挂入固定沙箱路径（屏蔽 $HOME 后保住安装速度；存在才挂）。
		const npm = path.join(os.homedir(), ".npm");
		const pip = path.join(os.homedir(), ".cache", "pip");
		if (fs.existsSync(npm)) { args.push("--bind", npm, "/ext/cache/npm"); npmCacheMounted = true; }
		if (fs.existsSync(pip)) { args.push("--bind", pip, "/ext/cache/pip"); pipCacheMounted = true; }
	}
	// 第 3 层：外部授权（静态 + 动态；RO --ro-bind / RW --bind，统一 /ext/ 前缀）。
	for (const mount of req.mounts) {
		if (!mount.sandbox.startsWith(`${CONTAINER_PREFIX}/`) || mount.sandbox.split("/").includes("..")) {
			throw new Error(`沙箱挂载点不合法：${mount.sandbox}`);
		}
		args.push(mount.mode === "ro" ? "--ro-bind" : "--bind", mount.host, mount.sandbox);
	}
	// 第 4 层（必须最后）：启动前扫描授权目录，遮蔽已有敏感路径。扫描不完整则拒绝启动。
	// F29（BRD-047）：递归同步扫描按 (host, mode, mask) + mtimeMs 缓存（见 MaskScanCacheEntry），
	// mtime 未变直接复用遮蔽片段——每条命令启动路径只剩 O(1) stat。
	let inspected = 0;
	for (const mount of req.mounts) {
		const cacheKey = maskScanCacheKey(mount, req.maskPatterns);
		const cached = maskScanCache.get(cacheKey);
		if (cached && cached.dirMtimes.length > 0 && cached.dirMtimes.every((d) => statMtimeMsSafe(d.path) === d.mtimeMs)) {
			inspected += cached.entries;
			if (inspected > MASK_SCAN_ENTRY_LIMIT) throw new Error("授权目录包含过多条目，请缩小挂载范围。");
			for (const fragment of cached.fragments) args.push(...fragment);
			continue;
		}
		const fragments: string[][] = [];
		const dirMtimes: Array<{ path: string; mtimeMs: number }> = [];
		let cacheable = true;
		let entries = 0;
		const directories = [""];
		while (directories.length) {
			const relative = directories.pop()!;
			const absDir = path.join(mount.host, relative);
			const dirMtime = statMtimeMsSafe(absDir);
			if (dirMtime === undefined) cacheable = false;
			else dirMtimes.push({ path: absDir, mtimeMs: dirMtime });
			const dir = fs.opendirSync(absDir);
			try {
				for (let entry = dir.readSync(); entry; entry = dir.readSync()) {
					entries += 1;
					if (++inspected > MASK_SCAN_ENTRY_LIMIT) throw new Error("授权目录包含过多条目，请缩小挂载范围。");
					const child = relative ? `${relative}/${entry.name}` : entry.name;
					const mask = isMaskedName(entry.name, req.maskPatterns) || isMaskedName(child, req.maskPatterns)
						|| (mount.mode === "rw" && (child === ".git/hooks" || child.endsWith("/.git/hooks")));
					if (mask) {
						if (entry.isSymbolicLink()) throw new Error(`无法安全遮蔽授权目录内的符号链接：${child}`);
						const target = `${mount.sandbox}/${child}`;
						const fragment = entry.isDirectory() ? ["--tmpfs", target] : ["--ro-bind", "/dev/null", target];
						args.push(...fragment);
						fragments.push(fragment);
					} else if (entry.isDirectory()) directories.push(child);
				}
			} finally { dir.closeSync(); }
		}
		if (cacheable && dirMtimes.length > 0) {
			// 完整扫描成功才入缓存；重插保序（LRU 语义的驱逐基线）。
			maskScanCache.delete(cacheKey);
			maskScanCache.set(cacheKey, { dirMtimes, entries, fragments });
			while (maskScanCache.size > MASK_SCAN_CACHE_CAP) {
				const oldest = maskScanCache.keys().next();
				if (oldest.done) break;
				maskScanCache.delete(oldest.value);
			}
		}
	}
	// 引擎：凭据种子 HOME + 引擎二进制（旧沙箱层 /engine-home + /engine 形态复用）。
	if (external) args.push("--bind", external.home, "/engine-home", "--ro-bind", external.executable, "/engine");
	args.push("--", ...(external ? ["/engine", ...external.args] : ["/bin/bash", "--noprofile", "--norc", "-c", req.command ?? ""]));
	const env: NodeJS.ProcessEnv = {
		PATH: LINUX_PATH,
		HOME: external ? "/engine-home" : "/workspace",
		TMPDIR: "/tmp",
		LANG: "C.UTF-8",
		TERM: "dumb",
	};
	if (npmCacheMounted) env.npm_config_cache = "/ext/cache/npm";
	if (pipCacheMounted) env.PIP_CACHE_DIR = "/ext/cache/pip";
	return { program: BWRAP_BIN, args, env };
}

/* ---------------- R6：平台探测、降级与可观测 ---------------- */

export interface CodingSandbox {
	active: boolean;
	reason: string;
	authority: MountAuthority;
	net: boolean;
}

let probedBwrap: { available: boolean; reason: string; fix?: string } | undefined;

/** 内核 sysctl 读取（探测注入缝；非 linux/读取失败 → null）。 */
type ReadTextFn = (p: string) => string;

/**
 * bwrap 可用性探测（BRD-013 R5.1，进程内一次）：Linux + /usr/bin/bwrap 可执行之外，
 * 还要**实际试跑一次最小沙箱**（`bwrap --ro-bind / / -- /bin/true`）——Ubuntu 23.10+ 默认
 * `kernel.apparmor_restrict_unprivileged_userns=1` 会拦掉非特权 userns，bwrap 装了也跑不起来；
 * 探测按内核 sysctl 归因（AppArmor 限制 / userns_clone=0 / 其他），doctor 呈现对应修复建议，
 * `/status` Sandbox 行写明降级原因（不静默）。macOS 实测不可用（弃用 + EPERM）。
 */
export function probeBwrap(platform: string = platformId(), deps?: {
	run?: (cmd: string, args: string[]) => { status: number | null; stderr?: string };
	readText?: ReadTextFn;
	/** /usr/bin/bwrap 可执行探测（默认真实 fs.accessSync；测试注入）。 */
	exists?: () => boolean;
}): { available: boolean; reason: string; fix?: string } {
	if (probedBwrap) return probedBwrap;
	if (platform !== "linux") {
		probedBwrap = { available: false, reason: `平台 ${platform}（macOS sandbox-exec 已弃用，Darwin 24+ 实测不可用）` };
		return probedBwrap;
	}
	const exists = deps?.exists
		? deps.exists()
		: (() => {
			try {
				fs.accessSync(BWRAP_BIN, fs.constants.X_OK);
				return true;
			} catch {
				return false;
			}
		})();
	if (!exists) {
		probedBwrap = { available: false, reason: "未安装 bubblewrap（apt install bubblewrap）；需内核非特权 userns 支持" };
		return probedBwrap;
	}
	// 最小沙箱试跑（挂载视图探测，不落任何写路径）：exit 0 = 真可用。
	const run = deps?.run ?? ((cmd, args) => {
		const res = spawnSync(cmd, args, { encoding: "utf8", timeout: 5_000 });
		return { status: res.status, stderr: res.stderr };
	});
	const smoke = run(BWRAP_BIN, ["--ro-bind", "/", "/", "--", "/bin/true"]);
	if ((smoke.status ?? 1) === 0) {
		probedBwrap = { available: true, reason: "bubblewrap 可用（最小沙箱试跑通过）" };
		return probedBwrap;
	}
	// 试跑失败：按内核 sysctl 归因（读不到按未限制处理，归因给通用失败）。
	const readText = deps?.readText ?? ((p: string) => { try { return fs.readFileSync(p, "utf8").trim(); } catch { return ""; } });
	const apparmorRestrict = readText("/proc/sys/kernel/apparmor_restrict_unprivileged_userns") === "1";
	const usernsClone = readText("/proc/sys/kernel/unprivileged_userns_clone") === "0";
	if (apparmorRestrict) {
		probedBwrap = {
			available: false,
			reason: `bwrap 试跑失败：非特权 user namespace 被 AppArmor 限制（kernel.apparmor_restrict_unprivileged_userns=1，Ubuntu 23.10+ 默认）`,
			fix: "创建 AppArmor profile 放行 bwrap，或 sysctl -w kernel.apparmor_restrict_unprivileged_userns=0（处理后重启本服务自动重探）",
		};
		return probedBwrap;
	}
	if (usernsClone) {
		probedBwrap = {
			available: false,
			reason: "bwrap 试跑失败：内核禁用非特权 user namespace（kernel.unprivileged_userns_clone=0）",
			fix: "sysctl -w kernel.unprivileged_userns_clone=1（处理后重启本服务自动重探）",
		};
		return probedBwrap;
	}
	const detail = (smoke.stderr ?? "").trim().slice(0, 200);
	probedBwrap = {
		available: false,
		reason: `bwrap 试跑失败（最小沙箱未通过${detail ? `：${detail}` : ""}）`,
	};
	return probedBwrap;
}

/** 测试隔离：重置 bwrap 探测、遮蔽扫描缓存与沙箱单例。 */
export function resetCodingSandboxCache(): void {
	probedBwrap = undefined;
	maskScanCache.clear();
	singleton = undefined;
}

let singleton: CodingSandbox | undefined;

/** auto 允许按宿主能力降级，on 由执行入口强制隔离，off 显式使用门禁。 */
export function resolveCodingSandbox(config: AppConfig): CodingSandbox {
	const key = JSON.stringify([config.sandboxMode, config.sandboxNet, config.codingBackend, config.stateDir, config.repoDir, config.sensitivePatterns]);
	if (singleton && singletonKey === key) return singleton;
	const probe = probeBwrap();
	const authority = new MountAuthority({
		stateDir: config.stateDir, repoDir: config.repoDir,
		config: loadSandboxConfig(config.stateDir, { repoDir: config.repoDir, sensitivePatterns: config.sensitivePatterns }),
	});
	let active = false;
	let reason = probe.reason;
	if (config.sandboxMode === "off") {
		reason = "已关闭（MINIPIBOT_SANDBOX=off）";
	} else if (config.codingBackend && config.codingBackend !== "local") {
		reason = `后端 ${config.codingBackend} 不使用本机 bwrap`;
	} else if (probe.available) {
		active = true;
	} else {
		log.error(config.sandboxMode === "on" ? "[coding-sandbox] required sandbox unavailable:" : "[coding-sandbox] degraded to gate-only:", reason);
	}
	const sandbox: CodingSandbox = { active, reason, authority, net: config.sandboxNet };
	singletonKey = key;
	singleton = sandbox;
	log.info("[coding] sandbox:", sandboxStatusLine(config));
	return sandbox;
}

let singletonKey = "";

/** /status Sandbox 行（R6 可观测）：bwrap 形态 + 授权数，或降级原因。 */
export function sandboxStatusLine(config: AppConfig): string {
	const sandbox = resolveCodingSandbox(config);
	if (!sandbox.active) return config.sandboxMode === "on" ? `执行已阻止（强制沙箱不可用：${sandbox.reason}）` : `gate-only（degraded：${sandbox.reason}）`;
	return `bwrap（grants: ${sandbox.authority.grantCount()}，net: ${sandbox.net ? "on" : "off"}）`;
}

/* ---------------- BRD-013 R5.4：统一能力报告 ---------------- */

/** 平台沙箱实际能力四项（/status、doctor、审批卡按实际能力描述，不夸大）。 */
export interface SandboxCapabilities {
	/** 文件系统围栏：命令只见挂载视图（bwrap 激活；gate-only 平台 false）。 */
	filesystemView: boolean;
	/** 网络与宿主隔离（--unshare-net；share-net 时 false——编码需要包安装）。 */
	networkIsolated: boolean;
	/** 进程隔离（bwrap pid 空间；local 直跑宿主 false）。 */
	processIsolation: boolean;
	/** 进程树终止（platform.killTree 单点：POSIX 进程组 SIGKILL / win32 taskkill /T /F）。 */
	killTree: boolean;
	/** 单行摘要（/status Platform 行、doctor 沙箱项共用）。 */
	summary: string;
}

/** 按沙箱激活状态输出实际能力（激活 = bwrap 全有；gate-only = 仅进程树终止）。 */
export function sandboxCapabilities(config: AppConfig): SandboxCapabilities {
	const sandbox = resolveCodingSandbox(config);
	const killTree = true; // 平台单点 killTree 三平台可用（POSIX 进程组 / win32 taskkill）
	if (!sandbox.active) {
		return {
			filesystemView: false,
			networkIsolated: false,
			processIsolation: false,
			killTree,
			summary: sandboxStatusLine(config),
		};
	}
	const net = config.sandboxNet;
	return {
		filesystemView: true,
		networkIsolated: !net,
		processIsolation: true,
		killTree,
		summary: `bwrap（文件系统围栏 ✓ · 进程隔离 ✓ · 网络${net ? "共享宿主" : "隔离"}）`,
	};
}

/**
 * gate-only 平台审批卡加注（BRD-013 R5.4）：沙箱未激活时返回提示行——用户批准前必须
 * 知道「批准 = 命令直接跑在宿主，无围栏兜底」；激活时 undefined（卡片不加噪音）。
 */
export function gateOnlyApprovalNote(config: AppConfig): string | undefined {
	if (config.sandboxMode === "on" && !resolveCodingSandbox(config).active) return "强制沙箱不可用，编码执行已阻止。";
	if (resolveCodingSandbox(config).active) return undefined;
	return "本机无沙箱兜底：命令将在宿主直接执行（gate-only），审批前请仔细核对命令与路径。";
}

/* ---------------- R6：local 执行路径的沙箱后端 ---------------- */

/** 与 root 互相嵌套的授权项不进挂载表（workspace 视图内重复挂载无意义且易混淆）。 */
export function mountsForRoot(mounts: SandboxMountRule[], root: string): SandboxMountRule[] {
	return mounts.filter((mount) => !containsPath(mount.host, root) && !containsPath(root, mount.host));
}

/** local 执行路径的 bwrap 后端（门禁链之后的执行段；wsl/ssh 后端在宿主外执行，不走本后端）。 */
export function createSandboxCodingBackend(authority: MountAuthority, opts: { net: boolean; maskPatterns?: string[]; access?: MountAccess }): CodingExecutionBackendLike {
	return {
		name: "sandbox",
		async run(command, runOpts) {
			const root = fs.realpathSync(runOpts.cwd);
			const access = opts.access;
			if (access && root !== realpathSyncSafe(access.workspaceRoot)) throw new Error("挂载授权绑定的工作区已变化。");
			runOpts.signal?.throwIfAborted();
			const mounts = mountsForRoot(authority.active(access), root);
			const invocation = bwrapInvocation({
				root,
				command,
				mounts,
				maskPatterns: opts.maskPatterns ?? authority.config.mask,
				net: opts.net,
				cacheMounts: true,
			});
			if (access) authority.consumeOnce(access, mounts);
			const result = await runProcess(invocation.program, invocation.args, {
				cwd: root, env: invocation.env, timeoutMs: runOpts.timeoutMs, signal: runOpts.signal, onData: runOpts.onData,
			});
			return { exitCode: result.code };
		},
	};
}

/** 最小结构类型（避免与 coding-backend 循环依赖；结构兼容 CodingExecutionBackend）。 */
export interface CodingExecutionBackendLike {
	name?: string;
	run(command: string, opts: { cwd: string; timeoutMs: number; signal?: AbortSignal; onData?: (data: Buffer) => void }): Promise<{ exitCode: number | null }>;
}

/* ---------------- R3：request_workspace_mount 工具 ---------------- */

/**
 * 动态授权工具（编码工具集同款注入范围：workspace 会话）：模型显式请求外部目录挂载
 * ——不靠 ENOENT 探测（模型无法区分「不存在」与「未授权」）。宿主校验同静态授权
 * （realpath/黑名单/嵌套），通过后复用 approvalGate 三级作用域授权卡；黑名单直接拒、不出卡。
 */
export function createRequestWorkspaceMountTool(opts: {
	authority: MountAuthority;
	stateDir: string;
	repoDir?: string;
	/** 审批钩子（assembly 注入 approvalGate.request，kind=mount）：返回授权卡/ack 文本，或 null（会话已放行）。 */
	access: () => MountAccess;
	requestApproval: (host: string, mode: MountMode, why: string | undefined, access: MountAccess) => Promise<string | null>;
}): ToolDefinition {
	const parameters = {
		type: "object",
		properties: {
			path: { type: "string", description: "Host directory to mount into the coding sandbox (absolute path)." },
			mode: { type: "string", enum: ["ro", "rw"], description: "ro = read-only reference; rw = read-write collaboration. Request the least privilege that works." },
			why: { type: "string", description: "Why this directory is needed (shown to the user on the approval card)." },
		},
		required: ["path", "mode"],
		// SAFETY: 纯 JSON Schema 对象，SDK 工具适配器按原样校验参数。
	} as never;
	function textResult(text: string) {
		return { content: [{ type: "text" as const, text }], details: undefined };
	}
	return {
		name: "request_workspace_mount",
		label: "Request sandbox directory mount (requires user approval)",
		description: "Request access to a host directory under /ext/<alias>. The user approves the mount. Existing sensitive paths identified by policy are masked at launch.",
		promptGuidelines: [
			"任务确需工作区外的目录（参考外部仓库、修改外部配置）时，用本工具申请挂载：path 给宿主绝对目录，mode 按最小权限选 ro/rw，why 简述理由。授权后在沙箱内以 /ext/<别名> 访问，不要使用宿主原路径。",
			"系统凭据、MiniPiBot 状态目录和容器接口等受保护路径无法授权。启动前扫描授权目录，遮蔽匹配规则的已有路径。",
		],
		parameters,
		async execute(_toolCallId: string, params: unknown) {
			const input = (params ?? {}) as { path?: unknown; mode?: unknown; why?: unknown };
			const host = String(input.path ?? "").trim();
			const mode: MountMode = input.mode === "rw" ? "rw" : "ro";
			const why = typeof input.why === "string" ? input.why.trim().slice(0, 200) || undefined : undefined;
			if (!host) return textResult("REJECTED: 请提供要挂载的宿主目录绝对路径。");
			if (!path.isAbsolute(host)) return textResult(`REJECTED: path 必须是宿主绝对路径：${host}`);
			try {
				const access = opts.access();
				if (opts.authority.isGranted(host, access, mode)) {
					const active = opts.authority.active(access).find((rule) => rule.host === realpathSyncSafe(host));
					return textResult(`该目录已在授权挂载表中：${active?.host ?? host} → ${active?.sandbox ?? sandboxAlias(host)}（${active?.mode ?? mode}），沙箱内直接以 ${active?.sandbox ?? sandboxAlias(host)} 访问即可。`);
				}
				// 预校验（黑名单/嵌套/存在性）：直接拒绝的路径不出授权卡（不可经审批放行）。
				const resolved = validateMountHost(host, { stateDir: opts.stateDir, repoDir: opts.repoDir, taken: [], workspaces: workspaceRootsSafe(opts.stateDir) });
				const card = await opts.requestApproval(resolved, mode, why, access);
				if (card !== null) return textResult(card);
				// null = 会话作用域已放行（同目录同会话不再出卡）→ 记会话授权并确认。
				const rule = opts.authority.grant(resolved, mode, { scope: "session", access });
				return textResult(`${"✅"} 已放行（会话作用域）：${rule.host} → ${rule.sandbox}（${rule.mode}）。沙箱内以 ${rule.sandbox} 访问。`);
			} catch (error) {
				return textResult(`REJECTED: ${readableError(error)}`);
			}
		},
		// SAFETY: 工具对象为字面量（name/label/description/parameters/execute），结构与 SDK ToolDefinition 契约一致。
	} satisfies ToolDefinition;
}
