# 测试协作

可从 [接口与错误语义](../system/03_API_INTERFACE.md) 找到企微、终端和工具的入口，从 [配置管理](../system/05_CONFIG_MANAGEMENT.md) 查看环境与权限差异。

`npm test` 运行仓库测试。`npm run test:e2e` 单独运行 `test/e2e*.test.ts`，其中 A2A 用例需要本地回环监听。实机企微验证需要记录客户端动作、服务版本和收到的回执。 [会话装配测试](../../test/e2e.test.ts) · [企微通道测试](../../test/channel/wecom.test.ts)

`npm run test:mutation` 运行会话生命周期的定向变异集。CI 在 Ubuntu / Node 24 执行一次。 [会话生命周期用例](session-lifecycle.md)

## 领域长期测试用例

长期 TC 契约（用例选择/义务对账）见 `.eases/<change-id>/flow-2-design/test-cases/test-selection.json`。

- [002-reversible-deletion（可逆删除/trash）](testcases/domains/002-reversible-deletion/) — 001-trash-capture（入桶判定/删除原语/undo 双窗/卡面标注/off 恒等）· 002-retention-governance（保留期/容量/容器注册/配置门）· 003-restore-observability（列表/恢复/清除守卫/统计/doctor 披露）
