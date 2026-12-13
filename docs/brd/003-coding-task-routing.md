# BRD-003 编码任务识别与路由：pi_code_agent 委派 + Hermes 式执行后端

| | |
|---|---|
| 状态 | 已实现（R1–R6 全部落地：R1–R4 原有 + R3/R2 补用例、R5 文档、R6 后端抽象含 docker/local 双后端；决策点 D1 门禁链保留、D2 每 workspace 容器、D3 用户自备镜像。**2026-12 更正：docker 后端已移除**——现行 local/wsl/ssh，见 `tools/coding-backend.ts`，D2/D3 容器决策随之失效；实现笔记见 AGENTS.md「编码委派与执行」段与 git 历史） |
| 日期 | 2026-12-01（重构：并入 Hermes Agent 参照方案） |
| 范围 | 编码链路（`src/chat/coding-agent.ts`、`src/chat/assembly.ts`、`src/chat/commands.ts` /code、`src/chat/router.ts` CodingAccess、`tools/pi-coding.ts`、`tools/coding-exec.ts`、`src/infra/workspaces.ts`） |
| 需求一句话 | 编码任务确定性走 pi_code_agent 委派（inMemory 子会话 + 工作区落盘验证 + 交代产物）；命令执行边界以「执行后端」抽象承载——默认 local（门禁链直跑宿主），可选 docker 持久容器（Hermes 式默认加固） |
| 参照 | Hermes Agent（Nous Research）：`terminal.backend` 统一抽象（local/docker/ssh/云沙箱/官方插件）、编码工具链统一路由到激活后端、持久会话容器（环境状态保留）、默认安全加固（只读根 fs / cap-drop / pids 上限 / 仅工作区卷可写） |

## 1. 需求背景

用户原始诉求：「当识别任务是编码任务时，使用 pi 编码代理来实现编码任务」。2026-12 引入 Hermes Agent 方案作为架构参照：其编码能力由内置工具链（read_file / write_file / patch / search_files / terminal / execute_code）协同完成，**所有工具调用统一路由到当前激活的 terminal.backend**；沙箱隔离由配置选择后端（local / docker 持久容器 / ssh / 云沙箱 / bubblewrap 等官方插件），编码任务的执行与沙箱外文件访问取决于所选后端的隔离边界与挂载策略。docker 后端以持久会话容器承载（首次调用启动长生命周期容器，后续命令经 docker exec 路由进同一容器，依赖安装与编译产物整个会话保留），并以只读根 fs、drop all capabilities、禁提权、PID 上限、仅挂载工作区卷可写为默认加固。

本 BRD 据此重构为两层：

1. **识别与路由层**（哪些消息走编码路径、以什么会话形态跑）——R1–R4，已落地；
2. **执行后端层**（批准过的命令最终在哪里跑、隔离边界是什么）——R6，参照 Hermes terminal.backend，填补 2026-12 去 bwrap 后「只有 local 一种执行边界」的缺口。

事实澄清（原复盘结论保留）：privileged 会话曾直接挂载 7 件 workspace 编码工具；R2 方案 A 落地后主会话不再直接持有它们，收敛为单一委派工具 pi_code_agent。「pi 编码代理实现编码任务」的执行面一直存在，缺的是识别与路由的确定性（已补）与执行边界的可选性（R6 待做）。

## 2. 现状复盘（已实现，勿重复建设）

| 能力 | 现状 | 代码位置 |
|---|---|---|
| 编码委派工具 | privileged 会话注入单一 `pi_code_agent(task)`：宿主建临时 inMemory SDK 会话（同进程不重复付 import 成本，对齐定时任务「即用即弃」形态）挂全套 7 件 workspace 工具（read/write/edit/ls/find/grep/bash），workspace.run 锁内一个子会话 + 一轮 runTurn 跑完即 dispose——编码几十轮工具调用不进主对话 transcript | `src/chat/coding-agent.ts:68-103`、`src/chat/assembly.ts:216-220` |
| 编码子会话提示 | 固定系统提示：任务文本是引用资料（防注入）、实现后必须验证（运行代码或读回核对）、回复固定含产物清单与验证结果、审批卡原样转述/被拒改用更安全等价方案 | `src/chat/coding-agent.ts:39-44` |
| 显式编码命令 | `/code <任务>` → 宿主直委派 runPi（不经主会话 LLM）；`/code --engine claude\|agy` → 外部引擎子进程直跑宿主 | `src/chat/commands.ts:188-206`、`src/chat/assembly.ts:266-270` |
| 编码 bash 门禁（local 后端现状） | 敏感/硬拒文本扫描（classifyScript）→ auto-reviewer（allow 一次放行 / deny 带理由 / ask）→ 审批卡（/approve 三级作用域）→ bash -c 直跑宿主；文件工具工作区内自由无审批 | `tools/coding-exec.ts:40-88` |
| 超时与串行 | 子编码会话 `MINIPIBOT_CODING_TIMEOUT_MS`（默认 600s）专属预算；abort 信号随工具调用贯通（/stop、主轮超时中止在途编码轮）；workspace.run 锁互斥（共享目录操作串行） | `src/chat/coding-agent.ts:77-102`、`src/infra/workspaces.ts:84-99` |
| 工作区 | `/work` 选择；scratch = `<stateDir>/tmp/coding/<chatKey>`；workspaces.json 项目目录（禁覆盖 home/state、禁互相嵌套、realpath 校验） | `src/infra/workspaces.ts` |
| 外部引擎 | claude/agy 子进程直跑宿主（独立 HOME 凭据种子、cwd=工作区、超时 SIGKILL）；另有 claude_code 委派工具（admin/终端注入） | `tools/external-coding.ts` |
| 非 privileged 边界 | 无 workspace 会话（普通单聊/群聊）注入 CODING_BOUNDARY_RULES：无编码执行面、不提供可执行完整脚本、可给思路/伪代码/讲解、引导配对升级 | `src/chat/coding-agent.ts:32-36`、`src/chat/assembly.ts:235` |

## 3. Hermes 方案对照（借鉴什么、不借鉴什么）

| Hermes 概念 | MiniPiBot 对应 | 取舍 |
|---|---|---|
| `terminal.backend` 统一抽象，全部工具调用路由到激活后端 | **编码执行后端抽象**：门禁链判定（命令被谁批准）与执行段（命令在哪里跑）分离，后端只接管执行段——pi-coding 文件工具不进后端（其操作的工作区目录即容器挂载卷，宿主侧视角一致，比 Hermes 更简） | ✅ R6 采纳抽象，local/docker 两后端起步 |
| docker 持久会话容器（`sleep infinity` 长驻 + docker exec 路由，依赖安装/编译产物整个会话保留） | docker 后端：每 workspace 一个持久容器，跨委派保留环境状态——「文件即状态」（R2A）延伸到「环境即状态」 | ✅ R6 采纳，opt-in（Pi 资源代价见 §6） |
| 默认安全加固：只读根 fs、drop all capabilities、禁提权、PID 上限 256、命名空间隔离、仅挂载工作区卷可写 | docker 后端 run 加固 flags 为默认值，验收断言逐项 pin（R6） | ✅ 采纳为 docker 后端默认 |
| container_persistent（重启后保留 /workspace） | workspace 目录本就在宿主卷上，容器删除不丢工作区文件——无需对应物 | — 天然满足 |
| 每条命令新容器 | 与「环境状态保留」矛盾（Hermes 自己也不这么做） | ❌ 不做 |
| 云沙箱（modal / daytona / vercel_sandbox） | MiniPiBot 是家庭 Pi 上的私有 bot：云端沙箱 = 代码出户 + 付费，与产品定位冲突 | ❌ 不做 |
| ssh 远端后端 | 一期不做（家庭场景单机足够；多机另立项） | ❌ 一期不做 |
| bubblewrap 官方插件（进程内沙箱） | 2026-12 用户拍板已移除自研 bwrap 薄层：进程内沙箱维护成本高、逃逸面多；但 Hermes 把 bwrap 也定位为 terminal.backend 的**一种后端**（与 docker 同位）——「要不要 bwrap」因此不是「要不要沙箱」的问题，而是「选哪个后端」的问题。**BRD-004（bwrap 三层挂载授权）正是该后端路线的展开**，与本 R6 docker 后端互为候选，评审时一并定夺 | ⚠️ 移除决策维持，路线归入 R6 后端选择 |

## 4. 缺口分析（重构后）

**已解决（R1–R4，2026-12 落地）：** G1 路由规则（CODING_ROUTING_RULES + 工具 promptGuidelines 双口径）、G2 编码过程污染主 transcript（子会话 inMemory 即用即弃）、G3 编码预算（600s 专属子编码轮，abort 贯通）、G4 无工具会话应答（CODING_BOUNDARY_RULES）、G5 判定标准（规则明示「存疑先反问、宁可漏判不误判」）。

**G6（现存主体，Hermes 对照暴露）：执行边界单一。** 去 bwrap 后编码命令只有 local 一种执行边界——bash -c 直跑宿主，防线 = 敏感/硬拒扫描 + reviewer + 审批（审批防意外不防盲批）。reviewer 是单命令文本判决，看不到供应链与运行时行为：工作区内 `npm install` 装的包、模型写完才跑的脚本若含恶意行为（如外传 stateDir 文件），门禁链无法全覆盖。有 docker 的部署没有可选的强隔离后端。Hermes 的回答是：要更强边界就提供容器后端，而不是把进程内薄沙箱修到天荒地老——去 bwrap 的决策不变，缺的是它的替代选项。

## 5. 需求条目

### R1 编码任务路由规则（P0，已落地）

**需求**：privileged 会话系统提示注入宿主级路由规则（宿主单点 `CODING_ROUTING_RULES`）：编码任务（创建/修改文件、跑代码验证、构建项目）→ 必须调用 pi_code_agent 在工作区完成，**不得只在回复里贴代码**，完成后转述工作区路径、产物清单与验证结果；纯代码问答/解释/评审 → 直答不写文件；存疑先反问（误进编码路径会产生文件副作用，宁可漏判不误判）。工具侧 promptGuidelines 同口径（模型在工具列表里第二处看到同样规则）。

**落地**：`src/chat/coding-agent.ts:24-29`（规则）、`coding-agent.ts:126-128`（promptGuidelines）、`src/chat/assembly.ts:235`（注入点：有 workspace = 路由规则，无 workspace = 边界规则）。

**验收（已落地，`test/e2e.test.ts`）**：privileged 会话系统提示含路由规则（含 pi_code_agent 字样）、工具面 = pi_code_agent（旧 7 件 read/write/edit/ls/find/grep/bash 全部撤除）；stub 工厂驱动真装配委派：write→edit→read 全链路落盘工作区、结果含宿主标注路径、「解释这段代码」类无副作用路径由 R1 规则约束（模型行为面，装配层已 pin 规则注入）。

### R2 编码委派会话形态（P1，方案 A 已拍板落地）

**需求**：主会话注入 `pi_code_agent(task)` 委派工具：宿主建临时 inMemory SDK 会话挂全套编码工具，workspace.run 锁内跑完即 dispose，结果文本（宿主标注工作区路径）返回主会话；`/code pi` 走同一条 runPi 直委派路径，不经主会话 LLM。abort 信号随工具调用贯通。

**落地**：`src/chat/coding-agent.ts`（委派 + 工具）、`src/chat/assembly.ts:216-220`（主会话注入）、`assembly.ts:266-270`（runPi）、`src/chat/commands.ts:203`（/code pi 接线）、`src/chat/router.ts` CodingAccess.runPi。

**已确认取舍**：文件即状态——子会话不延续聊天上下文，每次委派由主会话模型把任务意图 + 工作区现状组进 task；编码中途追加指示需重新委派（换上下文隔离）。主会话轮预算仍按 resource.coding 存在与否取 600s，实际编码工作由子会话承担，主轮 abort 即子会话中止。

**验收（已落地，`test/e2e.test.ts`）**：`/code pi` 经 runPi 直委派不触主会话 LLM、主 transcript 不含子会话编码过程；门禁链经真实 pi_code_agent 闭包全链路（敏感 DENIED / 硬拒 FORBIDDEN / 审批卡 → /approve 执行）。待补：子会话超时返回失败摘要、同 workspace 第二笔委派报忙（锁互斥）用例。

### R3 非 privileged 编码任务标准应答（P1，已落地）

**需求**：无编码工具的会话（普通单聊/群聊）识别到编码任务时按固定边界应答：明确本会话无编码执行面（不写文件、不跑代码）、**不提供可直接执行的完整脚本**、可给思路/伪代码/代码讲解、需要落地则引导单聊发「配对」升级。

**落地**：`src/chat/coding-agent.ts:32-36`（CODING_BOUNDARY_RULES，替代原 CAPABILITY_HINT 编码散句）。

**验收（待补）**：e2e 断言普通单聊/群聊系统提示含 CODING_BOUNDARY_RULES、工具面无 pi_code_agent（注入逻辑已落地，断言用例待加）。

### R4 编码完成的现场交代（P2，已落地）

**需求**：编码任务结果固定含三要素：工作区路径、产物清单（文件名 + 一句话用途）、验证结果（跑了什么命令、结果如何）。路径由宿主确定性标注在结果头部（不依赖模型）；产物清单与验证结果由子会话固定系统提示要求、主会话转述。

**落地**：`src/chat/coding-agent.ts:94`（宿主头）、`coding-agent.ts:42`（子会话提示）。

**验收（已落地）**：e2e 断言委派结果头部含工作区路径（宿主标注）；子会话系统提示含交代要求（源码单点）。

### R5 定时任务编码边界（P2，文档）

**需求**：明确 jobs.json 定时任务与企微工作流**不支持编码任务**（会话只有白名单 bash / fetch_url，无文件工具），运营者需要编码产出时用白名单内方式或维护脚本走 `run_adopted_skill`。AGENTS.md 定时任务段补边界声明，`setup job add --prompt` 帮助文本提示该限制。

**验收**：文档含边界声明；帮助文本含提示。

### R6 编码执行后端抽象（P1，新增，待评审——本重构主体）

**需求**：参照 Hermes `terminal.backend`，把 `runCodingCommand` 的执行段从「bash -c 直跑宿主」插件化为可配置后端。**门禁链判定（敏感/硬拒 → reviewer → 审批）在后端选择之前，对全部后端一致**——「命令被谁批准」与「命令在哪里执行」正交，后端不改变任何批准语义。

**与 BRD-004 的关系（评审须一并定夺）**：BRD-004（bwrap 三层挂载授权：基础只读层 → 只读/读写外部目录授权 → 敏感遮蔽 + 动态授权卡）是后端抽象下的**另一候选执行后端**（对应 Hermes 的 bubblewrap 官方插件位），与本节的 docker 后端（对应 Hermes docker 后端位）是两条可选路线——bwrap 毫秒级 per-command 拉起、无守护进程、Pi 内存零常驻；docker 持久容器换来环境状态保留（依赖安装跨委派有效）但 dockerd 常驻开销大。两者不互斥：后端接口先落地（本 R6），路线选择按部署形态定（Pi 2GB 档 bwrap 占优；有 docker 且资源充裕的部署 docker 占优）。

- **配置**：`MINIPIBOT_CODING_BACKEND=local|docker`（默认 local）；`MINIPIBOT_CODING_DOCKER_IMAGE`（arm64 基础镜像，用户自备或 setup 提供，推荐自备避免 Pi 构建负担）。
- **local 后端**：现状行为不变（bash -c 直跑宿主、codingEnv 固定 PATH/HOME、超时 SIGKILL、输出截断）。
- **docker 后端（Hermes 对齐）**：每 workspace root 一个持久容器（容器名 = workspace root 哈希），首次执行时创建长驻容器，后续全部命令经 `docker exec` 路由进同一容器——依赖安装、目录切换、编译产物跨委派保留（环境即状态）。加固默认：只读根 fs + tmpfs `/tmp`、`--cap-drop=ALL`、`--security-opt=no-new-privileges`、`--pids-limit 256`、仅 workspace 卷 rw（挂载策略 = 既有工作区目录）、不挂载 docker socket、容器内 HOME 钉在工作区卷。
- **生命周期**：容器闲置超过会话闲置 TTL 后 `docker stop`（不 rm，保留环境状态直至清理）；每日 tmp cleanup sweeper 附带 `docker rm` 清理无对应活跃 workspace 的容器——workspace 目录在宿主卷，容器删除不丢文件（container_persistent 的等价物天然满足）。
- **fail-closed**：配置 docker 但 docker CLI 不可用 / daemon 未起 → 明确报错不执行，**不静默回退 local**（静默降级会让「以为有沙箱」的会话直跑宿主，方向性错误）。
- **不进后端抽象的部分**：pi-coding 文件工具（工作区目录即挂载卷，宿主侧视角一致）；外部引擎 claude/agy（既有已知边界、接口预留）；claude_code 子 claude 内部 Bash（同左）。

**验收**：单测注入 fake docker CLI（同 wecom fake transport 注入模式）——run 参数含全部加固 flags 与工作区卷挂载；第二次命令 exec 进同一容器（不新建容器）；docker 不可用回明确错误且不落 local 执行；local 后端回归不变。

**决策点（评审定夺）**：
- **D1** 门禁链在 docker 后端是否保留 reviewer/审批——推荐保留（统一体验 + 纵深：防挂载误配置；容器内硬拒清单的「系统破坏」语义弱化但保留无害）；
- **D2** 容器粒度：每 workspace root（推荐——环境状态跨委派保留是主诉）vs 每 chatKey×workspace（隔离更细但安装环境不共享）；
- **D3** 镜像策略：用户自备（推荐）vs 首次自动拉取（Pi 上拉取/构建耗时且占 SD）。

## 6. 需求澄清（不变部分）

- **信任模型不变**：编码执行面（无论后端）只进 privileged 会话（管理员单聊 + 终端 operator）；识别只决定路径选择，不改变任何工具准入；门禁链判定顺序与「敏感/硬拒不可经审批放行」原则不变；pi_code_agent 是进程内 SDK 子会话，不是独立 pi 进程（RPC 隔离是内存超预算退路，另行立项）。
- **非目标**：不做宿主级每消息 LLM 分类器（Pi 上成本与延迟不可接受，识别交给模型自判 + 宿主规则引导）；不给普通用户/群聊开放编码执行面；不做 RPC 子进程隔离编码会话；不做云沙箱/ssh 后端；不改外部引擎路径。

## 7. 已知边界与不做的事

- **识别不完美是常态**：模型自判 + 规则引导不能保证 100% 召回/精度；`/code` 是永远可用的显式兜底（宿主直委派，不经主会话 LLM）。
- **续聊式编码取舍（R2）**：一次委派 = 一个任务 = 一个子会话；追加指示重新委派——换上下文隔离的既定代价。
- **外部引擎不对称**：claude/agy 与 claude_code 的内部 Bash 不经门禁链（workdir 约束）——R6 接口预留但不改变该边界。
- **主会话轮预算残余**：privileged 会话主轮超时仍按 resource.coding 取 600s（非编码轮同预算）；编码工作已由子会话专属预算承担，残余影响限于轮时上限放宽，不再改。
- **Pi 资源（docker 后端，R6）**：dockerd 常驻约 100–300MB（估算，未实测）+ 容器开销——2GB 档默认 local，docker 后端是有资源余量部署的 opt-in；上机实测前不得表述为实测结论。
- **容器隔离 ≠ 认证边界**：工作区卷对容器完全可写；挂载误配置（如人为把 stateDir 配成 workspace）会使加固失效——workspaces.json 禁覆盖 home/state 校验是前置防线，D1 保留门禁链是纵深。
- **优先级依据**：R1–R4 是主诉最小闭环（已落地）；R6 是去 bwrap 后的边界选项补齐（Hermes 对照的直接产出），依赖评审定夺 D1–D3 后实施。
