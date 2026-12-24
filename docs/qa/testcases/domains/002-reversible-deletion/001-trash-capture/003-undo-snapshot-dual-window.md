# TC-D002-0003 /undo 快照统一与双窗叠加

```json tc
{
  "id": "TC-D002-0003",
  "title": "/undo 快照持久层经 trash 原语且 10 分钟窗行为与现状一致、双窗并存",
  "owner": "002-reversible-deletion",
  "revision": 2,
  "status": "active",
  "origin_change": "001-trash-mechanism",
  "basis": [
    {
      "id": "BR-009-undo-dual-window",
      "path": "docs/domains/002-reversible-deletion/usecases/001-trash-capture/rules.md"
    },
    {
      "id": "UC-001",
      "path": "docs/domains/002-reversible-deletion/usecases/001-trash-capture/usecase.md"
    }
  ],
  "architecture_refs": [
    "docs/adr/001-trash-mechanism-architecture.md"
  ],
  "given": "隔离工作区与 stateDir；ApprovalUndoStore 以 trash 持久层装配；注入可控时钟",
  "when": "a) 批准删除前 snapshot → 执行 → 10min 内 /undo；b) 10min 过后（注册表已丢）以 /trash restore 恢复同一快照条目；c) 注入 undo 快照 capture 失败",
  "then": "a) 恢复内容与现状语义逐字节一致（回写原内容/删除新建文件）、快照备份实际落 trash 容器（含 manifest）而非 tmp/approval-undo；b) 运营者窗恢复成功、目标层级重建、双窗并存不合并；c) 撤销不可用提示与现状一致（fail-open 到「无快照」现状语义）",
  "level": "manual",
  "environment": "隔离工作区 + stateDir；假时钟注入；真实 fs",
  "verify_inputs": [
    {
      "label": "窗口内",
      "keyword": "within-window"
    },
    {
      "label": "运营者窗",
      "keyword": "operator-window"
    },
    {
      "label": "失败降级",
      "keyword": "snapshot-unavailable"
    }
  ],
  "test_methods": [],
  "supersedes": [],
  "runner_adapter_note": "ease 校验器 runner 绑定为 pytest 中心（def 正则 + junit-xml testsuite）；本仓验证器为 node:test，按 executor/steps/observed 口径记录真实自动化执行证据（非人工用例）"
}
```

**接口覆盖**：API-003（新增分层：正常=快照入桶+双窗恢复、参数=空路径集 undefined、错误=capture 失败降级现状、并发=同 seq 两次 snapshot 各自成条目）。
**方法**：基于用例的测试（UC-001 备选流 5d）+ 状态转换（captured→restored 两条路径）。
