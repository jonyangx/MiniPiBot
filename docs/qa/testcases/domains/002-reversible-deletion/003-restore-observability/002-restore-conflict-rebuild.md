# TC-D002-0005 恢复冲突拒并与层级重建

```json tc
{
  "id": "TC-D002-0005",
  "title": "恢复目标已存在拒并列冲突、层级缺失重建、条目保留可重试",
  "owner": "002-reversible-deletion",
  "revision": 2,
  "status": "active",
  "origin_change": "001-trash-mechanism",
  "basis": [
    {
      "id": "BR-017-no-silent-overwrite",
      "path": "docs/domains/002-reversible-deletion/usecases/003-restore-observability/rules.md"
    },
    {
      "id": "UC-008",
      "path": "docs/domains/002-reversible-deletion/usecases/003-restore-observability/usecase.md"
    }
  ],
  "architecture_refs": [
    "docs/adr/001-trash-mechanism-architecture.md"
  ],
  "given": "条目 A（原路径空闲）、条目 B（原路径已被新文件占用）、条目 C（原路径整层目录已删）、多目标 undo 快照条目（部分目标冲突）",
  "when": "对 A/B/C/快照条目分别执行 restoreEntry（/trash restore 与 CLI restore 两入口）",
  "then": "A 恢复成功且内容逐字节一致；B 拒绝并列出全部冲突明细、条目保留、现况不动（零静默覆盖反例）；C 层级重建后恢复成功；快照条目任一目标冲突 → 整条拒绝并列明细（全有或全无）；恢复后条目整条结算消失",
  "level": "manual",
  "environment": "隔离 tmp；真实 fs",
  "verify_inputs": [
    {
      "label": "冲突拒并",
      "keyword": "conflict"
    },
    {
      "label": "层级重建",
      "keyword": "rebuild"
    }
  ],
  "test_methods": [],
  "supersedes": [],
  "runner_adapter_note": "ease 校验器 runner 绑定为 pytest 中心（def 正则 + junit-xml testsuite）；本仓验证器为 node:test，按 executor/steps/observed 口径记录真实自动化执行证据（非人工用例）"
}
```

**接口覆盖**：API-005 + CMD-002 + CLI-002（新增分层：正常=恢复往返、参数=不存在 ID→missing、错误=冲突明细、幂等=冲突拒绝后排除障碍重试成功）。
**方法**：场景法（UC-008 主/异常流程）+ 错误响应逐码覆盖。
