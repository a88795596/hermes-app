import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { connectorInventory } from "../connector-inventory.mjs";

test("Connector 离线清单保护未确认帧和会话快照，排除正文且不创建缺失数据库", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "inventory-"));
  t.after(() => rmSync(dir, { recursive: true }));
  const path = join(dir, "queue.sqlite");
  assert.throws(() => connectorInventory(path));
  const db = new DatabaseSync(path);
  try {
    db.exec(`
      CREATE TABLE bindings(topic_id, profile_ref, session_id);
      INSERT INTO bindings VALUES ('t', 'default', 's');
      CREATE TABLE turns(attachments);
      INSERT INTO turns VALUES ('[{"attachment_id":"a"}]');
      CREATE TABLE events(body);
      INSERT INTO events VALUES ('{"text":"secret","attachments":[{"attachment_id":"b"}]}');
    `);
  } finally {
    db.close();
  }
  const report = connectorInventory(path);
  assert.deepEqual(report.protected_attachment_ids.sort(), ["a", "b"]);
  assert.equal(report.bindings.length, 1);
  assert.ok(!JSON.stringify(report).includes("secret"));
});
