import { parseArgs } from "node:util";
import { messageDigest } from "./event-receipt.js";
import { openStore, type Store } from "./store.js";

// 旧回执保留原样，只有维护命令显式请求时才分批裁剪已完成消息。
export async function compactMessageReceipts(store: Store, apply = false, limit = 1_000) {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 10_000) throw new Error("每批处理数量须在 1 到 10000 之间。");
  const run = apply ? store.transaction : store.snapshot;
  return run(async db => {
    const compact = `, compacted AS (
      UPDATE connector_ingest e SET payload = ${messageDigest("payload")}
      FROM candidates c WHERE e.kind = 'event' AND e.id = c.id
      RETURNING c.bytes
    )`;
    const { rows: [summary] } = await db.query<{ count: number; original_bytes: number }>(`
      WITH candidates AS (
        SELECT e.id, octet_length(e.payload::text) AS bytes
        FROM connector_ingest e JOIN messages m ON m.id::text = e.payload->>'message_id'
          AND m.topic_id::text = e.payload->>'topic_id'
        WHERE e.kind = 'event' AND e.payload->>'type' = 'message'
          AND m.data->>'role' = 'assistant' AND m.data->>'status' = 'final'
        ORDER BY e.id LIMIT $1
      )${apply ? compact : ""}
      SELECT count(*)::int AS count, COALESCE(sum(bytes),0)::float8 AS original_bytes
      FROM ${apply ? "compacted" : "candidates"}`, [limit]);
    return { applied: apply, limit, ...summary };
  });
}

if (import.meta.main) {
  const { values } = parseArgs({ options: {
    apply: { type: "boolean", default: false }, "dry-run": { type: "boolean" }, limit: { type: "string", default: "1000" },
  } });
  if (values["dry-run"] && values.apply) throw new Error("不能同时指定预演和执行。");
  if (!process.env.DATABASE_URL) throw new Error("请设置 DATABASE_URL。");
  const store = openStore(process.env.DATABASE_URL);
  try {
    console.log(JSON.stringify(await compactMessageReceipts(store, values.apply, Number(values.limit))));
  } finally {
    await store.close();
  }
}
