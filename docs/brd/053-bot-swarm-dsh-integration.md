# BRD-053：bot-swarm-dsh 多节点协同接入（出站 Swarm 桥、能力目录统一与审批桥接）

| 项 | 内容 |
|---|---|
| 项目 | MiniPiBot |
| 状态 | 已拍板（2026-12-28：D1–D4 全按推荐；进入 M0 实现） |
| 日期 | 2026-12-28 |
| 来源 | 用户要求（2026-12-28）：「如何与 `/Users/jon/opensource/bot-swarm-dsh` 项目共同迭代进入，让 bot-swarm-dsh 可以协调多个 minipibot 工作。双方还需要哪些特性和改进，包括通讯，安全，数据协议」；「在两个仓库分别构建各自 BRD 需求」 |
| 目标用户 | 运营多个 MiniPiBot 边缘节点（树莓派 / 内网主机），由 `bot-swarm-dsh` 中心网关统一编排、分发任务并汇总成果的管理员 |
| 需求一句话 | 在不引入公网 IP 与重依赖的前提下，为 MiniPiBot 增加**纯出站 `swarm-bridge`**（对接 `bot-swarm-dsh` WSS `/ws`），统一暴露已固化技能能力、执行受限任务、通过企微桥接本地审批并回传结构化进度/证据/用量。 |
| 架构边界 | 新增 `src/ops/swarm-bridge.ts`（默认关闭，复用 `bridge-runtime.ts`）、`config.json` `swarm.*` 键（`tokenEnv` 间接引用）、受限任务执行装配；**升级** `src/gateway/catalog.ts` 对齐 `solidified` 信任源；**不引入** `bot-swarm-dsh` 整包（`undici`/`ws`/`claude-agent-sdk`）为运行时依赖；不动企微通道与装配不变量 |
| 关联 | 姊妹档：`bot-swarm-dsh` `docs/brd/003-minipibot-edge-coordination.md`；本仓 BRD-015（Gateway/多 caller/并发槽）、BRD-037/052（出站桥骨架 `bridge-runtime.ts`）、BRD-042（固化契约与 `packageHash`）、BRD-049（`TaskNotify` / `/tasks` 聚合） |

---

## 1. 背景与现状落差（代码核实）

| # | 落差 | 证据 |
|---|---|---|
| G1 | **缺少出站 Swarm 通道**：Pi 端无公网 IP / 位于 NAT 后，现有 Gateway 仅支持入站 HTTP（A2A/MCP），无 TLS、仅同步 blocking、共享 1 个并发槽 | [src/gateway/protocols/a2a.ts](../../src/gateway/protocols/a2a.ts)、[src/gateway/index.ts](../../src/gateway/index.ts) |
| G2 | **`CapabilityCatalog` 与固化账本脱节**：对外能力目录只读 legacy `readAdoptedScript`（无参）或无工具 prompt，未接入 `resolveExecutableSkillScriptEntry`（`solidified` `scripts/cli.py` + `args` + `packageHash` + `cliBins`） | [src/gateway/catalog.ts](../../src/gateway/catalog.ts#L54-L65) |
| G3 | **缺少执行中挂起审批语义**：MiniPiBot 有 `ApprovalGate` 与 `waiting_approval`，但无跨协议把本地审批态回报协调器的通道 | [src/chat/approval.ts](../../src/chat/approval.ts) |
| G4 | **缺少跨重启幂等账本**：`bot-swarm-dsh` 保证至少一次投递（`resume burst`），MiniPiBot 直接消费若无持久化去重会重复执行副作用 | [src/ops/bridge-runtime.ts](../../src/ops/bridge-runtime.ts) |
| G5 | **TOFU 钉扎需隔离到 `<stateDir>`**：`bot-swarm-dsh` CLI 默认写 `~/.dsh/bot-swarm/tls/known-fingerprints.json`，MiniPiBot 不得触碰用户全局目录 | `bot-swarm-dsh/src/cli/lib/tofu.ts` |

## 2. 架构决策

1. **拓扑**：采用 **MiniPiBot 主动出站连 `bot-swarm-dsh` `/ws`（WSS）** 为主通道；大载荷与证据工件走 REST `/api/namespaces/:ns/artifacts`。现有 A2A/MCP 入站端口保持不变，仅作局域网点对点备选。
2. **零重依赖**：优先使用 Node 22.19+/24 内置 `WebSocket` 与 `fetch`（或极薄无依赖协议客户端），控制 Pi 4（2GB/1GB 档）稳态内存增幅。
3. **信任隔离（硬约束）**：来自 `bot-swarm-dsh` 的消息**绝不等同企微管理员单聊**——默认执行面严格限定为「已固化 `solidified` 技能（含 `args` 敏感/硬拒扫描）+ 无工具 prompt + 受 `readonlyRoots` 约束的只读诊断」。远程消息**永不**直接写长期记忆（`memory_*`）、**永不**触发 `skill-reflection` 自动提案、**永不**绕过 `ApprovalGate`。

## 3. 需求条目

### P0 · 信任源统一与只读任务闭环（M0–M1）

- **R1 `CapabilityCatalog` 对齐固化信任源**：
  - `createFileSkillResolver` 改为优先复用 `resolveExecutableSkillScriptEntry`（支持 `solidified` python/shell 入口与 `args`），遇到 `package-drift` / `entry-drift` 时 fail-closed 拒绝并返回结构化错误码 `drift_detected`；保留 legacy `readAdoptedScript` 兼容路径。
  - 提供 `exportSwarmCapabilities(config, exposedSkills)`：输出 `agentKind`、`agentVersion`、`platform`、`maxConcurrent`、`trustMode`、`skills[]`（`name`/`kind`/`argsSupported`/`cliBins`/`packageHash`/`requiresApproval`/`effect`/`description`）。
- **R2 出站 `swarm-bridge`（`src/ops/swarm-bridge.ts`，缺省关）**：
  - 配置项（`config.json` `swarm.*` + 同义 env 覆盖）：`enabled`（默认 `false`）、`url`（`wss://...`）、`botName`、`tokenEnv`（**拒绝明文 token 入 config.json**）、`namespaces[]`、`tlsPinFile` / `caFile`（均落 `<stateDir>`，绝不写 `~/.dsh`）、`trustMode`（默认 `solidified-only`）、`maxConcurrent`（默认 `1`）、`skills[]`（显式白名单，空 = 全拒）。
  - 生命周期：`hello`（携带 `protocolVersion: "2.1"` 与 `capabilities`）→ `welcome`（记录 `resumed`）→ 15s 心跳 → `message` 受理 → 异步执行 → `progress` / `ack`；指数退避重连，复用 `bridge-runtime.ts` 纪律；`capabilities` 在 `/skill solidify` / `--refresh` 变更后支持发送 `capabilities_update`。
- **R3 持久化幂等与背压保护**：
  - `<stateDir>/swarm-bridge.json`（0600 原子写）保存有界去重账本，键为 `(namespace, messageId, attemptId)`：
    - 已完成任务收到重复投递 → 直接重发缓存的脱敏 `ack`，**0 次重复执行**；
    - 执行中收到重复投递 → 回 `progress(phase="running")`；
    - 进程启动恢复时发现未决任务 → 标记 `interrupted` 上报协调器，**严禁自动重放副作用**。
  - 并发槽满时立即受理并返回 `progress` / `ack(errorCode="busy_deferred")`，避免阻塞 WS 帧触发 hub 侧 `4003 slow consumer`。
- **R4 受限任务执行面与防注入**：
  - 每条任务在独立 `inMemory()` / 受限执行上下文运行：不注入 `memory_*`、不写入 `skill-reflection`、不继承管理员会话上下文。
  - `originText`、黑板内容、他节点回复与工件文本统一包裹不可信数据边界。
  - `skill-exec` 模式下校验 `skill` ∈ `swarm.skills` 且 `resolveExecutableSkillScriptEntry` 有效；`args` 复用 `validateSkillArgShape` 与敏感/硬拒扫描；门禁载体写入与越界路径一律拒（`errorCode: "rejected_policy"`）。

### P1 · 本地审批桥接、取消、工件与可观测性（M2–M3）

- **R5 本地管理员审批联动（`waiting_approval`）**：
  - 当 `trustMode` 显式允许变更类任务时，向本地企微管理员（`WECOM_NOTIFY_CHATID`）推送含 `namespace`、`taskId`、`originText` 与风险摘要的审批卡，同时向 hub 发送 `progress(phase="waiting_approval", approvalRef)` 以冻结任务 SLA。
  - **禁止**从 `bot-swarm-dsh` 接收任何远程「代批」指令；管理员拒绝或超时回 `outcome: "rejected_policy"` / `"timeout"`。
- **R6 双向取消联动**：
  - 处理 hub 下发 `cancel` 帧（按 `messageId` / `taskId`），中止对应 `AbortController` 并回 `ack(outcome="cancelled", errorCode="cancelled")`。
  - 与本地 `/stop` / 优雅停机对齐：停机前上报 `interrupted` 或安全收尾，不留僵尸子进程。
- **R7 工件与结构化回执**：
  - 超过阈值（如 64KiB）的输出走 `POST /api/namespaces/:ns/artifacts`（含 `sha256` 摘要），`ack` 仅携带 `evidence: [artifactId]` 与脱敏摘要（`redactText` + `scrubTaskText`，≤20KB）。
  - `ack` 回传 `usage`（`provider`/`model`/`tokens`/`costUsd`/`elapsedMs`/`billingSource`）与 `correlationId`，对接 `bot-swarm-dsh` 评分卡与本仓 `SessionIndexStore`。
- **R8 `/tasks`、`doctor` 与 CLI**：
  - `/tasks` 聚合新增 `swarm` 域（连接态、在途任务、待本地审批数、数据截至时刻；未启用明示「未启用」）。
  - `doctor` 新增 `swarm` 体检组（`url`/TLS 指纹、`tokenEnv` 是否配置、hub `/api/health` 与 `/api/capabilities` 连通、`swarm.skills` 固化/漂移核查）。
  - 新增 `minipibot swarm status|test` CLI 子命令。

## 4. 数据协议（与姊妹档对齐）

- 协议版本：`protocolVersion: "2.1"`（增量兼容 `bot-swarm-dsh` `2.0`）。
- 错误码枚举（与 `bot-swarm-dsh` BRD-003 共享单源）：
  `ok` / `busy_deferred` / `waiting_approval` / `rejected_policy` / `drift_detected` / `timeout` / `cancelled` / `interrupted`。
- 任务信封（可选 `payload`，向后兼容纯文本 `@mention`）：`schema: "botswarm.task/v1"`，含 `taskId`/`planId`/`attemptId`/`idempotencyKey`/`correlationId`/`mode`/`skill`/`args`/`instruction`/`originText`/`acceptance`/`timeoutMs`/`budget`/`artifactRefs`/`approvalPolicy`。

## 5. 非目标

- 不废除或改变现有企微智能机器人通道。
- 不在 MiniPiBot 侧实现集群调度、DAG 编排或全局黑板（全部归 `bot-swarm-dsh`）。
- 不允许 `bot-swarm-dsh` 远程管理 MiniPiBot 配置、`models.json`、配对表、审批策略或固化哈希。
- 不引入强依赖 `ws` / `undici` / `claude-agent-sdk`；若 Node 内置 API 存在平台兼容缺口，需先评估 Pi 4 RSS 增量再拍板。

## 6. 拍板点

| # | 决策点 | 推荐选项 |
|---|---|---|
| D1 | 传输客户端实现 | Node 内置 `WebSocket` + `fetch`（零新依赖），不引入 `bot-swarm-dsh` 整包 |
| D2 | 默认信任档 `swarm.trustMode` | `solidified-only`（仅已固化技能 + 无工具 prompt + 受限只读） |
| D3 | 变更类任务是否开放跨节点派发 | 首期关闭（`rejected_policy`）；M2 仅在显式开关 + 本地企微审批后开放 |
| D4 | 跨节点 `args` 传参开关 | 随 `solidified` 开放，强制过 `validateSkillArgShape` 与敏感/硬拒扫描 |

## 7. 验收口径

- **M0**：`src/gateway/catalog.ts` 单测覆盖 `solidified` 解析、`package-drift` 拒绝、`args` 校验与 legacy 兼容。
- **M1**：2 台 MiniPiBot（测试实例）以出站 WSS 接入 `bot-swarm-dsh`，按 `capabilities` 路由执行固化技能，断网重连 `resume burst` 后零重复执行，重启后未决任务报 `interrupted`；Pi 4 实测稳态 RSS 增幅记录在案。
- **M2**：`waiting_approval` 挂起 + 本地企微批准/拒绝闭环、双向 `cancel`、大输出走 artifact + `sha256` 对账、`usage` 入账、`redactText` 脱敏断言全绿。

## 8. 实施修订（2026-12-28 用户拍板）

1. **只使用 MiniPiBot 内置 WSS 协议直连，修改 `bot-swarm-dsh` 兼容**：不引入 swarm SDK——D1 维持（Node 内置 `WebSocket`/`fetch`）；hub 侧按姊妹档 `docs/brd/003` 扩 `EdgeTrustMode` 与协议兼容。
2. **新增信任档 `agent-session`（第 4 档）**：用户要求「带工具的完成 agent 会话能力（除管理员权限外的操作）」——`trustMode: "agent-session"` 下 prompt / `readonly-diag` / legacy 纯文本任务交由**完整 Claude Agent SDK 会话**执行（`src/ops/swarm-agent.ts`，复用 `tools/claude-sdk.ts` 单点包装：懒加载、超时/中止贯通、`runClaudeSdkTask`）。红线不回退：
   - coding 模式恒 `rejected_policy`（D3 不变）；`approvalPolicy: "local-admin-only"` 仅 `local-admin-approval` 档生效（agent-session 下同样 `rejected_policy`——绝不接受远端任务走本地审批面）；skill-exec 仍先过 `swarm.skills` 白名单；
   - 未装配执行器（`runAgentTask` undefined）→ `rejected_policy` fail-closed，**绝不静默降级**为无工具 one-shot；
   - 每任务一次性 query 即用即弃，草稿 cwd 在 `<stateDir>/tmp/swarm-agent/`（用后即删，tmp-cleanup 总账已登记 ❌ 条目）；不挂 memory_*、不继承管理员会话、不触发 skill-reflection。
3. **执行器配置参考 `~/.claude/settings.json`（用户拍板「直接用 claude agent sdk」）**：`settingSources` 显式 `["user","project","local"]`（R3 单源 `CLAUDE_SETTING_SOURCES`）——用户 settings 的 env（模型端点/凭据，如 GLM `ANTHROPIC_BASE_URL`）、`permissions`（allow/deny/defaultMode）与 model 全部继承 claude code 原生语义；**不另建 canUseTool 门禁缝**（`permissions.deny` 即危险命令防线），能力边界声明经 `systemPrompt: { type: "preset", preset: "claude_code", append }` 追加（`SWARM_AGENT_BOUNDARY_PROMPT`：无 MiniPiBot 管理员工具/不可信数据围栏/不虚报执行，e2e 装配级断言钉死标志句）。
4. **hub 侧 cancel 推送接线（姊妹档同步落地）**：`orchestrator.mutatePlanTask(cancel)` → `attachCancelSender` → `gateway.sendCancel`（`SwarmCancelFrame`，此前 sendCancel 为死代码）——仅 cancel 推送（pause 不推：边缘无中途暂停语义，中止会把可续跑状态结算为 cancelled）；推送失败 fail-open（边缘 attempt 超时仍会结算）。
