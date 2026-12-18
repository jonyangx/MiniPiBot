import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { resolveDefaultRepoDir } from "../../src/config/config.ts";

test("resolveDefaultRepoDir：cwd 在仓库子目录时上溯到 .git 根；无仓库回落 cwd；env 显式值由调用方优先", () => {
	const base = fs.mkdtempSync(path.join(os.tmpdir(), "mpb-repodir-"));
	try {
		// 仓库根带 .git（目录形态），cwd 在两层子目录 → 上溯命中仓库根
		const repo = path.join(base, "repo");
		const sub = path.join(repo, "src", "cli");
		fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
		fs.mkdirSync(sub, { recursive: true });
		assert.equal(resolveDefaultRepoDir(sub), path.resolve(repo));

		// .git 文件形态（worktree/submodule）同样命中
		const wt = path.join(base, "wt");
		const wtSub = path.join(wt, "scripts");
		fs.mkdirSync(wtSub, { recursive: true });
		fs.writeFileSync(path.join(wt, ".git"), "gitdir: /elsewhere\n");
		assert.equal(resolveDefaultRepoDir(wtSub), path.resolve(wt));

		// 无仓库 → 回落 cwd 原样（既有错误指引不变：可用 MINIPIBOT_REPO_DIR 指定）
		const plain = path.join(base, "no-repo", "deep");
		fs.mkdirSync(plain, { recursive: true });
		assert.equal(resolveDefaultRepoDir(plain), path.resolve(plain));
	} finally {
		fs.rmSync(base, { recursive: true, force: true });
	}
});
