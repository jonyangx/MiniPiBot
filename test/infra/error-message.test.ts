import assert from "node:assert/strict";
import test from "node:test";
import { readableError, readableHttpError } from "../../src/infra/error-message.ts";

test("磁盘错误同时保留缓解措施、错误码和路径", () => {
	const result = readableError(Object.assign(new Error("write '/tmp/state.json'"), { code: "ENOSPC" }));
	assert.match(result, /磁盘已满/);
	assert.match(result, /清理/);
	assert.match(result, /ENOSPC: write '\/tmp\/state.json'/);
});

test("fetch 的嵌套 cause 提供连接故障的排查方法", () => {
	const result = readableError(new Error("fetch failed", { cause: Object.assign(new Error("connect"), { code: "ECONNREFUSED" }) }));
	assert.match(result, /检查服务是否启动/);
	assert.match(result, /fetch failed/);
	assert.match(result, /ECONNREFUSED/);
});

test("字符串化异常可解释，多次格式化不重复建议", () => {
	const result = readableError("EACCES: permission denied");
	assert.match(result, /权限不足/);
	assert.equal(readableError(result), result);
});

test("未知异常不猜测原因，非 Error 和循环 cause 可安全处理", () => {
	assert.equal(readableError(new Error("业务校验失败")), "业务校验失败");
	assert.equal(readableError("plain failure"), "plain failure");
	assert.equal(readableError(undefined), "未知错误");
	const cyclic = new Error("failure") as Error & { cause: unknown };
	cyclic.cause = cyclic;
	assert.equal(readableError(cyclic), "failure");
});

test("保留诊断信息时仍然脱敏", () => {
	const result = readableError(new Error("ENOSPC https://example.com/?token=secret-value BOT_API_KEY=secret-value"));
	assert.ok(!result.includes("secret-value"));
});

test("HTTP 状态给出准确的后续措施，未知状态保留原始诊断", () => {
	assert.match(readableHttpError(401, "unauthorized"), /检查 API key/);
	assert.match(readableHttpError(429, "quota exceeded"), /限额与用量/);
	assert.match(readableHttpError(503, "unavailable"), /先确认结果/);
	assert.equal(readableHttpError(499, "custom"), "HTTP 499：custom");
	assert.ok(!readableHttpError(403, "Bearer secret-token-value").includes("secret-token-value"));
});

test("文件名和普通业务文本包含系统错误码时不误诊", () => {
	for (const text of ["读取 /tmp/ENOSPC.txt 失败", "说明文档 ENOSPC 示例", "业务编号 429", "xENOSPC: other"]) {
		assert.equal(readableError(text), text);
	}
	assert.match(readableError("写入失败：ENOSPC: write"), /磁盘已满/);
	assert.match(readableError("Error: EACCES: open"), /权限不足/);
	assert.equal(readableError(Object.assign(new Error("unknown"), { code: "constructor" })), "constructor: unknown");
});

test("底层存储与 fetch 超时错误提示可执行的排查措施", () => {
	for (const [code, advice] of [
		["EIO", "SD 卡健康"], ["EBUSY", "检查占用"], ["ENOTEMPTY", "备份"],
		["ENAMETOOLONG", "缩短文件名"], ["EPIPE", "对端进程"],
		["UND_ERR_CONNECT_TIMEOUT", "代理"], ["UND_ERR_HEADERS_TIMEOUT", "先确认"], ["UND_ERR_BODY_TIMEOUT", "先确认"],
	]) {
		const error = new Error("fetch failed", { cause: Object.assign(new Error("operation failed"), { code }) });
		const result = readableError(error);
		assert.ok(result.includes(advice), `${code} 应给出恢复建议`);
		assert.ok(result.includes(code), `${code} 应保留诊断码`);
		assert.equal(readableError(result), result);
	}
});
