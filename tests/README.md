# 跨项目测试

此目录用于存放规格书中的跨项目契约测试、集成测试、故障注入测试和对应验收证据。单个服务的测试随该服务存放。

[断线重放夹具](connector-replay.mts) 每次重连都重新打开 Connector 的 SQLite 队列。[BFF 集成测试](../services/bff/test/connector-replay.test.ts) 在实际 WebSocket 上截断两次 ACK，用 PostgreSQL 验证提交和事件重放。推送请求由本地替身接收。

运行 [发布检查](../docs/operations.md) 可自动创建并回收测试数据库。已有独立测试库时，设置 `TEST_DATABASE_URL` 后运行 `pnpm --filter @hermes-mobile/bff exec tsx --test test/connector-replay.test.ts`。
