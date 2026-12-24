# TC-D002-0001 入桶裁决四态判定（captureVerdict）

```json tc
{
  "id": "TC-D002-0001",
  "title": "captureVerdict 按边界四态返回正确裁决且受保护集合先行",
  "owner": "002-reversible-deletion",
  "revision": 2,
  "status": "active",
  "origin_change": "001-trash-mechanism",
  "basis": [
    {
      "id": "BR-001-safety-root-boundary",
      "path": "docs/domains/002-reversible-deletion/usecases/001-trash-capture/rules.md"
    },
    {
      "id": "BR-002-protected-never-trash",
      "path": "docs/domains/002-reversible-deletion/usecases/001-trash-capture/rules.md"
    },
    {
      "id": "BR-005-trash-off-identity",
      "path": "docs/domains/002-reversible-deletion/usecases/001-trash-capture/rules.md"
    },
    {
      "id": "BR-015-roots-union-append",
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
  "given": "隔离临时目录构造的声明安全根（工作区根 + 追加根）与样例文件集（根内文件、追加根文件、根外文件、敏感 basename、平台系统路径形态、symlink 逃逸链接、symlink 本体）",
  "when": "分别以 enabled/retentionDays=0/off 三种配置对每个样例调用 captureVerdict，并对根内目录中的越界 symlink 做逃逸用例",
  "then": "界内→recoverable；追加根内→recoverable；根外→outside-root；敏感/硬拒/系统路径→protected（且在任意根配置下均 protected，配置不可越）；symlink 逃逸→outside-root；off 或 retentionDays=0 时恒 disabled 且零 fs 访问；realpath 失败→outside-root（fail-closed）",
  "level": "manual",
  "environment": "隔离 tmp 目录（测试内创建/销毁）；注入假 roots；无网络",
  "verify_inputs": [
    {
      "label": "四态样例",
      "keyword": "four-states"
    },
    {
      "label": "逃逸样例",
      "keyword": "escape"
    }
  ],
  "test_methods": [],
  "supersedes": [],
  "runner_adapter_note": "ease 校验器 runner 绑定为 pytest 中心（def 正则 + junit-xml testsuite）；本仓验证器为 node:test，按 executor/steps/observed 口径记录真实自动化执行证据（非人工用例）"
}
```

**接口覆盖**：API-001（新增接口分层标准：正常路径=四态判定、参数校验=非法路径/realpath 失败、错误响应=fail-closed outside-root、幂等=纯函数同输入同输出）。
**方法**：判定表测试（四态 × 配置矩阵）+ 边界值（根边界相邻路径）。技术选择理由：多条件组合判定规则 → 判定表。
