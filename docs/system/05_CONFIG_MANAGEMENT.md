# 配置管理

## 文档范围与基线

源码基线 `4eed665928e6`（2026-11-30），单系统首次生成。`observed` 表示已核对的实现或配置，`approved_intent` 表示项目记录的已确认意图，`inferred` 表示从基础事实得到的推导，`unknown` 表示证据缺口。

[部署手册](../INSTALL.md)

[architecture_analysis_index](indexes/architecture_analysis_index.json) · [config_index](indexes/config_index.json) · [integration_index](indexes/integration_index.json) · [runtime_index](indexes/runtime_index.json) · [security_index](indexes/security_index.json) · [utils_index](indexes/utils_index.json)

## 配置来源与优先级

<a id="run-env-priority"></a>
**`observed`** 状态目录先由入口环境中的 MINIPIBOT_STATE_DIR 决定，缺省为 HOME 下的 .minipibot（HOME 缺失时基于当前目录）。常规配置按非空进程环境、状态目录 .env、代码默认值取值。启动将 .env 填入未设置或为空的进程环境键（.env 是唯一 env 文件载体；旧的无点 env 文件启动时一次性并入 .env 并改名 env.bak 留回滚），systemd 显式注入的键则属于进程环境。

来源: src/config/config.ts:63 (env) [查看源码](../../src/config/config.ts#L63)；来源: src/config/config.ts:121 (makeEnvLookup) [查看源码](../../src/config/config.ts#L121)

<a id="run-wecom-priority"></a>
**`observed`** 企微开关、机器人 ID、密钥和通知目标按字段解析。优先级为非空进程环境（已并入 .env）、channels.json、默认值；channels.json 缺失时兼容旧 channels.yaml。通道密钥以 $ 开头时按整个后缀查询进程环境，解析为空时继续尝试较低优先级。

来源: src/config/config.ts:194 (mergeEnvFile) [查看源码](../../src/config/config.ts#L194)；来源: src/config/config.ts:255 (loadConfig) [查看源码](../../src/config/config.ts#L255)

```mermaid
flowchart LR
    Sources[进程环境与状态文件] --> Loader[启动配置]
    Loader --> Serve[服务和终端]
    Models[模型目录] --> Runtime[ModelRuntime]
    Jobs[任务文件] --> Scheduler[间隔调度]
    Hooks[钩子文件] --> Event[事件触发时读取]
```

## 环境差异

<a id="run-source-deploy"></a>
**`observed`** 应用的源码部署入口为 src/index.ts，使用 Node 的 TypeScript 类型剥离运行。包要求 Node ≥22.19.0，npm run build 仅执行 tsc --noEmit，npm 暴露的 minipibot 命令由 bin/minipibot.js 承接。

来源: package.json:6 (bin) [查看源码](../../package.json#L6)；来源: package.json:9 (engines) [查看源码](../../package.json#L9)；[关联条目](01_SYSTEM_OVERVIEW.md#run-source-deploy)

<a id="run-systemd-deploy"></a>
**`observed`** 随仓库交付的 systemd unit 在 /opt/minipibot 以源码形态启动，Node old-space 上限为 256 MiB，服务设 Restart=always、5 秒重启间隔以及 350M/450M 的 MemoryHigh/MemoryMax。安装脚本面向 ARM64，其他架构打印警告后继续。脚本要求 systemctl，安装应用生产依赖和私有 Pi 运行时，再安装并启用 unit。

来源: deploy/minipibot.service:8 (WorkingDirectory) [查看源码](../../deploy/minipibot.service#L8)；来源: deploy/minipibot.service:11 (ExecStart) [查看源码](../../deploy/minipibot.service#L11)；[关联条目](01_SYSTEM_OVERVIEW.md#run-systemd-deploy)

<a id="run-platform-sandbox"></a>
**`observed`**（2026-12 更新：沙箱已移除）编码执行不再使用 bubblewrap。pi 编码 Bash 经 `tools/coding-exec.ts` 的门禁链执行：敏感/硬拒命令文本扫描 → auto-reviewer 风险判决（allow 放行 / deny 拒 / ask 转审批卡）→ 用户 /approve 放行后 bash -c 直跑宿主（cwd=工作区）；无审批通道时 ask fail-closed 拒。外部引擎（claude/agy）直跑宿主（独立 HOME 凭据种子、cwd=工作区）。所有平台共用 detached 进程组、超时 SIGKILL、输出截断、onData 流式输出机制；Windows 开发形态经 PATH 解析 bash。

来源: tools/coding-exec.ts (runCodingCommand) [查看源码](../../tools/coding-exec.ts)；来源: tools/exec-reviewer.ts [查看源码](../../tools/exec-reviewer.ts)

<a id="run-systemd-boundary"></a>
**`observed`** 交付的 unit 以 `minipibot` 用户运行，设 `NoNewPrivileges=true`、`ProtectSystem=strict` 和 `ProtectHome=tmpfs`，绑定 `/home/minipibot/.minipibot`，显式允许写 `/opt/minipibot`，并启用 `PrivateTmp`。这组限制作用于 systemd 服务及其子进程。编码执行已于 2026-12 移除 bubblewrap 依赖（门禁链模型，详见 05_CONFIG_MANAGEMENT.md#run-platform-sandbox）。

来源: deploy/minipibot.service:7 (服务用户) [查看源码](../../deploy/minipibot.service#L7)；来源: deploy/minipibot.service:20 (unit hardening) [查看源码](../../deploy/minipibot.service#L20)；[关联条目](01_SYSTEM_OVERVIEW.md#run-systemd-boundary)

## 核心配置目录

<a id="run-model-state-writers"></a>
**`observed`** 模型 setup 命令维护模型目录，--set 把默认 provider/id 写入状态目录 .env，--set 与 --add-model 同时写入 models.enabled.json。应用装配从有效启用项和默认模型生成会话可选列表，启用列表缺失或为空时使用模型目录中的条目。

来源: src/config/setup-cli.ts:79 (setupModel) [查看源码](../../src/config/setup-cli.ts#L79)；来源: src/config/setup.ts:150 (setModel) [查看源码](../../src/config/setup.ts#L150)；[关联条目](04_DATA_MODEL.md#run-model-state-writers)

<a id="run-channel-state-writers"></a>
**`observed`** setup channel wecom 更新 channels.json 指定字段并同步状态目录 .env，密钥引用原样保存。共用 JSON 写入器以权限 0600 创建同目录临时文件后 rename；兼容读取器仅在 JSON 文件缺失时读取同名旧 YAML。两份配置按顺序分别写入。

来源: src/config/setup-cli.ts:178 (setupChannel) [查看源码](../../src/config/setup-cli.ts#L178)；来源: src/config/setup.ts:438 (writeChannelsJson) [查看源码](../../src/config/setup.ts#L438)；[关联条目](04_DATA_MODEL.md#run-channel-state-writers)

<a id="run-workspace-selection"></a>
**`observed`** 编码工作区支持运营者在 <stateDir>/workspaces.json 配置的绝对路径别名，选择结果保存在 CodingWorkspace 实例。选址使用真实路径，拒绝覆盖用户主目录、与状态目录重叠以及不同项目路径相互嵌套。默认 scratch 位于 <stateDir>/tmp/coding/<会话派生键>，创建后验证各级路径未被符号链接改写。

来源: src/infra/workspaces.ts:13 (aliases) [查看源码](../../src/infra/workspaces.ts#L13)；来源: src/infra/workspaces.ts:41 (CodingWorkspace.select) [查看源码](../../src/infra/workspaces.ts#L41)

<a id="run-jobs"></a>
**`observed`** setup job 管理 jobs.json，运行端在服务启动时读入，JSON 缺失时兼容 jobs.yaml，读取或解析异常回退为空列表。调度器用定时器按任务名防重入并隔离异常。每次任务开内存会话，有企微客户端与通知目标时推送结果，其余情况输出到终端。

来源: src/config/setup-cli.ts:120 (setupJob) [查看源码](../../src/config/setup-cli.ts#L120)；来源: src/config/setup.ts:633 (addJob) [查看源码](../../src/config/setup.ts#L633)；[关联条目](02_CORE_MODULES.md#run-jobs)

## Secret 与访问控制

<a id="run-model-config-auth"></a>
**`observed`** 模型目录路径与默认 provider/id 走常规配置优先级。创建模型运行时时读取所选目录，仅在文件存在时传入 modelsPath，否则显式传 null；凭据由隔离的 .pi/auth.json 与启动时读取的默认 provider 环境密钥接入，.env 通过进程环境参与读取。配置文件变更需重建运行时。

来源: src/config/config.ts:186 (loadConfig) [查看源码](../../src/config/config.ts#L186)；来源: src/config/config.ts:208 (loadConfig) [查看源码](../../src/config/config.ts#L208)；[关联条目](04_DATA_MODEL.md#run-model-config-auth)

<a id="run-policy-config"></a>
**`observed`** 敏感目标模式与 shell 硬拒列表为代码默认项和配置项的并集。bash 白名单采用配置替换默认值，管理员审批模式接受 admin 或 off。会话时限、并发与队列等经正安全整数校验，无效值可使配置加载失败。

来源: src/config/config.ts:141 (unionEnvList) [查看源码](../../src/config/config.ts#L141)；来源: src/config/config.ts:153 (positiveInt) [查看源码](../../src/config/config.ts#L153)

<a id="run-external-coding"></a>
**`observed`** 显式外部编码支持 claude 与 agy，要求运营者配置可执行的绝对路径。引擎以工作区运行，经 stdin 得到任务，使用按引擎持久化的 coding-homes 目录；Claude 在源文件存在时复制当前用户的 .claude/settings.json。宿主按编码超时执行，并提取受长度限制的 JSON 文本结果。

来源: src/assembly.ts:174 (executeExternal) [查看源码](../../src/assembly.ts#L174)；来源: tools/coding-exec.ts (resolveEngineExecutable) [查看源码](../../tools/coding-exec.ts)；[关联条目](04_DATA_MODEL.md#run-external-coding)

## 配置控制面与失效半径

<a id="run-hooks-events"></a>
**`observed`** setup hook 维护 hooks.json。服务触发 message、turn_end、command 时重新读取配置，匹配项并发运行。命令钩子以固定 argv 调用 execFile，并在继承的环境中设置聊天文本、答复及 JSON 事件数据；webhook 将事件作为 JSON 发送。每项执行受超时约束，错误写日志。

来源: src/config/setup-cli.ts:149 (setupHook) [查看源码](../../src/config/setup-cli.ts#L149)；来源: src/serve.ts:108 (serveMain) [查看源码](../../src/serve.ts#L108)；[关联条目](03_API_INTERFACE.md#run-hooks-events)

<a id="run-hook-url-boundary"></a>
**`observed`** Webhook 的目标和头部来自运营者配置。发送前验证初始 URL 的 HTTP(S) 协议、无嵌入式凭据，并拒绝源码列出的两个元数据主机名。请求使用 fetch 的默认重定向策略，该检查的适用范围为初始 URL。

来源: src/ops/hooks.ts:125 (runHook) [查看源码](../../src/ops/hooks.ts#L125)；来源: src/ops/hooks.ts:138 (postJson) [查看源码](../../src/ops/hooks.ts#L138)

<a id="failure-startup"></a>
**`inferred`** 根配置、SDK 与模型目录属于启动路径；初始化异常可使聊天和调度同时不可用。启用企微时的凭据检查也位于同一入口，只有配置关闭企微的启动形态继续独立调度。

来源: src/serve.ts:41 (serveMain) [查看源码](../../src/serve.ts#L41)；来源: src/serve.ts:56 (serveMain) [查看源码](../../src/serve.ts#L56)；[关联条目](01_SYSTEM_OVERVIEW.md#failure-startup)

## 变更、校验与回滚

<a id="run-doctor"></a>
**`observed`** doctor 汇报状态目录及权限、模型凭据与环境引用、企微配置、服务后端和恢复信息等检查结果。--fix 执行检查项提供的修复，例如创建缺失目录与收紧权限；报告含 error 时退出码为 1。

来源: src/ops/doctor.ts:107 (permissionChecks) [查看源码](../../src/ops/doctor.ts#L107)；来源: src/ops/doctor.ts:148 (runDoctor) [查看源码](../../src/ops/doctor.ts#L148)；[关联条目](03_API_INTERFACE.md#run-doctor)

<a id="run-update"></a>
**`observed`** /update 走宿主固定运维入口。更新要求 Git 仓库和干净工作树，以进程内标记及有状态目录时的运行时锁串行；fetch origin 后检测目标版本变化，再重置源码并安装生产依赖。编译部署在源码变更时构建候选并执行 help 冒烟，随私有运行时激活切换二进制。失败时按已完成的步骤尝试恢复二进制、HEAD 和 node_modules，成功才触发重启。

来源: src/ops/ops.ts:62 (systemCommandReply) [查看源码](../../src/ops/ops.ts#L62)；来源: src/ops/ops.ts:89 (runUpdate) [查看源码](../../src/ops/ops.ts#L89)

<a id="run-restart"></a>
**`observed`** /update 与 /restart 的聊天入口仅授权单聊管理员，群聊交回后续路由。常驻服务的重启回调延迟 2 秒进入关停并依赖 systemd Restart=always 拉起；终端聊天用服务管理后端请求重启。

来源: src/ops/ops.ts:62 (systemCommandReply) [查看源码](../../src/ops/ops.ts#L62)；来源: src/ops/ops.ts:79 (runRestart) [查看源码](../../src/ops/ops.ts#L79)

## 风险与待确认

<a id="invariant-state-update"></a>
**`inferred`** JSON 文件替换提供单文件提交点。频道和默认模型配置跨文件写入，故障恢复时应分别核对各自文件的有效配置。

来源: src/config/setup-cli.ts:178 (setupChannel) [查看源码](../../src/config/setup-cli.ts#L178)；来源: src/config/setup-cli.ts:79 (setupModel) [查看源码](../../src/config/setup-cli.ts#L79)；[关联条目](02_CORE_MODULES.md#invariant-state-update)

切换配置时应根据各读取方的生效时机验证。配置键的源码枚举见 [配置索引](indexes/config_index.json)。

## 关联文档

[数据模型](04_DATA_MODEL.md) · [工具库](06_UTILS_LIBRARIES.md)
