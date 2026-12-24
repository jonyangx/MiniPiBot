# TC-D002-0014 审批卡回归（approvalCard 涉及接口）

```json tc
{
  "id": "TC-D002-0014",
  "title": "审批卡渲染结构与删除类审批语义在 trash 接入后保持现状（回归+调用链）",
  "owner": "002-reversible-deletion",
  "revision": 2,
  "status": "active",
  "origin_change": "001-trash-mechanism",
  "basis": [
    {
      "id": "BR-003-never-auto-allow",
      "path": "docs/domains/002-reversible-deletion/usecases/001-trash-capture/rules.md"
    },
    {
      "id": "BR-004-no-channel-deny",
      "path": "docs/domains/002-reversible-deletion/usecases/001-trash-capture/rules.md"
    },
    {
      "id": "BR-008-classifier-order-unchanged",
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
  "given": "真实 SDK 装配（enabled/on 与 off 两态）；删除类/敏感/硬拒/白名单外命令样例集",
  "when": "提交审批并检查卡面与判定链",
  "then": "approvalCard 选项结构/风险行/TTL 与现状逐字节一致（标注仅经 impact 字符串追加）；删除类在两态下均出人工卡且信封/规则/reviewer 永不放行；分类器顺序不变；敏感/硬拒先行拒绝；off 态卡面与现状完全一致（零新增字样）",
  "level": "manual",
  "environment": "真实 Pi SDK 离线装配测试（宪章 IV：工具可见性与系统提示口径）",
  "verify_inputs": [
    {
      "label": "卡面结构",
      "keyword": "card-structure"
    },
    {
      "label": "自动放行排除",
      "keyword": "no-auto-allow"
    }
  ],
  "test_methods": [],
  "supersedes": [],
  "runner_adapter_note": "ease 校验器 runner 绑定为 pytest 中心（def 正则 + junit-xml testsuite）；本仓验证器为 node:test，按 executor/steps/observed 口径记录真实自动化执行证据（非人工用例）"
}
```

**接口覆盖**：EXT-001 approvalCard（涉及分层：回归验证=结构/选项/TTL 不变 + 调用链交互=标注经 impactPreview→riskLine 链路正确呈现）。
**方法**：装配级断言（现行 e2e 审批断言面扩展）。
