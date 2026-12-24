# 业务规则：恢复入口与可观测（restore-observability）

* **子领域：** 003-restore-observability（支撑域）
* **版本：** 1.0
* **作者：** ease Flow 1（BRD-045 分析）
* **最近更新：** 2026-12-24
* **需求来源：** [BRD-045](../../../../brd/045-reversible-delete-trash.md) R5/R6/R7

---

<a id="BR-016-restore-operator-only"></a>
<a id="BR-017-no-silent-overwrite"></a>
<a id="BR-018-purge-guardrails"></a>
<a id="BR-019-config-restart-gate"></a>
<a id="BR-020-off-state-disclosure"></a>

## 2. 业务规则定义（条件-行动）

### 2.1 约束规则（Constraints）

| 规则 ID | 规则名称 | 规则描述 | 适用用例 | 来源 |
|---------|---------|---------|---------|------|
| BR-016-restore-operator-only | 恢复仅运营者 | 恢复入口=宿主固定 slash（`/trash list`/`/trash restore <id>`，不经模型）与 CLI（`minipibot trash list|restore|purge`）；仅单聊管理员/运营者；模型侧**无** restore 工具，模型只可引导管理员用 `/trash` | UC-007, UC-008, UC-009 | BRD-045 R5 |
| BR-017-no-silent-overwrite | 恢复不静默覆盖 | 恢复时目标已存在 → 拒并列冲突（不覆盖）；原目录层级已不存在 → 重建后恢复；恢复失败条目保持 captured（先落位后结算，无半恢复） | UC-008 | BRD-045 R5 |
| BR-018-purge-guardrails | 清除护栏 | CLI purge 默认 dry-run，`--yes` 才实删（非 TTY 无 `--yes` 拒绝）；服务存活时 purge 拒绝（防与内存态互踩，`session clear` 先例） | UC-009 | BRD-045 R5 |
| BR-019-config-restart-gate | 配置需重启 | trash 开关语义属门禁面（影响审批执行语义），需重启生效（同 `approval.*` 口径，不做热键）；schema fail-closed；`MINIPIBOT_TRASH_*` env 覆盖键命名实现时与 runtime-config 既有惯例对齐 | UC-001, UC-004, UC-005, UC-010 | BRD-045 R6 |

### 2.2 推断规则（Inferences）

| 规则 ID | 规则名称 | 规则逻辑 | 适用用例 | 来源 |
|---------|---------|---------|---------|------|
| BR-020-off-state-disclosure | 未启用态明示 | 若 trash 未启用（off / retentionDays=0）→ `/status` Trash 行与 doctor 体检组明示「未启用」（合法稳态，不报 error）；若启用 → /status 四要素（enabled/保留期/条目数与占用/最近恢复时刻）+ doctor 三项（目录可写性/EXDEV 预检/容量护栏状态） | UC-007, UC-010 | BRD-045 R7 |

**详细规则说明：**

##### BR-016-restore-operator-only: 恢复仅运营者

* **类型：** 约束（Constraint）
* **描述：** 恢复改变文件系统事实，属运营者决定。入口仅两类：宿主固定 slash 命令（`/trash list`、`/trash restore <id>`，内容不经模型生成——`src/ops/ops.ts` 同族）与 CLI（`minipibot trash list|restore|purge`）。均限单聊管理员/运营者。模型侧**不注入**任何 restore/条目操作工具；模型回复可引导管理员使用 `/trash`。
* **决策权：** 运营者/管理员独占；无任何模型、worker、自动化路径可恢复。
* **适用范围：** 全部恢复动作（含方向 2 后继者继承本约束）。
* **例外：** 无——`/undo` 10min 卡面撤销是审批域既有能力（BR-009），不是模型侧恢复工具。
* **触发条件：** 任何恢复请求。
* **约束内容：** 模型侧工具清单中不得出现 trash 条目寻址能力（e2e 装配断言可验证：off 与 on 两种状态下工具可见性均不含 trash 恢复工具）。
* **违反后果：** 模型获得恢复能力 = 越权改写文件系统事实 + 绕过运营者裁决。
* **关联用例：** UC-007, UC-008, UC-009

##### BR-017-no-silent-overwrite: 恢复不静默覆盖

* **类型：** 约束（Constraint）
* **描述：** 恢复执行时目标路径已存在 → 拒绝并列冲突明细（不静默覆盖）；原目录层级已不存在 → 按 manifest 重建层级后恢复。恢复动作「先落位、后结算」：落位失败时条目保持 captured，绝不出现半恢复（部分文件回原路径、部分仍在桶内）。
* **决策权：** 冲突的最终处置人是管理员本人（显式处置后重试）。
* **例外：** 无——「覆盖恢复」不在任何允许集合内。
* **触发条件：** `/trash restore <id>` 执行。
* **约束内容：** 多条目指向同一原路径先后恢复时，第二笔必然冲突（第一笔已占位）——按本规则拒并列冲突，运营者显式裁决。
* **违反后果：** 静默覆盖 = 二次数据丢失（恢复动作本身造成伤害）。
* **关联用例：** UC-008

##### BR-018-purge-guardrails: 清除护栏

* **类型：** 约束（Constraint）
* **描述：** `minipibot trash purge` 默认 dry-run（只报告将删清单与释放量，同 `session prune` 口径）；`--yes` 才实删，非 TTY 无 `--yes` 拒绝（confirmDestructive 纪律）；服务存活时 purge 拒绝（防与内存态互踩，`session clear` 先例——先 stop 再 purge）。
* **决策权：** 运营者（显式双重确认：--yes + 服务停止）。
* **触发条件：** CLI purge 调用。
* **违反后果：** 服务存活实删 = 内存态与磁盘互踩（pid/句柄竞争、恢复窗口被误清）。
* **关联用例：** UC-009

##### BR-019-config-restart-gate: 配置需重启

* **类型：** 约束（Constraint）
* **描述：** `delete.trash.enabled/retentionDays/maxTotalMiB/roots` 属门禁面配置（影响审批执行语义），**需重启生效**（同 `approval.*` 口径，不做热键）；schema fail-closed（loadConfig 拒非法格式）；`MINIPIBOT_TRASH_*` env 覆盖键命名在实现时与 `src/config/runtime-config.ts` 既有惯例对齐（BRD-045 明示）。
* **决策权：** 运营者配置；仓库配置惯例所有格式裁决。
* **触发条件：** 配置变更。
* **关联用例：** UC-001, UC-004, UC-005, UC-010

##### BR-020-off-state-disclosure: 未启用态明示

* **类型：** 推断（Inference）
* **描述：** 若 trash 未启用（enabled=false 或 retentionDays=0）→ `/status` Trash 行与 doctor 体检组**明示「未启用」**（D3 默认关是合法稳态，不报 error、不渲染空清单误导）；若启用 → `/status` 显示 enabled/保留期/当前条目数与占用/最近恢复时刻；doctor 体检三项：trash 目录可写性、EXDEV 跨设备回退路径预检（同卷性启动时验证并落诊断——不在首删时才发现）、容量护栏状态。
* **前提条件：** /status 或 doctor 触发。
* **结论：** 按启用态输出对应观测集合。
* **优先级：** off 明示优先于一切体检项（off 态不做可写性/EXDEV 检查——无对象）。
* **关联用例：** UC-007, UC-010

---

## 3. 约束条件

### 3.1 业务约束

* **恢复能力不可被模型借道：** 模型引导恢复只到「告诉管理员命令」为止；不得代发、不得伪造回执。
  * **影响范围：** UC-007/UC-008
  * **约束原因：** 恢复改变文件系统事实，必须运营者亲手（R5 决策语义）
  * **缓解措施：** 模型无工具（BR-016）+ 宿主直答入口主体校验
### 3.2 技术约束

* **CLI 懒加载不变量：** trash CLI 命令不得加载 Pi SDK（BRD-016 冷启动守卫）。
* **宿主直答不经 LLM：** `/trash` 命令走 ops 固定命令族（零模型调用）。

---

## 4. 成功标准

### 4.1 功能成功标准

* **恢复可靠：** captured 条目经 `/trash restore` 成功恢复率（排除显式冲突与运营者放弃）100%，且恢复后内容与原始删除前逐字节一致。
  * **测量指标：** 行为测试——入桶→恢复往返；层级重建分支；冲突分支
  * **目标值：** 100%（往返一致）；0 例静默覆盖
  * **验证方法：** `npm test` 行为测试（恢复冲突套件：目标已存在拒、层级缺失重建，BRD-045 §5）
* **护栏有效：** purge 在服务存活时 100% 拒绝；无 `--yes` 100% dry-run。
  * **验证方法：** 行为测试 + CLI 测试
* **可观测齐全：** on 态 /status 四要素与 doctor 三项全部出现；off 态明示未启用。
  * **验证方法：** e2e 装配断言 + doctor 体检测试

### 4.2 非功能成功标准

* **安全：** 模型侧工具清单 0 个 trash 条目操作工具（off/on 两态均然）。
* **可用性：** `/trash list` 输出 ≤ 一屏摘要（20 条内）；冲突回执含下一步建议。

---

## 5. 规则依赖关系

### 5.1 规则依赖图

```text
BR-019-config-restart-gate → BR-020-off-state-disclosure（启用态判定来源）
BR-016-restore-operator-only → BR-017-no-silent-overwrite（入口收口后约束执行细节）
BR-018-purge-guardrails → BR-016-restore-operator-only（同一运营者入口族）
BR-005-trash-off-identity（上游，001/rules.md）→ BR-020-off-state-disclosure
```

### 5.2 规则冲突

* **BR-016 与 BR-009**：`/undo`（10min）与 `/trash restore`（N 天）双入口并存——语义分层不冲突：`/undo` 是审批域卡面撤销（既有），`/trash restore` 是运营者恢复；终态结算互斥由条目状态机保证。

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

* [BRD-045](../../../../brd/045-reversible-delete-trash.md)（R5/R6/R7）
* [domain-overview](../../domain-overview.md)、[data-model](../../artifacts/data-model.md)
* 关联 BRD：014（/undo 前身与双窗）、016（CLI 懒加载）

<!-- 文档追溯：本文件为 BR-016/017/018/019/020 提供与真实 ID 一致的显式锚点。 -->
