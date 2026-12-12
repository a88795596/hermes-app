import type { FastifyInstance, FastifyRequest } from "fastify";
import { inboxTitle, TOPIC_HISTORY_PAGE_SIZE, type InboxItem, type MessageSearchPage, type Topic, type WorkspaceDirectory } from "@hermes-mobile/protocol";
import { findProfile } from "../mutations.js";
import { profileId, profiles, topicData, type TopicRow } from "../projections.js";
import type { Store } from "../store.js";
import { invalid, missing, record, string, uuid } from "../validation.js";

function requestedIds(body: unknown) {
  const { ids } = record(body, ["ids"]);
  if (!Array.isArray(ids) || !ids.length || ids.length > TOPIC_HISTORY_PAGE_SIZE) invalid("每次最多读取一页记录。");
  return [...new Set(ids.map((id) => uuid(id, "记录 ID")))];
}

async function activeTopics(db: Pick<Store, "query">, refs: Set<string>): Promise<Topic[]> {
  const { rows } = await db.query<TopicRow & { activity: Topic["activity"]; last_id: string | null }>(`
    SELECT t.*, last_user.last_id, CASE
      WHEN EXISTS (SELECT 1 FROM controls WHERE topic_id = t.id AND data->>'status' IN ('pending','responding')) THEN 'waiting'
      WHEN EXISTS (SELECT 1 FROM submissions WHERE topic_id = t.id AND data->>'status' IN ('accepted','queued','streaming')
                   AND data->>'status' = 'streaming') THEN 'running'
      WHEN EXISTS (SELECT 1 FROM submissions WHERE topic_id = t.id AND data->>'status' IN ('accepted','queued','streaming')) THEN 'queued'
      WHEN last_user.status = 'final' THEN 'completed'
      WHEN last_user.status = 'failed' THEN 'failed' END AS activity
    FROM topics t LEFT JOIN LATERAL (
      SELECT data->>'submission_id' AS last_id, data->>'status' AS status
      FROM messages WHERE topic_id = t.id AND data->>'role' = 'user' AND data ? 'submission_id'
      ORDER BY position DESC LIMIT 1
    ) last_user ON true
    WHERE t.profile_ref = ANY($1) AND NOT t.archived ORDER BY t.updated_at DESC, t.id`, [[...refs]]);
  return rows.map((row) => ({ ...topicData(row), ...(row.activity && { activity: row.activity }),
    ...(row.last_id && { last_submission_id: row.last_id }) }));
}

export function registerDirectoryRoutes(api: FastifyInstance, store: Store, refs: Set<string>,
  authenticate: (request: FastifyRequest) => Promise<string>) {
  const auth = { onRequest: async (request: FastifyRequest) => { await authenticate(request); } };
  const response = (request: FastifyRequest, data: unknown) => ({ data, request_id: request.id, server_time: new Date().toISOString() });
  api.get("/mobile/v1/directory/topics", auth, async (request) => response(request, await activeTopics(store, refs)));
  api.get("/mobile/v1/directory", auth, (request) => store.snapshot(async (db) => {
    const prefs = await profiles(db, refs);
    const topics = await activeTopics(db, refs);
    const archives = await db.query<{ id: string }>(
      "SELECT id FROM topics WHERE profile_ref = ANY($1) AND archived ORDER BY updated_at DESC, id", [[...refs]]);
    const inbox = await db.query<{ id: string; profile_ref: string }>(
      "SELECT id, profile_ref FROM inbox WHERE profile_ref = ANY($1) ORDER BY created_at DESC, id", [[...refs]]);
    const ids = new Map([...refs].map((ref) => [ref, profileId(ref)]));
    return response(request, { profiles: prefs, topics, archived_ids: archives.rows.map(({ id }) => id),
      inbox_index: inbox.rows.map(({ id, profile_ref }) => ({ inbox_id: id, profile_id: ids.get(profile_ref) })),
    } satisfies WorkspaceDirectory);
  }));
  api.post("/mobile/v1/directory/archives", auth, async (request) => {
    const { rows } = await store.query<TopicRow>(
      "SELECT * FROM topics WHERE id = ANY($1::uuid[]) AND profile_ref = ANY($2) AND archived ORDER BY array_position($1, id)",
      [requestedIds(request.body), [...refs]]);
    return response(request, rows.map(topicData));
  });
  api.post("/mobile/v1/inbox/summaries", auth, async (request) => {
    const { rows } = await store.query<{ profile_ref: string; data: InboxItem }>(`
      SELECT profile_ref, jsonb_set(data, '{text}', to_jsonb(left(data->>'text', 240))) AS data FROM inbox
      WHERE id = ANY($1::uuid[]) AND profile_ref = ANY($2) ORDER BY array_position($1, id)`, [requestedIds(request.body), [...refs]]);
    return response(request, rows.map(({ profile_ref, data }) => ({
      ...data, profile_id: profileId(profile_ref), title: data.title ?? inboxTitle(data.text),
    })));
  });
  api.get("/mobile/v1/inbox/:id", auth, async (request) => {
    const { rows: [row] } = await store.query<{ profile_ref: string; data: InboxItem }>(
      "SELECT profile_ref, data FROM inbox WHERE id = $1 AND profile_ref = ANY($2)",
      [uuid(record(request.params).id, "收件箱消息 ID"), [...refs]]);
    if (!row) missing("收件箱消息");
    return response(request, { ...row.data, profile_id: profileId(row.profile_ref), title: row.data.title ?? inboxTitle(row.data.text) });
  });

  api.get("/mobile/v1/topics/:id/submissions/:submission", auth, async (request) => {
    const { id, submission } = record(request.params);
    const { rows: [row] } = await store.query(`
      SELECT m.data, m.created_at FROM submissions s JOIN topics t ON t.id = s.topic_id
      JOIN messages m ON m.id = s.message_id AND m.topic_id = t.id
      WHERE s.id = $1 AND t.id = $2 AND t.profile_ref = ANY($3)`,
    [uuid(submission, "提交 ID"), uuid(id, "话题 ID"), [...refs]]);
    if (!row) missing("消息提交记录");
    const { reply_progress_at, ...data } = row.data;
    return response(request, { ...data, ...(row.created_at && { created_at: row.created_at.toISOString() }) });
  });

  api.post("/mobile/v1/messages/search", auth, async (request) => {
    const { query, profile_id, before, archived } = record(request.body, ["query", "profile_id", "before", "archived"]);
    const term = string(query, "搜索内容", 512).trim();
    const allowed = profile_id === undefined ? [...refs] : [findProfile(refs, uuid(profile_id, "配置档案 ID"))];
    if (archived !== undefined && typeof archived !== "boolean") invalid("归档筛选无效。");
    const afterTitle = typeof before === "string" && before.startsWith("archive:")
      ? uuid(before.slice(8), "归档话题游标") : undefined;
    if (before !== undefined && !afterTitle && (typeof before !== "string" || !/^[1-9]\d{0,18}$/.test(before)
      || BigInt(before) > 9223372036854775807n)) invalid("消息游标无效。");
    // Active titles are already in the app directory. Page through archived
    // titles first, then continue through message hits by immutable position.
    const titles = [];
    if (archived !== false && (before === undefined || afterTitle)) {
      const result = await store.query<{ topic_id: string; title: string; archived: boolean }>(`
        SELECT id AS topic_id, title, archived FROM topics
        WHERE profile_ref = ANY($1) AND archived AND strpos(lower(title), lower($2)) > 0
          AND ($3::uuid IS NULL OR id > $3)
        ORDER BY id LIMIT $4`, [allowed, term, afterTitle ?? null, TOPIC_HISTORY_PAGE_SIZE + 1]);
      titles.push(...result.rows.slice(0, TOPIC_HISTORY_PAGE_SIZE));
      if (result.rows.length > titles.length) {
        return response(request, { archived_titles: titles, matches: [],
          next_cursor: `archive:${titles[titles.length - 1].topic_id}` } satisfies MessageSearchPage);
      }
    }
    // Literal substring matching also works for Chinese, '%' and '_' without a language-specific dictionary.
    const { rows } = await store.query<MessageSearchPage["matches"][number] & { position: string }>(`
      SELECT m.position, m.id AS message_id, t.id AS topic_id, t.title, t.archived,
        substr(m.data->>'text', greatest(1, strpos(lower(m.data->>'text'), lower($2)) - 48), 160) AS snippet
      FROM messages m JOIN topics t ON m.topic_id = t.id
      WHERE t.profile_ref = ANY($1) AND ($3::bigint IS NULL OR m.position < $3)
        AND ($4::boolean IS NULL OR t.archived = $4) AND strpos(lower(m.data->>'text'), lower($2)) > 0
      ORDER BY m.position DESC LIMIT $5`, [allowed, term, afterTitle ? null : before ?? null, archived ?? null, TOPIC_HISTORY_PAGE_SIZE + 1]);
    const page = rows.slice(0, TOPIC_HISTORY_PAGE_SIZE);
    return response(request, { archived_titles: titles, matches: page.map(({ position, ...match }) => match),
      next_cursor: rows.length > page.length ? page[page.length - 1].position : null } satisfies MessageSearchPage);
  });
}
