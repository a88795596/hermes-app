import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import websocket from "@fastify/websocket";
import Fastify from "fastify";
import { profileId } from "../src/projections.js";
import { registerPersonalRoutes } from "../src/routes/personal.js";
import type { Store } from "../src/store.js";

const connectorToken = "test-connector";
const deviceToken = "d".repeat(43);
const manage = (profile: string, operation: string) => `/mobile/v1/profiles/${profileId(profile)}/manage/${operation}`;

async function setup() {
  const app = Fastify();
  await app.register(websocket, { preClose(done) {
    for (const socket of app.websocketServer.clients) socket.terminate();
    done();
  } });
  app.register(async (api) => registerPersonalRoutes(api, {
    // 数据库只用于查找设备和读取初始的空会话订阅列表。
    async query(sql: string, values: unknown[]) {
      if (sql.startsWith("SELECT id FROM devices")) return { rows: Buffer.isBuffer(values[0])
        && values[0].equals(createHash("sha256").update(deviceToken).digest()) ? [{ id: "paired-device" }] : [] };
      if (sql.includes("FROM topics") || sql.includes("FROM commands")) return { rows: [] };
      throw new Error(`收到未预期的 SQL（${sql}）`);
    },
  } as unknown as Store, { pairingToken: "test-pairing", connectorToken, profileRefs: ["default", "work"] }));
  await app.ready();
  const call = (url: string, payload: object = {}, token?: string) => app.inject({
    method: "POST", url, payload, headers: token ? { authorization: `Bearer ${token}` } : {},
  });
  const connect = (management: boolean, nous = false, agentUpdates = false) => app.injectWS("/internal/connector/v1/events", { headers: {
    authorization: `Bearer ${connectorToken}`, ...(management && { "x-hermes-mobile-management": "1" }),
    ...(nous && { "x-hermes-mobile-nous-login": "1" }),
    ...(agentUpdates && { "x-hermes-mobile-agent-update": "1" }),
  } });
  return { app, call, connect };
}

test("管理操作要求设备已配对且配置档案在允许范围内", async (t) => {
  const { app, call } = await setup();
  t.after(() => app.close());
  assert.equal((await call(manage("default", "cron.list"))).statusCode, 401);
  assert.equal((await call(manage("default", "cron.list"), {}, "x".repeat(43))).statusCode, 401);
  assert.equal((await call(manage("outside", "cron.list"), {}, deviceToken)).statusCode, 404);
  assert.equal((await call(manage("default", "cron.list"), {}, deviceToken)).statusCode, 503);
  assert.equal((await call(manage("default", "gateway.restart"), {}, deviceToken)).statusCode, 404);
});

test("主机升级只转给声明支持的连接器，并沿用配对和档案授权", async t => {
  const { app, call, connect } = await setup();
  t.after(() => app.close());
  const op = "agent.update.prepare";
  const old = await connect(true);
  t.after(() => old.terminate());
  assert.equal((await call(manage("work", op))).statusCode, 401);
  assert.equal((await call(manage("outside", op), {}, deviceToken)).statusCode, 404);
  assert.equal((await call(manage("work", op), {}, deviceToken)).statusCode, 503);
  old.terminate();
  await new Promise(resolve => old.once("close", resolve));
  const socket = await connect(true, false, true);
  t.after(() => socket.terminate());
  socket.once("message", raw => {
    const frame = JSON.parse(String(raw));
    assert.equal(frame.operation, op);
    assert.equal(frame.profile_ref, "work");
    socket.send(JSON.stringify({ type: "management_result", request_id: frame.request_id, ok: true, data: { message: "已是最新版本" } }));
  });
  assert.equal((await call(manage("work", op), {}, deviceToken)).json().data.message, "已是最新版本");
});

test("管理请求返回所选配置档案的实时结果", async (t) => {
  const { app, call, connect } = await setup();
  t.after(() => app.close());
  const socket = await connect(true);
  t.after(() => socket.terminate());
  socket.on("message", (raw) => {
    const frame = JSON.parse(String(raw));
    socket.send(JSON.stringify({ type: "management_result", request_id: frame.request_id,
      ok: true, data: { profile: frame.profile_ref, operation: frame.operation } }));
  });
  const result = await call(manage("work", "cron.list"), {}, deviceToken);
  assert.equal(result.statusCode, 200);
  assert.deepEqual(result.json().data, { profile: "work", operation: "cron.list" });
  assert.equal(result.headers["cache-control"], "no-store");
  assert.equal((await call(manage("work", "nous.start"), {}, deviceToken)).statusCode, 503);
  assert.equal((await call(manage("work", "cron.list"), { profile: "outside" }, deviceToken)).statusCode, 422);
});

test("设备码仅在配对设备、授权档案和新版管理通道之间即时转发", async (t) => {
  const { app, call, connect } = await setup();
  t.after(() => app.close());
  const socket = await connect(true, true);
  t.after(() => socket.terminate());
  const status = await app.inject({ url: "/mobile/v1/status", headers: { authorization: `Bearer ${deviceToken}` } });
  assert.equal(status.json().data.nous_login_supported, true);
  assert.equal((await call(manage("work", "nous.start"))).statusCode, 401);
  assert.equal((await call(manage("outside", "nous.start"), {}, deviceToken)).statusCode, 404);
  socket.once("message", (raw) => {
    const frame = JSON.parse(String(raw));
    assert.equal(frame.profile_ref, "work");
    assert.equal(frame.operation, "nous.start");
    socket.send(JSON.stringify({ type: "management_result", request_id: frame.request_id, ok: true, data: { code: "ABCD" } }));
  });
  const result = await call(manage("work", "nous.start"), {}, deviceToken);
  assert.equal(result.statusCode, 200);
  assert.equal(result.headers["cache-control"], "no-store");
  assert.deepEqual(result.json().data, { code: "ABCD" });
});

test("旧版连接器无需声明管理能力即可连接", async (t) => {
  const { app, call, connect } = await setup();
  const socket = await connect(false);
  t.after(async () => { socket.terminate(); await app.close(); });
  assert.equal((await call(manage("work", "cron.list"), {}, deviceToken)).statusCode, 503);
});

test("连接器断开后提示刷新以确认正在进行的修改", async (t) => {
  const { app, call, connect } = await setup();
  t.after(() => app.close());
  const socket = await connect(true);
  t.after(() => socket.terminate());
  socket.once("message", () => socket.terminate());
  const result = await call(manage("default", "cron.create"), { input: { schedule: "every 2h" } }, deviceToken);
  assert.equal(result.statusCode, 503);
  assert.match(result.json().error.message, /刷新/);
});
