import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import type { Message, TopicDetail, TopicHistoryPage } from "@hermes-mobile/protocol";
import pg from "pg";
import { buildApp } from "../src/app.js";
import { openStore } from "../src/store.js";

const databaseUrl = process.env.TEST_DATABASE_URL;

test("会话流只读当前会话的历史，连续翻页至末页，空会话和整页边界均能结束", { skip: !databaseUrl }, async () => {
  const schema = `history_${randomUUID().replaceAll("-", "")}`;
  const database = new pg.Pool({ connectionString: databaseUrl });
  await database.query(`CREATE SCHEMA ${schema}`);
  const url = new URL(databaseUrl!);
  url.searchParams.set("options", `-c search_path=${schema}`);
  const store = openStore(url.href);
  const app = buildApp({ databaseUrl: url.href, pairingToken: "pair-token", connectorToken: "connector-token",
    profileRefs: ["default"] });
  try {
    const paired = await app.inject({ method: "POST", url: "/mobile/v1/pairings/redeem",
      payload: { pairing_token: "pair-token", device_name: "history test" } });
    assert.equal(paired.statusCode, 200);
    const headers = { authorization: `Bearer ${paired.json().data.token}` };
    const request = (id: string, suffix: string) => app.inject({ url: `/mobile/v1/topics/${id}${suffix}`, headers });
    const get = async <T>(id: string, suffix: string): Promise<T> => {
      const result = await request(id, suffix);
      assert.equal(result.statusCode, 200, result.body);
      return result.json().data;
    };
    const labels = (name: string, count: number) => Array.from({ length: count }, (_, i) => `${name}-${i + 1}`);
    const seed = async (id: string, name: string, count: number, date: string, archived = false, profile = "default") => {
      await store.query("INSERT INTO topics (id, title, profile_ref, created_at, archived) VALUES ($1,$2,$3,$4,$5)",
        [id, name, profile, date, archived]);
      await store.query(`INSERT INTO messages (id, topic_id, data)
        SELECT mid, $1, jsonb_build_object('message_id', mid, 'role', 'user', 'status', 'final', 'text', $2::text || '-' || i)
        FROM (SELECT gen_random_uuid() AS mid, i FROM generate_series(1,$3::int) i) s ORDER BY i`, [id, name, count]);
    };
    const active = randomUUID(), older = randomUUID(), empty = randomUUID(), exact = randomUUID(), hidden = randomUUID();
    await seed(active, "active", 83, "2026-02-01");
    await seed(older, "older", 9, "2026-01-01");
    await seed(randomUUID(), "archive", 6, "2026-03-01", true);
    await seed(randomUUID(), "later", 42, "2026-03-01");
    await seed(empty, "empty", 0, "2026-04-01");
    await seed(exact, "exact", 40, "2026-01-01");
    await seed(hidden, "hidden", 43, "2026-01-01", false, "solo");
    const controlId = randomUUID();
    await store.query("INSERT INTO controls (id,topic_id,data) VALUES ($1,$2,$3)",
      [controlId, active, { control_id: controlId, status: "pending", kind: "approval", prompt: "确认？", choices: [] }]);

    const recent = await get<TopicDetail>(active, "?recent=1");
    const full = await get<TopicDetail>(active, "");
    assert.deepEqual(full.messages.map((m) => m.text), labels("active", 83));
    assert.equal(Object.hasOwn(full, "history_cursor"), false);
    assert.deepEqual(recent.messages, full.messages.slice(-40));
    assert.deepEqual(recent.controls, full.controls);
    assert.equal(recent.controls[0].control_id, controlId);
    assert.ok(recent.history_cursor);

    let cursor: string | null = recent.history_cursor;
    let history: Message[] = [];
    const counts = [];
    while (cursor) {
      const path: string = `/history?before=${cursor}`;
      const page = await get<TopicHistoryPage>(active, path);
      if (!counts.length) {
        assert.deepEqual(await get<TopicHistoryPage>(active, path), page);
        assert.equal((await request(empty, path)).statusCode, 422);
        // An append after the first snapshot must not move the boundary.
        const fresh = randomUUID();
        await store.query("INSERT INTO messages (id, topic_id, data) VALUES ($1,$2,$3)",
          [fresh, active, { message_id: fresh, text: "fresh", role: "user", status: "final" }]);
      }
      counts.push(page.messages.length);
      assert.ok(counts.length <= 2);
      history = [...page.messages, ...history];
      cursor = page.next_cursor;
    }
    assert.deepEqual(counts, [40, 3]);
    assert.deepEqual([...history, ...recent.messages], full.messages);

    const emptyDetail = await get<TopicDetail>(empty, "?recent=1");
    assert.deepEqual(emptyDetail.messages, []);
    assert.equal(emptyDetail.history_cursor, null);
    assert.equal((await get<TopicDetail>(exact, "?recent=1")).history_cursor, null);
    const hiddenCursor = Buffer.from(`${hidden}:100`).toString("base64url");
    assert.equal((await request(hidden, `/history?before=${hiddenCursor}`)).statusCode, 404);
    for (const path of ["/history", "/history?before=invalid", "?recent=all"]) {
      assert.equal((await request(active, path)).statusCode, 422);
    }
  } finally {
    await app.close();
    await store.close();
    await database.query(`DROP SCHEMA ${schema} CASCADE`);
    await database.end();
  }
});
