import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * BRD-013 R1/R9 守卫：`process.platform` 只允许出现在 src/infra/platform.ts（平台抽象层
 * 唯一来源）。test/ 不在扫描范围（测试允许平台感知）。新增直接引用会让本测试失败——
 * 请改用平台层 API（platformId()/isPosix()/参数化 platform 注入）。
 */

const ALLOWED = new Set(["src/infra/platform.ts"]);

function collectTsFiles(root: string, out: string[]): void {
	for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
		const full = path.join(root, entry.name);
		if (entry.isDirectory()) collectTsFiles(full, out);
		else if (entry.isFile() && entry.name.endsWith(".ts")) out.push(full);
	}
}

test("src/ + tools/ 白名单外零 process.platform 直接引用", () => {
	const repoRoot = path.dirname(fileURLToPath(import.meta.url)); // test/infra → test/
	const root = path.resolve(repoRoot, "../..");
	const offenders: string[] = [];
	for (const dir of ["src", "tools"]) {
		const files: string[] = [];
		collectTsFiles(path.join(root, dir), files);
		for (const file of files) {
			const rel = path.relative(root, file).split(path.sep).join("/");
			if (ALLOWED.has(rel)) continue;
			const lines = fs.readFileSync(file, "utf8").split("\n");
			for (let i = 0; i < lines.length; i++) {
				if (/process\.platform/.test(lines[i]!)) offenders.push(`${rel}:${i + 1}`);
			}
		}
	}
	assert.deepEqual(offenders, []);
});

/**
 * BRD-032 R6 守卫（捕获真实历史缺陷 tools/job-process.ts:304 硬编码 "/bin/bash"）：
 * 业务代码不得在显式 POSIX/Linux-guest 白名单之外直接硬编码 "/bin/bash" 或 "/bin/sh"，
 * 须改用 src/infra/platform.ts 的 defaultShell() 或平台分派原语。
 */
const POSIX_SHELL_ALLOWED = new Set([
	"src/infra/platform.ts", // 平台抽象层唯一来源
	"src/ops/service.ts", // POSIX-only restart.sh / boot-guard.sh 分支（win32 走 powershell / boot-guard.mjs）
	"tools/coding-backend.ts", // WSL Linux guest 内固定 /bin/bash
	"tools/coding-sandbox.ts", // Linux bwrap 容器内固定 /bin/bash
]);

test("src/ + tools/ 白名单外零硬编码 /bin/bash 或 /bin/sh（BRD-032 R6）", () => {
	const repoRoot = path.dirname(fileURLToPath(import.meta.url));
	const root = path.resolve(repoRoot, "../..");
	const offenders: string[] = [];
	for (const dir of ["src", "tools"]) {
		const files: string[] = [];
		collectTsFiles(path.join(root, dir), files);
		for (const file of files) {
			const rel = path.relative(root, file).split(path.sep).join("/");
			if (POSIX_SHELL_ALLOWED.has(rel)) continue;
			const lines = fs.readFileSync(file, "utf8").split("\n");
			for (let i = 0; i < lines.length; i++) {
				const line = lines[i]!;
				if (/^\s*(\/\/|\*)/.test(line)) continue;
				if (/["']\/bin\/(?:ba)?sh["']/.test(line)) offenders.push(`${rel}:${i + 1}`);
			}
		}
	}
	assert.deepEqual(offenders, []);
});
