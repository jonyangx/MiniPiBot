# TC-D002-0012 体检三项与未启用态明示

```json tc
{
  "id": "TC-D002-0012",
  "title": "doctor trash 体检：目录可写性、EXDEV 预检落诊断、护栏状态；off 明示不误报",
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
      "id": "BR-010-cross-device-fallback",
      "path": "docs/domains/002-reversible-deletion/usecases/001-trash-capture/rules.md"
    },
    {
      "id": "UC-010",
      "path": "docs/domains/002-reversible-deletion/usecases/003-restore-observability/usecase.md"
    }
  ],
  "architecture_refs": [
    "docs/adr/001-trash-mechanism-architecture.md"
  ],
  "given": "四种环境：启用+可写+同卷、启用+只读 fault、启用+跨设备注入、off 态",
  "when": "运行 trashDoctorChecks（doctor 装配路径）",
  "then": "启用+同卷：三项 ok（EXDEV 预检 detail 注明同卷）；只读 fault：trash-dir warn 带可读原因；跨设备注入：trash-exdev 体检反映 EXDEV 形态且诊断落盘（首删前已知）；off 态：单条「未启用（delete.trash.enabled=false；合法稳态）」status=ok 不误报；Orca 根体检反映 orca.userDataPath 解析实况（A3）",
  "level": "manual",
  "environment": "隔离 stateDir；fs fault 注入；诊断采集断言",
  "verify_inputs": [
    {
      "label": "体检三项",
      "keyword": "doctor-checks"
    },
    {
      "label": "off 明示",
      "keyword": "off-disclosure"
    }
  ],
  "test_methods": [],
  "supersedes": [],
  "runner_adapter_note": "ease 校验器 runner 绑定为 pytest 中心（def 正则 + junit-xml testsuite）；本仓验证器为 node:test，按 executor/steps/observed 口径记录真实自动化执行证据（非人工用例）"
}
```

**接口覆盖**：API-010（新增分层：正常=三项齐备、参数=—、错误=只读/跨设备注入分支、幂等=只读重复一致）。
**方法**：场景法（环境矩阵）+ 诊断落盘断言。
