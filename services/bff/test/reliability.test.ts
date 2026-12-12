import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { type TestContext } from "node:test";
import type { Command, ConnectorEvent } from "@hermes-mobile/protocol";
import Fastify from "fastify";
import pg from "pg";
import { frameFailure } from "../src/diagnostics.js";
import { compactMessageReceipts } from "../src/compact-events.js";
import { applyEvent } from "../src/ingress.js";
import { migratePush } from "../src/push.js";
import { registerReceivedAttachments } from "../src/received-attachments.js";
import { registerReadinessRoutes } from "../src/routes/health.js";
import { openStore, type Store } from "../src/store.js";
import { WatchReplay, watchRoutes } from "../src/watch-replay.js";

const databaseUrl = process.env.TEST_DATABASE_URL;
const postgres = { skip: !databaseUrl, timeout: 15_000 };
async function isolated(t: TestContext) {
  const database = new pg.Pool({ connectionString: databaseUrl });
  const schema = `reliability_${randomUUID().replaceAll("-", "")}`;
  await database.query(`CREATE SCHEMA ${schema}`);
  const url = new URL(databaseUrl!);
  url.searchParams.set("options", `-c search_path=${schema}`);
  const store = openStore(url.href);
  t.after(async () => {
    await store.close();
    await database.query(`DROP SCHEMA ${schema} CASCADE`);
    await database.end();
  });
  await store.migrate();
  return store;
}

test("消息回执按规范摘要判重，升级保留旧帧，显式转换只裁剪已结束的消息事件", postgres, async (t) => {
  const store = await isolated(t);
  const topic = randomUUID();
  const refs = new Set(["work"]);
  const sessions = new Map([[topic, "test-session"]]);
  await store.query("INSERT INTO topics (id, profile_ref, title, status, session_id) VALUES ($1,'work','回放','ready','test-session')", [topic]);
  const apply = (frame: ConnectorEvent) => store.transaction(db => applyEvent(db, frame, refs, sessions));
  const message_id = randomUUID();
  const frames = Array.from({ length: 100 }, (_, i) => ({
    type: "message" as const, event_id: randomUUID(), topic_id: topic, message_id, text: "a".repeat((i + 1) * 100),
    status: i < 99 ? "streaming" as const : "final" as const,
    reply_status: { warning: "上下文偏长", progress: "处理中" },
  }));
  for (const frame of frames) await apply(frame);
  const { rows: [sizes] } = await store.query(`SELECT count(*)::int AS count, sum(octet_length(payload::text))::int AS bytes,
    bool_and(payload ? 'message_sha256' AND NOT payload ? 'text') AS digested FROM connector_ingest`);
  assert.equal(sizes.count, 100);
  assert.equal(sizes.digested, true);
  assert.ok(sizes.bytes < 10_000);
  const first = frames[0];
  const reordered = { ...first, reply_status: { progress: "处理中", warning: "上下文偏长" } };
  assert.equal(await apply(reordered), false);
  await assert.rejects(apply({ ...first, text: "a" }), { code: "IDEMPOTENCY_CONFLICT" });
  await assert.rejects(apply({ ...first, reply_status: { progress: "新进度" } }), { code: "IDEMPOTENCY_CONFLICT" });
  const old = { ...first, event_id: randomUUID() };
  const active = { ...old, event_id: randomUUID(), message_id: randomUUID() };
  const control = { type: "control", topic_id: topic, event_id: randomUUID(), control_id: randomUUID(), submission_id: randomUUID() };
  await store.query("INSERT INTO connector_ingest (kind, id, payload) VALUES ('event',$1,$2),('event',$3,$4)",
    [old.event_id, old, control.event_id, control]);
  await store.query("INSERT INTO connector_ingest (kind, id, payload) VALUES ('event',$1,$2)", [active.event_id, active]);
  await store.query("INSERT INTO messages (id, topic_id, data) VALUES ($1,$2,$3)",
    [active.message_id, topic, { role: "assistant", status: "streaming" }]);
  await apply(old);
  await store.migrate();
  await store.migrate();
  assert.equal(await apply(old), false);
  const read = async (id: string) => (await store.query("SELECT payload FROM connector_ingest WHERE id = $1", [id])).rows[0].payload;
  const preview = await compactMessageReceipts(store);
  assert.equal(preview.applied, false);
  assert.equal(preview.count, 1);
  assert.ok(preview.original_bytes > old.text.length);
  assert.deepEqual(await read(old.event_id), old);
  await assert.rejects(compactMessageReceipts(store, true, -1));
  assert.deepEqual(await compactMessageReceipts(store, true), { ...preview, applied: true });
  assert.equal((await compactMessageReceipts(store, true)).count, 0);
  assert.equal(await apply(old), false);
  await assert.rejects(apply({ ...old, status: "final" }), { code: "IDEMPOTENCY_CONFLICT" });
  assert.deepEqual(await read(control.event_id), control);
  assert.deepEqual(await read(active.event_id), active);
  assert.ok((await read(old.event_id)).message_sha256);
  const { rows: [message] } = await store.query("SELECT data FROM messages WHERE id = $1", [message_id]);
  assert.equal(message.data.text.length, 10_000);
  assert.equal(message.data.status, "final");
  assert.equal(message.data.reply_status.progress, undefined);
});

test("历史只读快照在并发发送和切换会话时保持一致，写入无需等待", postgres, async (t) => {
  const store = await isolated(t);
  const topic = randomUUID();
  await store.query("INSERT INTO topics (id, profile_ref, title, status, session_id) VALUES ($1,'work','历史','ready','old')", [topic]);
  await store.snapshot(async reader => {
    const route = "SELECT session_id FROM topics WHERE id = $1";
    assert.equal((await reader.query(route, [topic])).rows[0].session_id, "old");
    await store.transaction(async writer => {
      // 若快照仍持有全局锁，这里将无法立刻取得同一把事务锁。
      await writer.query("INSERT INTO messages(id, topic_id, data) VALUES ($1,$2,$3)", [randomUUID(), topic, { text: "继续" }]);
      await writer.query("UPDATE topics SET session_id = 'new' WHERE id = $1", [topic]);
    });
    assert.equal((await reader.query(route, [topic])).rows[0].session_id, "old");
    assert.equal((await reader.query("SELECT id FROM messages")).rowCount, 0);
  });
  await assert.rejects(store.snapshot(db => db.query("UPDATE topics SET title = '拒绝写入'")), { code: "25006" });
  assert.equal((await store.query("SELECT session_id FROM topics")).rows[0].session_id, "new");
  assert.equal((await store.query("SELECT id FROM messages")).rowCount, 1);
});

test("归档中的在途任务、待审批和当前话题优先恢复，健康检查区分在线状态和积压", postgres, async (t) => {
  const store = await isolated(t);
  await migratePush(store);
  const [active, prompt, current, regular, archived, hidden] = Array.from({ length: 6 }, () => randomUUID());
  for (const id of [active, prompt, current, regular, archived, hidden]) {
    await store.query("INSERT INTO topics (id, profile_ref, title, status, session_id, archived) VALUES ($1,$2,'测试','ready',$3,$4)",
      [id, id === hidden ? "other" : "work", id, id !== regular]);
  }
  const user = randomUUID();
  const submission = randomUUID();
  await store.query("INSERT INTO messages(id, topic_id, data) VALUES ($1,$2,'{}')", [user, active]);
  await store.query("INSERT INTO submissions(id, topic_id, message_id, data) VALUES ($1,$2,$3,$4)",
    [submission, active, user, { status: "streaming" }]);
  await store.query("INSERT INTO controls(id, topic_id, data) VALUES ($1,$2,$3)", [randomUUID(), prompt, { status: "pending" }]);
  const routes = await watchRoutes(store, new Set(["work"]), current);
  assert.deepEqual(new Set(routes.slice(0, 2).map(row => row.id)), new Set([active, prompt]));
  assert.deepEqual(routes.slice(2).map(row => row.id), [current, regular, archived]);
  await store.query(`INSERT INTO commands (id,topic_id,payload,receipt,created_at)
    VALUES ($1,$2,'{}','{}',now() - interval '2 minutes')`, [randomUUID(), regular]);
  const device = randomUUID();
  const inbox = randomUUID();
  await store.query("INSERT INTO devices (id, token_hash, name) VALUES ($1,'abc','测试')", [device]);
  await store.query("INSERT INTO push_devices(device_id,token) VALUES ($1,'test')", [device]);
  await store.query("INSERT INTO inbox(id, profile_ref, data) VALUES ($1,'work','{}')", [inbox]);
  await store.query("INSERT INTO push_outbox(inbox_id, device_id) VALUES ($1,$2)", [inbox, device]);
  await store.query("INSERT INTO push_turn_outbox(submission_id, device_id) VALUES ($1,$2)", [submission, device]);
  const app = Fastify();
  t.after(() => app.close());
  let authenticated = 0;
  registerReadinessRoutes(app, store, { online: () => false, heartbeatAge: () => null },
    async () => { authenticated++; return device; });
  assert.deepEqual((await app.inject("/ready")).json(), { status: "ready" });
  assert.equal(authenticated, 0);
  const { data } = (await app.inject("/mobile/v1/health")).json();
  assert.equal(authenticated, 1);
  assert.equal(data.connector_online, false);
  assert.equal(data.database, "ok");
  assert.equal(data.pending_commands, 1);
  assert.ok(data.oldest_command_age_ms >= 120_000);
  assert.equal(data.pending_pushes, 2);
});

test("数据库未就绪返回 503，连接器失败日志不包含正文和数据库详情", async (t) => {
  const error = Object.assign(new Error("private-body"), { code: "42725", detail: "private-token" });
  const app = Fastify();
  t.after(() => app.close());
  registerReadinessRoutes(app, { query: async () => { throw error; } } as unknown as Store,
    { online: () => true, heartbeatAge: () => 100 }, async () => "device");
  const response = await app.inject("/ready");
  assert.equal(response.statusCode, 503);
  assert.deepEqual(response.json(), { status: "unavailable" });
  const health = await app.inject("/mobile/v1/health");
  assert.equal(health.statusCode, 503);
  assert.deepEqual(health.json().data, { database: "unavailable", connector_online: true,
    heartbeat_age_ms: 100, pending_commands: null, oldest_command_age_ms: null, pending_pushes: null });
  const frame = { type: "message", event_id: randomUUID(), topic_id: randomUUID(), message_id: randomUUID(),
    status: "final", text: "private-body" } as const;
  const log = frameFailure(error, frame);
  assert.equal(log.sqlstate, "42725");
  assert.equal(log.event_type, "message");
  assert.equal(log.event_id, frame.event_id);
  assert.equal(log.topic_id, frame.topic_id);
  assert.ok(!JSON.stringify(log).includes("private"));
});

test("订阅回执控制并发，新打开的话题可提前恢复，路由更新不会被旧记录覆盖", () => {
  const frames: Command[] = [];
  const sessions = new Map<string, string>();
  const watches = new WatchReplay(true, frame => { frames.push(frame); return true; }, sessions, () => {});
  const routes = Array.from({ length: 1_000 }, () => ({ id: randomUUID(), profile_ref: "work", session_id: randomUUID() }));
  watches.start(routes);
  assert.equal(frames.length, 32);
  const target = routes.at(-1)!;
  watches.prioritize(target.id);
  sessions.set(target.id, "changed");
  for (let i = 0; i < routes.length; i++) {
    assert.ok(watches.complete(frames[i].command_id));
    assert.ok(frames.length - i - 1 <= 32);
  }
  assert.equal(frames[32].topic_id, target.id);
  assert.equal(frames[32].session_id, "changed");
  assert.equal(new Set(frames.map(frame => frame.topic_id)).size, 1_000);
  assert.equal(watches.complete(frames[0].command_id), false);
  watches.close();
});

test("8 MiB 附件的 HEAD 和 416 不返回文件字节，Range 只从数据库读取指定内容", postgres, async (t) => {
  const store = await isolated(t);
  const id = randomUUID();
  const size = 8 * 1024 * 1024;
  const metadata = { attachment_id: id, mime: "application/octet-stream", size, name: "测试.bin" };
  await store.query(`INSERT INTO received_attachments(id,profile_ref,metadata,content,sha256)
    VALUES ($1,'work',$2,repeat('a',$3)::bytea,'test')`, [id, metadata, size]);
  await store.query("INSERT INTO inbox(id,profile_ref,data) VALUES ($1,'work',$2)", [randomUUID(), { attachments: [metadata] }]);
  const bytes: number[] = [];
  const measured = {
    ...store,
    async query(sql: string, args: unknown[]) {
      const result = await store.query(sql, args);
      bytes.push(result.rows[0]?.content?.length ?? 0);
      return result;
    },
  } as Store;
  const app = Fastify();
  t.after(() => app.close());
  const refs = new Set(["work"]);
  registerReceivedAttachments(app, measured, refs, { connectorToken: "connector" }, async () => "dummy");
  const url = `/mobile/v1/attachments/${id}`;
  const read = (range: string) => app.inject({ url, headers: { range } });
  const head = await app.inject({ method: "HEAD", url, headers: { range: "bytes=9-15" } });
  assert.equal(head.statusCode, 200);
  assert.equal(Number(head.headers["content-length"]), size);
  assert.equal((await read("bytes=65536-131071")).statusCode, 206);
  assert.equal((await read("bytes=-100")).headers["content-range"], `bytes ${size - 100}-${size - 1}/${size}`);
  assert.equal((await read(`bytes=${size}-`)).statusCode, 416);
  assert.equal((await read("bytes=0-9007199254740992")).statusCode, 416);
  assert.equal((await app.inject({ url, headers: { range: "bytes=0-5", "if-range": '"old"' } })).statusCode, 200);
  refs.clear();
  assert.equal((await read("bytes=0-4")).statusCode, 404);
  assert.equal((await app.inject({ method: "HEAD", url })).statusCode, 404);
  assert.deepEqual(bytes, [0, 65_536, 100, 0, 0, size, 0, 0]);
});
