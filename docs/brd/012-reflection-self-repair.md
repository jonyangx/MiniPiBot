# BRD-012 反思驱动的自我修复闭环：发现问题、指定源码修复、安装重启与测试验证

| 项目 | 内容 |
|---|---|
| 状态 | 已实现（2026-12-03，R1–R8 全部落地；决策点 D1–D6 全按推荐方案；macOS 单测+装配级 44 例全绿；**未在 Pi 实测**——boot-guard.sh systemd ExecStartPost 需部署时配置；实现笔记见 AGENTS.md「反思驱动的自我修复闭环」段与 git 历史） |
| 日期 | 2026-12-03 |
| 目标用户 | 企业微信单聊管理员、本机终端操作员、MiniPiBot 运营者 |
| 需求一句话 | 让 MiniPiBot 从「提示层反思」升级到「受控的代码级自我修复闭环」：收集多源运行证据并反思定因 → 产出结构化缺陷提案 → 绑定指定源代码项目（MiniPiBot 自身或注册的本地项目）→ 在隔离分支/worktree 中修复并通过安装前测试 → 经管理员审阅批准后执行本地安装与受控重启 → 重启后自动验活、执行测试并回报结果，异常时自动回滚防变砖 |
| 复用基座 | `Postmortem`（失败采集/复盘）、`TaskTrace`/`TaskPerformance`（运行指标）、`TaskWorkOrders`（宿主多阶段编排）、`pi_code_agent`（编码委派与门禁/沙箱）、`ApprovalGate`（审批卡直推与事件唤醒）、`ops.ts`/`service.ts`/`scripts/start.sh`（更新与重启）、`recovery.ts`（运行态遥测）、`doctor.ts`（环境与服务体检） |
| 宪法边界 | **绝不静默自改代码、绝不绕过人工审批与安全红线、绝不破坏可回滚性。** 提示层进化（`/correct`、`/skill`）保持轻量化；代码级自修必须经宿主编排、隔离修改、测试门禁、人工审批与防变砖回滚护栏 |

## 1. 背景与目标

MiniPiBot 已经具备「提示层 / 流程层」的自我进化能力：能通过纠错学习记住偏好、通过技能反思沉淀工作流、通过失败复盘提炼行为规则。但当根因属于**代码缺陷、边界遗漏或集成故障**（例如解析异常、命令回归、工具调用死循环、通道边界 Bug、配置兼容问题）时，仅靠提示层规则无法根治，仍需人工翻日志、定位仓库、改代码、跑测试、重新安装并重启验证。

本次需求的目标是补齐端到端受控闭环：

1. **能发现真问题**：反思不再只看截断后的 200 字请求，而是结合运行日志、工具错误、任务追踪、非正常退出与用户反馈，区分「行为规则问题」「环境配置问题」与「代码缺陷」。
2. **能指定源代码项目**：既支持修复 MiniPiBot 自身（`self`），也支持指定任意已注册的本地源代码项目（如运行在树莓派或开发机上的配套服务/脚本仓库）。
3. **能安全地自己修复**：在隔离的 Git worktree / 分支上定位并修复代码、补充回归测试，严禁直接污染运行中的工作树，严禁静默削弱安全门禁。
4. **能安装、重启并自动测试**：打通本地已验证补丁的原子安装、受控重启、重启后自动验活与测试续跑，并具备**启动失败自动回滚**能力，确保无头树莓派不会因一次自修失败而离线变砖。

## 2. 现状盘点（已实现，复用不重造）

| 能力域 | MiniPiBot 当前能力 | 代码位置 | 局限（距本次目标的差距） |
|---|---|---|---|
| 失败采集与复盘 | `recordFailure` 记录 `timeout/empty/error` 与 200 字 `request`；每日 04:00 批量反思输出至多 2 条 `/correct` 规则 | [postmortem.ts](../../src/chat/postmortem.ts#L19-L210) | 只有极短文本，无堆栈/日志/工具错误；prompt 明确禁止输出代码修改建议；无即时触发入口 |
| 技能与纠错进化 | `CorrectionLearning`、`SkillReflection`、`SkillEvolution`、`evolution.jsonl` 账本 | [correction-learning.ts](../../src/chat/correction-learning.ts#L72)、[skill-reflection.ts](../../src/chat/skill-reflection.ts#L167)、[evolution.ts](../../src/chat/evolution.ts#L10-L40) | 仅作用于提示层/SKILL.md，账本无代码修复与回滚记录 |
| 任务追踪与性能 | `TaskTrace` / `TaskPerformance` 记录 skill/workflow 耗时、重试、失败类别与用户反馈 | [task-trace.ts](../../src/ops/task-trace.ts#L6-L150)、[task-performance.ts](../../src/ops/task-performance.ts#L21-L115) | 仅覆盖 skill/workflow，未覆盖通用对话、编码任务、服务级异常，且未接入代码修复流 |
| 编码委派与编排 | `pi_code_agent` 临时子会话 + 门禁链/沙箱；`TaskWorkOrders` 宿主多阶段编排、单卡审批、阶段推送、`/stop`、`/task resume` | [coding-agent.ts](../../src/chat/coding-agent.ts#L34-L140)、[task-workorder.ts](../../src/chat/task-workorder.ts#L40-L136) | 直接修改当前工作区无 Git 隔离；无「安装前测试门禁 + diff 审阅卡」；重启后进行中阶段丢失，无重启后自动续跑 |
| 工作区与仓库路径 | `workspaces.json` 映射别名到绝对路径（含防嵌套/防覆盖校验）；`MINIPIBOT_REPO_DIR` 指向源码仓 | [workspaces.ts](../../src/infra/workspaces.ts#L22-L108)、[ops.ts](../../src/ops/ops.ts#L29-L58) | 缺少项目级构建/安装/测试/重启/验活声明；没有「问题 → 源代码项目」的绑定机制 |
| 安装、更新与重启 | `/update` 支持从 `origin/<ref>` 拉取、`npm ci`、二进制构建、`pi-runtime` 刷新与失败回滚；`/restart` 触发 `scripts/restart.sh` | [ops.ts](../../src/ops/ops.ts#L91-L223)、[service.ts](../../src/ops/service.ts#L75-L186)、[start.sh](../../scripts/start.sh#L1-L88) | `/update` 只支持远端 `reset --hard` 且拒脏树，不能安装本地修复提交；重启后无健康握手、无自动测试、启动崩溃无自动回滚 |
| 崩溃遥测与体检 | `run-state.json` 记录 `clean/unclean/stale-unclean`；`doctor` 体检 Node/权限/模型/服务/日志 | [recovery.ts](../../src/ops/recovery.ts#L27-L199)、[doctor.ts](../../src/ops/doctor.ts#L27-L150) | 仅用于启动告警和人工排查，未接入反思输入，也未作为重启后验收门禁 |

## 3. 缺口分析（达到目标必须加强的 8 项能力）

| 编号 | 缺口 | 不补齐的后果 | 对应需求 |
|---|---|---|---|
| **G1** | **诊断证据残缺**：反思只看到截断请求，看不到日志错误、工具报错、熔断事件、编码失败与进程非正常退出 | 反思只能泛泛总结「下次回答简短些」，无法定位真实代码 Bug，容易误诊 | R1 |
| **G2** | **缺问题分类与去重治理**：无「提示层 / 配置层 / 代码层」分流，也无缺陷指纹去重与冷却 | 同一 Bug 天天重复打扰，或把简单配置错误送去改代码 | R1、R7 |
| **G3** | **缺「源代码项目」声明式注册表**：工作区只有目录路径，没有构建/测试/安装/重启/验活规约 | 无法安全指定外部项目或区分 `self` 的源码/二进制部署形态；若让模型自由拼装安装与重启命令会放大误操作风险 | R2 |
| **G4** | **缺 Git 隔离修改与安全红线**：直接在运行目录改代码，且无受保护安全文件审计 | 改坏代码直接污染正在运行的仓库、破坏 `/update` 守卫；极端情况下模型可能通过「放松校验」绕过测试 | R3 |
| **G5** | **缺安装前自动化测试门禁与变更审阅卡**：编码结束即交付，缺少宿主确定性验证与发布前人工审阅 | 未通过类型检查或回归测试的补丁可能进入安装流程；管理员在重启前看不到确切 diff 与风险面 | R4 |
| **G6** | **缺本地补丁原子安装管线**：`/update` 绑定远端 `origin/<ref>`，无本地已验证提交的发布与快照机制 | 无法把本地修好的代码部署到运行环境（源码运行态或编译二进制态），也无快照可回滚 | R5 |
| **G7** | **缺跨重启验活、测试续跑与防变砖回滚**：进程自重启即销毁内存上下文，且无外部看门狗兜底 | **最致命缺口**：新版本一启动就崩会导致树莓派 Bot 永久离线；即便启动成功也没人继续跑测试并汇报结果 | R6 |
| **G8** | **缺自修熔断、人工回滚与审计账本**：无次数上限、连续失败冻结、版本回退指令与进化账本记录 | 坏补丁或误触发反思可能形成「反思→改代码→重启→失败→再反思」死循环，耗尽 API 预算与 SD 卡寿命 | R7 |

## 4. 总体闭环与信任模型

### 4.1 端到端状态机

```mermaid
flowchart TD
    A["多源证据采集<br/>失败队列 / 日志错误 / 工具熔断 / 异常退出 / 用户反馈"] --> B["自我反思总结<br/>定时低峰 或 /reflect 手动触发"]
    B --> C{"问题归因分流"}
    C -->|行为与偏好| C1["导流 /correct 或 /skill"]
    C -->|配置与环境| C2["导流 doctor / 配置建议"]
    C -->|代码缺陷| D["生成结构化缺陷提案<br/>含指纹去重与默认/可选项目"]
    D --> E["管理员确认修复与目标项目<br/>/reflect fix &lt;id&gt; --project &lt;name&gt;<br/>闸门 1：批准隔离修复"]
    E --> F["隔离工作树 git worktree<br/>宿主编排 pi_code_agent 定位并修复"]
    F --> G["安装前验证门禁<br/>宿主确定性执行 build / test / 回归测试<br/>失败有限重试 ≤2 轮"]
    G -->|校验失败| G1["终止并保留分支与失败报告<br/>运行中服务零影响"]
    G -->|校验通过| H["安全红线扫描 + 变更审阅卡<br/>展示 diff 摘要 / 风险路径 / 测试结果<br/>闸门 2：管理员 /approve 批准发布"]
    H -->|拒绝或超时| H1["不安装不重启，保留或清理分支"]
    H -->|批准| I["写入持久化事务单 + 发布快照<br/>执行本地原子安装与受控重启"]
    I --> J{"启动看门狗与健康握手<br/>(self 窗口 30s)"}
    J -->|启动崩溃或握手超时| R["看门狗自动回滚至上一健康快照<br/>拉起旧版并推送回滚报告"]
    J -->|就绪握手成功| K["重启后自动续跑验收测试<br/>doctor + 运行时冒烟 + 定向回归"]
    K -->|验收失败| R
    K -->|验收通过| L["标记 verified<br/>推送完整报告 + router.note + 写入 evolution.jsonl"]
```

### 4.2 信任边界与安全不变量

1. **宿主当调度器与看门人，模型只在受限阶段干活**：反思分析、代码修复由 LLM 完成；问题持久化、Git worktree 创建、构建/测试命令执行、安全路径检查、发布快照、重启切换、验活与回滚全部由**宿主确定性代码**控制。
2. **双闸门默认开启（可审阅、可中止）**：
   - **闸门 1（批准修复）**：确认要修哪个问题、绑定哪个源代码项目；
   - **闸门 2（批准安装重启）**：在看到 `git diff --stat`、关键变更、测试结果与受保护文件警告后，显式批准才允许触碰运行环境与触发重启。
3. **仅单聊管理员 / 本机操作员可用**：群聊与普通单聊用户不可查看诊断证据、不可触发反思修复、不可安装重启（同 `/update`、`/task` 门禁）。
4. **声明式项目命令白名单**：项目的 `buildCmd` / `testCmd` / `installCmd` / `restartCmd` / `verifyCmd` 由运营者预先注册在项目配置中（或使用内置 `self` 固定实现），模型在修复过程中不可篡改项目配置或注入任意重启命令。
5. **不突破既有安全边界**：阶段内编码命令继续过既有门禁链（敏感/硬拒 → 只读免审 → auto-reviewer + 副作用后置校验 → 审批卡）与沙箱/docker 后端；受保护安全文件的修改必须显式标红且禁止走免审路径。

## 5. 需求条目与验收标准

### R1 多源诊断证据采集与反思分流（P0，治 G1、G2）

**需求。**

1. **结构化诊断信号采集（有界、脱敏、不拖慢主流程）**：在保留现有 `failure-queue.jsonl` 有界轮转与速率限制的基础上，新增统一诊断事件流 `<stateDir>/diagnostics/events.jsonl`（单文件上限 256 KiB，保留 1 份 `.old`，写前脱敏掩码 API Key / Secret / Token / 敏感路径），采集以下信号：
   - 对话轮次异常：`timeout`、`empty`、`error`（补充错误类名/截断错误消息、轮耗时、当前模型与会话类型）；
   - 工具执行异常：`tool-breaker` 熔断触发、工具执行抛错、连续失败摘要；
   - 编码与工作单异常：`pi_code_agent` 失败/超时、`TaskWorkOrders` 阶段失败；
   - 服务运行态异常：`logs/minipibot.log` 中的 `error` 级摘要采样（按消息模板去重计数，不搬运全量日志）与启动时检测到的 `run-state.json` 的 `unclean` / `stale-unclean` 事件；
   - 显式问题上报：管理员在单聊执行 `/reflect report <问题描述>` 或对异常答复显式反馈。
2. **反思总结引擎**：
   - 触发方式：支持**每日低峰自动反思**（沿用 `MINIPIBOT_POSTMORTEM_HOUR`，默认 4 点）与**管理员手动触发** `/reflect [now]`；
   - 三路分流：一次性无工具 LLM 分析聚合证据，必须将每个发现归类为：
     - `behavior`（行为/提示层改进）→ 维持既有 `/correct` 或 `/skill` 建议；
     - `ops`（配置/环境/依赖问题）→ 给出 `doctor` 或配置排查建议；
     - `code-defect`（代码缺陷候选）→ 生成结构化 **Issue 记录**（`<stateDir>/self-repair/issues.json`，保留最近 50 条）：含 `id`、标准化指纹 `fingerprint`、标题、症状摘要、证据引用列表、根因假设、建议目标项目（默认 `self` 或留待指定）、影响模块猜测、严重度（`low/medium/high`）、状态（`open/fixing/pending-release/verified/dismissed/rolled-back`）。
   - 去重与降噪：相同 `fingerprint` 在有效期内只合并证据计数，不重复创建 Issue、不重复刷屏推送。
3. **管理命令**：管理员单聊提供 `/reflect`、`/reflect list`、`/reflect show <id>`、`/reflect dismiss <id>`、`/reflect report <说明>`。

**验收。**

- 单元测试：模拟日志错误 + 工具熔断 + 轮次异常 + `unclean` 退出四类信号，验证诊断采集脱敏、字节轮转与速率限制生效；fake LLM 输出三类归因，验证 `behavior`/`ops`/`code-defect` 正确分流且同指纹去重。
- 集成测试：管理员执行 `/reflect now` 后收到结构化 Issue 卡片；非管理员/群聊拒绝执行。

### R2 目标源代码项目注册与绑定（P0，治 G3）

**需求。**

1. **项目注册表**：新增 `<stateDir>/projects.json`（权限 `0600`，原子写，schema 校验 fail-closed），并通过 `minipibot setup project add|list|show|remove` 管理（路径校验复用 `workspaces.ts` 规则：realpath 解析、必须为独立 git 仓库目录、不可覆盖 `$HOME` 或 `stateDir`、不与其它敏感目录冲突）。
2. **内置 `self` 项目（开箱即用）**：无需手工注册即可引用 `--project self`，宿主按当前运行态自动解析：
   - `repoDir`：取 `MINIPIBOT_REPO_DIR`（必须是合法 git 仓库，否则明确报错并提示如何配置源码路径）；
   - `deployMode`：自动识别为 `source`（Node 直跑源码）或 `binary`（`MINIPIBOT_COMPILED_EXECUTABLE` 编译二进制）；
   - 内置固定校验/构建/安装/重启/验活流程（见 R4–R6），不依赖手写命令。
3. **外部源代码项目配置模型**：支持管理员显式注册任意本地源码项目，字段包括：
   - `name`（kebab-case 唯一标识，保留名 `self` 不可覆盖）与 `repoDir`（绝对路径，亦可引用 `workspaces.json` 已有别名）；
   - `branchBase`（基线分支，默认当前 `HEAD` 所在分支）；
   - `buildCmd` / `testCmd` / `installCmd` / `restartCmd` / `verifyCmd`（固定 argv 数组或安全脚本路径，运营者配置，模型不可改写；缺失 `testCmd` 或 `verifyCmd` 时在卡片中明示「无自动测试/验活」并强制人工确认）；
   - `protectedPaths`（附加受保护路径模式，与内置敏感清单取 union）。
4. **反思与项目绑定**：
   - 管理员触发修复时显式指定或确认目标项目：`/reflect fix <issueId> [--project <name>]`（省略 `--project` 时默认 `self`，若 Issue 未关联 `self` 则要求管理员显式指定项目名）；
   - 也支持跳过定时反思，直接发起定向缺陷修复：`/reflect fix --project <name> <问题描述>`（宿主自动生成 Issue 并进入同一受控流水线）。

**验收。**

- 单元测试：验证 `projects.json` schema fail-closed、`self` 自动识别 `source/binary` 模式、非法路径（覆盖 `stateDir`、符号链接逃逸、非 git 目录）拒绝；验证 `/reflect fix` 正确绑定目标项目并拦截未注册项目。

### R3 隔离修复工作流与安全红线（P0，治 G4）

**需求。**

1. **隔离工作区（Git Worktree / 专属分支）**：
   - 修复开始前，宿主检查目标仓库：若主工作树存在未提交改动，默认拒绝自动发布（防止覆盖人工现场；只读分析仍可按配置决定，但安装切换必须干净基线）；
   - 宿主在 `<stateDir>/tmp/self-repair/<repairId>/` 下基于基线提交创建独立 `git worktree` 与修复分支 `autofix/<issueId>-<shortSeq>`；
   - 编码子会话（复用 `pi_code_agent` + `TaskWorkOrders` 多阶段编排）**只能在 worktree 内读写**，绝对不触碰运行中的主源码目录；同时向子会话注入结构化诊断包（Issue 描述、脱敏证据、相关日志/报错片段、项目技术栈与测试命令说明）。
2. **修复任务阶段编排（复用 BRD-005 宿主编排模型）**：
   - 固定三段式宿主编排：① **根因定位与修复方案**（只读分析，产出根因说明与修改计划）→ ② **代码修复与回归测试编写**（在 worktree 修改代码并新增/更新最小回归测试）→ ③ **安装前门禁校验**（见 R4）；
   - 阶段边界经 `pushMarkdown` 向管理员汇报进展；`/stop` 或 `/reflect cancel <repairId>` 可随时中止在途修复并清理或按需保留 worktree。
3. **代码安全红线检查（宿主确定性执行，不信任模型自述）**：
   - 补丁完成后，宿主执行 `git diff --name-status` 对照敏感与安全边界路径清单（对 `self` 默认包含：`src/chat/approval.ts`、`src/chat/assembly.ts`、`src/config/pairing.ts`、`src/ops/ops.ts`、`tools/bash.ts`、`tools/coding-exec.ts`、`tools/coding-sandbox.ts`、`deploy/`、`scripts/`、`.env*`）；
   - 禁止触碰范围：越出 worktree 的路径、凭据文件、`<stateDir>` 下状态/配置文件；命中即直接判定失败（fail-closed）；
   - 高风险触碰范围：修改了安全门禁、审批、配对、部署脚本、依赖锁文件（`package.json`/`package-lock.json`）时，在审阅卡顶部用醒目标记列出受影响文件及逐文件 diff 摘录，**强制人工显式审阅，不得跳过闸门 2**。

**验收。**

- 集成测试：在真实临时 git 仓库上运行完整 worktree 隔离修复，验证主工作树零脏改动、修复产物落在 `autofix/*` 分支；注入触碰 `tools/bash.ts` 与 `package.json` 的补丁，验证红线扫描准确标红；注入越界写尝试，验证被宿主拦截。

### R4 安装前验证门禁与变更审阅卡（P0，治 G5）

**需求。**

1. **宿主确定性测试门禁**：
   - 在 worktree 内，宿主直接以固定 argv 执行项目校验序列（不经模型转译）：
     - `self` 默认执行：`npm run build`（`tsc --noEmit`）→ `npm test`（或配置的目标测试套件 + 本次新增回归测试）；若 `deployMode === "binary"`，额外在临时目录试编 `scripts/build-bin.sh` 并跑 `<candidate> help` 冒烟；
     - 外部项目执行 `buildCmd`（若配置）→ `testCmd`（若配置）。
   - **有界自动修复重试**：若类型检查或测试失败，宿主截取脱敏后的关键失败 stderr/stdout（限长，超长走 spillover）回喂修复子会话，允许最多 **2 次**自修迭代（受单次自修总超时预算限制，默认 `MINIPIBOT_REPAIR_TIMEOUT_MS=1200000` 即 20 分钟）；仍失败则终止，保留 worktree/分支路径与失败摘要，绝不进入安装阶段。
2. **变更审阅与发布审批卡（闸门 2，复用 `ApprovalGate`）**：
   - 验证通过后，宿主生成结构化发布审阅卡并直推管理员，内容包含：
     - Issue 摘要与根因结论；
     - 目标项目名、部署形态、基线提交 → 候选分支/提交；
     - `git diff --stat` 与关键代码变更摘要（受保护路径高亮警告）；
     - 安装前校验报告（构建、测试通过数与耗时）；
     - 即将执行的安装/重启/重启后测试动作与回滚基线说明。
   - 审批语义：仅支持一次性 `/approve` 或 `/deny`（禁止 `session`/`always` 作用域，同 BRD-005 工作单规则）；超时（默认 15 分钟可配）自动取消，保留分支不安装。

**验收。**

- 单元测试：模拟测试首次失败、二次通过的闭环，验证重试上限与总预算生效；模拟持续失败验证不会推送发布卡；验证发布卡包含 diff 统计、测试结果、红线警告，且拒绝 `session/always` 审批作用域。

### R5 本地安装、发布快照与受控重启（P0，治 G6）

**需求。**

1. **持久化自修事务单**：批准发布后，宿主在执行任何破坏性切换前，先原子写入 `<stateDir>/self-repair/active.json`（权限 `0600`），记录：`repairId`、`issueId`、`project`、`deployMode`、`repoDir`、`branch`、`fromCommit`、`toCommit`、`backupPaths`、`chatKey`、`owner`、`phase`（`installing → restarting → verifying → verified | rolled-back | failed`）、`verifyDeadline`、`startedAt`。同时复用 `withRuntimeLock` 与 `/update` 互斥，杜绝自修安装与 `/update` 并发冲突。
2. **`self` 项目本地原子安装**：
   - 先在 worktree 将修复提交规范化提交（固定作者标识如 `MiniPiBot Self-Repair` + Issue ID 信息）；
   - **源码模式（`source`）**：主仓库核验干净工作树后，创建保护标签/记录 `fromCommit` → fast-forward 或切换到 `toCommit`（或安全合入当前发布分支）；仅当 `package-lock.json` 变更时备份旧 `node_modules` 并执行 `npm ci --omit=dev`；仅当 `deploy/pi-runtime.json` 变更时刷新私有 Pi 运行时；任一步失败立即恢复 `fromCommit` 与旧 `node_modules` 并中止重启；
   - **二进制模式（`binary`）**：在临时目录执行 `scripts/build-bin.sh --outfile=<stage>` → `<stage> help` 冒烟 → 备份当前可执行文件至 `<stateDir>/self-repair/backups/<repairId>/minipibot.prev` → 原子 `rename` 替换可执行文件；
   - 清理临时 worktree（分支 `autofix/*` 按保留策略保留最近 10 个，便于追溯或推送远端）。
3. **外部项目安装与重启**：
   - 将验证通过的提交合入/切换到目标分支（主仓库须干净，失败回退 `fromCommit`）；
   - 按顺序执行项目声明的 `installCmd` 与 `restartCmd`（带超时与 `SIGKILL` 兜底，不重启 MiniPiBot 自身）。
4. **受控重启（针对 `self`）**：
   - 将 `active.json` 的 `phase` 原子更新为 `restarting` 并设置 `verifyDeadline`；
   - 先向管理员推送「安装完成，即将重启并自动验收」回执；
   - 延迟 2s 交由带启动看门狗的重启器执行优雅关停与拉起新实例（见 R6）。

**验收。**

- 集成测试（fake `run` + 临时 git 仓库）：验证 `source` 与 `binary` 两种模式的本地安装、互斥锁冲突拒绝、`npm ci`/编译失败时完整恢复 `fromCommit` 与备份文件且不触发重启。

### R6 重启后验活、自动测试与防变砖回滚（P0，治 G7）

**需求。**

1. **外部启动看门狗（防变砖第一道防线，针对 `self`）**：
   - 扩展 `scripts/start.sh` / `scripts/restart.sh`（并兼容 `systemd` 部署形态，通过独立轻量守卫脚本 `scripts/boot-guard.sh` 实现，不新增常驻后台进程）：
   - 当检测到 `<stateDir>/self-repair/active.json` 处于 `restarting` 时，看门狗拉起新进程后监控启动就绪窗口（默认 **30s**，可经 `MINIPIBOT_REPAIR_BOOT_TIMEOUT_S` 调整）：
     - 新进程在完成 `loadConfig` → `createBotRuntime` → 核心服务初始化（以及离线模式检查或企微客户端启动无立即致命错）后，原子写入就绪握手标记（`<stateDir>/self-repair/boot-ready.json`，含 `repairId` + 新进程 `pid` + `commit`）；
     - 若新进程在窗口内退出、崩溃、或超时未写出匹配 `repairId` 的就绪标记 → 看门狗立即判定**启动失败**，自动执行回滚动作（恢复 `fromCommit` / 旧 `node_modules` / 旧二进制），更新 `active.json` 为 `phase: "rolled-back"` 及 `rollbackReason`，然后重新拉起旧版本服务。
2. **重启后自动测试续跑（第二道防线）**：
   - **针对 `self`**：新进程启动完成就绪握手后，发现 `active.json` 为 `restarting`（且 `toCommit` 与当前运行版本匹配），自动切入 `verifying` 阶段并异步执行**重启后验收测试套件**（不阻塞聊天主循环，但持有自修互斥锁）：
     1. 核心 `doctor` 体检项（配置 schema、模型运行时探针、状态目录权限、关键组件无 `error`）；
     2. 通道与基础链路健康检查（企微连接状态或离线模式健康态、核心命令响应冒烟）；
     3. 该次修复绑定的定向回归验证（例如运行目标测试文件或宿主轻量冒烟断言，资源受限，不跑破坏性用例）。
   - **针对外部项目**：由当前运行中的 MiniPiBot 直接等待健康检查（`healthCmd`/`healthUrl` 轮询至超时）后执行 `verifyCmd`，无需自身重启。
3. **终态处理与双向汇报**：
   - **验收全部通过**：更新 `active.json` → 归档到 `<stateDir>/self-repair/history/<repairId>.json`，更新 Issue 状态为 `verified`，向发起管理员 `pushMarkdown` 完整报告（版本变更、安装结果、重启耗时、验收测试明细），同步经 `router.note` 回注主会话，并写入 `evolution.jsonl`（`self-repair-verified`）；
   - **验收失败**：
     - 对 `self`：宿主将 `active.json` 置为 `rolling-back`，恢复上一健康快照并触发重启；旧版本重新拉起后读取 `rolled-back` 事务单，立即向管理员推送失败测试输出、回滚确认与保留分支名，写入 `evolution.jsonl`（`self-repair-rolled-back`）；
     - 对外部项目：若配置了 `rollbackCmd` 则执行并复核健康检查，否则恢复 `fromCommit` 并向管理员推送失败日志与处置建议。

**验收。**

- 端到端故障注入测试（使用临时目录 + 子进程，无需联网）：
  1. **成功闭环**：注入一个可控小 Bug → 反思生成 Issue → 修复并通过安装前测试 → 批准安装 → 子进程重启 → 新进程握手就绪 → 自动跑重启后验收 → 推送成功报告并记录账本；
  2. **启动崩溃自动回滚**：故意注入会导致新进程启动抛错的补丁 → 看门狗在窗口内捕获失败 → 自动恢复旧版并拉起 → 旧版上线后推送「已自动回滚」告警；
  3. **启动存活但验收失败回滚**：新进程能启动但重启后 `verify` 失败 → 自动回滚至旧版并回报失败详情。

### R7 防死循环熔断、人工回滚与治理审计（P1，治 G8）

**需求。**

1. **熔断与配额护栏**：
   - 同 `fingerprint` 最多允许自动进入修复流程 **2 次**；被用户 `/reflect dismiss` 或连续失败后进入冷却期（默认 7 天）不再重复提议；
   - 全局每日最多完成 **3 次**自修发布（可经 `config.json` 调整）；
   - 连续发生 **2 次**自动回滚 → 自动将自修流水线置为 `paused`（冻结状态），向管理员告警并说明原因，需管理员显式执行 `/reflect resume` 才恢复。
2. **人工一键回滚与分支治理**：
   - 提供 `/reflect rollback [repairId]`：管理员即使在验收通过后发现隐性问题，也可随时回退到该次发布记录的 `fromCommit` / 备份二进制，并复用 R6 的受控重启与验活流；
   - `autofix/*` 本地分支与 `<stateDir>/self-repair/backups/` 保留最近 **5 次**发布（最旧自动清理，控 SD 卡占用）。
3. **审计账本与可观测性**：
   - 扩展 `src/chat/evolution.ts` 的 `EvolutionKind`，新增 `self-repair-verified`、`self-repair-rolled-back`、`self-repair-manual-rollback`；
   - `/status` 增加 `Self-Repair` 行（当前是否有活动自修事务、最近一次自修结果、是否处于熔断冻结态）；
   - `/reflect status` 查看当前自修阶段、剩余预算、熔断计数与最近历史。

**验收。**

- 单元测试：验证同指纹超次拦截、每日配额拦截、连续两次回滚自动冻结与 `/reflect resume` 解冻、备份环形清理（最多保留 5 份）、人工 `/reflect rollback` 完整恢复上一快照。

### R8 外部项目与保守模式扩展（P1/P2）

**需求。**

1. **仅补丁 / PR 模式（`applyMode: "patch-only"`）**：允许按项目配置为只完成「反思 → 隔离修复 → 本地测试 → 生成分支/补丁与 diff 报告」，不自动合入主分支与重启（适合生产高敏仓库或需走 GitHub PR 评审的项目）。
2. **CLI 运维管理**：`minipibot setup project add|list|show|remove` 与 `minipibot doctor` 联动检查已注册项目路径有效性、git 仓库健康度及是否存在未收尾的 `active.json` 事务。
3. **可选外部编码引擎**：允许管理员在项目配置或指令中指定修复子阶段使用 `pi`（默认）或已配置的外部编码引擎（`claude` / `agy`），宿主测试门禁、红线扫描、双闸门审批与回滚流程保持完全一致。

**验收。**

- 单元测试：验证 `patch-only` 模式下测试通过后直接交付分支/补丁报告，不触发安装与重启；验证 `doctor` 能识别残留的未完成自修事务并给出处置提示。

## 6. 核心用例

| 用例 | 主流程与结果 | 追溯 |
|---|---|---|
| UC-001 定时反思发现 MiniPiBot 自身缺陷并自修 | ① 多轮日志/工具报错被采集进诊断流。② 每日反思（或 `/reflect now`）聚合证据，判定为代码缺陷并生成 Issue，推送给管理员。③ 管理员回复 `/reflect fix <id>`（默认 `self`）。④ 宿主在 worktree 编排修复并跑通 `npm run build` + `npm test`，推变更审阅卡。⑤ 管理员 `/approve`。⑥ 宿主保存快照、本地安装并触发受控重启。⑦ 新进程握手就绪、自动运行 `doctor` 与回归冒烟、推送成功报告并记入进化账本。 | R1、R2、R3、R4、R5、R6、R7 |
| UC-002 指定外部源代码项目进行修复与重启测试 | ① 管理员注册本地项目 `home-sensor`（含 `repoDir`、`testCmd`、`restartCmd`、`verifyCmd`）。② 发现问题后执行 `/reflect fix <id> --project home-sensor`（或直接描述问题）。③ 宿主在 `home-sensor` 的独立 worktree 修复并跑通 `testCmd`，推审阅卡。④ 管理员 `/approve`。⑤ 宿主合入并执行 `installCmd`、`restartCmd`、`verifyCmd`，向管理员汇报测试通过结果（MiniPiBot 自身不重启）。 | R2、R3、R4、R5、R6 |
| UC-003 自修新版本启动崩溃自动回滚防变砖 | ① 管理员批准 `self` 发布后触发重启。② 新版本因运行时导入异常在 3 秒内退出。③ 启动看门狗在 30s 窗口内判定启动失败，自动恢复 `fromCommit`（或旧二进制）并重新拉起旧版。④ 旧版启动后读取 `rolled-back` 事务，第一时间在企微通知管理员失败原因与保留分支。 | R5、R6、R7 |
| UC-004 触碰安全门禁的高风险补丁拦截与人工否决 | ① 反思定位问题涉及 `tools/bash.ts`。② 宿主红线扫描在审阅卡顶部标红「涉及安全门禁文件」并展示关键 diff。③ 管理员审阅后认为方案过宽，回复 `/deny`。④ 主仓库与运行服务毫发无损，分支按提示保留供人工介入。 | R3、R4 |
| UC-005 线上隐性回归人工一键回滚 | ① 某次自修通过重启验收 2 小时后，管理员观察到业务行为异常。② 发送 `/reflect rollback`。③ 宿主读取最近发布快照，恢复上一健康版本并重启验活，推送回滚完成报告并记录账本。 | R6、R7 |

## 7. 低资源与 Raspberry Pi 4 约束验收

| 维度 | 约束与设计要求 |
|---|---|
| 内存与单进程纪律 | 不新增常驻后台进程；反思复用 `createOneShotAsk`，修复复用 `pi_code_agent` 临时 `inMemory` 会话（跑完即 dispose）。在 Pi 4 2GB 档上，**测试/构建与活跃编码工作单互斥**（同时间仅 1 个构建/测试子进程），避免 `tsc` + `npm test` + 活跃会话并发触发 systemd `MemoryMax=450M` OOM。必要时 `testCmd` 支持并发度限制（如 `node --test --test-concurrency=2`）。 |
| SD 卡写入有界 | 诊断事件文件上限 256 KiB（轮转 1 份）；发布备份最多保留 5 份；`tmp/self-repair/` worktree 完成后及时清理并纳入 `tmp-cleanup` 兜底；禁止无界保存全量日志副本。 |
| 磁盘与空间预检 | 创建 worktree 或复制备份前检查可用磁盘空间（如 `< 200 MiB` 拒绝启动自修并提示清理）。 |
| 隐私与脱敏 | 诊断事件包、送给 LLM 的反思输入、变更审阅卡、推送报告与账本中，均须剥离环境变量值、`.env` 内容、Bearer Token、企微 Secret 与匹配 `MINIPIBOT_SENSITIVE_PATTERNS` 的敏感内容。 |
| 验证边界声明 | 上述 Pi 4 内存与耗时目标须在目标硬件（Raspberry Pi 4 2GB 档）实测 `tsc` / `npm test` / `build-bin` 峰值 RSS 后最终定案，实测前不得对外宣称为实测结论。 |

## 8. 评审待决项（决策点）

| 编号 | 问题 | 选项与建议 |
|---|---|---|
| **D1** | **审批闸门形态** | **推荐双闸门默认（批准修复 → 批准安装重启）**：避免「反思误判直接消耗编码预算」和「未看 diff 直接重启服务」。备选单闸门（仅工作单首卡批准、测试通过自动重启）可作为 `applyMode` 显式 opt-in，不作为默认。 |
| **D2** | **`self` 本地提交与远端仓库的关系** | **推荐本地发布分支策略**：自修提交落在本地工作分支（或 `autofix/*`），默认不自动 `git push` 到远端，避免未经人工 Review 污染上游主干；同时提醒管理员若后续执行 `/update`（`git reset --hard origin/<ref>`）会覆盖未推送的本地自修提交（并在 `/update` 前检测存在未推送自修提交时给出显式警告）。 |
| **D3** | **受保护安全文件是否允许自修** | **推荐「允许生成补丁 + 强制标红 + 禁止免审」（而非一刀切禁止）**：MiniPiBot 自身不少真实 Bug 正发生在审批/门禁/配置边界；只要有红线告警 + 强制 diff 人工审批 + 全量测试 + 自动回滚，风险可控。若运营者追求极致保守，可提供 `strictProtectedDeny=1` 开关直接硬拒。 |
| **D4** | **启动看门狗如何同时覆盖 systemd 与 daemon 模式** | **推荐统一 `boot-guard` 状态协议**：`active.json` + `boot-ready.json` 作为跨后端唯一事实源；daemon 模式由 `scripts/restart.sh` 调用 `boot-guard.sh`；systemd 模式可通过 `ExecStartPost` 或 `minipibot` 启动入口外包薄壳脚本执行同一看门狗逻辑，确保两套部署形态回滚语义一致。 |
| **D5** | **Pi 4 上无 devDependencies 时如何跑 `tsc` 与测试** | **关键实施注意点**：现状 `scripts/install-pi.sh` 与 `/update` 默认执行 `npm ci --omit=dev`（见 [install-pi.sh](../../scripts/install-pi.sh#L73)、[ops.ts](../../src/ops/ops.ts#L162)），Pi 上若不装 `devDependencies`（如 `typescript`），`npm run build` 会因缺 `tsc` 失败！建议在 R2/R5 明确：**启用 `self` 自修能力的源码环境须允许保留 devDependencies（或由配置开关 `MINIPIBOT_SELF_REPAIR=1` 控制 `npm ci` 不带 `--omit=dev`）**，并在 `doctor` 中明确校验 `tsc` / 测试依赖是否就绪。 |
| **D6** | **重启后测试的覆盖范围** | **推荐轻量快速验收（≤ 60s）**：重启后在生产服务运行中只跑 `doctor` 核心项 + 进程内/轻量冒烟 + 本次修复关联的定向单测文件，不在重启后于生产服务旁重跑全量重型测试（全量测试已在安装前 worktree 门禁完成），避免双倍内存峰值触发 OOM。 |

## 9. 建议分期实施路径

| 阶段 | 范围 | 交付物与里程碑 |
|---|---|---|
| **Phase 1（P0 最小闭环：发现 + 隔离修复 + 门禁验证）** | R1（多源诊断与反思分流）、R2（`self` 项目与基础 `projects.json`）、R3（worktree 隔离修复与安全红线）、R4（安装前测试门禁与变更审阅卡） | 管理员可在企微收到反思 Issue → 指定 `self` 或本地项目 → Bot 在独立 worktree 修复、通过测试并交付 diff 审阅卡（先可手动合入验证质量） |
| **Phase 2（P0 完整自愈：本地安装 + 重启 + 自动测试 + 防变砖回滚）** | R5（本地原子安装与快照）、R6（启动看门狗、重启后自动测试续跑、启动失败/验收失败自动回滚） | 打通 `self` 源码/二进制与外部项目的「批准后一键安装 → 重启 → 自动验收 → 失败自动回滚」完整闭环，并补齐崩溃注入端到端测试 |
| **Phase 3（P1/P2 治理加固与生态扩展）** | R7（熔断冷却、`/reflect rollback`、进化账本扩展、`/status` 可观测）、R8（`patch-only` 模式、`setup project` CLI、外部编码引擎适配、Pi 4 2GB 实测调优） | 具备长期无人值守运行所需的熔断、审计、回滚与跨项目扩展能力 |
