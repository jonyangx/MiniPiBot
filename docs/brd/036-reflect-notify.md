# BRD-036：反思 digest 生成后主动通知运营者

| 项 | 内容 |
|---|---|
| 项目 | MiniPiBot |
| 状态 | 草案（优先级 P1；§6 六问待运营者逐条答复后批准实施） |
| 后续变更 | 2026-12-21：反思采集改道——scripts/reflect-digest.sh 不再生成 `docs/brd/_digest/<date>.md`，改为把当天素材按天分节追加 `<stateDir>/lessons.md`（幂等、无素材不追加、状态目录不可写仅告警不失败）；本文档正文为 2026-12-17 当期记录，E2 等路径描述仍指旧流程，现行流程见 skills/brd-reflection-loop |
| 日期 | 2026-12-17（提出）；2026-12-20 按编号规范改名（原 BRD-20261217-reflect-notify，正文未重写） |
| 来源 | reflect-digest（自动）+ 会话提炼（当日首次提炼被中断，本稿为补落） |
| 目标用户 | 运营者（企微推送目标）；无新增模型面与命令面 |
| 需求一句话 | 反思采集（digest）落盘后主动推送运营者（含路径与当日关键信号），消除「成文→批准」两步对运营者主动来问的依赖；不新增常驻进程、不动安全语义。 |
| 架构边界 | `scripts/`（reflect-digest.sh 串联或新增 reflect-notify.sh、补 install-reflect-timer.sh）+ systemd 用户单元 + `docs/brd/policy.json`；不触碰审批链/白名单/硬拒语义、模型路由、turn 失败重试 |
| 关联 | `_digest/2026-12-17.md`、systemd 用户单元 `minipibot-reflect.timer/.service`、`policy.json` notify 段、`evolution.jsonl`（缺失）；BRD-037（同为通知断链家族，orca 侧已由编排桥解决） |

---

## 1. 背景与证据

以下均为 2026-12-17 当日可核对事实，来源括注。

- E1 notify 配置无消费者：`docs/brd/policy.json`（commit bca593e 引入）声明 `notify: { channel: "wecom", target: "WECOM_NOTIFY_CHATID" }`；全仓库检索 `WECOM_NOTIFY_CHATID` 仅命中文档（README.md、AGENTS.md、docs/INSTALL.md、docs/brd/policy.json、docs/system/indexes/config_index.json），`src/`、`tools/`、`scripts/` 无一处代码引用——notify 段是死配置。
- E2 采集链路无外发动作：systemd 用户单元 `minipibot-reflect.timer`（OnCalendar 17:30、Persistent=true）触发 `minipibot-reflect.service`（ExecStart=/bin/bash …/scripts/reflect-digest.sh）；脚本全文（1–113 行）只做只读采集并写 `docs/brd/_digest/<date>.md`，无任何网络/推送调用。timer 单元当日由 03:30 调整为 17:30（`~/.config/systemd/user/minipibot-reflect.timer.bak-20261217194126`）。
- E3 当日闭环在「提炼→成文」步断链：19:03–19:41 会话推进首次反思（修采集脚本 → 19:21:03 digest 落盘 → 19:22 尝试落本 BRD 草稿 → 19:39 检查并调整 timer）；20:07 守护进程被强停（`~/.minipibot/diagnostics/events.jsonl` 12:07:20Z unclean-exit：daemonStop 90s 未退出强杀）；20:08–20:10（UTC 12:08–12:10）运营者连发的消息（含明确发起的「反思」请求）连续 5 轮失败「工作区已有任务运行，请稍后重试」，「反思」请求落入 `failure-queue.jsonl` 后无人处理。
- E4 草稿落盘被审批顶替：当日会话生成的写入脚本（`F=docs/brd/BRD-20261217-reflect-notify.md; cat > "$F" <<'EOF' …`）在审批队列中被后续消息 superseded（`minipibot.log` 2026-12-17T11:22:36Z `[approval] superseded pending`），文件至今不存在——本稿即该断点的补落。
- E5 推送能力在守护进程内已存在、但与本链路无连接：AGENTS.md 记载主动推送 `sendMessage(chatid, markdown)`，本机定时任务结果已推 `WECOM_NOTIFY_CHATID`（AGENTS.md「本机定时任务」行；接口在 `src/channel/wecom.ts`）。但本机 `~/.minipibot/.env` 未配置 `WECOM_NOTIFY_CHATID`（现有键仅 MINIPIBOT_CODING_CLAUDE_BIN、MINIPIBOT_LOG_LEVEL）；WeCom 凭据在 `~/.minipibot/channels.json`（botId/secret 键名，值不入本文档）；守护进程本地控制通道（`src/ops/control-channel.ts`）目前仅支持 shutdown 指令，无推送入口。
- E6 账本缺失：`~/.minipibot/evolution.jsonl` 不存在（当日 digest §2「账本不存在」），而 `docs/brd/README.md` 承诺「所有 BRD 事件的触发与结果也写入 evolution.jsonl」。
- E7 文档引用悬空：`docs/brd/README.md` 第 38 行要求改频率后「重装 timer（scripts/install-reflect-timer.sh）」，该脚本在仓库中不存在（scripts/ 目录无此文件，timer 单元系手工安装）。

## 2. 问题陈述

反思闭环断在采集与提炼之间：digest 静默落盘、运营者零感知，「成文→批准」两步完全依赖运营者记得主动来问；一旦当日错过、或像 2026-12-17 一样被工作区锁与审批顶替挡住（E3/E4），闭环整天停摆且无任何补救提示。不解决的后果：BRD 闭环退化为不定期的手动流程，`policy.json` notify 段恒为死配置（E1）。

## 3. 目标与验收标准

- G1 digest 生成即通知：采集完成后，运营者在 `policy.json` notify 段配置的目标收到一条推送，含 digest 路径与当日关键信号（top 错误、在途 BRD 数），提示可发起反思。
  - 验收：手动执行通知步骤后目标端收到消息（人工确认）；timer 全链路 `journalctl --user -u minipibot-reflect.service` 可见通知成功/失败记录；推送失败时非零退出码 + 可诊断日志。
- G2 不新增常驻面、不动安全语义：不新增常驻进程/扩展；不触碰审批/白名单/硬拒语义；service 维持 oneshot；`npm run build` / `npm test` 结果不因本变更变化。
  - 验收：diff 范围仅 scripts/ 与 docs/（若问题 1 选 B 则另计并重新评估）；构建/测试与基线一致。
- G3 notify 段成为唯一配置源：通知目标与开关由 `policy.json` notify 段驱动，不硬编码；未配置目标时行为明确（跳过+日志明示或失败，按问题 5 答复定）。
  - 验收：修改 notify 段后行为随之改变；`docs/brd/README.md` 同步更新（含 E7 的安装脚本引用修正）。

## 4. 范围

**涉及**：`scripts/`（reflect-digest.sh 串联或新增 reflect-notify.sh、补 install-reflect-timer.sh）、`~/.config/systemd/user/minipibot-reflect.service`、`docs/brd/policy.json`、`docs/brd/README.md`
**不涉及**：自动提炼（LLM 反思仍在会话内进行）、审批链/白名单/硬拒语义、模型路由、迁移到 cronjob 体系、turn 失败重试机制（E3 的失败队列问题另立 BRD）

## 5. 约束

- 装配不变量：不新增常驻扩展；方案 A 为一次性 oneshot 脚本，零常驻内存代价
- 安全边界：不得改动审批/白名单/硬拒语义；凭据只从 stateDir（channels.json/.env）在内存中读取，绝不写入脚本、文档、digest 或推送内容；推送内容仅含 digest 摘要与仓库内路径，不含账号/凭据/内网地址
- 兼容：Node >=22.19、erasable 语法（若涉及 TS）；bash 脚本维持 POSIX 兼容现状

## 6. 待运营者回答的问题

> 这些问题的答案会直接影响实现，**批准前请逐条回复**。

1. 通路选型：A）timer 直推——独立脚本读 stateDir 凭据调 WeCom API，与守护进程解耦、改动最小；B）守护进程内推送——扩展 control-channel 或复用定时任务推送通路，触碰 `src/`，需重新评估装配与安全不变量；C）暂不推送，仅本地告警。倾向 A。
2. 目标与凭据：推送目标沿用 `WECOM_NOTIFY_CHATID`（需在本机 .env 补配实际 chatid/userid），还是在 `policy.json` 显式配置？凭据来源用 channels.json 的 botId/secret 还是 .env？凭据不入库不入文档——确认接受？
3. 推送内容：仅一行「digest 已生成 + 路径」，还是附当日 top 错误与在途 BRD 概览（约多 10 行 Markdown）？
4. 失败语义：推送失败重试几次（间隔多少）？每日 17:30 推送无需静默时段，确认？
5. 未配置目标时的行为：跳过并在日志明示（fail-open 可见），还是非零失败（fail-closed）？
6. E6/E7 两个小缺口（evolution.jsonl 账本不存在、install-reflect-timer.sh 缺失）是否并入本 BRD 一并补齐，还是各自另立？

## 7. 方案倾向（可选）

方案 A 草案（非强制，供 claude 参考）：

- 新增 `scripts/reflect-notify.sh`：读 `docs/brd/policy.json` notify 段 → 从 `$MINIPIBOT_STATE_DIR`（默认 ~/.minipibot）取 WeCom 凭据与推送目标 → 先取 token 再发 Markdown（curl，凭据仅内存拼接，不出现在 argv）→ 成功/失败写 stderr 与退出码。挂接方式二选一：reflect-digest.sh 末尾串联，或 service 单元 ExecStartPost。
- 推送文案：标题「反思采集完成 <日期>」+ digest 路径 + top 错误 ≤3 条 + 在途 BRD 数 + 提示「回复“反思”开始提炼」。
- B 需给 control-channel 增加推送指令并复用 wecom transport，引入新进程间协议，改动面大；C 不满足 G1。

## 8. 实现记录

（批准后由 claude / 验收者填写：改了哪些文件、测试结果、遗留项）

## 9. 验收结论

（由 bot 回写：`done` 需列出 `npm run build` 与 `npm test` 结果）
