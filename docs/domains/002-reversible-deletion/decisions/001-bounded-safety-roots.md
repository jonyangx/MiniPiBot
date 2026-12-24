# DDR-001: trash 覆盖边界取有界安全根（仅声明根内 trash 化）

- Status: Accepted
- Affected Domain: 002-reversible-deletion
- Affected UC/BR: UC-001, UC-002, UC-003; BR-001-safety-root-boundary, BR-002-protected-never-trash, BR-015-roots-union-append
- Source Requirement: [BRD-045 §3 D2（用户拍板 2026-12-24）](../../../brd/045-reversible-delete-trash.md)、R3

## Context

trash 机制把删除变为可恢复，但「可恢复能力覆盖哪些删除目标」是安全关键的业务事实：覆盖过宽（全量仅排敏感目标）会把恢复能力泄漏到宿主从未声明的路径；覆盖过窄（只有 workspace）则使运营者自有数据（stateDir 业务容器、Orca 数据根）得不到保护。

## Business Options

1. **有界：仅声明安全根内 trash 化**（内置根：任务 workspace、stateDir 业务容器、Orca 数据根；追加根 union 只增不减）——根外维持现状语义。后果：边界判定成为核心规则（realpath 围栏）；根外误删不依赖 trash 兜底（归备份/快照域）。
2. **全量仅排敏感目标**——一切非敏感路径删除都可 trash 化。后果：覆盖面大但判定面失守（任意路径都进恢复域，受保护集合成为唯一防线），且与「声明根」的运营者控制语义冲突。

## Decision

采用**选项 1（有界：仅声明安全根内）**。trash 化仅当删除目标 realpath 落在声明安全根内；根外、敏感目标全集、硬拒清单、平台系统路径在任何配置下永不 trash 化。

## Business Rationale

- 用户拍板（D2，2026-12-24）：边界与信任同源——宿主只对「声明过的地方」承诺恢复能力，未声明处不虚报安全。
- 与仓库既有围栏纪律同构（附件 `confineAttachmentImage` realpath 围栏、tmp-cleanup symlink 不跟随），判定语义可复用已验证模式。
- 为方向 2（worker 声明式删除清单）提供可继承的边界原语：worker 声明清单的校验基准就是本安全根全集。

## Compatibility and Migration

新领域无存量数据。追加根 union 语义与 `bash.sensitivePatterns` 口径一致（只增不减、需重启）；内置根中 Orca 数据根实际布局实现期以 `orca.userDataPath` 配置单源实测钉死（D5，不臆断）。

## Risks

- 越界/逃逸判定实现缺陷 → 恢复能力泄漏。缓解：守卫测试必须以构造的越界/symlink 逃逸样例作为真实错误复现证据落地（BRD-045 §5 开发守卫规范）。
- 运营者误以为根外也有恢复。缓解：卡面对根外明示「不可恢复」（BR-007）。

## Acceptance Evidence

BRD-045 §3 D2 拍板记录（用户，2026-12-24）；§4 红线清单；R3 覆盖边界需求正文。

## Supersedes

None（本域首个 DDR）。

## Related ADR

None（无既有 ADR 体系；架构侧平台层依赖见 BRD-032）。

## Implementation Evidence

Pending Flow 3; Flow 3 may append evidence but must not rewrite the decision.
