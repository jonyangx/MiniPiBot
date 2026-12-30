# BRD-054：运行时内存预算守卫（Memory Guard——水位告警、空闲降载与编码委派限流）

| 项 | 内容 |
|---|---|
| 项目 | MiniPiBot |
| 状态 | 已实现（2026-12-30，L1/L2 缺省开、L3 缺省关） |
| 日期 | 2026-12-30（提出并实现） |
| 来源 | 维护者版本规划（2026-12-30）：资源预算表全部为估算、Pi 上唯一防线是 systemd MemoryMax——进程在 OOM 前**毫无感知与自救**；AGENTS.md 主要风险第 2 条「OOM 杀进行中会话」没有进程内护栏承接 |
| 目标用户 | 运营者（告警卡推送 `/status` 可见）；管理员（L3 限流时的可读拒绝文案） |
| 需求一句话 | 复用 60s sweeper 与既有 HealthMonitor 观测，加进程内水位判定与三级动作阶梯：告警 → 回收空闲会话 → （显式开启时）拒绝新编码委派，把「估算护栏」升级为「代码护栏」，systemd MemoryMax 之前给进程留出自救窗口。 |
| 架构边界 | 新增 `src/ops/memory-guard.ts` 单点；config `memory.*` 四键（需重启）；装配零新工具面、零 prompt 变化（缺省行为不变——L1/L2 只在超水位时生效，纯收紧性动作，与工具熔断/轮超时同列「保护性护栏缺省开」）；不替代 systemd 护栏（MemoryHigh/MemoryMax 仍是最终防线） |
| 关联 | BRD-049 R4（sweeper 挂缝先例 + 提醒卡模式）、BRD-038/052（同水位期一次提醒 + 重试封顶防毒丸先例）、BRD-017（会话 JSONL 持久化——降载后重开恢复的前提）、diagnostics（events.jsonl 采集点扩展） |

---

## 1. 根因

- **RC1 唯一防线在进程外**：Pi 4 内存护栏（MemoryHigh=350M/MemoryMax=450M）是 systemd cgroup 语义——超 MemoryMax 直接 cgroup OOM kill，进程没有日志、没有推送、没有清理机会；进行中会话轮与在途编码委派全部丢失（AGENTS.md「主要风险」）。
- **RC2 观测不闭环**：HealthMonitor 已有 1min RSS 采样与 /status 呈现，但只观测不动作——「贴近 200MB 预算线」是文档里的注释，不是运行时行为。
- **RC3 降载手段已存在但从不被内存触发**：`router.retireAllIdle()` 因记忆/SOUL 变更、热键 reload 而触发，内存压力从不触发它；空闲会话是进程内最大的可回收内存面（每会话含 transcript 缓冲与扩展状态），且 JSONL 持久化使回收完全可逆。
- **RC4 配置漂移无人核对**：运营者改 systemd 单元后 `memory.maxMib` 水位可能高于 cgroup 限值——护栏形同虚设且无人发现。

## 2. 方案（L0–L3 动作阶梯）

水位判定挂既有 60s sweeper（`MemoryGuard.tick()`，与 `health.sample()` 相邻），滞回防抖：

- **水位**：`warnMib`（缺省 300）与 `maxMib`（缺省 400）——按 systemd 建议值推导（warn = MemoryHigh−50、max = MemoryMax−50）；`maxMib ≥ warnMib + 16` fail-closed（config loader 拒绝，16 = 滞回带）。
- **滞回**：进入 high 需连续 3 个采样点 ≥ warn（3 分钟）；回落需连续 5 个采样点 < warn−16（5 分钟）；进入 critical 立即（安全优先，不等连续确认）。

### L1 告警（high）

- `log.warn` + diag events（`memory-pressure` 采集点）+ 推送提醒卡（推送目标回落 `WECOM_NOTIFY_CHATID`，与 orca/ease/task 桥同先例；无目标时仅日志）。
- **同一水位期同一档位只推一次**；推送失败重试封顶 3 次（防毒丸，ease 桥先例）；回落不推恢复卡（低噪声纪律——恢复在 `/status` 与日志可见）。

### L2 降载（进入 high/critical 时）

- `router.retireAllIdle()` 回收全部空闲会话（`pending>0 || running` 的在途会话不受影响——router 既有语义）；会话 JSONL 持久化，下条消息自动重建。
- 升级 critical 时再执行一次（压力加重继续卸载）。
- **不做**：GC 提示（不可靠）、杀在途轮（BRD-049 红线）、降 compaction（装配不变量）。

### L3 限流（critical 且 `memory.shedCoding` 显式开启，缺省关）

- 新编码委派（`pi_code_agent` 工具入口）返回可读拒绝文本：内存临界 + 稍后重试指引 + `/status` 续查；模型可向用户转述，整轮不异常。
- **边界（诚实声明）**：管理员显式发起的 `/code` 命令与外部引擎不受 L3 拦截（人是最终决策者，告警卡已提醒）；附件下载已有 100MiB 上限与 2 并发护栏，不重复设防。
- 缺省关的原因：L3 是用户可见的行为改变，与项目「fail-closed opt-in」纪律对齐（trash/task-notify/orca 桥同列）；L1/L2 是纯保护性动作，与工具熔断/轮超时同列「缺省开」。

## 3. 配置（`memory.*` 需重启）

| 键 | env | 缺省 | 说明 |
|---|---|---|---|
| `memory.guardEnabled` | `MINIPIBOT_MEMORY_GUARD` | `1` | 守卫总开关（`0` = 现状逐字节一致，systemd 为唯一防线） |
| `memory.warnMib` | `MINIPIBOT_MEMORY_WARN_MIB` | `300` | 告警线（128..4096） |
| `memory.maxMib` | `MINIPIBOT_MEMORY_MAX_MIB` | `400` | 临界线（≥ warn+16 fail-closed） |
| `memory.shedCoding` | `MINIPIBOT_MEMORY_SHED_CODING` | `0` | L3 拒新编码委派开关 |

## 4. 验收（AC）

- **AC-1** 水位判定：连续 3 tick ≥ warn → high（retire 恰一次 + 告警恰一次）；单 tick 超线后回落 → 不进入 high；连续 5 tick < warn−16 → 恢复 ok，新水位期可重新告警。
- **AC-2** 临界：任一 tick ≥ max → 立即 critical（再次 retire）+ critical 档告警；`shedCoding` 开时 `codingShedReason()` 返回文本，关时恒 undefined。
- **AC-3** 推送韧性：notify 拒绝（失败）→ 同水位期重试至多 3 次后放弃（仅日志）；成功后同档位不再重推。
- **AC-4** 工具缝：`createPiCodeAgentTool` 注入 `guard` 时拒绝文本直达（run 回调零调用、零任务记录）；未注入时行为与现状逐字节一致。
- **AC-5** doctor：`memory` 体检组——off 单行 info；on 展示水位；cgroup MemoryMax 可读时 maxMib ≥ cgroup 限值 → error（护栏无效）、余量 <10% → warn；非 cgroup 环境跳过不误报。
- **AC-6** /status：守卫启用时健康报告含内存水位行（正常/高压/临界三态），守卫关闭或缺席时输出与现状一致。

## 5. 已知边界与后续

- 观测粒度 60s（sweeper 档）：临界进入最迟延迟一个采样周期——可接受（systemd 仍在兜底）。
- 三点实测（AGENTS.md「上机待办」）的观测面由 HealthMonitor 1min 采样 + 现有启动/轮完成日志覆盖，本档不另建。
- L3 当前只覆盖 `pi_code_agent`；`shell_task` / 工作单若实测中成为压力源，另期扩（先观测再收紧）。
- cgroup v1/v2 双读法（单元自身节点优先——经 `/proc/self/cgroup` 解析 scope；根节点回退），`max`/超大哨兵值视为不限。
- **度量对齐缺口（第一性原理评审 2026-12-30 记录）**：内核 cgroup OOM 执法量 = RSS + page cache + kernel memory（`memory.current`），守卫观测量是进程自报 RSS——文件密集型负载下 page cache 可使 cgroup 用量显著高于 RSS，进程可能在自报水位未触线时被内核先杀。守卫定位是「自救窗口」而非 OOM 预测器（systemd 仍是最终防线）；v2 内核对齐信号 `memory.pressure`（PSI，kernel 4.20+）与 `memory.stat` anon/current 为后续增强候选（Pi 4 主线内核具备，另期评估，先观测再收紧）。
