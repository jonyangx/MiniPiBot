# TC-D002-0013 删除影响预览标注与判定-执行一致性（impactPreview 修改）

```json tc
{
  "id": "TC-D002-0013",
  "title": "影响预览追加可恢复性标注且标注判定与执行拦截共用同一 verdict 单点",
  "owner": "002-reversible-deletion",
  "revision": 2,
  "status": "active",
  "origin_change": "001-trash-mechanism",
  "basis": [
    {
      "id": "BR-007-card-recoverable-annotation",
      "path": "docs/domains/002-reversible-deletion/usecases/001-trash-capture/rules.md"
    },
    {
      "id": "BR-005-trash-off-identity",
      "path": "docs/domains/002-reversible-deletion/usecases/001-trash-capture/rules.md"
    },
    {
      "id": "UC-003",
      "path": "docs/domains/002-reversible-deletion/usecases/001-trash-capture/usecase.md"
    }
  ],
  "architecture_refs": [
    "docs/adr/001-trash-mechanism-architecture.md"
  ],
  "given": "注入 verdict 判定器的 impactPreview；样例命令（界内 rm、界外 rm、混合批次、shred、off 态 rm、解析失败形态）",
  "when": "生成影响预览并对同一命令走 executePending 入桶拦截",
  "then": "界内→卡面含「♻ 可恢复：trash 保留 N 天」且执行走 capture；界外→明示「不可恢复/物理删除」且执行物理删除；混合批→最保守口径（含不可恢复成分必须明示）；off→不出现任何「可恢复」字样；解析失败形态→标注降级为不可恢复且执行物理删除（判定-执行一致性：绝不出现「标了可恢复却物理删」反例）；shred/truncate→不可恢复标注且现状执行（内容破坏不拦截）",
  "level": "manual",
  "environment": "真实 SDK 装配（approval-cards 渲染路径）+ 注入 verdict；隔离 tmp",
  "verify_inputs": [
    {
      "label": "界内",
      "keyword": "in-root"
    },
    {
      "label": "界外",
      "keyword": "outside"
    },
    {
      "label": "混合",
      "keyword": "mixed"
    },
    {
      "label": "off",
      "keyword": "off-state"
    }
  ],
  "test_methods": [],
  "supersedes": [],
  "runner_adapter_note": "ease 校验器 runner 绑定为 pytest 中心（def 正则 + junit-xml testsuite）；本仓验证器为 node:test，按 executor/steps/observed 口径记录真实自动化执行证据（非人工用例）"
}
```

**接口覆盖**：MOD-001 impactPreview（修改分层：新增全量=上述四态标注 + 兼容回归=TC-D002-0015 off 恒等与 TC-D002-0014 卡面结构回归；消费者兼容结论=回归档）。
**方法**：判定表（标注三态 × 执行路径一致性）+ 一致性断言（标注集合 == 拦截判定集合）。
