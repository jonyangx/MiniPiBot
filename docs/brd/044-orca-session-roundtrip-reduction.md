# BRD-044：Orca 日常会话链路压缩（只读免审扩容 / 全景状态 / 派发预检 / 有界等待 / 任务规格模板）

| 项 | 内容 |
|---|---|
| 项目 | MiniPiBot |
| 状态 | **已实现 2026-12-24**（A1–A3、B1–B4、C1–C2 全量；§6 待决 D0–D9 按文档推荐取向/保守 fail-closed 默认落地，实现记录见 AGENTS.md「通道·Orca 编排桥」BRD-044 节） |
| 日期 | 2026-12-24（整理）；素材来源为同日一次「查任务 → 任务跑起来」会话全过程复盘 |
| 来源 | 用户复盘原始素材 9 条（A 宿主/桥层 A1–A3 / B Bot 技能层 B1–B4 / C 任务规格层 C1–C2）；会话锚点：约 10 轮拉扯、两张卡（#112/#113）废在不存在的命令上、一张等待卡（#114）被 120s 强超时杀死、查个列表也出审批卡（#116）、同步任务因网络半途发问、503 个文件 CRLF 虚惊 |
| 目标用户 | 管理员企微单聊（经 orca skill / orca_exec 委派与跟进 Orca 任务的用户）；A1/A3 惠及全部审批模式 orca 会话 |
| 需求一句话 | 用一次会话暴露的六类链路摩擦换一批结构性收口：纯只读查询直跑不出卡、一条命令看到任务全景、审批卡只给真实存在的命令、等待有合法的有界模板、派发规格自带环境预检与噪音判别——把「查任务到任务跑起来」的约 10 轮拉扯压到 3-4 轮。 |
| 架构边界 | 改动集中在：orca_exec 工具与查询管线（`tools/orca-cli.ts`）、桥状态面（`src/ops/orca-bridge.ts` / `src/ops/orca-status.ts`）、orca skill（`skills/orca/SKILL.md` / `references/playbook.md` / `scripts/cli.py`）。**不动**：敏感/硬拒先行不可经审批放行、READONLY 之外的变更类审批语义、旁观口径（桥只读 `inbox` 绝不 `check`）、`--wait` 拒收、群聊无工具、装配不变量、不新增常驻进程与重依赖 |
| 关联 | BRD-043（同源实战复盘——重叠核对与合并建议见 §4）、BRD-037（orca_exec 根治层与 `--wait` 拒收）、BRD-038（任务跟踪）、BRD-039（`/orca` 只读命令与任务查询）、BRD-041（澄清卡送达与派发预检）、BRD-006 R4（spillover 溢出落盘原语——A3 的底座）、BRD-042（0/1/N 卡阶梯——本 BRD 是其 orca 会话侧延伸）、BRD-014 R2（TimeoutPause，对象不同）、BRD-035（提示层规则必须装配级断言的纪律）、BRD-027/029（一次性无工具 LLM 范式——B3 备选判定） |

---

## 1. 背景：一次「查任务 → 任务跑起来」会话的全过程复盘

一次 Orca 编排会话（从查询任务状态到任务实际跑起来）暴露六类链路摩擦。下表「复盘记录」列为用户口径（未逐项在本仓库复现），「结构核实」列为对照仓库代码确认的机制性根因（本 BRD 整理时核实，锚点见 §3 各条）：

| # | 复盘记录（用户口径） | 结构核实（代码层） |
|---|---|---|
| Y1 | **约 10 轮拉扯**：从「查任务」到「任务跑起来」 | 查询（Y4）、派发预检（Y2）、等待（Y3）各环节均有结构性摩擦（对应 A/B/C 各条），非单点 bug；用户判断可压到 3-4 轮 |
| Y2 | **两张卡（#112/#113）废在不存在的命令上** | orca_exec 已对 orchestration 组做出卡前子命令拦截（`ORCHESTRATION_SUBS` 含有效清单，臆造名出卡前拒）——但 **orchestration 之外的组无子命令存在性校验**：不在只读白名单的组内查询走变更路径出卡，批准后执行才报 Unknown command/Unknown flag，卡与一轮等待全废（B2） |
| Y3 | **一张等待卡（#114）被 120s 强超时杀死** | orca_exec 拒收 `--wait`（可阻塞 10 分钟超出预算）后，模型自写轮询等待脚本；`run_shell_script` 执行预算 = `config.turnTimeoutMs`（缺省 **120s**，超时「已强制终止」）——等待窗口超预算即被强杀（B4） |
| Y4 | **查个列表也出审批卡（#116）** | orca_exec 只读白名单 READONLY 已覆盖 orchestration 查询族（run-list/worker-list/worker-show 等本就直跑）；**worktree/repo 等组的只读子命令不在清单**——`worktree list` 类纯查询走变更路径提交 script 审批卡（A1）；另 run_shell_script 包装查询（脚本形态无确定性只读通道）是 BRD-043 R5 的范围 |
| Y5 | **同步任务因网络半途发问**（GitHub 全断，无代理可用） | 派发 spec 无网络可达性预检约定；playbook 既有约定只区分「按合理默认继续/重要决策点升级提问」——**环境类不可达未从决策类拆出**，worker 把「origin 不可达」当可升级的决策点，任务卡在提问态（C1） |
| Y6 | **503 个文件 CRLF 虚惊** | 无换行符噪音判别的规格约定；worker 本次主动 `--ignore-all-space` 判别排除噪音（正例），未固化模板（C2） |

共同教训：这六类都不是单点 bug，而是「orca 通道成为日常工作主力后，一次普通会话的查询-派发-等待-收尾链路上，每一步都多付了一轮人机往返」。用户给出的优先级判断（原话）：**「A1、B1 最划算（直接砍掉多轮拉扯，本次约 10 轮可压到 3-4 轮）；B2/B3/B4 是低成本防复发；C1 防网络半途死」**。

与同日整理的 BRD-043 的关系：043 来自另一次实战复盘（五类锚点：断链 30 分钟 / worker-start 试错 3 次 / 单会话 20+ 审批卡 / 状态时效不一致 / 反思采集盲区），视角偏**通道韧性与状态可信度**（底线）；本篇视角偏**会话链路效率**（往返轮数）。重叠条目的合并/分工建议见 §4。

## 2. 需求总表

| 编号 | 组 | 主题 | 一句话概述 | 建议优先级（用户口径） |
|---|---|---|---|---|
| A1 | A 宿主/桥层 | 只读免审白名单扩容 | worktree 等组纯只读查询直跑不出卡（orchestration 查询族已覆盖） | **P0（第一梯队·最划算）** |
| A2 | A 宿主/桥层 | 桥句柄状态可查询 | 句柄缺失一次查询分辨「自愈中 vs 未启用」+ 报错带预计重试指引 | P2（建议并入 043 R1，见 §4） |
| A3 | A 宿主/桥层 | 回执截断保护 | 超长 JSON 回执标注截断点 + 尾部预览/分页续读 | 建议随 A1 同批（素材未明示排位，D9） |
| B1 | B Bot 技能层 | 一键全景 status 命令 | `scripts/cli.py` 增 status 子命令，一次拉全 runs+tasks+workers+桥状态 | **P0（第一梯队·最划算）** |
| B2 | B Bot 技能层 | 命令存在性预检 | 出卡前核实子命令存在（orchestration 外的组同样拦截臆造名） | P1（低成本防复发） |
| B3 | B Bot 技能层 | worker-start 前重复检测 | 派发前比对活跃 worker objective，相似先确认 | P1（低成本防复发） |
| B4 | B Bot 技能层 | 有界等待模板固化 | 等待窗口 ≤96s + 心跳输出进 skill（不只进记忆） | P1（低成本防复发） |
| C1 | C 任务规格层 | 网络可达性预检 | 同步类 spec 开头探测 origin、不可达降级标注跳过不中途提问 | P1（防网络半途死） |
| C2 | C 任务规格层 | 换行符噪音识别 | 批量 CRLF「脏」仓库先 --ignore-all-space 判别再定同步策略 | P2（正例固化；素材未明示排位，D9） |

## 3. 分组详述

> 每条按「现状痛点（含代码核实锚点）→ 引入后预期行为 → 涉及模块 → 验收标准 → 待决」澄清。涉及模块均经仓库代码核实（develop 分支，2026-12-24）。

### A 宿主/桥层

#### A1 只读命令免审批白名单扩容（P0）

- **现状痛点**：
  - orca_exec 只读直跑白名单 READONLY（`tools/orca-cli.ts` `READONLY`，行 49–59）已覆盖 orchestration 查询族（`run-list/run-show/task-list/gate-list/worker-list/worker-show/worker-read/inbox/brief/dispatch-show/request-show/run-current`）、`terminal list/show/read`、`agent list/installed/models`、`bot asks`、`repo list`、`status/--version/--help/help/agent-context`。**澄清：素材点名的 orchestration run-list/worker-list/worker-show 本就在清单内直跑**；#116「查个列表等一轮审批」的机制性成因在别处——
  - **缺口：orchestration 之外的组不在白名单**。`isReadOnly` 前缀匹配（行 146–150）对 `worktree list/show`、`repo show`、`project list`、`tab list` 等纯只读子命令不中 → 走变更路径 → 审批模式提交 script 审批卡（`src/chat/assembly-privileged.ts` 行 233–241，`approvalGate.request(kind:"script")`）。「查询被当变更」即此缝。
  - 两条旁路不是正确修复层：① **bash 白名单加 orca 模式不可行**——bash 工具 argv 直跑不支持 `VAR=x cmd` 前缀（AGENTS.md 明文），无 `ORCA_USER_DATA_PATH` 前缀的无头 profile 必报 `runtime_unavailable`；② run_shell_script 包装查询（脚本形态无确定性只读通道，`classifyScript` 只做敏感/硬拒分类）是 BRD-043 R5 的范围（用 `tools/risk.ts` 分段原语），本条不动它。**argv 形态 orca 查询的唯一正确免审层就是 orca_exec READONLY**。
  - 扩容不改变 fail-closed 语义：未列出的子命令仍一律走变更路径——只是清单数据扩充，不新增放行通道。
- **预期行为**：
  1. READONLY 扩容 orchestration 之外组的只读子命令：`worktree list/show` 为首批（素材点名）；`repo show/get`、`project list`、`tab list` 等为候选——**具体清单以 `orca agent-context --json` schema 为准**，只收录无副作用子命令（与 skill「只读用 list/show/read/get」口径一致；有写形态的组不整组收录）。
  2. 扩容条目同享既有护栏：敏感/硬拒先行扫描不变（`matchesSensitive/matchesHardDeny` 作用于未加引号 argv join）、`--help` 恒只读、`--wait` 拒收、输出管线（含 A3 若落地的溢出落盘）同口径。
  3. 清单维护纪律与 `ORCHESTRATION_SUBS` 同款：「schema 权威提取 + Orca 升级时更新」（该清单已有先例注释）；doctor 可披露只读清单规模。
- **涉及模块**：`tools/orca-cli.ts`（READONLY 清单）；`test/tools/orca-cli.test.ts`、`test/e2e-orca.test.ts`（装配断言）。
- **验收标准**：
  - `worktree list` 等扩容条目直跑零审批（单测注入伪 runner 断言不触 approval 回调）；
  - 变更类命令（worker-start/terminal send/worktree rm）仍出审批卡（行为不回归）；
  - 敏感/硬拒在只读路径同样先行拒绝（既有测试全绿）；
  - e2e 装配级断言扩容后工具行为一致（AGENTS.md 集成判断方法）；
  - 红先锚点：#116「查列表出卡」实例（AGENTS.md 开发守卫规范）。
- **待决**：扩容口径（显式枚举 vs 子命令动词模式化）；首批清单范围（D1）。

#### A2 桥句柄状态可查询（P2；建议与 BRD-043 R1 合并核对，见 §4）

- **现状痛点**：
  - 桥句柄保活自愈存在：`src/ops/orca-bridge.ts` `validateHandle`（行 600–619）每 5 轮 inbox 轮询 `terminal list` 验活，句柄消亡即置 `undefined` 持久化并重建；`ensureHandle` 每轮兜底创建——但状态文件 `orca-bridge.json` **不记录句柄失效/重建事件与时刻**（`OrcaBridgeState` 无 handleLostAt/handleRebuiltAt 字段）。
  - `/orca status`（`src/ops/orca-status.ts` `renderOrcaStatus`，行 84–114）已区分「未启动（bridgeEnabled=false）/静默/运行中/句柄未初始化」——但「未初始化」一词混装「从未创建」与「刚失效自愈中」，**不含「自愈中 + 预计 N 秒」语义**：撞到句柄缺失时无法一次查询分辨「自愈中」vs「未启用」（素材验收口径）。
  - 报错侧指引部分存在：`staleHandleHint`（`tools/orca-cli.ts` 行 153–164）对 stderr 命中 `unknown terminal/no_active_sender_terminal/selector_not_found` 附「自愈窗口 ≤5 分钟，稍候重试」；`resolveFrom`（行 136–140）句柄未初始化时给「桥默认每 60s 轮询时自动创建…稍候重试」。但指引只覆盖特定 stderr 模式，且「≤5 分钟」是验活周期上限而非精确预计——**bot 把句柄类报错误判为配置问题并准备改配置**（素材口径），说明「报错 → 自愈语义」的映射不完整、不可查询。
- **预期行为**（按素材「提供只读的桥状态入口（或让报错直接带『预计 N 秒后重试』指引）」，可组合）：
  1. **状态记录与三态渲染**：`validateHandle` 失效/重建时在 `orca-bridge.json` 记 `handleLostAt/handleRebuiltAt`（+连续失败计数），`/orca status` 据此渲染「句柄自愈中（失效于 \<ts\>，重建窗口 ≤N 分钟）」vs「未初始化（从未创建）」vs「未启用」；
  2. **报错指引统一**：orca_exec 句柄类错误（含 `staleHandleHint` 未覆盖的报错形态）统一附「桥自愈中，预计 ≤N 秒后重试，勿改配置」——N 按验活周期（5 轮 × `bridgePollMs`）计算；
  3. 状态读取/渲染失败 fail-open，不阻塞查询主链。
- **涉及模块**：`src/ops/orca-bridge.ts`（事件记录）、`src/ops/orca-status.ts`（三态渲染）、`tools/orca-cli.ts`（错误指引统一）、`test/ops/orca-bridge*.test.ts`。
- **验收标准**：
  - 构造句柄失效窗口（伪 runner 注入 `terminal list` 不含活句柄）：`/orca status` 显示「自愈中」并含预计窗口；重建后恢复「就绪」；
  - 句柄缺失类报错回执含「预计 N 秒后重试」指引（覆盖 staleHandleHint 之外的形态）；
  - 既有 `/orca status` 输出其余行不回归。
- **待决**：入口形态（状态查询 / 报错指引 / 组合）；事件字段持久化与否；与 043 R1 的合并口径（D2）。

#### A3 回执截断保护（建议随 A1 同批；素材未排位，D9）

- **现状痛点**：
  - orca_exec 输出截断是**头部截断**：`MAX_OUTPUT = 20_000` 字符，`text.slice(0, MAX_OUTPUT) + "…（输出截断）"`（`tools/orca-cli.ts` 行 29、61–63）——尾部数据整体丢失、无截断点标注、无续读手段。素材实发：worktree list 截断导致 ease-mono 行（尾部）拿不到，参数决策被迫改走替代路径。
  - JSON 输出先经 `JSON.stringify(parsed, null, 1)` 规整缩进（行 263–266）——缩进使体积膨胀约 2–3×，20K 上限提前命中。
  - **仓库已有溢出落盘原语未接线**：`spillResult`（`src/infra/spillover.ts`，BRD-006 R4）超阈值原文落 `tmp/spillover/`（0600、3 天过期）、桩含**首尾各 2KB 预览** + 完整路径 + 分页提示——bash 工具已接（`tools/bash.ts` `withSpillover`），**orca_exec 与 `/orca tasks`（`TASKS_MAX_OUTPUT=12_000` 头部截断，`src/ops/orca-status.ts` 行 187）均未接**（grep 核实三文件无 spillResult 引用）。尾部预览恰好覆盖「尾部行丢失」本痛点。
  - 续读在聊天会话有工具面限制：spillover 桩提示「用 read 工具分页读取」面向编码会话（有 read）；聊天会话模型面无 read——续读手段需明确（尾部预览加长 / CLI 原生 `--limit/--cursor` 翻页指引 / 受管结果通道 tool_result_read 适配）。
- **预期行为**：
  1. orca_exec（与 `/orca tasks`）输出管线接入 `spillResult`：阈值内行为逐字节不变；超限原文落盘、桩含首尾预览 + 路径 + **聊天会话可用的续读指引**（worktree list 的 ease-mono 类尾部行在尾部预览即可见）；
  2. 截断标注带截断点：桩明示「已截断于第 N 行/共 M 行」；大 JSON 可先 compact（缩进取消或减档）降低膨胀；
  3. 数据源原生分页指引：`run-list` 等已支持 `--limit/--cursor`——截断时附「用 --cursor 续读」提示（Orca 侧能力不动）。
- **涉及模块**：`tools/orca-cli.ts`（result 管线）、`src/ops/orca-status.ts`（/orca tasks 同口径）、`src/infra/spillover.ts`（hint/previewChars 定制参数复用，原语已支持）。
- **验收标准**：
  - 构造超长 worktree list 输出：桩含尾部预览（尾部行可见）+ 截断点标注 + 续读指引；
  - 阈值内输出与现状逐字节一致；落盘失败回退纯截断（既有 fail-open 语义）；
  - 红先锚点：本次 worktree list 截断丢尾部行实例。
- **待决**：续读手段组合与桩预览长度；大 JSON 是否默认 compact（D3）。

### B Bot 技能层（orca skill / 固化脚本）

#### B1 一键全景 status 命令（P0）

- **现状痛点**：
  - orca skill 固化入口 `scripts/cli.py` 只有两个子命令：`tasks`（转发 orca-tasks：遍历 run-list → 逐 run task-list 客户端过滤，**不含 worker**）与 `help`（转发 orca-help）（`cli.py` 行 28–31 `SUBCOMMANDS`）——**无 status**。
  - 「任务全景」当前要拼多条命令：模型侧经 orca_exec 分别查 run-list/task-list/worker-list（素材实发「查个任务列表拼了 5+ 条命令、还撞了不存在的命令」——多条查询叠加 B2 的存在性缺口，废轮放大）；桥状态另查（`/orca status` 是用户侧宿主直答，模型不经它）；桥跟踪表（`orca-bridge.json` `tracked`）与 orca-tasks 结果也互相分离。
- **预期行为**：
  1. cli.py 新增 `status` 子命令（或新增 sibling 脚本由 cli.py 派发，形态待决）：**一次只读输出全景**——runs 概要（run-list）+ 当日/在途 tasks（复用 orca-tasks 链路）+ workers（遍历 run 的 worker-list）+ 桥状态（读 `<stateDir>/orca-bridge.json`：句柄/健康/跟踪在途/待答澄清指针）；
  2. 头部一行**「是否有活跃 worker」判定**（非终态 worker 行数 >0 即明示），供模型/用户一眼定向；
  3. 全程只读（数据源 = run-list/task-list/worker-list + 状态文件），不触碰变更命令面——cli.py「刻意收窄，勿放宽」的安全边界注释维持（行 11–14）；
  4. 免审批经 `run_adopted_skill` 直达（固化后），参数透传契约不变（argv 直传 ≤16 个）。
- **涉及模块**：`skills/orca/scripts/cli.py`（新子命令/派发）；（可选）`skills/orca/scripts/` 新 sibling（全景查询脚本）；`skills/orca/SKILL.md`「任务查询」节同步口径。**注意**：新增 sibling 改变整包指纹（BRD-042 `skillPackageFingerprint` 钉入口 + import/shell-out sibling）——交付含 `/skill solidify orca <hash> --refresh` 重钉步骤（既有恢复路径，非障碍）。
- **验收标准**：
  - 一条命令（`run_adopted_skill` args=`["status"]`）输出全景，含「活跃 worker」判定行；
  - 只读零审批、零变更命令调用（测试断言派发目标集合）；
  - 桥未启用/状态文件缺失时降级输出可用部分并明示（fail-open）；
  - 指纹重钉后正常免审批执行；集成断言 cli.py 派发面（`test/chat/orca-tasks-script.test.ts` 同款形态）。
- **待决**：cli.py 内联 vs 新 sibling；数据范围（全量 vs 在途优先）；「活跃 worker」判定口径（D4）。

#### B2 命令存在性预检规范（P1）

- **现状痛点**：
  - **orchestration 组已有出卡前存在性拦截**：`ORCHESTRATION_SUBS`（`tools/orca-cli.ts` 行 75–93，schema v1.4.314 权威提取）对臆造子命令出卡前拒并附有效清单——orchestration 臆造名事故已结构性根治。
  - **缺口一：orchestration 之外的组无子命令校验**——`worktree/repo/tab/…` 组的臆造子命令（或 Orca 版本差异消失的命令）不在 READONLY → 变更路径 → 出卡 → 批准后执行才报 `Unknown command`——两张卡（#112/#113 素材口径）废在不存在的命令上，卡 + 一轮等待 + 审批注意力全损。
  - **缺口二：flag 级校验缺失**：`validateOrchestrationShape` 只查子命令名/位置参数/必需 flag，不查未知 flag——已知形态事故（`run-show` 用 `--run` 报 Unknown flag，SKILL.md 已文档化）说明 flag 级同样会废卡。
  - 探查通道本就免费：任何命令加 `--help` 恒只读直跑（`isReadOnly` 行 146–150）；聊天内 orca-help 可经 `cli.py help --search` 免审批查询。
- **预期行为**：
  1. **宿主预检（结构性）**：orca_exec 变更路径提交审批卡前，对非只读命令先做存在性探查——`<组> --help`（只读直跑）或 agent-context schema 核实「组+子命令」存在；不存在直接返回错误 + 该组有效子命令清单（零卡零副作用，`ORCHESTRATION_SUBS` 语义推广到全组）；
  2. **报错增强**：批准后执行返回的 stderr 命中 `Unknown command/Unknown flag` 类字样时，附 usage 查询指引（`--help` / orca-help `--search`）——覆盖预检漏网路径（Orca 侧配置/版本刚变）；
  3. 预检自身 fail-open（探查失败/超时不阻塞派发，维持现状链）；结果短缓存（如同会话 60s，对齐 043 R3 的缓存口径）避免每卡多一跳；
  4. **模型侧纪律**：SKILL.md「先查后跑」节补一条「提交审批卡前必先 --help/orca-help 核实命令与 flag」——提示层规则配 e2e 装配级断言（AGENTS.md 集成判断方法）。
- **涉及模块**：`tools/orca-cli.ts`（预检 + 错误增强，与 `staleHandleHint` 同址）、`skills/orca/SKILL.md`（纪律条）、`test/tools/orca-cli.test.ts`、`test/e2e-orca.test.ts`。
- **验收标准**：
  - 臆造子命令（orchestration 外组）在出卡前被拦且回执含有效清单（单测注入伪 runner）；
  - 正确命令零额外出卡；预检失败 fail-open 有测试；缓存有界；
  - flag 级报错回执附 usage 指引；
  - 红先锚点：#112/#113 废卡实例。
- **待决**：实现层（宿主预检 + 纪律双管 vs 仅纪律）；缓存 TTL；flag 级校验是否首期纳入（建议首期仅子命令级）（D5）。

#### B3 worker-start 前重复检测（P1）

- **现状痛点**：
  - 仓库内**无任何重复派发检测**：orca-tracker 按 dispatchId 注册跟踪（一任务一行），不比对 objective；orca_exec worker-start 出卡前无活跃 worker 比对（变更路径只有形态校验 + 敏感/硬拒 + 审批提交）。素材实发：差点双开同内容 worker（用户拦下）。
  - 检测原料免费：`worker-list` 在 READONLY（直跑零审批），行内含 objective/spec 摘要可比对。
- **预期行为**：
  1. worker-start 提交审批卡前（宿主 preflight，与 B2/043 R3 共用钩子点）只读查目标 run 的 `worker-list`，比对在途 worker 的 objective 与本次 `--spec/--task` 文本：相似度高 → **不直接出派发卡，先给用户确认提示**（「目标 run 下已有相似在途 worker：\<标题/摘要\>，确认重复派发？」），确认后才走原审批链；
  2. 判定建议首期**确定性、零模型调用**：规范化文本（小写/去空白）+ 首部重叠/包含关系；轻量 LLM 相似度为备选（复用 BRD-027/029 一次性无工具范式）；
  3. 比对失败/查询不可达 fail-open（维持现状直出卡）；不同 objective 零打扰。
- **涉及模块**：`tools/orca-cli.ts`（preflight 钩子）、（可选）相似度判定小模块、`test/tools/orca-cli.test.ts`。
- **验收标准**：
  - 注入伪 worker-list（同 run 相似 objective 在途）：重复派发必先经确认（不静默双开）；
  - 不同 objective 零打扰；查询失败 fail-open 有测试；
  - 确认交互复用既有卡/问句形态（不新增交互面）。
- **待决**：判定实现（确定性 vs LLM）；相似阈值；拦截形态（确认卡 vs 问句 vs 仅提示不拦）（D6）。

#### B4 有界等待模板固化（P1）

- **现状痛点**：
  - 等待的合法通道被拒后**无替代模板**：orca_exec 拒收 `--wait`（`FORBIDDEN_FLAGS`，「可阻塞至 10 分钟，超出一切工具预算」，`tools/orca-cli.ts` 行 33–34、195–197）；SKILL.md/promptGuidelines 指引「需要结果时轮询 run-list/worker-read/inbox」——**没有给出有界模板**，模型自写轮询等待脚本。
  - 自写等待脚本的死法：`run_shell_script` 执行预算 = `config.turnTimeoutMs`（缺省 **120s**，`src/chat/assembly-privileged.ts` 行 265 接线；`tools/script-shell.ts` 行 183、241 超时「已强制终止」）——等待窗口超 120s 即被强杀（#114 素材口径）；固化入口 `run_adopted_skill` 的 python 入口同样是 120s 缺省（script-shell.ts 行 299）——**换通道不解决，窗口本身必须有界**。
  - 素材判断：「soul 里已有条目但仍踩线，说明要进 skill 不能只进记忆」——SOUL.md（运行时记忆）已有有界等待条目仍复发；按 AGENTS.md 纪律（提示层规则必须装配级断言、规则与执行者成对），要固化进 skill 文档 + 断言，不能只靠记忆。
- **预期行为**：
  1. **有界等待模板进 orca skill**：SKILL.md（或 `references/playbook.md`）增「有界等待」节——等待窗口 **≤96s**（120s 预算减启动/输出开销的余量，数值待决）、循环内**心跳输出**（周期打印已等待时长/最新状态行，防静默被判死）、到期未达终态**即退出并报告当前状态 + 续查指引**（下一轮/宿主桥推送接力，不硬等）；
  2. promptGuidelines 注入「等待一律用有界模板（≤96s + 心跳），勿自写超预算轮询」——e2e 装配级断言钉死（AGENTS.md 提示层规则纪律）；
  3. （可选强化）模板以可照抄代码块形态给在 skill 文档内；是否做成 scripts/ 固化脚本待决（固化脚本同样受 120s 预算，模板纪律不变）。
- **涉及模块**：`skills/orca/SKILL.md`（或 `references/playbook.md`）、`tools/orca-cli.ts` promptGuidelines、`test/e2e-orca.test.ts`（装配断言）。
- **验收标准**：
  - e2e 断言 promptGuidelines/SKILL.md 含有界等待规则原文（窗口数值 + 心跳 + 到期退出）；
  - 实战口径：等待类脚本不再超时被杀（窗口 ≤96s）；
  - 到期未终态时输出 = 状态 + 续查指引（非空转硬等）。
- **待决**：窗口数值（96s）与心跳间隔确认；模板落点；是否做固化等待脚本（D7）。

### C 任务规格层（派发时的模板约定）

#### C1 网络可达性预检（P1，防网络半途死）

- **现状痛点**：
  - 派发 spec 模板无网络预检约定：playbook.md「派发时使用 ease skill」节（§87–99）的 spec 约定覆盖澄清纪律（「需澄清处按合理默认继续并标注假设；重要决策点经 `orchestration ask` 升级」）——**环境类不可达与决策类未区分**：worker 把「GitHub 全断、无代理可用」（素材口径）当可升级的决策点，半途发问，任务卡在提问态——正是「网络半途死」。
- **预期行为**：
  1. 同步类任务规格模板开头固定一条：**「先探测各 origin 可达（浅探测带超时上限，如 git ls-remote / 浅 fetch），不可达的直接标注 unreachable 并跳过该 origin，不中途提问——产出中汇总各 origin 的可达结论」**；
  2. 模板落点：`skills/orca/SKILL.md` 派发约定 + `references/playbook.md` spec 约定节（与既有澄清纪律并列成文：**环境类降级标注、决策类才升级提问**）；
  3. 提示层固化即可（任务文本约定）；不改工具/审批/配置边界。
- **涉及模块**：`skills/orca/SKILL.md`、`skills/orca/references/playbook.md`。
- **验收标准**：
  - 模板文本落盘且装配可见（e2e 断言 skill 注入内容含网络预检约定）；
  - 实战口径：网络不可达时任务产出含「origin X 不可达已跳过」明确结论、无中途 ask——任务不因网络卡在提问态；不可达仓有明确结论。
- **待决**：模板落点单源（D8）。

#### C2 换行符噪音识别（P2，正例固化）

- **现状痛点**：
  - 无换行符噪音判别的规格约定：同步/批量操作遇整仓「脏」（素材口径：503 个文件全量差异的 CRLF 虚惊）——**worker 本次主动用 `--ignore-all-space` 判别排除了噪音，做对了**（正例），但未固化为模板：下次换一个 worker 可能把 CRLF 噪音当 503 处真实冲突处理（误判同步策略、虚报冲突量）。
- **预期行为**：
  1. 同步/批量任务规格模板增判别步骤：**「对报大量差异的『脏』仓库先做 --ignore-all-space 判别（git diff --ignore-all-space --stat）区分换行符噪音与真实冲突，再决定同步策略」**；
  2. 落点同 C1（正例固化进 spec 约定节）。
- **涉及模块**：`skills/orca/SKILL.md`、`skills/orca/references/playbook.md`。
- **验收标准**：模板含判别步骤；同步类任务先判别后定策略（实战口径）；e2e 断言模板内容装配可见。
- **待决**：随 C1 落点一并定（D8）。

## 4. 与既有 BRD 的重叠与边界

本节逐条核对（重点 BRD-043，两份同源实战复盘），明确哪些是增量、哪些应合并，避免重复立项：

| 本条目 | 关联条目 | 关系判定与建议 |
|---|---|---|
| A1 只读免审扩容 | BRD-043 R5（只读诊断快速通道） | **同族不同形态，独立增量**。R5 解决 run_shell_script **脚本形态**的确定性只读放行（用 risk.ts 分段原语，涉安全姿态独立评审）；A1 只是 orca_exec 既有 READONLY **argv 形态**的清单数据扩充（fail-closed 语义不变、不新增判定通道）。**A1 可独立先行不等 R5**；两件落地后「查询出卡」的 argv/脚本两形态分别闭环。与 039 R3（/orca 只读命令）无冲突 |
| A2 桥句柄状态 | BRD-043 R1（通道自检与路径回退） | **高度重叠，建议合并**。R1 已含「/orca status 静默态细化为原因分类 + 可照抄修复指引」「doctor 增 orca 体检组」，与本条同改 `orca-status.ts`/`orca-bridge.ts` 同一状态面。A2 净增量 = ①句柄失效/重建事件时间戳 + 「自愈中」三态渲染 ②句柄类报错指引统一（预计 N 秒）。**建议 A2 并入 043 R1 作子条目（若 R1 立项），本 BRD 不重复立项**；若 R1 缓议而 A2 单独立项，须守文档单源纪律（同一状态面只写一处） |
| A3 回执截断 | BRD-006 R4（spillover） | **既有原语的接线扩展**（非新机制）：spillResult 落盘桩接到 orca_exec / /orca tasks 输出管线。无 043 重叠；BRD-041 R1（payload 全量提取/分片）对象是邮件卡片内容，管线不同，无冲突 |
| B1 全景 status | BRD-043 R8（跨会话任务快照）/ R7①（读时对账） | **同族（全景状态面板），建议对齐设计、分工立项**。R8 = 用户侧 `/orca status` 快照升级 + 「状态先查」纪律 + 结算回注；B1 = 模型侧固化入口一命令全景（免审批免拼命令）。两件数据底座应共享（同一「全景」字段集/同一快照实现对），避免两套口径；R8 的「状态先查」纪律落地时，指定查询入口可直接指向 B1 的 status 子命令——**互补强于竞争** |
| B2 存在性预检 | BRD-043 R3（派发前置校验） | **同族 preflight，校验目标不同，共用钩子**。R3 校验 `--agent/--model` 值合法性；B2 校验命令/子命令存在性。建议共用 orca_exec 出卡前 preflight 缝（一次探查多类校验），B2 不必等 R3 |
| B3 重复检测 | BRD-043 R4（轻量预评估） | **语义不同、可共生**。R4 判「任务值不值得派」（可行性，一次性 LLM）；B3 判「是否重复派」（同 run 活跃 worker objective 比对，可确定性零模型）。若 R4 立项，B3 可作其前置确定性步骤——更便宜可先行；共用 preflight 缝 |
| B4 有界等待 | BRD-037（--wait 拒收）/ BRD-014 R2（TimeoutPause） | 无 043 重叠。与 014 R2 对象不同（那是**审批等待**暂停轮超时，这是**任务等待**脚本预算）；与 orca_exec `--wait` 拒收形成配套——**拒 --wait + 给合法有界等待模板才是完整方案**（本 BRD 补上后半句） |
| C1 网络预检 | BRD-043 R4 / playbook §98 | 与 R4 互补（R4 宿主侧预评估、C1 规格层环境预检约定）；与 playbook 既有澄清纪律衔接——把「环境类」从「决策类升级」中拆出为「降级标注跳过」 |
| C2 CRLF 判别 | — | 无重叠（正例固化） |
| 整族 | BRD-042（0/1/N 卡阶梯） | 本 BRD 是阶梯的 orca 会话侧延伸：A1/B1 把 N 卡/多轮压向 0 卡/1 轮、B2 防废卡、B4 防超预算死等 |

**与 043 的总体口径**：043 偏通道韧性与状态可信度（底线），本篇偏会话链路效率（往返轮数）；重叠集中在 **A2→R1（建议合并）**、**B1↔R8（建议共享数据底座、分工立项）**、**A1/B2/B3↔R3/R4/R5（同族 preflight/免审族——共用缝、独立立项）**。按上表执行可避免重复立项与同一事实两处落文。

## 5. 优先级与建议排期

优先级遵用户原话：**「A1、B1 最划算（直接砍掉多轮拉扯，本次约 10 轮可压到 3-4 轮）；B2/B3/B4 是低成本防复发；C1 防网络半途死」**。

| 批次 | 条目 | 理由与依赖 |
|---|---|---|
| 一（最划算） | **A1 只读免审扩容、B1 一键全景 status** | 直接砍掉多轮拉扯（约 10 轮 → 3-4 轮）。A1 是白名单数据扩充、B1 是 skill 只读脚本，均不动安全不变量。**建议 A3（回执截断）随 A1 同批**——同文件同管线（tools/orca-cli.ts result 路径），一并落地防「截断致错决策」复发（归档待 D9 拍板） |
| 二（低成本防复发 + 防半途死） | **B2 存在性预检、B3 重复检测、B4 有界等待模板、C1 网络预检** | 各自独立小件：B2/B3 共用 preflight 缝（可与 043 R3 合流）、B4 是文档 + 装配断言、C1/C2 是 spec 模板约定 |
| 三（建议归档） | **A2 桥句柄状态、C2 CRLF 判别** | A2 建议并入 043 R1 立项判断（§4）；C2 正例固化非事故预防，随 C1 顺带即可 |

每条独立验收（§3 各条）；实现类条目按 AGENTS.md 开发守卫规范锚定真实错误的红先测试（#112/#113/#114/#116 为现成锚点）；B1 涉及 skill 包指纹重钉（`--refresh` 交付步骤）。

## 6. 待决问题（实现期所选默认——2026-12-24 落地记录）

> 以下为实现时逐条选取的默认取向（有文档推荐按推荐，无推荐按最小改动 fail-closed 保守默认）；后续用户拍板可直接翻转对应配置键/期次。

| # | 决策点 | 所选默认与理由 |
|---|---|---|
| D0 | 9 条筛选 | **A1–A3、B1–B4、C1–C2 全量实现**（任务要求 9 条全做，按 §5 批次顺序推进） |
| D1 | A1 扩容口径与首批清单 | **显式枚举**（文档建议首期；`orca agent-context --json` v1.4.320 schema 权威提取、逐条核实纯只读、fail-closed 语义不变）；首批 = worktree list/show/current/ps、repo show/search-refs、project list/setups、tab list/show/current/annotations |
| D2 | A2 入口与归档 | **组合**（①三态渲染 ②报错指引统一「预计 N 秒」，N = 5 轮 × bridgePollMs）；事件字段持久化（`handleLostAt`/`handleRebuiltAt`/`handleFailStreak` 进 orca-bridge.json）；043 R1 已覆盖部分（CLI 回退/doctor 组/quietReason）不重复实现，只补净增量 |
| D3 | A3 续读手段 | spillover 桩 + 首尾各 2KB 预览 + 截断点标注（字符/行总数）+ `--limit/--cursor` 续读指引；大 JSON 超阈值先 compact 重试（缩进 1 档 → 无缩进，膨胀 2–3× 回内联）；`/orca tasks` 同口径接线 |
| D4 | B1 形态与范围 | **新 sibling `scripts/orca-status`** 由 cli.py 派发（保持薄派发器 + 整包指纹同款形态，交付含 `--refresh` 重钉步骤）；数据范围 = runs 概要（--limit 缺省 20）+ **在途任务跨日期恒收录 + 当日终态任务**；「活跃 worker」判定 = 非终态 worker 行数（agentWait 等待态算在途活跃） |
| D5 | B2 实现层 | **宿主预检（结构性）+ skill 纪律（配套）**——agent-context schema 缓存 60s（对齐 043 R3 缓存口径）；**首期仅子命令级**（flag 级留后续，文档建议；flag 漏网走报错增强指引兜底） |
| D6 | B3 判定与拦截形态 | **确定性文本比对（零模型调用）**：规范化（小写/去空白）+ 首 80 字符互为子串（双方 ≥40 字符）或公共前缀 ≥60 字符；拦截形态 = **阻断性提示**（不直接出派发卡，模型向用户确认后重新提交走原审批链——复用既有问句形态，不新增卡型）；查询失败/无文本 fail-open |
| D7 | B4 窗口与落点 | 窗口 **96s**（文档建议值）+ 心跳 **~15s**；模板落点 = **SKILL.md「有界等待」节单点**（playbook 终端闭环节互链一行）；**不做 scripts/ 固化等待脚本**（固化脚本同样受 120s 预算，模板纪律不变） |
| D8 | C1/C2 模板落点 | **playbook.md「派发 spec 约定」节单点成文 + SKILL.md「编排领域要点」互链提示**（同一事实只写一处纪律） |
| D9 | A3/C2 排位归档 | **A3 随 A1 同批**（同文件同管线 tools/orca-cli.ts result 路径 + /orca tasks 同口径）；**C2 随 C1 顺带**（同落点） |

## 7. 非目标

| # | 决策点 | 选项与建议 |
|---|---|---|
| D0 | **9 条筛选**：哪些立项、哪些缓议、哪些砍 | 本 BRD 只整理不筛；建议至少批第一批（A1/B1，含 A3 归档确认） |
| D1 | A1 扩容口径 | 显式枚举（建议首期，schema 提取、fail-closed）vs 子命令动词模式化（list/show/read/get + token 守卫——覆盖广但安全面大需评审）；首批清单范围（worktree list/show 起步？repo show/project list/tab list 是否入列） |
| D2 | A2 入口与归档 | ①状态查询（/orca status 三态）②报错指引统一（预计 N 秒）③组合；是否并入 043 R1（**建议并入**，避免同一状态面两处立项） |
| D3 | A3 续读手段 | spillover 桩 + 尾部预览（最低成本）+ `--cursor` 翻页指引 + tool_result_read 适配（受管结果通道）——组合与桩预览长度；大 JSON 是否默认 compact |
| D4 | B1 形态与范围 | cli.py 内联 vs 新 sibling 脚本；数据范围（全量 vs 在途优先）；「活跃 worker」判定口径（非终态行？是否含 agentWait 等待态） |
| D5 | B2 实现层 | 宿主出卡前探查（结构性，建议）+ skill 纪律（配套）vs 仅纪律；探查缓存 TTL；flag 级校验是否首期纳入（建议首期仅子命令级） |
| D6 | B3 判定与拦截形态 | 确定性文本比对（建议首期、零模型调用）vs 轻量 LLM 相似度；相似阈值；拦截形态（确认卡 vs 问句 vs 仅提示不拦） |
| D7 | B4 窗口与落点 | 96s 数值确认（120s 预算减余量）与心跳间隔；模板落点（SKILL.md vs playbook vs 双写——单源纪律）；是否做 scripts/ 固化等待脚本 |
| D8 | C1/C2 模板落点 | SKILL.md 派发约定 vs playbook spec 约定节 vs 双写（注意「同一事实只写一处」纪律，建议单点 + 互链） |
| D9 | A3/C2 排位归档 | 素材未明示：A3 建议随 A1 同批、C2 建议随 C1 顺带（§5 口径待确认） |

## 7. 非目标

- 不动安全不变量：敏感/硬拒先行不可经审批放行；READONLY 之外的变更类仍走审批卡（A1 只是清单扩充，不新增放行通道）；`--wait` 拒收维持（B4 提供的是有界替代模板，不是放开等待）；
- 不做脚本形态只读放行（BRD-043 R5 的立项范围）与 bash 白名单 orca 模式（argv 直跑带不了 env 前缀，路径不可行）；
- 不改旁观口径（桥只读 `inbox` 绝不 `check`）、不动群聊无工具、不新增常驻进程与重依赖；
- 不实现 Orca 侧上游改动（CLI 报错文案、`--cursor` 语义、worker-list 参数——以宿主包装与模板层补救）；
- 本 BRD 不含任何实现——9 条全部待筛选批准后才逐条立项。

## 8. 状态与手续注记

- **2026-12-24 实现落地**：A1–A3、B1–B4、C1–C2 全量（D0–D9 默认取向见 §6）；README 索引行已补，状态行已更新；行为契约见 AGENTS.md「通道·Orca 编排桥」BRD-044 节。
- §1「复盘记录」列为用户口径（未逐项复现），「结构核实」列与 §3 各条现状锚点经仓库代码核实（核实日期 2026-12-24，develop 分支）。
- 编号核实：落盘时 `docs/brd/` 现存最大编号 043（未跟踪文件），本篇顺延 **044**，无冲突；命名沿用 `NNN-kebab-case.md` 惯例。
- B1 交付含 skill 整包指纹重钉步骤：新增 `scripts/orca-status` sibling 改变整包指纹——已固化环境需 `/skill solidify orca <hash> --refresh` 重钉后 `run_adopted_skill args=["status"]` 免审批可用（BRD-042 既有恢复路径）。
