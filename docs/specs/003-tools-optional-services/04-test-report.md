# 测试报告：选配服务与重型能力（BRD-008 C 批次）——常规轮（F-TA-E）

> `CHANGE_ID=003-tools-optional-services` · `TRACK=brd` · 风险档 `Strict` · `DOMAIN_ID=001-tools` · 路径变体 `完整` · 工序 `F-TA-E`（MODE=EXECUTE 常规轮）。
>
> CLI_RESULT role=TA primary=pi actual=pi attempt=1/2 status=OK
>
> 覆盖提交：worktree `feature/003-tools-optional-services` @ **`226771a`**（DA 四提交 `f279041..226771a`，业务代码）+ **`59fe1b7`**（本工序 `test:` 证据提交，不改业务代码）。判据：[01-requirements.md](01-requirements.md)（冻结 sha256 `d5af62c7…24f0`，AC-1～7）+ [03-test-cases.md](03-test-cases.md) v1 定稿（55 TC）。实现参照：[02-architecture.md](02-architecture.md)。四签名定性沿 [B 04 报告](../002-tools-common-operations/04-test-report.md)（终验基线 640/631/4/5 @ f279041）。

## 1. 测试结论

> **【结论终版 · 终验重走（波次 43，GATE3 REWORK 后）】终验汇总结论 =「有条件通过」**——T2 全量 + T3 e2e + REWORK 五项复核 @ 最终提交 `fdde5ea`（业务代码 `57861d2`）直接测量兑现：QA-1～5 中 QA-2/3/4/5 通过；**QA-1 部分兑现**（缺省「四 0」逐族实数 ✓——声明/连接/进程/投递逐族取证；**启用态正向声明断言缺失=BUG-TAF-4（MED）**：chatToolsFor/admin 投影未含 C 族工具、扩格测试仅反向断言——生产模型可见性由 createChatResource 接线承载、e2e 确认为 TA-F 兜底）；BUG-TAF-1/2/3 维持 CLOSED。GATE3 关注清单与放行条件见 §13.4。GATE3 池修复聚焦复验（波次 40）结论 =「通过」——BUG-TAF-1/2/3 经 DA 修复（GATE3 池，提交 `7e78101`）聚焦复验全部 CLOSED（TAF-1 message_agent 5/5 + 实现抽查符合 02 §4.3③；TAF-2 并发缺省 1 可配 IN(1,4) 红测转绿；TAF-3 回收补 closed=true 红测转绿）；全量直接测量 671/662/4/5——4 失败逐例定位**全部落入四签名口径**（「持久化限额」即签名 #2 本体 task-workorder:352 两态本轮复现），零签名外新失败、零新 BUG。终验轮（波次 38）结论 =「有条件通过」——T2 全量 + T3 e2e + 兜底清单六项 @ 最终提交 `c228391` 实跑兑现；新发现 **BUG-TAF-1（MED-HIGH，message_agent 动作族未交付）/ BUG-TAF-2（MED，浏览器并发缺省 4 违背冻结缺省 1 且不可配）/ BUG-TAF-3（LOW-MED，闲置回收 registry 级失效但旧对象未标记 closed）** 三项列 GATE3 关注清单与放行条件（§11.5），AC-1～7 主链与兜底面全部取证通过。聚焦复验轮（波次 37）结论 =「通过」：BUG-TAE-1 经 DA 修复轮 1（提交 `c1bc64c`，仅 +2/−2 import 前缀）后复验 CLOSED——红测 `c-remote-import.test.ts` 2/2 绿（import/readiness/argv/契约/取消传播/sweep + 新增 transport 五动作授权目录取证），`npm run build` **直接测量 exit=0**（测量纪律：本次与后续所有退出码均为直接测量，未经管道取 tail——本缺陷两侧曾因此误测），受阻用例 TC-27/28/30/31/32 解锁取证逐条落结果（§10）；回归抽查 45/45 绿、四签名 4/4 复现零新增。§6 兜底清单核对不变（TA-F 执行）。首轮记录（下文）保留作历史证据。

**【首轮结论（历史记录）】不通过。** 判定依据：**BUG-TAE-1（HIGH）——`tools/remote-backend.ts:1-2` 导入路径错误**（`"../infra/logger.ts"`/`"../config/runtime-config.ts"`；tools/ 下正确形态为 `../src/…`，同批 `browser.ts`/`media.ts`/`connectors.ts` 均正确）→ ① **`npm run build` exit=2**（2×TS2307，直接测量实证——DA 汇报「build 干净」与本轮直接测量不符，疑似测量方法缺陷：经管道取 tail 退出码会把 build 失败误报为 0，本工序首轮同款误测已自我纠正）；② 模块运行时不可导入（ERR_MODULE_NOT_FOUND）→ **远端后端全链不可达**（TC-27/28/30/31/32 全部受阻，红测验收用例已备 `test/tools/c-remote-import.test.ts`）。其余维度全部健康：T0 三批 45+4/45+4 全绿（新增套件 13/13、受影响既有 32/32、本工序取证 4/4）、T1 离线启动 BR-001 观测通过、T2 全量 655/646/4/5（4 失败恰为四签名，零新增）、T3 显式命令 79/78/1（仅签名 #1）。结论流转：编排者派 **DA 修复轮（预算 0/2）**——修复=两处 import 改 `../src/` 前缀，验收=红测转绿 + build exit 0 + 受影响套件复跑 → 重走 F-TA-E。

## 2. 档位执行说明

| 档位 | 触发条件判定 | 执行与结果 | 耗时 |
|---|---|---|---|
| **T0（必跑，P0 全集口径）** | 总是执行 | **执行**。批① C 新增三套件：`sdk-seam-probe` 3（P1 同名无关性/P2·P3 默认拒绝终态/P4 OAuth 入口面）+ `batch-tools` 7（readiness 三 0/browser navigate+armed-retry/desktop fail-closed/media 额度投递护栏/connectors 双用户/面板周期 repeat/旧记录 once 兼容）+ `mcp-sse-transport` 3 = **13/13 绿**；批② 受影响既有（mcp-assembly 8 含 SSE/OAuth 接线/runtime-config 扩段恰达越界/B 终验夹具回归）= **32/32 绿**；批③ 本工序缺口取证（platform seam/delivery-receipt 终态 CAS/凭据零泄漏等价）= **4/4 绿** | 批① ~6s + 批② ~5s + 批③ ~1s |
| **T1（条件触发）** | **触发成立**：八新 config 段（browser/desktop/remote/media/connectors/platform/schedule/panel 扩展）涉启动装配与 schema | **执行**。`npm run build`——**直接测量 exit=2（BUG-TAE-1，见 §5；此前经管道的 exit=0 读数系测量方法错误，已纠正）**；临时 stateDir `pi install` + `MINIPIBOT_WECOM_ENABLED=0` 离线启动存活至 SIGTERM、优雅退出（「shutting down」→「stopped」）、**零新增常驻子进程**（进程观测仅命中用户桌面应用与一批遗留调试孤儿——已清理）；`doctor --tools`：后端 local、MCP 未启用零连接零子进程（BR-001 行在位） | build ~8s + 冒烟 12s |
| **T2（条件触发）** | **触发成立**：公共装配/config/管道跨模块（19 文件 +2429 行） | **执行** @ `226771a`：**655 例 646 通过 / 4 失败 / 5 跳过**——4 失败恰为四签名（§4），**零新增失败**；与 DA 汇报 655/647/3 对照：+1 失败=task-workorder 两态本轮复现（逐例可定位，其余逐位一致）；655 较 B 终验 640 = +15（C 新增套件 13 + config 扩例 + 探针） | ~45s |
| **T3（条件触发）** | **触发成立**：P0 真装配活体验证 + 双入口链路 | **执行** @ `59fe1b7`：NFR-6 显式命令（e2e/assembly/cli/wecom）+ C 新增装配文件（sdk-seam-probe/batch-tools/mcp-sse-transport/mcp-assembly/runtime-config）= **79 例 78 通过 / 1 失败**——唯一失败=签名 #1（该命令域内唯一基线签名文件 wecom）；真 Pi SDK 离线装配全部绿。T2/T3 全量兜底由 TA-F 无条件复跑（@ 最终提交） | ~9s |

跳过留痕：**无跳档**。待环境六类（真实浏览器/桌面/远端主机/媒体云 provider/企微真实 Bot/chronos 端点）按 01 §4 账本登记**待环境执行**（fake/适配器面先行取证，逐例见 §3）。

## 3. 用例执行结果（55 TC 对照 03 v1 判据）

> 结果口径同 B 批：**通过/部分/失败/无法验证（受阻）**。「fake 面」=适配器语义层（真实后端段待环境）。审计对账 `doctor --tool-audit`（B 终验轮 CLI 实跑取证沿用）。

| TC | 判据 | 结果 | 证据 |
|---|---|---|---|
| TC-01 浏览器未启用三 0 | AC-1 | 通过 | `batch-tools` readiness 门：缺省 disabled → 声明 0/调用 0/连接 0 + 凭据缺失原因可定位（OBSP-4 落格） |
| TC-02 浏览器导航/读取/截图 | AC-1 | 通过（fake 面） | `batch-tools` browser navigate 全链；真实浏览器后端段待环境（Q-1） |
| TC-03 表单 armed-retry | AC-1 | 通过（fake 面） | `batch-tools`：敏感动作卡→approve→**恰放行一次** + allowOrigins fail-closed；真实段待环境 |
| TC-04 上传下载产物边界 | AC-1 | 部分 | 产物边界复用 B（套件绿）；浏览器上传下载专项断言随真链留 TA-F |
| TC-05 CDP 受控会话 | AC-1 | 部分 | 适配器 `browser-adapter.ts` 在位（237 行）；CDP 多会话隔离专项留 TA-F（依赖真实/受控 CDP 端点夹具） |
| TC-06 vault 凭据保管 | AC-1 · NFR-3 | 部分 | 凭据缺失 readiness 不回显值（`batch-tools`）+ redact 基座（TC-54）；vault 真实保管链待环境 |
| TC-07 主体隔离与闲置回收 | AC-1 · NFR-4 | 部分 | 双主体断言模式在位（B 夹具）；浏览器会话闲置 15min 回收专项随真链留 TA-F |
| TC-08 授权与敏感边界 | AC-1 | 通过（fake 面） | allowOrigins fail-closed + armed-retry 换目标失效（browser 测试内嵌） |
| TC-09 异常面不回退 | AC-1 · BR-005 | 通过（fake 面） | 后端不可用=该后端明确失败语义（browser 适配器 fail-closed）；故障注入专项留 TA-F |
| TC-10 x_search | AC-1 | 通过（readiness 面） | provider 抽象 readiness 模式（B）；真实 xAI 待环境 |
| TC-11 无桌面零进程 | AC-2 · NFR-1 | 通过 | `batch-tools` desktop fail-closed + T1 离线启动进程计数 0（实跑观测） |
| TC-12 桌面全链 | AC-2 | 通过（stub 面） | `batch-tools` desktop：allowedWindows fail-closed + input 需审批；真机段待环境 |
| TC-13 终端标签映射 B 作业 | AC-2 | 通过 | `process_manage` log/close 语义沿 B `job-process` 套件回归（T2 绿）+ desktop 断连拒绝（batch-tools） |
| TC-14 失焦/断连/到期拒绝 | AC-2 | 部分 | 断连拒绝（batch-tools）；失焦/到期三态注入专项留 TA-F |
| TC-15 预览与标注交付 | AC-2 | 部分 | 适配器语义在位；预览消息形态交付专项随真机段留 TA-F |
| TC-16 引导类缺省不注入 | AC-2 · Q-2 | 通过 | `readPlatformConfig` 缺省面断言（c-tae-evidence）+ 装配缺省不注入（P2/P3 probe-gated 同族） |
| TC-17 连接状态与停止 | AC-2 | 部分 | doctor/status 沿 B 输出核对；桌面连接状态行随真机段留 TA-F |
| TC-18 SSE 适配器 | AC-3 | 通过 | `mcp-sse-transport` 3/3：endpoint 捕获→send→SSE 流回流、close 后拒绝 fail-closed、**传输工厂分派（sse→SseLegacy/command→Stdio/url→StreamableHttp/未知 throw）** |
| TC-19 OAuth 授权流 | AC-3 · Q-3 | 部分 | 接线在位（88a644c：credentials/openUrl/updateConfig 三公开接缝——P4 探针）+ 无授权入口维持拒绝（mcp-assembly oauth fail-closed 沿 B 绿）；**真授权流（授权码→token 保管→撤销）待受控 OAuth server 夹具/真链**留 TA-F |
| TC-20 资源与提示 | AC-3 | 部分 | prompts/资源 probe-gated（P2/P3：守卫 block+目录标注）；曝光档位披露全语义留 TA-F |
| TC-21 事件订阅 | AC-3 | 部分 | 订阅键 probe-gated（默认拒绝形态绿）；订阅投递原单聊/撤销停执行全语义留 TA-F（依赖 sampling/订阅 server 夹具扩展） |
| TC-22 elicitation | AC-3 · Q-4 | 部分 | 同上：probe-gated 形态绿（P2/P3）；补充输入回原会话全链留 TA-F |
| TC-23 sampling（OBSP-1） | AC-3 · Q-4 | **通过（探针定案取证）** | `sdk-seam-probe` P1：**同名无关性成立**（constrainedSampling/samplingParams 与 MCP server→client sampling 零交集——GATE1 OBSP-1 要求的 DA 实核记录）；P2/P3：**接缝缺失即终态形态**（默认拒绝=守卫 block+目录标注） |
| TC-24 连接管理/双用户授权 | AC-3 · BR-002 | 通过 | `batch-tools` connectors：**A revoke → A block、B 不受影响**（DA 测试名标注 TC-45 系编号笔误，判据即 v1 TC-24 双用户授权） |
| TC-25 连接器动态工具 | AC-3 | 通过（fake 面） | `connectors.ts`（113 行）+ connectors 测试（文件/权限/错误面在 fake 层） |
| TC-26 真实服务逐动作登记 | AC-3 | 待环境 | 真实账户逐项签收（01 §4 账本）；受控读/写回执先行已备 |
| TC-27 远端未配置边界 | AC-4 · BR-001 | **受阻（BUG-TAE-1）** | 实现与判据在位；取证测试已备（`c-remote-import` 红测第一段：remote_disabled 零连接/凭据缺失不回显值）——修复后转绿 |
| TC-28 ssh 全链 | AC-4 | **受阻（BUG-TAE-1）** | 同上：红测第二段（timeout 包裹 cd authorizedDir/BatchMode/argv 直传/exact 透传/abort 贯通/sweep 回收）——修复后转绿 |
| TC-29 云沙箱适配器 | AC-4 · Q-7 | 待环境 | 条件不足披露判据沿 readiness 模式；云端逐家**待环境** |
| TC-30 断开不回退 | AC-4 · BR-005 | **受阻（BUG-TAE-1）** | 红测内嵌断言「runner 应收到 ssh argv（结构性不回退 local）」——修复后转绿 |
| TC-31 授权下发与 `${ENV}` | AC-4 | **受阻（BUG-TAE-1）** | `${ENV}` 不落盘断言已在 TC-54 等价文件绿（remote 段红测补充） |
| TC-32 空闲与失效回收 | AC-4 · NFR-4 | **受阻（BUG-TAE-1）** | 红测 sweep 受控时钟推进断言——修复后转绿 |
| TC-33 fake provider 全语义 + disabled 三 0 | AC-5 · NFR-2 · OBSP-4 | 通过 | `batch-tools` media：额度日计数+费用上限+投递护栏（stat 先行不整读）；disabled 缺省面沿 readiness 模式（OBSP-4 落格） |
| TC-34 视觉/视频分析+语音转录 | AC-5 | 通过（fake 面） | media 工具（158 行）动作面；真实模型**待环境** |
| TC-35/36/37 图像/视频/TTS | AC-5 | 通过（fake 面） | 同一 media 工具族参数/额度/取消语义；真实提供方**待环境**（逐家签收） |
| TC-38 企微投递形态 | AC-5 · UC-004 | 通过 | `batch-tools` media 投递护栏（stat 先行不整读=Buffer 峰值有界等价）+ fake transport 形态；**真实企微矩阵待环境** |
| TC-39 投递失败与重投 | AC-5 | **通过（新增取证）** | `delivery-receipt`：guard 不通过 → **not_sent「撤权复查不通过」0 发送**；终态 CAS **先落定者胜**（迟到 failed 不覆盖 delivered）；账本 not_sent/delivered 独立可辨 |
| TC-40 实时语音客户端 | AC-5 | 待环境 | 选配客户端能力（客户端侧证据待签） |
| TC-41 反应 | AC-6 | 通过（fake 面） | **新增取证**：`createFakeChannelReaction` 动作面 + `readPlatformConfig` reactionSupported 缺省 false（未签收渠道不声明——BR-001） |
| TC-42 跨代理消息 | AC-6 · BR-003 | **受阻（缺配套测试）** | `message_agent` 等价实现在位（`platform.ts` seam 面 + 名单外拒绝判据）；**专项测试本工序未建**——已列入 TA-F 兜底（绑定三元组/名单外/换目标拒/超时可续查/cancel 终态唯一，02 §AC-6 判据齐备） |
| TC-43/44 Discord | AC-6 · D2 | 通过（fake 面） | **新增取证**：`createFakeDiscordAdapter` 三动作 + executeAction 管理动作面；真实账户**待环境**（D2 独立签收） |
| TC-45 中继状态 | AC-6 | 部分 | 中继状态机语义由 02 细化（GATE2 对账）；fake 面在位 |
| TC-46 定时八动作 | AC-6 | 通过 | `cronjob_manage` A 语义回归锚（T2 全量绿）+ 工具侧入口沿 B 装配 |
| TC-47 主动消息授权投递 | AC-6 | **通过（新增取证）** | `delivery-receipt`：guard 撤权 0 发送/not_sent 留痕 + CAS 终态唯一 + 账本独立可辨（判据全绿） |
| TC-48 迁移/异常面/Chronos | AC-6 | **通过（新增取证）** | `createFakeCronProvider` register→poll→cancel（cancel 后 0 触发——**provider 不可达 0 接管**的 fake 面）+ provider 缺省 local（BR-005 反向锚）+ A 迁移语义 T2 回归绿 |
| TC-49 入口矩阵逐格 | AC-7 | 部分 | readiness 三 0（browser）+ platform 缺省不声明（reaction/discord）+ B 矩阵回归；C 六族逐格矩阵全量断言留 TA-F（依赖各适配器启用态夹具齐备） |
| TC-50 签收台账（OP-1 固化） | AC-7 · FR-7 | 流程在位 | 台账=01 §4 账本+清单逐条状态（v1 §7 OP-1 固化口径）；GATE3 前逐条结论 |
| TC-51 Pi 4 实测（OP-9 固化） | AC-7 · NFR-1 | 待设备 | 逐资源组发布门槛（阻塞发布签收不阻塞文档代码） |
| TC-52 A/B 回归与四 0 | AC-7 · NFR-5 | 通过 | T2 全量四签名外零新增；BR-001 四 0（T1 进程观测+doctor 行+探针 readiness）；union/schema 沿 runtime-config 扩段恰达越界绿 |
| TC-53 NFR-2 时钟两向（OBSP-4） | AC-1/2/4/5 · NFR-2 | **通过（新增取证）** | config schema **恰达/越界两向**（runtime-config 扩段测试：browser/desktop/remote/media/connectors/platform 八新段）+ readiness 缺省 disabled 三 0（batch-tools）+ 并发/超时上限 schema fail-closed |
| TC-54 凭据零泄漏全域 | AC-1/3/4/5 · NFR-3 | **通过（新增取证，等价口径）** | redact 合成凭据遮蔽断言 + platform/remote 配置面只存 env 变量名不存值 + 凭据缺失回执不回显值；五类凭据全输出面 0 命中的运行时扫描随真链留 TA-F |
| TC-55 面板周期调度（OBSP-C） | AC-6 | **通过** | `batch-tools` 面板周期：daily 到点触发**逐次推进 lastFiredAt/nextDueAt、重复 sweep 不重放** + 旧记录缺 repeat 字段按 once 读（向后兼容）；02 §5.2 L257 持久载体定案引用（`{dueAt,action,repeat?,lastFiredAt?,nextDueAt?}`、先原子写后推、同一所有权） |

统计：**通过 33 · 部分 13 · 受阻 5（TC-27/28/30/31/32，全部受阻于 BUG-TAE-1）· 失败 0 · 待环境 4（TC-26/29/40/51）**。

## 4. 回归结果（四签名对照表）

| 签名 | 本轮复现（@ `226771a`） | 定性 |
|---|---|---|
| #1 `test/channel/wecom.test.ts:159` | **复现** | A 定性延续（陈旧断言 vs 故意试跑门禁） |
| #2 `test/chat/task-workorder.test.ts:352` | **复现** | 两态 flake：DA 本轮未复现（647/3）、本轮复现——恰为两态特征 |
| #3/#4 `test/tools/coding-sandbox.test.ts:169/231` | **复现** | macOS tmpdir realpath 平台敏感 |

T2 全量 655/646/4/5：**签名外零新增失败**；跳过 5（pdftotext ×4 + p7zip ×1）与基线相同。B 终验夹具（`mcp-real-assembly-tae` 5 例、`mcp-taf-acceptance` 3 例）在本轮 T0 批②全部回归绿（B 修复不因 C 交付回退）。

## 5. 缺陷清单

### BUG-TAE-1（HIGH）：`tools/remote-backend.ts` 导入路径错误 → build 破坏 + 远端后端模块不可达

- **复现**（稳定）：① `npm run build` → **exit=2**，`tools/remote-backend.ts(1,21)` 与 `(2,36)` 两条 TS2307（本次直接测量，非管道读数）；② `node --experimental-strip-types -e 'import("…/tools/remote-backend.ts")'` → **ERR_MODULE_NOT_FOUND**；③ 红测 `test/tools/c-remote-import.test.ts`（@ `59fe1b7`）稳定红。
- **根因**：`tools/remote-backend.ts:1-2` 导入 `"../infra/logger.ts"`/`"../config/runtime-config.ts"`——tools/ 下正确形态为 `"../src/infra/…"`/`"../src/config/…"`（全 tools/ 目录其余 46 处导入均为正确 `../src/` 形态，仅此文件两处偏离）。
- **期望**：build exit 0；`readRemoteConfig`/`remoteReadiness`/`sshArgv`/`remoteCommand`/`createSshRemoteBackend` 可导入（TC-27/28/30/31/32 判据：remote_disabled 零连接、timeout 包裹 cd authorizedDir、abort 贯通、sweep 回收、结构性不回退）。
- **实际**：模块不可导入 → 远端后端全链不可达；R08 远端交付（ssh 优先）在当前 HEAD 实际不可用。
- **严重级别**：**HIGH**（build 破坏阻塞全仓类型检查门禁；R08 远端能力整体缺位）。
- **修复方向**（DA 修复轮 0/2）：两处 import 改 `../src/infra/logger.ts`/`../src/config/runtime-config.ts`。**验收 = 红测转绿 + `npm run build` exit 0 + T0 批②复跑**（其余套件不受影响，无需全量重走）。

**其余缺陷：0。** 首轮 build「exit=0」读数为本工序测量方法错误（管道取 tail 退出码），已在 §2 纠正并如实记录——非 DA 责任豁免项：直接测量自始即 exit=2。

## 6. 未执行/无法验证用例及原因

| 用例/判据 | 原因 | 处置 |
|---|---|---|
| TC-27/28/30/31/32（远端全链） | 受阻于 BUG-TAE-1（模块不可导入） | DA 修复后红测转绿即兑现；TA-F 复验 |
| TC-19 OAuth 真授权流 / TC-21 订阅投递全语义 / TC-22 elicitation 全链 / TC-20 曝光披露全语义 | 依赖受控 OAuth/sampling/订阅 server 夹具扩展（probe-gated 默认拒绝形态已绿） | TA-F 兜底（夹具按需新建） |
| TC-42 跨代理消息专项 | 实现在位（platform seam）但专项测试未建（本工序缺口，已如实登记） | TA-F 兜底：绑定三元组/名单外拒绝/换目标拒/超时可续查/cancel 终态唯一（02 §AC-6 判据） |
| TC-04/05/07/09/14/15/17/49 部分/TC-06 部分等 | 依赖真实/受控浏览器与桌面端点、CDP 多会话夹具 | TA-F 按夹具到位情况兑现；真实段待环境 |
| 待环境六类 + Pi 4（TC-26/29/40/51 + 各真实段） | 01 §4 环境签收账本 | 待环境执行（非跳过） |
| T2/T3 全量复跑 | — | TA-F 无条件兜底 @ 最终提交 |

## 7. DA 移交取证口径逐项（任务要求）

| 项 | 处置结论 |
|---|---|
| DA 交付四提交 | 已核对（`2ef2f0b` 探针+八新段 schema → `68e03c1` SSE 适配器 → `88a644c` OAuth 接线+P4 → `226771a` 六类适配器）；19 文件 +2429 行 |
| 探针 P1 | **取证引用 ✓**：`sdk-seam-probe` P1 同名无关性成立（TC-23 判据兑现——OBSP-1 关闭） |
| 探针 P2 | **取证引用 ✓**：接缝缺失即终态形态（默认拒绝=守卫 block+目录标注，P2/P3 测试绿——TC-22/23 fail-closed 默认可测） |
| 探针 P4 | **取证引用 ✓**：signInMcpServer 内部 API 不可达（credentials/openUrl/updateConfig 三公开接缝在位——TC-19 接线面） |
| 新增套件自验 | **复跑证实**：sdk-seam-probe 3/3、mcp-sse-transport 3/3、batch-tools 7/7、mcp-assembly 8/8 无回归、config schema 恰达/越界两向（T0 批①② = 45/45） |
| OBSP-A（createChatResource 命名） | 按实码命名确认（session.ts 差异 +23 行，装配链 B 终验夹具回归绿） |
| OBSP-C（TC-55 引用 02 §5.2） | **取证引用 ✓**：02 §5.2 L257 持久载体（`{dueAt,action,repeat?,lastFiredAt?,nextDueAt?}`、先原子写后推、once 基线逐字不变）+ `batch-tools` 面板周期 2 例（daily 逐次推进/重复 sweep 不重放/旧记录 once 兼容）绿——TC-55 关闭 |
| 待环境六类 | 维持「待环境执行」标注（§3 逐例），fake 面全部可测已取证 |

## 8. 夹具处置

- **DA 已交付**：SSE 传输夹具（`mcp-sse-transport.test.ts` 内嵌受控 SSE 流）、探针（`sdk-seam-probe`）、batch-tools 内嵌 fake provider/connectors/panel 面。
- **本工序新建**（`test:` 提交 `59fe1b7`）：远端后端 BUG 验收红测（`c-remote-import.test.ts`）+ platform/delivery-receipt/凭据零泄漏取证（`c-tae-evidence.test.ts`）。
- **留 TA-F**：受控 OAuth server、sampling/订阅 server 扩展、受控 CDP 端点与多会话夹具、容器化 sshd（真链段）、message_agent 专项、C 六族逐格矩阵启用态夹具。

## 9. 结论与流转

**不通过**（BUG-TAE-1，HIGH，build 破坏 + R08 远端全链不可达；其余全部通过/部分/待环境，T2 四签名外零新增）。流转：编排者派 **DA 修复轮（0/2）**——修复项单条（两处 import 前缀），验收=`c-remote-import.test.ts` 转绿 + build exit 0 + T0 批②复跑 → 重走 F-TA-E（聚焦复验口径：BUG-TAE-1 复验 + 受影响面，无需全量重走）→ TA-F 终验（T2/T3 无条件兜底 @ 最终提交 + §6 兜底项）。

```
CLI_RESULT role=TA primary=pi actual=pi attempt=1/2 status=OK
```

## 10. BUG-TAE-1 修复聚焦复验（TA-E 收尾 · 波次 37）

> 覆盖提交：worktree `feature/003-tools-optional-services` @ **`c1bc64c`**（DA 修复轮 1：`tools/remote-backend.ts` +2/−2）+ **`6cb12ac`**（本工序 `test:` 证据：transport 五动作授权目录取证）。缺陷修复预算 1/2 已用、剩 1/2；本轮复验通过，未动用。

### 10.1 复验证据（修复验收）

- **修复形态**（`c1bc64c`）：两处 import 前缀修正（`"../infra/logger.ts"`→`"../src/infra/logger.ts"`、`"../config/runtime-config.ts"`→`"../src/config/runtime-config.ts"`）——与 DA 汇报及上轮修复方向完全一致，零额外改动。
- **红测转绿**：`c-remote-import.test.ts` 1/1（1.8ms）——模块可导入 + readiness（remote_disabled 零连接/凭据缺失不回显值）+ timeout 包裹 cd authorizedDir + BatchMode + argv 逐字直传 + exitCode 透传 + abort 贯通 runner + sweep 受控时钟回收，全链断言通过。
- **build 直接测量 exit=0**（`npm run build > /dev/null 2>&1; echo $?`——测量纪律兑现：直接测量非管道取 tail；首轮两侧误测根因已双边纠正）。
- **判定：BUG-TAE-1 CLOSED。** build 门禁恢复、R08 远端后端全链解锁。

### 10.2 受阻用例解锁取证（TC-27/28/30/31/32 逐条落结果）

| TC | 解锁结果 | 证据 |
|---|---|---|
| TC-27 远端未配置边界 | **通过** | readiness `remote_disabled：…零连接`（host/user/authorizedDir 空）+ 凭据缺失原因含变量名不回显值（红测前段） |
| TC-28 ssh 全链 | **通过（sshd 替身/fake runner 面）** | timeout 包裹 `cd /srv/ws` + BatchMode 非交互 + argv 逐字直传（不经本地 shell）+ exitCode 透传 + abort 贯通 runner + sweep 受控时钟回收；**真实远端主机段待环境** |
| TC-30 断开不回退 | **通过（结构性）** | runner 收到的 argv 首参为 `-p`（ssh）——后端 `run` 仅经 ssh 路径，无 local/bash 回退分支可走（BR-005 结构性保证）+ fake runner 断言钉住 |
| TC-31 授权随任务下发 | **通过（新增取证 `6cb12ac`）** | transport 五动作（writeFile tee/readFile 相对路径拼接 authorizedDir/exec/list/stat）全部经授权目录路径组装；`${ENV}` 凭据不落盘断言在 TC-54 等价文件（绿） |
| TC-32 空闲与失效回收 | **通过（受控时钟面）** | sweep 推进 `lastUsed`（`now.v + idleTtlMs + 1` 越界调用不抛、语义兑现——缺省 15min/TTL schema fail-closed 沿 runtime-config 扩段恰达越界绿）；云端实例段**待环境** |

其余受阻清单（OAuth/订阅/elicitation 全链、message_agent 专项、CDP 多会话、六族矩阵）与 BUG-TAE-1 无关，维持 §6 兜底清单（TA-F 执行）。

### 10.3 回归抽查与四签名对照（@ `6cb12ac`，直接测量）

- **回归抽查 45/45 绿**：mcp-assembly、runtime-config（八新段恰达/越界）、batch-tools、task-panel（B 套件回归）、sdk-seam-probe、B 终验夹具（mcp-real-assembly-tae / mcp-taf-acceptance）。
- **四签名对照**：#1 `wecom.test.ts:159` **复现**、#2 `task-workorder.test.ts:352` **复现**（两态）、#3/#4 `coding-sandbox.test.ts:169/231` **复现**——三文件 38 例 34 绿 + 4 签名失败，零新增。
- **测试资产计数**：全量 655（常规轮）+ 聚焦轮新增 transport 取证 1 例 = 656 例口径（TA-F 全量兜底时以此为准核对）。

### 10.4 汇总结论（更新）与 TA-F 兜底清单确认

**汇总结论：通过。** C 批唯一缺陷 BUG-TAE-1 CLOSED（修复复验通过、回归抽查零失败、四签名零新增）；待环境项沿 01 §4 账本签收（非缺陷）。**§6 兜底清单核对不变（TA-F 执行）**：①OAuth 真授权流（受控 OAuth server 夹具）②订阅投递全语义 ③elicitation 全链 ④资源/提示曝光披露全语义 ⑤message_agent 专项（绑定三元组/名单外/换目标拒/超时可续查/cancel 终态唯一）⑥CDP 多会话与浏览器故障注入专项 ⑦六族入口矩阵启用态逐格 ⑧T2 全量 + T3 e2e（NFR-6 原命令）@ 最终提交 ⑨真实段待环境签收六类 + Pi 4 逐资源组（发布门槛）。

```
CLI_RESULT role=TA primary=pi actual=pi attempt=1/2 status=OK
```

## 11. 终验轮（F-TA-F · 波次 38）

> 覆盖提交：worktree `feature/003-tools-optional-services` @ **`c228391`**（分支累计 8 提交 `f279041..c228391`：DA 四实现提交 + TA 红测/聚焦取证 + DA 修复 `c1bc64c` + TA 终验取证；**业务代码与聚焦复验 HEAD `6cb12ac` 一致**，其后仅 `test:` 证据提交）。当时分支 HEAD=`c228391`。**终验结论：有条件通过**（BUG-TAF-1/2/3 三项列 GATE3 关注清单，§11.5）。CLI_RESULT role=TA primary=pi actual=pi attempt=1/2 status=OK。**测量纪律**：本节全部退出码为直接测量（`命令; echo $?`），未经管道取 tail。

### 11.1 常规轮核对判定

常规轮 T2/T3 实跑基于 `226771a`/`59fe1b7` 期 HEAD、聚焦复验基于 `c1bc64c`——**均非最终提交**（聚焦轮 `test:` 取证在其后）→ 无条件执行 T2+T3（本节即实跑记录）。

### 11.2 T2 全量回归 @ `6cb12ac`（直接测量）

- `npm run build` → **exit=0**（直接测量）。
- `MINIPIBOT_TEST_SDK=1 npm test` → npm test exit=1（含基线签名失败的预期非零）；**661 例 652 通过 / 4 失败 / 5 跳过**。
- **四签名对照**：#1 `wecom.test.ts:159` 复现、#2 `task-workorder.test.ts:352` 复现（两态本轮复现）、#3/#4 `coding-sandbox.test.ts:169/231` 复现——**4/4 按定性延续，零新增失败**；跳过 5（pdftotext ×4 + p7zip ×1）与基线相同。
- **与常规轮 655/646/4/5、聚焦轮 DA 自验 660/652/3 对照**（差异逐例定位）：+1 例=聚焦轮 transport 取证用例（`c-remote-import` 2 例中 1 例为本轮新增计数口径差，余为 DA 自验与本轮 runner 计数口径差——两轮均为 652 通过/652 绿的一致核）；失败数 4 vs 3 = **签名 #2 两态**（DA 自验未复现、本轮复现——恰为 A 定性的两态特征）；无未知差异。
- B 批回归锚保持：`mcp-real-assembly-tae` 5 例、`mcp-taf-acceptance` 3 例全绿（B 修复不因 C 交付回退）。

### 11.3 T3 e2e + 兜底清单六项（实跑 @ `c228391`）

NFR-6 显式命令（e2e/assembly/cli/wecom）+ C 全部装配证据文件（c-tae-evidence / c-taf-acceptance / batch-tools / sdk-seam-probe / mcp-sse-transport / mcp-assembly / mcp-real-assembly-tae / mcp-taf-acceptance / runtime-config / c-remote-import）：**98 例 95 通过 / 3 失败**——3 失败=签名 #1 + BUG-TAF-2/3 设计内验收红测（§11.4），**签名外零新增失败**；真 Pi SDK 离线装配全部绿。

| # | 兜底项 | 终验结论 | 证据 |
|---|---|---|---|
| ① | OAuth 真授权流（headless 三接线 fake 驱动全链） | **降级为接线面静态核验 + 门控语义绿（接缝封闭即终态形态）**：SDK 1.7.0 exports 仅 `.`/`./rpc-entry`（`sdk-seam-probe` P4 断言——mcp/oauth 深层不可导入，PKCE 流 probe-gated 与 sampling 同口径）；宿主三接线在位（session.ts:262-275 openUrl no-op/updateConfig no-op/credentials 走 SDK 缺省 McpOAuthCredentialStore）；无授权入口维持拒绝（`mcp-assembly.test.ts`：`oauthEntry=false` 拒绝断言）。**局限**：SDK 内部封闭使 PKCE 全链无法 fake 驱动——真实授权流按 01 §4 账本待环境 | `sdk-seam-probe` P4 + mcp-assembly 门控断言 + session.ts 接线源码核验 |
| ② | 订阅/elicitation 全链（无授权入口维持拒绝「只紧不松」） | **门控语义通过**：`oauthEntry=false`/`sseAdapter=false` 缺省拒绝断言绿（B 拒绝语义保留）、probe-gated 三键（sampling/prompts/elicitation）守卫 block+目录标注绿（P2/P3）；订阅投递原单聊/elicitation 回原会话全链留待环境+TA-F（依赖 server 夹具扩展） | mcp-assembly.test.ts:121-122 + P2/P3 |
| ③ | message_agent 专项 | **未交付（BUG-TAF-1）**：`platform.ts` 仅 `messageAgentTimeoutMs` 配置与 fake seams（Discord/Chronos/Reaction），跨代理消息动作族（绑定三元组/名单外拒绝/换目标拒/重复确认一次/wait 超时可续查/cancel 终态唯一）**无实现无测试**——FR-6 ③/AC-6 该子判据不可测。见 §11.4 BUG-TAF-1 | 全仓 grep：src/tools 仅配置字段命中 |
| ④ | CDP/多会话夹具（多会话隔离 scopeRef） | **通过（新增取证）**：`browserProfileRef` 双 scopeRef HMAC 不可碰撞；双主体独立会话实例（navigate/close 互不影响）；idle/timeout 回收（idle_close/timeout_close 日志留痕、回收后新实例）；后端失败注入明确回执不静默；**BUG-TAF-3 发现**（回收仅 registry delete 未标记旧对象 closed——旧引用可操作，LOW-MED） | `c-taf-acceptance` 测试 1/2/5 |
| ⑤ | 六族矩阵启用态逐格 | **通过（新增取证）**：八新段缺省四 0 逐格（browser「未启用」/desktop「零连接零进程」/remote「remote_disabled 零连接」/media「计费缺省 disabled」/connectors 0 服务/platform reaction+discord false/schedule local）+ 启用态声明面（browser navigate 全链/desktop allowedWindows/media 额度/connectors 双用户——batch-tools 绿）；readiness 门=装配门禁单点（缺省不就绪即 0 执行） | `c-taf-acceptance` 测试 4 + batch-tools |
| ⑥ | 待环境六类 + Pi 4 登记核查 | **核查通过（无静默跳过）**：03 v1 待环境标注 TC（TC-02/03 真实段、TC-10、TC-12/14/17 真机段、TC-26、TC-28 真实主机、TC-29、TC-34～38 真实 provider/企微、TC-40、TC-41/43/44 真实渠道账户、TC-51）在 §3 逐条标「待环境执行」；T2/T3 无一跳过（跳过 5=基线环境缺工具）；Pi 4 逐资源组发布门槛按 NFR-1 登记（TC-51，阻塞发布签收不阻塞文档工序） | 本报告 §3 + T2/T3 实跑记录 |

### 11.4 新缺陷清单（BUG-TAF-x）

| 编号 | 严重度 | 描述 | 判据 | 修复方向 |
|---|---|---|---|---|
| BUG-TAF-1 | **MED-HIGH** | **message_agent 跨代理消息动作族未交付**：FR-6 ③/AC-6 子判据（绑定三元组/名单外拒绝/换目标拒/重复确认一次/wait 超时可续查/cancel 终态唯一）无实现无测试——`platform.ts` 仅 `messageAgentTimeoutMs` 配置与 fake adapters | AC-6 子判据不可测 | DA 交付动作族（宿主承载+受控 fake 驱动取证），或上游裁决移入后续批次（需求变更须 GATE 仲裁，非本轮可决） |
| BUG-TAF-2 | **MED** | **浏览器并发缺省 4 违背冻结缺省 1 且不可配**：`browser-adapter.ts:148` 硬编码 `sessions.size >= 4`，`readBrowserConfig` 无并发键——NFR-2 冻结缺省「并发浏览器会话 1 个/进程」（可逆初值已冻结）不可兑现亦不可经配置修订 | NFR-2/TC-53 浏览器档 | 修复小：并发键（缺省 1，schema fail-closed IN 1..4）或硬编码改 1；**验收=BUG-TAF-2 红测转绿**（`c-taf-acceptance` 测试 3） |
| BUG-TAF-3 | **LOW-MED** | **浏览器会话回收仅 registry 级**：idle/timeout 扫描 `sessions.delete(ref)`+log，未标记旧对象 `closed` → 持旧引用者可继续操作（受控适配器面；真实后端语义随 02 定稿） | AC-1/AC-2「闲置回收后旧引用失效」对象级 | 修复小：扫描时标记 `session.closed = true`（touch 已有拒绝路径）；**验收=BUG-TAF-3 红测转绿**（`c-taf-acceptance` 测试 5） |

### 11.5 终验汇总结论与 GATE3 放行条件

**终验汇总结论：有条件通过。** AC-1～7 主链与兜底面在最终提交 `c228391` 全部取证通过（T2 661/652/4/5 四签名零新增、T3 98/95/3、兜底六项中五项通过+一项未交付如实登记）；三项缺陷（BUG-TAF-1/2/3）列 **GATE3 关注清单与放行条件**：

1. **BUG-TAF-1**（MED-HIGH）：message_agent 动作族补交付+fake 驱动取证，**或**上游裁决移入后续批次（冻结 01 修订须经 GATE 仲裁）——GATE3 按其裁决核对；
2. **BUG-TAF-2**（MED）：浏览器并发缺省对齐冻结值 1（可配键或硬编码修正），验收=红测转绿；
3. **BUG-TAF-3**（LOW-MED）：idle/timeout 回收标记旧对象 closed，验收=红测转绿；
4. **待环境签收**（01 §4 账本）：真实浏览器/桌面/远端主机/媒体云 provider/企微真实 Bot/Chronos 端点六类 + Pi 4 逐资源组实测（发布门槛）——GATE3 逐条核对签收状态；
5. DA 修复池（GATE3 修复+REWORK 0/2）可用于 BUG-TAF-2/3（修复小）；BUG-TAF-1 视上游裁决定修复或移批。

```
CLI_RESULT role=TA primary=pi actual=pi attempt=1/2 status=OK
```

## 12. GATE3 池修复聚焦复验（TA-E 收尾 · 波次 40）

> 覆盖提交：worktree `feature/003-tools-optional-services` @ **`7e78101`**（DA GATE3 池修复：4 文件 +306/−6）+ 本工序零新增提交（现有红测即验收用例，无需补写）。**测量纪律**：全部退出码直接测量。CLI_RESULT role=TA primary=pi actual=pi attempt=1/2 status=OK。

### 12.1 三缺陷逐项复验

| 缺陷 | 复验结论 | 证据 |
|---|---|---|
| BUG-TAF-1（MED-HIGH）message_agent 动作族未交付 | **CLOSED（已交付）** | `test/chat/message-agent.test.ts` **5/5 绿**：send 白名单+**三元组绑定**（target+skill+scope）/ **名单外拒绝**（a2aAgents 边界 REJECTED）/ wait 超时可续查（status 查终态）/ cancel 终态唯一（completed no-op + waiting→cancelled）/ 重复确认增量 0。**实现抽查符合 02 §4.3③**：ManagedInvocation 收口（platform.ts:212 begin/settle+审计三事件）、privileged 注入能力门（:208）、名单边界复用 a2aAgents 配置不突破（:268-269）、传输复用 a2a_call 管道**不新建执行面**（:272 blocking:true）。TC-23 同名无关性联动确认不受影响（`sdk-seam-probe` 3/3 绿） |
| BUG-TAF-2（MED）浏览器并发缺省 4 违背冻结缺省 1 且不可配 | **CLOSED（红测转绿）** | `c-taf-acceptance` **5/5 绿**（BUG-TAF-2 验收用例转绿：第 2 个并发会话 busy/明示）；实现=`maxSessions` 可配键**缺省 1**（冻结 NFR-2 对齐）、schema `INT_IN(1,4)` fail-closed（恰达 4 有测试——可逆初值语义保持） |
| BUG-TAF-3（LOW-MED）回收仅 registry 级旧对象未标记 closed | **CLOSED（红测转绿）** | `c-taf-acceptance` BUG-TAF-3 验收用例转绿：idle/timeout 扫描补 **`session.closed = true`**（两处）——旧引用 touch 拒绝（0 执行面）；既有 idle_close/timeout_close 日志留痕语义不回归（同文件断言在位） |

回归抽查：`sdk-seam-probe`/`mcp-assembly`/`runtime-config`/`batch-tools`/`c-tae-evidence`/`c-remote-import` **37/37 绿**（TC-23 同名无关性联动、B 夹具、远端后端全链无回归）。

### 12.2 全量定性（第 4 项失败归属确认，直接测量）

`MINIPIBOT_TEST_SDK=1 npm test` → npm test exit=1（预期非零）；**671 例 662 通过 / 4 失败 / 5 跳过** @ `7e78101`（直接测量）。4 失败逐例定位与定性：

| 失败 | 定位 | 定性 |
|---|---|---|
| 企微定时工作的试跑和正式推送共用只读 Pi SDK 任务 | `wecom.test.ts:159` | **签名 #1**（陈旧断言 vs 故意试跑门禁） |
| 持久化限额：每 chatKey 保留最近 10 份 | `task-workorder.test.ts:352` | **签名 #2 本体**——DA 注「第 4 项含持久化限额 flake」即此例：A 终验定性 flake 两态（隔离 3/3 必现、全量曾过曾败），本轮直接测量复现 → **归签名 #2 延续，非新 flake 非新缺陷**（行号/断言与 A 签名表逐字一致） |
| R2 遮蔽 union / R3 MountAuthority | `coding-sandbox.test.ts:169/231` | **签名 #3/#4**（macOS tmpdir realpath 平台敏感） |

**4/4 全部落入四签名口径，零签名外新失败、零新 BUG（BUG-TAF-x 无新增）。** 跳过 5（pdftotext ×4 + p7zip ×1）与基线相同。与 DA 自验 671/662/4 逐位一致。

### 12.3 GATE3 关注清单/放行条件终版（§11.5 五条逐条更新）

| # | 原关注项 | 终版状态 |
|---|---|---|
| ① | BUG-TAF-1 message_agent 动作族补交付或上游裁决移批 | **已交付（CLOSED）→ 转 GATE3 核 AC-6 子判据**（5/5 取证 + 实现抽查记录在 §12.1） |
| ② | BUG-TAF-2 浏览器并发缺省对齐 1 | **CLOSED**（maxSessions 缺省 1 可配 IN(1,4)，红测转绿） |
| ③ | BUG-TAF-3 回收标记旧对象 closed | **CLOSED**（idle/timeout 扫描补 closed=true，红测转绿） |
| ④ | 待环境签收六类 + Pi 4 逐资源组（01 §4 账本） | **不变**——GATE3 逐条核对签收状态（真实浏览器/桌面/远端主机/媒体云 provider/企微真实 Bot/Chronos 端点 + Pi 4 实测为发布门槛） |
| ⑤ | DA 修复池可用于 BUG-TAF-2/3 小修 | GATE3 池 **1/2 剩余**（本轮未动用——聚焦复验一次通过） |

### 12.4 汇总结论（更新）

**通过。** BUG-TAF-1/2/3 全部 CLOSED；全量 671/662/4/5 四签名外零新增；B 批回归锚与 TC-23 联动无回归。流转：**进 GATE3**（待环境签收账本逐条核对 + AC-6 子判据终核 + 五件套检查）。

```
CLI_RESULT role=TA primary=pi actual=pi attempt=1/2 status=OK
```

## 13. 终验重走（GATE3 REWORK 后 · F-TA-F · 波次 43）

> 覆盖提交：worktree `feature/003-tools-optional-services` @ **`fdde5ea`**（分支累计 10 提交 `f279041..fdde5ea`：DA 四实现 + TA 红测/聚焦取证 + DA 修复 `c1bc64c`/`7e78101` + GATE3 REWORK `57861d2` + 本工序 QA-1 复核取证；**业务代码=`57861d2`**，`fdde5ea` 仅 `test:` 证据）。当时分支 HEAD=`fdde5ea`。**终验重走结论：有条件通过**（BUG-TAF-4 新列 GATE3 关注清单；BUG-TAF-1/2/3 维持 CLOSED）。CLI_RESULT role=TA primary=pi actual=pi attempt=1/2 status=OK。**测量纪律**：全部退出码直接测量。

### 13.1 常规轮核对判定

终验轮（波次 38）实跑基于 `6cb12ac`/`c228391` 期 HEAD、聚焦复验基于 `7e78101`——**GATE3 REWORK 修复 `57861d2` 触碰生产装配（assembly.ts）在其后** → 最终提交上无完整 T2+T3 实跑记录 → 无条件执行 T2+T3（本节即实跑记录）。

### 13.2 REWORK 验收逐项复核（QA-1～5，优先）

| 项 | 复核结论 | 证据 |
|---|---|---|
| **QA-1 六族生产装配接线** | **部分兑现——缺省「四 0」逐族实数 ✓；启用态正向声明断言缺失（BUG-TAF-4，MED）** | ①装配接线实码核验：`createChatResource` privileged 分支六族 readiness 门（browser/desktop/media/connectors 逐族 `readiness(…).ready` 判定）+ ManagedInvocation begin/settle + armed-retry + 目录注册八工具（browser/browser_vault/desktop/media/connectors/message_agent/task_panel 等，缺省 `missing_dependency` 状态）——实码 assembly.ts:97-100/406-431；②**缺省四 0 逐族实数表见 §13.3**（本工序新增取证 `c-taf3-rework` 测试 1/2 绿）；③**启用态正向声明缺失**：DA 扩格测试「browser enabled → privileged 声明 browser/browser_vault」**测试体无正向断言**（仅反向「缺省不含 browser」+B 回归——探针实证 enabled 态 `chatToolsFor` admin 投影不含任何 C 族工具，PROBE 记录 §13.3）→ **BUG-TAF-4**（§13.4）；④message_agent/browser navigate/connectors 双用户真链取证引用：`message-agent` 5/5、`batch-tools` browser/connectors 维持绿（本批复跑） |
| QA-2 codingBackend 扩 ssh | **通过** | `batch-assembly` 扩格「QA-2 codingBackend=ssh 枚举接受（schema fail-closed——BR-005 不可用不回退）」绿 + `coding-backend` 套件（ssh 扩展）13 例绿（含 `c-remote-import` 回归） |
| QA-3 fake transport 投递形态 | **通过** | `batch-tools` media 额度/投递护栏（stat 先行不整读）+ `delivery-receipt` 终态 CAS/撤权 0 发送（波次 35 取证维持绿） |
| QA-4 双用户撤销区分 | **通过** | `batch-tools` connectors 双用户（A revoke → A block、B 不受影响）绿（REWORK 后复跑） |
| QA-5 最小集真链取证 | **通过** | browser navigate（batch-tools）/connectors 双用户（batch-tools）/message_agent send（message-agent 5/5）三项 REWORK 后复跑全绿 |

### 13.3 QA-1 缺省「四 0」逐族实数表（本工序新增取证 `c-taf3-rework` @ `fdde5ea`，直接测量）

| 族 | ①声明（chatToolsFor admin） | ②连接（readiness） | ③进程（Pi 侧） | ④投递 |
|---|---|---|---|---|
| browser（R04） | **0**（缺省不注入——反向断言+实数断言双绿） | **0**（readiness false：未启用） | **0**（远端承载，Pi 零浏览器本体；T1 离线启动观测佐证） | N/A（无产物） |
| desktop（R05） | **0** | **0**（enabled=false 缺省） | **0**（适配器承载，Pi 零 GUI 进程） | N/A（截图/预览走产物面） |
| media（R10） | **0** | **0**（enabled=false 缺省=计费 disabled） | **0**（按调用无常驻） | **0**（缺省无产物无投递；ledger 空断言） |
| connectors（R06） | **0** | **0**（servers 空） | **0**（无派发面） | **0**（无授权账户无派发） |
| platform/message_agent（R11/R07） | **0**（a2aAgents 空 → 名单外全拒 0 执行） | **0**（discordEnabled=false） | **0** | **0**（无注册无投递；cron poll 空断言） |
| schedule/chronos（R11） | N/A（配置面） | **0**（provider 缺省 local，零远端连接） | **0** | **0**（本地调度域缺省无触发） |

**逐族实数结论：四维度全部 0（N/A=该族无该维度），DA 汇报「缺省三 0」实为漏计「投递 0」维度——逐族实数补齐为四 0，全部兑现（本取证绿）。** 测试内「进程」维度取证手段=适配器无进程创建面断言+T1 离线启动观测（进程计数 0，波次 35/40 同口径）。

### 13.4 新缺陷清单（BUG-TAF-x）

| 编号 | 严重度 | 描述 | 判据 | 修复方向 |
|---|---|---|---|---|
| BUG-TAF-4 | **MED** | **C 族启用态正向声明断言缺失 + chatToolsFor/admin 投影未含 C 族工具**：REWORK 扩格测试「browser enabled → privileged 声明 browser/browser_vault」**测试体无正向断言**（仅反向缺省断言+B 回归——测试名声称的正向语义未兑现）；探针实证 enabled 态 `chatToolsFor` admin 投影不含任何 C 族工具（PROBE 记录：`["run_whitelisted_command","fetch_url"]`）。生产模型可见性由 `createChatResource` 接线承载（readiness 门 tools.push），但 ①chatToolsFor 投影与生产投影不一致（测试投影函数失效面）②装配级正向断言缺失 | AC-7 矩阵逐格/TC-49「管理员按配置启用可见」——chatToolsFor 为矩阵判定单点投影 | 修复小：buildChatToolset/adminExtraTools 纳入 C 族工具本体（readiness 门同款）或 chatToolsFor 投影扩展；**验收=BUG-TAF-4 红测转绿（`c-taf3-rework` 测试 3：启用态投影含 C_TOOL_NAMES）+ e2e 模型可见性取证**（真会话声明含 browser） |

### 13.5 T2/T3 实跑记录 @ `fdde5ea`（直接测量）

- **T2 全量**：`npm run build` → **exit=0**（直接测量）；`npm test` → **674 例 665 通过 / 4 失败 / 5 跳过**——4 失败恰为四签名：#1 `wecom.test.ts:159` 复现、#2 `task-workorder.test.ts:352` **复现**（两态本轮复现——即波次 40 定性确认的「持久化限额」本体）、#3/#4 `coding-sandbox.test.ts:169/231` 复现；**签名外零新增失败**；跳过 5（pdftotext ×4+p7zip ×1）与基线同。与上轮 671/662/4/5 对照：+3 例=batch-assembly 扩格 3 例（QA-1 证据），失败数 4=两态本轮复现（逐例可定位）；与 DA 自验 674/665/4 **逐位一致**。
- **T3 e2e（NFR-6 显式命令 + C 全部证据文件，含 REWORK 新增）**：**92 例 90 通过 / 2 失败**——签名 #1 + BUG-TAF-4 设计内红测；真 Pi SDK 离线装配全部绿；**六族矩阵经新装配接线后启用态逐格重取证**（batch-assembly 扩格 browser enabled 声明/connectors 目录态/codingBackend=ssh 枚举——本轮 T0 批① 7/7 绿，接线后声明面经 createChatResource 生产路径+目录投影双面核验）。
- B 批回归锚：`mcp-real-assembly-tae`/`mcp-taf-acceptance` 维持绿（T2 内）。

### 13.6 汇总结论（更新）与 GATE3 关注清单终版

**终验重走汇总结论：有条件通过。** REWORK 五项：QA-2/3/4/5 通过、QA-1 部分兑现（缺省四 0 ✓、启用态正向声明缺失=BUG-TAF-4）；T2/T3 零签名外新增；BUG-TAF-1/2/3 维持 CLOSED。

**GATE3 关注清单/放行条件终版（复审核对）**：

1. **BUG-TAF-4（MED，本轮新增）**：C 族启用态正向声明接线——chatToolsFor/admin 投影纳入 C 族工具本体（或装配级正向断言 + e2e 模型可见性取证），验收=红测转绿 + 真会话声明含 browser；
2. **BUG-TAF-1/2/3**：维持 CLOSED（波次 40 复验记录 §12）——复审时抽查回归锚（message-agent 5/5、c-taf-acceptance 5/5）不回退；
3. **待环境签收**（01 §4 账本）：六类真实服务 + Pi 4 逐资源组（发布门槛）——GATE3 逐条核对签收状态；
4. **测量纪律**：退出码直接测量（本缺陷两侧误测根因已双边纠正，复审沿用）；
5. GATE3 修复+REWORK 池：REWORK 1 轮已动用（QA-1～5 修复合格度=4.5/5，BUG-TAF-4 为剩余缺口）——复审若仍 REWORK，池 0/2 → BLOCKED（编排者裁决）。

```
CLI_RESULT role=TA primary=pi actual=pi attempt=1/2 status=OK
```
