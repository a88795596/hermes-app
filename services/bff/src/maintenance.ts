import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { openStore, type Store } from "./store.js";

interface Options {
  days: number;
  apply: boolean;
  deliveryReport?: unknown;
  connectorReport?: unknown;
}

function ids(value: unknown) {
  const uuid = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;
  if (!Array.isArray(value) || !value.every((id) => typeof id === "string" && uuid.test(id))) {
    throw new Error("附件清单损坏。");
  }
  return new Set<string>(value.map((id) => id.toLowerCase()));
}

function releasePolicy({ deliveryReport, connectorReport, apply }: Options) {
  const report = deliveryReport as { applied: boolean; profile: string; released_attachment_ids: unknown } | undefined;
  const inventory = connectorReport as { captured_at: number; bindings: unknown; protected_attachment_ids: unknown } | undefined;
  if (apply && !report && !inventory) throw new Error("执行清理需要插件清理回执或已停机的 Connector 队列清单。");
  if (report && (report.applied !== true || typeof report.profile !== "string")) throw new Error("需要插件执行清理后的回执。");
  if (inventory && (!Number.isSafeInteger(inventory.captured_at) || inventory.captured_at > Date.now()
    || Date.now() - inventory.captured_at > 15 * 60_000 || !Array.isArray(inventory.bindings))) {
    throw new Error("请在停止 Connector 后重新生成队列清单，清单有效期为 15 分钟。");
  }
  return {
    report,
    released: report ? ids(report.released_attachment_ids) : new Set<string>(),
    protected: inventory ? ids(inventory.protected_attachment_ids) : new Set<string>(),
    bindings: inventory?.bindings ?? [],
  };
}

export async function maintainAttachments(store: Store, options: Options) {
  const { days, apply } = options;
  if (!Number.isSafeInteger(days) || days < 1) throw new Error("保留时间至少为一天。");
  const policy = releasePolicy(options);
  const run = apply ? store.transaction : store.snapshot;
  return run(async (db) => {
    // 只认可当前实例全部就绪话题均已匹配的配置档案。清单过期、漏项或会话重置时保留文件。
    const matched = await db.query<{ profile_ref: string }>(`
      SELECT t.profile_ref FROM topics t LEFT JOIN jsonb_to_recordset($1::jsonb)
        AS b(topic_id uuid, profile_ref text, session_id text)
        ON t.id = b.topic_id AND t.profile_ref = b.profile_ref AND t.session_id = b.session_id
      WHERE t.status = 'ready' GROUP BY t.profile_ref HAVING bool_and(b.topic_id IS NOT NULL)
    `, [JSON.stringify(policy.bindings)]);
    const profiles = new Set(matched.rows.map(({ profile_ref }) => profile_ref));
    const { rows } = await db.query<{
      id: string; profile_ref: string; source: string | null; bytes: number; uploaded_at: Date; mature: boolean; purpose: string;
    }>(`
      WITH refs AS (
        SELECT (f->>'attachment_id')::uuid AS id, min(priority) AS priority FROM (
          SELECT receipt AS data, CASE WHEN result IS NULL THEN 1 ELSE 4 END AS priority FROM commands
          UNION ALL SELECT data, 2 FROM messages
          UNION ALL SELECT data, 3 FROM inbox
          UNION ALL SELECT payload, 4 FROM connector_ingest WHERE payload ? 'attachments'
        ) records CROSS JOIN LATERAL jsonb_array_elements(data->'attachments') f
        GROUP BY 1
      )
      SELECT a.id, a.profile_ref, a.source, octet_length(a.content) AS bytes, a.uploaded_at,
        a.uploaded_at <= now() - $1::int * interval '1 day' AS mature,
        CASE r.priority WHEN 1 THEN 'pending' WHEN 2 THEN 'history' WHEN 3 THEN 'inbox'
          WHEN 4 THEN 'receipt' ELSE 'unreferenced' END AS purpose
      FROM received_attachments a LEFT JOIN refs r ON r.id = a.id ORDER BY a.uploaded_at, a.id
    `, [days]);
    const usage: Record<string, { count: number; bytes: number }> = {};
    const unreferenced = [];
    const released = [];
    for (const { id, source, bytes, uploaded_at, profile_ref, purpose, mature } of rows) {
      const total = usage[purpose] ??= { count: 0, bytes: 0 };
      total.count++;
      total.bytes += bytes;
      if (purpose !== "unreferenced") continue;
      const confirmed = source === "delivery" && policy.report?.profile === profile_ref && policy.released.has(id)
        || source === "connector" && profiles.has(profile_ref) && !policy.protected.has(id);
      const eligible = mature && confirmed;
      unreferenced.push({ id, source, bytes, uploaded_at, mature, confirmed, eligible });
      if (eligible) released.push(id);
    }
    const legacy = await db.query("SELECT count(*)::int AS count, COALESCE(sum(octet_length(content)), 0)::float8 AS bytes FROM submission_attachments");
    usage.legacyPending = legacy.rows[0];
    if (apply && released.length) {
      await db.query("DELETE FROM received_attachments WHERE id = ANY($1::uuid[])", [released]);
    }
    return { applied: apply, days, usage, unreferenced, removed: apply ? released.length : 0 };
  });
}

if (import.meta.main) {
  const { values } = parseArgs({ options: {
    days: { type: "string", default: "30" }, apply: { type: "boolean", default: false }, "dry-run": { type: "boolean" },
    "delivery-report": { type: "string" }, "connector-report": { type: "string" },
  } });
  if (values["dry-run"] && values.apply) throw new Error("不能同时指定预演和执行。");
  if (!process.env.DATABASE_URL) throw new Error("请设置 DATABASE_URL。");
  const store = openStore(process.env.DATABASE_URL);
  const read = (path?: string) => path && JSON.parse(readFileSync(path === "-" ? 0 : path, "utf8"));
  try {
    console.log(JSON.stringify(await maintainAttachments(store, {
      days: Number(values.days), apply: values.apply,
      deliveryReport: read(values["delivery-report"]), connectorReport: read(values["connector-report"]),
    }), null, 2));
  } finally {
    await store.close();
  }
}
