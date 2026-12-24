import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createServer, type Server } from "node:http";
import { test, type TestContext } from "node:test";
import { platformArchKey } from "../../src/infra/platform.ts";
import { fetchPrebuiltArtifact } from "../../src/ops/update-artifact.ts";

/**
 * BRD-047 F13：预构建产物下载无大小上限、整包读入内存（`Buffer.from(await
 * res.arrayBuffer())`）——产物源异常返回超大响应时，在 Pi（MemoryMax=450M）上可 OOM
 * （评审 F13）。修复：content-length 预检 + 流式读取超限中止双保底，超限回落既有
 * fallback 分支（模块「绝不 throw」契约不变——异常被 fetchPrebuiltArtifact 外层 catch
 * 转 fallback）。
 */

const KEY = platformArchKey();
const BIN = KEY.startsWith("win32-") ? "minipibot.exe" : "minipibot";
const EXPECTED_REV = "abc123def4567890abc123def4567890abc123de";

/** 三文件齐全的标准产物（sha256 现算、REV 带换行）。 */
function completeFixture(binary: Buffer): Record<string, Buffer> {
	return {
		[BIN]: binary,
		"minipibot.sha256": Buffer.from(`${createHash("sha256").update(binary).digest("hex")}  ${BIN}\n`, "utf8"),
		REV: Buffer.from(`${EXPECTED_REV}\n`, "utf8"),
	};
}

async function withServer(t: TestContext, handler: (req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse) => void): Promise<string> {
	const server: Server = createServer(handler);
	t.after(() => { server.closeAllConnections(); server.close(); });
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const address = server.address();
	assert.ok(address && typeof address !== "string");
	return `http://127.0.0.1:${address.port}`;
}

async function inStage(fn: (stage: string) => Promise<void>): Promise<void> {
	const stage = mkdtempSync(path.join(tmpdir(), "mpb-artifact-f13-"));
	try {
		await fn(stage);
	} finally {
		rmSync(stage, { recursive: true, force: true });
	}
}

test("F13：流式超限中止（chunked 无 content-length 亦兜住）——超限回落 fallback 不落盘", async (t) => {
	// 8KB 二进制 > 2KB 注入上限；不声明 content-length（chunked），验证流式侧兜底。
	const binary = Buffer.alloc(8 * 1024, 7);
	const files = completeFixture(binary);
	const base = await withServer(t, (_req, res) => {
		const name = (_req.url ?? "").split("/").pop() ?? "";
		const body = files[name];
		if (!body) { res.writeHead(404); res.end(); return; }
		res.writeHead(200); // 无 content-length → Node 自动 chunked
		res.end(body);
	});
	await inStage(async (stage) => {
		const result = await fetchPrebuiltArtifact({
			baseUrl: base, stageDir: stage, expectedRev: EXPECTED_REV, maxBytes: 2 * 1024,
		});
		assert.ok("fallback" in result, `超限下载必须回落 fallback（评审 F13：整包入内存可 OOM）；实际：${JSON.stringify(result)}`);
		assert.equal(existsSync(path.join(stage, BIN)), false, "超限产物不得落盘 stageDir");
	});
});

test("F13：content-length 预检——声明超限即拒（不启动整包读取、不等超时）", async (t) => {
	const binary = Buffer.from("small-but-declared-huge");
	const files = completeFixture(binary);
	// 声明 512MiB 但只发小体并保持连接不结束：预检必须在响应头到达时立即拒绝；
	// 缺陷形态（整包 arrayBuffer）只能干等注入的 2s 超时被 abort——以耗时判据区分两形态。
	const base = await withServer(t, (_req, res) => {
		const name = (_req.url ?? "").split("/").pop() ?? "";
		const body = files[name];
		if (!body) { res.writeHead(404); res.end(); return; }
		res.writeHead(200, { "content-length": String(512 * 1024 * 1024) });
		res.write(body); // 不 end——保持连接，等客户端自行放弃
	});
	await inStage(async (stage) => {
		const started = Date.now();
		const result = await fetchPrebuiltArtifact({
			baseUrl: base, stageDir: stage, expectedRev: EXPECTED_REV, maxBytes: 1024 * 1024, fetchTimeoutMs: 2_000,
		});
		const elapsed = Date.now() - started;
		assert.ok("fallback" in result, `声明超限必须回落 fallback；实际：${JSON.stringify(result)}`);
		assert.ok(
			elapsed < 1_000,
			`预检必须即时拒绝而非读满响应（缺陷形态要等满超时才失败）；实际耗时 ${elapsed}ms`,
		);
	});
});

test("F13：上限内下载照常成功（流式读取不误伤正常产物）", async (t) => {
	const binary = Buffer.from("mini-pi-bot-fake-binary");
	const files = completeFixture(binary);
	const base = await withServer(t, (_req, res) => {
		const name = (_req.url ?? "").split("/").pop() ?? "";
		const body = files[name];
		if (!body) { res.writeHead(404); res.end(); return; }
		res.writeHead(200);
		res.end(body);
	});
	await inStage(async (stage) => {
		const result = await fetchPrebuiltArtifact({
			baseUrl: base, stageDir: stage, expectedRev: EXPECTED_REV, maxBytes: 1024 * 1024,
		});
		assert.ok(!("fallback" in result), `上限内不得误伤：${JSON.stringify(result)}`);
		assert.ok(existsSync(path.join(stage, BIN)), "正常产物落盘");
	});
});
