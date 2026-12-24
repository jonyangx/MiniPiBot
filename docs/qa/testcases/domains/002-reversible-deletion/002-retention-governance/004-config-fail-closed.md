# TC-D002-0016 配置校验 fail-closed 与重启门

```json tc
{
  "id": "TC-D002-0016",
  "title": "delete.trash 配置四键 fail-closed 校验、env 覆盖与需重启语义",
  "owner": "002-reversible-deletion",
  "revision": 2,
  "status": "active",
  "origin_change": "001-trash-mechanism",
  "basis": [
    {
      "id": "BR-019-config-restart-gate",
      "path": "docs/domains/002-reversible-deletion/usecases/003-restore-observability/rules.md"
    },
    {
      "id": "BR-015-roots-union-append",
      "path": "docs/domains/002-reversible-deletion/usecases/001-trash-capture/rules.md"
    },
    {
      "id": "BR-005-trash-off-identity",
      "path": "docs/domains/002-reversible-deletion/usecases/001-trash-capture/rules.md"
    }
  ],
  "architecture_refs": [
    "docs/adr/001-trash-mechanism-architecture.md"
  ],
  "given": "config.json delete.trash 各键合法/非法样例（roots 相对路径、retentionDays 越界/负数、maxTotalMiB 越界、未知键、enabled 非布尔）与 MINIPIBOT_TRASH_* env 样例",
  "when": "loadConfig / validateConfigObject",
  "then": "非法键启动即拒（fail-closed，错误信息带 delete.trash.<key> 路径）；合法键三层取值 env > config > 默认；缺省 = 关/7/关/空；reloadHotConfig 不含 delete 段（改配置需重启生效，运行态不热更）；无 delete 段的旧 config.json 完全合法",
  "level": "manual",
  "environment": "隔离 stateDir（临时 config.json）；env 注入",
  "verify_inputs": [
    {
      "label": "fail-closed",
      "keyword": "schema-reject"
    },
    {
      "label": "重启门",
      "keyword": "restart-gate"
    }
  ],
  "test_methods": [],
  "supersedes": [],
  "runner_adapter_note": "ease 校验器 runner 绑定为 pytest 中心（def 正则 + junit-xml testsuite）；本仓验证器为 node:test，按 executor/steps/observed 口径记录真实自动化执行证据（非人工用例）"
}
```

**接口覆盖**：§4.4 配置接口（新增分层：正常=四键合法装载、参数=非法值逐键拒绝、错误=错误路径可读、幂等=同配置重载一致）。
**方法**：等价类（合法/非法值域）+ 边界值（INT_IN 边界）。
