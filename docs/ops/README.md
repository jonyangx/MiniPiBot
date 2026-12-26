# 运维协作

安装、凭据准备与服务启动以 [部署手册](../INSTALL.md) 为准。排查时可用 `minipibot status` 查看进程状态，用 `minipibot doctor` 检查配置和环境。 [CLI 入口](../../src/cli/cli.ts) · [体检实现](../../src/ops/doctor.ts)

故障域、恢复路径和配置生效时机见 [系统概览](../system/01_SYSTEM_OVERVIEW.md) 与 [配置管理](../system/05_CONFIG_MANAGEMENT.md)。实际故障记录可在本目录保存时间线、受影响的交互、日志位置和恢复验证结果。

## 健康监控与状态恢复

管理员单聊发送 `/health` 查看进程内存、事件循环利用率、巡检延迟、磁盘余量和会话数。服务每分钟采样，按小时聚合到 `health.json`，最多保留 168 个小时。峰值来自采样点，短时突增可能漏采。磁盘余量首次低于 200 MiB 时写入告警，恢复后再次下降会重新告警。

停服后使用独立存储介质保存备份。省略 `--dir` 时使用状态目录下的 `backups/`。备份目录含私人数据，访问权限应限于本人。

```bash
minipibot backup create --dir /mnt/backup
minipibot backup list --dir /mnt/backup
minipibot backup verify ID --dir /mnt/backup
minipibot backup restore ID --dir /mnt/backup --dry-run
minipibot backup restore ID --dir /mnt/backup --to /mnt/recovery/new-state --yes
```

将 `ID` 替换为列表给出的编号。恢复目标的父目录须存在，目标本身须为新路径。省略 `--yes` 时只预演。校验逐文件比对 SHA-256 并检查配置兼容性，恢复完成后检查配置中的绝对路径、工作流和技能授权，再按部署手册准备凭据、安装运行时并用新状态目录运行 doctor。

默认保存配置、配对、定时任务、工作流、订阅、任务摘要、记忆、技能与固化记录、项目配置和编码经验。添加 `--sessions` 可保存会话。添加 `--include-credentials` 可另行加密保存状态目录内的 `models.json` 和 `.pi/auth.json`，创建、验证和恢复时均需提供环境变量 `MINIPIBOT_BACKUP_PASSPHRASE`。其余数据以原格式保存。另行保管 `.env` 和外部模型文件。临时文件、日志、运行时、隐藏文件和符号链接不纳入备份。
