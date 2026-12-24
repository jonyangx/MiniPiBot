# 业务规则：删除暂存与边界判定（trash-capture）

* **子领域：** 001-trash-capture（核心域）
* **版本：** 1.0
* **作者：** ease Flow 1（BRD-045 分析）
* **最近更新：** 2026-12-24
* **需求来源：** [BRD-045](../../../../brd/045-reversible-delete-trash.md) R1/R3/R4、§3 D2、§4 红线

---

<a id="BR-001-safety-root-boundary"></a>
<a id="BR-002-protected-never-trash"></a>
<a id="BR-003-never-auto-allow"></a>
<a id="BR-004-no-channel-deny"></a>
<a id="BR-005-trash-off-identity"></a>
<a id="BR-006-symlink-body-capture"></a>
<a id="BR-007-card-recoverable-annotation"></a>
<a id="BR-008-classifier-order-unchanged"></a>
<a id="BR-009-undo-dual-window"></a>
<a id="BR-010-cross-device-fallback"></a>
<a id="BR-011-capture-fail-closed"></a>

## 2. 业务规则定义（条件-行动）

### 2.1 约束规则（Constraints）

| 规则 ID | 规则名称 | 规则描述 | 适用用例 | 来源 |
|---------|---------|---------|---------|------|
| BR-001-safety-root-boundary | 安全根边界 | trash 化仅当删除目标 realpath 落在声明安全根内（内置根 ∪ 追加根）；判定拒越界与 symlink 逃逸；根外维持现状语义 | UC-001, UC-002, UC-003 | BRD-045 R3、D2 |
| BR-002-protected-never-trash | 受保护目标永不 trash 化 | 敏感目标全集（SENSITIVE_PATTERNS）、硬拒清单、平台系统路径（`/etc`/`/usr`/`C:\Windows` 等）、声明根外任意路径：任何配置不可越，删除照现行语义拒绝或明示不可恢复 | UC-001, UC-002 | BRD-045 R3、§4.1 |
| BR-003-never-auto-allow | 删除类永不自动放行 | trash 不解锁 autoAllow：信封/规则/reviewer 对删除类排除原样；审批卡照出，只有人工批准能执行 | UC-001, UC-002 | BRD-045 R4、§4.2 |
| BR-004-no-channel-deny | 无交互通道仍拒绝 | 编码子会话、shell_task、worker 委派在无人工通道时对删除仍 deny（fail-closed）；不给任何路径「无人工确认自动删除」能力 | UC-002 | BRD-045 R4、§4.3 |
| BR-005-trash-off-identity | off 恒等语义 | `delete.trash.enabled=false`（或 `retentionDays=0`）时全链路行为与现状逐字节一致：物理删除、无可恢复标注、`/undo` 维持现快照实现、trash 目录不创建 | UC-001, UC-003 | BRD-045 R6、D3 |
| BR-006-symlink-body-capture | 符号链接本体化 | 对 symlink 仅本体 trash 化（unlink 级别），链接目标绝不跟随（同 tmp-cleanup 与附件围栏纪律） | UC-001 | BRD-045 R1 |
| BR-008-classifier-order-unchanged | 分类器顺序不动 | 判定顺序保持 元字符→硬拒→敏感→白名单→只读→autoAllow→reviewer→人工卡；trash 只作用于人工批准之后的执行层 | UC-001, UC-002 | BRD-045 R4、§4.4 |
| BR-009-undo-dual-window | 双窗叠加 | `/undo` 卡面撤销窗维持 10min 不变，其下叠加 N 天 trash 运营者恢复窗；`/undo` 快照改经 trash 原语（快照即条目）；approval-undo 目录一次性迁移，旧快照随窗口自然过期不做数据迁移 | UC-001 | BRD-045 R4 |
| BR-010-cross-device-fallback | 跨设备回退 | 同卷 `rename` 直达；跨设备（EXDEV）回退 copy + 校验 + unlink；win32 走平台层 move/原子替换单点（BRD-032）；校验失败不得产生半删除状态 | UC-001 | BRD-045 R1 |
| BR-011-capture-fail-closed | 入桶失败即删除失败 | trash 化执行失败（移动与回退均失败、manifest 写入失败）时，删除命令按失败处理、目标保留原状；绝不回退为物理删除，不留半迁移状态 | UC-001 | A1 显式假设（BRD 未显式写失败分支；按仓库 fail-closed 惯例给出，Flow 2 确认） |
| BR-015-roots-union-append | 追加根只增不减 | config `delete.trash.roots` 追加安全根：union 语义只增不减、路径需重启生效（同 `bash.sensitivePatterns` 口径）；不覆盖内置根，不可用于放开受保护目标 | UC-001, UC-002 | BRD-045 R3/R6 |

### 2.2 推断规则（Inferences）

| 规则 ID | 规则名称 | 规则逻辑 | 适用用例 | 来源 |
|---------|---------|---------|---------|------|
| BR-007-card-recoverable-annotation | 卡面可恢复性标注 | 若目标界内且 trash 启用 → 卡面追加「♻ 可恢复：trash 保留 N 天（ID `<id>`）」；否则（界外/裁决失败）→ 明示「不可恢复」；off → 不追加任何标注 | UC-001, UC-002, UC-003 | BRD-045 R4 |

**详细规则说明：**

##### BR-001-safety-root-boundary: 安全根边界

* **类型：** 约束（Constraint）
* **描述：** trash 化生效的必要条件是删除目标的 realpath 落在声明安全根内。安全根 = 内置根 ∪ 追加根。内置根（缺省集）：当前任务 workspace（realpath）、`<stateDir>` 下既有业务容器（STRUCTURAL_ROOTS 各根）、Orca 数据根（路径单源 `orca.userDataPath`，实际布局实现期实测钉死——D5）。边界判定用 realpath 消符号链接，拒越界、拒 symlink 逃逸（`confineAttachmentImage` 围栏同款语义）。
* **决策权：** 内置根集由宿主单源定义；追加根由运营者经 config 声明；任何一方都不可放开 BR-002 的受保护集合。
* **适用范围：** 所有经门禁链的人工批准删除执行层；不适用于模型/worker 直接路径（本就无此路径）。
* **例外：** 无——根外一律 `outside-root`。
* **触发条件：** 删除类命令进入执行层（人工批准后）或影响预览裁决（卡面）。
* **约束内容：** 判定输入必须是消 symlink 后的 realpath；判定失败（悬挂链接等）按不可恢复处理（fail-closed）。
* **违反后果：** 越界入桶 = 安全事件（恢复能力泄漏到根外路径）；必须以构造越界/逃逸样例做守卫测试（BRD-045 §5 开发守卫规范）。
* **关联用例：** UC-001, UC-002, UC-003
* **备注：** D2 拍板「有界：仅声明安全根内」；根外误删的恢复不依赖 trash 兜底（那是备份/快照域）。**关联 DDR-001**（[decisions/001-bounded-safety-roots.md](../../decisions/001-bounded-safety-roots.md)）。

##### BR-002-protected-never-trash: 受保护目标永不 trash 化

* **类型：** 约束（Constraint）
* **描述：** 敏感目标全集（SENSITIVE_PATTERNS，union 语义）、硬拒清单（如 `dd` 系统级不可逆族）、平台系统根（`/etc`/`/usr`/`C:\Windows` 等）、声明根外任意路径——这些目标的删除在任何开关/配置状态下照现行语义拒绝（敏感/硬拒先行不可放行）或维持现状明示不可恢复；trash 化不给它们开任何口子。
* **决策权：** 宿主安全基线（union 只增不减），无任何配置或审批可越。
* **适用范围：** 全部执行入口（含未来方向 2 的 worker 路径继承）。
* **例外：** 无。
* **触发条件：** 删除目标（或路径组件）命中受保护集合。
* **约束内容：** 受保护判定先行于一切 trash 逻辑；`dd` 族保持硬拒（本 BRD 口径澄清：降级的是不可逆性信任缺口，不是放开硬拒清单）。
* **违反后果：** 等同门禁绕过；e2e 装配断言必须钉死「任何开关状态下敏感/硬拒照拒」。
* **关联用例：** UC-001, UC-002
* **备注：** **关联 DDR-001**。

##### BR-003-never-auto-allow: 删除类永不自动放行

* **类型：** 约束（Constraint）
* **描述：** trash 的存在绝不改变批准语义：删除类永不进入信封/规则/reviewer 自动放行（`risk.ts` 硬排除原样）；每笔删除都经人工卡。trash 只改变人工批准后的执行可逆性。
* **决策权：** 审批域（BRD-001/014）所有；本域为消费者与受约束方。
* **适用范围：** 所有删除类命令。
* **例外：** 无。
* **违反后果：** 「可恢复」被误用作自动批准理由 = 红线违反；e2e 断言钉死。
* **关联用例：** UC-001, UC-002

##### BR-004-no-channel-deny: 无交互通道仍拒绝

* **类型：** 约束（Constraint）
* **描述：** 无人工交互通道的执行路径（编码子会话超时、shell_task 步骤、worker 委派）对删除仍 deny（fail-closed）；结构化任务中删除步照旧 not_executed。本 BRD 不给任何路径「无人工确认自动删除」能力——那是方向 2（声明式删除清单 + 逐条出卡）的事，P0 验证后另立项。
* **决策权：** 门禁域所有。
* **例外：** 无。
* **关联用例：** UC-002

##### BR-005-trash-off-identity: off 恒等语义

* **类型：** 约束（Constraint）
* **描述：** `delete.trash.enabled=false` 时全链路行为与现状逐字节一致：删除执行保持物理删除、卡面无可恢复标注、`/undo` 维持现快照实现、trash 目录不创建。`retentionDays=0` 即使 enabled=true 也不启用 trash 语义（与 BR-012 联动）。这是验收口径（可回归测试断言），不是实现提示。
* **决策权：** 运营者（显式开启才改变现状——D3 拍板）。
* **触发条件：** 配置读取（启动时，需重启——BR-019）。
* **违反后果：** off 态出现 trash 目录/标注/行为变化 = 回归失败；off 回归断言为守卫测试必选（BRD-045 §5）。
* **关联用例：** UC-001, UC-003
* **备注：** **关联 DDR-002**（[decisions/002-default-off-opt-in.md](../../decisions/002-default-off-opt-in.md)）。

##### BR-006-symlink-body-capture: 符号链接本体化

* **类型：** 约束（Constraint）
* **描述：** 删除目标是符号链接时，仅对链接本体做 trash 化（unlink 级别入桶），链接指向的目标绝不跟随、绝不动。
* **决策权：** 宿主。
* **约束内容：** 与 tmp-cleanup「symlink 绝不跟随」及附件围栏纪律同源；恢复时还原的也是链接本体。
* **违反后果：** 跟随删除 = 越权删除链接目标；边界判定守卫样例必含 symlink 逃逸。
* **关联用例：** UC-001

##### BR-008-classifier-order-unchanged: 分类器顺序不动

* **类型：** 约束（Constraint）
* **描述：** 门禁分类器判定顺序保持 元字符→硬拒→敏感→白名单→只读→autoAllow→reviewer→人工卡；trash 只作用于人工卡之后的执行层，在判定链中无位置。
* **违反后果：** trash 逻辑进入判定链 = 门禁语义变更（红线 §4.4）。
* **关联用例：** UC-001, UC-002

##### BR-009-undo-dual-window: 双窗叠加

* **类型：** 约束（Constraint）
* **描述：** `/undo` 卡面撤销窗维持 10min 不变（BRD-014 R6 现行为），其下叠加 N 天 trash 运营者恢复窗。R4 语义统一后 `/undo` 快照改经 trash 原语（快照即 trash 条目）；approval-undo 目录迁移一次性处理，旧快照随 10min 窗口自然过期，不做数据迁移。
* **决策权：** 10min 窗归审批域（不变）；N 天窗归运营者（UC-008）。
* **约束内容：** 双窗并存不合并——10min 内 `/undo` 行为与现状一致；10min 后唯一恢复入口是运营者 `/trash restore`。
* **关联用例：** UC-001, UC-008

##### BR-010-cross-device-fallback: 跨设备回退

* **类型：** 约束（Constraint）
* **描述：** trash 化移动语义：同卷 `rename` 直达；跨设备（EXDEV）回退 copy + 校验 + unlink；win32 走平台层原子替换/move（BRD-032 单点）。回退校验失败时不得执行 unlink（不产生半删除状态）。
* **约束内容：** EXDEV 同卷性在启动时预检并落诊断（doctor 体检项），不在首删时才发现（R7）。
* **关联用例：** UC-001
* **备注：** 技术承载属通用域（平台层），业务约束是「删除不得因移动机制静默丢失或半完成」。

##### BR-011-capture-fail-closed: 入桶失败即删除失败

* **类型：** 约束（Constraint）
* **描述：** trash 启用时若入桶执行失败（移动与回退均失败、manifest 写入失败），删除命令按失败处理：目标保留原状、回执给出失败原因；绝不回退为物理删除。
* **决策权：** 宿主（fail-closed）。
* **例外：** 无——「失败了就真删」不在任何允许集合内。
* **备注：** **显式假设 A1**：BRD-045 未显式写失败分支，本规则按仓库 fail-closed 惯例给出推荐语义，Flow 2 设计确认后生效；Flow 2 若改变此语义必须回流 Flow 1（F1-SEM-01 回流规则）。

<a id="BR-015-roots-union-append"></a>
##### BR-015-roots-union-append: 追加根只增不减

* **类型：** 约束（Constraint）
* **描述：** config `delete.trash.roots` 追加安全根：union 语义只增不减、路径需重启生效（同 `bash.sensitivePatterns` 口径）。追加根只能扩大 trash 化覆盖到运营者自有数据，不可触碰 BR-002 受保护集合。
* **关联用例：** UC-001, UC-002

---

### 2.5 规则内示例（Rule-Internal Examples）

**边界示例（`BR-001-safety-root-boundary` + `BR-002-protected-never-trash`；假设内置根含 workspace=`/home/pi/bot`、stateDir 容器、追加根含 `/srv/data`）：**

| 规则内示例 | 删除目标（realpath 后） | 判定 | 预期结果 |
|---|---|---|---|
| EX-001 | `/home/pi/bot/build.log` | 界内 | UC-001：可 trash 化，卡含可恢复标注 |
| EX-002 | `/srv/data/old.txt` | 追加根内 | UC-001：可 trash 化 |
| EX-003 | `/var/tmp/x.log` | 根外 | UC-002：卡明示不可恢复，批后物理删除 |
| EX-004 | `/home/pi/bot/.env`（symlink → `/etc/passwd`） | symlink 逃逸 + 敏感 | 拒绝（敏感先行，不可审批放行）；本体也不 trash 化 |
| EX-005 | `/home/pi/bot/link-to-data`（symlink → `/srv/data/old.txt`，界外目标） | 根内链接本体 + 界外目标 | BR-006：仅本体可按界内入桶（unlink 级别），目标不动——判定对象是本体 |
| EX-006 | `dd if=zero of=/home/pi/bot/f` | 硬拒清单命中 | 照硬拒拒绝（任何开关状态），不可经审批放行 |
| EX-007 | `/etc/nginx/nginx.conf`（假设被追加进 roots） | 系统路径 | 仍拒绝 trash 化——BR-002 任何配置不可越 |
| EX-008 | enabled=false，`/home/pi/bot/build.log` | off | 现状物理删除，卡无标注（BR-005） |

**状态转换样本（TrashEntry 生命周期，UC-001/UC-004/UC-005/UC-008/UC-009 共用）：**

| 原状态 | 动作 | 允许者 | 目标状态 | 拒绝行为 | 副作用 |
|---|---|---|---|---|---|
| captured | restore（目标不存在） | 运营者 | （条目消失）restored | — | 内容回到原路径；manifest 随条目结算 |
| captured | restore（目标已存在） | 运营者 | captured（不变） | 拒并列冲突，不覆盖 | 无 |
| captured | 到期清理 | tmp-cleanup | expired-purged | — | 整条目含 manifest 物理删除 |
| captured | 容量驱逐 | 护栏（mtime 最旧优先） | evicted | — | 整条目物理删除 |
| captured | purge --yes | 运营者（CLI，服务停止时） | purged | 服务存活时拒绝 | 整条目物理删除 |
| 任意终态 | restore | 运营者 | — | 「条目不存在或已结算」 | 无 |

---

## 3. 约束条件

### 3.1 业务约束

* **审批形态不变：** 删除卡的存在与形态由审批域（BRD-001）所有；本域只供决策信息。
  * **影响范围：** UC-001/UC-003
  * **约束原因：** 可恢复 ≠ 可自动批准（红线 §4.2）
  * **缓解措施：** BR-003 硬约束 + e2e 断言
* **边界外恢复不承诺：** 根外误删不依赖 trash 兜底（备份/快照域职责）。
  * **约束原因：** D2 拍板有界覆盖
  * **缓解措施：** 卡面明示「不可恢复」（BR-007）

### 3.2 技术约束

* **纯 Node fs、无新依赖、无新常驻进程：** 红线 §4.4。
* **平台方言单点：** 移动/原子替换经 `src/infra/platform.ts`（BRD-032）；win32 语义随平台层。
* **Pi SD 写盘有界：** 保留期 + 容量护栏 + STRUCTURAL_ROOTS 注册三重约束。

---

## 4. 成功标准

### 4.1 功能成功标准

* **界内可恢复：** enabled 时，界内删除批准后条目 100% 可经 `/trash list` 寻址并恢复（恢复冲突除外，按 BR-017 拒）。
  * **测量指标：** 行为测试——入桶/恢复往返后内容与原路径逐字节一致
  * **目标值：** 100%（同卷与 EXDEV 回退两路径各覆盖）
  * **验证方法：** `npm test` 行为测试（trash 原语套件，BRD-045 §5）
* **界外不误标：** 根外/protected 删除永不出现可恢复标注。
  * **目标值：** 0 反例；验证：e2e 装配断言 + 边界四态测试
* **off 恒等：** off 态全链路与现状逐字节一致。
  * **目标值：** 0 差异；验证：off 回归断言 + e2e 工具可见性/system prompt 一致性

### 4.2 非功能成功标准

* **安全：** 任何开关/配置组合下敏感/硬拒照拒（0 放行反例）；模型侧 0 个条目操作工具。
* **资源：** trash 占用有界（保留期 × 容量护栏）；不新增常驻进程。

---

## 5. 规则依赖关系

### 5.1 规则依赖图

```text
BR-019-config-restart-gate → BR-005-trash-off-identity → BR-007-card-recoverable-annotation
BR-001-safety-root-boundary → BR-002-protected-never-trash（受保护判定先行于边界判定）
BR-001-safety-root-boundary → BR-006-symlink-body-capture（判定对象=本体）
BR-010-cross-device-fallback → BR-011-capture-fail-closed（回退失败收口于失败语义）
BR-003-never-auto-allow → BR-008-classifier-order-unchanged（批准语义先于执行层）
BR-012-retention-default-7 → BR-009-undo-dual-window（恢复窗长度来源）
```

### 5.2 规则冲突

* **BR-006 与 BR-001 的边界对象**：界内 symlink 指向界外目标时，判定对象是**链接本体**（本体在界内 → 本体可按界内处理；目标在界外但目标不是本次删除对象）。无冲突——判定对象单义化后消解。
* **BR-005 与 BR-012**：`retentionDays=0` 语义在两处出现（off 恒等 / 保留期计算），统一口径：0 = 不启用 trash 语义，优先级高于 enabled。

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

* [BRD-045：删除类操作可逆化](../../../../brd/045-reversible-delete-trash.md)（R1/R3/R4、§3、§4、§5）
* [domain-overview](../../domain-overview.md)、[data-model](../../artifacts/data-model.md)
* 关联 BRD：014（Smart Approve /undo 前身）、018（tmp-cleanup 先例）、001（审批卡）、032（平台层）、004（围栏 realpath 先例）、035 R4（门禁载体先例）、042（审批摩擦治理）

<!-- 文档追溯：本文件为 BR-001/002/003/004/005/006/007/008/009/010/011/015 提供与真实 ID 一致的显式锚点；规则详情仅在权威定义处维护，用例正文只引用 ID。 -->
