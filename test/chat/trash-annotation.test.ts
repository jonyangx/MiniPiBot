// 001-trash-mechanism Stage 3 RED：审批拦截（T010/T011）+ 卡面标注（T012/T013）+ 审批链回归（T014）。
// 用例锚：TC-D002-0002/0003（执行拦截）、TC-D002-0013（标注与执行一致性）、TC-D002-0014（审批链回归）。
// 判定单点：tools/risk.ts captureVerdict / parseLiteralDeletionTargets（标注与拦截同源，TC-0013
// 「绝不出现标了可恢复却物理删」一致性不变量）。
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { ApprovalGate } from "../../src/chat/approval.ts";
import { ApprovalUndoStore } from "../../src/chat/approval-undo.ts";
import { assessRisk, captureVerdict, impactPreview, parseCommandSegments, requiresIndividualApproval } from "../../tools/risk.ts";
import type { ApprovalGateOptions } from "../../src/chat/approval-cards.ts";

const meta = { chatKey: "bot:u:admin", fromUserid: "admin", isGroup: false };

/** fixture 必须落在 homedir 下：os.tmpdir()（/var/folders）命中受保护前缀 /var（darwin /private/var 变体）。 */
function tmpRoot(label: string): string {
	return fs.mkdtempSync(path.join(os.homedir(), `mpb-trash-appr-${label}-`));
}

/** trash 门禁上下文（ApprovalGateOptions.trash 形态 = TrashCtx；GREEN 后由类型承载）。 */
function trashOn(stateDir: string, roots: string[], over: { retentionDays?: number } = {}) {
	return {
		trash: {
			stateDir,
			config: { enabled: true, retentionDays: over.retentionDays ?? 7, maxTotalMiB: 0, roots },
		},
	};
}

function entryIds(stateDir: string): string[] {
	const root = path.join(stateDir, "tmp", "trash");
	return fs.existsSync(root) ? fs.readdirSync(root) : [];
}

function readManifest(stateDir: string, id: string): { targets: Array<{ originalPath: string; kind: string }> } {
	return JSON.parse(fs.readFileSync(path.join(stateDir, "tmp", "trash", id, "manifest.json"), "utf8"));
}

/** 隔离环境构建：stateDir + workspace 各一个 tmp；roots = [ws]；可注入 trash 覆盖。 */
function buildEnv(t: { after: (fn: () => void) => void }) {
	const stateDir = tmpRoot("state");
	const ws = tmpRoot("ws");
	t.after(() => {
		fs.rmSync(stateDir, { recursive: true, force: true });
		fs.rmSync(ws, { recursive: true, force: true });
	});
	return { stateDir, ws };
}

interface GateOverrides {
	execute?: (command: string) => Promise<string>;
	executeCoding?: (command: string, snapshot: unknown, signal?: AbortSignal, chatKey?: string) => Promise<string>;
	trash?: ReturnType<typeof trashOn>["trash"];
	undo?: ApprovalUndoStore;
	resolveWorkspaceRoot?: (chatKey: string) => string | undefined;
}

function makeGate(stateDir: string, over: GateOverrides = {}): ApprovalGate {
	const options = {
		stateDir,
		isAllowed: () => true,
		execute: over.execute ?? (async (c: string) => `ran:${c}`),
		executeCoding: over.executeCoding,
		undo: over.undo,
		resolveWorkspaceRoot: over.resolveWorkspaceRoot,
		trash: over.trash,
	} as ApprovalGateOptions;
	return new ApprovalGate(options);
}

/* ------------------------------------------------------------------ */
/* T010/T011 前置：parseLiteralDeletionTargets（tools/risk.ts 判定单点） */
/* ------------------------------------------------------------------ */

test("T010 parseLiteralDeletionTargets 导出存在", async (t) => {
	const mod = await import("../../tools/risk.ts");
	assert.equal(
		typeof (mod as { parseLiteralDeletionTargets?: unknown }).parseLiteralDeletionTargets,
		"function",
		"risk.ts 必须导出 parseLiteralDeletionTargets（标注与拦截共用的字面删除解析单点）",
	);
});

test("T010 字面删除形态：rm/rmdir/unlink 短 flag 操作数收集为绝对路径", async (t) => {
	const parse = (await import("../../tools/risk.ts") as unknown as {
		parseLiteralDeletionTargets: (command: string, cwd: string) => string[] | undefined;
	}).parseLiteralDeletionTargets;
	const ws = tmpRoot("parse");
	t.after(() => fs.rmSync(ws, { recursive: true, force: true }));
	assert.deepEqual(parse("rm a.txt b.txt", ws), [path.join(ws, "a.txt"), path.join(ws, "b.txt")]);
	assert.deepEqual(parse("rm -rf build", ws), [path.join(ws, "build")]);
	assert.deepEqual(parse("rm -- -odd.txt", ws), [path.join(ws, "-odd.txt")]);
	assert.deepEqual(parse("rmdir empty", ws), [path.join(ws, "empty")]);
	assert.deepEqual(parse("unlink f", ws), [path.join(ws, "f")]);
	// 绝对路径原样保留（相对 cwd 已归一）
	assert.deepEqual(parse("rm /etc/hosts", ws), ["/etc/hosts"]);
});

test("T010 非字面/非删除形态一律 undefined（fail-closed：现状执行不入桶）", async (t) => {
	const parse = (await import("../../tools/risk.ts") as unknown as {
		parseLiteralDeletionTargets: (command: string, cwd: string) => string[] | undefined;
	}).parseLiteralDeletionTargets;
	const ws = tmpRoot("parse2");
	t.after(() => fs.rmSync(ws, { recursive: true, force: true }));
	// 复杂表达式（管道/逻辑/替换/引号/分号/换行）
	for (const command of [
		"rm a && rm b", "rm a | wc -l", "rm $(pwd)/a", 'rm "a b"', "rm a; rm b", "rm a\nrm b",
		"rm `echo a`", "rm a > /dev/null", "rm a 2>&1", "rm $(ls)",
	]) {
		assert.equal(parse(command, ws), undefined, `复杂形态应拒绝：${command}`);
	}
	// 非白名单程序：mv/cp 不属删除类；shred/truncate 是内容破坏非移除（detail §3.3 不拦截）
	for (const command of ["mv a b", "cp a b", "shred a.txt", "truncate -s 0 a.txt", "ls a.txt"]) {
		assert.equal(parse(command, ws), undefined, `非拦截程序应拒绝：${command}`);
	}
	// 未知 flag 形态与空操作数
	for (const command of ["rm --force a", "rm -z a", "rm", "rm -rf", "FOO=1 rm a"]) {
		assert.equal(parse(command, ws), undefined, `未知形态应拒绝：${command}`);
	}
});

/* ------------------------------------------------------------------ */
/* T012：卡面标注（trashImpactAnnotation 纯函数 + impactPreview 装配）  */
/* ------------------------------------------------------------------ */

test("T012 trashImpactAnnotation 导出存在（标注与拦截同源单点）", async (t) => {
	const mod = await import("../../tools/risk.ts");
	assert.equal(
		typeof (mod as { trashImpactAnnotation?: unknown }).trashImpactAnnotation,
		"function",
		"risk.ts 必须导出 trashImpactAnnotation（TC-0013 标注一致性纯函数）",
	);
});

test("T012 标注三态：界内 ♻ / 混合与界外 ⚠ 不可恢复 / 解析失败 fail-closed ⚠", async (t) => {
	const risk = await import("../../tools/risk.ts");
	const { stateDir, ws } = buildEnv(t);
	fs.writeFileSync(path.join(ws, "a.txt"), "A");
	fs.writeFileSync(path.join(ws, "b.txt"), "BB");
	fs.writeFileSync(path.join(stateDir, "out.txt"), "O");
	const trashVerdict = (p: string) => captureVerdict(p, { roots: [ws], enabled: true, stateDir });
	const annotate = (risk as {
		trashImpactAnnotation: (command: string, cwd: string, deps: unknown) => string | undefined;
	}).trashImpactAnnotation;
	const deps = { trashVerdict, trashRetentionDays: 7 };

	// 界内全部 recoverable → ♻ 可恢复 + 保留 N 天
	assert.match(annotate("rm a.txt b.txt", ws, deps) ?? "", /♻ 可恢复：trash 保留 7 天/);
	// 混合（界内 + 界外）→ 最保守：含不可恢复成分（物理删除）
	assert.match(annotate(`rm a.txt ${path.join(stateDir, "out.txt")}`, ws, deps) ?? "", /⚠ 含不可恢复成分（物理删除）/);
	// 纯界外 → 不可恢复
	assert.match(annotate(`rm ${path.join(stateDir, "out.txt")}`, ws, deps) ?? "", /⚠ 含不可恢复成分（物理删除）/);
	// 复杂形态（解析失败）→ fail-closed 不可恢复（TC-0013：绝不标可恢复）
	assert.match(annotate("rm a.txt && rm b.txt", ws, deps) ?? "", /⚠ 含不可恢复成分（物理删除）/);
	// 非拦截程序（shred 内容破坏）→ 不可恢复（TC-0013：不可恢复标注且现状执行）
	assert.match(annotate("shred a.txt", ws, deps) ?? "", /⚠ 含不可恢复成分（物理删除）/);
	// verdict 计算异常 → fail-closed 不可恢复（宁可错报不可恢复）
	assert.match(
		annotate("rm a.txt", ws, { trashVerdict: () => { throw new Error("boom"); } }) ?? "",
		/⚠ 含不可恢复成分（物理删除）/,
	);
});

test("T012 受保护目标标注（BR-002：保护先行，不泄内部细节）", async (t) => {
	const risk = await import("../../tools/risk.ts");
	const { stateDir, ws } = buildEnv(t);
	fs.writeFileSync(path.join(ws, ".env"), "SECRET=1");
	const annotate = (risk as {
		trashImpactAnnotation: (command: string, cwd: string, deps: unknown) => string | undefined;
	}).trashImpactAnnotation;
	const deps = {
		trashVerdict: (p: string) => captureVerdict(p, { roots: [ws], enabled: true, stateDir }),
		trashRetentionDays: 7,
	};
	assert.match(annotate("rm .env", ws, deps) ?? "", /⚠ 受保护目标（照常拒绝，不可恢复）/);
});

test("T012 off 态无标注（BR-005/BR-007：不追加任何标注，与现状逐字节一致）", async (t) => {
	const { ws } = buildEnv(t);
	fs.writeFileSync(path.join(ws, "a.txt"), "A");
	const base = await impactPreview("rm a.txt", ws);
	const withTrash = await impactPreview("rm a.txt", ws, {} as never);
	assert.ok(base?.startsWith("将影响："), "现状影响预览基线");
	assert.equal(withTrash, base, "空 deps 输出与现状逐字节一致");
	// off 态输出绝不出现可恢复性字样
	assert.ok(!base?.includes("可恢复") && !base?.includes("不可恢复"), "off 态无任何 trash 标注（EX-008）");
});

test("T012 impactPreview 删除分支装配标注（deps 注入即追加）", async (t) => {
	const risk = await import("../../tools/risk.ts");
	const { stateDir, ws } = buildEnv(t);
	fs.writeFileSync(path.join(ws, "a.txt"), "A");
	fs.writeFileSync(path.join(ws, "b.txt"), "BB");
	const deps = {
		trashVerdict: (p: string) => captureVerdict(p, { roots: [ws], enabled: true, stateDir }),
		trashRetentionDays: 7,
	};
	const annotated = await impactPreview("rm a.txt b.txt", ws, deps as never);
	assert.ok(annotated?.includes("将影响：a.txt、b.txt"), "基线影响段保留");
	assert.ok(annotated?.includes("♻ 可恢复：trash 保留 7 天"), "标注追加在影响段之后");
});

/* ------------------------------------------------------------------ */
/* T010：executePending executeCoding 分支拦截（TC-D002-0002/0003）     */
/* ------------------------------------------------------------------ */

test("T010 界内 rm 经批准后入桶：物理执行被拦截、单条目多目标、双窗提示（BR-009/BR-011）", async (t) => {
	const { stateDir, ws } = buildEnv(t);
	fs.writeFileSync(path.join(ws, "a.txt"), "A");
	fs.writeFileSync(path.join(ws, "b.txt"), "BB");
	const coding: string[] = [];
	const gate = makeGate(stateDir, {
		undo: new ApprovalUndoStore({ stateDir }),
		execute: async () => { throw new Error("应走编码执行器"); },
		executeCoding: async (c) => { coding.push(c); return `ran:${c}`; },
		...trashOn(stateDir, [ws]),
	});
	const card = await gate.request(meta, "rm a.txt b.txt", { snapshot: { workspaceRoot: ws, cwd: ws, backend: "local", timeoutMs: 1000 } });
	assert.ok(card?.includes("/approve"), "trash 不改变审批面：删除类仍出卡（BR-003）");
	const reply = await gate.handleText(meta, "/approve");
	assert.match(reply ?? "", /删除已完成（可恢复）/);
	assert.match(reply ?? "", /保留 7 天/);
	assert.match(reply ?? "", /ID t-/);
	assert.match(reply ?? "", /\/undo/, "BR-009 双窗：trash 入桶后 undo 提示照旧追加");
	assert.deepEqual(coding, [], "全部 recoverable 时物理执行被拦截");
	assert.ok(!fs.existsSync(path.join(ws, "a.txt")) && !fs.existsSync(path.join(ws, "b.txt")), "原位置已清除");
	const ids = entryIds(stateDir);
	assert.equal(ids.length, 1, "单条目承载多目标");
	const manifest = readManifest(stateDir, ids[0]!);
	assert.deepEqual(manifest.targets.map((x) => x.originalPath), [path.join(ws, "a.txt"), path.join(ws, "b.txt")]);
});

test("T010 capture 失败 = 删除失败（BR-011 fail-closed：目标保留原状、绝不物理删）", async (t) => {
	const { stateDir, ws } = buildEnv(t);
	fs.writeFileSync(path.join(ws, "a.txt"), "A");
	const coding: string[] = [];
	const gate = makeGate(stateDir, {
		undo: new ApprovalUndoStore({ stateDir }),
		executeCoding: async (c) => { coding.push(c); return `ran:${c}`; },
		...trashOn(stateDir, [ws]),
	});
	await gate.request(meta, "rm a.txt", { snapshot: { workspaceRoot: ws, cwd: ws, backend: "local", timeoutMs: 1000 } });
	// 破坏 trash 根：<stateDir>/tmp 变成普通文件 → 入桶 mkdir 失败 → CaptureError
	fs.writeFileSync(path.join(stateDir, "tmp"), "not a dir");
	const reply = await gate.handleText(meta, "/approve");
	assert.match(reply ?? "", /删除失败/);
	assert.match(reply ?? "", /目标保留原状/);
	assert.ok(fs.existsSync(path.join(ws, "a.txt")), "物理删除绝不发生");
	assert.deepEqual(coding, [], "失败中止：编码执行器不被调用");
	assert.equal(entryIds(stateDir).length, 0, "回滚后无残留条目");
	assert.ok(!reply?.includes("/undo"), "删除未发生：无撤销窗提示");
});

test("T010 off 恒等：未配置 trash 时物理路径逐字节现状（BR-005/TC-0015）", async (t) => {
	const { stateDir, ws } = buildEnv(t);
	fs.writeFileSync(path.join(ws, "a.txt"), "A");
	const coding: string[] = [];
	const gate = makeGate(stateDir, {
		undo: new ApprovalUndoStore({ stateDir }),
		// 物理执行器仿真：真实删除目标（off 态现状 = 物理删除发生）
		executeCoding: async (c) => {
			coding.push(c);
			fs.rmSync(path.join(ws, "a.txt"), { force: true, recursive: true });
			return `ran:${c}`;
		},
	});
	await gate.request(meta, "rm a.txt", { snapshot: { workspaceRoot: ws, cwd: ws, backend: "local", timeoutMs: 1000 } });
	const reply = await gate.handleText(meta, "/approve");
	assert.deepEqual(coding, ["rm a.txt"], "无 trash 上下文 → 物理执行");
	assert.match(reply ?? "", /ran:rm a\.txt/);
	assert.ok(!reply?.includes("可恢复"), "off 态回执无可恢复字样");
	assert.ok(!fs.existsSync(path.join(ws, "a.txt")), "物理删除发生");
	assert.equal(entryIds(stateDir).length, 0, "off 态 trash 目录不创建（BR-005）");
});

test("T010 界外/混合/复杂形态/retentionDays=0 → 跳过入桶走物理（BR-001/BR-005/BR-007）", async (t) => {
	const { stateDir, ws } = buildEnv(t);
	fs.writeFileSync(path.join(ws, "a.txt"), "A");
	fs.writeFileSync(path.join(stateDir, "out.txt"), "O");
	const scenario = async (command: string, trash?: ReturnType<typeof trashOn>["trash"]) => {
		const coding: string[] = [];
		const gate = makeGate(stateDir, {
			undo: new ApprovalUndoStore({ stateDir }),
			executeCoding: async (c) => { coding.push(c); return `ran:${c}`; },
			...(trash ? { trash } : {}),
		});
		await gate.request(meta, command, { snapshot: { workspaceRoot: ws, cwd: ws, backend: "local", timeoutMs: 1000 } });
		const reply = await gate.handleText(meta, "/approve");
		return { coding, reply, entryCount: entryIds(stateDir).length };
	};

	// 纯界外（绝对路径指向 roots 之外）
	let r = await scenario(`rm ${path.join(stateDir, "out.txt")}`, trashOn(stateDir, [ws]).trash);
	assert.deepEqual(r.coding, [`rm ${path.join(stateDir, "out.txt")}`], "界外目标物理执行");
	assert.equal(r.entryCount, 0, "界外不入桶");
	assert.ok(!r.reply?.includes("可恢复"), "界外回执无可恢复字样");
	fs.writeFileSync(path.join(stateDir, "out.txt"), "O");

	// 混合（界内 + 界外）：非全 recoverable → 全物理
	r = await scenario(`rm a.txt ${path.join(stateDir, "out.txt")}`, trashOn(stateDir, [ws]).trash);
	assert.ok(r.coding.length === 1, "混合批走物理执行器");
	assert.equal(r.entryCount, 0, "混合批不入桶（避免半恢复状态）");
	fs.writeFileSync(path.join(stateDir, "out.txt"), "O");
	fs.writeFileSync(path.join(ws, "a.txt"), "A");

	// 复杂形态：解析 undefined → 物理
	r = await scenario("rm a.txt && rm b.txt", trashOn(stateDir, [ws]).trash);
	assert.deepEqual(r.coding, ["rm a.txt && rm b.txt"], "复杂形态物理执行");
	assert.equal(r.entryCount, 0);

	// retentionDays=0：trash 语义未启用（BR-012）→ 物理
	fs.writeFileSync(path.join(ws, "a.txt"), "A");
	r = await scenario("rm a.txt", trashOn(stateDir, [ws], { retentionDays: 0 }).trash);
	assert.deepEqual(r.coding, ["rm a.txt"], "retentionDays=0 物理执行");
	assert.equal(r.entryCount, 0);
});

/* ------------------------------------------------------------------ */
/* T011：options.execute 分支同口径拦截（无快照上下文）                  */
/* ------------------------------------------------------------------ */

test("T011 execute 分支（无快照）界内 rm 入桶：execute 被拦截、界内性经 resolveWorkspaceRoot", async (t) => {
	const { stateDir, ws } = buildEnv(t);
	fs.writeFileSync(path.join(ws, "a.txt"), "A");
	const exec: string[] = [];
	const gate = makeGate(stateDir, {
		execute: async (c) => { exec.push(c); return `ran:${c}`; },
		resolveWorkspaceRoot: () => ws,
		...trashOn(stateDir, [ws]),
	});
	await gate.request(meta, "rm a.txt");
	const reply = await gate.handleText(meta, "/approve");
	assert.match(reply ?? "", /删除已完成（可恢复）/);
	assert.match(reply ?? "", /ID t-/);
	assert.deepEqual(exec, [], "execute 分支入桶后物理执行被拦截");
	assert.ok(!fs.existsSync(path.join(ws, "a.txt")));
	assert.equal(entryIds(stateDir).length, 1);
});

test("T011 execute 分支 off 恒等：无 trash 上下文 → execute 照跑", async (t) => {
	const { stateDir, ws } = buildEnv(t);
	fs.writeFileSync(path.join(ws, "a.txt"), "A");
	const exec: string[] = [];
	const gate = makeGate(stateDir, {
		execute: async (c) => { exec.push(c); return `ran:${c}`; },
		resolveWorkspaceRoot: () => ws,
	});
	await gate.request(meta, "rm a.txt");
	const reply = await gate.handleText(meta, "/approve");
	assert.deepEqual(exec, ["rm a.txt"], "off 态物理执行");
	assert.match(reply ?? "", /ran:rm a\.txt/);
	assert.equal(entryIds(stateDir).length, 0);
});

/* ------------------------------------------------------------------ */
/* T014：审批链回归（TC-0014/BR-008）+ 标注-执行一致性（TC-0013）        */
/* ------------------------------------------------------------------ */

test("T014 分类与放行链零变化：trash 不改 assessRisk/requiresIndividualApproval（BR-008/BR-003）", () => {
	const segs = parseCommandSegments("rm a.txt");
	const before = assessRisk(segs);
	assert.equal(requiresIndividualApproval(before), true, "删除类恒人工审批");
	assert.equal(before.category === "delete" || before.destructive === true, true, "删除类分类不变");
});

test("T014 卡面结构回归：标注是唯一差异，其余逐字节一致（TC-0014）", async (t) => {
	const { stateDir, ws } = buildEnv(t);
	fs.writeFileSync(path.join(ws, "a.txt"), "A");
	fs.writeFileSync(path.join(ws, "b.txt"), "BB");
	const cardOff = await makeGate(stateDir, {}).request(meta, "rm a.txt b.txt", { snapshot: { workspaceRoot: ws, cwd: ws, backend: "local", timeoutMs: 1000 } });
	const cardOn = await makeGate(stateDir, { ...trashOn(stateDir, [ws]) }).request(meta, "rm a.txt b.txt", { snapshot: { workspaceRoot: ws, cwd: ws, backend: "local", timeoutMs: 1000 } });
	assert.ok(cardOff?.includes("标记原因") && cardOff?.includes("/approve"), "off 态卡面基线");
	assert.ok(!cardOff?.includes("可恢复"), "off 态卡面无任何可恢复字样（EX-008）");
	assert.ok(cardOn?.includes("♻ 可恢复：trash 保留 7 天"), "on 态卡面含标注");
	// 审批 ID 为随机 UUID——归一后再比较（标注是唯一实质差异）
	const uuid = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/g;
	const normalize = (card: string | null): string => (card ?? "").replace(uuid, "UUID");
	assert.equal(
		normalize(cardOn).replace(" ♻ 可恢复：trash 保留 7 天", ""),
		normalize(cardOff),
		"除标注追加外卡面逐字节一致（riskLine 仅透传，T013）",
	);
});

test("T014 标注-执行一致性：标注 ♻ ⟺ 拦截入桶；标注 ⚠ ⟺ 物理执行（TC-0013 核心不变量）", async (t) => {
	const risk = await import("../../tools/risk.ts");
	const { stateDir, ws } = buildEnv(t);
	fs.writeFileSync(path.join(ws, "a.txt"), "A");
	fs.writeFileSync(path.join(stateDir, "out.txt"), "O");
	const annotate = (risk as {
		trashImpactAnnotation: (command: string, cwd: string, deps: unknown) => string | undefined;
	}).trashImpactAnnotation;
	const deps = {
		trashVerdict: (p: string) => captureVerdict(p, { roots: [ws], enabled: true, stateDir }),
		trashRetentionDays: 7,
	};
	const coding: string[] = [];
	const gate = makeGate(stateDir, {
		undo: new ApprovalUndoStore({ stateDir }),
		executeCoding: async (c) => { coding.push(c); return `ran:${c}`; },
		...trashOn(stateDir, [ws]),
	});

	// 界内：标注 ♻ 且执行入桶
	const ann1 = annotate("rm a.txt", ws, deps);
	assert.match(ann1 ?? "", /♻ 可恢复/);
	const card1 = await gate.request(meta, "rm a.txt", { snapshot: { workspaceRoot: ws, cwd: ws, backend: "local", timeoutMs: 1000 } });
	assert.match(card1 ?? "", /♻ 可恢复/, "卡面标注与判定同源");
	await gate.handleText(meta, "/approve");
	assert.equal(entryIds(stateDir).length, 1, "标注可恢复 ⟺ 入桶");

	// 混合：标注 ⚠ 且执行物理
	fs.writeFileSync(path.join(ws, "z.txt"), "Z");
	const ann2 = annotate(`rm z.txt ${path.join(stateDir, "out.txt")}`, ws, deps);
	assert.match(ann2 ?? "", /⚠ 含不可恢复成分/);
	const card2 = await gate.request(meta, `rm z.txt ${path.join(stateDir, "out.txt")}`, { snapshot: { workspaceRoot: ws, cwd: ws, backend: "local", timeoutMs: 1000 } });
	assert.match(card2 ?? "", /⚠ 含不可恢复成分/, "卡面降级标注与执行同源");
	await gate.handleText(meta, "/approve");
	assert.equal(coding.length, 1, "标注不可恢复 ⟺ 物理执行");
	assert.equal(entryIds(stateDir).length, 1, "物理批未新增条目");
});
