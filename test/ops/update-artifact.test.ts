import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { isWindows, skipUnless } from "../helpers.ts";
import { platformArchKey } from "../../src/infra/platform.ts";
import { fetchPrebuiltArtifact, type PrebuiltFetch } from "../../src/ops/update-artifact.ts";

/**
 * BRD-013 R7.4：/update 预构建产物拉取。
 * 纯 tmp 目录，不依赖 stateDir；编译路径在 ops.ts 层，本测试层只测 artifact 函数——
 * 断言「未回退」即代表未走设备端编译。
 */

const KEY = platformArchKey();
const BIN = KEY.startsWith("win32-") ? "minipibot.exe" : "minipibot";
const EXPECTED_REV = "abc123def4567890abc123def4567890abc123de";

interface ServeFixture {
	/** URL 路径末段 → 响应体；缺项 = 非 2xx。 */
	files: Record<string, Buffer>;
	/** true = fetch 直接抛异常（网络不可达）。 */
	throws?: boolean;
}

/** 注入式 fetch：按文件名查表应答，记录收到的全部 URL。 */
function serveFrom(fixture: ServeFixture): { fetch: PrebuiltFetch; seen: () => string[] } {
	const seen: string[] = [];
	const fetch: PrebuiltFetch = async (url) => {
		seen.push(url);
		if (fixture.throws) throw new Error("网络不可达（模拟）");
		const name = new URL(url).pathname.split("/").pop() ?? "";
		const body = fixture.files[name];
		if (!body) return { ok: false, body: Buffer.alloc(0) };
		return { ok: true, body };
	};
	return { fetch, seen: () => seen };
}

/** 三文件齐全的标准产物（sha256 现算、REV 带换行）。 */
function completeFixture(binary: Buffer): Record<string, Buffer> {
	return {
		[BIN]: binary,
		"minipibot.sha256": Buffer.from(`${createHash("sha256").update(binary).digest("hex")}  ${BIN}\n`, "utf8"),
		REV: Buffer.from(`${EXPECTED_REV}\n`, "utf8"),
	};
}

async function inStage(fn: (stage: string) => Promise<void>): Promise<void> {
	const stage = mkdtempSync(path.join(tmpdir(), "mpb-artifact-"));
	try {
		await fn(stage);
	} finally {
		rmSync(stage, { recursive: true, force: true });
	}
}

const BASE = "https://artifact.example.com/rel-1";

test("成功分支：三文件齐全且匹配 → 返回 candidate、落盘 stageDir（不回退编译）", async () => {
	await inStage(async (stage) => {
		const binary = Buffer.from("mini-pi-bot-fake-binary");
		const { fetch, seen } = serveFrom({ files: completeFixture(binary) });
		const result = await fetchPrebuiltArtifact({ baseUrl: BASE, stageDir: stage, expectedRev: EXPECTED_REV, fetch });
		assert.ok(!("fallback" in result), `成功时不得回退：${JSON.stringify(result)}`);
		assert.ok("candidate" in result);
		assert.equal(result.candidate, path.join(stage, BIN));
		assert.ok(existsSync(result.candidate), "二进制已落盘 stageDir");
		const base = `${BASE}/${KEY}`;
		assert.deepEqual(seen(), [`${base}/${BIN}`, `${base}/minipibot.sha256`, `${base}/REV`], "布局约定 <base>/<platformKey>/<文件>");
	});
});

test("产物权限 0700（POSIX）", { ...skipUnless(!isWindows, "Windows 无 POSIX mode 位") }, async () => {
	await inStage(async (stage) => {
		const binary = Buffer.from("perm-check");
		const { fetch } = serveFrom({ files: completeFixture(binary) });
		const result = await fetchPrebuiltArtifact({ baseUrl: BASE, stageDir: stage, expectedRev: EXPECTED_REV, fetch });
		assert.ok("candidate" in result);
		assert.equal(statSync(result.candidate).mode & 0o777, 0o700, "产物必须仅属主可读写执行");
	});
});

test("stageDir 不存在时自动创建（含嵌套目录）", async () => {
	await inStage(async (stage) => {
		const nested = path.join(stage, "bin-stage", "tx-1");
		const binary = Buffer.from("nested-stage");
		const { fetch } = serveFrom({ files: completeFixture(binary) });
		const result = await fetchPrebuiltArtifact({ baseUrl: BASE, stageDir: nested, expectedRev: EXPECTED_REV, fetch });
		assert.ok("candidate" in result);
		assert.ok(existsSync(path.join(nested, BIN)));
	});
});

test("sha256 清单为 sha256sum 输出格式（hex + 双空格 + 文件名）→ 取首个字段解析", async () => {
	await inStage(async (stage) => {
		const binary = Buffer.from("sha256sum-format");
		const files = completeFixture(binary); // 该 fixture 本就带 "hex  文件名" 格式
		const { fetch } = serveFrom({ files });
		const result = await fetchPrebuiltArtifact({ baseUrl: BASE, stageDir: stage, expectedRev: EXPECTED_REV, fetch });
		assert.ok("candidate" in result);
	});
});

test("timingSafe 比对：sha256 清单大小写归一（大写/混合 hex 均通过）", async () => {
	await inStage(async (stage) => {
		const binary = Buffer.from("case-insensitive-hex");
		const lower = createHash("sha256").update(binary).digest("hex");
		const upper = Buffer.from(`${lower.toUpperCase()}  ${BIN}\n`, "utf8");
		const mixed = Buffer.from(Array.from(lower, (c, i) => (i % 2 ? c.toUpperCase() : c)).join(""), "utf8");
		for (const [label, sha] of [["大写", upper], ["混合", mixed]] as const) {
			const { fetch } = serveFrom({ files: { [BIN]: binary, "minipibot.sha256": sha, REV: Buffer.from(EXPECTED_REV) } });
			const result = await fetchPrebuiltArtifact({ baseUrl: BASE, stageDir: stage, expectedRev: EXPECTED_REV, fetch });
			assert.ok("candidate" in result, `${label} hex 应归一后比对通过：${JSON.stringify(result)}`);
		}
	});
});

test("回退：产物源非 2xx（二进制缺失）", async () => {
	await inStage(async (stage) => {
		const { fetch } = serveFrom({ files: {} });
		const result = await fetchPrebuiltArtifact({ baseUrl: BASE, stageDir: stage, expectedRev: EXPECTED_REV, fetch });
		assert.ok("fallback" in result);
		assert.match(result.fallback, /非 2xx/);
		assert.ok(!existsSync(path.join(stage, BIN)), "回退时不得落盘半成品");
	});
});

test("回退：sha256 清单缺失", async () => {
	await inStage(async (stage) => {
		const binary = Buffer.from("no-hash-file");
		const { fetch } = serveFrom({ files: { [BIN]: binary } });
		const result = await fetchPrebuiltArtifact({ baseUrl: BASE, stageDir: stage, expectedRev: EXPECTED_REV, fetch });
		assert.ok("fallback" in result);
		assert.match(result.fallback, /minipibot\.sha256 非 2xx/);
	});
});

test("回退：sha256 不匹配", async () => {
	await inStage(async (stage) => {
		const binary = Buffer.from("corrupted-payload");
		const files = completeFixture(binary);
		files["minipibot.sha256"] = Buffer.from(`${"0".repeat(64)}\n`, "utf8");
		const { fetch } = serveFrom({ files });
		const result = await fetchPrebuiltArtifact({ baseUrl: BASE, stageDir: stage, expectedRev: EXPECTED_REV, fetch });
		assert.ok("fallback" in result);
		assert.match(result.fallback, /SHA-256 校验不匹配/);
		assert.ok(!existsSync(path.join(stage, BIN)), "校验失败不得落盘");
	});
});

test("回退：REV 与 expectedRev 不匹配（产物源滞后）", async () => {
	await inStage(async (stage) => {
		const binary = Buffer.from("staged-artifact");
		const files = completeFixture(binary);
		files.REV = Buffer.from("deadbeefdeadbeefdeadbeefdeadbeefdeadbeef\n", "utf8");
		const { fetch } = serveFrom({ files });
		const result = await fetchPrebuiltArtifact({ baseUrl: BASE, stageDir: stage, expectedRev: EXPECTED_REV, fetch });
		assert.ok("fallback" in result);
		assert.match(result.fallback, /REV 不匹配/);
	});
});

test("回退：REV 文件缺失", async () => {
	await inStage(async (stage) => {
		const binary = Buffer.from("no-rev-file");
		const files = completeFixture(binary);
		delete files.REV;
		const { fetch } = serveFrom({ files });
		const result = await fetchPrebuiltArtifact({ baseUrl: BASE, stageDir: stage, expectedRev: EXPECTED_REV, fetch });
		assert.ok("fallback" in result);
		assert.match(result.fallback, /REV 非 2xx/);
	});
});

test("回退：fetch 抛异常（网络不可达）绝不外抛", async () => {
	await inStage(async (stage) => {
		const { fetch } = serveFrom({ files: completeFixture(Buffer.from("x")), throws: true });
		const result = await fetchPrebuiltArtifact({ baseUrl: BASE, stageDir: stage, expectedRev: EXPECTED_REV, fetch });
		assert.ok("fallback" in result);
		assert.match(result.fallback, /拉取异常.*网络不可达/);
	});
});

test("回退：二进制为空（即使空串哈希能对上也必须拒）", async () => {
	await inStage(async (stage) => {
		const empty = Buffer.alloc(0);
		const files = completeFixture(empty); // sha256 = 空串摘要，恰好匹配
		const { fetch } = serveFrom({ files });
		const result = await fetchPrebuiltArtifact({ baseUrl: BASE, stageDir: stage, expectedRev: EXPECTED_REV, fetch });
		assert.ok("fallback" in result, "空二进制必须被显式拒绝");
		assert.match(result.fallback, /二进制为空/);
	});
});

test("回退：sha256 清单非 hex（格式无效）", async () => {
	await inStage(async (stage) => {
		const binary = Buffer.from("bad-format");
		const files = completeFixture(binary);
		files["minipibot.sha256"] = Buffer.from("not-a-hash\n", "utf8");
		const { fetch } = serveFrom({ files });
		const result = await fetchPrebuiltArtifact({ baseUrl: BASE, stageDir: stage, expectedRev: EXPECTED_REV, fetch });
		assert.ok("fallback" in result);
		assert.match(result.fallback, /SHA-256 清单无效/);
	});
});

test("baseUrl 尾随斜杠归一（不影响布局 URL）", async () => {
	await inStage(async (stage) => {
		const binary = Buffer.from("trailing-slash");
		const { fetch, seen } = serveFrom({ files: completeFixture(binary) });
		const result = await fetchPrebuiltArtifact({ baseUrl: `${BASE}//`, stageDir: stage, expectedRev: EXPECTED_REV, fetch });
		assert.ok("candidate" in result);
		assert.ok(seen()[0]!.startsWith(`${BASE}/${KEY}/`), `首请求应为 ${BASE}/${KEY}/ 开头，实际 ${seen()[0]}`);
	});
});

test("platformKey 稳定性与格式（平台抽象层唯一来源）", () => {
	const a = platformArchKey();
	const b = platformArchKey();
	assert.equal(a, b, "两次调用结果一致（缓存语义）");
	assert.match(a, /^(linux|darwin|win32|other)-[a-z0-9_]+$/, "形如 <platform>-<arch>（linux-arm64 / win32-x64）");
	// 显式传参与默认值一致（注入缝语义）
	assert.equal(platformArchKey({ platform: "linux", arch: "arm64" }), "linux-arm64");
	assert.equal(platformArchKey({ platform: "win32", arch: "x64" }), "win32-x64");
});

/* ---------------- F12（BRD-046）：产物拉取 fetch 超时 ---------------- */

test("F12：产物源挂起（连接后永不响应）→ 短窗内回落 fallback，不无限期阻塞 /update 事务", async () => {
	// 真实 defaultFetch（无注入 fetch）+ 挂起不响应的本地产物源：缺陷形态 = fetch 无
	// AbortSignal，挂起不是失败，事务永久阻塞。修复后 fetchTimeoutMs 短窗内 abort →
	// 既有 catch → fallback。注入缝 fetchTimeoutMs 为修复引入（修复前该键被运行时忽略
	// ——挂起由看门狗 5s 判定为 RED）。
	const http = await import("node:http");
	const server = http.createServer(() => { /* 挂起：接受请求但永不响应 */ });
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const port = (server.address() as { port: number }).port;
	let watchdog: NodeJS.Timeout | undefined;
	try {
		const stage = mkdtempSync(path.join(tmpdir(), "mpb-artifact-f12-"));
		try {
			const shortTimeout = { fetchTimeoutMs: 400 } as unknown as Record<string, never>;
			const result = await Promise.race([
				fetchPrebuiltArtifact({ baseUrl: `http://127.0.0.1:${port}`, stageDir: stage, expectedRev: EXPECTED_REV, ...shortTimeout }),
				new Promise<never>((_, reject) => {
					watchdog = setTimeout(() => reject(new Error("F12 红线：产物源挂起 5s 未回落 fallback——fetch 无超时（缺陷复现）")), 5_000);
					watchdog.unref?.();
				}),
			]);
			assert.ok("fallback" in result, `超时应走既有 fallback 路径（实际：${JSON.stringify(result)}）`);
		} finally {
			rmSync(stage, { recursive: true, force: true });
		}
	} finally {
		clearTimeout(watchdog!);
		server.closeAllConnections();
		await new Promise<void>((resolve) => server.close(() => resolve()));
	}
});
