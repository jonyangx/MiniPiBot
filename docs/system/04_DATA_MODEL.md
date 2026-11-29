# 数据模型

## 文档范围与基线

源码基线 `4eed665928e6`（2026-11-30），单系统首次生成。`observed` 表示已核对的实现或配置，`approved_intent` 表示项目记录的已确认意图，`inferred` 表示从基础事实得到的推导，`unknown` 表示证据缺口。

[部署手册](../INSTALL.md)

[api_index](indexes/api_index.json) · [architecture_analysis_index](indexes/architecture_analysis_index.json) · [config_index](indexes/config_index.json) · [data_flow_index](indexes/data_flow_index.json) · [flow_index](indexes/flow_index.json) · [integration_index](indexes/integration_index.json) · [module_index](indexes/module_index.json) · [observability_index](indexes/observability_index.json) · [ownership_index](indexes/ownership_index.json) · [runtime_index](indexes/runtime_index.json) · [schema_index](indexes/schema_index.json) · [utils_index](indexes/utils_index.json)

## 数据存储与所有权总览

<a id="run-other-state-writers"></a>
**`observed`** 聊天会话存入状态目录下的 sessions，按会话键派生路径，重开时将超限 transcript 轮转为 chat.old。永久审批通过 JSON 原子写入器保存，日志写入状态目录 logs 并按 50 MiB 和最多 3 个文件轮转。

来源: src/agent/session.ts:66 (openChatSessionManager) [查看源码](../../src/agent/session.ts#L66)；来源: src/agent/session.ts:82 (persistNewChatSession) [查看源码](../../src/agent/session.ts#L82)

<a id="data-session-transcript"></a>
**`observed`** 聊天记录由 SDK SessionManager 管理，存入 stateDir/sessions/<sanitizeId(chatKey)>/ 下的 JSONL。默认继续最近会话并检查 SDK 返回的实际文件名。显式新会话建立后，宿主用权限 0600 的独占临时文件写入头和现有条目，再重命名，以便尚无首条消息时也能恢复。

来源: src/agent/session.ts:66 (openChatSessionManager) [查看源码](../../src/agent/session.ts#L66)；来源: src/agent/session.ts:82 (persistNewChatSession) [查看源码](../../src/agent/session.ts#L82)；[关联条目](02_CORE_MODULES.md#data-session-transcript)

<a id="data-memory-scope"></a>
**`observed`** 聊天装配仅为单聊创建私有 pi-memory MemoryStore，目录为 stateDir/memories/<sanitizeId(chatKey)>/，MEMORY.md 与 USER.md 按完整会话键分隔。初始化先读取磁盘，失败会使聊天资源创建失败。后续装配失败时释放已创建的记忆资源。

来源: src/chat/memory.ts:18 (MemoryStore) [查看源码](../../src/chat/memory.ts#L18)；来源: src/chat/memory.ts:37 (createMemoryScope) [查看源码](../../src/chat/memory.ts#L37)；[关联条目](02_CORE_MODULES.md#data-memory-scope)

<a id="data-log-retention"></a>
**`observed`** 服务初始化进程级日志到 stateDir/logs/minipibot.log，默认级别 info，默认同时输出到控制台。单文件默认上限 50 MiB，保留当前文件及 .1、.2 两个轮转文件。同步追加前按字节计量，超大的单条记录按 UTF-8 边界截断。轮转失败时尝试截断当前文件，轮转仍不可用时跳过该条文件写入。初始化前或文件句柄不可用时仍输出到控制台。

来源: src/serve.ts:41 (serveMain) [查看源码](../../src/serve.ts#L41)；来源: src/infra/logger.ts:9 (MAX_LOG_BYTES) [查看源码](../../src/infra/logger.ts#L9)

<a id="run-recovery"></a>
**`observed`** 运行记录位于 <stateDir>/run-state.json，记录启动 PID、时间及关停结果，最多保留 50 条，以权限 0600 的临时文件替换。恢复检查依据末次记录及 PID 存活判定上次运行状态；未留下退出记录且进程已消失时可判为非正常退出，原因须从其他证据确认。

来源: src/ops/recovery.ts:16 (RECOVERY_FILE) [查看源码](../../src/ops/recovery.ts#L16)；来源: src/ops/recovery.ts:63 (recoveryFilePath) [查看源码](../../src/ops/recovery.ts#L63)

<a id="run-launcher-log"></a>
**`observed`** 发布启动脚本用 `nohup` 拉起二进制，把 stdout 与 stderr 追加到状态目录的 `logs/launcher.log`。应用日志器轮转自己的 `logs/minipibot.log`；`launcher.log` 的保留需由外部运维安排。

来源: scripts/start.sh:9 (log_file) [查看源码](../../scripts/start.sh#L9)；来源: scripts/start.sh:48 (nohup) [查看源码](../../scripts/start.sh#L48)；[关联条目](01_SYSTEM_OVERVIEW.md#run-launcher-log)

<a id="run-bundled-skill"></a>
**`observed`** 私有运行时安装调用宿主安装器，把内置网页阅读技能写入 `skills/fetch-url/SKILL.md`，独占创建并保留已存在的文件。会话资源加载器按选项显式挂载状态目录的 `skills/`。显式挂载技能时，未授予 `webAccess` 的会话只过滤名为 `fetch-url` 的技能，其余已挂载技能仍可见。网页工具则按会话信任配置单独注入。

来源: src/ops/pi-runtime.ts:125 (installRuntime) [查看源码](../../src/ops/pi-runtime.ts#L125)；来源: src/ops/pi-runtime.ts:143 (installRuntime) [查看源码](../../src/ops/pi-runtime.ts#L143)；[关联条目](02_CORE_MODULES.md#run-bundled-skill)

## 核心数据模型

<a id="chat-approval-scopes"></a>
**`observed`** 有效待批项会先被消费。`/approve` 随后启动本次执行。`/approve session` 先按 chatKey 和规范化命令保存默认 30 分钟的内存授权，清理时钟独立于 ChatRouter 会话回收。`/approve always` 在永久列表尚无该命令时，先同步写入进程共享的 `approvals.json`，默认上限 100 项。已有该命令时跳过写入，随后仍启动本次执行。需要写入时若持久化抛错，本次待批已消费，尚未进入执行。`/approvals` 默认列出永久记录，`/approvals clear` 清空它们。

来源: src/chat/approval.ts:120 (ApprovalGate.handleText) [查看源码](../../src/chat/approval.ts#L120)；来源: src/chat/approval.ts:134 (ApprovalGate.handleText) [查看源码](../../src/chat/approval.ts#L134)；[关联条目](03_API_INTERFACE.md#chat-approval-scopes)

<a id="data-attachment-stage"></a>
**`observed`** 服务下载附件时允许 8 MiB 加 32 字节的传输量，按需解密后交给收件箱，收件箱只保存非空且不超过 8 MiB 的内容。文件名净化后写入配置 tmpDir 下的 wecom-attachments/attachment-* 独立目录，文件以 0600 和独占创建。接收门限为暂存数加在途任务数达到 8，或同时下载达到 2。

来源: src/serve.ts:64 (download) [查看源码](../../src/serve.ts#L64)；来源: src/channel/attachments.ts:6 (MAX_ATTACHMENT_BYTES) [查看源码](../../src/channel/attachments.ts#L6)

<a id="run-model-state-writers"></a>
**`observed`** 模型 setup 命令维护模型目录，--set 把默认 provider/id 写入状态目录 env，--set 与 --add-model 同时写入 models.enabled.json。应用装配从有效启用项和默认模型生成会话可选列表，启用列表缺失或为空时使用模型目录中的条目。

来源: src/config/setup-cli.ts:79 (setupModel) [查看源码](../../src/config/setup-cli.ts#L79)；来源: src/config/setup.ts:150 (setModel) [查看源码](../../src/config/setup.ts#L150)

<a id="run-channel-state-writers"></a>
**`observed`** setup channel wecom 更新 channels.json 指定字段并同步状态目录 env，密钥引用原样保存。共用 JSON 写入器以权限 0600 创建同目录临时文件后 rename；兼容读取器仅在 JSON 文件缺失时读取同名旧 YAML。两份配置按顺序分别写入。

来源: src/config/setup-cli.ts:178 (setupChannel) [查看源码](../../src/config/setup-cli.ts#L178)；来源: src/config/setup.ts:438 (writeChannelsJson) [查看源码](../../src/config/setup.ts#L438)

<a id="run-jobs"></a>
**`observed`** setup job 管理 jobs.json，运行端在服务启动时读入，JSON 缺失时兼容 jobs.yaml，读取或解析异常回退为空列表。调度器用定时器按任务名防重入并隔离异常。每次任务开内存会话，有企微客户端与通知目标时推送结果，其余情况输出到终端。

来源: src/config/setup-cli.ts:120 (setupJob) [查看源码](../../src/config/setup-cli.ts#L120)；来源: src/config/setup.ts:633 (addJob) [查看源码](../../src/config/setup.ts#L633)；[关联条目](02_CORE_MODULES.md#run-jobs)

## 数据流与血缘

<a id="data-memory-snapshot"></a>
**`observed`** 宿主在会话装配时把 MemoryStore 格式化快照追加到系统提示。memory_add、memory_replace、memory_remove 的 execute 正常返回后重读磁盘刷新 store，刷新失败仅记录日志并保留工具返回结果。读取源码可确认装配时注入和 store 刷新，已创建会话的系统提示没有由该包装器重新设置。

来源: src/chat/memory.ts:35 (WRITE_TOOLS) [查看源码](../../src/chat/memory.ts#L35)；来源: src/chat/memory.ts:37 (createMemoryScope) [查看源码](../../src/chat/memory.ts#L37)

<a id="data-memory-extraction"></a>
**`observed`** 后台记忆抽取由 memoryExtraction 开关启用，缺省关闭。宿主按会话 turn_end 计数，把消息及工具结果交给 interval 为 5 的抽取器，使用配置中的默认 provider 和模型及基于当前进程 ModelRuntime 的注册表。会话资源提供事件退订和 runner shutdown 两个收尾入口。

来源: src/chat/memory.ts:23 (MINIPIBOT_MEMORY_EXTRACTION) [查看源码](../../src/chat/memory.ts#L23)；来源: src/chat/memory.ts:80 (createMemoryScope) [查看源码](../../src/chat/memory.ts#L80)

<a id="data-attachment-entry"></a>
**`observed`** 企微 message.file 与文本事件共用 msgid 去重，文件事件用 bot 作用域 chatKey 交给收件箱。服务仅允许管理员单聊接收附件。暂存表按 chatKey 保存 owner、临时目录、文件路径、显示名、可选 Markdown 及到期时间，文本查找以 chatKey 为准。

来源: src/channel/wecom.ts:156 (message.file) [查看源码](../../src/channel/wecom.ts#L156)；来源: src/serve.ts:61 (serveMain) [查看源码](../../src/serve.ts#L61)

<a id="data-attachment-cache"></a>
**`observed`** 审批处理之后、普通聊天路由之前，收件箱接收该会话的非空非斜杠文本。首次需要正文时调用 documentMarkdown，解析成功后缓存结果并刷新 15 分钟有效期。转 Markdown 直接返回，提问或总结每次使用新的内存模型会话，并禁用扩展和技能且不注入工具或记忆，完成后释放会话。

来源: src/serve.ts:69 (parse) [查看源码](../../src/serve.ts#L69)；来源: src/serve.ts:70 (analyse) [查看源码](../../src/serve.ts#L70)

```mermaid
flowchart LR
    User[会话消息] --> Router[路由和会话]
    Router --> Transcript[(会话 JSONL)]
    Router --> Resource[会话资源装配]
    Resource -->|单聊| Memory[(长期记忆)]
    Attachment[附件事件] --> Temp[(临时原件)]
    Temp --> Markdown[内存 Markdown]
    Markdown --> Analysis[临时分析会话]
    Setup[设置 CLI] --> Config[(配置文件)]
    Config --> Consumer[服务或钩子]
```

## 数据不变量与关键写路径

<a id="invariant-session-key"></a>
**`inferred`** 同一 chatKey 的队列和持久会话目录以各自稳定的键关联。等待轮次稳定结算才可提交下一批，空闲回收后重开仍使用同一目录。

来源: src/chat/router.ts:125 (handle) [查看源码](../../src/chat/router.ts#L125)；[关联条目](01_SYSTEM_OVERVIEW.md#invariant-session-key)

<a id="invariant-state-update"></a>
**`inferred`** JSON 文件替换提供单文件提交点。频道和默认模型配置跨文件写入，故障恢复时应分别核对各自文件的有效配置。

来源: src/config/setup-cli.ts:178 (setupChannel) [查看源码](../../src/config/setup-cli.ts#L178)；来源: src/config/setup-cli.ts:79 (setupModel) [查看源码](../../src/config/setup-cli.ts#L79)；[关联条目](02_CORE_MODULES.md#invariant-state-update)

<a id="data-archive-publish"></a>
**`observed`** 打包支持 ZIP、7z 和单文件 gzip，缺省目录输出 .zip、文件输出 .gz。目录打包的目标必须在源目录之外，收集源条目并检查敏感路径后在输出父目录暂存。暂存文件 chmod 0600 后用硬链接发布，目标已存在时保持原文件，随后清理暂存目录。

来源: tools/doc-read.ts:197 (packArchivePath) [查看源码](../../tools/doc-read.ts#L197)；来源: tools/archives.ts:287 (collectArchiveSources) [查看源码](../../tools/archives.ts#L287)

## 一致性与事务

<a id="run-workspace-lock"></a>
**`observed`** 工作区执行包装器用根目录真实路径的 SHA-256 派生 coding-locks 锁名，以独占创建写入 PID，遇到现有锁直接拒绝，操作结束后尝试删除锁。锁的作用域为共享同一状态目录且经此包装器进入的工作区操作。

来源: src/infra/workspaces.ts:69 (CodingWorkspace.root) [查看源码](../../src/infra/workspaces.ts#L69)；来源: src/infra/workspaces.ts:84 (CodingWorkspace.run) [查看源码](../../src/infra/workspaces.ts#L84)

<a id="chat-router-queue"></a>
**`observed`** 在途轮次期间的新消息进入宿主有界缓冲，超限即回繁忙。当前轮结束后，相邻普通消息合并为带序号的一条输入，首条收到完整答复，其余收到合并提示。标为 barrier 的命令保持入队顺序、单独执行。

来源: src/chat/router.ts:125 (handle) [查看源码](../../src/chat/router.ts#L125)；来源: src/chat/router.ts:190 (startRun) [查看源码](../../src/chat/router.ts#L190)；[关联条目](03_API_INTERFACE.md#chat-router-queue)

<a id="data-attachment-cleanup"></a>
**`observed`** 取消、过期巡检、成功暂存替换及关停都会尝试递归删除对应临时目录。关停先发中止信号，等待所跟踪的任务结算，再清理剩余条目。暂存替换按成功提交顺序生效，解析缓存保存已完成的值，收件箱对同一会话没有独立的任务串行队列。

来源: src/channel/attachments.ts:79 (clean) [查看源码](../../src/channel/attachments.ts#L79)；来源: src/channel/attachments.ts:89 (sweep) [查看源码](../../src/channel/attachments.ts#L89)

## 数据分类分级与保护

<a id="run-model-config-auth"></a>
**`observed`** 模型目录路径与默认 provider/id 走常规配置优先级。创建模型运行时时读取所选目录，仅在文件存在时传入 modelsPath，否则显式传 null；凭据由隔离的 .pi/auth.json 与启动时读取的默认 provider 环境密钥接入，.env 通过进程环境参与读取。配置文件变更需重建运行时。

来源: src/config/config.ts:186 (loadConfig) [查看源码](../../src/config/config.ts#L186)；来源: src/config/config.ts:208 (loadConfig) [查看源码](../../src/config/config.ts#L208)

<a id="data-document-access"></a>
**`observed`** 聊天侧本地读文档和打包能力只装配给有工作区的管理员单聊或终端操作员。路径检查对请求路径和解析后路径做不区分大小写的敏感子串校验，工作区回调存在时再限制目标范围。新输出解析父目录，读取要求单链接的常规文件。附件转换由服务直接调用解析器，未传聊天工作区回调。

来源: src/assembly.ts:115 (createChatResource) [查看源码](../../src/assembly.ts#L115)；来源: src/assembly.ts:146 (createChatResource) [查看源码](../../src/assembly.ts#L146)

<a id="run-external-coding"></a>
**`observed`** 显式外部编码支持 claude 与 agy，要求运营者配置可执行的绝对路径。引擎以工作区运行，经 stdin 得到任务，使用按引擎持久化的 coding-homes 目录；Claude 在源文件存在时复制当前用户的 .claude/settings.json。宿主按编码超时执行，并提取受长度限制的 JSON 文本结果。

来源: src/assembly.ts:174 (executeExternal) [查看源码](../../src/assembly.ts#L174)；来源: tools/coding-sandbox.ts:119 (resolveEngineExecutable) [查看源码](../../tools/coding-sandbox.ts#L119)

会话、记忆、原件与凭据应按各写入者的权限和生命周期核对。配置详情及密钥来源见 [配置管理](05_CONFIG_MANAGEMENT.md)。

## 生命周期、保留与归档

<a id="data-session-retention"></a>
**`observed`** 路由器只在会话无排队或运行中的轮次时淘汰闲置或超限的会话实例。闲置淘汰保留记录。重开时若实际 JSONL 大于 sessionMaxBytes，才将该文件轮转到同目录固定名称 chat.old 并开新会话。这是重开和巡检时的护栏，进行中的轮次仍可继续写入。

来源: src/chat/router.ts:345 (sweep) [查看源码](../../src/chat/router.ts#L345)；来源: src/chat/router.ts:365 (oversized) [查看源码](../../src/chat/router.ts#L365)

**`observed`** 服务初始化进程级日志到 stateDir/logs/minipibot.log，默认级别 info，默认同时输出到控制台。单文件默认上限 50 MiB，保留当前文件及 .1、.2 两个轮转文件。同步追加前按字节计量，超大的单条记录按 UTF-8 边界截断。轮转失败时尝试截断当前文件，轮转仍不可用时跳过该条文件写入。初始化前或文件句柄不可用时仍输出到控制台。

来源: src/serve.ts:41 (serveMain) [查看源码](../../src/serve.ts#L41)；来源: src/infra/logger.ts:9 (MAX_LOG_BYTES) [查看源码](../../src/infra/logger.ts#L9)

**`observed`** 取消、过期巡检、成功暂存替换及关停都会尝试递归删除对应临时目录。关停先发中止信号，等待所跟踪的任务结算，再清理剩余条目。暂存替换按成功提交顺序生效，解析缓存保存已完成的值，收件箱对同一会话没有独立的任务串行队列。

来源: src/channel/attachments.ts:79 (clean) [查看源码](../../src/channel/attachments.ts#L79)；来源: src/channel/attachments.ts:89 (sweep) [查看源码](../../src/channel/attachments.ts#L89)

<a id="chat-transcript-lifecycle"></a>
**`observed`** 聊天按 key 使用持久 JSONL。服务每 60 秒检查可回收会话，跳过运行中或有挂起消息的槽，空闲达到 TTL 或实际 transcript 文件超限时释放会话资源。超限文件由下次普通重开时改名为 chat.old，再新建会话，运行中的单轮没有实时文件大小硬限。

来源: src/serve.ts:195 (serveMain) [查看源码](../../src/serve.ts#L195)；来源: src/assembly.ts:127 (createChatResource) [查看源码](../../src/assembly.ts#L127)

<a id="data-attachment-inflight"></a>
**`observed`** 取消、新附件替换与过期清扫删除的是收件箱条目及原件目录。已经拿到正文、进入独立模型会话的分析仍可结束并尝试回复。关闭收件箱先触发下载和解析阶段检查的中止信号，再等待所跟踪工作。模型分析调用使用自己的轮次预算。企微 `/stop` 转交 ChatRouter，清空未取出的缓冲消息，并在存在可中止轮时发出 abort。附件分析在 Router 外运行，会继续使用自己的轮次预算。终端 REPL 直接走路由，没有企微的 `/stop` 分发分支。

来源: src/channel/attachments.ts:99 (AttachmentInbox.close) [查看源码](../../src/channel/attachments.ts#L99)；来源: src/channel/attachments.ts:154 (AttachmentInbox.handleText) [查看源码](../../src/channel/attachments.ts#L154)；[关联条目](03_API_INTERFACE.md#data-attachment-inflight)

## 备份、恢复与迁移

**`observed`** 运行记录位于 <stateDir>/run-state.json，记录启动 PID、时间及关停结果，最多保留 50 条，以权限 0600 的临时文件替换。恢复检查依据末次记录及 PID 存活判定上次运行状态；未留下退出记录且进程已消失时可判为非正常退出，原因须从其他证据确认。

来源: src/ops/recovery.ts:16 (RECOVERY_FILE) [查看源码](../../src/ops/recovery.ts#L16)；来源: src/ops/recovery.ts:63 (recoveryFilePath) [查看源码](../../src/ops/recovery.ts#L63)

<a id="run-private-sdk-management"></a>
**`observed`** pi install/update/uninstall 通过状态目录级运行时锁串行。安装基于私有清单并可合入显式 npm 扩展，将候选依赖装入发布目录，验证后用 rename 切换 current；失败清理未激活候选。卸载删除 runtime 与本地 extensions 目录，保留会话、记忆和凭据。正在运行的服务重启后采用新发布。

来源: src/ops/pi-runtime.ts:32 (parseSources) [查看源码](../../src/ops/pi-runtime.ts#L32)；来源: src/ops/pi-runtime.ts:45 (withRuntimeLock) [查看源码](../../src/ops/pi-runtime.ts#L45)

会话重开依赖 SDK JSONL，频道及定时任务加载器提供旧配置读取兼容。自动备份和灾后恢复演练缺少仓库内证据。 [部署手册](../INSTALL.md)

## 风险与待确认

<a id="quality-disk"></a>
**`inferred`** 日志按文件大小与保留数轮转。会话的超限处理发生在可回收和重开节点，暂存文件按收件箱清理。三类数据约束分别观测。

来源: src/serve.ts:41 (serveMain) [查看源码](../../src/serve.ts#L41)；来源: src/chat/router.ts:345 (sweep) [查看源码](../../src/chat/router.ts#L345)；[关联条目](01_SYSTEM_OVERVIEW.md#quality-disk)

## 关联文档

[接口](03_API_INTERFACE.md) · [配置管理](05_CONFIG_MANAGEMENT.md)
