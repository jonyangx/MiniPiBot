# 测试协作

可从 [接口与错误语义](../system/03_API_INTERFACE.md) 找到企微、终端和工具的入口，从 [配置管理](../system/05_CONFIG_MANAGEMENT.md) 查看环境与权限差异。

`npm test` 运行仓库测试。`npm run test:e2e` 单独运行 `test/e2e*.test.ts`，其中 A2A 用例需要本地回环监听。实机企微验证需要记录客户端动作、服务版本和收到的回执。 [会话装配测试](../../test/e2e.test.ts) · [企微通道测试](../../test/channel/wecom.test.ts)

`npm run test:mutation` 运行会话生命周期的定向变异集。CI 在 Ubuntu / Node 24 执行一次。 [用例设计与变异映射](testcases/session-lifecycle.md)
