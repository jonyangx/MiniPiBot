/**
 * BRD-047 scripts/ 守卫组回归：install-macos.sh / install-windows.ps1 行为测试（stub PATH 实跑）。
 *
 * F3：install-macos.sh 的 Node 就绪判定只查 major ≥22——22.0–22.18 缺 22.19+ 修复
 * （<22.6 无 `--experimental-strip-types`）仍被误判就绪；package.json engines 为
 * >=22.19.0，install-pi.sh:50-53 与 install-windows.ps1:41-50 均校验 major.minor。
 * 修复契约：对齐 install-pi.sh 口径 `major > 22 || (major === 22 && minor >= 19)`，
 * 字段化数值比较（不依赖 sort -V，macOS BSD sort 无 -V）。
 *
 * 测试形态（照 BRD-046 F1 先例：stub 环境实跑脚本，不 mock 命令本身）：
 * stub PATH 提供 node/git/npm/sw_vers 桩（node 桩模拟脚本新旧两代用过的
 * `node -p 'process.versions.node.split(".")[0]'` 与 `node -p 'process.versions.node'`
 * 两类表达式的真实求值形态，版本号经 MINIPIBOT_STUB_NODE_VERSION 注入），brew 故意
 * 不在 PATH（brew install 会触网），部署目录预置 .git 走「更新既有仓库」路径全程无网络。
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { isWindows, skipUnless } from "../helpers.ts";

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const INSTALL_MACOS = path.join(PROJECT_ROOT, "scripts", "install-macos.sh");

/**
 * bash 解析探测：Apple 自带 /bin/bash 3.2.57 在 `set -u` 下把 `$DIR（fetch…` 的
 * 「标识符 + 多字节字符邻接」解析为含多字节字节的变量名（unbound variable），脚本
 * 目标环境（macOS 14+ 开发机）经 Homebrew 提供 bash 5.x；Linux /bin/bash ≥4 无此问题。
 * 探测取首个 major ≥4 的 bash——这是既有范围外的环境性发现（详见 BRD-047 组3 报告），
 * 本文件测试不依赖它，仅以可用的现代 bash 实跑锁定 F3/F4 契约。
 */
function probeBash(): string {
	const candidates = ["/opt/homebrew/bin/bash", "/usr/local/bin/bash", "/usr/bin/bash", "/bin/bash"];
	for (const candidate of candidates) {
		try {
			const res = spawnSync(candidate, ["-c", "echo $BASH_VERSION"], { encoding: "utf8" });
			const major = Number((res.stdout ?? "").trim().split(".")[0]);
			if (Number.isFinite(major) && major >= 4) return candidate;
		} catch { /* 探测下一个候选 */ }
	}
	return "";
}

const BASH = probeBash();
const canRun = !isWindows && BASH !== "";

function writeStub(dir: string, name: string, body: string): void {
	const file = path.join(dir, name);
	writeFileSync(file, body);
	chmodSync(file, 0o755);
}

/** 组装 stub PATH 环境：scripts 桩 + 预置 .git 的部署目录（无网络、无 brew）。 */
function makeInstallEnv(t: TestContext, opts: { nodeVersion: string; dirtyTree?: boolean }) {
	const stubBin = mkdtempSync(path.join(tmpdir(), "mpb-install-stub-"));
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-install-dir-"));
	t.after(() => {
		rmSync(stubBin, { recursive: true, force: true });
		rmSync(dir, { recursive: true, force: true });
	});

	// node 桩：模拟脚本用过的两类 -p 表达式求值 + --version（表达式值语义，不耦合实现分支）。
	writeStub(stubBin, "node", [
		"#!/bin/sh",
		'if [ "$1" = "-p" ]; then',
		'  case "$2" in',
		'    *\'split(".")[0]\'*) printf \'%s\\n\' "${MINIPIBOT_STUB_NODE_VERSION%%.*}" ;;',
		'    *) printf \'%s\\n\' "$MINIPIBOT_STUB_NODE_VERSION" ;;',
		"  esac",
		"  exit 0",
		"fi",
		'if [ "$1" = "--version" ]; then printf "v%s\\n" "$MINIPIBOT_STUB_NODE_VERSION"; exit 0; fi',
		"exit 0",
		"",
	].join("\n"));
	writeStub(stubBin, "git", [
		"#!/bin/sh",
		`printf 'git %s\\n' "$*" >> "\${MINIPIBOT_STUB_GIT_LOG:-/dev/null}"`,
		'case " $* " in',
		'  *" status --porcelain "*)',
		'    if [ -n "${MINIPIBOT_STUB_DIRTY:-}" ]; then printf " M dirty-file.txt\\n"; fi',
		"    exit 0 ;;",
		"  *) exit 0 ;;",
		"esac",
		"",
	].join("\n"));
	writeStub(stubBin, "npm", "#!/bin/sh\nexit 0\n");
	writeStub(stubBin, "sw_vers", "#!/bin/sh\necho \"14.5.0\"\n");
	if (opts.dirtyTree) writeFileSync(path.join(dir, "dirty-marker"), "1\n");
	mkdirSync(path.join(dir, ".git"), { recursive: true });

	const stubPath = `${stubBin}${path.delimiter}/usr/bin:/bin`;
	const run = () => spawnSync(BASH, [INSTALL_MACOS, "--dir", dir], {
		cwd: PROJECT_ROOT,
		encoding: "utf8",
		timeout: 60_000,
		env: {
			...process.env,
			PATH: stubPath,
			MINIPIBOT_STUB_NODE_VERSION: opts.nodeVersion,
			MINIPIBOT_STUB_DIRTY: opts.dirtyTree ? "1" : "",
			MINIPIBOT_STUB_GIT_LOG: path.join(stubBin, "git-calls.log"),
		},
	});
	const gitLog = () => {
		try {
			return readFileSync(path.join(stubBin, "git-calls.log"), "utf8");
		} catch {
			return "";
		}
	};
	return { run, gitLog };
}

test("F3：Node 22.5.0（缺 22.19+ 修复）→ 拒绝就绪并退出 1（不再只查 major 误判）", {
	...skipUnless(canRun, "需要 bash >= 4 实跑 install-macos.sh（Apple /bin/bash 3.2 对多字节邻接解析有缺陷）"),
}, (t) => {
	const { run } = makeInstallEnv(t, { nodeVersion: "22.5.0" });
	const res = run();
	assert.equal(res.status, 1, `22.5.0 应拒绝就绪（缺陷形态：只查 major ≥22 即放行）。stdout: ${res.stdout}`);
	assert.match(res.stderr, /22\.19/, `报错应明确 22.19 门槛，stderr: ${res.stderr}`);
});

test("F3：Node 22.18.9（边界下沿）→ 拒绝就绪并退出 1", {
	...skipUnless(canRun, "需要 bash >= 4 实跑 install-macos.sh（Apple /bin/bash 3.2 对多字节邻接解析有缺陷）"),
}, (t) => {
	const { run } = makeInstallEnv(t, { nodeVersion: "22.18.9" });
	const res = run();
	assert.equal(res.status, 1, `22.18.9 应拒绝就绪。stdout: ${res.stdout}`);
	assert.match(res.stderr, /22\.19/, `报错应明确 22.19 门槛，stderr: ${res.stderr}`);
});

test("F3：Node 22.19.0（边界上沿）→ 判定就绪，脚本跑通（放行面不扩大）", {
	...skipUnless(canRun, "需要 bash >= 4 实跑 install-macos.sh（Apple /bin/bash 3.2 对多字节邻接解析有缺陷）"),
}, (t) => {
	const { run } = makeInstallEnv(t, { nodeVersion: "22.19.0" });
	const res = run();
	assert.equal(res.status, 0, `22.19.0 应判定就绪。stderr: ${res.stderr}`);
	assert.ok(res.stdout.includes("Node 已就绪: v22.19.0"), `应输出就绪行，stdout: ${res.stdout}`);
});

test("F3：Node 23.9.4（major > 22）→ 判定就绪，脚本跑通", {
	...skipUnless(canRun, "需要 bash >= 4 实跑 install-macos.sh（Apple /bin/bash 3.2 对多字节邻接解析有缺陷）"),
}, (t) => {
	const { run } = makeInstallEnv(t, { nodeVersion: "23.9.4" });
	const res = run();
	assert.equal(res.status, 0, `23.9.4 应判定就绪。stderr: ${res.stderr}`);
	assert.ok(res.stdout.includes("Node 已就绪: v23.9.4"), `应输出就绪行，stdout: ${res.stdout}`);
});
