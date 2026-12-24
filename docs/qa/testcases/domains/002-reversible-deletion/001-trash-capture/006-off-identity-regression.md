# TC-D002-0015 off 态逐字节恒等回归

```json tc
{
  "id": "TC-D002-0015",
  "title": "trash 关闭时全链路行为与现状逐字节一致（SC-003 验收口径）",
  "owner": "002-reversible-deletion",
  "revision": 2,
  "status": "active",
  "origin_change": "001-trash-mechanism",
  "basis": [
    {
      "id": "BR-005-trash-off-identity",
      "path": "docs/domains/002-reversible-deletion/usecases/001-trash-capture/rules.md"
    },
    {
      "id": "UC-002",
      "path": "docs/domains/002-reversible-deletion/usecases/001-trash-capture/usecase.md"
    }
  ],
  "architecture_refs": [
    "docs/adr/001-trash-mechanism-architecture.md"
  ],
  "given": "enabled=false（与 retentionDays=0 两态）的真实 SDK 装配 + 隔离 stateDir",
  "when": "执行删除批准全链路（卡面→批准→执行→回执）并检查文件系统与装配面",
  "then": "删除为现状物理删除、卡面无可恢复标注、/undo 维持现快照语义、tmp/trash 目录不被创建、工具可见性与 system prompt 与现状一致、无 [trash] 日志噪声；retentionDays=0 即使 enabled=true 同样恒等（不启用语义）",
  "level": "manual",
  "environment": "真实 Pi SDK 离线装配测试；隔离 stateDir（测试守卫拒真实目录）",
  "verify_inputs": [
    {
      "label": "off 恒等",
      "keyword": "off-identity"
    },
    {
      "label": "零目录",
      "keyword": "no-dir"
    }
  ],
  "test_methods": [],
  "supersedes": [],
  "runner_adapter_note": "ease 校验器 runner 绑定为 pytest 中心（def 正则 + junit-xml testsuite）；本仓验证器为 node:test，按 executor/steps/observed 口径记录真实自动化执行证据（非人工用例）"
}
```

**接口覆盖**：EXT-002 executeCoding 现状物理删除路径（涉及分层：回归验证=物理删除行为不变 + 调用链交互=off/界外分支在拦截器中正确落穿）；兼作 MOD-001 的兼容性回归档。
**方法**：基于用例的回归测试（现状基线对照断言）。
