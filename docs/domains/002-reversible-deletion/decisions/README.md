# Domain Decision Index — 002-reversible-deletion

| ID | Status | Title | Affected UC/BR | Supersedes |
|---|---|---|---|---|
| [DDR-001](001-bounded-safety-roots.md) | Accepted | trash 覆盖边界取有界安全根（仅声明根内 trash 化） | UC-001, UC-002, UC-003; BR-001-safety-root-boundary, BR-002-protected-never-trash, BR-015-roots-union-append | None |
| [DDR-002](002-default-off-opt-in.md) | Accepted | trash 默认关、运营者显式开启（off 恒等语义） | UC-001, UC-003, UC-004, UC-010; BR-005-trash-off-identity, BR-012-retention-default-7, BR-019-config-restart-gate, BR-020-off-state-disclosure | None |

状态生命周期：`Proposed → Accepted → Superseded`。不得删除已被引用的 DDR；使用新 DDR 取代并更新 `Supersedes`。

来源：BRD-045 §3 决策点（D1 范围只立方向 1 记录于 [domain-overview §8](../domain-overview.md)，属需求范围决策不另立 DDR；D4 保留期默认值与 D5 Orca 根路径为 BRD 明示的实现期确认项，落地时若改变业务事实需回流 Flow 1 并补 DDR）。
