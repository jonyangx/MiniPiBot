# ADR-001: 删除类操作可逆化——宿主 trash 暂存层架构

## Metadata

| Field | Value |
|-------|-------|
| **Status** | Accepted |
| **Date** | 2026-12-24 |
| **Decision ID** | ADR-001 |
| **Supersedes** | N/A（首份 ADR） |
| **Superseded by** | N/A |
| **Trigger Source** | flow-2-design |
| **Approval** | team-lead（BRD-045 立项 + Flow 2 设计评审通过；批准记录：.eases/001-trash-mechanism/flow-2-design/checklists/gate-submission.md） |
| **Realization** | unknown（Flow 3 实现后回填） |
| **Change Refs** | 001-trash-mechanism（docs/brd/045-reversible-delete-trash.md） |
| **Source Document** | docs/brd/045-reversible-delete-trash.md |

## Context

MiniPiBot 的删除类命令（rm/mv 覆盖等）经审批链批准后由 shell 启动器物理删除，误删不可逆；现有 /undo（BRD-014 R6）仅覆盖 10 分钟内存快照窗且只备份普通文件（排除目录/符号链接/超限目标）。BRD-045 要求为删除类操作建立可逆层：界内非保护删除先入受管 trash 暂存区再完成删除语义，保留期内可恢复；默认关闭（off = 现状逐字节一致）。

约束（AGENTS.md/章程 MUST）：erasable TypeScript、平台抽象单点 src/infra/platform.ts、原子写 0600 惯例、最小装配不回退、敏感/硬拒先行不可经审批放行、Pi 4 内存预算（不新增常驻进程）、STRUCTURAL_ROOTS 八容器语义不回退。

## Options Comparison

| Option | Pros | Cons | Notes |
|--------|------|------|-------|
| Option A: 宿主级 trash 暂存模块（src/infra/trash.ts 单点，审批执行缝拦截） | 判定/执行/标注同源单点；复用既有审批链与每日清理驱动；零新依赖；off 恒等容易保证（装配传 undefined 即旁路） | 需触碰审批执行链（安全核心，须 Chesterton's Fence 审查） | 采纳 |
| Option B: 扩展 BRD-014 undo 快照为持久化 | 改动面最小 | undo 语义是「回滚本轮全部文件操作」，与 trash「按命令入桶+保留期治理」语义不合；undo 目录 3 天 tmp 过期与 7 天保留期冲突；目录/链接排除逻辑需推翻重写 | 语义耦合，拒绝 |
| Option C: git stash/工作区快照兜底 | 零新代码 | 依赖工作区是 git 仓；对非 git 目录/大二进制无效；恢复粒度粗（整工作区） | 覆盖不足，拒绝 |
| Option D: 独立回收站进程/守护 | 隔离崩溃 | 违反「不新增常驻进程」章程 MUST；Pi 内存预算不容纳 | 章程违规，拒绝 |

## Decision

采纳 Option A。要点：

1. **单点原语**：`src/infra/trash.ts`（API-002..010）承载 capture/restore/list/purge/sweep/capacity/stats/doctor；判定 `captureVerdict`（API-001）落 `tools/risk.ts`（与风险分类同域，卡面标注与执行拦截消费同一四态：recoverable/outside-root/protected/disabled）。
2. **拦截缝**：approval-exec.ts `executePending` command 分支，undo 内存快照之后、命令启动之前；入桶失败 = 删除失败（A1 fail-closed），绝不退化为物理删除。
3. **治理挂既有驱动**：trash 根注册 STRUCTURAL_ROOTS（追加键）；保留期清扫与容量驱逐挂 createTempCleaner 每日时刻串行执行；retentionDays 默认 7（A2），0 = 语义关闭。
4. **入口分层**：/trash 宿主直答（list/restore，仅单聊管理员，模型不可直达）；CLI `minipibot trash`（list/restore/purge 默认演练 + 服务存活拒绝）；聊天内无 purge。
5. **配置门**：config.json `delete.trash.*` + 四 env 键，fail-closed 拒启、需重启（BR-019）；Orca 根以 orca.userDataPath 单源（A3）。
6. **双窗并存**：BRD-014 undo 10 分钟内存窗保持不动，过期/清退后载荷移交 trash 持久窗（注册表 API 不变）。

## Decision Basis

- BRD-045 R1–R7 + §4 安全红线（用户拍板：默认关、敏感/系统路径永不 trash 化、宿主入口模型不可直达）。
- Flow 1 领域权威：UC-001..010 / BR-001..020（docs/domains/002-reversible-deletion/usecases/，30 元素对账清单已验证）。
- 源码实测锚点（worktree HEAD 10b49118）：approval-exec.ts executePending:85、approval-undo.ts resolveSafeWorkspacePath:314（逐段反链接先例）、tmp-cleanup.ts STRUCTURAL_ROOTS:49、platform.ts atomicReplace:644。
- Flow 2 对抗自查：判定-执行一致性（标注可恢复却物理删 = 最恶劣失效）经同一 verdict 单点消除；EXDEV 大目标 20MB/200 文件上限沿 approval-undo 先例。

## Risks and Mitigation

| Risk | Severity | Mitigation |
|------|----------|------------|
| 标注与执行结局不一致（标可恢复却物理删） | High | captureVerdict 单点 + 执行时重算 + TC-D002-0013 一致性回归 |
| 入桶中途失败留下半入桶状态 | High | 先内容后 manifest；失败 rollbackCaptured 逆序搬回（BR-011）；A1 fail-closed |
| trash 无限膨胀占满 SD | Medium | 保留期默认 7 天 + 容量护栏最旧驱逐 + tmp.maxTotalMiB 兜底 |
| STRUCTURAL_ROOTS 注册遗漏导致整树误删 | Medium | ledger 守卫测试同步补登（T004）；TRASH_STATE_DIR 固定于 tmp/trash 单层 |
| 符号链接逃逸越界捕获 | High | captureVerdict realpath + lstat 链识破逃逸；恢复侧逐段反链接围栏（BR-006/017） |
| EXDEV 大目标退化语义误标 | Medium | 超限即 CaptureError（BR-010），调用方 fail-closed；doctor EXDEV 预检提示 |
| 默认关态回归 | High | 装配传 undefined 旁路 + TC-D002-0015 off 恒等 e2e 断言 |

## Rollback Strategy

触发条件：上机实测出现 off 态行为漂移、或 trash 路径导致 Pi 内存/SD 超预算、或出现数据一致性事故。

步骤：config.json `delete.trash.enabled=false`（配置门即回退开关——off = 现状逐字节一致，无需回滚代码）；若需彻底移除，revert trash 相关提交即可——新增模块独立、修改点均为注释锚定的窄缝，git revert 无连锁。

---

## Architecture Impact

- **Impact Level**: L1（新增 infra 模块 + 审批链窄缝接入，不改模块边界）
- **Dependency topology**: infra/trash.ts 不依赖 chat 域；chat(审批) / ops(tmp-cleanup, doctor) / cli 三方消费
- **Module boundaries**: 新增 src/infra/trash.ts、src/cli/commands/trash.ts；修改 12 文件见 code-mapping.md
- **Data architecture**: `<stateDir>/tmp/trash/<entryId>/{manifest.json, payload/}` + trash-state.json（0600 原子写）
- **Interface contracts**: API-001..010 / CMD-001..003 / CLI-001..003（arch-design §4 权威）
- **Operations**: 每日 tmp 清理后串行 trash 清扫；doctor 新增体检组；/status 新增 Trash 行
- **NFR propagation**: 同卷 rename O(1)；EXDEV 受限快照上限 20MB/200 文件；零新常驻内存（关闭态装配面零膨胀）
- **Affected Modules**: 见 change-impact.json IMP-001..017

## Consistency Check

| Check Item | Status | Notes |
|------------|--------|-------|
| 章程 I 运行时与资源 | Compliant | 零新依赖、无新进程、erasable TS |
| 章程 II 入口、权限与状态 | Compliant | 宿主直答入口；恢复限运营者；状态目录私有 |
| 章程 III 兼容性 | Compliant | 默认关 = 现状逐字节一致（R6） |
| 章程 IV 交付验证 | Compliant | 16 长期 TC 含 e2e 装配级断言 |
| 章程 V 变更追溯 | Compliant | BRD→UC/BR→设计→TC→任务全链锚定 |
| BRD-018 STRUCTURAL_ROOTS 契约 | Consistent | union 追加键 + ledger 守卫补登 |
| BRD-014 Smart Approve | Consistent | undo API 面不变，仅持久层切换 |

## Quantified Evidence

| Metric | Actual Value | Target/Threshold | Source | Verdict |
|--------|-------------|------------------|--------|---------|
| 同卷 rename 入桶 | 待上机实测 | ≤10ms/条（估算） | Flow 3 TDD | Pending |
| EXDEV 快照上限 | 20MB/200 文件 | 沿 approval-undo DEFAULT_MAX_BYTES/FILES | src/chat/approval-undo.ts 常量 | Pass（设计对齐） |

> 上机实测前一切性能表述均为估算（AGENTS.md 验证状态纪律）。

## Implementation Evidence

**Actual Implementation**（2026-12-24，T001–T026 全量 GREEN）：
- 单点模块 `src/infra/trash.ts`（API-001..010 全导出：captureVerdict 判定单点在 `tools/risk.ts`；trashDelete/snapshotAsTrashEntry/listEntries/restoreEntry/purgeAll/sweepExpired/enforceTrashCapacity/trashStats/trashDoctorChecks）。
- 审批拦截 `src/chat/approval-exec.ts`（trashCaptureIntercept——入桶成功才完成删除语义，失败 fail-closed 保留原状）；卡面标注 `tools/risk.ts trashImpactAnnotation` 经 `src/chat/approval.ts trashPreviewDeps`/ImpactDeps 注入（impactPreview 保持纯函数）。
- 装配单点 `src/ops/serve-approval.ts`（TrashCtx 构造：enabled 且 retentionDays>0，注入 ApprovalGate + ApprovalUndoStore；关闭 undefined 装配面零膨胀）；`src/chat/approval-undo.ts handoffToTrash`（BR-009 双窗移交，origin=undo）。
- 可观测：`src/chat/commands-report.ts`（trashStatus/formatTrashStatus）+ `src/chat/router.ts` 透传 + `src/ops/serve.ts` 恒注入 + `src/ops/doctor.ts` trashDoctorChecks 注册。
- 配置 `src/config/config.ts` delete.trash 四键 fail-closed（BR-019 需重启）；治理挂接 `src/ops/tmp-cleanup.ts`（STRUCTURAL_ROOTS 十容器 + 每日 sweep/驱逐串行）。
- 实现与设计一致，无偏差。

**Runtime Data**：
- 分支内全量 `npm test`：1860 tests / 1851 pass / 1 fail（reflect-digest——分支基线继承的上游可移植性缺陷，develop 6168084 已修） / 8 skipped；`npm run build`（tsc --noEmit）exit 0。
- 16 长期 TC 对账（manage_test_assets admission/execution/obligation-recovery）全 pass；change-impact delivery 校验 passed（冻结提交 a2a278e）。
- 同卷 rename 入桶耗时：**未实测**（见 Quantified Evidence Pending 行；上机实测按七问清单另行执行）。

**Implementation Date**: 2026-12-24

## Follow-up Actions

| Action | Skill/Command | Notes |
|--------|--------------|-------|
| 实现 trash.ts 函数体 | flow-3-implement | tasks.md T001..T026 |
| 上机实测入桶耗时与内存增量 | 设备端验证 | 七问清单纪律（deploy/onboard-verify.md） |
