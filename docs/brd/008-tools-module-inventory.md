# BRD-008 Hermes 工具与模块能力对照

本文是 [BRD-008](008-tools-module.md) 的签收清单。Hermes 源码路径相对于 `hermes-agent`，证据快照为 `2ec6d6b36735b3d67b60c638ec1df351bb88a774`。MiniPiBot 现状以 `7dda314` 的实际装配为准。源文件内部的多个操作归到相同模型入口，动态工具实例由对应能力行追踪。一个条目可关联多个需求。

| 状态 | 含义 |
|---|---|
| 复用 | MiniPiBot 已有相应行为，迁移并执行回归验证。 |
| 扩展 | 已有部分行为，补齐同组的缺失操作与目标入口。 |
| 新增 | 当前缺少模型侧入口或能力，需补齐。 |
| 适配 | 由选配后端、外部账户或专用客户端承接，具体集成逐项签收。 |

## MiniPiBot 现状基线

| 入口 | 已有能力或实际限制 | 证据 |
|---|---|---|
| 管理员单聊与终端 | `run_whitelisted_command`、`fetch_url`、按配置启用 `a2a_call`，工作区提供 `read_document`、`pack_archive`、`pi_code_agent`。满足审批与沙箱条件时提供 `run_shell_script`、`run_adopted_skill`、`request_workspace_mount`。 | [工具集](../../src/chat/assembly.ts#L42) · [条件装配](../../src/chat/assembly.ts#L175) |
| 外部编码 CLI | `/code claude`、`/code agy` 走 workspace 外部引擎。`claude_code` 工具工厂存在，现有聊天装配没有调用它。 | [外部编码入口](../../src/chat/assembly.ts#L300) · [工具工厂](../../tools/agent-calls.ts#L79) |
| 编码子会话 | SDK `read`、`write`、`edit`、`ls`、`find`、`grep`、`bash`；工作区门禁、显式技能挂载。任务工作单分阶段调用编码会话，支持审批、取消与恢复。 | [编码工具](../../tools/pi-coding.ts#L70) · [委派](../../src/chat/coding-agent.ts#L134) · [工作单](../../src/chat/task-workorder.ts) |
| 普通单聊与群聊 | 普通单聊有私有 `memory_*`，开关可再加白名单命令。群聊无模型工具与私有记忆。 | [信任矩阵](../../src/chat/assembly.ts#L98) · [记忆装配](../../src/chat/assembly.ts#L175) |
| 定时与内部分析 | 本机作业有白名单命令，企微工作流按配置仅有 `fetch_url` 或纯文本。后台一次性分析无工具。入站 A2A 按显式 skill 名单执行。 | [调度与 A2A](../../src/ops/serve.ts#L249) · [工作流](../../src/ops/workflow-runner.ts#L72) · [一次性会话](../../src/agent/session.ts#L405) |
| 扩展、输出与渠道 | 显式加载运营者安装的扩展。现有熔断包装 `customTools`，溢出落盘已用于部分工具，有界保留。通道接收附件和主动推送 Markdown，媒体发送待接入。 | [会话装配](../../src/agent/session.ts#L252) · [结果落盘](../../src/infra/spillover.ts#L30) · [附件](../../src/channel/attachments.ts) · [推送](../../src/channel/wecom.ts#L211) |

## Hermes 模型工具

静态核对得到 **60 个内建注册名**，含 Kanban、Discord 批量注册。另有 **12 个固定名称**，来自 3 个发现桥接入口、1 个 Bot Chat 注入入口及 8 个官方可选插件工具。共记录 **72 个固定工具名**。另列旧会话回放入口 `setup_mcp`。动态连接器、MCP、外部插件和上下文或记忆提供方可以增加运行时工具。

`tools/toolsets.py` 中有 49 个静态组和 41 个共享核心工具名，分组中的出现频次与注册数使用不同口径。例如 `kanban_schedule` 在看板模块批量注册。签收清单同时保留旧别名所对应的当前行为，`todo`、`cronjob`、`process`、`tour`、`tip` 分别映射到当前名称。`tools/calls.py:48`，`tools/todo_tool.py:299`。

### 注册、文件与执行

| 工具 | 用户操作和前提 | MiniPiBot | 证据 |
|---|---|---|---|
| `tool_search`、`tool_describe`、`tool_call` | 搜索获授权的延迟工具、查看完整参数、调用并获得结果。 | 新增 R01–R02。Pi `tool_search` 可复用，按入口验证对等。 | `tools/deferral.py:453,519,647,880` |
| `read_file` | 读取文本及支持的图像，按范围续读。 | 扩展 R03，复用 Pi `read`。 | `tools/file_tools.py:1488` |
| `write_file` | 写入指定文件，处理版本、冲突和检查点。 | 扩展 R03，复用 Pi `write`。 | `tools/file_tools.py:1489` |
| `patch` | 定点替换或补丁，受作用域、写入和并发检查约束。 | 扩展 R03，复用 Pi `edit`，补齐补丁格式覆盖。 | `tools/file_tools.py:1509` |
| `search_files` | 按内容、文件名、glob 等搜索，输出分页。 | 扩展 R03，复用 Pi `find`/`grep`/`ls`。 | `tools/file_tools.py:1511` |
| `terminal` | 受控 shell，支持 cwd、超时、环境、前后台和 PTY。 | 扩展 R03、R08，复用白名单与编码门禁。 | `tools/terminal_tool.py:1879` |
| `process_manage` | `list`、`poll`、`log`、`wait`、`kill`、`write`、`submit`、`close`、`handoff`。交接时绑定新所有者。 | 新增 R03、R07，进程 ID 与任务范围绑定。 | `tools/process_manage_tool.py:32,111` |
| `execute_code` | 在受控内核执行脚本，按权限调用其它工具并返回结果。 | 新增 R03、R08，隔离执行器选配。 | `tools/code_execution_tool.py:948`，`tools/code_execution_rpc.py` |

### 网页、浏览器与桌面

| 工具 | 用户操作和前提 | MiniPiBot | 证据 |
|---|---|---|---|
| `web_search` | 关键词搜索及来源，依提供方能力返回排序和摘要；支持条件满足时走提供方原生搜索。 | 新增 R04。 | `tools/web_tools.py:563`，`agent/transports/codex.py:245,257` |
| `web_extract` | 从 URL 提取正文、摘要和元数据，支持多 URL 能力。 | 扩展 R04，复用 `fetch_url`。 | `tools/web_tools.py:569` |
| `x_search` | 搜索 X 内容，需要配置 xAI。 | 适配 R04。 | `plugins/web/xai/__init__.py:10` |
| `browser_exec` | 有状态浏览器导航、读取、交互、截图和文件操作。需本地或远端浏览器。 | 适配 R04。 | `tools/browser_use_cli.py:1046` |
| `browser_cdp` | 通过受控 CDP 操作页面及会话。 | 适配 R04。 | `tools/browser_cdp_tool.py:509` |
| `browser_dialog` | 读取和处理对话框，由浏览器会话限定。 | 适配 R04。 | `tools/browser_dialog_tool.py:97` |
| `browser_vault` | 使用经授权的登录资料，敏感值由后端保管。 | 适配 R04。 | `tools/browser_vault_tool.py:1374` |
| `computer_use` | 桌面或窗口信息、截图和受控输入，需桌面服务。 | 适配 R05。 | `tools/computer_use_tool.py:11`，`tools/computer_use/schema.py` |
| `desktop_project` | 查询或管理桌面项目上下文。 | 适配 R05。 | `tools/project_tools.py:198` |
| `read_terminal`、`close_terminal` | 按行读取桌面终端输出，或按进程 ID 隐藏桌面终端标签。进程继续运行并缓冲输出，用户可重新打开标签。 | 适配 R03、R05，终止进程走单独的进程管理动作。 | `tools/read_terminal_tool.py:75`，`tools/close_terminal_tool.py:20,46` |
| `read_window_below`、`focus_pane` | 读取当前窗口下方的界面、切换窗格焦点。 | 适配 R05。 | `tools/read_window_tool.py:41`，`tools/focus_pane_tool.py:24` |
| `desktop_preview`、`drive_preview`、`annotate_preview` | 打开和读取产物预览、控制嵌入页面、标注内容。预览打开与读取 helper 归入 `desktop_preview` 的动作。 | 适配 R05。 | `tools/preview_tool.py:44,72`，`tools/open_preview_tool.py:1`，`tools/read_preview_tool.py:1`，`tools/drive_preview_tool.py:145`，`tools/annotate_preview_tool.py:86` |
| `gui_tour`、`show_tip`、`set_theme`、`setup_beat` | 客户端引导、提示、主题及安装进度语义。 | 适配 R05。 | `tools/tour_tool.py:154`，`tools/tip_tool.py:76`，`tools/set_theme_tool.py:90`，`tools/setup_beat_tool.py:209` |

### MCP、连接器、委派与看板

| 工具 | 用户操作和前提 | MiniPiBot | 证据 |
|---|---|---|---|
| MCP 动态注册工具 | 按服务器发现、筛选、调用、重连刷新和回收。支持 stdio、Streamable HTTP、SSE、OAuth、变更通知、sampling 和用户补充输入。 | 新增 R06，复用 Pi 的 stdio/Streamable HTTP，旧 SSE 等差距由兼容适配器承接。 | `tools/mcp/registration.py:386,409`，`tools/mcp/client.py:27,485`，`tools/mcp/transport.py:182`，`tools/mcp/oauth.py` |
| MCP 服务器附加工具 | 按服务器生成带前缀的 `list_resources`、`read_resource`、`list_prompts`、`get_prompt`、`list_event_types`、`subscribe_event`、`unsubscribe_event`。 | 新增 R06、R11。订阅触发沿用后台任务的授权与投递规则。 | `tools/mcp/schema.py:246,288`，`tools/mcp/registration.py:210` |
| `manage_connections` | 查看或管理连接状态与授权，按服务选择用户账户。 | 新增 R06。 | `tools/connectors/tool.py:17,149` |
| `manage_catalog` | 在支持的客户端发现、展示与管理连接器目录。 | 适配 R06。 | `tools/connectors/catalog_tool.py`，`tools/connectors/tool.py:167` |
| `setup_mcp` | 旧对话回放兼容入口，当前由连接管理入口提供新操作。 | R06 兼容性证据。MiniPiBot 新入口沿用运营者配置与连接授权。 | `agent/inline_tool_executors.py:293,353` |
| 连接器动态工具 | 从已授权账户发现并派发 `connectors__<connector>__<tool>`，处理文件、权限变化和错误。工具搜索可进入内部批量派发。 | 新增 R06，按服务跑通动态操作。 | `tools/connectors/dispatch.py`，`tools/connectors/gateway/names.py:21`，`tools/connectors/gateway/bridge.py:64,85`，`tools/deferral.py:890` |
| `delegate_task` | 通过 `spawn`、`list`、`steer`、`stop`、`continue` 启动、查看、调整、停止和续办子任务。支持隔离上下文、结构化输出和后台结果回收。 | 扩展 R07，复用 Pi 编码委派、A2A 和工作单。 | `tools/delegate_task_tool.py:55,145,186,271`，`tools/delegate_tool_tasks.py` |
| `a2a_list`、`a2a_discover`、`a2a_call`、`a2a_history`、`a2a_orchestrate` | 查询服务目录与能力、调用、读取历史、编排远端代理。 | 扩展 R07，复用出站 `a2a_call` 与入站 skill 接口。 | `plugins/platforms/a2a/tools.py:151,180,207,231,262,361` |
| `kanban_show`、`kanban_list`、`kanban_create`、`kanban_link` | 查看、筛选、创建结构化任务，建立任务依赖。 | 扩展 R07。 | `tools/kanban_tools.py:1335`，`tools/kanban_tools_schemas.py` |
| `kanban_complete`、`kanban_block`、`kanban_unblock`、`kanban_heartbeat` | 记录结果、阻塞、解除阻塞并报告进度。 | 扩展 R07。 | `tools/kanban_tools.py:1316,1335` |
| `kanban_schedule` | 给看板任务安排后续执行时间，按工作者或编排权限校验。 | 新增 R07、R11。 | `tools/kanban_tools.py:868,1321` |
| `kanban_request_review`、`kanban_request_changes`、`kanban_comment` | 提交评审、退回修改、添加评论。 | 新增 R07。 | `tools/kanban_tools.py:1335` |
| `kanban_attach`、`kanban_attach_url`、`kanban_attachments` | 添加文件或 URL 附件，查看附件清单。 | 新增 R07，复用产物与附件边界。 | `tools/kanban_tools.py:1335` |

### 技能、记忆与人机协作

| 工具 | 用户操作和前提 | MiniPiBot | 证据 |
|---|---|---|---|
| `skills_list`、`skill_view` | 列出技能及摘要，按需读取正文和配套文件。 | 扩展 R09，复用技能挂载、热发现与 `/skill`。 | `tools/skills_tool.py:773,805` |
| `skill_manage` | 以 `operations` 批量创建、补丁、写入或删除配套文件、删除技能。外部来源发现与安装由 Hub 提供。 | 扩展 R09，接现有安装、反思、版本和审阅。 | `tools/skill_manager_tool.py:890,953` |
| 技能 Hub | 在官方可选技能、Hermes 索引、GitHub、ClawHub、skills.sh、LobeHub、Browse.sh、公开 URL 和 well-known 来源搜索与安装。 | 扩展 R09，选配来源与安装授权，记录技能来源和版本。 | `tools/skills_hub_official.py:34,288`，`tools/skills_hub_github.py:204`，`tools/skills_hub_clawhub.py:61`，`tools/skills_hub_skillssh.py:21`，`tools/skills_hub_sources.py:21,159,274,353` |
| `memory` | 读写会话或用户记忆及偏好，由 agent 内联执行器处理。 | 复用 R09，保持 `memory_*` 私有 scope。 | `tools/memory_tool.py:468`，`agent/inline_tool_executors.py:303` |
| 记忆与上下文提供方工具 | 可选提供方附加 schema，按 agent 会话装配及派发。 | 扩展 R01、R09。提供方工具采用相同作用域，不得扩大跨用户检索权限。 | `agent/memory_manager.py:325,616`，`agent/agent_init.py:1943,1953` |
| `session_search` | 在授权历史中检索、分页查阅与浏览相关会话。 | 新增 R09，使用现有 JSONL 会话。 | `tools/session_search_tool.py:1181` |
| `clarify` | 结构化提问、候选项及续轮处理。 | 新增 R09，接企微和终端回复。 | `tools/clarify_tool.py:217` |
| `todo_list` | 管理计划项、状态与并发版本。 | 新增 R09。 | `tools/todo_tool.py:344` |

### 媒体、消息与定时

| 工具 | 用户操作和前提 | MiniPiBot | 证据 |
|---|---|---|---|
| `vision_analyze`、`video_analyze` | 解析支持的媒体来源并分析画面或视频，需要适用模型。 | 新增 R10，复用附件下载边界。 | `tools/vision_tools.py:1035,1197` |
| `image_generate` | 生成、参考图及按提供方能力编辑图像。 | 适配 R10，选配云提供方。 | `tools/image_generation_tool.py:1062` |
| `video_generate`、`xai_video_edit`、`xai_video_extend` | 生成、编辑与延长视频，取回媒体产物。 | 适配 R10，选配云提供方。 | `tools/video_generation_tool.py:368`，`plugins/video_gen/xai/__init__.py:434` |
| `text_to_speech` | 把文本转成语音，按账户和渠道选声音及格式。 | 新增 R10，选配 TTS 和企微媒体投递。 | `tools/tts_tool.py:697` |
| `react_to_message` | 对授权消息添加反应。 | 适配 R11，验证渠道支持。 | `tools/react_to_message_tool.py:118` |
| `message_agent` | 在 Bot Chat 向允许的另一个代理发消息、等待回信或取消。按会话注入。 | 新增 R07、R11，绑定发送方、目标和任务。 | `tools/message_agent_tool.py:26,89,106,149`，`agent/inline_tool_executors.py:310` |
| `discord` | `fetch_messages`、`search_members`、`create_thread`，需对应频道与权限。 | 适配 R11。 | `tools/discord_tool.py:420,444,656` |
| `discord_admin` | `list_guilds`、`server_info`、`list_channels`、`channel_info`、`list_roles`、`member_info`、`list_pins`、`pin_message`、`unpin_message`、`delete_message`、`add_role`、`remove_role`，受账号和服务器角色限制。 | 适配 R11。 | `tools/discord_tool.py:420,446,656` |
| `cronjob_manage` | `create`、`list`、`remove`、`update`、`run`、`pause`、`resume`、`cancel`，包含手动触发别名。取消当前运行后保留后续计划。 | 扩展 R11，复用现有本机 job 与企微工作流。 | `tools/cronjob_tools.py:1033,1044,1291` |

## Hermes 支撑模块、工具组与载入方式

| 能力 | Hermes 行为与证据 | MiniPiBot 对齐 |
|---|---|---|
| 注册与可用性 | `ToolEntry` 管 schema、handler、toolset、可用性探测、依赖、超时和输出限制。固定模块发现，插件/MCP 可增量注册，profile/session 有作用域。探测缓存及注册代际参与 schema 失效。`tools/registry.py:87,129,208,296,577,778,954`，`tools/schemas.py:31,102,148,339`。 | 扩展 R01。Pi SDK 执行注册，宿主维护按主体授权的工具目录与可用性。 |
| 工具披露 | toolset 过滤与 probe 后构造 schema，再按会话和提供方调整。`tool_search` 相关桥接为获授权的隐藏声明提供搜索、描述和调用。`tools/deferral.py:136,453,507,519,647,880`，`tools/tool_search_catalog.py:79,176`。 | 新增 R01–R02。以 Pi 工具搜索和同会话调用覆盖用户场景，直接调用、搜索与编排共享权限。 |
| 参数与结果 | 参数校验、版本兼容、钩子、调度上下文、安全的结构化错误、多模态结果、每工具及每轮上限、溢出存储和只读回取。`tools/arg_coercion.py:21`，`tools/arg_validation.py:1`，`tools/context.py:33`，`tools/calls.py:181,220,333`，`tools/results.py:56,219,982,1083`。 | 扩展 R02。现有熔断和溢出按作用域接入所有新增调用，补齐轮级预算和可回读产物。 |
| 审批与保护 | 可确定的拒绝与放行、危险动作审查、人工提示、once/session/always、跨轮通知、写入预览与审计。另有终端、自身目录、安装来源、环境变量、路径和 URL 约束。`approval/gate.py:149,504,1303,1393`，`approval/floors.py:173`，`approval/notify_lease.py:17`，`approval/write_approval.py:77,204`，`utils/path_safety.py:8`，`utils/url_safety.py:1`。 | 扩展 R02–R03。保留 MiniPiBot 的硬拒、已核验只读放行、分级批准和沙箱。Hermes 的 YOLO/off 属上游运行模式，MiniPiBot 按自身审批和信任约束提供操作权限。 |
| 文件与执行辅助 | 操作前读跟踪、补丁解析、模糊匹配、冲突处理、快照及回退；后端统一生命周期与环境传递。`tools/file_tools_read_tracking.py:1`，`tools/file_state.py:1`，`tools/patch_parser.py:1`，`agent/checkpoints/manager.py:1`，`terminal_backends/env_passthrough.py:1`。 | 扩展 R03、R08。验证工作区、并发修改、清理、回退与 SD 写入代价。 |
| 托管、标签和重依赖 | 托管服务门控与统一网关、懒探测、守护资源回收、工具标签及进度。`tools/hosted_tool_policy.py`，`tools/managed_tool_gateway.py`，`tools/tool_labels.py:42`，`agent/daemon_pool.py`。 | 扩展 R01、R02、R06、R08。通过对应提供方适配，复用现有 `ui.ts`、进度与资源生命周期。 |
| 执行环境 | 六个内建选择为 `local`、`docker`、`ssh`、`modal`、`daytona`、`vercel_sandbox`，Modal 含托管变体，插件可增补后端。共同覆盖会话环境、文件操作、活动进程、网络约束及释放。`terminal_backends/backends.py:167,281,299`，`terminal_backends/environment.py`，`terminal_backends/managed_modal.py`。 | local/Docker 复用，远程环境适配 R08。逐后端记录路径语义和生命周期。 |
| 语音运行时 | 转录、流式合成、唤醒引擎、麦克风租约和格式适配；覆盖本地、云端及命令提供方。`speech/transcription/`，`speech/synthesis/`，`speech/wake_word/listener.py:60,70`。 | 新增 R10。转录与媒体投递通过通道接入，实时采集与唤醒由选配客户端交付。 |
| 渠道与调度运行时 | 消息目标解析、主动消息、中继、定时持久化与投递状态。`send_message` 是宿主投递能力。`gateway/outbound/send.py:28,39`，`tools/bot_relay.py`，`tools/bot_delivery_status.py`，`cron/`。 | 扩展 R11。主动消息由宿主按已授权的任务与目标投递，其他平台能力经适配器执行。 |

### 工具组选择

| 范围 | 固定版本成员与解析方式 | 需求 |
|---|---|---|
| 共享核心 | `web`、`terminal`、`file`、`vision`、`image_gen`、`skills`、`browser`、`tts`、`todo`、`memory`、`session_search`、`clarify`、`code_execution`、`delegation`、`cronjob`、`kanban`、`computer_use`、`connections` 的默认工具，共 41 个名，受入口和依赖过滤。`tools/toolsets.py:32,214`。 | R01 |
| 核心入口组合 | `hermes-cli`、`hermes-cron`、`hermes-telegram`、`hermes-whatsapp`、`hermes-slack`、`hermes-signal`、`hermes-bluebubbles`、`hermes-email`、`hermes-mattermost`、`hermes-matrix`、`hermes-sms` 复用共享核心。`hermes-weixin`、`hermes-qqbot` 按旧配置兼容处理。`tools/toolsets.py:214,250,838`。 | R01、R11 |
| 专项组 | `search` 只含 `web_search`；`x_search`、`video`、`video_gen`、`discord`、`discord_admin` 为选配；`project`、`desktop_ui`、`onboarding`、`catalog` 按来源会话装配；`context_engine`、`bot_room` 预留动态成员。`tools/toolsets.py:85,90,143,183,682`。 | R01、R04–R06、R10–R11 |
| 场景组合 | `debugging` 组合终端、网页和文件；`safe` 组合网页、视觉和图像生成；`coding`、`hermes-acp`、`hermes-api-server` 从核心裁剪；`hermes-webhook` 只含网页搜索/提取、视觉、澄清；`hermes-discord` 与 `hermes-gateway` 含 Discord 增量。`tools/toolsets.py:187,194,204,209,220,233`。 | R01 |
| 配置与动态组 | 平台显式工具组、默认包、全局排除、插件及 `mcp-<server>`、历史别名；显式禁用与会话限制优先，凭据探测用于可用性。`tools/toolsets.py:250,296,365,389,526,569,582,614,650,820,928,1049`。 | R01、R06 |
| 批处理分布 | `batch_runner.py:249` 按 prompt 使用 `toolset_distributions.py:18,67` 的概率配置。固定组名为 `default`、`image_gen`、`research`、`science`、`development`、`safe`、`balanced`、`minimal`、`terminal_only`、`terminal_web`、`creative`、`reasoning`、`browser_use`、`browser_only`、`browser_tasks`、`terminal_tasks`、`mixed_tasks`。批处理配置可在已授权集合内选择工具组合，概率与最小集合回退保持可验证。 | R01、R11 |

## 官方可选提供方

提供方在工具入口之外供应实现。签收时记录每个提供方支持的动作、认证、负载与失败行为。Pi 上的重型实现允许通过选配服务运行。配置、模型及账户使用同一工具权限矩阵。

| 目录或接口 | 固定版本实现 | 需求 |
|---|---|---|
| `plugins/web/*/plugin.yaml` | Brave Free、DDGS、Exa、Firecrawl、Keenable、OpenAI Native、Parallel、Perplexity、SearXNG、Tavily、xAI | R04 |
| `plugins/browser/*/plugin.yaml` | Browser Use、Browserbase、Firecrawl，另有当前本地/外接 CDP 路径 | R04 |
| `plugins/computer_use/*/plugin.yaml`、`plugins/delegation/*/plugin.yaml` | CUA；内置委派提供方 | R05、R07 |
| `plugins/image_gen/*/plugin.yaml` | DeepInfra、fal、Krea、Meta AI、OpenAI、OpenAI Codex、OpenRouter、xAI | R10 |
| `plugins/video_gen/*/plugin.yaml` | DeepInfra、fal、OpenRouter、xAI | R10 |
| `plugins/cron_providers/*/plugin.yaml` | Chronos 远端调度提供方，作为本地调度之外的选配能力 | R11 |

## 官方可选 MCP 服务目录

固定版本的 `optional-mcps/*/manifest.yaml` 包含 66 项。R06 需要覆盖服务目录、连接方式、认证指引和发现后实际操作。具体工具名由服务端声明，集成验证记录启用时的工具集、授权与服务端版本。

| 目录范围 | manifest 名称 |
|---|---|
| A–C | airtable、algolia、alltrails、amplitude、asana、atlassian、attio、aws-knowledge、betterstack、buildkite、calendly、canva、circleci、clickup、close、cloudflare、cloudinary、comfy-cloud、context7、craft |
| D–I | datadog、deepwiki、dropbox、figma、fireflies、gamma、gitlab、globalping、grafana、hugging_face、indeed、intercom |
| K–P | kiwi、klaviyo、linear、microsoft-learn、miro、mixpanel、monday、motherduck、n8n-official、neon、netlify、notion、paypal、plaid、postman、prisma-postgres |
| R–W | railway、rentahuman、robinhood、semgrep、sentry、square、strava、stripe、supabase、todoist、trivago、twelve-data、twilio-docs、unreal-engine、vercel、webflow、wolfram、wordpress-com |

## 教程证据与源码差异

指定的 15 个页面均已读取。教程用于理解设计，注册名、注册方式和入口约束以固定源码为准。模块总览提到的 AST 发现与磁盘缓存、内部指南里的手工导入示例，与当前 `registry.py` 固定模块表有差异。语音、执行环境和消息侧教程还覆盖模型工具之外的运行时能力，分别通过 R10、R08 和 R11 追踪。

| 页面 | 纳入需求的机制 | 参考 |
|---|---|---|
| 工具系统全景 | 最小常驻 schema、按层选择技能/工具/插件/MCP、按入口装配。R01。 | [架构全景](https://jigangbo.github.io/hermes-agent-tutorial/01_architecture/tool_system/) |
| tools/ 总览 | 注册、暴露、调用独立，依赖按需启动。R01。 | [模块总览](https://jigangbo.github.io/hermes-agent-tutorial/04_tools/) |
| 注册表与发现 | 作用域、可用性探测、工具搜索、注册变化失效。R01。 | [注册表与发现](https://jigangbo.github.io/hermes-agent-tutorial/04_tools/registry/) |
| 审批与安全 | 宿主判定、自动审查、人审、路径/URL/凭据约束。R02。 | [审批与安全](https://jigangbo.github.io/hermes-agent-tutorial/04_tools/approval_safety/) |
| 文件与终端 | 分页、读写版本、检查点、进程生命周期、受限代码执行。R03、R08。 | [文件与终端](https://jigangbo.github.io/hermes-agent-tutorial/04_tools/file_terminal/) |
| 浏览器与网页 | 搜索提取、浏览器选端与回收、账号状态与凭据隔离。R04。 | [浏览器与网页](https://jigangbo.github.io/hermes-agent-tutorial/04_tools/web_browser/) |
| GUI 自动化 | 会话级装配、窗口身份、截图去重、输入控制。R05。 | [GUI 自动化](https://jigangbo.github.io/hermes-agent-tutorial/04_tools/computer_use/) |
| MCP | 传输、可用性与 schema 缓存、连接生命周期、OAuth。R06。 | [MCP](https://jigangbo.github.io/hermes-agent-tutorial/04_tools/mcp/) |
| 子代理委派 | 子会话上下文、槽位、取消、受控交接和结构化结果。R07。 | [子代理委派](https://jigangbo.github.io/hermes-agent-tutorial/04_tools/delegation_tools/) |
| 服务连接器 | 单独账户授权、凭据隔离、调用和曝光双重核验。R06。 | [服务连接器](https://jigangbo.github.io/hermes-agent-tutorial/04_tools/connectors/) |
| 执行环境 | 后端接口、会话环境、凭据隔离、资源与网络控制。R08。 | [执行环境](https://jigangbo.github.io/hermes-agent-tutorial/04_tools/environments/) |
| 技能、记忆、澄清与 Todo | 按需技能正文、来源校验、私有快照、会话搜索、结构化问答和清单版本。R09。 | [技能与记忆](https://jigangbo.github.io/hermes-agent-tutorial/04_tools/skills_memory/) |
| 语音与媒体 | TTS/STT 适配、媒体格式、唤醒与麦克风所有权、视觉历史预算。R10。 | [语音与媒体](https://jigangbo.github.io/hermes-agent-tutorial/04_tools/voice_media/) |
| 消息与定时任务 | 主动投递与普通回复的权限、持久调度、看板。R07、R11。 | [消息与定时](https://jigangbo.github.io/hermes-agent-tutorial/04_tools/messaging_cron/) |
| Tool Registry 内部指南 | 从注册、schema、可用性到分发及结构化错误。R01、R02。 | [Tool Registry](https://beamuswayne.github.io/hermes-agent-guide/part-4-internals/24-tool-registry/) |
