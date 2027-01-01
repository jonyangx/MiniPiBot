import assert from "node:assert/strict";
import { test } from "node:test";
import { cgroupScopePaths, readCgroupMemoryCurrent, readCgroupMemoryMax } from "../../src/infra/cgroup.ts";

/** fake readText：按路径返回内容，未命中抛错（与 runtimeReadText 契约一致）。 */
function fakeFs(files: Record<string, string>) {
	return (p: string): string => {
		const hit = files[p];
		if (hit === undefined) throw new Error(`ENOENT: ${p}`);
		return hit;
	};
}

test("cgroupScopePaths：/proc/self/cgroup 解析 v2 统一层级与 v1 memory 控制器", () => {
	const readText = fakeFs({ "/proc/self/cgroup": "0::/system.slice/minipibot.service\n10:cpu:/user.slice\n12:memory:/system.slice/minipibot.service\n" });
	const scope = cgroupScopePaths(readText);
	assert.deepEqual(scope.v2, ["/system.slice/minipibot.service"]);
	assert.deepEqual(scope.v1, ["/system.slice/minipibot.service"]);
	// 不可读 → 空清单（fail-open，回退根路径候选）。
	assert.deepEqual(cgroupScopePaths(fakeFs({})), { v2: [], v1: [] });
});

test("readCgroupMemoryMax：v2 单元节点优先于根节点（根 max 不吞掉单元限值）", () => {
	const readText = fakeFs({
		"/proc/self/cgroup": "0::/system.slice/minipibot.service\n",
		"/sys/fs/cgroup/system.slice/minipibot.service/memory.max": "471859200",
		"/sys/fs/cgroup/memory.max": "max",
	});
	assert.equal(readCgroupMemoryMax(readText), 471859200);
});

test("readCgroupMemoryMax：v1 哨兵值视为不限；全候选缺席 → undefined", () => {
	const sentinel = (1n << 62n).toString();
	const v1 = readCgroupMemoryMax(fakeFs({
		"/proc/self/cgroup": "12:memory:/system.slice/x.service\n",
		"/sys/fs/cgroup/memory/system.slice/x.service/memory.limit_in_bytes": sentinel,
	}));
	assert.equal(v1, null, "v1 哨兵 = 不限");
	assert.equal(readCgroupMemoryMax(fakeFs({})), undefined, "非 cgroup 环境");
});

test("readCgroupMemoryCurrent：v2 scope → 根回退；v1 usage_in_bytes；读不到 undefined", () => {
	const v2 = fakeFs({
		"/proc/self/cgroup": "0::/system.slice/minipibot.service\n",
		"/sys/fs/cgroup/system.slice/minipibot.service/memory.current": "389795840",
	});
	assert.equal(readCgroupMemoryCurrent(v2), 389795840);
	const root = fakeFs({
		"/proc/self/cgroup": "0::/unrelated.slice\n",
		"/sys/fs/cgroup/memory.current": "1048576",
	});
	assert.equal(readCgroupMemoryCurrent(root), 1048576, "scope 无匹配回退根路径");
	const v1 = fakeFs({
		"/proc/self/cgroup": "12:memory:/system.slice/x.service\n",
		"/sys/fs/cgroup/memory/system.slice/x.service/memory.usage_in_bytes": "209715200",
	});
	assert.equal(readCgroupMemoryCurrent(v1), 209715200);
	// v1 哨兵值不是真实执法量——按读不到处理（undefined，调用方回退 RSS）。
	const v1Sentinel = fakeFs({
		"/proc/self/cgroup": "12:memory:/system.slice/x.service\n",
		"/sys/fs/cgroup/memory/system.slice/x.service/memory.usage_in_bytes": (1n << 62n).toString(),
	});
	assert.equal(readCgroupMemoryCurrent(v1Sentinel), undefined);
	assert.equal(readCgroupMemoryCurrent(fakeFs({})), undefined, "非 cgroup 环境");
});
