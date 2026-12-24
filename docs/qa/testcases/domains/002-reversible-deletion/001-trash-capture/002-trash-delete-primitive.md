# TC-D002-0002 入桶原语移动语义（trashDelete）

```json tc
{
  "id": "TC-D002-0002",
  "title": "trashDelete 同卷直达、EXDEV 回退校验、symlink 本体化与失败 fail-closed",
  "owner": "002-reversible-deletion",
  "revision": 2,
  "status": "active",
  "origin_change": "001-trash-mechanism",
  "basis": [
    {
      "id": "BR-006-symlink-body-capture",
      "path": "docs/domains/002-reversible-deletion/usecases/001-trash-capture/rules.md"
    },
    {
      "id": "BR-010-cross-device-fallback",
      "path": "docs/domains/002-reversible-deletion/usecases/001-trash-capture/rules.md"
    },
    {
      "id": "BR-011-capture-fail-closed",
      "path": "docs/domains/002-reversible-deletion/usecases/001-trash-capture/rules.md"
    },
    {
      "id": "UC-001",
      "path": "docs/domains/002-reversible-deletion/usecases/001-trash-capture/usecase.md"
    }
  ],
  "architecture_refs": [
    "docs/adr/001-trash-mechanism-architecture.md"
  ],
  "given": "隔离 tmp 根内：普通文件、目录树、symlink（指向根内目标）与注入的 EXDEV/写失败 fault",
  "when": "调用 trashDelete：a) 同卷文件/目录；b) symlink；c) 注入 rename EXDEV（回退 copy+校验+unlink）；d) 注入回退校验失败；e) 注入 manifest 写失败",
  "then": "a) 原路径消失、payload 内容与删除前逐字节一致、manifest 四要素齐备且 0600；b) 仅链接本体入桶（payload 记录链接目标文本）、目标不动；c) 条目可寻址且内容校验一致、源端移除仅在校验通过后发生；d) 不执行源端移除、目标保留原状、条目回滚不留半迁移状态、抛 CaptureError；e) 目标保留原状、CaptureError（绝不回退物理删除）",
  "level": "manual",
  "environment": "隔离 tmp 目录 + 注入 fault（rename/copy/manifest 写）；无网络",
  "verify_inputs": [
    {
      "label": "同卷",
      "keyword": "same-volume"
    },
    {
      "label": "symlink",
      "keyword": "symlink"
    },
    {
      "label": "EXDEV",
      "keyword": "exdev"
    },
    {
      "label": "校验失败",
      "keyword": "verify-fail"
    },
    {
      "label": "manifest 失败",
      "keyword": "manifest-fail"
    }
  ],
  "test_methods": [],
  "supersedes": [],
  "runner_adapter_note": "ease 校验器 runner 绑定为 pytest 中心（def 正则 + junit-xml testsuite）；本仓验证器为 node:test，按 executor/steps/observed 口径记录真实自动化执行证据（非人工用例）"
}
```

**接口覆盖**：API-002（新增分层：正常=同卷/EXDEV 往返一致、参数=非法路径抛错、错误=两个失败注入分支、幂等/并发=对同一目标重复调用第二次报目标不存在且首条目不受扰）。
**方法**：场景法（主成功+备选+异常流程对齐 UC-001 §4.1–4.3）+ 错误注入。选择理由：流程型失败分支多 → 场景法 + fault injection。
