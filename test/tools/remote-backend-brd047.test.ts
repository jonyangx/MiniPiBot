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
