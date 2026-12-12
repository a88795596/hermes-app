import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import type { Message } from "@hermes-mobile/protocol";
import pg, { type PoolClient } from "pg";
import { connectorFrame } from "../src/connector-frame.js";
import { applyEvent } from "../src/ingress.js";
import { migratePush } from "../src/push.js";
import { openStore } from "../src/store.js";

test("最终回复兼容旧消息帧并保留已收到的回复过程", async () => {
  const topicId = randomUUID();
  const messageId = randomUUID();
  const sessionId = "hermes-session";
  let stored: Message | undefined;
  const db = {
    async query(sql: string, args: unknown[]) {
      if (sql.startsWith("SELECT * FROM topics")) {
        return { rows: [{ id: topicId, profile_ref: "default", status: "ready", session_id: sessionId }] };
      }
      if (sql.startsWith("INSERT INTO connector_ingest")) return { rowCount: 1 };
      if (sql.startsWith("SELECT topic_id, data FROM messages")) {
        return { rows: stored ? [{ topic_id: topicId, data: stored }] : [] };
      }
      if (sql.startsWith("INSERT INTO messages")) {
        stored = args[2] as Message;
        return { rowCount: 1 };
      }
      if (sql.startsWith("UPDATE topics SET updated_at")) return { rowCount: 1 };
      throw new Error(`未预期的查询：${sql}`);
    },
  } as unknown as PoolClient;
  const process = [{ kind: "reasoning", text: "先核对信息。" }];
  async function ingest(fields: Record<string, unknown>) {
    const frame = connectorFrame({ type: "message", topic_id: topicId, event_id: randomUUID(),
      message_id: messageId, ...fields });
    assert.equal(frame.type, "message");
    await applyEvent(db, frame, new Set(["default"]), new Map([[topicId, sessionId]]));
  }

  const warning = "上下文压缩暂不可用。";
  await ingest({ text: "", status: "streaming", process, reply_status: { warning, progress: "第 6 轮迭代" } });
  assert.deepEqual(stored?.reply_status, { warning, progress: "第 6 轮迭代" });
  await ingest({ text: "最终答案", status: "final" });
  await ingest({ text: "迟到的增量", status: "streaming", reply_status: { progress: "第 7 轮迭代" } });
  assert.deepEqual(stored, { role: "assistant", message_id: messageId, text: "最终答案", status: "final", process,
    reply_status: { warning } });
});

test("拒绝包含工具原始参数的过程帧", () => {
  assert.throws(() => connectorFrame({
    type: "message", topic_id: randomUUID(), event_id: randomUUID(), message_id: randomUUID(),
    text: "", status: "streaming", process: [{ kind: "tool", id: "call-1", name: "terminal", status: "running", args: {} }],
  }), { statusCode: 422 });
});

test("提交进入终态失败时，同步结束关联的流式助手消息并清除进度提示", async () => {
  const topicId = randomUUID();
  const submissionId = randomUUID();
  const userMessageId = randomUUID();
  const assistantMessageId = randomUUID();
  const sessionId = "hermes-session";
  let submissionStatus: Message["status"] = "streaming";
  let userMessage: Message = { message_id: userMessageId, role: "user", text: "你好", status: "streaming", submission_id: submissionId };
  let assistantMessage: Message = {
    message_id: assistantMessageId, role: "assistant", text: "", status: "streaming", submission_id: submissionId,
    reply_status: { warning: "上下文偏长", progress: "Hermes 正在回复… · 第 1 轮迭代" },
  };
  let finalizedAssistantQuery = 0;
  const db = {
    async query(sql: string, args: unknown[]) {
      if (sql.startsWith("SELECT * FROM topics")) {
        return { rows: [{ id: topicId, profile_ref: "default", status: "ready", session_id: sessionId }] };
      }
      if (sql.startsWith("INSERT INTO connector_ingest")) return { rowCount: 1 };
      if (sql.startsWith("SELECT message_id, data FROM submissions")) {
        return { rows: [{ message_id: userMessageId, data: { status: submissionStatus } }] };
      }
      if (sql.startsWith("UPDATE submissions SET data")) {
        submissionStatus = (args[1] as { status: Message["status"] }).status;
        return { rowCount: 1 };
      }
      if (sql.startsWith("UPDATE messages SET data = (data -")) {
        const patch = args[1] as Partial<Message>;
        userMessage = { ...userMessage, ...patch };
        return { rowCount: 1 };
      }
      if (sql.includes("data->>'role' = 'assistant'") && sql.includes("data->>'status' = 'streaming'")) {
        finalizedAssistantQuery += 1;
        const { progress: _progress, ...rest } = assistantMessage.reply_status ?? {};
        assistantMessage = {
          ...assistantMessage, status: "final",
          ...(Object.keys(rest).length ? { reply_status: rest } : { reply_status: undefined }),
        };
        return { rowCount: 1 };
      }
      if (sql.startsWith("UPDATE topics SET updated_at")) return { rowCount: 1 };
      throw new Error(`未预期的查询：${sql}`);
    },
  } as unknown as PoolClient;

  const frame = connectorFrame({
    type: "submission", topic_id: topicId, event_id: randomUUID(),
    submission_id: submissionId, status: "failed", error: "网络连接失败",
  });
  assert.equal(frame.type, "submission");
  await applyEvent(db, frame, new Set(["default"]), new Map([[topicId, sessionId]]));
  assert.equal(submissionStatus, "failed");
  assert.equal(userMessage.status, "failed");
  assert.equal(userMessage.error, "网络连接失败");
  assert.equal(finalizedAssistantQuery, 1);
  assert.equal(assistantMessage.status, "final");
  assert.deepEqual(assistantMessage.reply_status, { warning: "上下文偏长" });
});

const databaseUrl = process.env.TEST_DATABASE_URL;

test("PostgreSQL 提交结束时清除流式回复进度、保留警告并移除空状态", {
  skip: !databaseUrl, timeout: 10_000,
}, async () => {
  const schema = `message_process_${randomUUID().replaceAll("-", "")}`;
  const database = new pg.Pool({ connectionString: databaseUrl });
  await database.query(`CREATE SCHEMA ${schema}`);
  const url = new URL(databaseUrl!);
  url.searchParams.set("options", `-c search_path=${schema}`);
  const store = openStore(url.href);
  try {
    await store.migrate();
    await migratePush(store);
    const topicId = randomUUID();
    const refs = new Set(["default"]);
    const sessions = new Map([[topicId, "test-session"]]);
    await store.query("INSERT INTO topics (id, profile_ref, title, status, session_id) VALUES ($1, 'default', '进度', 'ready', 'test-session')", [topicId]);
    for (const status of ["final", "failed", "cancelled"] as const) {
      const submissionId = randomUUID();
      const userId = randomUUID();
      await store.query("INSERT INTO messages (id, topic_id, data) VALUES ($1, $2, $3)",
        [userId, topicId, { message_id: userId, role: "user", text: "你好", status: "streaming", submission_id: submissionId }]);
      await store.query("INSERT INTO submissions (id, topic_id, message_id, data) VALUES ($1, $2, $3, $4)",
        [submissionId, topicId, userId, { status: "streaming" }]);
      const replyId = randomUUID();
      const warning = status === "failed" ? "上下文偏长" : undefined;
      await store.transaction((db) => applyEvent(db, {
        type: "message", event_id: randomUUID(), topic_id: topicId, message_id: replyId,
        submission_id: submissionId, text: "回复", status: "streaming",
        reply_status: { progress: "正在回复", ...(warning && { warning }) },
      }, refs, sessions));
      await store.transaction((db) => applyEvent(db, {
        type: "submission", event_id: randomUUID(), topic_id: topicId, submission_id: submissionId, status,
      }, refs, sessions));
      const { rows } = await store.query<{ data: Message }>("SELECT data FROM messages WHERE id = $1", [replyId]);
      assert.equal(rows[0].data.status, "final");
      assert.deepEqual(rows[0].data.reply_status, warning ? { warning } : undefined);
      assert.equal((await store.query("SELECT data->>'status' AS status FROM messages WHERE id = $1", [userId])).rows[0].status, status);
    }
  } finally {
    await store.close();
    await database.query(`DROP SCHEMA ${schema} CASCADE`);
    await database.end();
  }
});
