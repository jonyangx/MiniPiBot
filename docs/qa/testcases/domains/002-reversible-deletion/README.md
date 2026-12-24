# 002-reversible-deletion 长期测试用例索引

变更：001-trash-mechanism（需求权威 docs/brd/045-reversible-delete-trash.md；领域权威 usecases/ 三子域 UC-001..010 / BR-001..020）

## 001-trash-capture（删除暂存与边界判定）

| TC | 文件 | 接口 |
|----|------|------|
| TC-D002-0001 | [001-capture-verdict-four-states.md](001-trash-capture/001-capture-verdict-four-states.md) | API-001 |
| TC-D002-0002 | [002-trash-delete-primitive.md](001-trash-capture/002-trash-delete-primitive.md) | API-002/003 |
| TC-D002-0003 | [003-undo-snapshot-dual-window.md](001-trash-capture/003-undo-snapshot-dual-window.md) | API-003 + EXT-001 |
| TC-D002-0013 | [004-card-annotation-consistency.md](001-trash-capture/004-card-annotation-consistency.md) | MOD-001 |
| TC-D002-0014 | [005-approval-card-regression.md](001-trash-capture/005-approval-card-regression.md) | EXT-001 |
| TC-D002-0015 | [006-off-identity-regression.md](001-trash-capture/006-off-identity-regression.md) | 全局（off 恒等） |

## 002-retention-governance（保留期与容量治理）

| TC | 文件 | 接口 |
|----|------|------|
| TC-D002-0008 | [001-retention-expiry-sweep.md](002-retention-governance/001-retention-expiry-sweep.md) | API-007 |
| TC-D002-0009 | [002-capacity-eviction.md](002-retention-governance/002-capacity-eviction.md) | API-008 |
| TC-D002-0010 | [003-structural-root-registration.md](002-retention-governance/003-structural-root-registration.md) | API-007 + EXT-002 |
| TC-D002-0016 | [004-config-fail-closed.md](002-retention-governance/004-config-fail-closed.md) | 配置接口（arch §4.4） |

## 003-restore-observability（恢复入口与可观测）

| TC | 文件 | 接口 |
|----|------|------|
| TC-D002-0004 | [001-list-entries.md](003-restore-observability/001-list-entries.md) | API-004 + CMD-001 + CLI-001 |
| TC-D002-0005 | [002-restore-conflict-rebuild.md](003-restore-observability/002-restore-conflict-rebuild.md) | API-005 + CMD-002 + CLI-002 |
| TC-D002-0006 | [003-restore-roundtrip-idempotent.md](003-restore-observability/003-restore-roundtrip-idempotent.md) | API-005 |
| TC-D002-0007 | [004-purge-guardrails.md](003-restore-observability/004-purge-guardrails.md) | API-006 + CLI-003 |
| TC-D002-0011 | [005-trash-stats-and-help.md](003-restore-observability/005-trash-stats-and-help.md) | API-009 + CMD-003 |
| TC-D002-0012 | [006-doctor-off-disclosure.md](003-restore-observability/006-doctor-off-disclosure.md) | API-010 |

> 本 README 为导航页（加载器跳过）；用例正文与 json tc 块以各子目录文件为唯一权威。
