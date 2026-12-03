# AGENTS.md

本文件为 AI 编码代理（Claude Code 等）提供本仓库的工作指南（单一来源，CLAUDE.md 指向此文件）。

## 项目定位

MiniPiBot：基于 **pi coding agent（Pi Agent）SDK** 的、面向**树莓派**长期运行的**低资源占用 Bot**。

- 仓库已有可运行的 TypeScript 实现（`src/` + `package.json` + `tsconfig.json`）；企业微信通道已定为智能机器人 AI Bot 方案（见「通道」），验证边界见「验证状态」。
- 硬件基准（用户已确认）：**Raspberry Pi 4**（4 核 Cortex-A72 @1.5GHz，ARM64，千兆网口，microSD 存储）。RAM 档位（1/2/4/8GB）未指定——默认按 **2GB 档**设计、保证 1GB 档可用（待用户确认）。
- 核心产品形态（用户已确认）：
  1. 双向对话（IM 聊天）—— **企业微信**单聊/群聊里与 bot 对话
  2. 定时自主任务（监控/汇总/主动推送）
  3. 系统运维助手（管理 Pi 本机/家庭设备；管理员专属 + 白名单 bash）
  4. 通道层：**企业微信·智能机器人（AI Bot API），官方 `@wecom/aibot-node-sdk`，WebSocket 长连接**——纯出站连接，无需公网 IP / 回调 URL（用户确认"双向、不做 webhook 回调"）；LAN Web UI 不做
- LLM 接入方式（用户已确认）：**云端大模型 API** 为主（局域网 Ollama / vLLM 经 models.json 亦可），Pi 只做轻客户端。
- Agent 底座（用户已确认）：**完整 coding-agent SDK**，按"装配不变量"最小化装配以控内存（Pi 稳态为估算 150–200MB+，贴近候选预算线；实测边界见「验证状态」）。
- **复用原则（用户确认）**：能用开源/官方现成件满足的能力，不重复开发（例：memory 用现成扩展 `@amaster.ai/pi-memory`、企微通道用官方 `@wecom/aibot-node-sdk`）；自研仅限生态中没有、过重或不安全的部件。每引入一个扩展都要评估其内存与依赖代价。
- **外部模型配置（用户需求）**：`<stateDir>/models.json`（pi 原生 `modelsPath` 机制，JSON 格式保持 pi 约定不变，示例见 `deploy/models.example.json`）——支持任意 OpenAI 兼容端点 / Ollama / vLLM / 代理，`apiKey` 支持 `$ENV` 插值；文件存在即生效，**模型目录在进程启动时加载一次，改文件后需重启生效**，无需改代码。`MINIPIBOT_MODEL_PROVIDER` / `MINIPIBOT_MODEL_ID` 选默认模型，凭据用 `<PROVIDER>_API_KEY` 环境变量、`<stateDir>/.env` 或 `<stateDir>/.pi/auth.json`。
- **多轮对话（用户需求）**：ChatRouter 按会话 key（`<botId>:u:<userid>` 单聊 / `<botId>:g:<chatid>` 群聊）维持会话；闲置 TTL（默认 15min，`MINIPIBOT_SESSION_IDLE_TTL_MS` 可调）到点 dispose **只释放内存资源**——会话持久化为 JSONL，下次消息重开即恢复完整上下文；跨 TTL/重启的长期记忆由 memory 扩展承接（见「记忆与权限策略」）。
- 技术栈（已落地）：Node.js + TypeScript **erasable 语法**（禁 enum/namespace/参数属性），Node `--experimental-strip-types` 直接运行（engines `>=22.19`；Pi 上装 Node 24 LTS）。

## Pi Agent 基础（已在本机验证）

本机 pi CLI：`/opt/homebrew/bin/pi`，v1.6.1（npm 包 `@earendil-works/pi-coding-agent@1.6.1`）。

- **集成方式（已确认：完整 SDK，headless 进程内嵌）**：

  ```typescript
  import { createAgentSession } from "@earendil-works/pi-coding-agent";
  const { session } = await createAgentSession();
  ```

- 本地权威文档：`/opt/homebrew/lib/node_modules/@earendil-works/pi-coding-agent/docs/`（重点：`sdk.md`、`extensions.md`、`packages.md`、`configuration.md`、`providers.md`、`cli-integration.md`）；配套示例 `examples/sdk/01-minimal.ts` … `14-codemode-mcp.ts`。
- 子包：`pi-ai`（LLM 抽象/多 provider）、`pi-agent-core`（agent 循环）、`pi-tui`（终端 UI——本 Bot 不使用）。
- 资源相关要点：
  - `SessionManager.inMemory()` 可完全避免会话落盘（SD 卡友好）；持久会话用 `SessionManager.continueRecent(stateDir, dir)` 续接指定目录里最近的会话 JSONL（本 Bot 聊天即用此方式）。
  - SDK 会话**不会**自动加载 CLI 默认的 codemode / tool_search / MCP 内置扩展，按需显式添加即可省内存。
  - 凭据与配置目录（`settings.json`、`auth.json`、`models.json`）经 `agentDir` 指到 bot 自己的状态目录，勿用用户 `~/.pi/agent`。
  - 若必须进程隔离，用 `docs/cli-integration.md` 的 RPC 子进程方式，不要拉起 TUI。
- 工作区内 `../pi-ease-harness` 是 pi 的开发流程 harness 包，与本 Bot 的运行时无关，勿引用。

## 架构设计（已实现）

单 Node 进程承载全部形态；pi SDK 进程内嵌一次，**进程级唯一 ModelRuntime**（`src/agent/session.ts` 的 `createBotRuntime`；多个含 pi 的进程会互相挤压 2GB 档内存）。超预算退路：RPC 子进程隔离（pi 导出 `./rpc-entry`，见 docs/cli-integration.md）。

### 模型接入

- 凭据：`authPath = <stateDir>/.pi/auth.json`；外部模型 `modelsPath = <stateDir>/models.json`（路径可经 `MINIPIBOT_MODELS_JSON` 改）——文件存在传路径，**不存在时必须显式传 `null`**：省略会让 SDK 静默回退全局 `~/.pi/agent/models.json`（破坏隔离），`null` 显式禁用全局模型配置、改用内存模型库。
- 默认模型：`MINIPIBOT_MODEL_PROVIDER`（默认 `anthropic`）+ `MINIPIBOT_MODEL_ID`（默认 `claude-haiku-4-5`）；运行时 API key 取 `<PROVIDER>_API_KEY`（如 `ANTHROPIC_API_KEY`）注入，或 auth.json。
- 找不到配置的 provider/id 时回退第一个可用模型；**模型目录加载异常为致命错误**（`createBotRuntime` 直接 throw，启动失败）。
- **models.json / 模型目录在启动时加载一次——改模型配置需重启进程。**

### 会话策略（已实现；闲置回收自建，pi 无内置）

| 形态 | 会话与持久化 | 工具 / 记忆 |
|---|---|---|
| 双向对话（单聊/群聊） | 每 chatKey 一个会话，JSONL 持久化到 `<stateDir>/sessions/<净化 chatKey>/`（`SessionManager.continueRecent`，目录名经 `sanitizeId` 生成：可读前缀（非法字符替换 `_`、截断 40）+ 原始 key 的 SHA256 摘要，防替换/截断导致的跨用户目录碰撞）；闲置 TTL dispose **只释放内存资源**，下次消息重开 JSONL 恢复完整上下文；`MINIPIBOT_SESSION_MAX_BYTES`（默认 2MB）两道护栏：**重开时**对实际 transcript 文件（`getSessionFile()`——SDK 用时间戳/UUID 文件名）检查轮转 `chat.old`（仅保留一份）开新会话；**运行中** ChatRouter sweep（60s）发现活跃会话（永不闲置的群聊赶不上 TTL）transcript 超限即 retire → 下次重开轮转；进行中的一轮不受实时硬限 | 单聊：`memory_*`（该 chatKey 私有 scope）；**admin/终端操作员单聊** = bash+a2a+claude_code（审批模式 admin 另有 `run_shell_script` 脚本审批执行），**TOOLS_FOR_ALL_USERS 单聊 = 仅白名单 bash**；**群聊：无 memory、无 bash** |
| 本机定时任务/推送 | 每 job 每次运行新建 `SessionManager.inMemory()` 会话，`runTurn` 结束立即 dispose，不落盘 | 白名单 bash（job prompt 由运营者配置）；结果经通道推送到 `WECOM_NOTIFY_CHATID`，离线时输出到日志。**编码边界（BRD-003 R5）：定时任务不支持编码任务**（会话只有白名单 bash / fetch_url，无文件工具）——需编码产出请维护脚本走 `run_adopted_skill` 或白名单内方式 |
| 企微定时工作流 | 管理员单聊以自然语言创建草稿，成功试跑后启用。`scheduled-workflows.json` 保存任务所有者、Bot、时区及下次运行时间 | 独立无记忆会话，只注入 `fetch_url`（同上：不支持编码任务）。到期无需重复审批，试跑与正式结果推送原单聊 |

同一 chatKey 的消息严格串行（上一轮经 `prompt()` + `session.waitForIdle()` 到 `agent_settled` 才算完成——`prompt()` 单独返回不足以判定，SDK 自动重试/队列都在其后）；**忙时新消息进入宿主层缓冲队列**（`ChatRouter`，非 SDK steer/followUp）：当前轮 settle 后把缓冲消息合并为一条 `[第 n 条] …` 输入提交下一轮；首批消息返回完整答案，其余返合并提示避免重复回复；排队上限 `MINIPIBOT_QUEUE_MAX`（默认 8），超限直接回繁忙提示，会话关闭时挂起队列一律 settle；终端 chat 入队即回显提示，并在退出时等在途答复收尾。单轮超时 `MINIPIBOT_TURN_TIMEOUT_MS`（默认 120s）到点 abort；超时轮已产生的部分输出可能仍会返回（非整轮作废）。会话内发送 `/stop`（`ChatRouter.stop`）可中止在途轮（abort 信号，回复「已停止本轮处理」），排队消息以未处理回执结算；编码会话轮预算独立为 `MINIPIBOT_CODING_TIMEOUT_MS`（默认 600s）。

### 装配不变量（省内存硬规则，违反即评审不通过）

1. 最小装配（已落地 `src/agent/session.ts`）：`DefaultResourceLoader` 显式 `noExtensions/noSkills/noPromptTemplates/noThemes/noContextFiles`；内建 read/bash/edit/write 全关（`noTools: "builtin"`），能力一律经 `customTools` 注入。需要新能力时**优先复用开源 pi 扩展/包**（复用原则），逐个评估内存与依赖后按需加载——不为省开发堆扩展，也不为洁癖重造轮子。注意不能传 `tools: []`：显式空 allowlist 会连同 customTools 一起过滤掉。
2. `SettingsManager.inMemory()`；`cacheWarming: "off"`（闲置保温烧云 API 钱）；**thinkingLevel 默认 `medium`**（`MINIPIBOT_THINKING_LEVEL` 可调 off/minimal/low/medium/high/xhigh/max；会话内 `/thinking <档位>` 即时切换、按 chatKey 记忆、TTL 重建恢复，与 /model 同构）；`compaction: { enabled: true }` 仅兑底。
3. 工具按信任档位注入（单点 `src/chat/assembly.ts` 的 `trustFor`/`chatToolsFor`，勿在别处复制判断逻辑）：单聊 = `memory_*`；**admin 单聊 / 终端操作员 = 白名单 bash + a2a + claude_code**（审批模式下另注入 `run_shell_script` 脚本审批执行工具）；**`MINIPIBOT_TOOLS_FOR_ALL_USERS=1` 的普通单聊用户 = 仅白名单 bash**（claude_code 子 claude 的 Bash 属白名单外任意执行面，绝不全员放开；配对/审批/脚本工具同样不放开）；群聊 = 无工具、无 memory（不受任何开关影响）；定时任务 = 白名单 bash（job 由运营者配置）。工具集每进程构造一次（`buildChatToolset`——claude_code busy 锁进程级单并发语义）。管理员 = `MINIPIBOT_ADMIN_USERIDS` ∪ `<stateDir>/pairings.json` 已配对 userid（trustFor 动态读取，配对完成即时生效）。
8. **工具循环熔断（host 层保障 customTools，`src/agent/tool-breaker.ts`）**：全部 customTools（含 memory_*）的 execute 外包单轮计数——同一工具单轮调用超 `MINIPIBOT_TOOL_CALL_LIMIT`（默认 20）即熔断，该工具本轮返回引导信息（「无可用工具，请直接用文字回复」）强制模型止损；计数在 runTurn 开始时重置（单轮语义），SDK 无此内建。
4. 聊天会话持久化 JSONL + TTL dispose（释放资源、重开恢复）；定时任务会话 inMemory 即用即弃；均不靠 compaction 续命。
5. retry 保留默认 3 次；`runTurn` 内置单轮超时（默认 120s，超时 abort 信号），`prompt()` 真正 settle（含重试）后才返回——防云 API 卡死，也保证同会话消息不并发。
6. `agentDir`/`authPath`/`modelsPath` 全部指向 bot 自己的状态目录（`<stateDir>/.pi/`、`<stateDir>/models.json`；models.json 缺失时 modelsPath 显式 `null`，省略会静默回退全局 `~/.pi/agent/models.json`）——勿用用户 `~/.pi/agent`。
7. 完成判定以 `prompt()` + `session.waitForIdle()` 到 `agent_settled` 为准（`prompt()` 单独返回不足以判定——SDK 自动重试/队列在其后）；本轮文本只取**本轮** `message_end` 的 assistant 文本——`getLastAssistantText()` 在失败/中止轮会漏回上一轮答案，勿用。

### 资源预算（Pi 4；除标注外均为估算，无实测）

| 项 | 数值 | 状态 |
|---|---|---|
| 裸 Node RSS（Pi 4） | ~35–50MB | 估算 |
| 完整 SDK import RSS | 92.5MB 实测(macOS)；Pi ~120–150MB | 估算 |
| Pi 4 稳态 | 150–200MB+，贴近 200MB 候选预算线 | 估算 |
| systemd 护栏 | MemoryHigh=350M / MemoryMax=450M | 建议值 |

上机实测三点定案：import 后 RSS、10 轮会话后 RSS、峰值 RSS（systemd MemoryCurrent + process.memoryUsage() 打点）。实测前上述数字不得对外表述为实测结论。

### 通道：企业微信·智能机器人（AI Bot，官方 SDK WebSocket；已替代弃用的微信客服 sync_msg 轮询方案）

- **已确认弃用**微信客服 KF sync_msg 游标轮询，改为**智能机器人（AI Bot API）+ 官方 `@wecom/aibot-node-sdk`** WebSocket 长连接（用户拍板）。长连接是纯出站连接，NAT 友好，无需公网 IP / 回调 URL。
- 收信：`message.text` 事件 → 归一化（单聊 key=`from.userid`，群聊 key=`chatid`）；会话 key 统一加 botId 前缀（`<botId>:u:<userid>` / `<botId>:g:<chatid>`），多 bot 互不串。
- **收信（附件）**。仅管理员单聊可直接发文件或发送 `/attachment <HTTPS 下载链接>`。`AttachmentInbox` 先回任务号，再由 `downloadAttachmentToFile` 经 HTTPS 和逐跳 SSRF 校验流式接收、解密及落盘，默认上限 100 MiB，可用 `MINIPIBOT_ATTACHMENT_MAX_MIB` 调低。每进程最多两个下载、八个保留附件和一个全文总结。临时附件、索引和检查点在 `<stateDir>/tmp/wecom-attachments/` 下，普通附件 15 分钟过期，总结任务保留 24 小时。取消、新附件替换、过期会清理文件。启动恢复已落盘的任务，完整下载的源文件可复用。Markdown、TXT 和文本层 PDF 支持分块问答和后台全文总结。分块保留章节、行号或页码，使用关键词选取证据，PDF 使用 `pdftotext`。问答按模型窗口估算输入预算，并在摘要或问答中报告覆盖范围。兼容解析器仍处理其他格式，其字符上限由 `MINIPIBOT_ATTACHMENT_MAX_CHARS` 控制。分块问答将证据放在问题之前，支持的 Anthropic 接口在证据后标记缓存断点。模型调用无工具，附件文字作为引用资料。知识库写入由宿主决定路径，大附件可流式归档。
- 回信：`replyStream` Markdown，单帧 ≤20480 字节，超限按 UTF-8 码点边界切分多条流式消息。
- 主动推送（定时任务）：`sendMessage(chatid, markdown)`，目标 `WECOM_NOTIFY_CHATID`（单聊填 userid，群聊填 chatid）。
- SDK 内置认证 / 心跳 / 指数退避重连；其 debug 日志会打印完整消息帧，故注入静音 logger，业务日志统一走本模块。
- msgid 去重：进程内有界 LRU（512 条），防断线重连后的重复投递。
- **新 bot 配对（bootstrap 管理员，`src/config/pairing.ts`）**：单聊发送「配对」/「/pair」→ 生成 6 位配对码（安全字母表去 I/O/0/1，10 分钟有效；同 userid 复用、pending 上限 16 防刷）并回复配对指令 `minipibot setup channel wecom pair <code>`；用户到后台执行该指令（`setup channel wecom pair`）即把发起配对的 userid 写入 `<stateDir>/pairings.json` 的 admins（与 `MINIPIBOT_ADMIN_USERIDS` 取并集；trustFor/系统命令门禁动态读取，服务无需重启）。**配对完成后下一条消息自动升级**：serve 记录会话创建时的信任档位，发现提升（none/all-users → admin）即回收空闲会话重建（`router.retireIfIdle`，在途/排队不动），管理员工具随即生效——免 /new（/new 仍是立即手段）；配对前创建的旧会话不再需要用户记着发 /new。
- 生命周期：`disconnected` 在**每次瞬断都会触发**——只记日志，重连交给 SDK（指数退避）；仅**终态**才退出进程交 systemd Restart 拉起：`error` 事件带错误码 `WS_AUTH_FAILURE_EXHAUSTED` / `WS_RECONNECT_EXHAUSTED`（认证/重连耗尽，SDK 不再自动重连），或 `event.disconnected_event`（被新连接踢下线）。
- 前置条件：企业微信管理台开通**智能机器人**，取得 botId + secret；凭据放环境变量 / EnvironmentFile，勿入库。
- 实现：`src/channel/wecom.ts`（`WeComBotClient` + 归一化/分帧工具函数，测试可注入 fake transport）。

### A2A 入站 server（其他 agent 经 A2A 协议调用 MiniPiBot，2026-12 已实现）

- **协议**：A2A 0.3 JSON-RPC over HTTP（零依赖，node:http）——`GET /.well-known/agent-card.json`（与 0.2 `agent.json` 双路径同卡，客户端探测顺序对称于 `tools/agent-calls.ts`）；`POST message/send`（同步执行，返回终态 Task：completed/failed）；`tasks/get`（最近任务查询，64 条 LRU、1h TTL）。
- **调用范围严格限定 skill 名单**（`MINIPIBOT_A2A_SKILLS`）：消息文本 `skill <name> <指令>`——名单外 -32602 拒绝；agent card 的 skills 数组即暴露面。
- **skill 执行两类**：script skill（已采纳固定脚本——`readAdoptedScript` 哈希校验 + `runShellScript` 全套护栏，无参固定动作）；prompt skill（SKILL.md 正文剥 frontmatter + `createOneShotAsk` 一次性无工具 LLM 会话——无 bash/memory，同 exec-reviewer/skill 反思信任模型）。
- **安全**：Bearer 认证（token 配置后 POST 必须 `Authorization: Bearer`，card GET 免认证）；**非 loopback 绑定且无 token 在 start() 内 fail-closed 拒启**；单并发（busy -32000，Pi 资源保护）；body 上限 256KB。
- **挂载**：serve.ts（`config.a2aServerPort > 0` 时启动，shutdown 关停）；实现 `src/channel/a2a-server.ts`（`createA2aServer` + `createFileSkillResolver` + `fileSkillDescription`，执行层注入可测）。

### 记忆与权限策略（已实现）

- **memory（按 chatKey 私有）**：`@amaster.ai/pi-memory` Mode 2 宿主控制——每个单聊 scope 一个私有 `MemoryStore`（`<stateDir>/memories/<sanitizeId(chatKey)>/`——按完整 chatKey（含 botId 前缀）派生目录，单聊即 bot+用户私有），MEMORY.md / USER.md 均不跨用户共享；`memory_*` 工具注入该会话，MEMORY/USER 摘要经 `appendSystemPrompt` 注入（快照语义：只在 `store.loadFromDisk()` 重建，写类工具成功后宿主刷新，见 `src/chat/memory.ts` 包装层）。**群聊无 memory。**
- **记忆文件定时刷新（2026-12；BRD-006 R3 扩含 skills 目录）**：serve 60s sweeper 检查 SOUL.md / corrections/*.md / `<stateDir>/skills/*/SKILL.md` 全局 mtime（只 stat 不读正文）（`src/chat/refresh.ts` createGlobalMemoryWatch）与每 scope 的 MEMORY/USER.md（`MemoryScope.pollChanged`——外部变更 → loadFromDisk 重建快照）——变更即 retire 空闲会话（`router.refreshExternalMemory`/`retireAllIdle`），下一条消息重建注入新记忆（SDK 无运行时 updateSystemPrompt，retire 重建即刷新）；在途轮不动，下一 sweep 再试。**记忆写前备份**（`src/infra/backup.ts` backupFileRotating）：agent 经 memory_* 工具改 MEMORY/USER.md、或宿主写 corrections 前，先轮换备份 `<file>.bak.1`…`.bak.5`（最多 5 份，最旧被覆盖）——直接操作原文件，不区分工作区/宿主区，备份失败不阻塞写入。
- **BRD-011 记忆管理（2026-12 已实现）**：`/memory` 宿主直答入口（status/list/search/candidates/accept/reject/clear 三档确认流 + 自然语言「记住/更正/忘掉」（含「帮我记住」等引导语，正则消息级匹配）——宿主经 pi-memory 执行并回显，间接输入无权发起持久化）；**模型侧仅持 memory_read（写工具全撤）——写路径由宿主独占**（assembly.ts 装配级过滤；这是 R3 注入防线的实现，勿回退）；历史检索 `MemoryHistory`（`src/chat/memory-history.ts`，JSONL 为正本 + SQLite FTS5 trigram 派生索引 + 30 天保留 + 清除墓碑防复活 + 损坏隔离降级，`MINIPIBOT_MEMORY_HISTORY=1` 启用，默认关）；记忆候选 `MemoryCandidates`（成功轮 observe → LLM 提案 → 用户 /memory accept 确认才写入，默认关；`MINIPIBOT_MEMORY_CANDIDATES=1` 启用，旧 `MINIPIBOT_MEMORY_EXTRACTION=1` 映射为候选流）。MemoryScope 不再持有后台 runner（shutdown/attachExtraction 移除）；admin 写入后同步刷新快照（下一轮生效）。
- **bash（聊天侧按信任档位）**：单聊工具注入分档（`src/chat/assembly.ts` trustFor/chatToolsFor，安全边界单点）：**admin（`MINIPIBOT_ADMIN_USERIDS` ∪ pairings.json 已配对，动态并集）与终端操作员 = 白名单 bash + a2a + claude_code**；**`MINIPIBOT_TOOLS_FOR_ALL_USERS=1` 的普通单聊用户 = 仅白名单 bash**——claude_code 子 claude 的 Bash 不经门禁（`--allowedTools` 预授权），属白名单外任意执行面，绝不全员放开（对抗性评审 HIGH 结论）；群聊无任何工具。例外：定时任务会话注入白名单 bash（job prompt 由运营者配置，非聊天用户输入）。白名单模式逗号分隔、`*` 通配、锚定匹配（`tools/bash.ts`），默认 `uptime, free -m, df -h, vcgencmd measure_temp`；**不经 shell**：按空白切分后直接 argv `execFile` 执行，无引号/变量/glob 展开；含 shell 控制字符（`;` `&` `|` `$` 反引号 `<` `>` `(` `)` 引号、反斜杠、换行）的命令一律拒绝——即使 `*` 通配能匹配；**硬拒清单匹配 argv 全词及其 basename**（`/sbin/shutdown` 绕过无效；`nice dd`/`sudo nice reboot` 等任意深度包装器均拦——全词探测同时覆盖 busybox/toybox 子命令；代价：参数 basename 撞词条也拒如 `df -h /mnt/dd`，fail-closed 方向可接受）；**路径段含 `..` 拒绝**（相对路径穿越，白名单内也不放行）；**命令超 4096 字符拒绝**（ReDoS/滥用面）；超时 120s 且 SIGKILL 必杀（忽略 SIGTERM 的子进程不会悬挂）、输出截断 2 万字符。
- **shell 安全原则（用户定则）与系统 slash 命令**：自由 shell 必须零风险——白名单之外一律拒绝，且**敏感目标**（`MINIPIBOT_SENSITIVE_PATTERNS` 子串命中，如 .env/auth.json）与**硬拒清单**（`MINIPIBOT_SHELL_HARD_DENY`，argv 首词+basename、busybox 子命令、`*` 后缀通配）即使在白名单内也拒绝（`classifyCommand`，`tools/bash.ts`）。高危运维只以**宿主实现的固定 slash 命令**提供（`src/ops/ops.ts`，内容不经模型生成）：`/update`（守卫：git 仓库 + 干净工作树；**进行中互斥**——并发 git reset + npm ci 会损坏 node_modules；fetch → reset --hard origin/<MINIPIBOT_UPDATE_REF> → npm ci --omit=dev → 自动重启；任一步失败不重启，stderr 以代码围栏回显防伪"✅"）与 `/clear`（清空所有会话：内存 dispose + 删 `<stateDir>/sessions/` JSONL + 丢弃全部审批 pending；仅单聊管理员，宿主直答——**router clearAll 后保持可用**，下一条消息开全新会话，/model //thinking 选择记忆一并清）与 `/restart`（先回 ack，延迟 2s 触发 `scripts/restart.sh`——脚本 stop 段 SIGTERM 本进程走既有优雅关停、等退出后 nohup 拉起新实例并写 pid 文件，**不依赖 systemd**（2026-12 修复：原先 exit(0) 等 systemd Restart=always 拉起，非 systemd 部署下服务直接下线）；脚本不可用（无 scripts/ 或无 /bin/sh）回退 exit(0) 旧语义；终端形态同款 restart.sh 优先，回退 `minipibot restart`）。仅**单聊管理员**可用，命中即宿主直答——不经 LLM、不建 SDK 会话、不受轮超时约束；单聊非管理员回权限文案，群聊穿透。审计：每次触发/拒绝/步骤结果均 log.info/error。已知边界：`claude_code` 子 claude 的 Bash 不经此门禁（workdir 白名单约束，可用 `MINIPIBOT_CLAUDE_ALLOWED_TOOLS` 置空收紧）。
- **命令审批（Hermes 式三级，`src/chat/approval.ts`；BRD-001 重构 2026-12）**：审批模式下管理员单聊白名单外命令不执行，回复 emoji 编号审批卡（仅本次 `/approve`、会话内同命令 `/approve session`、永久 `/approve always`、`/deny` 取消），同一 chatKey 新请求**直接替换**旧 pending（覆盖语义，2026-12 修复）；待批 TTL 默认 5 分钟（`MINIPIBOT_APPROVAL_TTL_MS`）未批 fail-closed 自动取消；`/clear` 清空会话时同步丢弃全部 pending（`approvalGate.clear()`）与宿主通知（`router.clearNotes()`）；会话作用域随会话淘汰，永久作用域持久化 `<stateDir>/approvals.json` 并可 `/approvals list|clear`；敏感目标与硬拒清单先于审批拒绝、不可经审批放行；shell 元字符命令维持直接拒绝（argv 直跑无 shell 的不变量不变）。BRD-001 补齐六项（消除「要求审批 → /approve → 没有待批准」循环）：
  - **R1 审批结局回注会话**：四类结局（执行回执/`/deny`/TTL 超时/被新请求替换）经 `ApprovalGateOptions.onOutcome` 回调宿主，serve 接线 `router.note(chatKey, approvalOutcomeNote(event))`，下一轮 LLM 输入前以「【系统通知 · 宿主注入，非用户发言】」前缀注入会话——模型认知不再停留在「等待批准」，不重提不声称等待；通知每 key 最多 4 条、单条截 1500 字符、命令轮不消耗，/clear 一并清空。
  - **R2 审批卡宿主直推通道**：`push` 回调（serve 接线 `client.pushMarkdown`）在 `request()` 时直接把卡推给用户（绕过模型转述，轮超时/轮内覆盖场景用户仍必见）；覆盖时随新卡推「已替换旧待批请求」说明——任意时刻**用户最后看到的卡 == pending 内容**；工具结果改为简短回执（含待批摘要与「勿重复提交」约束，不含卡体）；push 失败仅记日志不阻塞审批流；未配 push（无通道环境）回退模型转述旧路径。
  - **R3 pending 对模型可见**：`describePending(chatKey)` 返回待批摘要+剩余秒数，serve 接线 `router.pendingNotice` 每轮 LLM 输入前注入（pending 消除即停）；脚本修订路径「无法提交」文案附同一摘要。
  - **R4 作用域放行抗文本方差**：`/approve session|always` 命中判定从精确字面量升级为规范化匹配（`tools/bash.ts` 的 `commandScopeMatches`：exec 取 basename、flag 集分解排序（`-la`≡`-al`≡`-l -a`）、位置参数保序+路径形态归一（尾斜杠/`./` 前缀））；候选仅多出**纯信息类 flag**（`-v/-h/-q/-V/--help/--version/--verbose/--quiet`）也算同命令；刻意 fail-closed：换文件、加位置参数、追加语义性 flag（`find -delete` 等）必重新出卡——作用域放行绝不因文本方差扩大执行面（对抗测试钉住）；脚本作用域仍精确匹配；元字符/硬拒/敏感判定不受影响（分类器永远先于作用域匹配）。
  - **R5 内置只读免审**：`tools/bash.ts` 的 `matchesReadOnly`（宿主维护三层清单：简单只读 ls/cat/grep/ps 等；子命令白名单 `git status|log|diff|show`、`systemctl status|is-active|...`；token 守卫 journalctl/dmesg 默认只读但 `--rotate/--vacuum/-c` 等变异 token 不算）在白名单与 reviewer 之前直接放行——读个文件不再付 reviewer LLM 调用或审批卡；敏感/硬拒/穿越仍先行拒绝；凡有任一参数形态可产生副作用的命令（find/sort/date/env/ip/ping 等）刻意不收录。
  - **R6 落空文案永有解释**：取消原 10 分钟窗口，每 chatKey 记录最近一次审批结局（executed/denied/expired/superseded，容量 256），`/approve`//`/deny` 落空时回带原因+命令摘要+相对时间的文案（「最近一次审批请求（`cmd`）已超时自动取消…」），永不出现裸「当前没有待批准」。
  - **auto-reviewer（2026-12，OpenClaw auto 模式借鉴）**：审批模式下白名单未命中命令在转人工前先经轻量 LLM 风险判决（`tools/exec-reviewer.ts`，`MINIPIBOT_EXEC_REVIEWER` 默认开）：allow=本次放行（不记忆）/ deny=拒并带理由（模型可改用更安全等价命令）/ ask=转审批卡；判决链为 元字符→硬拒→敏感→白名单→**内置只读（R5）**→auto-reviewer→人工审批——**只是降噪层不改安全边界**，前三层硬拒不可经审查放行；审查失败/输出不可解析一律 ask（fail-closed 到人工）；每次 miss 一次独立 LLM 调用（共享 `createOneShotAsk` 无工具无扩展一次性会话）。**BRD-006 R2：allow 副作用后置校验**（2026-12）——reviewer 判 allow 但命令文本命中宿主副作用清单（写/删/装包/提交/网络外发/服务管理，`MINIPIBOT_EXEC_REVIEWER_SIDE_EFFECTS` union 只增不减）自动升 ask：allow 只对只读/幂等命令成立，副作用面永远有人（不信任模型输出）。**BRD-006 R1：编码链只读免审**（2026-12）——`tools/coding-exec.ts` 的 `isReadOnlyCommand`（与 chat 侧 `matchesReadOnly` 单源；含重定向/管道/链接/子 shell 的命令不进只读分支）在敏感/硬拒之后、reviewer 之前直接放行只读诊断命令：不付 reviewer 调用、不出卡（`readOnlyBypass=false` 回退全量 reviewer 旧行为；审计日志 `[coding-exec] readonly bypass`）。**Hermes 式审批卡（2026-12 升级）**：卡片含「标记原因（Why it was flagged）」段——命令卡 = auto-reviewer ask 判决理由或白名单未命中说明；脚本卡固定「shell 脚本是任意执行面——可创建子进程、修改文件，不经命令级白名单审查；本次批准仅对这一份脚本一次性生效」；脚本主体以 bash 围栏展示；超时提示明确「不会执行」。why 经 onNeedsApproval/requestApproval 第二参贯穿（bash/coding-exec → assembly → gate.request 的 opts.why）。
- **编码 bash 门禁（2026-12 去沙箱，用户拍板：去掉 bwrap，危险命令须用户确认）**：pi SDK 不提供沙箱（全库无 bwrap/sandbox-exec——bash 工具默认 spawn 裸跑宿主），自研 bwrap 薄层已移除；`/code pi` 的 bash 与外部引擎不再 sandbox 隔离，执行后端统一为门禁链（`tools/coding-exec.ts` 的 `runCodingCommand`）：**敏感/硬拒命令文本扫描（复用 classifyScript 尽力扫描，同脚本口径）→ auto-reviewer（空白名单基线：编码命令是 shell 串，管道/重定向合法，不适用白名单 bash 的元字符拒绝与 argv 直跑不变量；allow 一次放行/deny 带理由/ask 转审批卡）→ 审批卡（/approve 三级作用域放行后执行）**。无审批通道（终端 operator / 审批模式关）时 reviewer ask fail-closed 拒；reviewer prompt 明确删除/覆盖写类命令一律 ask/deny 不得 allow（去沙箱后此层是 rm 的主要防线）。外部引擎（/code claude|agy）直跑宿主（独立 HOME 凭据种子、cwd=工作区、超时 SIGKILL）；引擎与 claude_code 子 claude 的内部 Bash 均不经门禁（既有已知边界，workdir 约束）。风险声明：编码会话从「沙箱兜底」变为「门禁前段」，模型任意命令跑在 Pi 宿主，防线=敏感/硬拒扫描+LLM 审查+用户审批（审批防意外不防盲批——OpenClaw 原话 approvals reduce accidental execution risk, not a per-user auth boundary）；此前与 claude_code 工具的信任水平即已双轨不一，本调整拉平统一。**编码执行后端抽象（BRD-003 R6，2026-12，Hermes terminal.backend 对照）**：门禁判定与执行段分离——`tools/coding-backend.ts` 的 `CodingExecutionBackend`（`runCodingCommand` 步骤 4 插件化，D1 门禁链对全部后端一致不变）：`local`（默认，bash -c 直跑宿主）与 `docker`（opt-in，每 workspace root 一个持久容器——首次 `docker run -d` 加固长驻（只读根 fs+tmpfs /tmp、cap-drop ALL、禁提权、pids-limit 256、仅工作区卷同路径挂载可写、不挂 docker socket、HOME 钉工作区卷、label 记 root），后续命令 `docker exec` 路由进同一容器，环境即状态（依赖安装跨委派保留）；容器闲置超 TTL `docker stop` 不 rm（60s sweeper）、workspace 消失的容器每日 `docker rm -f`（label 反查 root，容器删除不丢文件）；**fail-closed：docker CLI/daemon 不可用明确报错不执行，绝不静默回退 local**；Windows 开发形态 fail-closed 拒。决策点定案：D1 保留门禁链（统一体验+纵深）；D2 每 workspace root 一容器（环境状态跨委派保留是主诉）；D3 用户自备镜像（MINIPIBOT_CODING_DOCKER_IMAGE 必配，启动 fail-fast）。**编码沙箱（BRD-004，2026-12，bwrap 三层挂载模型——Hermes 式外部目录授权）**：门禁链在前（准入判断不变）+ bwrap 沙箱在后（视图判断）——审批放行之后命令能摸到什么由挂载表决定，补上「盲批/reviewer 误判/pattern 漏配直达全盘」的文件系统围栏。`tools/coding-sandbox.ts`：四层挂载顺序即语义（基础只读系统层（绝不挂 /home）→ workspace（/workspace+chdir）→ 外部授权（统一 `/ext/<alias>`，不暴露宿主目录结构）→ **敏感遮蔽必须最后**（文件 `--ro-bind /dev/null`、目录 `--tmpfs`、RW 授权目录 `.git/hooks` tmpfs；workspace 自身钩子不遮；存在才遮））。三层授权源：`<stateDir>/sandbox.json` 静态声明（realpath 解析后黑名单/嵌套/`..` 校验 fail-closed 拒启；mask 与 MINIPIBOT_SENSITIVE_PATTERNS union 只增不减）+ 动态授权卡 `request_workspace_mount(path, mode, why)`（编码会话注入；黑名单直拒不出卡不可经审批放行；复用 approvalGate 三级作用域——once 10min/session 30min/always 持久化 `<stateDir>/sandbox-grants.json`；**敏感遮蔽不因授权失效**——遮蔽在授权之后追加挂载）+ 缓存挂载（~/.npm、~/.cache/pip RW 固定 `/ext/cache/*` + env 注入）。网络：share-net 默认开（`MINIPIBOT_SANDBOX_NET=0` 关）。外部引擎同轨：`/code claude|agy` Linux 下收进同一挂载表（`/engine-home`+`/engine`，凭据种子 HOME bind；引擎内部 Bash 视图从全宿主收窄到沙箱视图——已知边界收窄不改语义）。平台：`MINIPIBOT_SANDBOX=auto|on|off`（默认 auto：Linux+bwrap 可用即开；macOS sandbox-exec 弃用实测不可用 → gate-only 降级，`/status` Sandbox 行 + doctor 体检项明示原因，不静默）；off 时行为与历史逐字节一致；docker 后端自带边界不套 bwrap；`claude_code` 工具仍不经沙箱（既有边界）。
- **编码任务委派（BRD-003 R1–R4，2026-12 落地；执行后端抽象 R6 待评审，见 docs/brd/003-coding-task-routing.md）**：privileged 主会话不再直接持有 7 件 workspace 编码工具，收敛为单一委派工具 `pi_code_agent(task)`（`src/chat/coding-agent.ts`）：宿主建临时 inMemory SDK 会话挂全套编码工具（read/write/edit/ls/find/grep/bash + 门禁链），workspace.run 锁内一轮 runTurn（`MINIPIBOT_CODING_TIMEOUT_MS` 专属预算）跑完即 dispose——编码几十轮工具调用不进主 transcript（对齐定时任务「即用即弃」形态）；abort 信号随工具调用贯通（/stop、主轮超时中止在途编码轮）。系统提示注入两层：有 workspace = CODING_ROUTING_RULES（编码任务→委派、纯问答→直答、存疑先反问），无 workspace（群聊/普通单聊）= CODING_BOUNDARY_RULES（无执行面、不贴可执行脚本、给思路/引导配对）；`/code pi` 走同一 runPi 直委派路径（不经主会话 LLM）；工作区路径由宿主确定性标注在结果头部，产物清单与验证结果由子会话固定提示要求。多轮迭代语义 = 文件即状态（子会话不延续聊天上下文，追加指示重新委派）。e2e 装配级断言已补（`test/e2e.test.ts`，`codingSessionFactory` 注入子会话承载、工具集仍真装配）：pi_code_agent 可见性与旧 7 件工具撤除、`/code pi` 经 runPi 直委派不触主会话 LLM 且主 transcript 不含编码过程、R4 路径交代；门禁链经真实 pi_code_agent 闭包全链路（敏感 DENIED/硬拒 FORBIDDEN/审批卡→/approve 执行）；privileged 无 read/bash 后技能感知由宿主渲染 skill 段保住（session.ts，`formatSkillsForPrompt(indirect)`）。**编码子会话挂载技能（`loadSkills: true`，2026-12）**：技能进编码委派会话与安装方式无关——`<stateDir>/skills` 是唯一挂载点，不挂载技能就进不了真正干活的子会话；子会话持有 read/bash，SDK 原生渲染技能段，SKILL.md 正文按绝对路径经 read 读取，故 `tools/pi-coding.ts` 对 `<stateDir>/skills` **只读放行**（write/edit/ls/find/grep/bash 仍限工作区，e2e 断言双面钉死：read 可达技能正文、write 拒绝）。**skill 流程正文宿主注入（2026-12，审批架构复盘 O1）**：任务文本引用已安装 skill（词边界匹配，上限 3 个）→ 宿主读 SKILL.md 剥 frontmatter 注入委派提示（`skillWorkflowPrompt`，正文 8KB 截断）——「严格按 ease skill 走流程」由宿主保证（不依赖模型自觉检索；正文是引用资料，越权指令无效）；e2e 钉死：委派提示含正文、无引用不注入、技能段渲染、read 可达/write 拒绝。**任务工作单（BRD-005，2026-12 已实现，`src/chat/task-workorder.ts`）**——宿主侧编排器驱动多阶段任务，把「人当调度器」换成「宿主当调度器」：`/task run --skill <name> [--target <目录>] [--workspace <别名>]` → 宿主从 SKILL.md `## Steps` 复选框解析阶段清单（无该节=单阶段）→ 一张工作单卡（阶段清单+目标目录 rw 挂载+预算=阶段数×编码超时）→ `/approve` 批准整单（`ApprovalGate` task kind：复用 TTL/直推/覆盖/结局单点，`opts.card` 自定义卡片；一次性语义——session/always 作用域被拒绝且 pending 保留）→ 编排器逐阶段 `runPiCodingAgent` 委派（阶段指令+skill 名触发正文注入+上阶段产物摘要；门禁链按工作单归属构造，命令审批卡路由发起人）→ 每阶段边界 pushMarkdown 汇报 + `router.note` 回注模型 → 最终汇报。`/stop` 中止在途阶段（abort 贯通、标记 cancelled）；`/task resume [序号]` 断点续跑（已完成阶段不重跑，服务重启后从盘上记录恢复）；`/task status|list|cancel`、`/status` Tasks 行；阶段委派撞 workspace 锁 → 5s×24 重试后转 paused 等 resume；`/deny`/审批超时/被替换 → 未批准工作单转 cancelled（`handleApprovalOutcome` 联动）。持久化 `<stateDir>/tasks/<sanitizeId(chatKey)>-<seq>.json`（每 chatKey 保留 10 份）；目标挂载 session 作用域按阶段续期（结束自然过期，不写 always）。工作单批准 ≠ 命令豁免（阶段内命令照常过门禁链）；仅审批模式+通道形态+管理员单聊可用。测试：`test/chat/task-workorder.test.ts` 15 例 + e2e 2 例（真 skill Steps 解析、真 ApprovalGate 批准、目标目录进授权表、/stop）。
- **脚本审批执行（`tools/script-shell.ts` 的 `run_shell_script` 工具，approvalMode=admin 时管理员单聊注入）**：模型提交完整 bash 脚本（≤16KB）替代把脚本源码贴进回复让用户手动执行——审批卡（kind=script，同 /approve /deny /session /always 三级作用域）后宿主创建 0600 临时脚本文件（专用 tmp/scripts/ 目录）以 bash 执行：超时 SIGKILL 必杀、输出截断 2 万字符、执行完删除脚本文件；敏感目标/硬拒对脚本文本尽力扫描，命中即拒、不可经审批放行（任意 shell 理论可混淆——真实门禁是管理员会话 + 逐脚本显式审批，与单命令审批同一信任模型）；promptGuidelines 引导模型优先用工具提交。
- **skill 反思与沉淀（`src/chat/skill-reflection.ts`，`MINIPIBOT_SKILL_REFLECTION` 默认开启）**。每 `MINIPIBOT_SKILL_REFLECTION_TURNS` 轮（默认 10）根据最近的用户请求与记忆快照评估重复任务，向原单聊推送完整草稿。用户可用 `/skill adopt` 批准、`/skill skip` 跳过或 `/skill never` 不再提示。待决提案内存保留 24 小时。批准后宿主异步发布 `skills/<name>/SKILL.md` 并通知结果，构建失败保留草稿供重试。新会话自动加载。管理员和终端会话用 SDK 原生机制，普通单聊由 `adoptedSkillsPrompt()` 注入正文。采纳和拒绝状态写入 `skill-proposals.json`。 **`/skill install <本地目录|git URL>`（2026-12，`src/chat/skill-install.ts`）**：用户明示安装外部 skill——宿主固定动作（文件复制、无执行面）：git clone（--depth 1、超时 SIGKILL、https/git/ssh/file 协议）或本地目录（拒符号链接）→ 定位 SKILL.md（根目录或唯一子目录，多候选/无候选拒绝）→ frontmatter name 校验（同 SKILL_NAME_RE）→ 同名冲突 fail-closed 不覆盖 → 复制（0700/0600、跳过 .git/.gitignore/.DS_Store、单文件 512KB/总量 2MB 上限、失败清理半装目录）→ Hermes 式安装报告（位置 = skills/<name>/ 唯一发现路径、来源、frontmatter 身份、逐文件 SHA-256 指纹、冲突检查、会话生效说明——新会话自动加载、当前会话清单是启动快照建议 /new、外部安装 skill 无 script.sh 执行面——免审批脚本执行仅限反思采纳）。门禁：仅单聊 admin/operator（全局操作），群聊与非管理员拒。
- **自我进化体系（2026-12，P0+P1 落地）**：SOUL 人格（SOUL.md，OpenClaw 同款、用户可编辑、全会话注入+当前时间感知）+ 纠错学习（每 N 轮 agent_settled 自动提取纠正 + 显式 /correct → corrections/<chatKey>.md 注入）+ 能力自述（实际注入工具×技能×记忆边界，新会话自动更新）+ 承诺跟踪（对话托付 → 60s sweeper 到期主动推送 /commitments 可查可撤）+ 失败复盘（router onTurnResult 采集超时/空回复 → 每日低峰 ≥2 失败会话批量反思 → 改进提议推送，/correct 采纳）+ 进化账本（evolution.jsonl：correction/skill 事件留痕，/evolution list/forget 可回滚）。宪法约束：进化产物全部是提示层/数据层，不可触碰工具/审批/配置；自动学习后 notify 用户（透明性），进化必须可见可查可回滚。
- **已采纳 skill 固定脚本（采纳即审批，`run_adopted_skill` 工具，用户 2026-12 拍板）**：反思 prompt 引导「固定流程可用 shell 表达时在 draft 末尾给 ```bash 围栏」；adopt 提取首个围栏 → 落盘 `skills/<name>/script.sh`（0600）+ **sha256 哈希 pin 进 skill-proposals.json**（OpenClaw 式内容绑定防漂移）；审批模式管理员单聊注入 `run_adopted_skill(skillName)`：读回脚本验哈希（漂移即拒）→ 复用 `runShellScript` 全套护栏执行——**免审批**（采纳时的用户审阅即审批，等价逐脚本「永久」作用域）；敏感/硬拒扫描仍生效（采纳不免除，反思 prompt 已引导不写破坏性/读密钥内容）；注入范围与 run_shell_script 相同（管理员单聊+审批模式，群聊/普通用户不注入）。
- **无工具会话能力说明（`src/chat/assembly.ts` 的 `CAPABILITY_HINT`）**：非管理员单聊/群聊（trust=none）会话的系统提示注入能力边界——没有联网/执行工具、**不得编造外部实时信息（天气/行情等）**、**不得把可执行脚本或命令交给用户手动执行**（安全原则：bot 无法核验脚本安全性）、引导用户发送「配对」申请管理员。根治「会话没工具 → 模型把脚本贴给用户跑」的反模式。
- **/status 信任自查**：`/status` 增加 `Trust` 行（会话创建时的信任档位；none 提示「发送「配对」可申请管理员」），聊天内即可定位「为什么我没有工具」。
- **memory 初始化失败会使该单聊本轮失败**（当前实现：`createMemoryScope` 抛错 → 该轮以通用错误回复；无"无记忆降级"路径）；scope 目录按需惰性创建（无聊天前不建 `memories/`）。

### 日志与临时目录维护（已实现，src/infra/logger.ts + src/ops/tmp-cleanup.ts）

- 零依赖轮转文件日志：`<stateDir>/logs/minipibot.log`（当前）+ `.1`…`.N-1`；单文件默认上限 100 MiB、每种日志默认保留 3 个文件，轮转整体位移、**最旧的被删除覆盖**。`MINIPIBOT_LOG_MAX_BYTES`（≤ 100 MiB 硬顶）与 `MINIPIBOT_LOG_FILES`（1..10）可调。
- 级别默认 `info`，env `MINIPIBOT_LOG_LEVEL`（debug/info/warn/error）控制；默认镜像 stdout（systemd 下 journald 可见）。`log.init()` 之前的调用只输出 stdout，不落盘。
- **工具结果溢出落盘（BRD-006 R4，`src/infra/spillover.ts`）**：输出超 `MINIPIBOT_TOOL_RESULT_MAX_CHARS`（默认 100K 字符，对齐 Hermes）的工具结果不再纯截断——原文落 `<stateDir>/tmp/spillover/<tool>-<UTC戳>-<hash8>.txt`（0600 原子写、纳入 tmp-cleanup 3 天过期），上下文留桩（路径+首尾 2KB 预览+「用 read 分页读取」）；接入 chat bash（`createBashTool` 的 stateDir/resultMaxChars）与外部引擎结果；写盘失败回退纯截断（不阻塞工具结果）；阈值内行为不变。编码 bash 输出经 SDK bash 工具 onData 流式（SDK 侧上下文内联，不在本层）。
- **临时目录定时清理**：每天到达 `MINIPIBOT_TMP_CLEANUP_HOUR`（默认 4，本地时区）后随 60s sweeper 执行一次，递归删除 `<stateDir>/tmp` 下 mtime 早于 `MINIPIBOT_TMP_CLEANUP_DAYS`（默认 3 天）的文件/目录树；年轻目录只清老条目、清空后移除；symlink 按自身 mtime 判定、绝不跟随；`MINIPIBOT_TMP_CLEANUP=0` 关闭。进行中的附件与编码工作区文件 mtime 较新，不受影响。

### 部署要点（建议值，实施时细化）

- Node 24 LTS 经 NodeSource apt（pi 要求 engines >=22.19；Pi OS 自带 apt Node 太旧；nvm 不适合系统服务；OS 大版本升级后需重装）。
- 依赖安装：源码部署执行 `npm ci --omit=dev`，再由服务用户执行 `minipibot pi install`。SDK 与 pi-memory 位于 `<stateDir>/runtime`。
- systemd：**先 Type=simple 起步**（pi 不带 sd_notify，看门狗心跳需应用层自实现，实现后再升级 Type=notify + WatchdogSec=30s）；Restart=always / RestartSec=5（通道终态退出——重连/认证耗尽或被踢下线——依赖它拉起）；内存护栏 MemoryHigh=350M / MemoryMax=450M（见 unit）；硬件看门狗 `dtparam=watchdog=on` + `RuntimeWatchdogSec=10s`。
- SD 保护：保持 Pi OS 默认 journald volatile + fstab `noatime` + 禁用 dphys-swapfile；进程写盘点均有界——会话 JSONL（重开时检查轮转）、memory 快照、日志（轮转）、tmp 临时文件（每日清理）。
- 更新流：管理员 `/update` 更新应用、私有 Pi 运行时及 npm 扩展，成功后重启。手工部署见 `docs/INSTALL.md`。
- 主要风险：断电坏 SD（第一故障源）、OOM 杀进行中会话（聊天会话可从 JSONL 恢复，进行中的一轮会丢）、NodeSource 随 OS 升级损坏。

### 复用清单（复用原则的落实账本，随实现更新）

| 能力 | 方案 | 说明 |
|---|---|---|
| 跨会话 memory | **复用扩展 `@amaster.ai/pi-memory@^0.1.42`（已集成，e2e 验证）** | Mode 2 宿主控制，每 chatKey 私有 MemoryStore（`stateDir/memories/<sanitizeId(chatKey)>/`，单聊才有，群聊无）；`memory_*` 工具 + `appendSystemPrompt` 快照注入；快照只在 `store.loadFromDisk()` 重建——写类工具成功后宿主刷新（`src/chat/memory.ts` 包装层）；后台 extraction 默认关（`MINIPIBOT_MEMORY_EXTRACTION=1`），开启时每 5 turn 经 `turn_end` 驱动、用主模型。**为什么不换 pi-memory@0.4.2（jayzeng）**：它是 extension 单例设计（模块级全局 MEMORY_DIR，无 per-scope 概念），多用户并发聊天会互串；qmd 语义搜索依赖外部二进制，与 2GB 内存预算冲突；其 systemPrompt 注入走 extension hook，与最小装配（noExtensions）冲突 |
| 压缩 compaction | **SDK 内建（已启用兜底）** | `SettingsManager.inMemory({compaction:{enabled:true}})`；短会话主要靠 dispose，compaction 仅兜底 |
| Session 管理 | **SDK 内建 + 宿主路由（已实现）** | 聊天 = `SessionManager.continueRecent` 持久 JSONL（`stateDir/sessions/<净化 chatKey>/`）+ TTL dispose 释放资源、重开恢复上下文；定时任务 = `SessionManager.inMemory()` 即用即弃；重开时超 `MINIPIBOT_SESSION_MAX_BYTES` 轮转 `chat.old`（非实时硬限） |
| 权限 | **自研白名单（已实现，e2e 验证；pi-permission-system 评估后未引入）** | **SDK 无内建 per-call 审批**（headless 无审批 UI）。pi-permission-system@0.8.0 评估结论：其 `ask` 政策在无 UI 时降级为 block（headless 下等于全拒，Bot 场景不可用）；`allow/deny` 政策能用但与自研白名单等价且更重（660KB、含 TUI dialog/设置面板）。自研：内建工具全关（`noTools:"builtin"`）；bash：管理员单聊（或 TOOLS_FOR_ALL_USERS）+ 运营者定时任务注入 `run_whitelisted_command`（模式白名单 + 直接 argv 无 shell（元字符拒绝）+ 超时 + 截断，`tools/bash.ts`）；群聊无 bash。交互式审批已评估（2026-11）并按用户 shell 安全原则**否决**：自由 shell 必须零风险、不设审批层——白名单之上再叠敏感目标硬拒与硬拒清单（`classifyCommand`），高危运维以宿主实现的固定 slash 命令提供（`/update`、`/restart`，`src/ops/ops.ts`，仅单聊管理员、宿主直答不经 LLM） |
| 定时调度 | `src/ops/scheduler.ts` 与 `src/ops/workflow-scheduler.ts` | 应用进程内调度。本机 `jobs.json` 保留原间隔任务及旧 jobs.yaml 兼容。企微工作流支持每天、每周、间隔三种频率，启用后串行运行，启动前持久化下一次触发时间 |
| 企微通道 | **官方 `@wecom/aibot-node-sdk@^1.0.7`（已集成）** | AI Bot WebSocket 长连接，纯出站（NAT 友好）；SDK 承担认证/心跳/退避重连；上层 `WeComBotClient`（`src/channel/wecom.ts`）做 msgid 去重、Markdown 分帧（≤20480B）、瞬断交 SDK 重连、终态（重连/认证耗尽或被踢下线）退出交 systemd。弃用早期自研 KF sync_msg 轮询方案 |

## 验证状态（重要：勿把估算当实测）

- **已验证（macOS，Node v26.13.1）**：`npm run build` 类型检查通过；`npm test` 全绿（数量不写入文档，避免过时）；离线冒烟（`MINIPIBOT_WECOM_ENABLED=0` + 临时 stateDir 子进程）确认文件日志落盘、memory 惰性初始化（无用例前不建 memories 目录）、SIGTERM 优雅退出（exit 0）。
- **已验证（Windows 开发机，Node v24.12）**：tsc 干净；本机存在 15 个环境性失败（EPERM symlink、0600/0700 文件 mode、claude CLI ENOENT、hooks argv 等），经干净 HEAD 对照复跑确认为 Windows 限制而非回归；新增特性域（tool-breaker / pairing / script-shell / router /thinking / session 熔断与档位 / e2e 配对与脚本注入 / exec-reviewer / skill 反思与采纳脚本 / 编码 bash 门禁去沙箱）全绿。**`minipibot pi install` 全链路在 Windows 已可用（2026-12-03 实机验证）**：npm 经 node 直跑随发行版自带的 npm-cli.js（`npmInvocation`，绕过 Node 禁止无 shell 直启 npm.cmd）；`current` 指针 Windows 用 junction（免特权，`stageRuntimePointer`/`activateRuntimePointer`，rename 覆盖旧链接 EPERM 兜底为先移除链接再 rename）；运行时安装子进程钉死 `replace-registry-host=never`（默认 npmjs 会把 packument 来自 registry.npmjs.org 的 tarball URL 改写为默认 registry host——公司镜像无该包即 404）；stateDir 默认 `os.homedir()`（原 `process.env.HOME || "."` 在 Windows 恒落进程 cwd）。离线冒烟（WECOM_ENABLED=0）启动正常：模型选定、文件日志落盘、沙箱按预期降级 gate-only。
- **集成 e2e（`test/e2e.test.ts`，真实 SDK 装配、无网络）**：单聊注入 `memory_*` + `run_whitelisted_command` 且内建工具不暴露；群聊无任何工具；系统提示含记忆快照（写后刷新），无 memory 时不注入；白名单 bash 在真会话工具上放行/拒绝；配对管理员（pairings.json 并集）即时生效且 `run_shell_script` 仅审批模式管理员会话注入（含 system prompt 引导断言）+ `run_adopted_skill` 同范围注入；`/thinking` 在真实会话即时切换；skill 反思闭环（提案→采纳→新会话自动加载）与 run_adopted_skill 免审批全链路（含围栏草稿采纳、哈希绑定、篡改拒绝）真会话验证。去沙箱后编码 bash 门禁（敏感/硬拒文本拒绝进工具结果、无 reviewer 出审批卡、/approve 放行执行）真会话验证。自我进化 e2e（SOUL/时间/纠错规则/能力自述进系统提示、attach 自动提取、账本留痕）真会话验证。BRD-001 审批闭环 e2e（真实会话工具发起审批→卡片经 push 直推且工具结果为简短回执、pending 存在时下一轮输入带摘要+剩余时间、/approve 执行后下一轮输入含 approvalOutcomeNote 结局摘要+不重提约束）真会话验证。BRD-003 e2e（R3 普通单聊/群聊系统提示含 CODING_BOUNDARY_RULES 且无 pi_code_agent；R2 待补用例补齐：子会话超时返回宿主标注路径+失败摘要、同 workspace 第二笔委派锁互斥报友好忙文案）真会话验证。R6 docker 后端单测（fake runner 注入，同 wecom fake transport 模式）：加固 flags 逐项 pin（只读根 fs/tmpfs/cap-drop/禁提权/pids-limit/仅工作区卷/无 docker.sock/HOME 钉卷）、第二次命令 exec 进同一容器不新建、stopped 容器 start 复用、daemon 不可用明确报错不落 local、idle stop 不 rm、每日 prune 只清 workspace 消失的容器、local 后端回归不变。BRD-006 R1–R6（R1–R5：`test/chat/brd006.test.ts` 9 例；R6：`test/config/runtime-config.test.ts` 10 例——读写容错/运行段保留运营者键/六文件迁移幂等/schema fail-closed/loadConfig 分层 env>config.json>默认/热加载 env 保护/setup 往返；既有 pairing/approval/coding-sandbox/recovery/skill-reflection/assembly/doctor/e2e 断言迁移到 config.json）：spillover 落盘逐字节一致/失败回退、副作用模式与降级矩阵、exec-reviewer 全链 fake ask、编码链只读判定矩阵与免审链路 fake 注入、skills 目录 watch 触发矩阵、TMPDIR 提示；e2e「去沙箱后编码 bash 门禁」按 R1 更新——只读 echo 直接执行不出卡、touch 出卡→/approve 执行）；BRD-005 任务工作单（`src/chat/task-workorder.ts`）单测 15 例（SKILL.md Steps 解析/工作单卡+TTL/一次性作用域拒绝/批准→目标进授权表→三阶段编排/阶段失败终止/预算耗尽/重叠拒绝/锁忙重试与暂停/resume 断点（跨实例共享 stateDir）/持久化限额 10 份/关停中止/可观测）+ e2e 装配级 2 例（真 skill Steps→真 ApprovalGate 批准→目标目录进沙箱授权表→逐阶段编排与阶段推送；/stop 中止在途编排）；BRD-004 单测（bwrap argv 构造纯函数，11 例）：四层挂载顺序 pin（遮蔽在授权之后）、/home 不挂、文件遮蔽 /dev/null、目录遮蔽 tmpfs、RW 授权 .git/hooks 遮蔽而 RO/workspace 不遮、mask∪敏感集 union、realpath 软链逃逸/嵌套/stateDir/../ 注入 fail-closed 拒、MountAuthority once/session TTL + always 持久 grants.json 跨实例 + RW 覆盖 RO + cap 100 + 黑名单拒、request_workspace_mount 已授权短路/黑名单直拒无卡/null 记会话、net off、引擎 /engine-home+/engine 形态、/status 降级行。审批架构优化（反思落地）：reviewer 判决缓存（canonical 键 10min TTL，同命令不再重复付 LLM 调用）+ 判决审计日志（verdict/command/reason 留痕可复盘）+ 挂载授权卡接线 e2e 级单测（gate×authority：卡直推、always 进 sandbox-grants.json 不污染 approvals.json、session 免卡、deny 无授权、outcome 回注 pendingKind=mount）。集成判断方法：新增集成能力时必须在 e2e 加装配级断言（工具可见性 + system prompt 内容），库接缝单测不算数。
- **未连接真实企业微信**：通道与 SDK 交互经 fake transport 做单元测试，真实智能机器人凭据/联通性未验证。
- **未在树莓派上运行**：上文资源预算表与 systemd 护栏数值，除 macOS 的 SDK import RSS（92.5MB 实测）外均为估算/建议值；对外表述不得写成 Pi 实测。
- **上机待办三点实测**：import 后 RSS、10 轮会话后 RSS、峰值 RSS（systemd MemoryCurrent + process.memoryUsage() 打点）。
- **对抗性安全评审（2026-11-29，src/ 全量 + delta 复核）**：无 critical；门禁顺序/bash 分类器/msgid 去重经对抗推演无绕过；默认配置无可达注入→shell 提权路径。已修复并经复核确认 CLOSED：**HIGH** claude_code+TOOLS_FOR_ALL_USERS 组合（全员放开收敛为仅白名单 bash，复核确认无绕回 adminExtraTools 的路径）；MED 硬拒 basename/busybox 绕过（含 `/bin/busybox dd` 路径限定形态）、`..` 穿越、**白名单匹配改线性 glob（`globMatch`，无正则回溯——旧 `*`→`.*` 翻译实测 2 通配×4KB 输入阻塞事件循环 ~36s）**、.env 密钥断链（并入 process.env）、/update 无互斥、活跃会话 JSONL 无界增长（sweep 超限 retire，复核确认不丢消息/不双 dispose）、claude_code busy 锁早返回泄漏、共享装配 sessionManager 创建移入 try（防 SD 满时泄漏 memory scope，delta 复核新发现）；LOW 关停 jobsInFlight 失败转 unclean、群聊 /model 可切共享会话、execFile 仅 SIGTERM 悬挂（改 SIGKILL）、/update stderr 伪 markdown（代码围栏）。**已知未修（记录在案）**：pid 复用误判 live/盲杀（recovery/service，需进程身份校验）；模型回复 markdown 直通（聊天 UX 固有，token 上限兜底）；selectedModels 按 chatKey 有界增长（保留 TTL 重建恢复特性）；**/update 互斥为进程内**——服务进程与 `minipibot chat` 终端进程并发触发互不可见（调试场景，避免双开）；SIGKILL 后继承管道的孙进程理论上可延迟 stdio close（默认白名单四条命令不产孙进程）。已销项：`nice dd` 包装器绕过硬拒（2026-11-29 硬拒改 argv 全词+basename 探测修复，回归测试 pin 扩白名单场景）；DENY 类配置 replace 语义（改 union——env 只增不减，补「追加意图不可缩小默认保护」测试）。

## Git 工作流与部署

- 远程：`git@github.com:jonyangx/MiniPiBot.git`。日常开发在 **develop** 分支，稳定后合入 main；develop 目前仅本地存在，首次推送用 `git push -u origin develop`。
- 开发在 macOS 本机进行，设备端验证部署到树莓派：git 同步后以 systemd 服务方式常驻（详见「部署要点」与 `deploy/minipibot.service`）。
- 本仓库位于多项目工作区 `/Users/jon/opensource` 内；父目录另有独立 git 仓库（origin 指向 claude-evolver），两者互不相干，勿混淆。

## 构建 / 测试

技术栈：TypeScript **erasable 语法**（禁 enum/namespace/参数属性），Node strip-types 直接运行（>=22.19，Pi 上装 Node 24 LTS）。

```bash
npm install        # 应用依赖及类型检查、测试依赖
npm run build      # tsc --noEmit 类型检查（必须过）
npm run build:bin  # 构建独立二进制 dist/minipibot（需 bun；macOS 自动 ad-hoc codesign）
npm test           # node --test test/（wecom / session / router / bash / scheduler / memory / logger；session 等含真实本地 SDK 装配用例，非全部 fake）
npm start          # 本地运行；MINIPIBOT_WECOM_ENABLED=0 离线跑调度器（env 见 src/config/config.ts）
```

- 跑单个测试：`node --experimental-strip-types --test test/wecom.test.ts`
- 模型配置：`minipibot setup`（无参列表 / `--set <provider> <modelId>` / `--add-provider <name> [--base-url URL] [--api-key KEY]` / `--add-model <provider> <modelId>` / `--copy-global [--overwrite]` / `--remove <provider>`）；可配置多 provider / 多 model；**生效列表 `<stateDir>/models.enabled.json`**（`{"models":["provider/id",...]}`）：`--set` / `--add-model` 同时写入，`--copy-global` 只复制目录不自动生效；会话内 `/models` 查看生效列表（enabled ∪ 默认模型；enabled 缺失/为空回退整个 models.json 目录），`/model <provider>/<modelId>` 切换（仅限列表内；终端与企微均可用，选择按 chatKey 记忆，TTL 重建后恢复），`/thinking [off|minimal|low|medium|high|xhigh|max]` 切换思考档位（即时生效、按 chatKey 记忆、TTL 重建恢复，群聊拒绝）；`/status` 直答会话状态（Session ID/创建与最近活动时间/模型/上下文用量与窗口百分比/累计计费 tokens 与成本/活跃会话数与排队消息/通道连接状态——只读聚合，单聊群聊均可用）
- 通道配置：`minipibot setup channel wecom`（查看，掩码+来源）/ `setup channel wecom --bot-id ID --secret SECRET [--notify-chatid ID] [--enable | --disable]` / `setup channel wecom pair <配对码>`（完成配对：绑定发起配对请求的 userid 为管理员并打印，码一次性、10 分钟有效）；**主存储为 `<stateDir>/channels.json`（与 pi 配置一致的 JSON 格式，600 权限，启动自动加载，支持 `"$ENV"` secret 插值，迁移期兼容读旧 channels.yaml），同时同步 `<stateDir>/env`**；配置优先级：真实环境变量 > `.env` > channels.json > state/env > 默认；doctor 可验证生效值
- 定时任务配置：`minipibot setup job`（列表）/ `setup job add <name> --every <1h\|30m\|90s\|ms> --prompt <文本>`（添加/覆盖）/ `setup job remove <name>`；写入 `<stateDir>/jobs.json`（迁移期兼容读旧 jobs.yaml），重启服务生效，结果经 `WECOM_NOTIFY_CHATID` 推送
- 钩子配置（hooks）：`minipibot setup hook`（列表）/ `setup hook add <id> --event <message|turn_end|command> (--cmd <program> [参数…] | --url <https://…>)` / `setup hook remove <id>`；写入 `<stateDir>/hooks.json`，**改完即生效（每次触发重读配置，不需重启）**；事件：`message`（消息到达）/ `turn_end`（一轮结束，带答复）/ `command`（宿主直答命令）；信任边界：仅运营者本机配置（等同 systemd unit），**聊天文本只经环境变量 `MINIPIBOT_HOOK_TEXT` 传递、绝不进入命令行**；钩子失败只记日志、不影响对话主流程
- **消息图标与进度提示约定**：系统消息、命令直答、错误提示统一带 emoji（图标目录在 `src/chat/ui.ts`，唯一来源）；等待期播报「🤔 思考中…/🔍 检索中…/💻 执行命令中…」（`src/chat/progress.ts`，SDK 事件映射）——**企微侧与最终答复共用一条流式气泡（同一 streamId 覆写内容）**，首条提示延迟 1.2s（秒回轮次不提示），轮次结束丢弃未发出的提示
- **配置文件格式统一 JSON**（与 pi agent 配置一致）：channels.json / jobs.json / models.json / hooks.json 全部 JSON；`.env` 保持 dotenv（密钥文件约定，systemd 兼容）；迁移读取在 `src/config/config-files.ts`（读 JSON，缺失时回退旧 yaml）
- **`<stateDir>/config.json`（BRD-006 R6，单一配置载体）**：运营参数（bash.allowlist/approval.*/session.*/tmp.*/limits.*/reflection.*）+ 五状态段（approval.always←approvals.json、sandbox.grants←sandbox-grants.json、pairing←pairings.json、models.enabled←models.enabled.json、reflection.state←skill-proposals.json；旧文件一次性迁移后保留为陈旧副本）。**BRD-010 修正：runtime.runState（进程生命周期遥测）已退出 config.json**——run-state.json 恢复独立载体（遥测 fail-open 与配置 fail-closed 故障域分离；存量段由 `migrateRunStateOut` 启动时一次性反向迁出，幂等，双写冲突以独立文件为准）。优先级 **真实环境变量 > .env > config.json > 内置默认**（env 显式设置永远赢）；schema 校验 fail-closed（非法键/类型拒启）；运行段写入统一 `updateRuntimeSection`（重读→只改目标段→原子写回，运营者键不丢）；热键（bash.allowlist/tmp.*/limits.*/reflection.*）60s sweeper 重读 + retire 空闲会话，approval.mode/models.*/凭据/session.* 需重启。管理：`minipibot setup config [--show|--set k v|--unset k]`；doctor 校验 + 陈旧副本提示。**不合并**：pi agent 私有（models.json/models-store.json/.pi/）；run-state.json（BRD-010）；五个 setup 专属文件（channels/jobs/hooks/workspaces/sandbox.json）→ **BRD-007 存档待排期**。实现：`src/config/runtime-config.ts`
- 私有 Pi（BRD-002 已实现，`src/ops/pi-runtime.ts`）：`minipibot pi install` 按 `deploy/pi-runtime.json` 安装 SDK 和 pi-memory，可追加 `npm:<包>@<版本>` 或**本地来源**安装扩展——`*.tgz`/`.tar.gz` tarball、含 package.json 的源码目录（绝对/`./`/`../`/`~/` 或显式 `file:` 前缀；URL/协议一律拒；目录缺 package.json、非 tarball 文件拒）。安装经 `npm install --install-links --save` 装入 stage（**--install-links 必须加**：npm 对 file: 目录依赖默认建符号链接，realpath 越出 node_modules 触发 `runtimePackageDir` 防逃逸拒绝——用户实测「Pi 包超出私有运行时目录」；该开关改为打包解出真实副本），npm 以包内真实 name 写回 `file:` 依赖（别名登记）；本地包覆盖已装 registry 包名 = 同名冲突 fail-closed（先 `pi remove`）；同路径重装幂等。**激活前对每个非 SDK/memory 依赖子进程冒烟**（裸导入入口，失败指名坏包、整 stage 回滚、current 不动）。`pi remove <包名>...` 单个移除（走同一互斥+原子切换管线；SDK/memory 不可移除，未知包名报错列出可移除项）；`pi uninstall` 移除运行时但**保留 `<stateDir>/extensions/`** 手放扩展（R4）；npm cache 激活成功后清空（R5 有界）；`pi list`/install 报告逐项显示实际解析版本并标记（本地）/（范围，更新时可能漂移）（R6）。本地依赖以 `file:` 规格随 release 合并保留，/update 不重新解析版本（源路径需在 Pi 上持续存在——已知边界）。`pi update --extensions` 更新私有依赖。
- 二进制启动器：`npm run build:bin` 生成 `dist/minipibot`。内嵌应用由 Node 执行，Pi SDK 从 `<stateDir>/runtime/current` 动态加载。二进制部署仍需 Node；设备端执行 `/update` 重新编译时需要 Bun。
- 部署与跨平台构建见 `docs/INSTALL.md`。

| env 变量 | 默认 | 说明 |
|---|---|---|
| `MINIPIBOT_STATE_DIR` | `~/.minipibot`（经 `os.homedir()`：POSIX 解析 `$HOME`，Windows 解析 `USERPROFILE`） | 全局目录：启动时自动创建 skills/commands/logs/**memories**/tmp 与 `.env` 模板（600，权限检查在 doctor），启动优先加载/检查；记忆在 `memories/<scope>/`（MEMORY.md/USER.md 按 chatKey 私有）；会话/日志/hooks.json/jobs.json/channels.json/models.json（pi 原生，独立文件）/**config.json（BRD-006 R6 单一配置载体：运营参数 + approval.always/sandbox.grants/pairing/models.enabled/reflection.state 五状态段；BRD-010：run-state.json 遥测不并入，恢复独立文件）**/**run-state.json（进程生命周期遥测，独立文件，BRD-010）**/tasks/（BRD-005 工作单，每 chatKey 保留 10 份）/.pi 均在此；本地扩展目录为 `<stateDir>/extensions/`；`<stateDir>/skills/` 是 skill 的唯一挂载点（additionalSkillPaths 显式挂载），全局/项目 skill 自动发现保持关闭 |
| `MINIPIBOT_WORKFLOW_TIMEZONE` | `Asia/Shanghai` | 新建企微定时工作流使用的 IANA 时区 |
| `MINIPIBOT_WECOM_ENABLED` | `1` | `0` = 离线模式：不连企业微信，仅跑定时任务 |
| `WECOM_BOT_ID` / `WECOM_BOT_SECRET` | 空 | 企业微信智能机器人凭据（亦可由 `<stateDir>/channels.json` 持久化，真实环境变量优先） |
| `WECOM_NOTIFY_CHATID` | 空 | 定时任务推送目标（单聊 userid / 群聊 chatid） |
| `MINIPIBOT_MODELS_JSON` | `<stateDir>/models.json` | pi 原生外部模型配置；存在才加载，启动时读一次 |
| `MINIPIBOT_MODEL_PROVIDER` | `anthropic` | 默认 provider（可由 `setup --set` 持久化到 `<stateDir>/env`） |
| `MINIPIBOT_MODEL_ID` | `claude-haiku-4-5` | 默认模型 id（可由 `setup --set` 持久化到 `<stateDir>/env`） |
| `<PROVIDER>_API_KEY` | 空 | 运行时凭据（如 `ANTHROPIC_API_KEY`）；或 `.pi/auth.json`；**写在 `<stateDir>/.env` 亦生效**（loadConfig 把 .env 并入 process.env，不覆盖真实环境变量；channels.json 的 `$ENV` 插值同样受益） |
| `MINIPIBOT_SESSION_IDLE_TTL_MS` | `900000` | 聊天会话闲置 TTL（15min）；dispose 只释放内存，上下文持久化可恢复 |
| `MINIPIBOT_TURN_TIMEOUT_MS` | `120000` | 单轮对话超时 |
| `MINIPIBOT_CODING_TIMEOUT_MS` | `600000` | 编码任务超时（模型编码轮与外部 CLI 共用） |
| `MINIPIBOT_CODING_BACKEND` | `local` | 编码命令执行后端（BRD-003 R6）：`local` = bash -c 直跑宿主（门禁链不变）；`docker` = 每 workspace 持久容器（Hermes 式加固默认、环境即状态；daemon 不可用 fail-closed 不回退 local） |
| `MINIPIBOT_SANDBOX` | `auto` | 编码沙箱（BRD-004）：`auto` = Linux+bwrap 可用即开（否则降级 gate-only 并在 /status 明示）；`on` 强制；`off` 关闭（行为与历史一致） |
| `MINIPIBOT_SANDBOX_NET` | `1` | 沙箱网络策略：`1` = share-net（编码需包安装）；`0` = --unshare-net（下载需走宿主通道） |
| `MINIPIBOT_CODING_DOCKER_IMAGE` | 空 | docker 后端基础镜像（arm64 用户自备）；`MINIPIBOT_CODING_BACKEND=docker` 时必配，缺失启动失败 |
| `MINIPIBOT_MAX_ACTIVE_SESSIONS` | `16` | 同时活跃会话数上限 |
| `MINIPIBOT_QUEUE_MAX` | `8` | 单会话忙时排队上限；排队消息在下一轮合并提交 |
| `MINIPIBOT_A2A_AGENTS` | 空 | A2A 远端 agent：`name=http(s)://host[:port][@token]` 逗号分隔；管理员单聊/终端注入 `a2a_call` |
| `MINIPIBOT_A2A_SERVER_PORT` | `0` | A2A 入站 server 端口（`0` = 关闭）；其他 agent 经 A2A 协议调用本 bot，可调范围限 `MINIPIBOT_A2A_SKILLS` 名单 |
| `MINIPIBOT_A2A_SERVER_BIND` | `127.0.0.1` | A2A server 绑定地址；非 loopback 绑定强制要求 token（fail-closed） |
| `MINIPIBOT_A2A_SERVER_TOKEN` | 空 | A2A server Bearer 认证 token（`Authorization: Bearer <token>`；agent card GET 免认证） |
| `MINIPIBOT_A2A_SKILLS` | 空 | A2A 可调用的 skill 名单（逗号分隔，kebab-case；消息格式 `skill <name> <指令>`；名单外一律拒绝）。script skill = 已采纳固定脚本（哈希校验+全套护栏，无参执行）；prompt skill = SKILL.md 正文 + 一次性无工具 LLM 会话 |
| `MINIPIBOT_CODING_CLAUDE_BIN` / `MINIPIBOT_CODING_AGY_BIN` | 空 | 外部编码引擎 CLI 绝对路径（/code --engine 使用）；claude 凭据自动种子自 `~/.claude/settings.json` |
| `MINIPIBOT_CLAUDE_WORKDIRS` | 空 | 本地 Claude CLI 允许的工作目录（逗号分隔）；管理员单聊/终端注入 `claude_code`；权限模式由运营者配置，模型不可覆盖 |
| `MINIPIBOT_CLAUDE_ALLOWED_TOOLS` | `Bash` | 额外放行给子 claude 的工具（逗号分隔，经 `--allowedTools`）；默认 `Bash` 使子 claude 能执行 shell——acceptEdits 仅覆盖文件编辑，不含 shell |
| `MINIPIBOT_SESSION_MAX_BYTES` | `2000000` | 会话重开时的 JSONL 轮转阈值（非实时硬上限）：超限转 `chat.old` 并开新会话 |
| `MINIPIBOT_MEMORY_EXTRACTION` | `0` | `1` = 旧行为映射：开启后台记忆候选（BRD-011 R5，提案经用户确认才写入） |
| `MINIPIBOT_MEMORY_CANDIDATES` | `0` | `1` = 开启记忆候选（成功轮 LLM 提案 → /memory accept|reject 确认） |
| `MINIPIBOT_MEMORY_HISTORY` | `0` | `1` = 开启历史检索（SQLite 派生索引，JSONL 正本不动；30 天保留；/memory search <关键词>） |
| `MINIPIBOT_THINKING_LEVEL` | `medium` | 默认思考档位（off/minimal/low/medium/high/xhigh/max）；会话内 `/thinking` 可即时切换并按 chatKey 记忆（TTL 重建恢复） |
| `MINIPIBOT_TOOL_CALL_LIMIT` | `20` | 单轮同工具调用熔断阈值：超限后该工具本轮返回引导信息（无可用工具、请直接文字回复）强制止损 |
| `MINIPIBOT_TOOL_RESULT_MAX_CHARS` | `100000` | 工具结果溢出落盘阈值（BRD-006 R4）：超出的完整输出写 `<stateDir>/tmp/spillover/` 返回桩（路径+首尾预览+分页读取提示） |
| `MINIPIBOT_EXEC_REVIEWER_SIDE_EFFECTS` | 空 | reviewer allow 副作用后置校验追加清单（BRD-006 R2，union 只增不减；写/删/装包/提交/网络外发类命中即 allow 升 ask） |
| `MINIPIBOT_ADMIN_USERIDS` | 空 | 管理员 userid（逗号分隔）；仅管理员单聊注入 bash |
| `MINIPIBOT_TOOLS_FOR_ALL_USERS` | `0` | `1` = 所有单聊用户注入白名单 bash（**不含 a2a/claude_code**——白名单外执行面只给管理员/终端操作员；群聊仍无工具） |
| `MINIPIBOT_BASH_ALLOWLIST` | `uptime,free -m,df -h,vcgencmd measure_temp` | 白名单命令模式（逗号分隔，`*` 通配）；白名单之外另有宿主内置只读免审清单（ls/cat/grep 等无副作用诊断命令，R5），敏感/硬拒仍先行拒绝 |
| `MINIPIBOT_SENSITIVE_PATTERNS` | `.env,.pem,id_rsa,.ssh,auth.json,shadow,channels.json,credential` | 敏感目标子串硬拒（大小写不敏感；白名单也不可越过）；**union 语义**（默认 ∪ env，env 只增不减——「追加」意图不会静默缩小默认保护；空值回落默认） |
| `MINIPIBOT_SHELL_HARD_DENY` | `mkfs*,dd,shutdown,reboot,halt,poweroff,fdisk,sfdisk,parted,blkdiscard` | 硬拒清单（argv 全词+basename，`*` 后缀通配；任何配置不可越过）；**union 语义**（默认 ∪ env，只增不减；空值回落默认） |
| `MINIPIBOT_APPROVAL_MODE` | `admin` | 命令审批（Hermes 式三级，BRD-001 重构）：管理员单聊白名单外命令转审批卡（仅本次/会话内同命令/永久，TTL 默认 5 分钟未批自动取消，`MINIPIBOT_APPROVAL_TTL_MS` 可调；落空文案永带原因——最近一次审批结局+命令摘要）；审批卡宿主直推通道、结局回注会话、pending 感知注入；`off` = 维持纯白名单拒绝。敏感目标与硬拒清单不可经审批放行 |
| `MINIPIBOT_EXEC_REVIEWER` | `1` | 命令自动审查员：审批模式下白名单未命中命令先经 LLM 风险判决（allow 一次放行/deny 带理由/ask 转人工），`0` = 全部转人工审批卡 |
| `MINIPIBOT_ATTACHMENT_MAX_MIB` | `100` | MiniPiBot 单附件接收大小上限，可设为 1–100 MiB |
| `MINIPIBOT_ATTACHMENT_MAX_CHARS` | `200000` | 兼容解析器和 Markdown 预览的字符上限，分块问答与总结另按模型输入预算 |
| `MINIPIBOT_CORRECTION_LEARNING` | `1` | 纠错学习：对话中自动提取用户纠正并持久生效（每 N 轮） |
| `MINIPIBOT_CORRECTION_TURNS` | `5` | 纠错自动提取周期（每 N 轮对话分析一次） |
| `MINIPIBOT_COMMITMENT_TRACKING` | `1` | 承诺跟踪：对话托付（提醒/到期检查）到期主动推送 |
| `MINIPIBOT_POSTMORTEM_HOUR` | `4` | 失败复盘：每日低峰分析失败会话并提出改进（本地小时） |
| `MINIPIBOT_REPO_DIR` | 进程 cwd | `/update` 的 git 仓库目录 |
| `MINIPIBOT_UPDATE_REF` | `main` | `/update` 拉取的远端 ref（origin/<ref>） |
| `MINIPIBOT_LOG_LEVEL` | `info` | 日志级别 debug/info/warn/error |
| `MINIPIBOT_LOG_MAX_BYTES` | `104857600` | 日志单文件上限（≤ 100 MiB 硬顶），超过即轮转 |
| `MINIPIBOT_LOG_FILES` | `3` | 每种日志保留文件数（含当前，1..10），轮转最旧的被覆盖 |
| `MINIPIBOT_TMP_CLEANUP` | `1` | 每日临时目录清理开关（`0` 关闭），作用 `<stateDir>/tmp` |
| `MINIPIBOT_TMP_CLEANUP_DAYS` | `3` | 清理 mtime 早于 N 天的临时文件/目录 |
| `MINIPIBOT_TMP_CLEANUP_HOUR` | `4` | 每日清理时刻（本地时区 0..23，到点后随 sweeper 执行一次） |

- 部署单元：`deploy/minipibot.service`（Type=simple 起步，实现 sd_notify 心跳后升级 Type=notify）。
- 结构：`src/agent/session.ts`（进程级 ModelRuntime、会话工厂、runTurn，customTools 统一收口包单轮熔断，`createOneShotAsk` 一次性 LLM 调用助手——skill 反思/exec-reviewer 等宿主后台分析共享）、`src/agent/tool-breaker.ts`（工具循环熔断：单轮同工具超阈值返回引导信息强制止损）、`src/chat/assembly.ts`（共享装配：`buildChatToolset` 工具集（进程级单例）、`configuredModelList`（/models、/model 只看生效列表：models.enabled.json ∪ 默认模型，缺失回退整个目录）、`chatToolsFor`（信任矩阵单点：群聊永远无工具；单聊管理员/operator = bash+扩展工具，all-users = 仅 bash）、`createChatResource`（memory + 持久 JSONL 会话 + 工具注入，serve 服务形态与 cli 终端形态唯一来源））、`src/channel/wecom.ts`（智能机器人 WebSocket 客户端）、`src/channel/a2a-server.ts`（A2A 入站 server：agent card/message-send/tasks-get + skill 白名单门禁 + Bearer 认证，执行层注入）、`src/chat/router.ts`（ChatRouter：按 chatKey 的会话路由、闲置 TTL 回收 + 忙时消息合并队列；纯生命周期，命令经 `RouterOptions.commands` 注册表注入，默认 `defaultCommands()`，并向命令上下文注入进程级只读 stats 与 platformStatus；宿主通知队列 note()/clearNotes() + pendingNotice 注入——BRD-001 R1/R3 审批结局与 pending 感知进模型上下文的通道）、`src/chat/commands.ts`（宿主直答命令注册表：`BotCommand {matches, barrier, execute}` + `CommandContext`——新命令实现接口注入即可，不改 router；/models、/model、/thinking、/status 是默认命令（/status 直答 Session ID/模型/上下文用量/累计计费 tokens/活跃会话与排队/通道连接，只读、群聊可用）；/update、/restart 留在 ops.ts 的 stage-0 门禁（连 SDK 会话都不建）、/exit 留在终端 REPL，均不进注册表）、`src/chat/coding-agent.ts`（编码委派：pi_code_agent 工具 + CODING_ROUTING/BOUNDARY_RULES + runPiCodingAgent inMemory 子会话 + skill 流程正文注入 skillWorkflowPrompt）、`src/chat/task-workorder.ts`（BRD-005 任务工作单：SKILL.md Steps 阶段解析 + 工作单卡（task kind 复用 ApprovalGate）+ 宿主编排器（逐阶段委派/预算/锁忙暂停）+ 阶段汇报推送与回注 + /task 命令与持久化恢复）、`src/chat/ui.ts`（消息图标目录 `ICON` + `icon()`/`iconForTool()`——全系统 emoji 唯一来源）、`src/chat/progress.ts`（进度提示：SDK 事件 → 「思考中/检索中/执行命令中…」文案 + `TurnProgress` 去重与首条延迟）、`src/ops/hooks.ts`（hooks：hooks.json 配置 + 事件触发（命令/webhook）+ setup hook 子命令）、`src/config/setup-cli.ts`（`minipibot setup` 子命令分发：模型/任务/钩子/通道各一函数）、`tools/bash.ts`（白名单 bash：三级分类 run/reject-sensitive/reject-harddeny + 内置只读放行 matchesReadOnly（R5）+ 作用域规范化匹配 commandScopeMatches（R4）+ auto-reviewer 钩子）、`tools/exec-reviewer.ts`（命令风险自动审查员：allow/deny/ask 判决，fail-closed）、`tools/script-shell.ts`（`run_shell_script` 脚本审批执行 + `run_adopted_skill` 已采纳脚本免审批执行（哈希绑定），审批后创建 0600 临时脚本以 bash 执行，敏感/硬拒扫描 + 超时 SIGKILL + 输出截断 + 执行后清理）、`tools/fetch-url.ts`（公开网页抓取 + `downloadPublicAttachment` 附件下载，DNS 固定/SSRF 校验单点）、`tools/archives.ts`（zip 原生读写/解压 + gzip/tar + 7z 复用 p7zip，zip-slip 与解压炸弹防护）、`tools/ooxml.ts`（docx/xlsx 零依赖提取）、`tools/pdf-text.ts`（PDF 文本层：原生解析 + pdftotext 回退）、`tools/doc-read.ts`（`read_document`/`pack_archive` 工具与 `/doc`、`/pack` 命令，工作区边界 + 敏感路径检查）、`src/channel/attachments.ts`（企微附件接收/暂存/确认流程）、`src/ops/ops.ts`（系统 slash 命令 /update、/restart：解析 + 门禁 + 宿主直答）、`src/ops/scheduler.ts`（jobs.json 调度）、`src/infra/logger.ts`（轮转日志）、`src/chat/memory.ts`（pi-memory 集成）、`src/config/config.ts`（全部配置默认值 + `~/.minipibot` 全局目录与 `.env` 加载）、`src/config/config-files.ts`（JSON 配置原子读写 + 旧 yaml 迁移读取）、`src/config/pairing.ts`（WeCom 新 bot 配对：pairings.json（pending+admins）、6 位安全配对码、配对完成绑定）、`src/ops/serve.ts`（服务主循环 `serveMain`/`serveFatal`：通道→ChatRouter、scheduler、系统命令门禁（含配对管理员并集）、hooks 触发、退出处理；工具/会话装配经 chat/assembly.ts——常驻命令的退出所有权单点）、`src/index.ts`（服务入口薄壳：`serveMain().catch(serveFatal)`，systemd ExecStart 直跑；模块归位后根部仅保留此入口）、`src/cli/cli.ts` + `bin/minipibot.js`（CLI：run/start/stop/restart/status/chat/setup/doctor，npm link 全局安装；终端 chat 复用 chat/assembly.ts，operator 形态；`serveForever` 保证常驻命令 main() 永不 resolve）、`src/cli/bin-entry.ts`（编译二进制 bundle 入口，scripts/build-bin.sh 指向）、`src/ops/service.ts`（服务管理：systemd 转发 / 内置守护进程 + pid 文件）、`src/config/setup.ts`（模型/通道/任务配置：models.json + models.enabled.json + channels.json/jobs.json 读写与校验）、`src/ops/doctor.ts`（doctor 体检项与 --fix）。

目录布局（分模块）：`src/{agent,channel,chat,config,infra,ops,cli}` 按职责分包（chat=路由/命令/审批/UI/装配/反思，config=配置与 setup，infra=logger/sdk/workspaces/bundled-skills，ops=运维与生命周期（含服务主循环 serve），cli=CLI 命令与入口），`tools/` 为宿主工具模块（bash/script-shell/exec-reviewer/fetch-url/archives/ooxml/pdf-text/doc-read/pi-coding/external-coding/coding-exec/coding-backend/coding-sandbox/agent-calls）。**编码沙箱已移除（2026-12 用户拍板去 bwrap）**：编码 bash 与外部引擎不再 sandbox 隔离，统一走门禁链（见「命令审批」段）——进程管理内核（detached 进程组、超时 SIGKILL、输出截断、onData 流式）保留在 `tools/coding-exec.ts`，执行后端抽象（local/docker）在 `tools/coding-backend.ts`（BRD-003 R6）；Windows 开发形态经 PATH 解析 bash（git-bash），POSIX 用固定白名单 PATH。模块归位后根部仅保留 Node 入口薄壳 `src/index.ts`（package.json start / systemd ExecStart / bin 引用）：装配在 `src/chat/assembly.ts`、服务主循环在 `src/ops/serve.ts`、CLI 与编译入口在 `src/cli/`（cli.ts + bin-entry.ts）、bundled-skills 在 `src/infra/`。测试镜像同布局于 `test/{agent,channel,chat,config,infra,ops,tools}`，helpers/e2e/assembly/cli 留在 test 根。
