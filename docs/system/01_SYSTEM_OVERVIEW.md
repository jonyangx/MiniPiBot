# 系统概览

## 文档范围与基线

源码基线 `4eed665928e6`（2026-11-30），单系统首次生成。`observed` 表示已核对的实现或配置，`approved_intent` 表示项目记录的已确认意图，`inferred` 表示从基础事实得到的推导，`unknown` 表示证据缺口。

[部署手册](../INSTALL.md)

[architecture_analysis_index](indexes/architecture_analysis_index.json) · [decision_index](indexes/decision_index.json) · [flow_index](indexes/flow_index.json) · [integration_index](indexes/integration_index.json) · [module_index](indexes/module_index.json) · [observability_index](indexes/observability_index.json) · [runtime_index](indexes/runtime_index.json) · [schema_index](indexes/schema_index.json) · [security_index](indexes/security_index.json)

## 系统职责与边界

<a id="shared-layout"></a>
**`observed`** 本仓库只有一个根 npm 包。源码服务入口和 CLI 入口对应同一产品；`src/` 的 agent、channel、chat、config、infra、ops 是进程内模块，根 `tools/` 是宿主能力代码。开发验证通过根包脚本执行。

来源: package.json:2 (npm package) [查看源码](../../package.json#L2)；来源: src/index.ts:1 (service entry) [查看源码](../../src/index.ts#L1)；来源: AGENTS.md:204 (结构) [查看项目记录](../../AGENTS.md)

<a id="chat-service-assembly"></a>
**`observed`** serveMain 启动时校验企微启用所需的 botId 和 secret，创建共享模型运行时、工具集与 ChatRouter。停用企微时仍启动调度器，无企微客户端、附件入口或审批门。

来源: src/ops/serve.ts:41 (serveMain) [查看源码](../../src/ops/serve.ts#L41)；来源: src/ops/serve.ts:53 (serveMain) [查看源码](../../src/ops/serve.ts#L53)

<a id="shared-wecom-intent"></a>
**`approved_intent`** 项目记录的已确认接入约束是使用企业微信 AI Bot 长连接支持双向聊天，无需公网回调；当前实际接入见接口篇。项目记录提供意图来源，仓库没有结构化 Accepted ADR 可用于逐项落实判定。

来源: src/channel/wecom.ts:2 (SDK import) [查看源码](../../src/channel/wecom.ts#L2)；来源: AGENTS.md:15 (项目定位) [查看项目记录](../../AGENTS.md)

## 技术栈说明

<a id="run-source-deploy"></a>
**`observed`** 应用的源码部署入口为 src/index.ts，使用 Node 的 TypeScript 类型剥离运行。包要求 Node ≥22.19.0，npm run build 仅执行 tsc --noEmit，npm 暴露的 minipibot 命令由 bin/minipibot.js 承接。

来源: package.json:6 (bin) [查看源码](../../package.json#L6)；来源: package.json:9 (engines) [查看源码](../../package.json#L9)

<a id="run-npm-versions"></a>
**`observed`** 应用唯一声明的生产 npm 依赖是 @wecom/aibot-node-sdk ^1.0.7，锁文件解析为 1.0.7。开发依赖中的 Pi SDK 和 pi-memory 固定为 1.7.0 和 0.1.42，私有运行时清单使用同样的版本。@types/node ^24 与 TypeScript ^5.8 分别锁定到 24.19.4 与 5.9.3。

来源: package.json:19 (dependencies) [查看源码](../../package.json#L19)；来源: package.json:22 (devDependencies) [查看源码](../../package.json#L22)

<a id="data-model-runtime"></a>
**`observed`** 服务启动时创建一个供该进程各会话共享的 ModelRuntime。凭据路径为 agentDir/auth.json，服务可注入默认 provider 的环境变量 API key。外部模型目录使用配置的 modelsJsonPath，文件缺失时显式传 null 以禁用全局配置回退。目录初始化报错会终止创建，配置模型无法定位时退到首个可用模型，无可用模型则报错。

来源: src/ops/serve.ts:56 (serveMain) [查看源码](../../src/ops/serve.ts#L56)；来源: src/agent/session.ts:33 (createBotRuntime) [查看源码](../../src/agent/session.ts#L33)

## 系统上下文

<a id="chat-ws-lifecycle"></a>
**`observed`** 生产通道使用官方 AiBot.WSClient。连接事件即可把状态设为已连接，认证事件另行记录。普通断线更新状态并由 SDK 重连，运行中的认证耗尽、重连耗尽或被替换下线会触发默认 exit(1)，直接退出。相关事件分流由 fake transport 测试覆盖。

来源: src/channel/wecom.ts:68 (constructor) [查看源码](../../src/channel/wecom.ts#L68)；来源: src/channel/wecom.ts:98 (start) [查看源码](../../src/channel/wecom.ts#L98)

```mermaid
flowchart LR
    User[企微用户] <--> WeCom[企业微信 AI Bot]
    Bot[MiniPiBot] <-->|出站 WebSocket| WeCom
    Terminal[终端操作员] -->|命令行| Bot
    Bot <-->|模型请求和响应| Model[模型提供方]
    Bot --> State[(本机状态目录)]
    Bot --> Engines[可选编码引擎]
```

## 整体架构图

<a id="path-text"></a>
**`inferred`** 企微文本经归一化和进程内去重进入服务分发。未被宿主处理消费的消息进入 ChatRouter。同 key 队列以轮次结算为推进点，答复回到通道进行分帧。模型超时会请求中止，已有本轮文本可作为回复。

来源: src/channel/wecom.ts:23 (DEDUP_CAP) [查看源码](../../src/channel/wecom.ts#L23)；来源: src/ops/serve.ts:162 (serveMain) [查看源码](../../src/ops/serve.ts#L162)

<a id="path-job"></a>
**`inferred`** 调度任务由运营者配置，按任务名防重入。每次运行创建独立内存会话，结束时释放，结果经可用通道推送或记录日志。

来源: src/config/setup-cli.ts:120 (setupJob) [查看源码](../../src/config/setup-cli.ts#L120)；来源: src/ops/serve.ts:150 (scheduler report) [查看源码](../../src/ops/serve.ts#L150)

```mermaid
flowchart LR
    SDK[企微 SDK] --> Serve[服务入口]
    Serve --> Gate[宿主命令和附件处理]
    Serve --> Router[ChatRouter]
    Router --> Resource[ChatResource]
    Resource --> Session[Pi SDK 会话]
    Resource --> Tools[按权限装配的宿主工具]
    Jobs[间隔调度] --> JobSession[独立临时会话]
    JobSession -->|已创建客户端且配置目标| SDK
    JobSession -->|无客户端或无通知目标| JobLog[任务日志]
```

## 架构驱动力与机制

<a id="invariant-chat-trust"></a>
**`inferred`** 群聊与单聊的信任差异在装配时决定，并由审批及附件各自的宿主入口补充。定时任务另用运营者配置的工具集。

来源: src/chat/assembly.ts:32 (buildChatToolset) [查看源码](../../src/chat/assembly.ts#L32)；来源: src/channel/attachments.ts:107 (receive) [查看源码](../../src/channel/attachments.ts#L107)

<a id="invariant-session-key"></a>
**`inferred`** 同一 chatKey 的队列和持久会话目录以各自稳定的键关联。等待轮次稳定结算才可提交下一批，空闲回收后重开仍使用同一目录。

来源: src/chat/router.ts:125 (handle) [查看源码](../../src/chat/router.ts#L125)

<a id="quality-disk"></a>
**`inferred`** 日志按文件大小与保留数轮转。会话的超限处理发生在可回收和重开节点，暂存文件按收件箱清理。三类数据约束分别观测。

来源: src/ops/serve.ts:41 (serveMain) [查看源码](../../src/ops/serve.ts#L41)；来源: src/chat/router.ts:345 (sweep) [查看源码](../../src/chat/router.ts#L345)

## 部署与运行时

<a id="run-systemd-deploy"></a>
**`observed`** 随仓库交付的 systemd unit 在 /opt/minipibot 以源码形态启动，Node old-space 上限为 256 MiB，服务设 Restart=always、5 秒重启间隔以及 350M/450M 的 MemoryHigh/MemoryMax。安装脚本面向 ARM64，其他架构打印警告后继续。脚本要求 systemctl，安装应用生产依赖和私有 Pi 运行时，再安装并启用 unit。

来源: deploy/minipibot.service:8 (WorkingDirectory) [查看源码](../../deploy/minipibot.service#L8)；来源: deploy/minipibot.service:11 (ExecStart) [查看源码](../../deploy/minipibot.service#L11)

<a id="run-compiled-launcher"></a>
**`observed`** build:bin 用 Bun 打包出面向 Node 的 ESM 应用并前置 node shebang（全平台单一 JS 产物，无交叉编译），由系统 Node（≥22.19，需在 PATH）直接执行；产物启动时自声明 `MINIPIBOT_COMPILED_EXECUTABLE` 为自身路径。二进制部署仍依赖 Node 和状态目录内的私有 Pi 运行时。

来源: scripts/build-bin.mjs (bun build) [查看源码](../../scripts/build-bin.mjs)；来源: src/cli/bin-entry.ts (自声明) [查看源码](../../src/cli/bin-entry.ts)

<a id="run-service-backends"></a>
**`observed`** CLI 在 Linux 检测到 systemd 及已安装 unit 时通过 systemctl 管理服务，否则使用内置守护进程及状态目录下的 minipibot.pid。编译版 start 直接在前台运行。另有发布脚本以 nohup 启动二进制的 run 子命令，通过 launcher.pid 中保存的进程标识定位待停止进程。

来源: src/ops/service.ts:13 (resolveBackend) [查看源码](../../src/ops/service.ts#L13)；来源: src/ops/service.ts:34 (pidFilePath) [查看源码](../../src/ops/service.ts#L34)

<a id="run-systemd-boundary"></a>
**`observed`** 交付的 unit 以 `minipibot` 用户运行，设 `NoNewPrivileges=true`、`ProtectSystem=strict` 和 `ProtectHome=tmpfs`，绑定 `/home/minipibot/.minipibot`，显式允许写 `/opt/minipibot`，并启用 `PrivateTmp`。这组限制作用于 systemd 服务及其子进程。编码执行已于 2026-12 移除 bubblewrap 依赖（门禁链模型，详见 05_CONFIG_MANAGEMENT.md#run-platform-sandbox）。

来源: deploy/minipibot.service:7 (服务用户) [查看源码](../../deploy/minipibot.service#L7)；来源: deploy/minipibot.service:20 (unit hardening) [查看源码](../../deploy/minipibot.service#L20)

<a id="run-launcher-log"></a>
**`observed`** 发布启动脚本用 `nohup` 拉起二进制，把 stdout 与 stderr 追加到状态目录的 `logs/launcher.log`。应用日志器轮转自己的 `logs/minipibot.log`；`launcher.log` 的保留需由外部运维安排。

来源: scripts/start.sh:9 (log_file) [查看源码](../../scripts/start.sh#L9)；来源: scripts/start.sh:48 (nohup) [查看源码](../../scripts/start.sh#L48)

## 故障域与恢复路径

<a id="failure-channel"></a>
**`inferred`** 普通断线由 SDK 负责重连。认证或重连耗尽、或被替换时，生产默认回调直接退出。交付的 systemd unit 负责重启，内置 daemon 与 nohup 启动方式需要人工再次启动或额外监督器。SIGTERM、SIGINT 和延迟重启走另一条关停路径。关停先关闭通道，再等待在途工作，因此临近退出的模型结果可能无法完成企微送达。

来源: src/channel/wecom.ts:68 (constructor) [查看源码](../../src/channel/wecom.ts#L68)；来源: src/ops/serve.ts:195 (serveMain) [查看源码](../../src/ops/serve.ts#L195)

<a id="failure-startup"></a>
**`inferred`** 根配置、SDK 与模型目录属于启动路径；初始化异常可使聊天和调度同时不可用。启用企微时的凭据检查也位于同一入口，只有配置关闭企微的启动形态继续独立调度。

来源: src/ops/serve.ts:41 (serveMain) [查看源码](../../src/ops/serve.ts#L41)；来源: src/ops/serve.ts:56 (serveMain) [查看源码](../../src/ops/serve.ts#L56)

## 质量属性场景

<a id="quality-buffer"></a>
**`inferred`** 当同一会话的模型轮进行中而下一批消息到达，路由先缓冲，再合并可合并的消息；满队列立即返回繁忙。理解用户收到的回复需要同时看消息分组和轮次结算。

来源: src/chat/router.ts:125 (handle) [查看源码](../../src/chat/router.ts#L125)

<a id="quality-dedup"></a>
**`inferred`** 重连场景下，通道对仍存在于去重缓存的 msgid 抑制重复处理；覆盖范围是当前进程内的有界记录。

来源: src/channel/wecom.ts:68 (constructor) [查看源码](../../src/channel/wecom.ts#L68)；来源: src/channel/wecom.ts:23 (DEDUP_CAP) [查看源码](../../src/channel/wecom.ts#L23)

<a id="shared-pi-measurements"></a>
**`unknown`** 树莓派 4 的导入 RSS、十轮后 RSS 和峰值 RSS 缺少仓库内设备实测。MemoryHigh 和 MemoryMax 是服务配置值，AGENTS 中的 Pi 内存区间是估算。

来源: deploy/minipibot.service:17 (systemd 配置) [查看源码](../../deploy/minipibot.service#L17)；来源: AGENTS.md:73 (资源预算) [查看项目记录](../../AGENTS.md)；来源: AGENTS.md:137 (验证状态) [查看项目记录](../../AGENTS.md)

## 项目结构说明

服务和运维入口位于 `src/`，宿主能力放在 `tools/`。源码文件、导出符号与本地导入关系见 [模块索引](indexes/module_index.json)。

## 风险与待确认

<a id="shared-approval-record-conflict"></a>
**`unknown`** 项目记录一处以用户定则要求白名单外自由 shell 一律拒绝，复用清单也记载曾否决交互审批。相邻章节描述管理员三级审批。当前代码有审批入口，显式批准调用 shell，且保存会话或永久授权后，Bash 工具再次命中该授权仍会拒绝执行。历史记录与实现存在差异。审批例外的批准范围、认可的执行器以及持久授权的预期语义在冻结记录中缺少可核对的正式决策，按待确认处理。

来源: src/ops/serve.ts:83 (审批装配) [查看源码](../../src/ops/serve.ts#L83)；来源: src/ops/serve.ts:89 (审批执行器) [查看源码](../../src/ops/serve.ts#L89)；来源: AGENTS.md:102 (shell 安全原则) [查看项目记录](../../AGENTS.md)；来源: AGENTS.md:103 (命令审批) [查看项目记录](../../AGENTS.md)；来源: AGENTS.md:128 (复用清单) [查看项目记录](../../AGENTS.md)

真实通道交付和树莓派运行效果需要分别取证。源码版本、模拟测试和部署参数各自提供不同观察范围。 [仓库验证记录](../../AGENTS.md) · [冻结输入清单](metadata.json)

冻结输入中，`docs/adr/`、`docs/architecture/`、`docs/domain/`、`docs/domains/` 均无文件，领域对齐和设计、实现矩阵的标准文件名也无匹配。结构化 Accepted ADR 和领域引用的覆盖缺口记录在元数据，依据是 `snapshot.files` 的输入路径清单。 [查看覆盖缺口与快照](metadata.json)

## 关联文档

[工具库](06_UTILS_LIBRARIES.md) · [核心模块](02_CORE_MODULES.md)
