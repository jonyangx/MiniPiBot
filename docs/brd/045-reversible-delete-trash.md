# BRD-045：删除类操作可逆化（宿主 trash 机制与删除降级）

| 项 | 内容 |
|---|---|
| 项目 | MiniPiBot |
| 状态 | **已实现 2026-12-24**（ease 三阶段流程交付：DOMAIN 002-reversible-deletion / CHANGE 001-trash-mechanism / Strict；R1–R7 全量 + Checkpoint 1/2/3 全 PASS；实现契约见 AGENTS.md「命令审批·删除可逆化」；D4 保留期默认 7 天、D5 Orca 根以 `orca.userDataPath` 单源按推荐落地） |
| 日期 | 2026-12-24（整理立项） |
| 来源 | 用户原始素材（「③ 长期：宿主机制改造（可立项 BRD）」两个可选方向之一）；本 BRD 只立方向 1（trash 机制），方向 2（结构化删除声明）留待 P0 验证后另立项（D1） |
| 目标用户 | 管理员企微单聊（审批删除类命令的运营者）与编码/编排 worker 路径的后续解锁；不改变任何现有主体权限面 |
| 需求一句话 | 宿主为删除类操作引入 trash 机制——删除先移入 `<stateDir>/tmp/trash/` 保留 N 天再物理清除，不可逆删除变成可恢复操作，审批卡面与 `/undo` 获得可恢复语义，并为后继「worker 代跑删除」（方向 2 声明式清单）打地基。 |
| 架构边界 | 改动集中在：新增宿主 trash 原语（单点模块）、删除类影响预览与审批卡标注（`tools/risk.ts` 卡面素材）、`/undo` 快照语义统一（`src/chat/approval-undo.ts`）、tmp-cleanup 结构化容器注册（`src/ops/tmp-cleanup.ts`）、宿主固定入口与 CLI（`src/ops/ops.ts` / `src/cli/`）、配置 schema（`src/config/`）。**不动**：敏感/硬拒先行且不可经审批放行、删除类永不自动放行（信封/规则/reviewer 排除）、分类器判定顺序、群聊无工具、装配不变量、不新增常驻进程与重依赖 |
| 关联 | BRD-014（Smart Approve：`/undo` 10min 快照是本 BRD 的直接前身；autoAllow 删除排除红线）、BRD-018（tmp-cleanup STRUCTURAL_ROOTS 模式——trash 容器注册的先例 `approval-undo`）、BRD-001（审批卡形态）、BRD-032（跨平台 move/原子替换语义——trash 原语的平台层依赖）、BRD-004（附件围栏 realpath 先例——边界判定同款）、BRD-035 R4（门禁载体先行不可放行先例）、BRD-042（审批摩擦治理——本 BRD 是其「删除类审批信任」的长期件）、BRD-037/038/043/044（Orca 生态——方向 2 的业务场景与 `orca.userDataPath` 路径单源） |

---

## 1. 背景：删除类的现行姿态与不可逆代价

### 1.1 现状矩阵（2026-12-24 对照仓库代码核实）

| 路径 | 删除类操作现状 | 依据 |
|---|---|---|
| 主会话 bash（审批模式） | `rm`/`rmdir`/`unlink`/`shred`/`truncate` 出**人工审批卡**（白名单外 + 内置只读不含删除）；信封/规则/reviewer 永不自动放行；人工批了即真删 | `tools/risk.ts:217` `DELETE_PROGRAMS`；`tools/risk.ts:559` 删除类自动放行硬排除；BRD-014 R5/R6 |
| 硬拒清单交集 | `dd` 同属硬拒清单与删除类——**不可经审批放行**（连同 mkfs/fdisk 等系统级不可逆） | `tools/guard-defaults.ts` `COMMON_HARD_DENY`；env `MINIPIBOT_SHELL_HARD_DENY` |
| `/undo` 快照（BRD-014 R6） | 删除/覆盖写执行前快照，**10min** 窗口撤销；快照存 `tmp/approval-undo/`（STRUCTURAL_ROOTS 之一） | `src/chat/approval-undo.ts`；`src/ops/tmp-cleanup.ts:49` |
| claude 引擎 gate（BRD-035） | 白名单/只读自动放行；敏感/硬拒先行拒绝不可经确认放行；白名单外出确认卡；**无交互通道一律 deny**（fail-closed） | `tools/claude-sdk.ts` canUseTool 门禁缝 |
| 编码子会话 / shell_task | 删除类命令同门禁链——无人工在线时 deny 或阻塞等卡；结构化任务里删除步不可执行（deny → not_executed） | BRD-028 八类结果判定 |
| Orca worker | 外部 agent 自有权限域，bot 门禁**不覆盖** worker 内部文件操作——worker 删除动作要么不可控、要么整体不敢派发删除类任务 | BRD-037 旁观口径（宿主只见邮箱/状态面） |

### 1.2 痛点

1. **审批卡批的是不可逆事实**：管理员面对 `rm` 卡时，批了就真没了——谨慎导致拒卡/拖延/要求 worker 绕道，摩擦与风险同源。
2. **自动化路径无法承载删除**：无人工交互通道的执行路径（编码子会话超时、shell_task 步骤、worker 委派）对删除 fail-closed 即拒；Orca worker 内部删除则在宿主视野外。
3. **`/undo` 窗口太短**：10min 后才发现误删（典型：批完继续干活，隔一段时间回头发现删错）无处可恢复——快照随窗口过期被 tmp 清理。
4. **降级前提缺失**：素材方向 2（worker 派发 spec 声明式删除清单）的一切前提是宿主先有可逆删除能力——「不可逆删除变成可恢复操作，宿主才能把它降级为可审批、worker 才可代跑」。

> 口径澄清（与素材原文的差异）：素材称删除类现状为「硬拒」，精确说是**三档并存**——`rm` 族主会话已是卡形态（本 BRD 增量是可恢复性与卡面信任，不是从无到有开卡）；`dd` 族是真硬拒（系统级不可逆，**保持不动**）；无交互通道路径是事实拒（deny）。本 BRD 降级的是**不可逆性带来的信任缺口**，不是放开硬拒清单。

## 2. 需求（R1–R7）

### R1 宿主 trash 原语（单点模块）

- 新增 `src/infra/trash.ts`（命名以实现时布局为准）：`trashDelete(path, meta)` ——将目标**移入** `<stateDir>/tmp/trash/<ts>-<basename>/`，同目录落 `manifest.json`（0600 原子写）：原始路径（realpath）、删除时刻、发起主体（chatKey/任务 ID）、原始大小、条目 ID。
- 移动语义：同卷 `fs.rename` 直达；跨设备（`EXDEV`）回退 copy + 校验 + unlink；win32 走平台层原子替换/move（`src/infra/platform.ts` 单点，BRD-032）。
- **符号链接绝不跟随**（同 tmp-cleanup 与附件围栏纪律）：对 symlink 本体 trash 化（unlink 级别），目标不动。
- 判定与执行全在宿主：模型/worker 只见「删除已完成（可恢复）」结果，不接触 trash 内部路径与恢复能力。

### R2 保留期与容量护栏

- `delete.trash.retentionDays`（默认 **7**，0=关=不启用 trash 语义，见 R6）：每日随 tmp-cleanup 时刻清理过期条目（整条目含 manifest 物理删除）。
- `trash` 注册进 `STRUCTURAL_ROOTS`（`src/ops/tmp-cleanup.ts`）——整树绝不误删、只清内部过期项（`approval-undo` 同款模式），并按既有准入契约补扫描守卫用例。
- 容量护栏 `delete.trash.maxTotalMiB`（默认关，同 `tmp.maxTotalMiB` 模式）：超限按 mtime 升序驱逐——trash 不得成为新的无界写盘点（Pi SD 保护约束）。

### R3 覆盖边界（核心安全决策，D2 已拍板：有界）

trash 化**仅**对删除目标落在**声明安全根**内的操作生效；根外维持现状语义（卡照出、可恢复标注不出现；硬拒照硬拒）。

- **内置安全根（缺省集）**：当前任务 workspace（realpath）、`<stateDir>` 下既有业务容器（STRUCTURAL_ROOTS 各根）、Orca 数据根（路径单源 `orca.userDataPath` 配置——素材原文写 `~/.minipibot/orca/workspaces/**`，skill 侧默认 `<stateDir>/.config/orca`，实现时以配置单源实测布局为准，见 D5）。
- **追加根**：config.json `delete.trash.roots`（union 只增不减，路径需重启，同 `bash.sensitivePatterns` 口径）。
- **永不 trash 化（任何配置不可越）**：敏感目标全集（SENSITIVE_PATTERNS）、硬拒清单、系统路径（平台系统根 `/etc`/`/usr`/`C:\Windows` 等）、声明根之外任意路径——这些目标删除照现行语义拒绝，trash 化不给它们开任何口子。
- 边界判定用 **realpath** 消符号链接（`confineAttachmentImage` 围栏同款；拒越界、拒 symlink 逃逸）。

### R4 降级语义与门禁接缝（红线不动清单见 §4）

- **审批卡照出**：删除类永不自动放行不变；trash 不解锁 autoAllow（信封/规则/reviewer 排除原样）。改变的是**人工批准后的执行可逆性**与卡面信息。
- **卡面影响预览追加可恢复标注**：`risk.ts` 影响预览（`affectedPaths` 已有结构化展开）在界内删除时追加「♻ 可恢复：trash 保留 N 天（ID `<id>`）」；界外删除明示「不可恢复」——决策信息对称。
- **`/undo` 语义统一**：BRD-014 R6 快照改经 trash 原语（快照即 trash 条目）——卡面撤销窗维持 10min 不变，其下叠加 N 天 trash 恢复窗；`approval-undo` 目录迁移由实现期一次性处理（旧快照随 10min 窗口自然过期，不做数据迁移）。
- **无交互通道路径不放开**：编码子会话、shell_task、worker 委派在无人工通道时对删除**仍 deny**（fail-closed 不变）。**本 BRD 不给任何路径「无人工确认自动删除」能力**——那是方向 2（声明式删除清单 + 逐条出卡）的事，P0 验证后另立项。
- 分类器判定顺序不动（元字符→硬拒→敏感→白名单→只读→autoAllow→reviewer→人工卡）；trash 只作用于**人工卡之后的执行层**。

### R5 恢复入口（运营者特权，模型不可直达）

- 宿主固定 slash 命令（不经模型，`src/ops/ops.ts` 同族）：`/trash list`（近 20 条：原路径/时刻/大小/剩余天数）、`/trash restore <id>`（恢复至原路径；目标已存在则拒并列冲突——**不静默覆盖**；原目录层级已不存在则重建）。仅单聊管理员。
- CLI：`minipibot trash list|restore|purge`（`purge` 默认 dry-run，同 `session prune` 口径；`--yes` 才实删）。服务存活时 `purge` 拒绝（防与内存态互踩，同 `session clear` 先例）。
- 模型侧**无** restore 工具：恢复改变文件系统事实，属运营者决定；模型回复可引导管理员用 `/trash`。

### R6 配置开关（D3 已拍板：默认关）

| 键 | 默认 | 语义 |
|---|---|---|
| `delete.trash.enabled` | `false` | **off 时全链路行为与现状逐字节一致**（验收口径）：删除执行保持物理删除、卡面无可恢复标注、`/undo` 维持现快照实现、trash 目录不创建 |
| `delete.trash.retentionDays` | `7` | 保留天数（0=不启用 trash 语义，即使 enabled）；每日随 tmp-cleanup 时刻清理 |
| `delete.trash.maxTotalMiB` | `0`（关） | trash 总量护栏，超限按 mtime 升序驱逐 |
| `delete.trash.roots` | 空 | 追加安全根（union；缺省只用内置根集） |

- 开关语义属门禁面（影响审批执行语义），**需重启**（同 `approval.*` 口径，不做热键）。
- schema fail-closed；`MINIPIBOT_TRASH_*` env 覆盖键命名在实现时与 `src/config/runtime-config.ts` 既有惯例对齐。

### R7 可观测

- `/status` 增 Trash 行（enabled/保留期/当前条目数与占用/最近恢复时刻）。
- doctor 体检项：trash 目录可写性、跨设备回退路径探测（`EXDEV` 预检——同卷性在启动时验证并落诊断，不在首删时才发现）、容量护栏状态；off 时该组明示「未启用」。

## 3. 决策点

| # | 决策 | 拍板 | 说明 |
|---|---|---|---|
| D1 | 范围：两方向一份分期 vs 只立其一 | ✅ **只立方向 1（trash）**（用户，2026-12-24） | 方向 2（结构化删除声明）依赖 P0 落地验证，届时另立项；本 BRD §1.2(4) 记录依赖关系 |
| D2 | 覆盖边界：有界根内 vs 全量仅排敏感 | ✅ **有界：仅声明安全根内**（用户，2026-12-24） | 根外与敏感/系统路径任何形态保持现状；围栏外误删的恢复不依赖 trash 兜底（那是备份/快照域） |
| D3 | 默认姿态：默认关 vs 默认开（有界） | ✅ **默认关，运营者显式开**（用户，2026-12-24） | 符合仓库惯例（media.enabled、orca bridge 同款 fail-closed opt-in）；off=现状逐字节一致 |
| D4 | 保留期默认值 | 推荐 **7 天**（待实现确认） | `/undo` 10min 与 tmp 清理 3 天之间的量级跳升；7 天覆盖「隔天发现误删」典型场景，容量护栏兜底膨胀 |
| D5 | Orca 根路径单源 | 推荐**以 `orca.userDataPath` 配置为准**（待实现实测） | 素材 `~/.minipibot/orca/workspaces/**` 与 skill 默认 `<stateDir>/.config/orca` 不一致——不臆断，实现时以配置单源 + 实测布局钉死，doctor 体检项反映实况 |

## 4. 安全红线（本 BRD 不动清单）

1. **敏感/硬拒先行且不可经审批放行**——trash 化不触及两者判定，敏感目标/硬拒清单删除在任何开关状态下照拒。
2. **删除类永不自动放行**（信封/规则/reviewer 排除，`risk.ts` 硬排除原样）——trash 只改变人工批准后的执行可逆性，绝不解锁自动批准。
3. **无交互通道删除仍 deny**（fail-closed）——本 BRD 不给 worker/自动化路径任何无人工确认的删除能力。
4. 分类器判定顺序、群聊无工具、装配不变量、不新增常驻进程——trash 是执行层原语，无新进程、无新依赖（纯 Node fs）。
5. 网络外发类不受本 BRD 影响（不在范围）。
6. 门禁载体写入（BRD-035 R4）与 trash 无交集——删除门禁载体文件仍走强制人工卡且不可 trash 豁免其审批形态（trash 只管删除后的恢复，不管审批豁免）。

## 5. 验收口径

- **装配级 e2e**（集成判断方法纪律）：`enabled=off` 时工具可见性与 system prompt 内容和现状一致；`enabled=on` 时界内删除审批卡含可恢复标注、界外含不可恢复标注。
- **行为测试**：trash 原语（同卷 rename / EXDEV 回退 / manifest 原子写 / symlink 本体化）、边界判定（内置根内/追加根/根外/敏感/系统路径/symlink 逃逸四态）、保留期清理与容量护栏驱逐、恢复冲突（目标已存在拒、层级缺失重建）、`/undo` 与 trash 双窗叠加、off 语义回归（全链路现状一致）。
- **守卫测试**：`trash` 在 STRUCTURAL_ROOTS 扫描守卫（tmp-cleanup 准入契约）；off 态回归断言。
- **开发守卫规范**（BRD-031 R5）：边界判定类检查须以构造的越界/逃逸样例作为「真实错误」复现证据落地；同类错误两次成模式再建守卫。
- **跨平台**：win32 trash 语义（原子替换回退、路径大小写）随 BRD-032 平台层走，Windows 真机验证项挂入既有未竟清单。

## 6. 分期与后继

| 期 | 内容 | 状态 |
|---|---|---|
| P0（本 BRD） | R1–R7：trash 原语、边界、降级语义、恢复入口、配置、可观测 | 草案待排期 |
| 后继（另立项） | 方向 2：worker 派发 spec 结构化删除声明（路径+理由+边界逐条出卡，宿主校验白名单后放行）——以 P0 的 trash 原语与边界判定为地基 | 未立项（D1 拍板留待 P0 验证） |
