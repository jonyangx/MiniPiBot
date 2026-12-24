# TC-D002-0006 入桶→恢复往返一致与 symlink 重建

```json tc
{
  "id": "TC-D002-0006",
  "title": "同卷与跨设备两条路径的入桶→恢复往返内容逐字节一致（SC-001 验收口径）",
  "owner": "002-reversible-deletion",
  "revision": 2,
  "status": "active",
  "origin_change": "001-trash-mechanism",
  "basis": [
    {
      "id": "UC-001",
      "path": "docs/domains/002-reversible-deletion/usecases/001-trash-capture/usecase.md"
    },
    {
      "id": "BR-010-cross-device-fallback",
      "path": "docs/domains/002-reversible-deletion/usecases/001-trash-capture/rules.md"
    },
    {
      "id": "BR-006-symlink-body-capture",
      "path": "docs/domains/002-reversible-deletion/usecases/001-trash-capture/rules.md"
    }
  ],
  "architecture_refs": [
    "docs/adr/001-trash-mechanism-architecture.md"
  ],
  "given": "样例集：普通文件（含二进制与 utf-8 中文内容）、目录树、symlink；EXDEV 注入开关",
  "when": "同卷与 EXDEV 两路径分别执行 trashDelete → restoreEntry 往返，并对重复恢复同一已结算条目再次调用",
  "then": "往返后内容与删除前逐字节一致（sha256/size/mode 一致）；symlink 条目恢复后重建为链接（目标不变）；对已结算条目重复恢复返回 missing（幂等、不复活）；同原路径两条目先后恢复时第二笔按冲突拒绝（spec 边界情况）",
  "level": "manual",
  "environment": "隔离 tmp；EXDEV fault 注入；真实 fs",
  "verify_inputs": [
    {
      "label": "同卷往返",
      "keyword": "roundtrip"
    },
    {
      "label": "EXDEV 往返",
      "keyword": "exdev-roundtrip"
    }
  ],
  "test_methods": [],
  "supersedes": [],
  "runner_adapter_note": "ease 校验器 runner 绑定为 pytest 中心（def 正则 + junit-xml testsuite）；本仓验证器为 node:test，按 executor/steps/observed 口径记录真实自动化执行证据（非人工用例）"
}
```

**接口覆盖**：API-005/API-002 联合（新增分层补充：幂等/并发档——重复恢复 missing；并发=同 chatKey 串行假设下的往返原子性）。
**方法**：场景法（端到端往返）+ 属性断言（逐字节一致不变量）。
