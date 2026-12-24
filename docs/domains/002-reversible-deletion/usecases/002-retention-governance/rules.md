# 业务规则：保留期与容量治理（retention-governance）

* **子领域：** 002-retention-governance（支撑域）
* **版本：** 1.0
* **作者：** ease Flow 1（BRD-045 分析）
* **最近更新：** 2026-12-24
* **需求来源：** [BRD-045](../../../../brd/045-reversible-delete-trash.md) R2、R6、R7

---

<a id="BR-012-retention-default-7"></a>
<a id="BR-013-capacity-eviction"></a>
<a id="BR-014-structural-root-registration"></a>

## 2. 业务规则定义（条件-行动）

### 2.1 约束规则（Constraints）

| 规则 ID | 规则名称 | 规则描述 | 适用用例 | 来源 |
|---------|---------|---------|---------|------|
| BR-013-capacity-eviction | 容量护栏驱逐 | `delete.trash.maxTotalMiB`（默认 0=关）启用时为硬上界：超限按 mtime 升序驱逐最旧条目整条删除；trash 不得成为无界写盘点 | UC-005 | BRD-045 R2 |
| BR-014-structural-root-registration | 结构化容器注册 | `trash` 注册进 STRUCTURAL_ROOTS：整树绝不误删、只清内部过期项（`approval-undo` 同款模式）；按既有准入契约补扫描守卫用例 | UC-004, UC-006 | BRD-045 R2 |

### 2.2 计算规则（Computations）

| 规则 ID | 规则名称 | 计算公式/算法 | 适用用例 | 来源 |
|---------|---------|--------------|---------|------|
| BR-012-retention-default-7 | 保留期与到期计算 | 条目到期时刻 = 入桶时刻 + retentionDays 天（默认 7，0=不启用 trash 语义即使 enabled）；到期由每日 tmp-cleanup 时刻整条物理删除 | UC-004 | BRD-045 R2/R6、D4 |

**详细规则说明：**

##### BR-012-retention-default-7: 保留期与到期计算

* **类型：** 计算（Computation）
* **描述：** 每个条目的存活期 = `retentionDays`（config `delete.trash.retentionDays`，缺省 7 天）。`retentionDays=0` 表示不启用 trash 语义——优先级高于 `enabled`（与 BR-005 统一口径：0 = 关，即使 enabled=true）。到期条目（内容 + manifest）在每日 tmp-cleanup 时刻整条物理删除。
* **决策权：** 数值由运营者配置；D4 推荐 7 天（`/undo` 10min 与 tmp 清理 3 天之间的量级跳升，覆盖「隔天发现误删」典型场景），**实现期确认**。
* **适用范围：** 所有 captured 条目。
* **例外：** `/undo` 卡面 10min 窗不参与本计算（独立语义，BR-009）；容量护栏驱逐不等保留期到（提前主动，BR-013）。
* **输入参数：** manifest 记录的入桶时刻、config retentionDays。
* **计算公式：** 到期时刻 = 入桶时刻 + retentionDays × 24h；清理时刻 ≥ 到期时刻 ⇒ 整条删除。
* **输出结果：** 条目状态迁移（captured → expired-purged）。
* **边界条件：** retentionDays=0（语义关）；启用前桶无目录；manifest 缺失条目按垃圾清理（无恢复价值）。
* **关联用例：** UC-004
* **备注：** 默认值待实现确认——若 Flow 2/3 改变默认值必须回流 Flow 1 更新本规则与 DDR/BRD 对应关系。

##### BR-013-capacity-eviction: 容量护栏驱逐

* **类型：** 约束（Constraint）+ 动作触发（超限触发驱逐）
* **描述：** `delete.trash.maxTotalMiB`（缺省 0=关，同 `tmp.maxTotalMiB` 模式）启用时是硬上界：桶内总占用（内容 + manifest）超限 → 按 mtime 升序从最旧条目开始整条驱逐，直至回落限内。trash 不得成为新的无界写盘点（Pi SD 保护约束）。
* **决策权：** 阈值由运营者配置；驱逐顺序为确定性规则（mtime 升序），无人工裁决。
* **适用范围：** 护栏启用时的所有条目；与保留期独立（可提前于到期驱逐）。
* **例外：** 护栏关闭（缺省）时无任何驱逐；单条目超限时该条目也出局（限值硬上界）。
* **触发条件：** 总占用检测超限（检测时机与清理/入桶路径共用，挂载点属 Flow 2）。
* **约束内容：** 驱逐顺序固定（最旧先出）；失败条目跳过续驱逐，诊断记录（fail-open 于护栏流程）。
* **违反后果：** 超限不驱逐 = SD 写盘无界风险；驱逐顺序不确定 = 恢复预期被破坏（最新条目必须最后被驱逐）。
* **关联用例：** UC-005
* **代码引用：** 模式先例 `src/ops/tmp-cleanup.ts`（tmp.maxTotalMiB 按 mtime 升序驱逐）——实现映射由 Flow 2/3 矩阵承载，此处仅业务语义。

##### BR-014-structural-root-registration: 结构化容器注册

* **类型：** 约束（Constraint）
* **描述：** `trash` 注册进 `src/ops/tmp-cleanup.ts` 的 `STRUCTURAL_ROOTS`：每日 tmp 清理对 `tmp/trash/` **整树绝不误删**、只清内部过期项（`approval-undo` 同款模式）；按既有准入契约补扫描守卫用例（`test/ops/tmp-cleanup-ledger.test.ts` 模式，新生产者准入账本）。
* **决策权：** 准入由 tmp-cleanup 准入契约裁决；本域承诺清理语义。
* **适用范围：** tmp-cleanup 全部清理路径（含容量护栏驱逐逻辑的执行面）。
* **约束内容：** 未注册前不得有任何对 trash 内部的清理行为；注册是 UC-004/UC-005 的硬前置。
* **违反后果：** 整树误删 = 可恢复承诺全体失效 + 用户数据丢失；守卫测试阻断（BRD-045 §5 守卫测试项）。
* **关联用例：** UC-004, UC-005, UC-006
* **备注：** 现有九容器清单（coding/wecom-attachments/tool-results/media/approval-undo/scripts/checkpoints/npm-cache/self-repair）+ trash = 第十个；approval-undo 目录在 R4 统一后退役（一次性迁移，旧快照自然过期）。

---

## 3. 约束条件

### 3.1 业务约束

* **恢复窗与保留期的一致预期：** 卡面承诺「保留 N 天」就必须 N 天内可恢复——保留期数值变更（需重启）不追溯已入桶条目的已公示天数时，卡面与实际必须以条目入桶时生效值为准。
  * **影响范围：** UC-001/UC-004/UC-008
  * **约束原因：** 决策信息不得虚假
  * **缓解措施：** manifest 记录入桶时刻；到期计算按条目级配置快照（具体机制 Flow 2 定）
### 3.2 技术约束

* **复用 tmp-cleanup 时刻：** 不新增定时器/常驻进程（R2 明示「每日随 tmp-cleanup 时刻」）。
* **symlink 绝不跟随：** 清理/驱逐遍历时同款纪律。

---

## 4. 成功标准

### 4.1 功能成功标准

* **到期即清：** 保留期届满条目在下一个清理时刻被整条删除。
  * **测量指标：** 行为测试——入桶时刻 + retentionDays 后触发清理，条目消失且无残留
  * **目标值：** 100%；验证：`npm test` 行为测试（保留期清理套件）
* **护栏生效：** maxTotalMiB 启用时超限必驱逐且顺序正确（最旧先出）。
  * **测量指标：** 行为测试——构造超限场景断言驱逐集合与顺序
  * **目标值：** 0 反例；验证：行为测试（容量护栏驱逐套件）
* **整树保护：** tmp 清理在任何场景下不整树删除 `tmp/trash/`。
  * **目标值：** 0 反例；验证：STRUCTURAL_ROOTS 扫描守卫用例

### 4.2 非功能成功标准

* **资源有界：** 桶占用 ≤ max(保留期自然上限, 容量护栏)；无新增常驻进程。

---

## 5. 规则依赖关系

### 5.1 规则依赖图

```text
BR-014-structural-root-registration → BR-012-retention-default-7 →（到期清理执行）
BR-014-structural-root-registration → BR-013-capacity-eviction →（护栏驱逐执行）
BR-012-retention-default-7 → BR-009-undo-dual-window（上游：恢复窗长度来源，见 001/rules.md）
BR-012-retention-default-7 ↔ BR-005-trash-off-identity（retentionDays=0 = 语义关，统一口径）
```

### 5.2 规则冲突

* **保留期到期 vs 容量驱逐**：两者都可终结条目——先到先得（到期按日历，驱逐按占用检测时机）；终态互斥由条目状态机单次结算保证（先到先得不被覆盖）。

---

## 6. 规则变更历史

| 版本 | 日期 | 变更内容 | 变更原因 | 变更人 |
|------|------|---------|---------|--------|
| 1.0 | 2026-12-24 | 初始版本（BRD-045 Flow 1 分析基线） | - | ease Flow 1 |

---

## 7. 附录

### 7.1 术语表

见 [domain-overview §4 统一语言](../../domain-overview.md)。

### 7.2 参考文档

* [BRD-045](../../../../brd/045-reversible-delete-trash.md)（R2/R6/R7、D4）
* [001-trash-capture/rules.md](../001-trash-capture/rules.md)（BR-005/BR-009 联动）
* [domain-overview](../../domain-overview.md)、[data-model](../../artifacts/data-model.md)

<!-- 文档追溯：本文件为 BR-012/013/014 提供与真实 ID 一致的显式锚点。 -->
