# BRD-056 内存守卫度量对齐（cgroup 执法量主判定）

| 项 | 内容 |
|---|---|
| 编号 | 056 |
| 状态 | 已实现（2026-12-31） |
| 类型 | 加固（BRD-054 已知边界收口） |
| 依赖 | BRD-054（memory-guard / doctor-memory） |
| 来源 | BRD-054 收尾第一性原理评审确认的度量对齐缺口 |

## 1. 背景与根因

**守卫测的量，不是内核杀进程用的量。**

- BRD-054 守卫观测量 = 进程自报 RSS（`process.memoryUsage.rss()`）——只有匿名页 + 私有共享页。
- cgroup/systemd OOM 执法量 = `memory.current`（v2）/ `memory.usage_in_bytes`（v1）= RSS + **page cache** + kernel memory——与 systemd `MemoryHigh`/`MemoryMax` 完全同口径。
- Pi 上的后果：文件密集型负载（附件下载、日志写入、PDF 解析、skill 脚本 IO）把 page cache 顶高，`memory.current` 触达 MemoryMax 时进程可能还在自报 RSS 远低于告警线——**守卫自救窗口整个落空，内核直接动手**。这正是守卫存在的意义（在超水位前给自救窗口）被度量错位消解的场景。

## 2. 方案

### R1 度量源对齐（执法量优先，fail-open）

- 守卫采样抽象 `sample()`：优先 cgroup 执法量（v2 `memory.current` → 根回退；v1 `memory/memory.usage_in_bytes` → 根回退；候选序与 BRD-054 doctor 的限值读取同源），读不到（非 cgroup 环境/单 tick 读取失败）回退 RSS——**守卫是保护性护栏，读不到不能打瞎，方向恒 fail-open**。
- 水位判定（进入/滞回/升级/回落全部分支）统一作用于采样值；`rssMib` 保留为真实 RSS 诊断字段（判 cgroup 时仍报 RSS，两者同屏可见）。
- cgroup 读取单源化：doctor-memory 的 `cgroupScopePaths`/`readCgroupMemoryMax` 迁出为 `src/infra/cgroup.ts`，新增 `readCgroupMemoryCurrent` 与 `cgroupCurrentSampler()`（运行期每 tick 现读，scope 解析进程内缓存），doctor-memory 与守卫共用——同一候选序同一解析，不养两份漂移。
- serve 装配注入采样缝；守卫关闭/非 cgroup 环境行为与现状逐字节一致。

### R2 可观测口径标注

- `status()` 新增 `measureMib`（判定输入）与 `source`（`"cgroup-current" | "rss"`）；`rssMib` 恒报真实 RSS。
- `/status` 水位行、提醒卡、L3 拒绝文本、diag 采集摘要、doctor 实时压力检查全部标注度量源与判定值——运营者看到的数字与内核执法口径一致，不再出现「守卫说正常、systemd 杀了进程」的解释成本。
- doctor memory 组：实时压力行显示 `measureMib（source）` + RSS 对照。

### R3 明确不做（记边界）

- PSI（`/proc/pressure/memory`）作为 critical 第二通道、`memory.stat` anon/file 细分：新增判定分支需上机观测数据支撑，另期评估（Pi 4 主线内核具备，缺依赖无正确性影响）。
- page cache 可回收性与「早触发偏保守」的权衡：执法量判定天然偏保守（cache 在真分配压力下内核会先回收），早告警 = 自救窗口更大，符合守卫定位；滞回带（3 进 5 出）+ 水位期纪律已在 BRD-054 防抖，L2 动作幂等无害。

## 3. 配置

无新增配置键、无 env 变更。度量源自动探测（cgroup 可读即用）；`memory.guardEnabled=0` 行为与现状逐字节一致不变。

## 4. 验收标准

- AC-1 cgroup 环境守卫按执法量判定：RSS 低于告警线而 `memory.current` ≥ 告警线 → 进入 high；≥ 上限 → critical。
- AC-2 读不到回退 RSS（fail-open）：采样返回 undefined → 判定量 = RSS，`source="rss"`，行为与 BRD-054 逐字节一致。
- AC-3 `rssMib` 恒报真实 RSS（判 cgroup 时两者不同值同屏可见）。
- AC-4 `/status` 水位行/提醒卡/L3 文本/diag/doctor 标注度量源；守卫关闭或缺席输出与现状一致。
- AC-5 doctor cgroup 限值对照行为不变（迁移零行为变化，既有测试兜底）。

## 5. 已知边界

- doctor 的 cgroup 限值对照在 CLI 进程里读的是 **doctor 自身**所在 cgroup——设备上交互式 shell 运行时通常不在 `minipibot.service` 单元内，限值对照以 serve 进程内守卫的实时压力与日志为准（BRD-054 遗留语境，本文档显式记录）。
- v1 `usage_in_bytes` 含不可回收 slab 的历史口径差异（v1 已是旧内核路径，Pi 4 主线走 v2）；守卫语义按「同执法量」处理不再细分。
