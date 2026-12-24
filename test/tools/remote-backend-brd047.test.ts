/**
 * BRD-047 tools/ 安全收紧组回归（F23/F24）：tools/remote-backend.ts。
 * - F23：authorizedDir 未转义直插远端单引号 bash 串——目录含空格/单引号即断引号（跑错目录）
 *   或注入额外命令；修复后目录统一 shlex 单引号转义（本地 bash 模拟远端 login shell 解析
 *   做功能级验证，不耦合具体转义字面）。
 * - F24：RemoteWorkspaceTransport 接受绝对 remotePath 未收口（可读写远端任意路径）且路径
 *   直插双引号上下文（`"`/`$`/反引号可逃逸）；修复后 containsPath(authorizedDir) 强制收口
 *   + shlex 单引号转义。
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { test, type TestContext } from "node:test";
import { createSshRemoteBackend, remoteCommand, type RemoteConfig } from "../../tools/remote-backend.ts";

const runBash = promisify(execFile);

function baseConfig(authorizedDir: string): RemoteConfig {
	return { host: "host.example", port: 22, user: "ops", identityFileEnv: "", authorizedDir, connectTimeoutMs: 10_000, idleTtlMs: 900_000 };
}

/**
 * 经本地 bash 模拟远端 login shell 解析执行：远端命令串以 argv 直达远端用户 shell，
 * 语义与 `bash -c <整串>` 同构。timeout 前缀为模板固定字面量（macOS 未必内置 timeout），
 * 模拟时剥去——只验证 login shell 对命令串本体的解析行为。
 */
async function loginShellParse(wrapped: string): Promise<{ code: number | null; stdout: string; stderr: string }> {
	const stripped = wrapped.replace(/^timeout \d+ /, "");
	try {
		const { stdout } = await runBash("bash", ["-c", stripped], { timeout: 10_000, windowsHide: true });
		return { code: 0, stdout, stderr: "" };
	} catch (err) {
		const e = err as { code?: number | null; stdout?: string; stderr?: string };
		return { code: e.code ?? 1, stdout: e.stdout ?? "", stderr: e.stderr ?? "" };
	}
}

test("F23 RED：authorizedDir 含空格/单引号时 cd 目标保真（目录统一 shlex 转义）", async (t: TestContext) => {
	const base = mkdtempSync(path.join(tmpdir(), "mpb-remote-f23-"));
	t.after(() => rmSync(base, { recursive: true, force: true }));
	const dir = path.join(base, "my dir'x"); // 空格 + 单引号——旧实现断引号：cd 断词跑错目录甚至语法错误
	mkdirSync(dir, { recursive: true });
	const wrapped = remoteCommand(baseConfig(dir), "pwd", 6000);
	const res = await loginShellParse(wrapped);
	assert.equal(res.code, 0, `远端命令应成功执行（旧实现 cd 断引号失败）：exit=${res.code} stderr=${res.stderr.slice(0, 200)}`);
	assert.equal(res.stdout.trim(), dir, "cd 目标应为完整授权目录（空格与单引号保真，不跑错目录）");
});

test("F23 RED：authorizedDir 携带 shell 元字符不得注入额外命令", async (t: TestContext) => {
	const base = mkdtempSync(path.join(tmpdir(), "mpb-remote-f23-inject-"));
	t.after(() => rmSync(base, { recursive: true, force: true }));
	const bomb = path.join(base, "bomb");
	// 目录文本携带 `; touch bomb #`——旧实现单引号上下文被打断 → 注入命令真实执行。
	const evilDir = `${path.join(base, "evil")}' ; touch ${bomb} #`;
	const wrapped = remoteCommand(baseConfig(evilDir), "echo hi", 6000);
	await loginShellParse(wrapped);
	assert.ok(!fs.existsSync(bomb), "目录名中的元字符不得逃逸为额外命令（旧实现注入成功创建 bomb）");
});

/* ---------------- F24：transport 路径收口与转义 ---------------- */

/** 捕获远端命令串的桩 runner（恒成功，供断言检查产生的远端命令形态）。 */
function capturingBackend(config: RemoteConfig): { transport: ReturnType<ReturnType<typeof createSshRemoteBackend>["transport"]>; calls: string[] } {
	const calls: string[] = [];
	const backend = createSshRemoteBackend({
		config,
		runner: async (argv) => {
			calls.push(argv.at(-1) ?? "");
			return { code: 0, stdout: "content", stderr: "" };
		},
	});
	return { transport: backend.transport(), calls };
}

test("F24 RED：transport 越界路径拒绝（绝对路径与 .. 穿越收口到授权目录）", async () => {
	const { transport, calls } = capturingBackend(baseConfig("/srv/ws"));
	await assert.rejects(transport.readFile("/etc/passwd"), /越出授权目录/, "绝对路径越界读拒绝");
	await assert.rejects(transport.writeFile("/etc/evil.txt", Buffer.from("x")), /越出授权目录/, "绝对路径越界写拒绝");
	await assert.rejects(transport.list("/etc"), /越出授权目录/, "绝对路径越界列举拒绝");
	await assert.rejects(transport.stat("/etc/passwd"), /越出授权目录/, "绝对路径越界 stat 拒绝");
	await assert.rejects(transport.readFile("../../etc/passwd"), /越出授权目录/, ".. 穿越拒绝");
	await assert.rejects(transport.readFile("a/../../evil"), /越出授权目录/, "相对段穿越拒绝");
	assert.equal(calls.length, 0, "越界路径绝不产生远端调用");
});

test("F24 正反两路：授权目录内相对/绝对路径不误拒（放行面不扩大）", async () => {
	const { transport, calls } = capturingBackend(baseConfig("/srv/ws"));
	await transport.readFile("rel.txt"); // 相对路径 → 解析到授权目录
	await transport.readFile("/srv/ws/sub/a.txt"); // 授权目录内绝对路径 → 允许
	await transport.writeFile("/srv/ws/new.txt", Buffer.from("x"));
	await transport.list(""); // 空路径 → 授权目录本身
	await transport.stat("rel.txt");
	assert.ok(calls.some((c) => c.includes("/srv/ws/rel.txt")), "相对路径解析到授权目录");
	assert.ok(calls.some((c) => c.startsWith("cat ") && c.includes("/srv/ws/sub/a.txt")), "授权目录内绝对路径不误拒");
	assert.ok(calls.some((c) => c.startsWith("tee ") && c.includes("/srv/ws/new.txt")), "写入路径解析到授权目录");
	assert.ok(calls.some((c) => c.startsWith("find ") && c.includes("/srv/ws")), "空路径按授权目录本身展开");
});

test("F24 RED：路径含 shell 元字符经 shlex 转义（双引号上下文注入面收口）", async () => {
	const { transport, calls } = capturingBackend(baseConfig("/srv/ws"));
	await transport.writeFile('dir"/etc/boom.txt', Buffer.from("x"));
	await transport.readFile("a$b.txt");
	const tee = calls.find((c) => c.startsWith("tee ")) ?? "";
	const cat = calls.find((c) => c.startsWith("cat ")) ?? "";
	assert.ok(tee.startsWith("tee '"), `tee 目标须单引号包裹（旧实现双引号可被 " 逃逸）：${tee}`);
	assert.ok(tee.includes(`'/srv/ws/dir"/etc/boom.txt'`), "双引号元字符原样封在单引号内");
	assert.ok(cat.startsWith("cat '"), `cat 目标须单引号包裹：${cat}`);
	assert.ok(cat.includes(`'/srv/ws/a$b.txt'`), "$ 不展开（单引号封死）");
});
