# 测试协作

可从 [接口与错误语义](../system/03_API_INTERFACE.md) 找到企微、终端和工具的入口，从 [配置管理](../system/05_CONFIG_MANAGEMENT.md) 查看环境与权限差异。

`npm test` 运行仓库测试。会话装配用例使用本地 SDK，企微通道单元用例使用 fake transport。实机企微验证需要记录客户端动作、服务版本和收到的回执。 [会话装配测试](../../test/e2e.test.ts) · [企微通道测试](../../test/channel/wecom.test.ts)

后续长期测试用例可放在本目录的 `testcases/`。
