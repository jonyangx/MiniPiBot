# 接口

## 文档范围与基线

源码基线 `4eed665928e6`（2026-11-30），单系统首次生成。`observed` 表示已核对的实现或配置，`approved_intent` 表示项目记录的已确认意图，`inferred` 表示从基础事实得到的推导，`unknown` 表示证据缺口。

[部署手册](../INSTALL.md)

[api_index](indexes/api_index.json) · [architecture_analysis_index](indexes/architecture_analysis_index.json) · [data_flow_index](indexes/data_flow_index.json) · [decision_index](indexes/decision_index.json) · [flow_index](indexes/flow_index.json) · [integration_index](indexes/integration_index.json) · [runtime_index](indexes/runtime_index.json) · [security_index](indexes/security_index.json)

## 协议与契约总览

<a id="chat-ws-ingress"></a>
**`observed`** 企微文本按单聊 userid 或群聊 chatid 归一化为 botId:u:userid 或 botId:g:chatid。文本与直接文件事件共享同一客户端的 512 项 msgid 去重表，按插入先后淘汰，空 msgid 跳过去重。文件入口读取直接文件事件的 URL 和可选 AES key，引用文本沿文本路径处理。

来源: src/channel/wecom.ts:23 (DEDUP_CAP) [查看源码](../../src/channel/wecom.ts#L23)；来源: src/channel/wecom.ts:128 (start) [查看源码](../../src/channel/wecom.ts#L128)

<a id="chat-ws-stream"></a>
**`observed`** 企微文本进度使用 finish=false 的 replyStream，最终首片复用 streamId 并以 finish=true 覆写进度。最终答复按 UTF-8 码点切成至多 20,480 字节的片段，后续片各用新流。主动推送以同样的分片上限逐次发送 Markdown。回复失败只记日志。分片和进度协议由 fake transport 测试覆盖。

来源: src/channel/wecom.ts:22 (STREAM_CHUNK_BYTES) [查看源码](../../src/channel/wecom.ts#L22)；来源: src/channel/wecom.ts:141 (start) [查看源码](../../src/channel/wecom.ts#L141)

<a id="chat-ws-welcome"></a>
**`observed`** 收到 `event.enter_chat` 后，通道通过 `replyWelcome` 发送文本欢迎语。发送 promise 被拒绝时记录 `[wecom] welcome failed`，该分支未进入 ChatRouter。

来源: src/channel/wecom.ts:168 (event.enter_chat) [查看源码](../../src/channel/wecom.ts#L168)

## 提供的接口

<a id="chat-command-registry"></a>
**`observed`** 默认 ChatRouter 注册表包括 /models、/model、/status、/new、/work、/code、/fetch、/doc、/pack。网页命令还匹配 /skill:fetch-url 及指定句式的公开 URL 请求。这些处理器都是队列屏障，路由在会话资源准备完成后执行首个匹配项。

来源: src/chat/router.ts:112 (constructor) [查看源码](../../src/chat/router.ts#L112)；来源: src/chat/router.ts:174 (findCommand) [查看源码](../../src/chat/router.ts#L174)；[关联条目](02_CORE_MODULES.md#chat-command-registry)

<a id="chat-model-status-new"></a>
**`observed`** 单聊可用 /models 与 /model 查看或切换模型，群聊拒绝。服务将生效列表限定为配置目录中已启用的条目加配置默认模型，启用名单缺失或为空时使用整个配置目录加默认模型，实际切换还要求运行时能解析该模型。选择按 chatKey 存于进程内，可在槽重建时恢复。/status 单聊和群聊均可读，统计中的排队数取各槽 pending 之和，包含在途轮次。/new 仅限单聊，创建新的持久会话。

来源: src/assembly.ts:56 (configuredModelList) [查看源码](../../src/assembly.ts#L56)；来源: src/chat/router.ts:125 (handle) [查看源码](../../src/chat/router.ts#L125)

<a id="chat-privileged-commands"></a>
**`observed`** /work 查询或选择工作区，/code 默认将任务提交给 Pi，也允许显式选 claude 或 agy，经宿主调用外部引擎。/fetch 可读取网页或调用独立的摘要会话，/doc 和 /pack 经工作区能力读文档与打包。命令处理器要求对应能力已装配且处于单聊。

来源: src/chat/commands.ts:151 (workCommand) [查看源码](../../src/chat/commands.ts#L151)；来源: src/chat/commands.ts:162 (codeCommand) [查看源码](../../src/chat/commands.ts#L162)

<a id="chat-router-stop"></a>
**`observed`** 企微 /stop 对当前 chatKey 发出停止请求。ChatRouter 仅在有 AbortController 的普通模型轮中发送 abort，并清空尚未取出的缓冲消息、逐条回复未处理。若只清空缓冲而未发送 abort，返回值仍为 false。注册表命令，包括 /code 的 Pi 分支，以及路由前的审批执行均不受此 abort 控制。

来源: src/serve.ts:165 (serveMain) [查看源码](../../src/serve.ts#L165)；来源: src/serve.ts:169 (serveMain) [查看源码](../../src/serve.ts#L169)

<a id="chat-system-commands"></a>
**`observed`** 企微 /update 与 /restart 由 ChatRouter 之前的宿主门处理。管理员单聊可执行，非管理员单聊收到权限回执，群聊透传后续路由。/update 由进程内互斥保护，并检查工作树是否干净。/restart 返回回执后延迟约两秒启动服务关停。

来源: src/ops/ops.ts:62 (systemCommandReply) [查看源码](../../src/ops/ops.ts#L62)；来源: src/ops/ops.ts:79 (runRestart) [查看源码](../../src/ops/ops.ts#L79)

<a id="chat-approval-scopes"></a>
**`observed`** 有效待批项会先被消费。`/approve` 随后启动本次执行。`/approve session` 先按 chatKey 和规范化命令保存默认 30 分钟的内存授权，清理时钟独立于 ChatRouter 会话回收。`/approve always` 在永久列表尚无该命令时，先同步写入进程共享的 `approvals.json`，默认上限 100 项。已有该命令时跳过写入，随后仍启动本次执行。需要写入时若持久化抛错，本次待批已消费，尚未进入执行。`/approvals` 默认列出永久记录，`/approvals clear` 清空它们。

来源: src/chat/approval.ts:120 (ApprovalGate.handleText) [查看源码](../../src/chat/approval.ts#L120)；来源: src/chat/approval.ts:134 (ApprovalGate.handleText) [查看源码](../../src/chat/approval.ts#L134)

<a id="run-source-deploy"></a>
**`observed`** 应用的源码部署入口为 src/index.ts，使用 Node 的 TypeScript 类型剥离运行。包要求 Node ≥22.19.0，npm run build 仅执行 tsc --noEmit，npm 暴露的 minipibot 命令由 bin/minipibot.js 承接。

来源: package.json:6 (bin) [查看源码](../../package.json#L6)；来源: package.json:9 (engines) [查看源码](../../package.json#L9)；[关联条目](01_SYSTEM_OVERVIEW.md#run-source-deploy)

<a id="run-doctor"></a>
**`observed`** doctor 汇报状态目录及权限、模型凭据与环境引用、企微配置、服务后端和恢复信息等检查结果。--fix 执行检查项提供的修复，例如创建缺失目录与收紧权限；报告含 error 时退出码为 1。

来源: src/ops/doctor.ts:107 (permissionChecks) [查看源码](../../src/ops/doctor.ts#L107)；来源: src/ops/doctor.ts:148 (runDoctor) [查看源码](../../src/ops/doctor.ts#L148)

<a id="run-service-backends"></a>
**`observed`** CLI 在 Linux 检测到 systemd 及已安装 unit 时通过 systemctl 管理服务，否则使用内置守护进程及状态目录下的 minipibot.pid。编译版 start 直接在前台运行。另有发布脚本以 nohup 启动二进制的 run 子命令，通过 launcher.pid 中保存的进程标识定位待停止进程。

来源: src/ops/service.ts:13 (resolveBackend) [查看源码](../../src/ops/service.ts#L13)；来源: src/ops/service.ts:34 (pidFilePath) [查看源码](../../src/ops/service.ts#L34)；[关联条目](01_SYSTEM_OVERVIEW.md#run-service-backends)

<a id="chat-approval-display"></a>
**`observed`** 审批卡截取规范化命令的前 400 字符。待批项与执行器使用最多 2,048 字符的规范化命令。人看到的预览长度短于执行输入上限。

来源: src/chat/approval.ts:37 (approvalCard) [查看源码](../../src/chat/approval.ts#L37)；来源: src/chat/approval.ts:32 (normalizeCommand) [查看源码](../../src/chat/approval.ts#L32)

## 消费的接口

<a id="chat-ws-lifecycle"></a>
**`observed`** 生产通道使用官方 AiBot.WSClient。连接事件即可把状态设为已连接，认证事件另行记录。普通断线更新状态并由 SDK 重连，运行中的认证耗尽、重连耗尽或被替换下线会触发默认 exit(1)，直接退出。相关事件分流由 fake transport 测试覆盖。

来源: src/channel/wecom.ts:68 (constructor) [查看源码](../../src/channel/wecom.ts#L68)；来源: src/channel/wecom.ts:98 (start) [查看源码](../../src/channel/wecom.ts#L98)；[关联条目](01_SYSTEM_OVERVIEW.md#chat-ws-lifecycle)

<a id="run-a2a"></a>
**`observed`** a2a_call 仅向运营者预配并按名称选中的 HTTP(S) agent 发起 A2A JSON-RPC 请求，可附 Bearer 凭据。先探测 agent card，要求 RPC endpoint 与配置地址同源，两阶段均拒绝重定向且共享 60 秒超时。工具调用 message/send，校验响应 ID 后返回结果，远端结果可仍处于进行中或需输入状态。

来源: src/config/config.ts:163 (parseA2aAgents) [查看源码](../../src/config/config.ts#L163)；来源: src/assembly.ts:32 (buildChatToolset) [查看源码](../../src/assembly.ts#L32)

<a id="run-hooks-events"></a>
**`observed`** setup hook 维护 hooks.json。服务触发 message、turn_end、command 时重新读取配置，匹配项并发运行。命令钩子以固定 argv 调用 execFile，并在继承的环境中设置聊天文本、答复及 JSON 事件数据；webhook 将事件作为 JSON 发送。每项执行受超时约束，错误写日志。

来源: src/config/setup-cli.ts:149 (setupHook) [查看源码](../../src/config/setup-cli.ts#L149)；来源: src/serve.ts:108 (serveMain) [查看源码](../../src/serve.ts#L108)

<a id="data-turn-settlement"></a>
**`observed`** runTurn 在 prompt 前订阅事件，流式增量来自 text_delta，最终文本来自本次订阅期间最后一个 assistant message_end。超时和外部停止调用 SDK abort，返回前还等待 waitForIdle 并清理监听和定时器。超时是发出中止请求的时点，可能返回本轮已经得到的部分文本。

来源: src/agent/session.ts:207 (assistantText) [查看源码](../../src/agent/session.ts#L207)；来源: src/agent/session.ts:241 (runTurn) [查看源码](../../src/agent/session.ts#L241)

## 数据契约与错误语义

<a id="chat-router-queue"></a>
**`observed`** 在途轮次期间的新消息进入宿主有界缓冲，超限即回繁忙。当前轮结束后，相邻普通消息合并为带序号的一条输入，首条收到完整答复，其余收到合并提示。标为 barrier 的命令保持入队顺序、单独执行。

来源: src/chat/router.ts:125 (handle) [查看源码](../../src/chat/router.ts#L125)；来源: src/chat/router.ts:190 (startRun) [查看源码](../../src/chat/router.ts#L190)

<a id="chat-prompt-settlement"></a>
**`observed`** 普通输入交给 runTurn，轮次等待 prompt 和 waitForIdle 收尾。具备编码工作区的会话经 workspace.run 执行，使用编码轮超时（缺省回退普通轮超时）。停止优先回停止文案，超时且本轮没有文本时回超时提示，有本轮文本则可返回该文本。

来源: src/chat/router.ts:312 (runOnce) [查看源码](../../src/chat/router.ts#L312)；来源: src/chat/router.ts:321 (prompt) [查看源码](../../src/chat/router.ts#L321)

<a id="chat-attachment-gate"></a>
**`observed`** 附件接收由 AttachmentInbox 在下载前检查权限，企微装配要求 trustFor 返回 admin。服务通过公开附件下载助手取数据，存在 AES key 时解密，文档解析交给 documentMarkdown。模型分析使用独立会话，关闭扩展和技能，分析结束即释放。

来源: src/channel/attachments.ts:107 (receive) [查看源码](../../src/channel/attachments.ts#L107)；来源: src/serve.ts:61 (serveMain) [查看源码](../../src/serve.ts#L61)

<a id="data-attachment-inflight"></a>
**`observed`** 取消、新附件替换与过期清扫删除的是收件箱条目及原件目录。已经拿到正文、进入独立模型会话的分析仍可结束并尝试回复。关闭收件箱先触发下载和解析阶段检查的中止信号，再等待所跟踪工作。模型分析调用使用自己的轮次预算。企微 `/stop` 转交 ChatRouter，清空未取出的缓冲消息，并在存在可中止轮时发出 abort。附件分析在 Router 外运行，会继续使用自己的轮次预算。终端 REPL 直接走路由，没有企微的 `/stop` 分发分支。

来源: src/channel/attachments.ts:99 (AttachmentInbox.close) [查看源码](../../src/channel/attachments.ts#L99)；来源: src/channel/attachments.ts:154 (AttachmentInbox.handleText) [查看源码](../../src/channel/attachments.ts#L154)

## 端到端调用语义与故障传播

<a id="chat-ingress-dispatch"></a>
**`observed`** 企微文本依次尝试审批、附件会话、/stop，再触发 message 钩子并尝试系统命令，最后进入 ChatRouter。前三类一旦返回回执即结束分发，跳过后续钩子。系统命令回执触发 command 与 turn_end，路由答复触发 turn_end，路由内命中注册表时另触发 command。

来源: src/serve.ts:162 (serveMain) [查看源码](../../src/serve.ts#L162)；来源: src/serve.ts:133 (serveMain) [查看源码](../../src/serve.ts#L133)

<a id="failure-model"></a>
**`inferred`** 模型请求异常或挂起会延长同 key 的串行等待。SDK 重试与 abort 语义由 SDK 和宿主共同生效；错误、超时或本轮部分文本通过路由返回。

来源: src/agent/session.ts:207 (assistantText) [查看源码](../../src/agent/session.ts#L207)；来源: src/agent/session.ts:148 (createBotSession) [查看源码](../../src/agent/session.ts#L148)

<a id="chat-service-shutdown"></a>
**`observed`** SIGTERM、SIGINT 或延迟重启进入同一幂等关停函数，先断开企微、停调度和定期清扫，再关闭路由、附件与审批门并等待已启动的任务。路由拒收新请求、结算缓冲并等待在途轮次释放，审批门等待已启动执行并清理待批项。在途调度任务的失败被消化，其他聚合关闭操作拒绝时记非正常退出并 exit(1)，成功时记正常退出并 exit(0)。

来源: src/serve.ts:195 (serveMain) [查看源码](../../src/serve.ts#L195)；来源: src/chat/router.ts:125 (handle) [查看源码](../../src/chat/router.ts#L125)

```mermaid
sequenceDiagram
    participant W as 企业微信
    participant S as 服务入口
    participant R as ChatRouter
    participant P as Pi 会话
    W->>S: 文本事件
    alt 宿主处理命中
        S-->>W: 系统命令、审批、附件意图或停止回执
    else 交给会话路由
        S->>R: 已归一化的文本
        alt 注册表命令命中
            R-->>S: 宿主命令结果
        else 模型轮
            R->>P: prompt 和 waitForIdle
            P-->>R: 本轮收集的助手文本
            R-->>S: 最终回复
        end
        S-->>W: 完成流式回复
    end
```

## 安全、可靠性与兼容性

<a id="chat-bash-classification"></a>
**`observed`** run_whitelisted_command 在审批之前依次拒绝空命令或 shell 元字符、超长输入、硬拒命令、敏感目标及含 .. 的独立路径段，再判断白名单。只有通过前置检查但未命中白名单的命令可进入审批。工具正常放行时经 execFile 传递 argv，默认超时 120 秒并用 SIGKILL，接收轮次取消信号并截断输出。

来源: tools/bash.ts:93 (classifyCommand) [查看源码](../../tools/bash.ts#L93)；来源: tools/bash.ts:114 (createBashTool) [查看源码](../../tools/bash.ts#L114)

<a id="chat-approval-gate"></a>
**`observed`** 服务仅在启用企微且审批模式为 admin 时装配审批门，权限回调仅允许管理员单聊。该单聊的 Bash 工具替换为带请求钩子的实例。每个 chatKey 至多一个待批命令，默认 60 秒到期。/deny 删除待批项，无权用户发来的审批文本透传后续分发。

来源: src/serve.ts:83 (serveMain) [查看源码](../../src/serve.ts#L83)；来源: src/assembly.ts:129 (createChatResource) [查看源码](../../src/assembly.ts#L129)

<a id="invariant-public-network"></a>
**`inferred`** 网页读取与附件下载共享公网目标判断和逐跳校验，附件另要求 HTTPS。运营者配置的 A2A 和 webhook 有独立的网络契约。

来源: tools/fetch-url.ts:24 (createFallbackDnsResolver) [查看源码](../../tools/fetch-url.ts#L24)；来源: tools/fetch-url.ts:198 (withPublicResponse) [查看源码](../../tools/fetch-url.ts#L198)

## 风险与待确认

<a id="chat-approval-executor-discrepancy"></a>
**`observed`** 显式批准调用服务注入的 node:child_process.exec，以 shell 执行待批项中折叠空白并截为 2,048 字符的命令，工作目录为状态目录，使用普通轮超时和 SIGKILL。这条执行路径与工具的 execFile argv 路径不同，批准时直接交给注入执行器。后续会话或永久授权命中时，审批请求返回 null，但 Bash 工具仍持有 needs-approval 判定，落入非 run 的拒绝分支。现有工具单测的 null 回调样例已命中白名单，SDK 集成测试使用替身执行器，后续调用只断言无审批卡及替身调用次数未增加，因此两者均未验证授权后的免批执行成功。

来源: src/serve.ts:1 (exec import) [查看源码](../../src/serve.ts#L1)；来源: src/serve.ts:83 (serveMain) [查看源码](../../src/serve.ts#L83)；[关联条目](02_CORE_MODULES.md#chat-approval-executor-discrepancy)

<a id="shared-approval-record-conflict"></a>
**`unknown`** 项目记录一处以用户定则要求白名单外自由 shell 一律拒绝，复用清单也记载曾否决交互审批。相邻章节描述管理员三级审批。当前代码有审批入口，显式批准调用 shell，且保存会话或永久授权后，Bash 工具再次命中该授权仍会拒绝执行。历史记录与实现存在差异。审批例外的批准范围、认可的执行器以及持久授权的预期语义在冻结记录中缺少可核对的正式决策，按待确认处理。

来源: src/serve.ts:83 (审批装配) [查看源码](../../src/serve.ts#L83)；来源: src/serve.ts:89 (审批执行器) [查看源码](../../src/serve.ts#L89)；来源: AGENTS.md:102 (shell 安全原则) [查看项目记录](../../AGENTS.md)；来源: AGENTS.md:103 (命令审批) [查看项目记录](../../AGENTS.md)；来源: AGENTS.md:128 (复用清单) [查看项目记录](../../AGENTS.md)；[关联条目](01_SYSTEM_OVERVIEW.md#shared-approval-record-conflict)

企微分帧、事件去重及进度协议的自动验证以假传输层为证据。 [企微通道测试](../../test/channel/wecom.test.ts)

## 关联文档

[核心模块](02_CORE_MODULES.md) · [数据模型](04_DATA_MODEL.md)
