import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import {
	bwrapInvocation,
	createRequestWorkspaceMountTool,
	createSandboxCodingBackend,
	isMaskedName,
	loadSandboxConfig,
	mountsForRoot,
	MountAuthority,
	probeBwrap,
	resetCodingSandboxCache,
	sandboxAlias,
	sandboxBlacklist,
	sandboxStatusLine,
	gateOnlyApprovalNote,
	sandboxCapabilities,
	validateMountHost,
} from "../../tools/coding-sandbox.ts";
import { resolveEffectiveCodingBackend } from "../../tools/coding-backend.ts";
import { fakeConfig } from "../helpers.ts";

/**
 * 夹具：state（stateDir，sandbox.json/grants 所在）与 ext（外部目录区）必须分离——
 * 黑名单禁止授权 stateDir 内路径，真实部署中授权的也是工作区外的独立目录。
 */
function fixture(t: TestContext): { state: string; ext: string } {
	const ext = fs.mkdtempSync(path.join(os.tmpdir(), "coding-sandbox-ext-"));
	const state = fs.mkdtempSync(path.join(os.tmpdir(), "coding-sandbox-state-"));
	t.after(() => {
		fs.rmSync(ext, { recursive: true, force: true });
		fs.rmSync(state, { recursive: true, force: true });
	});
	return { state, ext };
}

function mkdir(root: string, rel: string): string {
	const full = path.join(root, rel);
	fs.mkdirSync(full, { recursive: true });
	return full;
}

function writeSandboxJson(state: string, doc: unknown): void {
	fs.writeFileSync(path.join(state, "sandbox.json"), JSON.stringify(doc));
}

function loadSandboxJsonHelper(state: string, doc: unknown): ReturnType<typeof loadSandboxConfig> {
	writeSandboxJson(state, doc);
	return loadSandboxConfig(state);
}

/* ---------------- R1：声明式静态授权 ---------------- */

test("R1: 合法 sandbox.json 生成正确挂载参数，mask 与敏感集 union", (t) => {
	const { state, ext } = fixture(t);
	const ro = mkdir(ext, "shared-lib");
	const rw = mkdir(ext, "staging-cfg");
	writeSandboxJson(state, {
		ro: [{ host: ro, sandbox: "/ext/shared-lib" }],
		rw: [{ host: rw, sandbox: "/ext/staging-cfg" }],
		mask: ["secrets.yaml"],
	});
	const config = loadSandboxConfig(state, { sensitivePatterns: [".env"] });
	assert.equal(config.ro.length, 1);
	assert.equal(config.rw.length, 1);
	assert.equal(config.ro[0]!.mode, "ro");
	assert.ok(path.isAbsolute(config.ro[0]!.host));
	assert.equal(config.ro[0]!.host, fs.realpathSync(ro), "host 已 realpath 解析");
	// union：默认敏感集 + mask 追加，只增不减
	assert.ok(config.mask.includes("secrets.yaml"));
	assert.ok(config.mask.includes(".env"));
});

test("R1 fail-closed: realpath 逃逸拒（软链指向 ~/.ssh）、嵌套拒、stateDir 拒、../ 注入拒、/ext 前缀拒、缺 host 拒、坏 JSON 拒", (t) => {
	const { state, ext } = fixture(t);
	const home = os.homedir();
	// 软链指向 ~/.ssh（realpath 解析后再校验，解析前是 innocent 名字）
	try { fs.symlinkSync(path.join(home, ".ssh"), path.join(ext, "innocent-link")); } catch { /* Windows 可能无特权 */ }
	if (fs.lstatSync(path.join(ext, "innocent-link"), { throwIfNoEntry: false })?.isSymbolicLink()) {
		assert.throws(
			() => loadSandboxJsonHelper(state, { ro: [{ host: path.join(ext, "innocent-link"), sandbox: "/ext/x" }] }),
			/黑名单/,
			"软链逃逸被 realpath 后黑名单拦截",
		);
	}
	// 嵌套：ro 目录包含 rw 目录
	const outer = mkdir(ext, "outer");
	const inner = mkdir(ext, "outer/inner");
	assert.throws(() => loadSandboxJsonHelper(state, {
		ro: [{ host: outer, sandbox: "/ext/a" }],
		rw: [{ host: inner, sandbox: "/ext/b" }],
	}), /嵌套/);
	// stateDir 自身拒（含 sessions/memories/.env 的状态目录不可授权）
	assert.throws(() => validateMountHost(state, { stateDir: state, taken: [] }), /黑名单/);
	// sandbox 路径含 ..（注入）
	const ok = mkdir(ext, "ok");
	assert.throws(() => loadSandboxJsonHelper(state, { ro: [{ host: ok, sandbox: "/ext/../escape" }] }), /ext/);
	// 非 /ext 前缀
	assert.throws(() => loadSandboxJsonHelper(state, { ro: [{ host: ok, sandbox: "/etc/mirror" }] }), /ext/);
	// 缺 host
	assert.throws(() => loadSandboxJsonHelper(state, { ro: [{ sandbox: "/ext/x" }] }), /host/);
	// 宿主目录不存在
	assert.throws(() => loadSandboxJsonHelper(state, { ro: [{ host: path.join(ext, "missing"), sandbox: "/ext/x" }] }), /不存在/);
	// 坏 JSON（fail-closed 拒启）
	fs.writeFileSync(path.join(state, "sandbox.json"), "{not json");
	assert.throws(() => loadSandboxConfig(state), /不是有效 JSON/);
});

test("R1: 黑名单清单含 /etc/shadow、~/.ssh、docker.sock、stateDir、repoDir", () => {
	const state = "/tmp/whatever-state";
	const list = sandboxBlacklist(state, "/opt/repo");
	assert.ok(list.some((p) => p.endsWith(".ssh")));
	assert.ok(list.some((p) => p.includes("docker.sock")));
	assert.ok(list.includes("/etc/shadow"));
	assert.ok(list.includes("/opt/repo"));
	assert.throws(() => validateMountHost("/etc/shadow", { stateDir: state, taken: [] }), /黑名单|不存在/);
});

/* ---------------- R2：bwrap 挂载构造与遮蔽顺序 ---------------- */

test("R2: 四层挂载顺序即语义——基础只读层、workspace、授权、遮蔽在最后（后挂载覆盖先挂载）", (t) => {
	const { state, ext } = fixture(t);
	const grant = mkdir(ext, "grant");
	fs.writeFileSync(path.join(grant, "secrets.yaml"), "s3cr3t");
	fs.writeFileSync(path.join(grant, "readme.md"), "ok");
	fs.mkdirSync(path.join(grant, "credential-store"), { recursive: true });
	fs.mkdirSync(path.join(grant, ".git", "hooks"), { recursive: true });
	const authority = new MountAuthority({ stateDir: state, config: { ro: [], rw: [], mask: [".env", "secrets.yaml", "credential"] } });
	const rule = authority.grant(grant, "rw", { scope: "always" });
	const root = mkdir(ext, "project");
	const invocation = bwrapInvocation({
		root,
		command: "ls /ext",
		mounts: authority.active(),
		maskPatterns: authority.config.mask,
		net: true,
		cacheMounts: false,
	});
	const args = invocation.args;
	// 第 1 层：基础只读 + proc/dev/tmpfs，绝不挂 /home
	// spawn 契约：program 单独传、args 不含 program——bwrap 把首个非选项参数当沙箱内命令，
	// program 混进 args 会让全部挂载选项被吞成命令参数，最终 execvp /usr/bin/bwrap 失败。
	assert.equal(invocation.program, "/usr/bin/bwrap");
	assert.ok(!args.includes("/usr/bin/bwrap"), "program 不重复进 args");
	assert.equal(args[0], "--die-with-parent");
	assert.ok(args.includes("--unshare-user") && args.includes("--cap-drop"));
	const homeBind = args.findIndex((arg, i) => (arg === "--ro-bind" || arg === "--bind") && (args[i + 1] === os.homedir() || args[i + 2] === os.homedir()));
	assert.equal(homeBind, -1, "绝不挂 /home");
	assert.ok(args.includes("--proc") && args.includes("--dev") && args.includes("--tmpfs"));
	// 第 2 层：workspace
	const wsIndex = args.indexOf("/workspace");
	assert.ok(wsIndex > 0 && args.includes("--chdir"));
	// 第 3 层：授权（RW --bind，统一 /ext 别名）
	const grantBindIndex = args.indexOf(rule.sandbox);
	assert.ok(grantBindIndex > wsIndex, "授权在 workspace 之后");
	assert.equal(args[grantBindIndex - 2], "--bind", "RW 授权用 --bind");
	// 第 4 层（最后）：敏感遮蔽在授权 bind 之后（顺序即语义：遮蔽覆盖授权）
	const maskFileIndex = args.indexOf(`${rule.sandbox}/secrets.yaml`);
	const maskDirIndex = args.indexOf(`${rule.sandbox}/credential-store`);
	const hooksIndex = args.indexOf(`${rule.sandbox}/.git/hooks`);
	assert.ok(maskFileIndex > grantBindIndex && maskDirIndex > grantBindIndex && hooksIndex > grantBindIndex);
	assert.equal(args[maskFileIndex - 2], "--ro-bind");
	assert.equal(args[maskFileIndex - 1], "/dev/null", "文件遮蔽 = /dev/null ro-bind");
	assert.equal(args[maskDirIndex - 1], "--tmpfs", "目录遮蔽 = tmpfs（--tmpfs 单参数）");
	assert.equal(args[hooksIndex - 1], "--tmpfs", "RW 目录 .git/hooks tmpfs 遮蔽");
	// 未命中文件不遮
	assert.ok(!args.some((arg) => arg === `${rule.sandbox}/readme.md`));
	// 命令尾段：bash --noprofile --norc -c <command>
	assert.equal(args[args.length - 1], "ls /ext");
	assert.equal(args[args.length - 2], "-c");
});

test("R2: workspace 自身 .git/hooks 不遮（无授权目录时不产生遮蔽）；RO 目录不遮 .git/hooks；遮蔽敏感子串集 union", (t) => {
	const { state, ext } = fixture(t);
	const roGrant = mkdir(ext, "ro-g");
	fs.mkdirSync(path.join(roGrant, ".git", "hooks"), { recursive: true });
	fs.writeFileSync(path.join(roGrant, "id_rsa_old"), "x");
	const authority = new MountAuthority({ stateDir: state, config: { ro: [], rw: [], mask: [] } });
	authority.grant(roGrant, "ro", { scope: "always" });
	const invocation = bwrapInvocation({
		root: mkdir(ext, "proj"),
		command: "ls",
		mounts: authority.active(),
		maskPatterns: ["id_rsa", "credential"],
		net: true,
	});
	// RO 目录 .git/hooks 不遮（只有 RW 授权目录默认遮）
	assert.ok(!invocation.args.some((arg) => arg === `${sandboxAlias(roGrant)}/.git/hooks`));
	// 敏感子串命中（id_rsa_old 含 id_rsa）→ 遮
	assert.ok(invocation.args.includes(`${sandboxAlias(roGrant)}/id_rsa_old`));
	// isMaskedName：子串 + glob 双口径
	assert.ok(isMaskedName("SECRETS.yaml", ["secrets.yaml"]));
	assert.ok(isMaskedName("my.credentials.json", ["credential"]));
	assert.ok(isMaskedName("token.pem", ["*.pem"]));
	assert.ok(!isMaskedName("readme.md", ["secrets.yaml", "*.pem"]));
});

test("R4: net off → --unshare-net 且不挂 resolv.conf；net on → resolv.conf 可挂；缓存挂载注入 env", (t) => {
	const { ext } = fixture(t);
	const root = mkdir(ext, "p");
	const base = { root, command: "npm ci", mounts: [], maskPatterns: [], cacheMounts: true };
	const off = bwrapInvocation({ ...base, net: false });
	assert.ok(off.args.includes("--unshare-net"));
	assert.ok(!off.args.includes("/etc/resolv.conf"));
	const on = bwrapInvocation({ ...base, net: true });
	assert.ok(!on.args.includes("--unshare-net"));
	if (fs.existsSync("/etc/resolv.conf")) assert.ok(on.args.includes("/etc/resolv.conf"));
	// R4 缓存：宿主 ~/.npm 存在时挂入 /ext/cache/npm 并注入 npm_config_cache
	const npmCache = path.join(os.homedir(), ".npm");
	if (fs.existsSync(npmCache)) {
		assert.ok(on.args.includes("/ext/cache/npm"));
		assert.equal(on.env.npm_config_cache, "/ext/cache/npm");
	}
});

test("R5: 外部引擎同轨——/engine-home + /engine 形态、HOME 钉 /engine-home、缓存挂载不启用", (t) => {
	const { ext } = fixture(t);
	const invocation = bwrapInvocation({
		root: mkdir(ext, "proj"),
		mounts: [],
		maskPatterns: [],
		net: true,
		external: { executable: "/usr/local/bin/claude", args: ["-p", "x"], home: mkdir(ext, "engine-home"), input: "task" },
		cacheMounts: true,
	});
	assert.ok(invocation.args.includes("/engine-home") && invocation.args.includes("/engine"));
	assert.equal(invocation.env.HOME, "/engine-home");
	assert.ok(!invocation.env.npm_config_cache, "引擎模式不挂 npm 缓存");
	assert.equal(invocation.args[invocation.args.length - 3], "/engine");
	assert.equal(invocation.args[invocation.args.length - 1], "x");
});

/**
 * F29（BRD-047 性能组）：授权目录遮蔽扫描缺陷形态 = 每条沙箱命令启动都同步重扫整棵
 * 授权目录（≤2 万条目的 opendirSync/readSync 遍历），阻塞事件循环。修复契约：按
 * (host, mode, mask) + mtimeMs 缓存扫描结果——mtime 未变复用遮蔽片段（零扫描），目录
 * 变更（mtime 变化）即失效重扫且遮蔽反映新内容。
 *
 * 判据形态：fs.opendirSync 计数缝——bwrapInvocation 的目录扫描唯一入口是 opendirSync，
 * 同参数二次构造的扫描增量即为重扫证据（同步计数，确定性判据）。
 */
test("F29: 授权目录遮蔽扫描按 (host, mtime) 缓存——同参数再构造零重扫；目录变更即失效重扫", (t) => {
	const { state, ext } = fixture(t);
	const grant = mkdir(ext, "cached-g");
	fs.writeFileSync(path.join(grant, "token.pem"), "x");
	fs.mkdirSync(path.join(grant, "credential-box"), { recursive: true });
	const root = mkdir(ext, "proj");
	const build = () => bwrapInvocation({
		root,
		command: "ls",
		mounts: [{ host: grant, sandbox: sandboxAlias(grant), mode: "rw" }],
		maskPatterns: ["token", "credential", "id_rsa"],
		net: true,
		cacheMounts: false,
	});
	type OpenDirFn = typeof fs.opendirSync;
	const fsMutable = fs as unknown as { opendirSync: OpenDirFn };
	const original: OpenDirFn = fsMutable.opendirSync;
	let scans = 0;
	let restored = false;
	const patch = (): void => {
		fsMutable.opendirSync = (p, o) => {
			scans += 1;
			return original(p, o);
		};
	};
	const restore = (): void => {
		if (restored) return;
		restored = true;
		fsMutable.opendirSync = original;
	};
	t.after(restore);
	patch();
	const first = build();
	const afterFirst = scans;
	const second = build();
	restore();
	assert.ok(afterFirst >= 1, "首次构造应扫描授权目录");
	assert.deepEqual(second.args, first.args, "同参数构造的挂载参数必须一致（缓存不得改变 argv）");
	assert.equal(scans, afterFirst, `第二次构造重扫授权目录（${afterFirst} → ${scans}）——缺陷形态：每条沙箱命令同步重扫整棵授权目录阻塞事件循环，应按 (host, mtime) 缓存`);
	// 目录变更即失效：mtime 显式前移 + 新敏感条目 → 必须重扫且遮蔽新内容。
	const bump = new Date(Date.now() + 60_000);
	fs.utimesSync(grant, bump, bump);
	fs.writeFileSync(path.join(grant, "id_rsa_new"), "y");
	restored = false;
	scans = afterFirst;
	patch();
	const third = build();
	restore();
	assert.ok(scans > afterFirst, "mtime 变化后必须重扫（缓存失效，不得吃旧遮蔽表）");
	assert.ok(third.args.includes(`${sandboxAlias(grant)}/id_rsa_new`), "重扫后新敏感条目应被遮蔽");
});

/* ---------------- R3：动态授权 ---------------- */

test("R3: MountAuthority——once/session TTL、always 持久化、RW 覆盖 RO、黑名单拒、cap 100", (t) => {
	const { state, ext } = fixture(t);
	let now = 1000;
	const access = { chatKey: "bot:u:owner", workspaceRoot: mkdir(state, "workspace") };
	const authority = new MountAuthority({ stateDir: state, config: { ro: [], rw: [], mask: [] }, now: () => now });
	const grantDir = mkdir(ext, "g");
	const rule = authority.grant(grantDir, "ro", { scope: "once", access });
	assert.ok(authority.isGranted(grantDir, access));
	assert.match(rule.sandbox, /^\/ext\//);
	assert.equal(sandboxAlias(grantDir), rule.sandbox, "同 host 恒定别名");
	// once TTL 过期
	now += 10 * 60_000 + 1;
	assert.equal(authority.isGranted(grantDir, access), false, "once 超时失效");
	// session TTL
	authority.grant(grantDir, "ro", { scope: "session", access });
	now += 29 * 60_000;
	assert.ok(authority.isGranted(grantDir, access));
	now += 2 * 60_000;
	assert.equal(authority.isGranted(grantDir, access), false, "session 30min 失效");
	// always 持久化（BRD-006 R6：config.json sandbox.grants），跨实例生效
	authority.grant(grantDir, "rw", { scope: "always" });
	assert.match(fs.readFileSync(path.join(state, "config.json"), "utf8"), /grant/);
	const reloaded = new MountAuthority({ stateDir: state, config: { ro: [], rw: [], mask: [] } });
	assert.ok(reloaded.isGranted(grantDir), "持久授权跨实例");
	assert.equal(reloaded.active().find((r) => r.host === fs.realpathSync(grantDir))?.mode, "rw");
	// RW 覆盖 RO（静态 RO + 动态 RW → rw）
	const host = fs.realpathSync(grantDir);
	const roThenRw = new MountAuthority({
		stateDir: state,
		config: { ro: [{ host, sandbox: "/ext/static", mode: "ro" }], rw: [], mask: [] },
	});
	roThenRw.grant(grantDir, "rw", { scope: "session", access });
	assert.equal(roThenRw.active(access).find((r) => r.host === host)?.mode, "rw", "动态 RW 覆盖静态 RO");
	// 黑名单拒（stateDir 自身）
	assert.throws(() => authority.grant(state, "ro", { scope: "once", access }), /黑名单/);
	// cap 100：持久化列表截断
	for (let i = 0; i < 103; i++) authority.grant(mkdir(ext, `g${i}`), "ro", { scope: "always" });
	const persisted = JSON.parse(fs.readFileSync(path.join(state, "config.json"), "utf8")) as { sandbox?: { grants?: unknown[] } };
	assert.ok((persisted.sandbox?.grants?.length ?? 0) <= 100, "持久授权上限 100");
});

test("R3: request_workspace_mount 工具——已授权短路、黑名单直拒无卡、出卡、null 记会话", async (t) => {
	const { state, ext } = fixture(t);
	const granted = mkdir(ext, "already");
	const access = { chatKey: "bot:u:owner", workspaceRoot: mkdir(state, "workspace") };
	const authority = new MountAuthority({
		stateDir: state,
		config: { ro: [{ host: fs.realpathSync(granted), sandbox: "/ext/already", mode: "ro" }], rw: [], mask: [] },
	});
	const cards: Array<{ host: string; mode: string }> = [];
	let nextNull = false;
	const tool = createRequestWorkspaceMountTool({
		authority,
		stateDir: state,
		access: () => access,
		requestApproval: async (host, mode) => {
			if (nextNull) return null;
			cards.push({ host, mode });
			return "APPROVAL_CARD";
		},
	});
	const execute = tool.execute as unknown as (id: string, params: unknown) => Promise<{ content: { text: string }[] }>;
	// 已授权：短路确认，不出卡
	const grantedReply = await execute("id", { path: granted, mode: "ro" });
	assert.match(grantedReply.content[0].text, /已在授权挂载表/);
	assert.equal(cards.length, 0);
	// 黑名单：直接 REJECTED、不出卡（不可经审批放行）
	const denied = await execute("id", { path: "/etc/shadow", mode: "rw" });
	assert.match(denied.content[0].text, /REJECTED/);
	assert.equal(cards.length, 0);
	// 正常路径：出卡（含 realpath 路径与模式）
	const need = mkdir(ext, "need");
	const cardReply = await execute("id", { path: need, mode: "rw", why: "参考配置" });
	assert.match(cardReply.content[0].text, /APPROVAL_CARD/);
	assert.equal(cards.length, 1);
	assert.equal(cards[0]!.mode, "rw");
	assert.ok(fs.realpathSync(cards[0]!.host).endsWith("need"), "卡上路径为 realpath");
	// null（会话已放行）→ 记会话授权
	nextNull = true;
	const need2 = mkdir(ext, "need2");
	const sessionReply = await execute("id", { path: need2, mode: "ro" });
	assert.match(sessionReply.content[0].text, /会话作用域/);
	assert.ok(authority.isGranted(need2, access));
	// 相对路径拒
	const rel = await execute("id", { path: "relative/path", mode: "ro" });
	assert.match(rel.content[0].text, /REJECTED/);
});

test("R2: mountsForRoot 过滤与 root 嵌套的授权项；沙箱后端 name=sandbox", (t) => {
	const { ext } = fixture(t);
	const root = mkdir(ext, "ws");
	const inside = mkdir(ext, "ws/nested");
	const outside = mkdir(ext, "outside");
	const mounts = [
		{ host: inside, sandbox: "/ext/inside", mode: "ro" as const },
		{ host: outside, sandbox: "/ext/outside", mode: "rw" as const },
	];
	const filtered = mountsForRoot(mounts, root);
	assert.deepEqual(filtered.map((m) => m.host), [outside], "与 root 嵌套的授权不进挂载表");
	const backend = createSandboxCodingBackend(new MountAuthority({ stateDir: ext, config: { ro: [], rw: [], mask: [] } }), { net: true });
	assert.equal(backend.name, "sandbox");
});

test("R6: 平台降级可观测——probeBwrap/statusLine/off 模式", (t) => {
	resetCodingSandboxCache();
	const { state, ext } = fixture(t);
	const probe = probeBwrap();
	if (process.platform === "linux") {
		assert.ok(probe.available || probe.reason.includes("bubblewrap"));
	} else {
		assert.equal(probe.available, false);
		assert.match(probe.reason, /macOS|平台/);
	}
	const config = fakeConfig(state);
	// off 模式：inactive 且原因可见
	config.sandboxMode = "off";
	config.stateDir = state;
	assert.match(sandboxStatusLine(config), /gate-only.*off/);
	resetCodingSandboxCache();
	// auto 模式：非 Linux 降级原因可见（macOS 弃用实测）
	if (process.platform !== "linux") {
		config.sandboxMode = "auto";
		assert.match(sandboxStatusLine(config), /degraded/);
		assert.match(sandboxStatusLine(config), /sandbox-exec|平台/);
	}
	resetCodingSandboxCache();
	void ext;
});

/* ---------------- BRD-013 R5.1/R5.4：试跑探测 + 统一能力报告 ---------------- */

test("R5.1: probeBwrap 试跑通过 → available（注入 run）", () => {
	resetCodingSandboxCache();
	const probe = probeBwrap("linux", {
		exists: () => true,
		run: () => ({ status: 0, stderr: "" }),
		readText: () => "0",
	});
	assert.equal(probe.available, true);
	assert.match(probe.reason, /试跑通过/);
	resetCodingSandboxCache();
});

test("R5.1: bwrap 试跑失败 + AppArmor 限制 userns → 归因 + 修复建议", () => {
	resetCodingSandboxCache();
	const probe = probeBwrap("linux", {
		exists: () => true,
		run: () => ({ status: 1, stderr: "bwrap: setting up uid map: Permission denied" }),
		readText: (p) => p.endsWith("apparmor_restrict_unprivileged_userns") ? "1" : "",
	});
	assert.equal(probe.available, false);
	assert.match(probe.reason, /AppArmor/);
	assert.match(probe.fix ?? "", /apparmor_restrict_unprivileged_userns/);
	resetCodingSandboxCache();
});

test("R5.1: bwrap 试跑失败 + userns_clone=0 → 归因 + sysctl 建议", () => {
	resetCodingSandboxCache();
	const probe = probeBwrap("linux", {
		exists: () => true,
		run: () => ({ status: 1, stderr: "" }),
		readText: (p) => p.endsWith("unprivileged_userns_clone") ? "0" : "",
	});
	assert.equal(probe.available, false);
	assert.match(probe.reason, /unprivileged_userns_clone=0/);
	assert.match(probe.fix ?? "", /unprivileged_userns_clone=1/);
	resetCodingSandboxCache();
});

test("R5.4: sandboxCapabilities——激活 = 文件围栏+进程隔离，net 关 = 网络隔离", (t) => {
	resetCodingSandboxCache();
	const { state } = fixture(t);
	const config = fakeConfig(state);
	if (process.platform === "linux") {
		// Linux CI runner 可能无 bwrap：按探测结果断言（能力报告与探测一致即正确）。
		const caps = sandboxCapabilities(config);
		assert.equal(caps.filesystemView, caps.processIsolation);
		assert.equal(caps.killTree, true);
		resetCodingSandboxCache();
		config.sandboxMode = "off";
		const off = sandboxCapabilities(config);
		assert.equal(off.filesystemView, false);
		assert.match(off.summary, /off/);
	} else {
		const caps = sandboxCapabilities(config);
		assert.equal(caps.filesystemView, false);
		assert.equal(caps.processIsolation, false);
		assert.equal(caps.killTree, true);
		assert.match(caps.summary, /gate-only/);
	}
	resetCodingSandboxCache();
});

test("R5.4: gateOnlyApprovalNote——gate-only 出提示、激活返回 undefined", (t) => {
	resetCodingSandboxCache();
	const { state } = fixture(t);
	const config = fakeConfig(state);
	config.sandboxMode = "off";
	assert.match(gateOnlyApprovalNote(config) ?? "", /无沙箱兜底/);
	resetCodingSandboxCache();
	void state;
});

test("临时挂载绑定原会话和工作区，单次授权只供一次执行", (t) => {
	const { state, ext } = fixture(t);
	const authority = new MountAuthority({ stateDir: state, config: loadSandboxConfig(state) });
	const access = { chatKey: "bot:u:owner", workspaceRoot: mkdir(state, "workspace") };
	const host = mkdir(ext, "reference");
	const rule = authority.grant(host, "ro", { scope: "once", access });
	assert.equal(authority.isGranted(host), false);
	assert.equal(authority.isGranted(host, { ...access, chatKey: "bot:u:other" }), false);
	assert.equal(authority.isGranted(host, { ...access, workspaceRoot: mkdir(state, "other") }), false);
	assert.ok(authority.isGranted(host, access));
	authority.consumeOnce(access, [rule]);
	assert.equal(authority.isGranted(host, access), false);
});

test("缺失沙箱配置仍保留默认遮蔽", (t) => {
	const { state } = fixture(t);
	assert.deepEqual(loadSandboxConfig(state, { sensitivePatterns: [".env"] }).mask, [".env"]);
});

test("强制沙箱在探测失败时拒绝解析执行后端", (t) => {
	const { state } = fixture(t);
	resetCodingSandboxCache();
	t.after(resetCodingSandboxCache);
	probeBwrap("linux", { exists: () => false });
	const config = { ...fakeConfig(state), sandboxMode: "on" } as const;
	assert.throws(() => resolveEffectiveCodingBackend(config), /强制沙箱不可用/);
	assert.match(sandboxStatusLine(config), /执行已阻止/);
});
