# BRD-043：Orca 实战复盘改进（韧性自愈 / 派发效率 / 审批体验 / 状态一致性 / 反思闭环）

| 项 | 内容 |
|---|---|
| 项目 | MiniPiBot |
| 状态 | **已实现 2026-12-24**（R1–R9 全量；§6 待决 D0–D9 按文档推荐取向/保守 fail-closed 默认落地，实现记录见 AGENTS.md「通道·Orca 编排桥」BRD-043 节） |
| 日期 | 2026-12-24（整理）；素材来源为同日一次 Orca 编排实战的复盘 |
| 来源 | 用户复盘原始素材 9 条（A 韧性自愈 / B 派发效率 / C 审批体验 / D 状态一致性 / E 反思闭环五组）；实战锚点：orca 断链 30 分钟、worker-start 试错 3 次、单会话 20+ 审批卡、任务状态短暂不一致（用户问「为什么记忆中还在进行中」）、反思自动采集判「无素材」（实际 5 条硬经验为手动补录） |
| 目标用户 | 管理员企微单聊（经 orca skill / orca_exec 委派 Orca 任务的用户）；部分条目惠及全部审批模式会话（C5/R5） |
| 需求一句话 | 用一次实战暴露的五类接缝摩擦（通道单点、派发试错、逐卡审批、状态时效、采集盲区）换一批结构改进：让 orca 通道断了能自愈或给出精确修复指引、派发前先校验先评估、计划内变更一次批准、任务状态永远可查且近实时、会话里的硬经验不再靠手补。 |
| 架构边界 | 改动集中在：宿主 orca 集成层（`src/ops/orca-bridge.ts` / `orca-tracker.ts` / `orca-status.ts`、`tools/orca-cli.ts`）、审批链既有原语的接线扩展（`src/chat/approval-envelope.ts`、`tools/risk.ts`、`tools/script-shell.ts`）、采集脚本（`scripts/reflect-digest.sh`）。**不动**：旁观口径（只读 `inbox`，绝不 `check`）、敏感/硬拒先行不可经审批放行、群聊无工具、装配不变量、不新增常驻进程（R7 的自适应轮询仍是单 timer 变频） |
| 关联 | BRD-037（编排桥 + orca_exec 根治层）、BRD-038（任务跟踪与终态结算）、BRD-039（/code 与 orca 分流、`/orca` 只读命令）、BRD-041（澄清卡送达与派发预检）、BRD-014 R4（计划信封——R6 的直接底座）、BRD-031 R2（reviewer allow 恒推断——R5 的根因之一）、BRD-042（审批摩擦治理——R5/R6 同族）、BRD-017（session index——R9 的数据底座）、BRD-012（反思闭环 / lessons.md）、BRD-027/029（一次性无工具 LLM 先例——R4 的实现范式） |

---

## 1. 背景：2026-12-24 实战复盘（五类锚点）

一次 Orca 编排实战（多任务派发 + 跟进 + 结算全程）暴露五类接缝摩擦。下表「复盘记录」列为用户口径（未逐项在本仓库复现），「结构核实」列为对照仓库代码确认的机制性根因（本 BRD 整理时核实，锚点见 §3 各条）：

| # | 复盘记录（用户口径） | 结构核实（代码层） |
|---|---|---|
| X1 | **orca 断链 30 分钟**：宿主 orca_exec 依赖的 `/usr/local/bin/orca-ide` 链接死掉，通道全断，只能用户手动 sudo 修 | 宿主 CLI 解析是单路径（`config.orca.bin` 缺省 PATH 名，`spawnSpec` 一步解析）；ENOENT 文案「未找到 orca CLI」命中桥的静默判定 `isQuietError`——静默全断且无修复指引。对照：skill 脚本（orca-tasks）反而已实现三路解析回退 |
| X2 | **worker-start 试错 3 次**：`--agent` 别名错误时报错只说「未配置」，不含合法清单 | 可用别名本可只读直查（`agent list` 在 orca_exec 只读白名单内），但派发失败发生在审批执行之后——预校验层缺失 |
| X3 | **单会话 20+ 审批卡**：连 `cat` 一个 json 做诊断都要出卡 | argv 形态有确定性只读免审（`matchesReadOnly`），脚本形态没有；reviewer 的 allow 恒为推断（BRD-031 R2 起「指认不出依据就 ask」），疑难只读形态落到人工卡是设计内行为——缺一条确定性只读通道 |
| X4 | **状态短暂不一致**：用户问「为什么记忆中还在进行中」，实际 worker 已交报告 | 三层数据源时效不一致：模型会话记忆（最陈旧，compact 后更甚）／桥跟踪表（≤1 拍轮询延迟）／`/orca tasks` 实时查 CLI；模型答状态无结构强制其先查快照 |
| X5 | **反思采集漏素材**：当日自动采集判「无素材」，实际会话里 5 条硬经验全靠手动补进 lessons.md | `reflect-digest.sh` 素材源五类（日志错误/进化账本/git/记忆与提案/摩擦信号）均不含会话 transcript——会话经验是采集盲区 |

共同教训：这五类都不是单点 bug，而是「or 通道成为日常工作主力后，其韧性、效率与状态可信度没有跟上」的结构性缺口。用户给出的优先级判断（原话）：**「1、2、8（韧性和状态可信度是底线）＞ 4、6（效率）＞ 其余」**。

## 2. 需求总表

| 编号 | 组 | 主题 | 一句话概述 | 建议优先级（用户口径） |
|---|---|---|---|---|
| R1 | A 韧性自愈 | orca 通道自检与路径回退 | CLI 二进制多路径探测回退 + doctor/启动自检给出精确修复指引 + 静默态可观测 | **P0（第一梯队）** |
| R2 | A 韧性自愈 | 僵死 worker 一键清理 | 复合命令：检测 failed+活 PTY → abandon/stop/close → 复验，一张卡一步到位 | **P0（第一梯队）** |
| R3 | B 派发效率 | 派发前置校验 | `--agent` 等参数在出卡前预校验，错误时附可用清单 | P2（第三梯队） |
| R4 | B 派发效率 | 轻量预评估通道 | 大任务先用轻量评估判可行性，不可行不烧完整 worker 周期 | **P1（第二梯队）** |
| R5 | C 审批体验 | 只读诊断快速通道 | 声明式只读脚本确定性自动放行开关（0 卡） | P2（第三梯队） |
| R6 | C 审批体验 | orca 变更计划信封 | 类比 propose_plan：一次批准覆盖计划内的多次派发 | **P1（第二梯队）** |
| R7 | D 状态一致性 | 结算窗口期消除 | 读时对账 + 在途自适应加频（+可选时效标注），消灭 ≤1 拍「假在途」 | P2（第三梯队；①读时对账建议随 R8 同批，见 §5） |
| R8 | D 状态一致性 | 跨会话任务快照 | 任务状态不依赖会话记忆：近实时快照面板 + 模型「状态先查」结构纪律 | **P0（第一梯队）** |
| R9 | E 反思闭环 | 采集纳入会话经验源 | reflect-digest 增当日会话 transcript 摘要素材源 | P2（第三梯队） |

## 3. 分组详述

> 每条按「现状痛点（含代码核实锚点）→ 引入后预期行为 → 涉及模块 → 验收标准」澄清。涉及模块均经仓库代码核实；标注「Orca 侧」的部分在 orca-ide CLI/上游，MiniPiBot 只能以包装与引导层补救。

### A 韧性自愈（本次断链 30 分钟的教训）

#### R1 orca 通道自检与路径回退（P0）

- **现状痛点**：
  - 二进制解析单一路径：`src/config/config.ts`（`orca.bin` 缺省 `orca-ide`，PATH 名或绝对路径）→ `src/ops/orca-bridge.ts` `runOrcaCli` 经 `spawnSpec(opts.bin, args)` 一步解析；bin 指向的路径死链（ENOENT）或不可执行即全断。沙箱拓扑本就依赖 `/usr/local/bin` 全局链接（`skills/orca/references/sandbox-setup.md` 配置清单第 3 条，root 权限建立）——链接死掉后修复要 sudo，用户手动介入（X1 的 30 分钟断链）。
  - 断链不可观测：ENOENT 文案「未找到 orca CLI（…）」命中 `isQuietError`，桥进入静默态**只记一次 info 日志**就长期沉默；`/orca status` 显示「静默（Orca 不可达）」但不区分「CLI 缺失/死链」与「serve 未运行」，无修复指引；doctor 无任何 orca 体检项（已核实 `src/cli/commands/doctor.ts` 无 orca 内容）；orca_exec 工具侧的错误增强提示（`staleHandleHint`）也不覆盖 ENOENT。
  - 反差：skill 侧脚本 `skills/orca/scripts/orca-tasks` 已实现「`ORCA_BIN`/`ORCA_IDE_BIN` env → PATH 双名（orca/orca-ide）→ 常见安装位置」三路解析（SKILL.md「任务查询」节）——宿主反而没有。
- **预期行为**：
  1. **多路径探测回退**：`runOrcaCli` 的二进制解析升级为候选序列——显式 `orca.bin`（绝对路径或 PATH 名）→ PATH 双名 `orca`/`orca-ide`（CLI 已改名 orca，旧名仍受支持）→ 常见安装位置探测；候选死链（ENOENT/EACCES）逐个跳过，全部失败才报错。解析结果可短缓存（同一进程内），避免每次调用重复探测。
  2. **自检与精确指引**：doctor 增 orca 体检组（CLI 存在且可执行、`--version` 可跑、数据根可写、serve 可达——后两项沿用既有静默判定口径）；`/orca status` 静默态细化为原因分类（CLI 缺失/死链 vs 运行时不可达 vs 数据根异常），每类附对照 `sandbox-setup.md` 清单的可照抄修复命令。
  3. **（可选）静默告警**：桥进入 CLI 缺失类静默（区别于 serve 未启动的常态静默）持续超阈值（如 10 分钟）时推一次企微告警卡，恢复后自动停——防「静默全断 30 分钟无人知」重演。
- **涉及模块**：`src/ops/orca-bridge.ts`（runOrcaCli 解析重构 / isQuietError 分类）、`src/ops/orca-status.ts`（status 细化）、`src/cli/commands/doctor.ts`（新体检组）、`src/config/config.ts`（可选：候选路径配置键）。Orca 侧无改动。
- **验收标准**：
  - bin 指向死链时自动回退候选路径成功执行 `status`（单测注入伪 spawn 序列覆盖）；
  - 全部候选失败时 `/orca status` 与 `minipibot doctor` 输出含候选探测结果清单与可照抄修复命令；
  - 静默原因分类正确（CLI 缺失 ≠ serve 未运行）；
  - e2e：解析回退不改变既有只读/变更命令分流语义。
- **待决**：告警卡要不要（防噪 vs 可观测）；候选清单是否进 config。

#### R2 僵死 worker 一键清理（P0）

- **现状痛点**：清理一个僵死 worker 需要三连变更命令——`orchestration worker-abandon` → `worker-stop` → `terminal close`（复盘口径：今天三连才清干净）。三条都是变更类，各出一张审批卡逐张人工批；顺序错了还要返工。宿主已具备全部原料：子命令清单含 `worker-abandon/worker-stop/worker-release/worker-keep-open`（`tools/orca-cli.ts` `ORCHESTRATION_SUBS`）；僵尸兜底卡（`orca-tracker.ts` `renderZombieCard`）已给「worker-stop --dispatch …（需审批）」指引但不代跑。
- **预期行为**：复合清理宏宿主化——一个入口按序执行并逐步回执：
  1. 检测：`worker-show` 确认目标处于失败/僵死态（**非 failed/异常态拒绝执行，防误杀在途任务**）+ `terminal show` 确认关联 PTY 仍活；
  2. 清理：`worker-abandon` →（仍活则）`worker-stop` →（PTY 残留则）`terminal close`；
  3. 复验：`worker-list` 无该行 + `terminal list` 无空壳，输出终态回执。
  全程**一张审批卡**（宏卡展示将执行的完整命令序列与目标 dispatchId）；任一步失败停在安全态，回执明示已执行/未执行清单与手工续清命令。敏感/硬拒先行不变。
- **涉及模块**：`tools/orca-cli.ts`（宏识别与编排）、审批链（单卡多步复合=新卡形态，需对齐 BRD-001/014 语义与审计）、（可选）`src/chat/commands.ts` `/orca cleanup <dispatch>` 宿主直答入口。编排语义在 Orca 侧（abandon/stop/close 的确切次序以 CLI 实测为准，实现前先用 `--help` 探查定序）。
- **验收标准**：单测覆盖 failed+活 PTY 场景一张卡三步+复验；running 态拒绝；卡文案含完整序列；中途失败的回执含已执行清单；审计留痕（宏展开为逐条命令审计）。
- **待决**：入口形态（orca_exec 宏 vs `/orca` 子命令 vs 双入口）；僵死判据（仅状态 failed？还是 failed + PTY 活 + 无输出时长复合）。

### B 派发效率（worker-start 试错 3 次）

#### R3 派发前置校验（P2）

- **现状痛点**：`worker-start --agent <别名>` 别名错误时 CLI 报错只说「未配置」，不含合法清单（Orca CLI 行为，X2 的三次试错根因）。可用别名本可只读直查：`agent list` 在 orca_exec 只读白名单内（`tools/orca-cli.ts` `READONLY`）。**澄清**：用户原文「account list」——经核实 `account` 组是登录账户域（SKILL.md 域 1），agent 别名清单的正确入口是 `agent list`（`agent installed`/`agent models` 同组），按后者口径整理。痛点本质：错误在**审批执行后**才暴露，浪费一张卡 + 一次完整派发轮。
- **预期行为**：
  1. **出卡前预校验**：orca_exec 提交 `worker-start`（及 `agent launch` 类）审批卡之前，先只读查 `agent list --json` 比对 `--agent` 值；不匹配直接返回错误并列出全部可用别名（零卡零副作用）；
  2. **错误增强**：变更执行返回的 stderr 命中「未配置/unknown agent」类字样时，宿主自动补查 `agent list` 把合法清单附进错误回执（覆盖预校验漏网的路径，如 Orca 侧配置刚变）；
  3. 预校验自身失败 **fail-open**（查询超时/不可达不阻塞派发，维持现状报错链），结果可短缓存（如同会话 60s）避免每次派发多一跳。
  - 可选扩展：`--model`/`--effort` 同法预校验（数据源 `agent models --agent <别名>`，SKILL.md「模型与档位」节已有先查后传纪律——结构化收进宿主）。
- **涉及模块**：`tools/orca-cli.ts`（预校验 + staleHandleHint 同址的错误增强）、数据源为 Orca 侧只读命令（宿主零新增权限面）。
- **验收标准**：错误别名在出卡前被拦且回执含合法清单；正确别名零额外出卡；fail-open 路径有测试；缓存有界不泄漏。
- **待决**：是否连 model/effort 一起校验；缓存 TTL。

#### R4 轻量预评估通道（P1）

- **现状痛点**：一次 jsonl 解析类任务派了完整 worker（独立 worktree + 全周期审批/启动/跟进/结算），结论「不可行、零改动」——完整周期全部烧在否定性结论上。这不是路由选错通道（BRD-039 分流已解决「选哪个通道」），而是「这个任务值不值得派」没有前置判定。
- **预期行为**：大任务派发前加一道**轻量可行性预评估**：宿主用一次性无工具 LLM 会话（复用 BRD-027 编码经验 / BRD-029 任务复盘已验证的 one-shot 无工具范式：inMemory 即用即弃、不占聊天轮、不进主 transcript、成本有界）快速判定「可行 / 不可行（附理由）/ 建议拆分或换通道」，不可行直接把结论回给用户，不派 worker、不出卡；可行或评估不确定才走完整派发。评估输入=任务文本 + 最小上下文（如目标文件树/关键文件存在性，可复用只读探查），输出带理由与置信口径。
- **涉及模块**：新 preflight 模块或挂在 `src/chat/coding-agent.ts` 委派入口（一次性 LLM 会话装配，参照 coding-experience.ts 的提取会话形态）；`tools/orca-cli.ts`（可选：预评估不通过时 worker-start 出卡前拦截提示）。Orca 侧无改动。
- **验收标准**：不可行任务 0 审批卡 0 worker 即得结论+理由；预评估失败 fail-open 走现状派发；单次评估有界（无工具、限长、单模型调用）；评估结论进审计/日志可回溯。
- **待决**：触发策略（默认开 vs 仅长任务 vs 模型自判 vs 用户显式要求）；预评估用哪个模型（复用主模型 vs 新角色键，计费考量）；「不可行」的拦截面（直接拦 vs 提示后仍可强派）。
- **注**：与 BRD-039 三分流互补不重叠——分流管通道选择，预评估管派发必要性。

### C 审批体验（本会话 20+ 张卡）

#### R5 只读诊断快速通道（P2）

- **现状痛点**：审批模式下 `cat xxx.json` 这类纯只读诊断走 `run_shell_script` 仍出卡（X3）。机制核实：argv 形态命令有确定性只读免审（`tools/bash.ts` `matchesReadOnly` 三层清单），**脚本形态没有**——`classifyScript` 只做敏感/硬拒分类；后续 reviewer 的 allow 恒为推断（BRD-031 R2：指认不出依据就 ask），疑难只读形态落人工卡是设计内行为。也就是说「cat 出卡」不是 bug，是脚本形态缺一条确定性只读通道。同时 `tools/risk.ts` 已有完整的结构化分段与副作用判定原语（`parseCommandSegments` / `assessRisk` / `hasStructuredSideEffect`，BRD-014 R5 建成，目前服务于信封与影响预览）——**未被用于脚本免审**。
- **预期行为**：新增「声明式只读脚本自动放行」开关（config 热键，**默认关**）：开启后 `run_shell_script` 提交的脚本先过确定性只读判定——经 `parseCommandSegments` 分段，**每一段**命令族都在只读清单（与 `matchesReadOnly` 同源同口径扩展）且无写重定向、无副作用结构（`hasStructuredSideEffect` = false）、无门禁载体写（`scriptTouchesGateCarrier` 读不受限但写仍单独拒）→ 确定性放行（0 卡），审计记 readonly-autoallow 判据；任何一段不满足 → 维持现状完整链（reviewer → 人工卡）。敏感/硬拒先行完全不变。
- **涉及模块**：`tools/risk.ts`（只读段判定复用/小扩展）、`tools/script-shell.ts`（判定接入点）、`src/chat/approval*.ts`（链上插入确定性只读层，位置在白名单/只读层之后、reviewer 之前）、config schema + doctor 披露。
- **验收标准**：`cat a.json | jq .` 类脚本开开关后 0 卡执行且审计可见；`cat a > b`、`cat a; rm b`、`cat a | tee b` 不放行仍走原链；开关关闭时行为与现状逐字节一致；红先测试锚定本次「cat 出卡」实例（AGENTS.md 开发守卫规范）。
- **待决**：默认关 vs 默认开（建议关，热键放开）；只读命令族扩展口径——**python/解释器源码静态判读不可靠，建议首期仅覆盖 shell 段命令族**（python 只读需求走固化通道 run_adopted_skill，BRD-042 已建成）；与 BRD-014 R7 规则学习的边界（确定性层命中优先，不走规则学习）。

#### R6 orca 变更计划信封（P1）

- **现状痛点**：orca_exec 变更类每条命令一张卡（worker-start / gate-resolve / reply / terminal send…）；一个计划（如「跑三个诊断 worker + 汇总」）= 3+ 张卡逐张批（X3 的 orca 侧份额）。宿主已有成熟的计划信封机制——`src/chat/approval-envelope.ts`（BRD-014 R4）：命令族 + 路径前缀 + 工作区 + TTL（默认 30 分钟）+ `/stop` 立即作废 + 每次命中审计计数 + 删除/网络类永不入信封——**但只覆盖 bash 命令链，orca_exec 的审批回调不经过它**。
- **预期行为**：propose_plan 机制扩展到 orca 派发：模型（或用户）先提交计划（目标 + 预期派发序列，如 N 个 worker-start + 若干 reply/gate-resolve）→ **一张计划卡** → 批准后注册 orca 信封（族 = `orchestration worker-start` / `reply` / `gate-resolve` 等声明族；范围 = 绑定 run 或本次派发集；TTL 对齐任务周期或沿用 30 分钟）→ 窗口内命中族的 orca_exec 变更自动放行（宿主执行 + 审计 + 计数），信封语义完全对齐 BRD-014 R4 安全不变量：宿主规范化匹配、不信任模型自述、`/stop` / `/deny plan` 立即作废、`/status` 可见。**高危族刻意排除**（terminal send / computer / file write / deny），敏感/硬拒先行不变。
- **涉及模块**：`src/chat/approval-envelope.ts`（扩展 orca 族语义或新建并轨实现，避免破坏 bash 信封不变量）、`tools/orca-cli.ts`（变更路径审批提交前先查信封）、审批卡渲染（计划卡形态：目标 + 派发序列 + 范围 + TTL）。
- **验收标准**：三连派发场景 1 张计划卡 + 0 张逐条卡；信封外命令（terminal send）仍逐条出卡；`/stop` 作废即时生效；审计含 envelopeHits；e2e 装配级断言（工具可见性 + 卡形态，AGENTS.md 集成判断方法）。
- **待决**：信封范围键（run 绑定 vs dispatch 集 vs spec 哈希）；可入族清单（worker-start/reply/gate-resolve 建议入选，deny/computer 排除）；TTL 默认值（长任务可能超 30 分钟，是否按跟踪表在途自动续期）。

### D 状态一致性（用户曾问「为什么记忆中还在进行中」）

#### R7 结算窗口期消除（P2；①子项建议随 R8 同批）

- **现状痛点**：worker 实际完成 → `worker_done` 邮件进编排邮箱 → 桥**下一拍** inbox 轮询（默认 60s，`orca.bridgePollMs`）才见邮件、结算跟踪表、推结算卡——期间 `/orca status`、`/code status` 聚合区块、跟踪表全部显示「在途」（假在途 ≤1 拍，X4 的「约 1 分钟」口径）。机制核实：BRD-041 R4 的加频核查（+10s/+30s）只覆盖派发后 40 秒窗口，长任务的完成时刻不在窗内；差分通道（worker-list 状态翻转）还刻意延迟 2 拍结算（`PENDING_SETTLE_TICKS`）给邮箱全卡让路——设计合理但叠加放大了窗口。另一实证：`/orca tasks` 走 orca-tasks 脚本直查 CLI 是实时的，与跟踪表（≤1 拍延迟）在窗口内互相矛盾——两源不一致让「短暂不一致」可见。
- **预期行为**（三层可组合，①为最小集）：
  1. **读时对账**：`/orca status`、`/orca tasks`、`renderOrcaTrackedSection`（/code status 聚合区块）等用户可读入口在读取跟踪表前触发桥 `tickNow()`（去抖：距上次轮询 >5s 才触发；`inFlight` 重入保护已有）——用户看到的永远是近实时状态，把「假在途窗口」从 ≤60s 压到秒级；
  2. **在途自适应加频**：跟踪表非空时 inbox 轮询降为短档（如 15s，新配置 `orca.bridgeActivePollMs`，范围钳位），跟踪清空自动回 60s——在途期正是用户盯着要结果的时期，空闲期不增负载；
  3. **（可选）时效标注**：跟踪行与心跳卡附「数据截至 <lastPollOkAt/lastEventAt>」——「在途」主张自带时效戳，即使 ①② 都未生效也不误导。
- **涉及模块**：`src/ops/orca-bridge.ts`（tickNow 接线/自适应间隔）、`src/ops/orca-status.ts`（读时触发点）、`src/ops/serve.ts`（桥句柄传递给命令层，若尚未暴露）、`src/config/config.ts`（activePollMs 键）。
- **验收标准**：注入 worker_done 后一拍内结算的既有行为不回归（BRD-038 用例全绿）；结算窗口内 `/orca status` 经读时对账后不再显示假在途（测试用伪时钟构造窗口）；在途期轮询频率提升且清空后回落；①②任一关闭时其余层独立成立。
- **待决**：读时对账触发面（只 /orca 家族 vs 含模型侧 orca_exec 只读查询）；activePollMs 默认值与下限；③要不要。

#### R8 跨会话任务快照（P0）

- **现状痛点**：长任务状态三层数据源时效不一致（X4）：①模型会话记忆最陈旧——用户问「任务怎么样了」，模型可能按 transcript/compact 摘要答「进行中」而实际已完成（用户实发「为什么记忆中还在进行中」）；②桥跟踪表 ≤1 拍延迟（R7）；③`/orca tasks` 实时但只在用户主动查时准。**已有底座**：`/orca status|tasks|help` 宿主直答命令（BRD-039 R3，`src/chat/commands.ts` orcaCommand + `src/ops/orca-status.ts`）、`/code status` 聚合区块（`renderOrcaTrackedSection`）、结算卡推送。缺口在两处：模型侧回答任务状态**无结构强制其先查**（纯靠提示自觉）；快照不含数据时效，答了也不敢信。
- **预期行为**：
  1. **快照面板**：`/orca status`（及 /code status 聚合区块）升级为任务快照——每行含 dispatchId / 标题 / 状态 / 已运行时长 / **数据截至时刻**（依赖 R7① 读时对账保证近实时；R7 未实现时至少标注时效）；
  2. **「状态先查」结构纪律**：orca_exec promptGuidelines 与相关 system prompt 注入硬规则——回答任何 orca 任务状态问题前必须先查（`/orca status`、orca_exec worker-list/task-list 二选一），**禁止凭会话记忆作答**；规则进 e2e 装配级断言钉死（AGENTS.md 集成判断方法：提示层规则必须装配级断言）；
  3. **结算回执覆盖陈旧叙述**：结算时（邮箱全卡或差分简卡路径）向发起会话回注一条含终态与 dispatchId 的 note（复用 BRD-041 R5 `onCardPushed` 的 router.note 通道）——compact 摘要里的「进行中」叙述被显式最新事实覆盖。
- **涉及模块**：`src/ops/orca-status.ts`（面板渲染）、`tools/orca-cli.ts`（promptGuidelines）、`src/ops/orca-bridge.ts`（结算回注接线）、`test/e2e*`（装配断言）。
- **验收标准**：e2e 断言 promptGuidelines/system prompt 含「状态先查」规则原文；`/orca status` 每行含数据截至时刻；结算回注 note 含终态与 dispatchId（单测）；实战口径——会话中问「还在进行中吗」，模型先查后答。
- **待决**：回注形态（note 够 vs 需要更强的新鲜度提示）；是否给用户侧独立「快照卡」形态（当前 /orca status 文本面板够用与否）。

### E 反思闭环

#### R9 采集脚本纳入会话经验源（P2）

- **现状痛点**：`scripts/reflect-digest.sh`（BRD-012 闭环第 1 步 + BRD-042 R6 摩擦回流）素材源五类：日志错误聚合、进化账本、git 状态异常、记忆/SOUL 变更与 skill 提案、摩擦信号（`[script]` 契约日志）——**均不含会话 transcript**（已逐节核实脚本）。实战会话里沉淀的硬经验（本次 5 条，用户手动补录 lessons.md）对自动采集完全不可见：当日判「无素材」（X5）。数据底座已在：会话正本 `<stateDir>/sessions/<sanitizeId(chatKey)>/*.jsonl` 持久化（BRD-011/017），`index.json` 承载 turns/tokens 派生索引（BRD-017），定位当日活跃会话成本低。
- **预期行为**：reflect-digest.sh 增第 6 类素材源「当日会话活动摘要」：
  - 扫描 `sessions/*/index.json`（或 transcript mtime）定位 $DATE 当日活跃会话；产出**有界、脱敏**的摘要 bullet 进 MATERIAL（会话 key 脱敏形态、轮数、当日活跃度）；有正文摘要能力时（可选增强）附带尾部 N 轮的模型结论/纠错关键词抽取。
  - 契约不变：零 LLM、只读、幂等（同日重跑不重复）、无会话活动零噪声（不产出空节）、脚本恒退 0。
  - 可选根治层（超出 shell 能力，需动 TS）：宿主在轮次结算时把「硬经验形态」事件（纠错 `/correct`、失败复盘、审批 deny 后改道）打点进固定契约日志（类比 BRD-042 R6 的 `[script]` 埋点），digest 按契约回流——确定性优于全文摘要，但要动代码，建议独立期次。
- **涉及模块**：`scripts/reflect-digest.sh`（新素材节）；可选 `src/chat/`（轮次打点埋点）；`reflect-brd-new.sh` 与 BRD-036（digest 通知）不动。
- **验收标准**：有当日活跃会话时 lessons.md 当日节出现会话摘要 bullet；无活动日不产出；幂等重跑不重复；摘要行脱敏（chatKey/userid/消息原文不入 lessons）；素材量有界（每会话 ≤N 行）。
- **待决**：摘要深度（仅活动计数 vs 尾部轮结论抽取——后者需谨慎，避免把未沉淀的碎念当经验）；是否上宿主埋点契约（动 TS 代码，独立期次）。

## 4. 非目标

- 不改旁观口径：桥仍只读 `orchestration inbox`，绝不 `check`（BRD-037 不变量）；
- 不动敏感/硬拒先行与「不可经审批放行」语义（R2/R5/R6 均为通道层改进，红线不动）；
- 不给群聊开放任何 orca/审批面；不新增常驻进程与重依赖（R7 自适应轮询是既有单 timer 变频）；
- 不实现 Orca 侧上游改动（R3 的报错文案、R2 的子命令语义以宿主包装与引导层补救为准）；
- 本 BRD 不含任何实现——9 条全部待筛选批准后才逐条立项。

## 5. 优先级与建议排期

优先级遵用户原话：**1、2、8（韧性和状态可信度是底线）＞ 4、6（效率）＞ 其余**。

| 批次 | 条目 | 理由与依赖 |
|---|---|---|
| 一（P0 底线） | R1 通道自检回退、R2 僵死一键清理、R8 跨会话任务快照 | 断链自愈与状态可信度是日常主力通道的底线。**建议 R7①（读时对账）随 R8 同批**：它是「可信快照」的技术前提（用户把 7 排在「其余」，但 7① 是 8 的使能子项，单独拆出会迫使 8 先带时效标注降级交付——是否同批由用户拍板，见 §6 D7） |
| 二（P1 效率） | R4 轻量预评估、R6 变更计划信封 | 减少无效完整周期与逐卡审批；R6 直接复用 approval-envelope 成熟机制 |
| 三（P2 体验） | R3 派发前置校验、R5 只读快速通道、R7②③（自适应加频/时效标注）、R9 采集经验源 | 独立小件，各自可单独立项；R5 涉及安全姿态需单独评审 |

每条独立验收（§3 各条验收标准）；全部实现类条目按 AGENTS.md 开发守卫规范要求锚定真实错误的红先测试。

## 6. 待决问题（实现期所选默认——2026-12-24 落地记录）

> 以下为实现时逐条选取的默认取向（有文档推荐按推荐，无推荐按最小改动 fail-closed 保守默认）；后续用户拍板可直接翻转对应配置键/期次。

| # | 决策点 | 所选默认与理由 |
|---|---|---|
| D0 | 9 条筛选 | **R1–R9 全量实现**（任务要求 9 条全做，按 §5 批次顺序推进） |
| D1 | R1 静默告警卡 | **不实现（不要）**——按文档第一选项反面（防噪）取向：CLI 缺失类静默已可观测（quietReason 分类 + /orca status 文案 + doctor orca 组）；告警卡留待用户显式要求再加（独立小改动） |
| D2 | R2 入口形态与僵死判据 | **`/orca cleanup <dispatch>` 宿主命令入口**（单入口最小改动；orca_exec 宏形态可后续按需补）；判据 = **仅 failed/异常终态**（fail-closed：状态未知/解析失败拒绝清理；PTY 活性在执行序列内按 worker-list 残留句柄判定，缺省跳过 close 而非误关） |
| D3 | R3 校验范围 | **仅 `--agent` 预校验 + stderr 错误增强**（文档「预期行为 1+2」）；`--model`/`--effort` 校验留作可选扩展未实现（数据源 agent models 需按 agent 分组查询，首期不做——最小改动） |
| D4 | R4 触发策略与模型 | **缺省关**（`orca.preflight`，保守默认——触发策略由运营者拍板开启）；模型 = **复用主模型**（不新增角色键，计费与主通道一致；一次性无工具调用成本有界） |
| D5 | R5 默认姿态与只读族口径 | **默认关**（文档建议取向；`approval.readonlyAuto` 热键）；**排除 python 段**（文档建议——解释器源码静态判读不可靠；python 只读需求走固化通道 run_adopted_skill）；只读清单与 matchesReadOnly 同源（jq 纯过滤已扩展入清单） |
| D6 | R6 信封范围键与可入族 | **族白名单（chatKey 级）**——最小改动（run 绑定/spec 哈希需桥侧数据耦合）；**可入族 = worker-start/reply/gate-resolve**（文档建议）；**deny/computer/terminal send/worker-stop/worker-abandon 恒排除**（ORCA_ENVELOPE_FAMILIES 结构性保证）；TTL = 30min 对齐 bash 信封，**不做在途自动续期**（保守；长任务重新提交计划覆盖） |
| D7 | R7① 是否随 R8 同批 | **同批实现**（文档建议——快照可信的技术前提；R7①②③ 全做） |
| D8 | R8 回注形态 | **note 注入**（router.note 通道，复用 BRD-041 R5 onCardPushed 同款形态——最小改动；更强新鲜度机制待实跑反馈再议） |
| D9 | R9 摘要深度与埋点期次 | **仅活动计数**（会话数/轮数/tokens，脱敏 key——最小改动）；尾部轮结论抽取未启用（文档顾虑「避免把未沉淀的碎念当经验」）；**宿主埋点契约留独立期次**（需动 TS，文档建议） |

## 7. 状态与手续注记

- **2026-12-24 实现落地**：R1–R9 全量（D0–D9 默认取向见 §6）；README 索引行已补，状态行已更新；行为契约见 AGENTS.md「通道·Orca 编排桥」BRD-043 节。
- §1「复盘记录」列为用户口径（未逐项复现），「结构核实」列与 §3 各条现状锚点经仓库代码核实（核实日期 2026-12-24，develop 分支）。
