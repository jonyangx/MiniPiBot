# TC-D002-0007 清除护栏（purge）

```json tc
{
  "id": "TC-D002-0007",
  "title": "purge 默认演练、显式确认才实删、服务存活拒绝",
  "owner": "002-reversible-deletion",
  "revision": 2,
  "status": "active",
  "origin_change": "001-trash-mechanism",
  "basis": [
    {
      "id": "BR-018-purge-guardrails",
      "path": "docs/domains/002-reversible-deletion/usecases/003-restore-observability/rules.md"
    },
    {
      "id": "UC-009",
      "path": "docs/domains/002-reversible-deletion/usecases/003-restore-observability/usecase.md"
    }
  ],
  "architecture_refs": [
    "docs/adr/001-trash-mechanism-architecture.md"
  ],
  "given": "容器内若干条目；CLI purge（有/无 --yes）；服务存活探测（控制通道在/不在）两种环境",
  "when": "a) purge 无 --yes；b) purge --yes 且服务存活；c) purge --yes 且服务停止；d) purge --json；e) 空容器 purge --yes",
  "then": "a) 仅演练输出（将删条目数与字节汇总）、零实删；b) 拒绝执行（退出码 2，防内存态互踩，session clear 先例口径）；c) 整批实删并输出结算（条目数/字节）；d) stdout 恒为合法 JSON；e) no-op 成功",
  "level": "manual",
  "environment": "隔离 stateDir + CLI 测试入口；服务存活探测注入",
  "verify_inputs": [
    {
      "label": "演练默认",
      "keyword": "dry-run"
    },
    {
      "label": "存活拒绝",
      "keyword": "alive-refuse"
    }
  ],
  "test_methods": [],
  "supersedes": [],
  "runner_adapter_note": "ease 校验器 runner 绑定为 pytest 中心（def 正则 + junit-xml testsuite）；本仓验证器为 node:test，按 executor/steps/observed 口径记录真实自动化执行证据（非人工用例）"
}
```

**接口覆盖**：API-006 + CLI-003（新增分层：正常=实删结算、参数=--yes 缺省演练、错误=服务存活拒绝、幂等=空容器/重复 purge no-op）。
**方法**：场景法 + 守卫断言（拒绝路径优先级高于实删路径）。
