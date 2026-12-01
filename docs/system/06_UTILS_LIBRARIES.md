# 工具库

## 文档范围与基线

源码基线 `4eed665928e6`（2026-11-30），单系统首次生成。`observed` 表示已核对的实现或配置，`approved_intent` 表示项目记录的已确认意图，`inferred` 表示从基础事实得到的推导，`unknown` 表示证据缺口。

[部署手册](../INSTALL.md)

[architecture_analysis_index](indexes/architecture_analysis_index.json) · [data_flow_index](indexes/data_flow_index.json) · [integration_index](indexes/integration_index.json) · [observability_index](indexes/observability_index.json) · [ownership_index](indexes/ownership_index.json) · [runtime_index](indexes/runtime_index.json) · [security_index](indexes/security_index.json) · [utils_index](indexes/utils_index.json)

## 共享能力总览

<a id="data-public-text"></a>
**`observed`** 网页读取接受文本、JSON 和 XHTML 等指定内容类型，按实际流量限制正文 2 MiB 并拒绝非 identity 编码。HTML 用静态提取器去掉脚本及若干非正文标签，返回最终 URL、可选标题和最多 20,000 字符的正文。默认超时 30 秒，可与调用方取消信号合并。

来源: tools/fetch-url.ts:8 (MAX_CHARS) [查看源码](../../tools/fetch-url.ts#L8)；来源: tools/fetch-url.ts:99 (extractReadableText) [查看源码](../../tools/fetch-url.ts#L99)

<a id="data-document-dispatch"></a>
**`observed`** 文档读取按扩展名分派 Office、PDF、压缩包或文本处理，未知扩展尝试文本读取。普通文档输入上限 50 MiB，直接文本读取上限 20 MiB，支持带 BOM 的 UTF-16，否则按 UTF-8 读取并以开头的空字节作二进制判断。正文默认最多 20,000 字符，列表界面最多显示 200 个返回条目。

来源: tools/doc-read.ts:30 (MAX_DOC_CHARS) [查看源码](../../tools/doc-read.ts#L30)；来源: tools/doc-read.ts:85 (readTextLike) [查看源码](../../tools/doc-read.ts#L85)

<a id="data-document-preview"></a>
**`observed`** ZIP、7z、TAR 可列表并按指定成员预览，成员名先过敏感检查。TAR 预览及 gzip 解包使用 stateDir/tmp/archive-* 临时目录并在 finally 删除。gzip 解包后视为 TAR 列表或文本。附件 Markdown 复用文档提取，给正文加净化标题，XLSX 的制表符分节转换成 Markdown 表格。

来源: tools/doc-read.ts:116 (withScratch) [查看源码](../../tools/doc-read.ts#L116)；来源: tools/doc-read.ts:133 (readDocumentPath) [查看源码](../../tools/doc-read.ts#L133)

<a id="run-pi-coding-tools"></a>
**`observed`** 管理员单聊及终端操作员的装配可加入原生 Pi 编码工具；群聊、普通单聊与全员白名单 bash 档无此工作区能力。文件工具通过限制在工作区的真实路径检查接入 Pi 原生操作，编码 bash 走独立的编码运行器。

来源: src/assembly.ts:85 (trustFor) [查看源码](../../src/assembly.ts#L85)；来源: src/assembly.ts:91 (chatToolsFor) [查看源码](../../src/assembly.ts#L91)

<a id="run-claude-tool"></a>
**`observed`** 源码保留 claude_code 工厂，但当前聊天装配未注册该工具。工厂检查工作目录白名单与真实路径，单个工具实例同一时刻执行一项。它通过 execFile 直接启动 Claude CLI，以 stdin 传任务，权限模式和 allowedTools 由宿主提供；该入口的约束为目录检查、CLI 权限配置及超时取消。

来源: src/assembly.ts:32 (buildChatToolset) [查看源码](../../src/assembly.ts#L32)；来源: src/assembly.ts:91 (chatToolsFor) [查看源码](../../src/assembly.ts#L91)

<a id="run-a2a"></a>
**`observed`** a2a_call 仅向运营者预配并按名称选中的 HTTP(S) agent 发起 A2A JSON-RPC 请求，可附 Bearer 凭据。先探测 agent card，要求 RPC endpoint 与配置地址同源，两阶段均拒绝重定向且共享 60 秒超时。工具调用 message/send，校验响应 ID 后返回结果，远端结果可仍处于进行中或需输入状态。

来源: src/config/config.ts:163 (parseA2aAgents) [查看源码](../../src/config/config.ts#L163)；来源: src/assembly.ts:32 (buildChatToolset) [查看源码](../../src/assembly.ts#L32)；[关联条目](03_API_INTERFACE.md#run-a2a)

## 内部可复用组件

<a id="data-office-parsers"></a>
**`observed`** OOXML 解析器经调用方提供的 ZIP 成员读取接口扫描 XML。DOCX 从 word/document.xml 提取段落，XLSX 根据工作簿关系读取工作表和可选共享字符串并输出分节 TSV，PPTX 依据演示文稿关系按页输出文本。坏的单页或单表可跳过，表数、行列和幻灯片数受各自解析上限控制。

来源: tools/ooxml.ts:8 (MAX_SHEETS) [查看源码](../../tools/ooxml.ts#L8)；来源: tools/ooxml.ts:75 (extractDocx) [查看源码](../../tools/ooxml.ts#L75)

<a id="data-pdf-parser"></a>
**`observed`** PDF 文本提取先检查常规文件、20 MiB 大小和文件头，再调用 pdftotext。仅程序不存在或退出码为 1 时进入内置流解析。内置路径限制已接受的流数和解压字节预算，尝试从文本操作符及字符映射恢复文本。扫描图片没有可用文本层时返回错误。

来源: tools/pdf-text.ts:14 (MAX_PDF_BYTES) [查看源码](../../tools/pdf-text.ts#L14)；来源: tools/pdf-text.ts:118 (extractContent) [查看源码](../../tools/pdf-text.ts#L118)

<a id="run-workspace-lock"></a>
**`observed`** 工作区执行包装器用根目录真实路径的 SHA-256 派生 coding-locks 锁名，以独占创建写入 PID，遇到现有锁直接拒绝，操作结束后尝试删除锁。锁的作用域为共享同一状态目录且经此包装器进入的工作区操作。

来源: src/infra/workspaces.ts:69 (CodingWorkspace.root) [查看源码](../../src/infra/workspaces.ts#L69)；来源: src/infra/workspaces.ts:84 (CodingWorkspace.run) [查看源码](../../src/infra/workspaces.ts#L84)；[关联条目](04_DATA_MODEL.md#run-workspace-lock)

<a id="data-log-retention"></a>
**`observed`** 服务初始化进程级日志到 stateDir/logs/minipibot.log，默认级别 info，默认同时输出到控制台。单文件默认上限 50 MiB，保留当前文件及 .1、.2 两个轮转文件。同步追加前按字节计量，超大的单条记录按 UTF-8 边界截断。轮转失败时尝试截断当前文件，轮转仍不可用时跳过该条文件写入。初始化前或文件句柄不可用时仍输出到控制台。

来源: src/serve.ts:41 (serveMain) [查看源码](../../src/serve.ts#L41)；来源: src/infra/logger.ts:9 (MAX_LOG_BYTES) [查看源码](../../src/infra/logger.ts#L9)；[关联条目](04_DATA_MODEL.md#data-log-retention)

## 外部依赖治理

<a id="run-npm-versions"></a>
**`observed`** 应用唯一声明的生产 npm 依赖是 @wecom/aibot-node-sdk ^1.0.7，锁文件解析为 1.0.7。开发依赖中的 Pi SDK 和 pi-memory 固定为 1.7.0 和 0.1.42，私有运行时清单使用同样的版本。@types/node ^24 与 TypeScript ^5.8 分别锁定到 24.19.4 与 5.9.3。

来源: package.json:19 (dependencies) [查看源码](../../package.json#L19)；来源: package.json:22 (devDependencies) [查看源码](../../package.json#L22)；[关联条目](01_SYSTEM_OVERVIEW.md#run-npm-versions)

<a id="run-private-sdk-management"></a>
**`observed`** pi install/update/uninstall 通过状态目录级运行时锁串行。安装基于私有清单并可合入显式 npm 扩展，将候选依赖装入发布目录，验证后用 rename 切换 current；失败清理未激活候选。卸载删除 runtime 与本地 extensions 目录，保留会话、记忆和凭据。正在运行的服务重启后采用新发布。

来源: src/ops/pi-runtime.ts:32 (parseSources) [查看源码](../../src/ops/pi-runtime.ts#L32)；来源: src/ops/pi-runtime.ts:45 (withRuntimeLock) [查看源码](../../src/ops/pi-runtime.ts#L45)；[关联条目](04_DATA_MODEL.md#run-private-sdk-management)

<a id="run-bundled-skill"></a>
**`observed`** 私有运行时安装调用宿主安装器，把内置网页阅读技能写入 `skills/fetch-url/SKILL.md`，独占创建并保留已存在的文件。会话资源加载器按选项显式挂载状态目录的 `skills/`。显式挂载技能时，未授予 `webAccess` 的会话只过滤名为 `fetch-url` 的技能，其余已挂载技能仍可见。网页工具则按会话信任配置单独注入。

来源: src/ops/pi-runtime.ts:125 (installRuntime) [查看源码](../../src/ops/pi-runtime.ts#L125)；来源: src/ops/pi-runtime.ts:143 (installRuntime) [查看源码](../../src/ops/pi-runtime.ts#L143)；[关联条目](02_CORE_MODULES.md#run-bundled-skill)

## 横切机制

<a id="data-public-target"></a>
**`observed`** 公开抓取只接受无内嵌凭据的 HTTP(S) URL，逐跳解析地址并要求所有解析结果通过公网地址判断，最多跟随 5 次重定向。系统 DNS 仅返回识别出的代理保留地址时可使用配置的备用 DNS。默认请求固定到已校验地址，同时保留原主机名给 Host 和 TLS。注入 fetchImpl 时连接建立由注入实现负责。

来源: tools/fetch-url.ts:24 (createFallbackDnsResolver) [查看源码](../../tools/fetch-url.ts#L24)；来源: tools/fetch-url.ts:39 (isPublicIp) [查看源码](../../tools/fetch-url.ts#L39)

<a id="data-public-attachment-download"></a>
**`observed`** 附件下载复用公开抓取的逐跳校验，附加每一跳必须是 HTTPS。下载将调用方信号和默认 30 秒超时合并，按响应声明和实际读取字节双重检查调用方设定的大小上限，仅接受 identity 编码，返回 Buffer 和 Content-Disposition。

来源: tools/fetch-url.ts:198 (withPublicResponse) [查看源码](../../tools/fetch-url.ts#L198)；来源: tools/fetch-url.ts:231 (downloadPublicAttachment) [查看源码](../../tools/fetch-url.ts#L231)

<a id="data-archive-limits"></a>
**`observed`** 归档层定义输入体积、成员数、解压总量、单成员大小及列表数量限制。文档路径对成员预览、Office ZIP 读取及打包使用更紧的参数，其中总量 24 MiB、单成员 8 MiB。ZIP 成员读取支持存储和 Deflate，gzip 解包使用流式计量，7z 成员通过外部程序读取并校验长度。落盘解包路径由 safeMemberPath 检查。

来源: tools/archives.ts:14 (ArchiveLimits) [查看源码](../../tools/archives.ts#L14)；来源: tools/archives.ts:51 (safeMemberPath) [查看源码](../../tools/archives.ts#L51)

<a id="data-document-access"></a>
**`observed`** 聊天侧本地读文档和打包能力只装配给有工作区的管理员单聊或终端操作员。路径检查对请求路径和解析后路径做不区分大小写的敏感子串校验，工作区回调存在时再限制目标范围。新输出解析父目录，读取要求单链接的常规文件。附件转换由服务直接调用解析器，未传聊天工作区回调。

来源: src/assembly.ts:115 (createChatResource) [查看源码](../../src/assembly.ts#L115)；来源: src/assembly.ts:146 (createChatResource) [查看源码](../../src/assembly.ts#L146)；[关联条目](04_DATA_MODEL.md#data-document-access)

<a id="run-platform-sandbox"></a>
**`observed`**（2026-12 更新：沙箱已移除）编码执行不再使用 bubblewrap。pi 编码 Bash 经 `tools/coding-exec.ts` 的门禁链执行：敏感/硬拒命令文本扫描 → auto-reviewer 风险判决（allow 放行 / deny 拒 / ask 转审批卡）→ 用户 /approve 放行后 bash -c 直跑宿主（cwd=工作区）；无审批通道时 ask fail-closed 拒。外部引擎（claude/agy）直跑宿主（独立 HOME 凭据种子、cwd=工作区）。所有平台共用 detached 进程组、超时 SIGKILL、输出截断、onData 流式输出机制；Windows 开发形态经 PATH 解析 bash。

来源: tools/coding-exec.ts (runCodingCommand) [查看源码](../../tools/coding-exec.ts)；来源: tools/exec-reviewer.ts [查看源码](../../tools/exec-reviewer.ts)；[关联条目](05_CONFIG_MANAGEMENT.md#run-platform-sandbox)

## 依赖中心性与演进约束

<a id="hotspot-docs"></a>
**`inferred`** 公开网页、附件下载、归档和 Office 解析通过少量共享入口复用检查。更改地址规则、归档成员语义或大小限制时，应同时核对网页和附件消费者以及本地文档读写。

来源: tools/fetch-url.ts:24 (createFallbackDnsResolver) [查看源码](../../tools/fetch-url.ts#L24)；来源: tools/fetch-url.ts:198 (withPublicResponse) [查看源码](../../tools/fetch-url.ts#L198)

<a id="hotspot-runtime"></a>
**`inferred`** Pi 工作区 Bash 与外部引擎共用创建进程和超时终止实现。网络命名空间、HOME 或二进制装载方式的改动影响两种调用方和不同平台。

来源: tools/coding-exec.ts (runCodingCommand/runExternalEngine) [查看源码](../../tools/coding-exec.ts)；来源: src/assembly.ts:174 (executeExternal) [查看源码](../../src/assembly.ts#L174)；[关联条目](02_CORE_MODULES.md#hotspot-runtime)

```mermaid
flowchart LR
    Doc[doc-read] --> Archive[archives]
    Doc --> OOXML[ooxml]
    Doc --> PDF[pdf-text]
    OOXML --> Archive
    Attach[企微附件] --> Fetch[fetch-url]
    Attach --> Doc
    Pi[Pi 工作区工具] --> Exec[coding-exec 门禁执行]
    External[外部编码引擎] --> Exec
```

## 升级、废弃与替代策略

<a id="run-private-sdk-loading"></a>
**`observed`** SDK 和 pi-memory 从 <stateDir>/runtime/current 指向的私有发布目录动态加载，加载器校验包入口的真实路径并把 Pi agent 目录设为 <stateDir>/.pi。当前发布按进程和状态目录固定，PID 使用记录协助保留仍在使用的发布。只有 Node 测试上下文且 MINIPIBOT_TEST_SDK=1 时才允许回退至应用依赖。

来源: src/infra/sdk.ts:15 (currentRuntime) [查看源码](../../src/infra/sdk.ts#L15)；来源: src/infra/sdk.ts:66 (pruneOldRuntimes) [查看源码](../../src/infra/sdk.ts#L66)；[关联条目](02_CORE_MODULES.md#run-private-sdk-loading)

<a id="data-archive-publish"></a>
**`observed`** 打包支持 ZIP、7z 和单文件 gzip，缺省目录输出 .zip、文件输出 .gz。目录打包的目标必须在源目录之外，收集源条目并检查敏感路径后在输出父目录暂存。暂存文件 chmod 0600 后用硬链接发布，目标已存在时保持原文件，随后清理暂存目录。

来源: tools/doc-read.ts:197 (packArchivePath) [查看源码](../../tools/doc-read.ts#L197)；来源: tools/archives.ts:287 (collectArchiveSources) [查看源码](../../tools/archives.ts#L287)；[关联条目](04_DATA_MODEL.md#data-archive-publish)

PDF 提取具备有条件的内置回退，7z 操作依赖可用外部命令。引擎执行与 SDK 更新分别由进程包装器及私有运行时管理。

## 风险与待确认

<a id="shared-pi-measurements"></a>
**`unknown`** 树莓派 4 的导入 RSS、十轮后 RSS 和峰值 RSS 缺少仓库内设备实测。MemoryHigh 和 MemoryMax 是服务配置值，AGENTS 中的 Pi 内存区间是估算。

来源: deploy/minipibot.service:17 (systemd 配置) [查看源码](../../deploy/minipibot.service#L17)；来源: AGENTS.md:73 (资源预算) [查看项目记录](../../AGENTS.md)；来源: AGENTS.md:137 (验证状态) [查看项目记录](../../AGENTS.md)；[关联条目](01_SYSTEM_OVERVIEW.md#shared-pi-measurements)

编码执行门禁链（敏感/硬拒扫描 → auto-reviewer → 审批卡）在 test/tools/coding-exec.test.ts 与 e2e 验证。

## 关联文档

[配置管理](05_CONFIG_MANAGEMENT.md) · [系统概览](01_SYSTEM_OVERVIEW.md)
