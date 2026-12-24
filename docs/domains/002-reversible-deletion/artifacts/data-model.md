# 领域概念模型：002-reversible-deletion

> 概念模型（实体/值对象/业务关系）。**不是数据库 Schema**——禁止表/字段类型/DDL/索引等存储设计（Flow 2 边界）。需求来源：[BRD-045](../../../brd/045-reversible-delete-trash.md)。

## 1. 聚合

### 聚合根：TrashEntry（Trash 条目）

- **身份**：条目 ID（全局唯一，形如 `<ts>-<basename>` 派生；具体生成规则属 Flow 2 设计）。卡面标注、`/trash list`、`/trash restore` 均以 ID 寻址。
- **生命周期（状态机）**：

```text
captured（已入桶）
   ├─ restored（已恢复至原路径）——运营者 /trash restore
   ├─ expired-purged（保留期到，物理清除）——每日 tmp-cleanup 时刻
   ├─ evicted（容量护栏驱逐）——maxTotalMiB 超限按 mtime 升序
   └─ purged（运营者显式清除）——CLI purge --yes
终态即整条目（含 manifest）物理消失；不复活、不部分残留。
```

- **不变量**：
  1. 条目内容与 manifest **共存亡**：manifest 缺失或损坏的目录不构成有效条目（不得被 list/restore 视为可恢复对象）。
  2. 每个条目必须记录**原始路径（realpath 消 symlink 后）**与**发起主体**（chatKey/任务 ID）——恢复与审计依赖。
  3. 条目只能**整条结算**（恢复/清除/驱逐都不可只动内容不动 manifest）。
  4. 条目对模型/worker **不可寻址**：条目 ID 仅在运营者入口（slash/CLI）与卡面标注中可见，模型侧无任何以 ID 操作条目的工具。
  5. 条目位于 `<stateDir>/tmp/trash/` 结构化容器内；整树受 STRUCTURAL_ROOTS 保护，只有本域治理规则可清理其内部。

### 聚合内成员

| 成员 | 类型 | 说明 |
|---|---|---|
| Content（条目内容） | 聚合内实体 | 被移入的原文件/目录本体；symlink 目标按**本体**入桶（unlink 级别），绝不跟随 |
| Manifest | 值对象（不可变） | 原始路径（realpath）、删除时刻、发起主体（chatKey/任务 ID）、原始大小、条目 ID；原子写、0600 权限语义 |

## 2. 值对象（独立于聚合的判定语义）

| 值对象 | 属性（业务语义） | 说明 |
|---|---|---|
| **SafetyRoot（安全根）** | 根路径（realpath 规范化）、来源（内置/追加） | 内置根 = 当前任务 workspace（realpath）+ `<stateDir>` 既有业务容器 + Orca 数据根（路径单源 `orca.userDataPath`）；追加根 = config `delete.trash.roots`（union 只增不减、需重启） |
| **CaptureVerdict（入桶裁决）** | 四态：`recoverable`（界内，可 trash 化）/ `outside-root`（根外，维持现状不可恢复）/ `protected`（敏感/硬拒/系统路径，照拒）/ `disabled`（off 或 retentionDays=0，语义关闭） | 判定用 **realpath** 消符号链接，拒越界、拒 symlink 逃逸；判定全在宿主 |
| **RestoreOutcome（恢复结局）** | `restored` / `conflict`（目标已存在，拒并列冲突）/ `rebuilt`（原目录层级缺失，重建后恢复）/ `missing`（条目不存在或已结算） | 不静默覆盖是硬规则 |
| **RetentionPolicy（保留策略）** | retentionDays（默认 7，0=不启用）、maxTotalMiB（默认关）、enabled（默认关，需重启） | off ⇒ 全链路现状逐字节一致（trash 目录都不创建） |

## 3. 实体关系（业务关系，非存储关系）

```mermaid
graph TD
    TE[TrashEntry 聚合根] -->|1:1 组成| MF[Manifest 值对象]
    TE -->|1:1 组成| CT[Content 条目内容]
    CV[CaptureVerdict] -->|判定产生| TE
    SR[SafetyRoot 集合] -->|约束| CV
    RP[RetentionPolicy] -->|治理| TE
    AU[/undo 快照] -->|快照即条目（同一聚合）| TE
    OP[运营者] -->|list / restore / purge| TE
    M[模型/主会话] -.->|不可达：无条目操作工具| TE
```

| 关系 | 基数 | 语义 |
|---|---|---|
| TrashEntry — Manifest | 1:1 组合 | manifest 是条目的身份与恢复凭据，不可分离 |
| TrashEntry — 原始路径 | N:1 引用 | 多个条目可先后指向同一原始路径（先后两次删除同一路径）；恢复时冲突按 BR-017 裁决 |
| CaptureVerdict — SafetyRoot | N:1 判定依据 | 每次删除裁决对照声明根全集（内置 ∪ 追加） |
| /undo 快照 — TrashEntry | 同一性 | R4 语义统一后快照就是条目（ approval-undo 目录退役，不做数据迁移） |

## 4. 领域事件（业务语义级；发布机制属 Flow 2）

| 事件 | 载荷语义 | 消费者 |
|---|---|---|
| **DeletionCaptured** | 条目 ID、原始路径、发起主体、保留到期时刻 | 卡面回执（「删除已完成（可恢复）」）、/trash list、/status 统计 |
| **DeletionRestored** | 条目 ID、恢复结局（restored/rebuilt） | /status「最近恢复时刻」、运营者回执 |
| **TrashEntryExpired** | 条目 ID、到期清理 | 每日 tmp-cleanup 流程；诊断日志 |
| **TrashCapacityEvicted** | 条目 ID、驱逐原因（超限） | 容量护栏诊断；doctor 体检项 |
| **TrashPurged** | 条目 ID 清单、dry-run 或实删 | CLI purge 回执 |

> 事件在本 Phase 1 仅表达业务事实；是否落地为显式事件机制或函数返回值由 Flow 2 决定。

## 5. 关键业务规则索引

规则全集见各子领域 rules.md：[001-trash-capture](../usecases/001-trash-capture/rules.md)（BR-001～011、BR-015）、[002-retention-governance](../usecases/002-retention-governance/rules.md)（BR-012～014）、[003-restore-observability](../usecases/003-restore-observability/rules.md)（BR-016～020）。安全红线五条见 [domain-overview §6](../domain-overview.md)。
