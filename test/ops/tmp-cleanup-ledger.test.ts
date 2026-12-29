/**
 * BRD-018 F3 一致性守卫：静态扫描 src/ 与 tools/ 中 stateDir/tmp 顶层子目录字面量，
 * 断言全部登记在 §3 生命周期总账（漏登 → 测试红，防新增生产者被整树误删）；并钉死：
 * - 总账 ✅（受保护）项 ⊆ STRUCTURAL_ROOTS；
 * - ❌ 项（spillover flat 文件 / jobs 根级逐文件写）刻意不入 STRUCTURAL_ROOTS（D5 与 F3 补登语义）。
 *
 * 已知边界：扫描按「tmpDir 变量 / "tmp" 字面量段 / stateDir 行内 /tmp/」三种代码形态识别；
 * 双向 pin（捕获集 == 总账）保证任何一侧漂移都会红——新增生产者换别的命名形态时
 * 先补总账登记，再按测试提示扩充扫描模式。
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { STRUCTURAL_ROOTS } from "../../src/ops/tmp-cleanup.ts";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

/** BRD-018 §3 生命周期总账（含 F3 发现补登的 npm-cache / checkpoints / jobs）。 */
const LEDGER = new Set([
	"wecom-attachments", // src/channel/attachments.ts AttachmentInbox（✅ 活跃子任务语义）
	"spillover", // src/infra/spillover.ts 工具结果溢出（❌ flat 文件）
	"tool-results", // src/infra/tool-results.ts（✅）
	"approval-undo", // src/chat/approval-undo.ts（✅）
	"media", // tools/media.ts 生图产物（✅）
	"coding", // src/infra/workspaces.ts 编码工作区暂存（✅）
	"scripts", // tools/script-shell.ts 审批脚本（✅）
	"npm-cache", // src/ops/ops.ts /update npm 缓存（✅ F3 补登——根 mtime 陈旧砸中在途 update）
	"checkpoints", // tools/workspace-state.ts 工作区检查点（✅ F3 补登——根 mtime 陈旧误删活跃检查点）
	"jobs", // tools/job-process.ts job 输出产物（❌ 每次运行新建顶层文件，根 mtime 恒新鲜）
	"self-repair", // src/chat/self-repair/repair.ts worktree 隔离目录（✅ 在途自修 worktree 不可整树删）
	"reviews", // src/chat/code-review.ts 评审回执落盘（❌ flat 文件，BRD-026）
	"verify", // src/chat/project-verify-evidence.ts 验证回执（❌ flat 文件，可重新生成）
	"trash", // src/infra/trash.ts 删除暂存容器（✅ 001-trash-mechanism BR-014：条目过期由 trash 保留期清扫，不依赖 mtime 语义）
	"lock-stage", // acquireDirectoryLock stageDir 收敛点（src/config/runtime-config.ts / src/ops/pi-runtime.ts）——暂存毫秒级存在，崩溃残留靠保留期回收（✅ 结构化：parent mtime 更新与 mkdtemp 之间存在窗口，宁可漏保护不可误删）
	"root-swept", // src/ops/tmp-cleanup.ts sweepRootScatter 散落产物收敛落点（❌ 批次目录整体可清，收敛产物保留原 mtime 过期即删）
	"skill-install-", // src/chat/skill-install.ts mkdtemp 前缀——tmp 顶层一次性暂存目录（❌ 安装完成/失败即清，崩溃残留靠保留期回收）
	"swarm-agent", // src/ops/swarm-agent.ts BRD-053 agent-session 草稿 cwd（❌ 每任务一次性目录 finally 即删，崩溃残留靠保留期回收）
]);

/** 总账中 ✅ 结构化容器（活跃子项语义）。 */
const STRUCTURAL_LEDGER = new Set(["wecom-attachments", "tool-results", "approval-undo", "media", "coding", "scripts", "npm-cache", "checkpoints", "self-repair", "trash", "lock-stage"]);

function* walkTs(dir: string): Generator<string> {
	for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
		const p = path.join(dir, e.name);
		if (e.isDirectory()) yield* walkTs(p);
		else if (e.name.endsWith(".ts")) yield p;
	}
}

/** 剥行注释（URL 里的 // 在注释剥离后不再产生 /tmp/ 假阳性来源——字符串内 URL 行需同时命中 stateDir/tmpDir 才计入）。 */
function stripLineComment(line: string): string {
	return line.replace(/\/\/.*$/, "");
}

function collectTmpDirLiterals(): { captured: Set<string>; locations: Map<string, string> } {
	const captured = new Set<string>();
	const locations = new Map<string, string>();
	const record = (name: string, where: string) => {
		if (!captured.has(name)) {
			captured.add(name);
			locations.set(name, where);
		}
	};
	for (const root of ["src", "tools"]) {
		for (const file of walkTs(path.join(repoRoot, root))) {
			const rel = path.relative(repoRoot, file);
			const lines = fs.readFileSync(file, "utf8").split("\n");
			for (let i = 0; i < lines.length; i++) {
				const line = stripLineComment(lines[i] ?? "");
				// P1：path.join(<…tmpDir…>, "X")——tmpDir 形态变量后的第一个字面量
				for (const m of line.matchAll(/path\.join\(\s*[^,()]*tmpDir[^,()]*,\s*"([A-Za-z0-9_-]+)"/g)) {
					record(m[1]!, `${rel}:${i + 1}`);
				}
				// P2：path.join(…, "tmp", "X")——"tmp" 字面量段必须落在 path.join 调用内（排除 config 分层取值 `"tmp", "字段"` 形态）
				for (const m of line.matchAll(/path\.join\([^()]*"tmp",\s*"([A-Za-z0-9_-]+)"/g)) {
					record(m[1]!, `${rel}:${i + 1}`);
				}
				// P3：字符串拼接 "<…>/tmp/X"（限行内出现 stateDir/tmpDir——排除 os.tmpdir 与无关 URL）
				if (/stateDir|tmpDir/.test(line)) {
					for (const m of line.matchAll(/\/tmp\/([A-Za-z0-9_-]+)/g)) {
						record(m[1]!, `${rel}:${i + 1}`);
					}
				}
			}
		}
	}
	return { captured, locations };
}

test("BRD-018 F3：tmp 顶层子目录生产者全部登记在 §3 总账，且与总账双向一致", () => {
	const { captured, locations } = collectTmpDirLiterals();
	const unknown = [...captured].filter((name) => !LEDGER.has(name)).sort();
	assert.deepEqual(
		unknown,
		[],
		`未登记的 tmp 子目录字面量（补登 docs/brd/018-tmp-cleanup.md §3 并评估是否需要 STRUCTURAL_ROOTS）：${unknown.map((n) => `${n} @ ${locations.get(n)}`).join(", ")}`,
	);
	assert.deepEqual(
		[...captured].sort(),
		[...LEDGER].sort(),
		"代码捕获与 §3 总账不一致（总账虚增条目 = 文档漂移；新生产者扫描不到 = 扫描形态需扩充）",
	);
});

test("BRD-018 F3：总账 ✅ 项 ⊆ STRUCTURAL_ROOTS；❌ 项（spillover/jobs）不入", () => {
	for (const name of STRUCTURAL_LEDGER) {
		assert.ok(STRUCTURAL_ROOTS.has(name), `总账 ✅ 项 ${name} 未进 STRUCTURAL_ROOTS——整树误删风险`);
	}
	assert.equal(STRUCTURAL_ROOTS.has("spillover"), false, "D5：spillover 是 flat 文件，不入 STRUCTURAL_ROOTS（整树删与逐项删等价且更快）");
	assert.equal(STRUCTURAL_ROOTS.has("jobs"), false, "jobs/ 每次运行新建顶层文件（根 mtime 恒新鲜），无需结构化保护");
});
