# TC-D002-0010 结构化容器注册守卫

```json tc
{
  "id": "TC-D002-0010",
  "title": "trash 注册进 STRUCTURAL_ROOTS 且守卫账本钉死、整树绝不误删",
  "owner": "002-reversible-deletion",
  "revision": 2,
  "status": "active",
  "origin_change": "001-trash-mechanism",
  "basis": [
    {
      "id": "BR-014-structural-root-registration",
      "path": "docs/domains/002-reversible-deletion/usecases/002-retention-governance/rules.md"
    },
    {
      "id": "UC-006",
      "path": "docs/domains/002-reversible-deletion/usecases/002-retention-governance/usecase.md"
    }
  ],
  "architecture_refs": [
    "docs/adr/001-trash-mechanism-architecture.md"
  ],
  "given": "tmp 下 trash 容器（含新鲜条目与过期条目）与既有 STRUCTURAL_LEDGER 守卫测试",
  "when": "运行 tmp-cleanup 整树清扫（cutoff 早于容器 mtime 场景）与守卫测试套件",
  "then": "trash 容器自身绝不整树删除、只清内部过期项（BR-018 准入契约同 approval-undo）；守卫测试断言 trash ∈ STRUCTURAL_ROOTS 且账本 ⊆ STRUCTURAL_ROOTS；approval-undo 从 STRUCTURAL_ROOTS 移除与 trash 注册同提交切换（迁移期两侧保护覆盖不断档）",
  "level": "manual",
  "environment": "隔离 tmp；真实 cleanTempDir",
  "verify_inputs": [
    {
      "label": "整树保护",
      "keyword": "structural-root"
    },
    {
      "label": "账本",
      "keyword": "ledger"
    }
  ],
  "test_methods": [],
  "supersedes": [],
  "runner_adapter_note": "ease 校验器 runner 绑定为 pytest 中心（def 正则 + junit-xml testsuite）；本仓验证器为 node:test，按 executor/steps/observed 口径记录真实自动化执行证据（非人工用例）"
}
```

**接口覆盖**：UC-006/FR-005 守卫面（struct 注册为准入契约验证；与 tmp-cleanup 既有守卫测试同套件）。
**方法**：守卫测试（按仓库开发守卫规范：本检查对应 tmp-cleanup-ledger 既有测试文件的扩展条目）。
