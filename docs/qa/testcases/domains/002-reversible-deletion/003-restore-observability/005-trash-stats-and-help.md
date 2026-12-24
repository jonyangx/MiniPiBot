# TC-D002-0011 状态统计与用法帮助

```json tc
{
  "id": "TC-D002-0011",
  "title": "trashStats 四要素与 /trash 用法输出",
  "owner": "002-reversible-deletion",
  "revision": 2,
  "status": "active",
  "origin_change": "001-trash-mechanism",
  "basis": [
    {
      "id": "BR-020-off-state-disclosure",
      "path": "docs/domains/002-reversible-deletion/usecases/003-restore-observability/rules.md"
    },
    {
      "id": "UC-010",
      "path": "docs/domains/002-reversible-deletion/usecases/003-restore-observability/usecase.md"
    }
  ],
  "architecture_refs": [
    "docs/adr/001-trash-mechanism-architecture.md"
  ],
  "given": "启用态容器（已知条目数与字节、含一次恢复记录）与未启用态配置",
  "when": "调用 trashStats 与 /trash（无参 help）",
  "then": "启用态四要素齐备（enabled/保留期/条目数与占用/最近恢复时刻）；恢复时刻与 trash-state.json 一致；/trash help 输出 list/restore 用法与当前摘要；非法子命令返回用法提示（参数校验）",
  "level": "manual",
  "environment": "隔离 stateDir；注入假时钟",
  "verify_inputs": [
    {
      "label": "四要素",
      "keyword": "stats"
    }
  ],
  "test_methods": [],
  "supersedes": [],
  "runner_adapter_note": "ease 校验器 runner 绑定为 pytest 中心（def 正则 + junit-xml testsuite）；本仓验证器为 node:test，按 executor/steps/observed 口径记录真实自动化执行证据（非人工用例）"
}
```

**接口覆盖**：API-009 + CMD-003（新增分层：正常=四要素齐备、参数=非法子命令、错误=无容器只读空态、幂等=只读）。
**方法**：基于用例的测试（UC-010 观察点表）。
