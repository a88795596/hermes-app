import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { on, once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import websocket from "@fastify/websocket";
import Fastify from "fastify";
import WebSocket from "ws";
import { connectorTurn } from "../../../tests/connector-replay.mjs";
import { registerBridge } from "../src/bridge.js";
import { submit } from "../src/mutations.js";
import { migratePush, startPushWorker } from "../src/push.js";
import { openStore } from "../src/store.js";

const url = process.env.TEST_DATABASE_URL;
test("Connector 在命令结果和终态各丢一次 ACK，重启重放后消息唯一、进度结束且只推送一次", {
  skip: !url, timeout: 15_000,
}, async (t) => {
  const root = openStore(url!);
  const schema = "replay_" + randomUUID().replaceAll("-", "");
  await root.query(`CREATE SCHEMA ${schema}`);
  const connection = new URL(url!);
  connection.searchParams.set("options", `-c search_path=${schema}`);
  const store = openStore(connection.href);
  const dir = await mkdtemp(join(tmpdir(), "hermes-replay-"));
  const app = Fastify();
  const refs = new Set(["default"]);
  app.register(websocket);
  app.register(async (api) => { registerBridge(api, store, refs, "test-secret", () => {}); });
  t.after(async () => {
    await app.close();
    await store.close();
    await root.query(`DROP SCHEMA ${schema} CASCADE`);
    await root.close();
    await rm(dir, { recursive: true });
  });
  await store.migrate();
  await migratePush(store);
  const topic = randomUUID(), submission = randomUUID(), device = randomUUID();
  await store.query("INSERT INTO topics(id, profile_ref, title, status, session_id) VALUES ($1,'default','报告','ready','session')", [topic]);
  await store.query("INSERT INTO devices(id, token_hash, name) VALUES ($1,'hash','设备')", [device]);
  await store.query("INSERT INTO push_devices(device_id, token) VALUES ($1, 'ExpoPushToken[test]')", [device]);
  const send = () => store.transaction((db) => submit(db, refs, topic, submission, "生成报告", [], false));
  const original = await send();
  const origin = await app.listen({ host: "127.0.0.1", port: 0 });
  const turn = connectorTurn(join(dir, "queue.sqlite3"), topic, submission);
  const pushes: unknown[] = [];
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    pushes.push(...JSON.parse(String(init.body)));
    return Response.json({ data: [{ status: "ok" }] });
  });
  t.mock.timers.enable({ apis: ["setInterval"] });
  async function flush() {
    const stop = startPushWorker(store, app.log);
    t.mock.timers.tick(3_000);
    await stop();
  }

  async function replay(drop?: string) {
    const socket = new WebSocket(origin.replace(/^http/, "ws") + "/internal/connector/v1/events",
      { headers: { authorization: "Bearer test-secret", "x-hermes-mobile-watch-receipts": "1" } });
    const frames = on(socket, "message", { signal: t.signal, close: ["close"] });
    const next = async () => {
      const frame = await frames.next();
      assert.ok(!frame.done, "收到预期帧前连接已关闭");
      return JSON.parse(frame.value[0].toString());
    };
    try {
      const watch = await next();
      assert.equal(watch.kind, "watch");
      socket.send(JSON.stringify({ type: "command_result", command_id: watch.command_id, status: "ok" }));
      if (drop === submission) assert.equal((await next()).command_id, submission);
      const [peer] = app.websocketServer.clients;
      const interrupted = await turn.replay(async (id, body) => {
        if (id === drop) {
          // 在 BFF 事务已提交、回执即将写入连接时断线。
          const closed = once(socket, "close", { signal: t.signal });
          t.mock.method(peer, "send", (raw: string) => {
            assert.deepEqual(JSON.parse(raw), { type: "ack", id });
            peer.terminate();
          });
          socket.send(JSON.stringify(body));
          await closed;
          return false;
        }
        socket.send(JSON.stringify(body));
        assert.deepEqual(await next(), { type: "ack", id });
        return true;
      });
      assert.equal(interrupted, drop);
    } finally {
      socket.terminate();
    }
  }

  await replay(submission);
  assert.deepEqual(await send(), original);
  await replay(turn.terminal);
  await flush();
  assert.equal(pushes.length, 1);
  await replay();
  await flush();
  assert.equal(pushes.length, 1);
  const { rows } = await store.query("SELECT data FROM messages ORDER BY position");
  assert.equal(rows.length, 2);
  assert.equal(rows[0].data.status, "final");
  assert.deepEqual(rows[1].data, { role: "assistant", message_id: turn.replyId, status: "final",
    text: "报告已完成", submission_id: submission });
  assert.equal((await store.query("SELECT * FROM connector_ingest")).rowCount, 3);
  assert.equal((await store.query("SELECT * FROM push_turn_outbox")).rowCount, 0);
});
