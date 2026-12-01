# 核心模块

## 文档范围与基线

源码基线 `4eed665928e6`（2026-11-30），单系统首次生成。`observed` 表示已核对的实现或配置，`approved_intent` 表示项目记录的已确认意图，`inferred` 表示从基础事实得到的推导，`unknown` 表示证据缺口。

[部署手册](../INSTALL.md)

[api_index](indexes/api_index.json) · [architecture_analysis_index](indexes/architecture_analysis_index.json) · [decision_index](indexes/decision_index.json) · [flow_index](indexes/flow_index.json) · [integration_index](indexes/integration_index.json) · [module_index](indexes/module_index.json) · [ownership_index](indexes/ownership_index.json) · [runtime_index](indexes/runtime_index.json) · [schema_index](indexes/schema_index.json) · [security_index](indexes/security_index.json)

## 业务能力与模块边界

<a id="chat-role-matrix"></a>
**`observed`** 群聊固定无装配工具和私有记忆。每个单聊按会话 key 装配私有记忆，普通单聊仅在全用户工具开关开启时额外得到白名单 Bash。管理员单聊和本机 operator 额外得到白名单 Bash、公开网页工具、配置后才注入的 A2A、文档与打包工具及 Pi 工作区编码工具，并允许加载扩展。外部编码引擎通过宿主 /code 选择。

来源: src/chat/assembly.ts:32 (buildChatToolset) [查看源码](../../src/chat/assembly.ts#L32)；来源: src/chat/assembly.ts:85 (trustFor) [查看源码](../../src/chat/assembly.ts#L85)

<a id="chat-scheduler-turns"></a>
**`observed`** 调度任务为每次执行创建独立会话，关闭扩展并只注入共享白名单 Bash 工具。轮次使用普通超时，服务持有企微客户端且配置了通知目标时尝试推送 Markdown，未检查当前连接状态。缺少客户端或通知目标时把结果写入日志。推送失败进入调度器错误日志。会话在 finally 中释放，在途任务由服务跟踪以供关停等待。

来源: src/ops/serve.ts:150 (scheduler report) [查看源码](../../src/ops/serve.ts#L150)；来源: src/ops/serve.ts:144 (serveMain) [查看源码](../../src/ops/serve.ts#L144)

## 模块职责说明

<a id="chat-router-capacity"></a>
**`observed`** ChatRouter 用 chatKey 管理会话槽。同一 key 的创建和轮次串行，不同 key 可并行。活跃槽到上限时先回收最近最少使用且无挂起轮次的槽，找不到候选即回繁忙。会话创建失败会移除失败槽，后续消息可重建。

来源: src/chat/router.ts:125 (handle) [查看源码](../../src/chat/router.ts#L125)；来源: src/chat/router.ts:190 (startRun) [查看源码](../../src/chat/router.ts#L190)

<a id="data-session-assembly"></a>
**`observed`** 会话使用内存设置，关闭缓存保温和 thinking，启用压缩及最多三次重试。资源加载器关闭默认自动发现，显式传入的受管理扩展和 stateDir/skills 挂载受调用选项控制。SDK 内建工具关闭，宿主注入自定义工具和可选记忆工具。未传 SessionManager 时使用内存会话，定时任务每次创建并在结束时释放。

来源: src/agent/session.ts:148 (createBotSession) [查看源码](../../src/agent/session.ts#L148)；来源: src/ops/serve.ts:146 (serveMain) [查看源码](../../src/ops/serve.ts#L146)

<a id="run-jobs"></a>
**`observed`** setup job 管理 jobs.json，运行端在服务启动时读入，JSON 缺失时兼容 jobs.yaml，读取或解析异常回退为空列表。调度器用定时器按任务名防重入并隔离异常。每次任务开内存会话，有企微客户端与通知目标时推送结果，其余情况输出到终端。

来源: src/config/setup-cli.ts:120 (setupJob) [查看源码](../../src/config/setup-cli.ts#L120)；来源: src/config/setup.ts:633 (addJob) [查看源码](../../src/config/setup.ts#L633)

<a id="run-bundled-skill"></a>
**`observed`** 私有运行时安装调用宿主安装器，把内置网页阅读技能写入 `skills/fetch-url/SKILL.md`，独占创建并保留已存在的文件。会话资源加载器按选项显式挂载状态目录的 `skills/`。显式挂载技能时，未授予 `webAccess` 的会话只过滤名为 `fetch-url` 的技能，其余已挂载技能仍可见。网页工具则按会话信任配置单独注入。

来源: src/ops/pi-runtime.ts:125 (installRuntime) [查看源码](../../src/ops/pi-runtime.ts#L125)；来源: src/ops/pi-runtime.ts:143 (installRuntime) [查看源码](../../src/ops/pi-runtime.ts#L143)

## 代码结构图

<a id="shared-layout"></a>
**`observed`** 本仓库只有一个根 npm 包。源码服务入口和 CLI 入口对应同一产品；`src/` 的 agent、channel、chat、config、infra、ops 是进程内模块，根 `tools/` 是宿主能力代码。开发验证通过根包脚本执行。

来源: package.json:2 (npm package) [查看源码](../../package.json#L2)；来源: src/index.ts:1 (service entry) [查看源码](../../src/index.ts#L1)；来源: AGENTS.md:204 (结构) [查看项目记录](../../AGENTS.md)；[关联条目](01_SYSTEM_OVERVIEW.md#shared-layout)

```mermaid
flowchart LR
    Entry[serve 或 CLI] --> Assembly[assembly]
    Entry --> Router[chat/router]
    Assembly --> Agent[agent/session]
    Assembly --> Memory[chat/memory]
    Assembly --> Tools[宿主工具]
    Router --> Commands[chat/commands]
    Agent --> SDK[infra/sdk]
```

## 模块依赖与边界契约

<a id="chat-command-registry"></a>
**`observed`** 默认 ChatRouter 注册表包括 /models、/model、/status、/new、/work、/code、/fetch、/doc、/pack。网页命令还匹配 /skill:fetch-url 及指定句式的公开 URL 请求。这些处理器都是队列屏障，路由在会话资源准备完成后执行首个匹配项。

来源: src/chat/router.ts:112 (constructor) [查看源码](../../src/chat/router.ts#L112)；来源: src/chat/router.ts:174 (findCommand) [查看源码](../../src/chat/router.ts#L174)

<a id="run-private-sdk-loading"></a>
**`observed`** SDK 和 pi-memory 从 <stateDir>/runtime/current 指向的私有发布目录动态加载，加载器校验包入口的真实路径并把 Pi agent 目录设为 <stateDir>/.pi。当前发布按进程和状态目录固定，PID 使用记录协助保留仍在使用的发布。只有 Node 测试上下文且 MINIPIBOT_TEST_SDK=1 时才允许回退至应用依赖。

来源: src/infra/sdk.ts:15 (currentRuntime) [查看源码](../../src/infra/sdk.ts#L15)；来源: src/infra/sdk.ts:66 (pruneOldRuntimes) [查看源码](../../src/infra/sdk.ts#L66)

## 架构不变量与执行点

<a id="invariant-chat-trust"></a>
**`inferred`** 群聊与单聊的信任差异在装配时决定，并由审批及附件各自的宿主入口补充。定时任务另用运营者配置的工具集。

来源: src/chat/assembly.ts:32 (buildChatToolset) [查看源码](../../src/chat/assembly.ts#L32)；来源: src/channel/attachments.ts:107 (receive) [查看源码](../../src/channel/attachments.ts#L107)；[关联条目](01_SYSTEM_OVERVIEW.md#invariant-chat-trust)

<a id="invariant-session-key"></a>
**`inferred`** 同一 chatKey 的队列和持久会话目录以各自稳定的键关联。等待轮次稳定结算才可提交下一批，空闲回收后重开仍使用同一目录。

来源: src/chat/router.ts:125 (handle) [查看源码](../../src/chat/router.ts#L125)；[关联条目](01_SYSTEM_OVERVIEW.md#invariant-session-key)

<a id="invariant-state-update"></a>
**`inferred`** JSON 文件替换提供单文件提交点。频道和默认模型配置跨文件写入，故障恢复时应分别核对各自文件的有效配置。

来源: src/config/setup-cli.ts:178 (setupChannel) [查看源码](../../src/config/setup-cli.ts#L178)；来源: src/config/setup-cli.ts:79 (setupModel) [查看源码](../../src/config/setup-cli.ts#L79)

## 关键业务流程

<a id="path-text"></a>
**`inferred`** 企微文本经归一化和进程内去重进入服务分发。未被宿主处理消费的消息进入 ChatRouter。同 key 队列以轮次结算为推进点，答复回到通道进行分帧。模型超时会请求中止，已有本轮文本可作为回复。

来源: src/channel/wecom.ts:23 (DEDUP_CAP) [查看源码](../../src/channel/wecom.ts#L23)；来源: src/ops/serve.ts:162 (serveMain) [查看源码](../../src/ops/serve.ts#L162)；[关联条目](01_SYSTEM_OVERVIEW.md#path-text)

<a id="path-attachment"></a>
**`inferred`** 文件事件在管理员门禁后下载和暂存。后续附件意图使用内存正文缓存，提问或总结进入临时模型会话；原件按收件箱生命周期处理。

来源: src/channel/attachments.ts:107 (receive) [查看源码](../../src/channel/attachments.ts#L107)；来源: src/ops/serve.ts:64 (download) [查看源码](../../src/ops/serve.ts#L64)

<a id="path-approval"></a>
**`inferred`** 待批命令跨聊天轮次保存，管理员明确批准后启动单次执行。授权记忆与工具执行的接缝存在落差，当前实现的授权写入不能作为后续执行成功的证据。

来源: tools/bash.ts:93 (classifyCommand) [查看源码](../../tools/bash.ts#L93)；来源: src/ops/serve.ts:83 (serveMain) [查看源码](../../src/ops/serve.ts#L83)

<a id="path-ops-update"></a>
**`inferred`** 更新的影响跨源码、依赖、运行时和可选二进制。干净树与锁限定可进入条件，失败后的恢复由已完成步骤决定。

来源: src/ops/ops.ts:62 (systemCommandReply) [查看源码](../../src/ops/ops.ts#L62)

<a id="path-job"></a>
**`inferred`** 调度任务由运营者配置，按任务名防重入。每次运行创建独立内存会话，结束时释放，结果经可用通道推送或记录日志。

来源: src/config/setup-cli.ts:120 (setupJob) [查看源码](../../src/config/setup-cli.ts#L120)；来源: src/ops/serve.ts:150 (scheduler report) [查看源码](../../src/ops/serve.ts#L150)；[关联条目](01_SYSTEM_OVERVIEW.md#path-job)

## 耦合与演进热点

<a id="hotspot-router"></a>
**`inferred`** 路由器、命令注册表和服务拦截链共同定义可达路径。新增命令、变更 barrier 或接入新的终止动作可能改变钩子、排队与回执的时序。

来源: src/ops/serve.ts:162 (serveMain) [查看源码](../../src/ops/serve.ts#L162)；来源: src/chat/router.ts:125 (handle) [查看源码](../../src/chat/router.ts#L125)

<a id="hotspot-runtime"></a>
**`inferred`** Pi 工作区 Bash 与外部引擎共用创建进程和超时终止实现。网络命名空间、HOME 或二进制装载方式的改动影响两种调用方和不同平台。

来源: tools/coding-exec.ts (runCodingCommand/runExternalEngine) [查看源码](../../tools/coding-exec.ts)；来源: src/chat/assembly.ts:174 (executeExternal) [查看源码](../../src/chat/assembly.ts#L174)

## 数据所有权与变更影响

<a id="data-session-transcript"></a>
**`observed`** 聊天记录由 SDK SessionManager 管理，存入 stateDir/sessions/<sanitizeId(chatKey)>/ 下的 JSONL。默认继续最近会话并检查 SDK 返回的实际文件名。显式新会话建立后，宿主用权限 0600 的独占临时文件写入头和现有条目，再重命名，以便尚无首条消息时也能恢复。

来源: src/agent/session.ts:66 (openChatSessionManager) [查看源码](../../src/agent/session.ts#L66)；来源: src/agent/session.ts:82 (persistNewChatSession) [查看源码](../../src/agent/session.ts#L82)

<a id="data-memory-scope"></a>
**`observed`** 聊天装配仅为单聊创建私有 pi-memory MemoryStore，目录为 stateDir/memories/<sanitizeId(chatKey)>/，MEMORY.md 与 USER.md 按完整会话键分隔。初始化先读取磁盘，失败会使聊天资源创建失败。后续装配失败时释放已创建的记忆资源。

来源: src/chat/memory.ts:18 (MemoryStore) [查看源码](../../src/chat/memory.ts#L18)；来源: src/chat/memory.ts:37 (createMemoryScope) [查看源码](../../src/chat/memory.ts#L37)

会话键、轮转与附件清理的跨模块影响见 [数据模型](04_DATA_MODEL.md)。

## 风险与待确认

<a id="chat-approval-executor-discrepancy"></a>
**`observed`** 显式批准调用服务注入的 node:child_process.exec，以 shell 执行待批项中折叠空白并截为 2,048 字符的命令，工作目录为状态目录，使用普通轮超时和 SIGKILL。这条执行路径与工具的 execFile argv 路径不同，批准时直接交给注入执行器。后续会话或永久授权命中时，审批请求返回 null，但 Bash 工具仍持有 needs-approval 判定，落入非 run 的拒绝分支。现有工具单测的 null 回调样例已命中白名单，SDK 集成测试使用替身执行器，后续调用只断言无审批卡及替身调用次数未增加，因此两者均未验证授权后的免批执行成功。

来源: src/ops/serve.ts:1 (exec import) [查看源码](../../src/ops/serve.ts#L1)；来源: src/ops/serve.ts:83 (serveMain) [查看源码](../../src/ops/serve.ts#L83)

<a id="shared-approval-record-conflict"></a>
**`unknown`** 项目记录一处以用户定则要求白名单外自由 shell 一律拒绝，复用清单也记载曾否决交互审批。相邻章节描述管理员三级审批。当前代码有审批入口，显式批准调用 shell，且保存会话或永久授权后，Bash 工具再次命中该授权仍会拒绝执行。历史记录与实现存在差异。审批例外的批准范围、认可的执行器以及持久授权的预期语义在冻结记录中缺少可核对的正式决策，按待确认处理。

来源: src/ops/serve.ts:83 (审批装配) [查看源码](../../src/ops/serve.ts#L83)；来源: src/ops/serve.ts:89 (审批执行器) [查看源码](../../src/ops/serve.ts#L89)；来源: AGENTS.md:102 (shell 安全原则) [查看项目记录](../../AGENTS.md)；来源: AGENTS.md:103 (命令审批) [查看项目记录](../../AGENTS.md)；来源: AGENTS.md:128 (复用清单) [查看项目记录](../../AGENTS.md)；[关联条目](01_SYSTEM_OVERVIEW.md#shared-approval-record-conflict)

## 关联文档

[系统概览](01_SYSTEM_OVERVIEW.md) · [接口](03_API_INTERFACE.md)
