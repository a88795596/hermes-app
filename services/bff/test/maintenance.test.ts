import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { storeAttachment } from "../src/attachments.js";
import { maintainAttachments } from "../src/maintenance.js";
import { openStore } from "../src/store.js";

const url = process.env.TEST_DATABASE_URL;
test("清理只释放有终止证据的过期附件，保留历史、待确认、来源不明和重新上传的附件", { skip: !url }, async (t) => {
  const root = openStore(url!);
  const schema = "storage_" + randomUUID().replaceAll("-", "");
  await root.query(`CREATE SCHEMA ${schema}`);
  const connection = new URL(url!);
  connection.searchParams.set("options", `-c search_path=${schema}`);
  const store = openStore(connection.href);
  t.after(async () => {
    await store.close();
    await root.query(`DROP SCHEMA ${schema} CASCADE`);
    await root.close();
  });
  await store.migrate();
  const topic = randomUUID();
  await store.query("INSERT INTO topics(id, profile_ref, title, status, session_id, archived) VALUES ($1,'work','归档','ready','s',true)", [topic]);
  const upload = (source: "delivery" | "mobile" | "connector", id = randomUUID()) =>
    store.transaction((db) => storeAttachment(db, id, "work", {
      reference: { name: "报告", mime: "text/plain", size: 3, sha256: "test" }, content: Buffer.from("abc"),
    }, source)).then(() => id);
  const history = await upload("connector"), inbox = await upload("delivery"), pending = await upload("mobile");
  const orphan = await upload("connector"), inFlight = await upload("connector"), recent = await upload("connector");
  const abandoned = await upload("delivery"), queued = await upload("delivery"), unknown = await upload("delivery");
  const ref = (id: string) => ({ attachments: [{ attachment_id: id }] });
  await store.query("INSERT INTO messages(id, topic_id, data) VALUES ($1,$2,$3)", [randomUUID(), topic, ref(history)]);
  await store.query("INSERT INTO inbox(id, profile_ref, data) VALUES ($1,'work',$2)", [randomUUID(), ref(inbox)]);
  await store.query("INSERT INTO commands(id, topic_id, payload, receipt) VALUES ($1,$2,'{}',$3)", [randomUUID(), topic, ref(pending)]);
  await store.query("UPDATE received_attachments SET source = NULL WHERE id = $1", [unknown]);
  await store.query("UPDATE received_attachments SET uploaded_at = now() - interval '31 days'");
  await upload("connector", recent);
  const deliveryReport = { applied: true, profile: "work", released_attachment_ids: [abandoned, inbox, unknown] };
  const connectorReport = { captured_at: Date.now(), protected_attachment_ids: [inFlight],
    bindings: [{ topic_id: topic, profile_ref: "work", session_id: "s" }] };
  const options = { apply: true, days: 30, deliveryReport, connectorReport };
  await assert.rejects(maintainAttachments(store, { apply: true, days: 30 }));
  await assert.rejects(maintainAttachments(store, { ...options, days: 0 }));
  await assert.rejects(maintainAttachments(store, { ...options, deliveryReport: { ...deliveryReport, applied: false } }));
  await assert.rejects(maintainAttachments(store, { ...options, connectorReport: { ...connectorReport, captured_at: 0 } }));
  const wrong = await maintainAttachments(store, { ...options, deliveryReport: undefined,
    connectorReport: { ...connectorReport, bindings: [] } });
  assert.equal(wrong.removed, 0);
  const preview = await maintainAttachments(store, { ...options, apply: false });
  assert.deepEqual(preview.usage.unreferenced, { count: 6, bytes: 18 });
  assert.deepEqual(preview.usage.history, { count: 1, bytes: 3 });
  assert.deepEqual(preview.usage.pending, { count: 1, bytes: 3 });
  assert.deepEqual(preview.usage.inbox, { count: 1, bytes: 3 });
  assert.deepEqual(preview.unreferenced.filter((item) => item.eligible).map((item) => item.id).sort(), [abandoned, orphan].sort());
  assert.equal((await store.query("SELECT id FROM received_attachments")).rowCount, 9);
  assert.equal((await maintainAttachments(store, options)).removed, 2);
  assert.equal((await maintainAttachments(store, options)).removed, 0);
  const kept = (await store.query("SELECT id FROM received_attachments")).rows.map((r) => r.id);
  assert.deepEqual(kept.sort(), [history, inbox, pending, queued, recent, inFlight, unknown].sort());
});
