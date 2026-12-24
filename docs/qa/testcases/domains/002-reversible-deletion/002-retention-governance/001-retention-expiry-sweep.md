# TC-D002-0008 保留期到期清理

```json tc
{
  "id": "TC-D002-0008",
  "title": "到期条目整条物理删除、未届满不动、损坏清单按垃圾清理",
  "owner": "002-reversible-deletion",
  "revision": 2,
  "status": "active",
  "origin_change": "001-trash-mechanism",
  "basis": [
    {
      "id": "BR-012-retention-default-7",
      "path": "docs/domains/002-reversible-deletion/usecases/002-retention-governance/rules.md"
    },
    {
      "id": "UC-004",
      "path": "docs/domains/002-reversible-deletion/usecases/002-retention-governance/usecase.md"
    }
  ],
  "architecture_refs": [
    "docs/adr/001-trash-mechanism-architecture.md"
  ],
  "given": "trash 容器内构造条目批次：已过期（capturedAt 超保留期）、临界（恰在保留期边界 ±1s）、未届满、无 manifest 孤儿目录、manifest 损坏条目",
  "when": "执行 sweepExpired(now)（含每日挂接路径 tmp-cleanup.maybeRun 触达）",
  "then": "过期条目（含 manifest）整条消失无残留；未届满不动；边界值按 capturedAt+retentionDays 判定（≥now 即到期）；孤儿/损坏条目被清理并记诊断；清理统计计数正确",
  "level": "manual",
  "environment": "隔离 tmp；注入假时钟",
  "verify_inputs": [
    {
      "label": "到期判定",
      "keyword": "expiry"
    },
    {
      "label": "损坏清单",
      "keyword": "corrupt-manifest"
    }
  ],
  "test_methods": [],
  "supersedes": [],
  "runner_adapter_note": "ease 校验器 runner 绑定为 pytest 中心（def 正则 + junit-xml testsuite）；本仓验证器为 node:test，按 executor/steps/observed 口径记录真实自动化执行证据（非人工用例）"
}
```

**接口覆盖**：API-007（新增分层：正常=到期整条结算、参数=空容器 no-op、错误=损坏清单容错+诊断、幂等=重复 sweep 无二次删除）。
**方法**：边界值分析（retentionDays 边界 ±1）+ 等价类（有效/孤儿/损坏三类条目）。选择理由：时间边界 + 数据形态分档 → BVA+ECP。
