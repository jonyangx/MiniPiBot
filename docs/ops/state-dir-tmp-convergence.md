# stateDir 临时产物收敛：来源清单、变更与存量迁移方案（2026-12-21）

任务：定位并修复 MiniPiBot 在 `~/.minipibot` 根目录散落生成临时文件/目录的问题，收敛到 `~/.minipibot/tmp/`，并提供一次性存量迁移方案。

## 1. 来源清单（排查结论）

对 `src/` + `tools/` 全量排查后，临时产物分三类：

### A. 已合规（本就落在 `<stateDir>/tmp/` 下，无需改动）

| 调用点 | 落点 |
|---|---|
| `tools/script-shell.ts:141` 审批脚本暂存 | `tmp/scripts/script-<uuid>.<ext>` |
| `src/infra/spillover.ts` 工具结果溢出 | `tmp/spillover/` |
| `src/channel/attachments.ts:214` 附件 inbox | `tmp/wecom-attachments/` |
| `src/channel/attachment-document.ts:462` 文档索引 mkdtemp | 附件目录内（tmp/ 下） |
| `tools/workspace-state.ts:100` 编码检查点 | `tmp/checkpoints/` |
| `tools/job-process.ts:145` 作业输出 | `tmp/jobs/` |
| `tools/media.ts:146` / `media-minimax.ts` 生图产物 | `tmp/media/` |
| `src/chat/approval-undo.ts:112` 撤销快照 | `tmp/approval-undo/` |
| `src/infra/workspaces.ts` 编码工作区 | `tmp/coding/` |
| `src/ops/ops.ts:341` /update npm 缓存 | `tmp/npm-cache/` |
| `tools/doc-read.ts:121` 解包读取 | `tmp/archive-<random>/` |

### B. 散落源（本次修复——mkdtemp/暂存建在目标同级，进程被 SIGKILL/断电（Pi 第一故障源）打断时残留物散落）

| 调用点 | 旧落点 | 散落形态 | 处置 |
|---|---|---|---|
| `src/infra/directory-lock.ts:45`（调用方 `src/config/runtime-config.ts` config.json 锁、`src/ops/pi-runtime.ts` 运行时锁） | `<stateDir>/.config-json.lock-*`、`.pi-runtime.lock-*` | stateDir 根目录残留 `<lock>-XXXXXX` 暂存目录 | 新增 `stageDir` 选项，两个调用方均传 `<stateDir>/tmp/lock-stage`；同文件系统 rename，原子性不变 |
| `src/chat/skill-install.ts:105` skill 安装暂存 | `skills/.install-*` | skills/ 下伪 skill 目录（会被技能扫描误认） | 暂存改到 `<stateDir>/tmp/skill-install-<random>`，rename 发布进 skills/ |
| `src/ops/ops.ts:115` `copyOpsScripts` 运维脚本暂存 | `bin/.minipibot-scripts-*` | bin/ 下残留 | 新增 `stageDir` 参数，update 调用方传 `<stateDir>/tmp`；缺省保持旧行为（兼容） |
| 原子写暂存（`config-files.ts` writeJsonAtomic、`durable-write.ts`、`env-file.ts`、`boot-recovery.ts`、`recovery.ts`） | 与目标同目录的 `<name>.<uuid>.tmp` / `.<name>.<uuid>.tmp` | stateDir 根目录 `.tmp` 残留（仅崩溃时） | **不改**（同目录暂存是 fsync 目录契约的刻意设计，writeJsonDurable 依赖它）；由 sweep-root 收敛存量 |

### C. 非根目录、可自愈或刻意保留（不改，说明如下）

| 调用点 | 落点 | 理由 |
|---|---|---|
| `src/chat/memory-history.ts:373` 索引重建暂存 | `memories/<scope>/.rebuild-*` | 位于私有记忆目录内（非 stateDir 根）；重建有 retire/quarantine 恢复链，暂存位改动风险大于收益 |
| `src/ops/pi-runtime.ts:311` release 安装暂存 | `runtime/releases/release-*` | finally 全量清理；currentRuntime 经 `current` symlink 严格校验（`src/infra/sdk.ts:17`），残留目录不会被误激活；runtime/ 属保留资产 |
| `src/ops/self-repair-install.ts:172` | `self-repair/tmp-stage/` | 修复流程启动时整体 rmSync 自清 |
| `src/ops/update-recovery.ts` 更新暂存 | 仓库内 `.minipibot-update-repo-*`、bin/ `.minipibot-update-bin-<txid>` | 仓库内不属 stateDir；bin/ 形态已入 sweep-root 模式清单 |
| `tools/doc-read.ts:213` 打包暂存 | 输出文件同目录 `.minipibot-pack-*` | 用户产物区（workspace），刻意同目录硬链接，非 stateDir 范畴 |
| `src/chat/skill-install.ts:147` git 克隆、`src/cli/commands/service.ts:241` 更新预览、`tools/media-minimax.ts:112` 兜底 | `os.tmpdir()` | 系统 /tmp，OS 自管，不属 stateDir |
| win32 命令批处理（`platform.ts:838`） | 调用方传 dir（`tmp/jobs` 或 os.tmpdir） | 已合规 |

**定期清理现状**：`src/ops/tmp-cleanup.ts`（BRD-018）已有缺省每日一次清理（60s sweeper 驱动、`tmp.hour` 可配、缺省 4 点、`tmp.days=3` 保留期、容量护栏 `tmp.maxTotalMiB`、STRUCTURAL_ROOTS 保护活跃容器、`minipibot tmp status|clean` 运维命令）——本次修复的各暂存点收敛进 tmp/ 后即自动纳入该机制，无需新增调度。

## 2. 变更文件清单

- `src/infra/directory-lock.ts` — `acquireDirectoryLock` 新增可选 `stageDir`（缺省行为不变）
- `src/config/runtime-config.ts` — config.json 锁暂存收敛到 `tmp/lock-stage`
- `src/ops/pi-runtime.ts` — 运行时锁暂存收敛到 `tmp/lock-stage`
- `src/chat/skill-install.ts` — 安装暂存收敛到 `tmp/skill-install-*`
- `src/ops/ops.ts` — `copyOpsScripts` 新增可选 `stageDir`；update 调用方传 `<stateDir>/tmp`
- `src/ops/tmp-cleanup.ts` — 新增 `collectRootScatter`/`sweepRootScatter`（散落产物扫描+移动收敛）；STRUCTURAL_ROOTS 补登 `lock-stage`
- `src/cli/commands/tmp.ts` — 新增 `minipibot tmp sweep-root [--yes]`（默认 dry-run 打印清单）
- `docs/brd/018-tmp-cleanup.md` — §3 总账补登三个新 tmp 生产者（R1 准入契约）
- `test/ops/tmp-cleanup-ledger.test.ts` — 总账双向 pin 同步
- `test/infra/directory-lock.test.ts`（新）— stageDir 落点/无同级残留/惰性建目录
- `test/ops/tmp-sweep-root.test.ts`（新）— 散落识别只认已知模式+24h 门槛；dry-run 不动盘；apply 移动到 tmp/root-swept/ 且状态/配置/凭据/年轻条目原样保留；收敛产物随 cleanTempDir 常规回收
- `test/chat/skill-install.test.ts` — 补暂存收敛断言（成功/失败均不残留）
- `test/ops/ops.test.ts` — copyOpsScripts stageDir 落点断言

## 3. 验证证据

- `npm run build`（tsc --noEmit）干净。
- 全量 `npm test`：1623 tests，**1620 pass / 3 skipped / 0 fail**。
  注：本机 Node v26.0.0 对 `npm test` 脚本里的 `--test test/` 目录参数报 `ERR_UNSUPPORTED_DIR_IMPORT`（环境限制，与本变更无关）；以显式文件清单 `--test $(find test -name '*.test.ts')` 等价执行。
- CLI 冒烟（隔离 stateDir）：`minipibot tmp sweep-root` dry-run 打印 2 条散落产物清单不动盘；`--yes` 后移动到 `tmp/root-swept/<批次>/`，config.json / pairings.json / .env 原样保留。

## 4. 存量迁移方案（不自动执行，由运营者决定）

**命令**（仓库已有 CLI，无需脚本）：

```bash
# 1) 查看：默认 dry-run，打印将被移动的完整清单（路径/类别/年龄），不动盘
minipibot tmp sweep-root

# 2) 执行：把清单内条目移动到 ~/.minipibot/tmp/root-swept/<批次>/（不删除，可人工检查）
minipibot tmp sweep-root --yes
```

安全设计：

- 只认**已知散落模式**（任何状态/配置/凭据文件名都不可能命中）：根目录 `*.tmp`（原子写残留）、根目录 `.xxx.lock-*`（目录锁暂存，在持锁目录无 `-XXXX` 后缀不命中）、`skills/.install-*`、`bin/.minipibot-scripts-*` / `.minipibot-update-bin-*`。
- **24h mtime 门槛**：保留期内的条目视为在途，绝不触碰；绝不递归、绝不跟随 symlink。
- 动作是**移动**而非删除：落入 `tmp/root-swept/` 后随每日 tmp-cleanup 按常规保留期（默认 3 天）自动过期回收——想人工确认可在 3 天内检查该目录。
- 建议**先停服务再执行**（避免与在途写竞争；不做也安全——24h 门槛兜底）；执行后无需重启（该命令纯离线文件操作）。
- 绝不触碰的目录（按约束）：`.claude/`、`.pi/`、`runtime/`、`skills/` 真实技能、`memories/`、`sessions/`、`config.json`、`pairings.json`、`models.json`、`channels.json`、orchestration 状态等——扫描根本不进入这些路径的匹配模式。
- `runtime/releases/release-*` 暂存残留（如有）：受 runtime/ 保留约束不自动处理；确认 `current` 指向后可手工删除非 current 的 `release-*` 目录。
