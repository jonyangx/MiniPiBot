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
