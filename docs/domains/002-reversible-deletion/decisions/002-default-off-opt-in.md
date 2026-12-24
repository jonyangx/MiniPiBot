# DDR-002: trash 默认关、运营者显式开启（off 恒等语义）

- Status: Accepted
- Affected Domain: 002-reversible-deletion
- Affected UC/BR: UC-001, UC-003, UC-004, UC-010; BR-005-trash-off-identity, BR-012-retention-default-7, BR-019-config-restart-gate, BR-020-off-state-disclosure
- Source Requirement: [BRD-045 §3 D3（用户拍板 2026-12-24）](../../../brd/045-reversible-delete-trash.md)、R6

## Context

trash 改变删除的执行语义（物理删除 → 暂存+保留），属门禁面行为变更。默认姿态决定存量部署升级后是否发生行为漂移，以及「可恢复」承诺的启用成本。

## Business Options

1. **默认关，运营者显式开启（opt-in）**——off 时全链路与现状逐字节一致。后果：升级零漂移；验收有确定性锚点（off 回归断言）。
2. **默认开（有界根内）**——升级即改变删除语义。后果：未读 release note 的部署突然改变审批执行行为，与仓库 fail-closed 文化相悖。

## Decision

采用**选项 1（默认关）**：`delete.trash.enabled=false`（缺省）时删除执行保持物理删除、卡面无可恢复标注、`/undo` 维持现快照实现、trash 目录不创建——**逐字节一致**是验收口径。开启属运营者显式配置动作，且配置需重启生效（门禁面口径）。

## Business Rationale

- 用户拍板（D3，2026-12-24）：符合仓库既有 fail-closed opt-in 惯例（`media.enabled`、`orca.bridgeEnabled` 同款）。
- 「off 恒等」为安全红线提供可测试的回归锚点：任何后续改动若使 off 态产生可观察差异即回归失败。
- Pi 长期运行设备（SD 保护、稳定性优先）不应被升级引入未经决策的写盘行为。

## Compatibility and Migration

存量部署升级后零行为变化（默认关）。启用后 approval-undo 快照目录一次性迁移（旧快照随 10min 窗口自然过期，不做数据迁移，BRD-045 R4）。`retentionDays=0` 与 `enabled` 的统一口径：0 = 不启用 trash 语义，优先级高于 enabled。

## Risks

- 运营者不知道能力存在。缓解：doctor/`/status` 在 off 态明示「未启用」（BR-020）——可见性靠披露而非默认开启。
- 开关被误解为热键。缓解：BR-019 需重启语义与 schema fail-closed 写入契约。

## Acceptance Evidence

BRD-045 §3 D3 拍板记录（用户，2026-12-24）；R6 配置开关表；§5 验收口径（off 时工具可见性与 system prompt 内容和现状一致）。

## Supersedes

None。

## Related ADR

None。

## Implementation Evidence

Pending Flow 3; Flow 3 may append evidence but must not rewrite the decision.
