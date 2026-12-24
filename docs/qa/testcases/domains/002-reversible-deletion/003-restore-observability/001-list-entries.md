# TC-D002-0004 条目列表（/trash list 与 CLI list）

```json tc
{
  "id": "TC-D002-0004",
  "title": "条目列表三入口（宿主直答/CLI/进程内）返回一致摘要且模型侧不可达",
  "owner": "002-reversible-deletion",
  "revision": 2,
  "status": "active",
  "origin_change": "001-trash-mechanism",
  "basis": [
    {
      "id": "BR-016-restore-operator-only",
      "path": "docs/domains/002-reversible-deletion/usecases/003-restore-observability/rules.md"
    },
    {
      "id": "UC-007",
      "path": "docs/domains/002-reversible-deletion/usecases/003-restore-observability/usecase.md"
    }
  ],
  "architecture_refs": [
    "docs/adr/001-trash-mechanism-architecture.md"
  ],
  "given": "容器内 >20 条有效条目（capturedAt 可排序）+ 若干无效条目（孤儿/损坏）",
  "when": "分别经 /trash list（单聊管理员）、minipibot trash list、listEntries(limit=20) 查询；并检查模型工具清单",
  "then": "三入口摘要一致：原路径/时刻/大小/剩余天数四要素齐备、近 20 条按时刻降序、无效条目跳过；宿主直答拒绝群聊与非管理员；模型侧工具清单中条目操作工具数量为 0（两态装配断言）",
  "level": "manual",
  "environment": "真实 SDK 装配 + 隔离 stateDir；注入假时钟",
  "verify_inputs": [
    {
      "label": "三入口",
      "keyword": "three-entries"
    },
    {
      "label": "模型零工具",
      "keyword": "no-model-tool"
    }
  ],
  "test_methods": [],
  "supersedes": [],
  "runner_adapter_note": "ease 校验器 runner 绑定为 pytest 中心（def 正则 + junit-xml testsuite）；本仓验证器为 node:test，按 executor/steps/observed 口径记录真实自动化执行证据（非人工用例）"
}
```

**接口覆盖**：API-004 + CMD-001 + CLI-001（行为入口表共享 TC：新增分层——正常=三入口一致、参数=limit 边界、错误=无效条目跳过、幂等=只读零副作用）。
**方法**：等价类（有效/无效条目）+ 入口对照（同一门面三入口）。
