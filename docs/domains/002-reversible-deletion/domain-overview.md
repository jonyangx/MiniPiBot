# 领域概览：002-reversible-deletion（删除可逆化域）

> 状态：analyzed（BRD-045 Flow 1 分析基线，2026-12-24）。本文件是长期领域事实概览；单次分析过程见 `.eases/001-trash-mechanism/flow-1-analyze/outputs/analysis-report.md`。
> 需求来源：[BRD-045：删除类操作可逆化](../../brd/045-reversible-delete-trash.md)（D1–D3 已拍板，R1–R7 为需求主体，§4 安全红线为需求组成部分）。

## 1. 领域定位

宿主为**删除类操作**引入 trash 机制：删除先移入 `<stateDir>/tmp/trash/` 保留 N 天再物理清除，把「不可逆删除」变成「可恢复操作」。业务价值：

1. **审批信任修复**——管理员批准删除卡时批的不再是不可逆事实，摩擦（拒卡/拖延/要求绕道）与风险解耦。
2. **误删恢复**——`/undo` 10min 窗口之外（典型「隔天发现删错」）仍有 N 天恢复窗。
3. **删除降级地基**——为后继「worker 代跑删除」（方向 2，声明式删除清单，另立项）提供可逆性前提。

**一句话边界**：trash 只改变**人工批准之后的执行可逆性**与卡面决策信息；门禁判定面（分类器顺序、敏感/硬拒先行、删除类永不自动放行、无交互通道 deny）**逐字节不动**（[BRD-045 §4](../../brd/045-reversible-delete-trash.md)）。

## 2. 领域分类

| 分类 | 子域 | 理由 |
|---|---|---|
| **核心域** | 删除暂存与边界判定（trash-capture） | trash 生命周期入口与安全根边界判定是本域独有业务价值；判定错了就是安全事件 |
| **支撑域** | 保留期与容量治理（retention-governance） | 保留/清理/驱逐是 trash 可用的必要治理，复用既有 tmp-cleanup 机制承载 |
| **支撑域** | 恢复入口与可观测（restore-observability） | 恢复/清除/体检是运营者消费面，不含独有竞争力但必须存在 |
| 通用域 | 跨平台文件移动原语 | 同卷 rename / EXDEV 回退 / win32 原子替换——纯 fs 能力，由平台层（BRD-032）单点提供 |

## 3. 限界上下文与上下文映射

**删除可逆化上下文（Reversible Deletion Context）**：单一限界上下文，拥有 TrashEntry 的规范性定义（身份、manifest、生命周期）与「可恢复性判定」的规范语义。一个条目只存在于本上下文；其他上下文仅凭条目 ID 引用。

```mermaid
graph LR
    subgraph 本域
        RD[删除可逆化上下文<br/>TrashEntry 聚合 / 安全根边界 / 可恢复性判定]
    end
    GATE[命令门禁上下文<br/>分类器/审批链/影响预览] -->|人工批准后执行层调用<br/>trash 原语（OHS 消费者）| RD
    RD -->|界内/界外判定 + 条目 ID<br/>卡面素材（Customer-Supplier，本域为 Supplier）| GATE
    UNDO[/undo 快照语义<br/>approval-undo/] -->|快照改经 trash 原语<br/>快照即条目（部分吸收）| RD
    RD -->|注册结构化容器<br/>遵循准入契约（Conformist）| TMP[tmp 治理上下文<br/>tmp-cleanup / STRUCTURAL_ROOTS]
    OPS[运维入口上下文<br/>宿主 slash /trash、CLI trash] -->|list/restore/purge 直答<br/>不经模型（Conformist 消费者）| RD
    RD -->|move/原子替换/EXDEV 探测<br/>（Customer-Supplier，本域为 Customer）| PLT[跨平台上下文<br/>platform.ts 单点]
    MODEL[模型/主会话] -.->|只见「删除已完成（可恢复）」<br/>不接触 trash 内部路径| RD
```

映射要点：

- **命令门禁上下文 ↔ 本域**：双向——门禁是执行调用的触发上游（Customer），本域是卡面可恢复性判定的供给上游（Supplier）。集成机制：进程内宿主函数调用（无跨进程）。
- **approval-undo**：其快照实现改经 trash 原语（快照即条目）；10min 卡面撤销窗语义保留在本域 BR-009 双窗规则中。目录迁移一次性处理，旧快照随窗口自然过期，不做数据迁移。
- **模型侧零接触**：模型/worker 不获得 trash 内部路径与恢复能力（[BR-016-restore-operator-only](usecases/003-restore-observability/rules.md)）——这是本域与工具域（001-tools）的关键边界：trash 原语**不进入**模型工具面。

## 4. 统一语言（Ubiquitous Language）

| 术语 | 定义 | 权威位置 |
|---|---|---|
| **Trash（删除暂存区）** | 宿主维护的 `<stateDir>/tmp/trash/` 结构化容器；删除先移入此处保留 N 天，而非直接物理清除 | 本文；[usecases/001](usecases/001-trash-capture/usecase.md) |
| **Trash 条目（TrashEntry）** | 一次删除的记录单元 = 被移入的原内容 + manifest.json（原始路径 realpath/时刻/发起主体/原始大小/条目 ID） | [data-model](artifacts/data-model.md) |
| **Trash 化（Capture）** | 删除执行时将目标移入 trash 的动作；同卷 rename 直达，跨设备回退 copy+校验+unlink | BR-010-cross-device-fallback |
| **安全根（Safety Root）** | trash 化生效的声明路径边界：内置根（任务 workspace realpath、stateDir 既有业务容器、Orca 数据根单源）∪ 追加根（config `delete.trash.roots`，union 只增不减） | BR-001-safety-root-boundary；BR-015-roots-union-append |
| **永不 trash 化目标** | 敏感目标全集（SENSITIVE_PATTERNS）、硬拒清单、平台系统路径、声明根外任意路径——任何配置不可越，删除照现行语义拒绝或明示不可恢复 | BR-002-protected-never-trash |
| **可恢复标注（Recoverable Annotation）** | 审批卡影响预览中「♻ 可恢复：trash 保留 N 天（ID `<id>`）」；界外删除明示「不可恢复」 | BR-007-card-recoverable-annotation |
| **删除降级（Deletion Downgrade）** | 把删除的信任缺口从「不可逆」降为「可恢复」——门禁判定不变，仅执行层可逆 | 本文 §1；BRD-045 §1.2 口径澄清 |
| **双窗（Dual Window）** | `/undo` 10min 卡面撤销窗 + N 天 trash 运营者恢复窗叠加；快照即 trash 条目 | BR-009-undo-dual-window |
| **保留期（Retention）** | 条目存活天数，默认 7；`retentionDays=0`=不启用 trash 语义（即使 enabled） | BR-012-retention-default-7 |
| **容量护栏（Capacity Guard）** | `delete.trash.maxTotalMiB`（默认关）；超限按 mtime 升序驱逐，trash 不得成为无界写盘 | BR-013-capacity-eviction |
| **恢复（Restore）** | 运营者把条目移回原路径；目标已存在则拒并列冲突（不静默覆盖），层级缺失则重建 | BR-017-no-silent-overwrite |
| **off 恒等语义（Off Identity）** | `delete.trash.enabled=false` 时全链路行为与现状逐字节一致（验收口径） | BR-005-trash-off-identity |

## 5. 子领域与用例索引

| 子领域 | 用例 | 规则 |
|---|---|---|
| [001-trash-capture](usecases/001-trash-capture/usecase.md) | UC-001 界内删除经批准后可恢复执行；UC-002 界外/受保护删除维持现状语义；UC-003 审批卡可恢复性标注 | [rules](usecases/001-trash-capture/rules.md) BR-001～BR-011、BR-015 |
| [002-retention-governance](usecases/002-retention-governance/usecase.md) | UC-004 过期条目每日清理；UC-005 容量护栏驱逐；UC-006 结构化容器注册准入 | [rules](usecases/002-retention-governance/rules.md) BR-012～BR-014 |
| [003-restore-observability](usecases/003-restore-observability/usecase.md) | UC-007 /trash list；UC-008 /trash restore；UC-009 CLI purge；UC-010 /status 与 doctor 体检 | [rules](usecases/003-restore-observability/rules.md) BR-016～BR-020 |

## 6. 关键业务不变量（安全红线，本域不作为）

1. 敏感/硬拒先行且不可经审批放行——trash 化不触及两者判定（BR-002）。
2. 删除类永不自动放行（信封/规则/reviewer 排除原样）——trash 绝不解锁自动批准（BR-003）。
3. 无交互通道删除仍 deny（fail-closed）——不给任何路径「无人工确认自动删除」能力（BR-004；那是方向 2 另立项的事）。
4. 分类器判定顺序、群聊无工具、装配不变量、不新增常驻进程——trash 是执行层原语，纯 Node fs，无新依赖（BR-008）。
5. 门禁载体写入（BRD-035 R4）与 trash 无交集——trash 只管删除后的恢复，不管审批豁免。

## 7. 与相邻领域的边界

| 相邻域 | 边界 |
|---|---|
| **001-tools（工具域）** | 工具域覆盖模型可调用能力的注册/授权/执行面；本域 trash 原语是**宿主执行层机制**，不进入模型工具面（模型无 restore 工具）；仅其审批卡消费本域的判定结果 |
| **审批域（BRD-001/014，属工具域调用管道）** | 审批判决链与卡形态不动；本域只供给执行可逆性与卡面标注 |
| **tmp 治理（BRD-018）** | 本域是 STRUCTURAL_ROOTS 准入契约的客户，不是治理规则的所有者 |
| **Orca 编排域（BRD-037/038）** | Orca 数据根是本域内置安全根之一（路径单源 `orca.userDataPath`）；worker 内部删除的门禁覆盖不在本 BRD 范围（D1 拍板） |

## 8. 演进与待决项

- D4 保留期默认 7 天：**推荐值，实现期确认**（BRD-045 §3 明示）。
- D5 Orca 根路径单源：**以 `orca.userDataPath` 配置为准，实现时实测布局钉死**；素材原文 `~/.minipibot/orca/workspaces/**` 与 skill 默认 `<stateDir>/.config/orca` 不一致，不臆断。
- 方向 2（worker 声明式删除清单）：**不在本域**，依赖本域 trash 原语与边界判定为地基，P0 验证后另立项（D1 拍板）。
- 领域决策记录：见 [decisions/README.md](decisions/README.md)（DDR-001 有界安全根、DDR-002 默认关 opt-in）。
