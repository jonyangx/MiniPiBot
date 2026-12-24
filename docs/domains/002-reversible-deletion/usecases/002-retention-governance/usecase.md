# 用例：保留期与容量治理（retention-governance）

> 子领域：002-retention-governance（支撑域）。规则详情见 [rules.md](rules.md)。需求来源：[BRD-045 R2](../../../../brd/045-reversible-delete-trash.md)。

---

<a id="UC-004"></a>
## UC-004 过期 trash 条目每日定时清理

### 1. 头部与元数据

* **用例 ID：** UC-004
* **用例名称：** 清理保留期届满的 trash 条目（Purge Expired Trash Entries Daily）
* **版本：** 1.0
* **作者：** ease Flow 1（BRD-045 分析）
* **最近更新：** 2026-12-24

### 2. 核心信息

* **主要参与者：** tmp 治理机制（每日 tmp-cleanup 时刻驱动，无人工）
* **次要参与者：** 运营者（保留期配置所有者）；树莓派设备（SD 写盘受益方）
* **目标：** 让 trash 有界：保留期届满的条目（含 manifest）被每日例行物理删除，trash 不无限增长。
* **层级：** User-Goal（系统目标）
* **决策与授权：** 保留期数值 = 运营者配置（缺省 7 天，D4 推荐）；清理执行 = tmp-cleanup 既有时刻机制；无人工介入点。

### 3. 上下文与触发器

* **触发器：** 每日 tmp-cleanup 时刻（`MINIPIBOT_TMP_CLEANUP_HOUR`，缺省 4 点）例行运行。
* **前置条件：** trash 启用（enabled=true 且 retentionDays>0）且桶内存在条目；条目有 manifest 记录的入桶时刻。
* **后置条件（成功保证）：**
    * 保留期届满的条目**整条**（内容 + manifest）物理删除，不残留半条目。
    * 未届满条目不受影响；STRUCTURAL_ROOTS 整树保护持续有效（清理只动条目内部，绝不整树删除 trash）。
    * 清理动作可观测（诊断日志；/status 条目数变化）。

---

### 4. 场景与流程

#### 4.1 主成功场景（基础流程）

1. **系统（tmp-cleanup）：** 到达每日清理时刻，遍历 `<stateDir>/tmp/trash/` 内部条目（trash 已注册 STRUCTURAL_ROOTS，本层只清内部）。（Use BR-014）
2. **系统：** 对每个条目按 manifest 入桶时刻计算保留到期（入桶时刻 + retentionDays）。（Use BR-012）
3. **系统：** 届满条目整条物理删除（内容 + manifest 一起），记录 TrashEntryExpired。
4. **系统：** 未届满条目跳过；输出清理统计（清了几条、释放多少字节）进诊断。

#### 4.2 备选流程（Alternative Flows）

* **2a. retentionDays=0：** trash 语义整体不启用（与 BR-005 联动）——桶不应存在条目；若因开关切换残留，按届满处理清空（安全侧：不留永久积压）。
* **3a. 条目 manifest 缺失/损坏：** 不构成有效条目——按届满垃圾清理（无恢复价值），并在诊断中记录异常条目路径。

#### 4.3 异常流程（错误处理）

* **3b. 单个条目删除失败（权限/占用）：** 跳过该条目继续其余条目；诊断记录失败清单；下轮重试（fail-open 于清理流程，不阻断其他 tmp 清理职责）。
* **1a. trash 目录不存在：** 零动作（off 态或尚无删除发生）——不得创建目录（创建是启用态入桶行为的职责）。

#### 4.4 结果观察点（Outcome Observations）

| 观察点 | 调用者所见 | 业务状态改变 | 允许的副作用 | 禁止的副作用 |
|---|---|---|---|---|
| 成功清理 | 诊断日志统计（无打扰） | 届满条目消失 | 释放磁盘 | 不得动未届满条目；不得整树删除 trash |
| 全部未届满 | 零清理统计 | 无变化 | 无 | 不得为「清理」而提前驱逐 |

---

### 5. 其他要求

* **关键业务规则：** BR-012-retention-default-7、BR-014-structural-root-registration —— 参见 [rules.md](rules.md)
* **非功能性需求：**
    * **资源：** 清理是每日例行，不新增常驻进程（复用 tmp-cleanup 时刻）。
    * **时序：** 与 `/undo` 10min 窗无关（清理只看保留期，不管卡面窗——卡面窗到期由 approval-undo 语义处理，BR-009）。
* **未决问题 / 备注：** 保留期默认 7 天为 D4 推荐值，实现期确认（Flow 2 落默认值并在 doctor 反映）。

---

<a id="UC-005"></a>
## UC-005 trash 容量护栏驱逐

### 1. 头部与元数据

* **用例 ID：** UC-005
* **用例名称：** 容量超限时驱逐最旧条目（Evict Oldest Entries on Capacity Overflow）
* **版本：** 1.0
* **作者：** ease Flow 1（BRD-045 分析）
* **最近更新：** 2026-12-24

### 2. 核心信息

* **主要参与者：** tmp 治理机制（护栏逻辑，随清理/入桶时机执行）
* **次要参与者：** 运营者（护栏阈值配置者）
* **目标：** trash 总占用超过 `delete.trash.maxTotalMiB` 时按 mtime 升序驱逐最旧条目，保证 trash 永不成为新的无界写盘点（Pi SD 保护约束）。
* **层级：** Sub-function
* **决策与授权：** 阈值 = 运营者配置（缺省关）；驱逐顺序 = mtime 升序（最旧先出，确定性规则，无人工裁决）。

### 3. 上下文与触发器

* **触发器：** 护栏启用（maxTotalMiB>0）且桶内总占用超限；检查时机与 UC-004 清理/入桶路径共用（具体挂载点属 Flow 2）。
* **前置条件：** 护栏启用；能统计桶内条目总占用（含 manifest）。
* **后置条件（成功保证）：** 总占用回落到限内；被驱逐的是 mtime 最旧条目；驱逐可观测（TrashCapacityEvicted + 诊断）。

---

### 4. 场景与流程

#### 4.1 主成功场景（基础流程）

1. **系统：** 检测桶内总占用（条目内容 + manifest）超过 maxTotalMiB。
2. **系统：** 按 mtime 升序排列条目，从最旧开始逐条整条驱逐（内容 + manifest），直至回落限内。（Use BR-013）
3. **系统：** 记录驱逐清单与释放量进诊断。

#### 4.2 备选流程（Alternative Flows）

* **2a. 单条目本身就超限：** 驱逐至该条目也出局（限值是硬上界；运营者收到诊断提示调大阈值或缩短保留期）。

#### 4.3 异常流程（错误处理）

* **2b. 驱逐中途失败：** 与 UC-004 异常同口径——跳过失败条目继续，诊断记录，下轮重试；不得因护栏失败放弃其他条目驱逐。

#### 4.4 结果观察点（Outcome Observations）

| 观察点 | 调用者所见 | 业务状态改变 | 允许的副作用 | 禁止的副作用 |
|---|---|---|---|---|
| 驱逐成功 | 诊断记录 | 最旧条目消失 | 释放磁盘至限内 | 不得驱逐最新条目（顺序固定）；不得放弃限位 |
| 护栏关闭（缺省） | 无护栏行为 | 无 | 无 | 关闭时不得有任何驱逐 |

---

### 5. 其他要求

* **关键业务规则：** BR-013-capacity-eviction —— 参见 [rules.md](rules.md)
* **非功能性需求：**
    * **资源：** 护栏缺省关（同 `tmp.maxTotalMiB` 模式）；启用后是硬上界。
    * **可观测：** doctor 体检项含容量护栏状态（R7）。
* **未决问题 / 备注：** 无。

---

<a id="UC-006"></a>
## UC-006 trash 结构化容器注册与清理准入

### 1. 头部与元数据

* **用例 ID：** UC-006
* **用例名称：** 将 trash 注册为受保护结构化容器（Register Trash as Structural Root）
* **版本：** 1.0
* **作者：** ease Flow 1（BRD-045 分析）
* **最近更新：** 2026-12-24

### 2. 核心信息

* **主要参与者：** 本域（作为 tmp-cleanup STRUCTURAL_ROOTS 准入契约的客户）
* **次要参与者：** tmp-cleanup 所有者（契约方）；守卫测试（准入契约的执行者）
* **目标：** trash 进入 `STRUCTURAL_ROOTS` 集合——tmp 清理对 `tmp/trash/` 整树绝不误删、只清内部过期项（`approval-undo` 同款模式），并按既有准入契约补扫描守卫用例。
* **层级：** Sub-function
* **决策与授权：** 准入由 tmp-cleanup 准入契约裁决（新生产者准入 + 扫描守卫测试）；本域提供清理语义（哪些内部项可清）。

### 3. 上下文与触发器

* **触发器：** trash 启用并首次创建 `tmp/trash/`（启用前目录不创建，BR-005）。
* **前置条件：** 满足 tmp-cleanup 新生产者准入契约（STRUCTURAL_ROOTS 八容器绝不整树删除的既有账本 + 扫描守卫 `test/ops/tmp-cleanup-ledger.test.ts` 模式）。
* **后置条件（成功保证）：** 每日 tmp 清理绝不整树删除 trash；trash 内部过期项按 UC-004/UC-005 语义清理；扫描守卫用例覆盖 trash 容器。

---

### 4. 场景与流程

#### 4.1 主成功场景（基础流程）

1. **系统（本域）：** trash 启用后创建/维护 `tmp/trash/`，并向 STRUCTURAL_ROOTS 注册（实现侧集合更新）。
2. **系统（tmp-cleanup）：** 例行清理遇到 `trash` 根 → 整树保护，只按本域清理语义处理内部条目。
3. **测试（守卫）：** 扫描守卫用例断言 trash 在受保护容器集合内（新生产者准入账本）。（Use BR-014）

#### 4.2 备选流程 / 异常流程

* **1a. off 态：** 目录不创建、不注册无效条目；STRUCTURAL_ROOTS 中注册是静态代码事实，off 只是不触发（注册本身无害——集合是清理时的保护名单）。
* **3a. 守卫测试失败（trash 未注册）：** 阻断合并——准入契约要求 trash 成为受保护容器是 UC-004/UC-005 的前置。

#### 4.4 结果观察点（Outcome Observations）

| 观察点 | 调用者所见 | 业务状态改变 | 允许的副作用 | 禁止的副作用 |
|---|---|---|---|---|
| 注册生效 | 守卫测试绿 | trash 受整树保护 | 内部条目按期清理 | tmp 清理不得整树删除 trash |
| 未注册 | 守卫测试红（阻断） | — | — | 不得在未准入时清理 trash 内部 |

---

### 5. 其他要求

* **关键业务规则：** BR-014-structural-root-registration —— 参见 [rules.md](rules.md)
* **非功能性需求：**
    * **可验证：** 守卫测试（`test/ops/tmp-cleanup-ledger.test.ts` 同款模式）覆盖 trash 容器（BRD-045 §5 守卫测试项）。
* **未决问题 / 备注：** STRUCTURAL_ROOTS 现有九容器（coding/wecom-attachments/tool-results/media/approval-undo/scripts/checkpoints/npm-cache/self-repair）；trash 为新增第十个（实现期确认最终清单）。
