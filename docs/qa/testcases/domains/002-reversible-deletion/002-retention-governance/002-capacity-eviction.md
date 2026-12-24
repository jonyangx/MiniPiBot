# TC-D002-0009 容量护栏驱逐

```json tc
{
  "id": "TC-D002-0009",
  "title": "超限按最旧优先驱逐至限内、关闭态零行为、失败跳过续驱逐",
  "owner": "002-reversible-deletion",
  "revision": 2,
  "status": "active",
  "origin_change": "001-trash-mechanism",
  "basis": [
    {
      "id": "BR-013-capacity-eviction",
      "path": "docs/domains/002-reversible-deletion/usecases/002-retention-governance/rules.md"
    },
    {
      "id": "UC-005",
      "path": "docs/domains/002-reversible-deletion/usecases/002-retention-governance/usecase.md"
    }
  ],
  "architecture_refs": [
    "docs/adr/001-trash-mechanism-architecture.md"
  ],
  "given": "构造已知字节数的条目批次（capturedAt 严格可排序）+ maxTotalMiB 注入 + 单条 rm 失败 fault",
  "when": "执行 enforceTrashCapacity：a) 未超限；b) 超限；c) 超限且单条删除失败；d) maxTotalMiB=0",
  "then": "a) 零驱逐；b) 按 capturedAt 升序驱逐至总量回到预算内、驱逐顺序 100% 最旧优先、驱逐可观测（统计/日志）；c) 失败条目跳过、续驱逐后续最旧、诊断记录；d) 零行为（护栏关）",
  "level": "manual",
  "environment": "隔离 tmp；注入假时钟与 rm fault",
  "verify_inputs": [
    {
      "label": "驱逐顺序",
      "keyword": "eviction-order"
    },
    {
      "label": "失败跳过",
      "keyword": "evict-fail-skip"
    }
  ],
  "test_methods": [],
  "supersedes": [],
  "runner_adapter_note": "ease 校验器 runner 绑定为 pytest 中心（def 正则 + junit-xml testsuite）；本仓验证器为 node:test，按 executor/steps/observed 口径记录真实自动化执行证据（非人工用例）"
}
```

**接口覆盖**：API-008（新增分层：正常=超限驱逐、参数=maxTotalMiB=0 关、错误=单条失败续驱逐、幂等=已限内重复执行零驱逐）。
**方法**：边界值（恰好等于预算/超 1 字节）+ 场景法（失败注入）。
