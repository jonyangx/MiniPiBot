# BRD-050：审批协议收口与语义化反馈（四通道确认统一 / 带意见打回 / 脚本风险与修订 Diff / 任务绑定信封）

| 项 | 内容 |
|---|---|
| 项目 | MiniPiBot |
| 状态 | **草案**（待筛选批准；建议按 P0 止血收口 + P1 语义增强两期排期） |
| 日期 | 2026-12-26 |
| 来源 | Owner 长期维护架构反思（2026-12-26）：检视 BRD-001 至 BRD-049 演进后审批体系的横向协议碎片化、旁路实现缺陷与手机端决策摩擦 |
| 目标用户 | 管理员企微单聊 / 本机终端操作员（审批模式下处理命令、脚本、受管工具、外部编码引擎与 Orca 升级卡的用户） |
| 需求一句话 | 把演进中分裂出的四套确认协议收口回统一的短编号人体工学与 `ApprovalGate` 单点（顺带根治 `/code claude` 旁路确认的两处现存缺陷），支持拒绝时附带修正意见一步改道，并为高频脚本卡补齐风险分级与修订增量 Diff、为跨阶段长任务提供生命周期绑定信封。 |
| 架构边界 | 改动集中在：审批网关与卡片渲染（`src/chat/approval.ts` / `approval-cards.ts` / `approval-envelope.ts`）、Claude 引擎权限门禁接线（`tools/external-coding.ts` / `tools/claude-sdk.ts`）、脚本风险评估（`tools/risk.ts`）、Orca 行动卡宿主快捷入口（`src/chat/commands.ts` / `src/ops/orca-bridge.ts`）。**不动**：敏感/硬拒先行且不可经审批放行、门禁载体写操作强制逐次人工批（BRD-035 R4）、删除与网络外发永不入自动放行、群聊恒无工具、受管工具底层 UUID/HMAC 审计三边界（BRD-008）、不新增常驻进程与重依赖 |
| 关联 | BRD-001/009/014（三级审批、结局续跑、Smart Approve）、BRD-008（受管工具 `kind="managed"` 与 MCP `armed-retry`）、BRD-030（Skill 版本脚本试跑与行级 LCS diff 原语）、BRD-034/035（Claude 引擎 `ask_user` 与 `canUseTool` 权限确认）、BRD-037/041/043（Orca 桥 `pendingAsks` 与派发信封）、BRD-042（审批摩擦治理——其 R3 三账本统一保持独立立项）、BRD-045（可逆 Trash——其方向 2 声明式删除清单保持独立立项）、BRD-051（同批协同增强姐妹篇） |

---

## 1. 背景：代码层结构核实（四通道割裂与两处现存旁路缺陷）

经过 BRD-001 到 BRD-049 的持续建设，各执行域都具备了审批防线，但横向对照现行代码（develop 分支，2026-12-26 核实），管理员在企微手机端面对的是 **4 套不兼容的确认语法**，且旁路造轮子已诱发真实逻辑缺陷：

| # | 问题现象 | 代码层结构核实（精确锚点） | 影响 |
|---|---|---|---|
| G1 | **`/code claude` 权限确认回复 `1`（允许本次）反被判拒绝，且复合 Bash 命令在确认前即被误杀** | ① `tools/external-coding.ts:111-129` `permissionReviewer` 绕开 `ApprovalGate` 借道 `ClarifyService.ask()` 发问答卡（`["允许本次", "拒绝"]`），第 120 行以 `outcome.choice === 0` 判放行；但 `src/chat/clarify.ts:256-298` 中 `0` 恒结算为 `cancel`（`unconfirmed`）、首选项返回 `choice: 1` 且 `isFreeText: false`——**用户按提示回 `1` 恒落入 `deny`（「用户拒绝：允许本次」）**。<br>② `tools/claude-sdk.ts:384-391` `createClaudeSdkCanUseTool` 调用无 shell `execFile` 口径的 `classifyCommand`，凡含 `&&`/`|`/`2>&1`/引号的子 Claude `Bash` 命令在进 `reviewer` 前即命中 `verdict === "reject"` 硬拒。<br>③ 每次权限确认还消耗 `MINIPIBOT_CLARIFY_MAX_PER_RUN`（默认仅 6 次）的业务澄清配额，且不享受信封、规则学习、风险预览与 Trash 保护。 | **现存功能缺陷** + 权限/澄清两域职责混淆 |
| G2 | **受管工具与脚本试跑强制手敲 36 位 UUID** | `src/chat/approval.ts:436, 521-525`：当 `pending.kind === "managed"` 或 `pending.test`（脚本试跑）在场时，裸 `1`/`0`、裸 `/approve`、甚至 `/approve <seq>` 全部拒收（仅返回 `renderManagedQuery` 查询文案），强制要求 `/approve <36位UUID>`；MCP 受管工具（`src/chat/mcp-assembly.ts:25-31`）还采用 `armed-retry`（批准仅武装 HMAC，需等模型重发原调用才执行）。 | 企微手机端复制粘贴长 UUID 极度不便，确认心智与常规 `#seq` 割裂 |
| G3 | **批准 Orca 权限升级会触发「二次审批套娃」** | `src/ops/orca-bridge.ts:321-333`：桥收到 Orca `escalation`/`ask` 推卡后，引导用户在对话中说明意图由模型调 `orca_exec` 执行 `orchestration reply/gate-resolve/deny`；若会话未提前建 `propose_orca_plan` 信封，**「转达用户的批准决定」本身属于 `orca_exec` 变更命令，会再弹出一张 `script` 审批卡**。 | 一次升级需人工确认两次 + 烧一轮主会话 LLM |
| G4 | **`/deny` 只能二元喊停，无法携带修正指令** | `src/chat/approval.ts:483-505`：`handleDeny` 仅解析 `all`、纯数字编号或 UUID，多带任何说明文字即返回用法提示。用户想表达「拒绝：改用 `--dry-run`」时，必须先 `/deny`（触发一次无方向的 `router.resume`），再追发一条消息进忙时队列。 | 浪费一轮空唤醒 LLM 调用，且易与用户追发消息产生时序竞争 |
| G5 | **`kind === "script"` 缺风险分级、缺影响预览、缺修订增量 Diff** | `src/chat/approval.ts:211-227, 256-258`：`assessPendingRisk` 仅在 `kind === "command"` 时调用；`run_shell_script` 与走 `script` 通道的 `orca_exec`（`src/chat/assembly-privileged.ts:314`）无风险徽章与 Trash 可恢复标注。且 `script` 采用同 kind 单槽 `superseded` 替换（`approval.ts:266-274`）——模型只改一行参数重提百行脚本时，卡面不展示差异，用户被迫重读全文。 | 手机端审阅长脚本负担重，易诱发盲批或误顶替（BRD-036 E4 曾实发） |
| G6 | **任务信封固定 30min TTL 与长任务/断点续跑脱节** | `src/chat/approval-envelope.ts:56-62`：bash 与 orca 信封均固定 `DEFAULT_TTL_MS = 30min`（且 `pi_code_agent` 单轮 `finally` 即销毁，`assembly-privileged.ts`）；遇到 `/code resume` 续跑、工作单跨阶段暂停或 >30min 的 Orca run 时，信封中途静默失效退回逐卡打断。 | 长任务后半程重新爆发审批卡 |

---

## 2. 需求总表

| 编号 | 主题 | 一句话概述 | 建议优先级 |
|---|---|---|---|
| R1 | 四通道确认协议收口（含 Claude 旁路双缺陷修复） | ① Claude `canUseTool` 回归 `ApprovalGate.requestAndWait` + 分段分类；② `managed`/试跑卡支持 `#seq`（或短校验码）确认；③ Orca 行动卡增 `/orca allow\|deny\|reply` 宿主快捷直答 | **P0（止血与收口）** |
| R2 | 带意见打回（Steer-on-Deny） | 支持 `/deny [编号\|ID] <修正意见>` 与单待批 `0 <修正意见>`，拒绝理由直达同步 `waiter` 或 `approvalOutcomeNote` 唤醒轮 | **P0（高收益低成本）** |
| R3 | 脚本卡语义风险预览与修订增量 Diff | `tools/risk.ts` 风险分级与 Trash 标注覆盖 `kind === "script"`；新脚本替换旧待批脚本时卡头附行级 LCS 增量 Diff | **P1（审阅减负）** |
| R4 | 任务信封生命周期绑定与命中护栏 | 信封支持可选绑定活跃 `taskId` / Orca `runId` 在途受控续期（总上限 ≤4h + `maxHits` 封顶），终态/`/stop` 即刻作废 | **P1（长任务体验）** |

---

## 3. 需求详述

### R1 四通道确认协议收口（含 Claude 旁路双缺陷修复）（P0）

- **预期行为**：
  1. **`/code claude` 权限门禁回归 `ApprovalGate`**：
     - 拆除 `tools/external-coding.ts:111-129` 借道 `ClarifyService.ask()` 的 `permissionReviewer` 旁路，不再占用 `ClarifyService` 的每轮提问配额（`ask_user` 专职业务需求与设计分歧问答）。
     - 升级 `tools/claude-sdk.ts` `createClaudeSdkCanUseTool`：子 Claude 的 `Bash` 命令具有真 shell 语义（非 `execFile` argv 直跑），改按 **敏感目标/硬拒清单全段先行拒绝（`classifyScript` + `parseCommandSegments` 每段硬拒校验，任何配置不可越）→ 全段命中白名单或确定性只读（`isReadonlyScript` 同源口径）自动放行 → 任务信封/放行规则 `autoAllow` 命中放行 → `ApprovalGate.requestAndWait` 出标准审批卡同步等待**（挂起期间复用 `timeoutPause.suspend/resume`）。
     - 无交互审批通道且 `MINIPIBOT_CLAUDE_GATE=1` 时保持既有 fail-closed `deny` 语义不变；用户在审批卡上拒绝（含 R2 拒绝理由）时将理由原样回传给 Claude `canUseTool` 的 `deny(message)`。
  2. **`kind === "managed"` 与 `requestScriptTrial` 短编号寻址**：
     - **底层不变**：`ManagedInvocation` 的 `callId`、`approvalId`（UUID）、`actionDigest`（HMAC）及三处强制持久审计边界（`src/agent/tool-invocation.ts`）逐字节保持不变。
     - **表层映射**：`ApprovalGate` 为每个入队的 `managed` / 试跑 `pending` 维护会话内 `#seq` → `approvalId` 绑定；防误触保护改用**「显式带编号 `/approve <seq>`（或 `/approve <seq> <4位短码>`，见 D1）」**替代「必须贴 36 位 UUID」——仍继续禁止裸 `1` 与 `/approve all` 批量误放行受管高敏动作，但手机端只需敲 `/approve 3`（或 `/approve 3 a1b2`）即可结算，原 `/approve <UUID>` 100% 兼容保留。
  3. **Orca 行动卡宿主快捷批复（消除二次弹卡套娃）**：
     - 桥推送澄清（`ask`/`question`）与权限升级（`escalation`）卡时，为 `orca-bridge.json` `pendingAsks` 条目分配会话可读短 ID（或取 `msgId` 唯一短前缀 ≥4 位），卡尾提示直接给出宿主快捷语法：`/orca reply <短ID> <答复>`、`/orca allow <短ID> [说明]`、`/orca deny <短ID> [理由]`。
     - 上述三条子命令在单聊管理员门禁内由宿主直答：校验 `pendingAsks` 命中且未结算 → 宿主现读桥活句柄直接调用 `runOrcaCli` 执行对应 `orchestration reply / gate-resolve / deny`（入参先过 `matchesSensitive` / `matchesHardDeny` 先行扫描）→ 记受管审计日志 → 从 `pendingAsks` 标记已处理并向主会话 `router.note` 回注一条结果事实。**全程 0 LLM 消耗、0 二次审批卡**。
- **涉及模块**：`tools/external-coding.ts`、`tools/claude-sdk.ts`、`src/chat/approval.ts`、`src/chat/approval-cards.ts`、`src/ops/orca-bridge.ts`、`src/chat/commands.ts`。
- **验收标准**：
  - **红先锚点 1**：复现 `/code claude` 触发白名单外命令（含 `npm test 2>&1 | tail -n 20` 管道形态）→ 出标准审批卡 → 回复 `1`（单待批）或 `/approve <seq>` 成功放行执行（修复前 `&&`/`|` 被硬拒、简单命令回 `1` 被判拒绝）；
  - **红先锚点 2**：受管工具出卡后回复 `/approve <seq>`（按 D1 定案形态）成功触发 `decideById` 等价审计与执行，裸 `/approve all` 仍跳过受管项，原 `/approve <UUID>` 兼容全绿；
  - Orca `escalation` 卡到达后执行 `/orca allow <短ID>` 一步完成 CLI 调用与回注，不产生第二张 `script` 审批卡；敏感词出现在答复参数中时先行拒绝。

### R2 带意见打回（Steer-on-Deny）（P0）

- **预期行为**：
  1. **语法扩展**：
     - `/deny` 支持尾随自由文本：`/deny <意见>`（单待批时）、`/deny <编号|审批ID> <意见>`、`/deny all <意见>`；
     - 单待批数字快捷回复扩展支持 `0 <意见>`（如 `0 不要加 --force，先跑 dry-run 看看输出`，仅 `0` 后紧跟空白符时匹配，防误拦正常数字开头聊天消息）。
  2. **安全消毒**：意见文本经长度封顶（≤500 字符）与 `redactText` 单源脱敏，作为**纯数据**标记为 `【用户拒绝并附修正要求】`，宿主绝不将其当命令解释执行。
  3. **双路径贯通**：
     - **同步等待路径（`WaitOutcome`）**：`WaitOutcome` 的 `denied` 分支扩展可选 `reason?: string`；编码子会话（`pi_code_agent` / `shell_task` / R1 收口后的 Claude `canUseTool`）在原工具调用内直接收到带用户修正意见的拒绝回执，原地调整下一步调用，**无需销毁重委派**。
     - **异步唤醒路径（`ApprovalOutcomeEvent`）**：`event.denyReason` 拼入 `approvalOutcomeNote`；当附带非空 `reason` 时，即使原默认策略对裸 `denied` 不主动 `resume`（见 D2），也触发一次 `router.resume` 让模型立即按修正意见改提方案，无需用户发第二条消息。
- **涉及模块**：`src/chat/approval.ts`、`src/chat/approval-cards.ts`、`src/ops/serve-approval.ts`、`tools/coding-exec.ts`、`tools/claude-sdk.ts`。
- **验收标准**：
  - 单待批回复 `/deny 改用 --dry-run` 或 `0 改用 --dry-run`：命令不执行，同步等待子会话工具返回值包含 `改用 --dry-run` 并在同一子会话内改提新命令；
  - 异步主会话收到含拒绝理由的 `approvalOutcomeNote` 并自动续跑一轮改道；无理由裸 `/deny` 保持现状行为逐字节一致；
  - 意见中含 token/密钥形态时被 `redactText` 擦除后才落日志与上下文。

### R3 脚本卡语义风险预览与修订增量 Diff（P1）

- **预期行为**：
  1. **脚本级风险与影响摘要**：
     - `assessPendingRisk` 扩展支持 `kind === "script"`：对脚本正文按行/分段复用 `tools/risk.ts` `parseCommandSegments` + `assessRisk` 取最高风险档位（`🟢 低 / 🟡 中 / 🔴 高`），并在本地执行形态下提取可静态识别的删除/覆盖目标路径，复用既有 `trashPreviewDeps` 标注「♻ 界内可恢复 N 天 / 界外不可恢复」。
     - 含动态变量拼接无法静态展开的目标路径诚实标注「含动态路径，请核对脚本正文」（fail-closed 不虚报低风险）。
  2. **脚本替换（`superseded`）增量 Diff 预览**：
     - 当同 `chatKey` 新提交的 `kind === "script"` 替换尚未结算的旧待批脚本（`approval.ts:266-274`）且两者非完全相同时，宿主复用 `src/chat/skill-evolution.ts` 已有的行级 LCS diff 原语计算新旧脚本差异。
     - 若变更行数占比 ≤50% 且 diff ≤20 行，在卡面头部「已替换 `#old`」提示下方内联展示紧凑 `-/+` 差异块（超限则只展示「共变更 +A/-B 行，请审阅下方完整脚本」），完整脚本正文仍在下方完整保留（防「只看 diff 漏审上下文」）。
- **涉及模块**：`src/chat/approval.ts`、`src/chat/approval-cards.ts`、`tools/risk.ts`、`src/chat/skill-evolution.ts`（抽出纯函数 `computeLineDiff` 共用）。
- **验收标准**：
  - 提交含 `rm -rf ./tmp-build` 的脚本卡：卡头显示高风险徽章、影响文件预览及 Trash 可恢复性标注；
  - 模型修改待批脚本中 1 行参数重提：新卡头部清晰展示 `- 旧行 / + 新行` 增量摘要及被替换 `#seq`，下方完整脚本不缺失；首张脚本卡无 diff 块（与现状一致）。

### R4 任务信封生命周期绑定与命中护栏（P1）

- **预期行为**：
  1. **任务/运行级绑定续期**：`ApprovalEnvelopes.register` / `registerOrca` 支持可选关联 `boundTaskId`（`ct-*` 编码任务 ID / 工作单 ID）或 `boundRunId`（Orca `runId`）+ 宿主存活探针 `isTaskActive(id)`：
     - 未绑定时维持 30min 固定 TTL 不变；
     - 绑定任务处于活跃在途态（或 `/code resume`、`/task resume` 显式恢复同一 `taskId` 且工作区 `realpath` 未漂移）时，每次命中或恢复自动将有效期顺延 30min，但受**绝对总寿命上限 `MAX_ENVELOPE_LIFETIME_MS`（缺省 4 小时）**硬封顶。
  2. **命中次数护栏**：新增单信封 `maxHits`（缺省 50 次）：达到上限后信封自动失效并回退逐条审批（附日志与卡尾说明「任务信封已达 50 次自动放行上限」），防止异常循环借信封无限执行副作用命令。
  3. **终态即焚**：绑定任务结算终态（completed/failed/cancelled）、用户执行 `/stop` 或工作区切换时立即作废信封。
- **涉及模块**：`src/chat/approval-envelope.ts`、`src/chat/assembly-privileged.ts`、`src/chat/task-workorder.ts`、`src/ops/serve-approval.ts`。
- **验收标准**：
  - 模拟 45 分钟跨阶段工作单或 `/code resume` 续跑：信封在工作区不变时延续有效，超过 4h 总上限或满 50 次命中后确定性回退逐条出卡；任务完成或 `/stop` 后下一条同族命令立即重新出卡。

---

## 4. 安全红线与关联边界（本 BRD 不动清单）

1. **硬拒与敏感先行绝对不动**：`MINIPIBOT_SENSITIVE_PATTERNS` 与 `MINIPIBOT_SHELL_HARD_DENY` 在所有通道（含 R1 收口后的 Claude `canUseTool` 与 Orca 快捷批复）永远先于信封/规则/人工卡执行，任何审批不可放行。
2. **门禁载体与高危动作逐次人工批不动**：写门禁载体文件（`requiresIndividualForPending`，BRD-035 R4）、删除类与网络外发类命令永不进入 R4 任务信封或规则自动放行。
3. **受管审计持久三边界不动**：R1 的短编号寻址仅作用于会话内入站路由层映射，不削弱 `ManagedInvocation` 的检查点、HMAC `actionDigest` 与三处强制落盘审计；也不把受管工具放进 `/approve all` 批量放行。
4. **独立专项不混入本篇（防范围膨胀）**：
   - **BRD-042 R3（Skill 授权三账本统一）**：涉及 BRD-030 版本库迁移与 Gateway 采纳兼容，保持独立专项立项；
   - **BRD-045 方向 2（worker 声明式批量删除清单）**：待本篇脚本风险预览与 Trash 线上运行稳定后单独立项；
   - **跨通道待人裁决统一收件箱 `/inbox` 与途中 `/steer`**：归入姐妹篇 [BRD-051](051-hitl-task-collaboration.md)。
5. **低资源约束**：全部改动为进程内纯内存映射与按需计算（LCS diff 输入脚本已受 `MAX_SCRIPT_CHARS = 16KB` 封顶），零新增常驻进程、零新增外部 npm 依赖。

---

## 5. 待决决策点（拍板汇总）

| # | 决策点 | 选项与推荐 |
|---|---|---|
| D0 | 分期范围 | **推荐分两期**：一期 P0（R1 + R2，修真缺陷 + 统一确认与打回体验）；二期 P1（R3 + R4，脚本预览 diff + 信封续期） |
| D1 | R1 `managed`/试跑卡的短确认语法 | **选项 A（推荐）**：显式带编号 `/approve <seq>` 即可（禁止裸 `1` 和 `/approve all`，既防手机顺手误触，又免敲 UUID）；<br>**选项 B（更严）**：`/approve <seq> <UUID前4位>`（防编号被新卡顶替后批错对象——其实 `seq` 在会话内单调递增不复用，A 已无撞号风险） |
| D2 | R2 裸 `/deny` vs 带意见 `/deny <reason>` 的自动续跑策略 | **推荐**：裸 `/deny` 保持现状（仅回注 note，按既有 `shouldResumeOnApproval` 策略）；带非空 `<reason>` 时**强制触发一次 `router.resume`**（用户写了修正意见就是明确要求模型立刻重做，不该再等用户多敲一句「继续」） |
| D3 | R1 Claude `canUseTool` 是否复用主会话 `ApprovalEnvelopes` / `ApprovalRules` | **推荐复用**：同一 `chatKey` + 同一 `workspaceRoot` 下管理员已批准的计划信封与放行规则对 `/code claude` 同样生效（删除/网络/门禁载体除外），消除「pi 委派免卡、切 claude 引擎又逐条弹卡」的割裂 |
| D4 | R3 高风险脚本（🔴）的确认门槛 | **推荐**：与高风险命令对齐——排除在一切未来批量操作之外，且拒绝 `session`/`always` 作用域（强制逐次 `once`） |
| D5 | R4 信封总寿命上限与 `maxHits` 缺省值 | **推荐**：总寿命上限 `4h`、单信封 `maxHits = 50`（常量先行，暂不新增 config.json 键避免配置膨胀） |

---

## 6. 验收口径

- **红先回归测试（AGENTS.md 开发守卫规范）**：
  - 针对 G1 构造两个必败于现状的红先用例：① 子 Claude 请求 `npm test 2>&1 | tail -n 5`（现状被 `classifyCommand` 元字符硬拒）；② 子 Claude 请求白名单外命令、用户回复 `1`（现状因 `choice === 0` 被判拒绝）——修复后全绿；
  - 针对 G2/R2/R3/R4 补齐单元与集成测试（短编号结算 `managed`、`/deny 2 改用 --dry-run` 同步/异步双路径透传、脚本修订 LCS diff 边界、信封续期与 `maxHits` 熔断）。
- **装配级 e2e 断言**：断言管理员审批模式会话下 `/orca allow|deny|reply` 宿主命令可达、脚本审批卡含风险与可恢复标注、门禁红线（敏感/硬拒/门禁载体）零回退。
- **全量门禁**：`npm run build`、`npm run build:strict`、`npm run lint`、`npm test` 全绿；冷启动懒加载守卫测试不回退。
