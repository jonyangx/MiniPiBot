/**
 * BRD-054：doctor memory 体检组——off 单行 info / on 水位展示 /
 * cgroup MemoryMax 对照（≥ 限值 error、余量 <10% warn、不限/缺席跳过）。
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { memoryDoctorChecks } from "../../src/ops/doctor-memory.ts";
import { fakeConfig } from "../helpers.ts";

function configWith(memory: Partial<{ guardEnabled: boolean; warnMib: number; maxMib: number; shedCoding: boolean }>) {
	const config = fakeConfig("/tmp/mpb-doctor-memory-test");
	config.memory = { guardEnabled: true, warnMib: 300, maxMib: 400, shedCoding: false, ...memory };
	return config;
}

const readTextOk = (): string => {
	throw new Error("ENOENT"); // 非 cgroup 环境默认缝
};

test("守卫关闭：info 单行（合法稳态零打扰）", () => {
	const checks = memoryDoctorChecks(configWith({ guardEnabled: false }), { readText: readTextOk });
	assert.equal(checks.length, 1);
	assert.equal(checks[0]!.status, "info");
	assert.match(checks[0]!.detail, /未启用/);
});

test("守卫启用（非 cgroup 环境）：水位展示 ok，cgroup 对照跳过不误报", () => {
	const checks = memoryDoctorChecks(configWith({}), { readText: readTextOk });
	assert.equal(checks.length, 1);
	assert.equal(checks[0]!.status, "ok");
	assert.match(checks[0]!.detail, /告警 300 \/ 上限 400/);
	assert.match(checks[0]!.detail, /限流未开启/);
	const shed = memoryDoctorChecks(configWith({ shedCoding: true }), { readText: readTextOk });
	assert.match(shed[0]!.detail, /shedCoding/);
});

test("AC-5 cgroup 限值 < maxMib：error——水位线永远到不了，内核先杀", () => {
	// cgroup MemoryMax 450M（systemd MemoryMax），守卫上限 400 < 450 → ok
	const ok = memoryDoctorChecks(configWith({ maxMib: 400 }), { readText: (p) => p.endsWith("memory.max") ? "471859200\n" : (() => { throw new Error("ENOENT"); })() });
	const cgroupOk = ok.find((c) => c.id === "memory-cgroup");
	assert.equal(cgroupOk?.status, "ok");
	assert.match(cgroupOk!.detail, /余量 50 MiB/);

	// 守卫上限 480 ≥ cgroup 450 → error + 修复指引
	const bad = memoryDoctorChecks(configWith({ maxMib: 480 }), { readText: (p) => p.endsWith("memory.max") ? "471859200\n" : (() => { throw new Error("ENOENT"); })() });
	const cgroupBad = bad.find((c) => c.id === "memory-cgroup");
	assert.equal(cgroupBad?.status, "error");
	assert.match(cgroupBad!.detail!, /cgroup MemoryMax/);
	assert.match(cgroupBad!.suggestion!, /下调 memory\.maxMib/);
});

test("AC-5 cgroup 余量 <10%：warn；v1 路径与不限值不误报", () => {
	// 400/430 ≈ 93% → 余量不足
	const tight = memoryDoctorChecks(configWith({ maxMib: 400 }), { readText: (p) => p.endsWith("memory.max") ? "450971566" : (() => { throw new Error("ENOENT"); })() });
	assert.equal(tight.find((c) => c.id === "memory-cgroup")?.status, "warn");

	// v1 未设限哨兵值 → info 单行（可读但不限）
	const v1Unlimited = memoryDoctorChecks(configWith({}), { readText: (p) => p.includes("limit_in_bytes") ? String(Number(1n << 62n)) : (() => { throw new Error("ENOENT"); })() });
	const v1Info = v1Unlimited.find((c) => c.id === "memory-cgroup");
	assert.equal(v1Info?.status, "info");
	assert.match(v1Info!.detail, /未设限/);

	// v2 显式 max（不限） → info 单行
	const v2Max = memoryDoctorChecks(configWith({}), { readText: (p) => p.endsWith("memory.max") ? "max\n" : (() => { throw new Error("ENOENT"); })() });
	const info = v2Max.find((c) => c.id === "memory-cgroup");
	assert.equal(info?.status, "info");
	assert.match(info!.detail, /未设限/);
});
