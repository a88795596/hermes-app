import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import pg from "pg";
import { buildApp } from "../src/app.js";
import { profileId } from "../src/projections.js";
import { openStore } from "../src/store.js";
import type { InboxItem, MessageSearchPage, WorkspaceDirectory } from "@hermes-mobile/protocol";

const url = process.env.TEST_DATABASE_URL;
test("目录分页、中文正文搜索与跨窗口提交确认均限制在授权档案内", { skip: !url, timeout: 20_000 }, async (t) => {
  const schema = `directory_${randomUUID().replaceAll("-", "")}`;
  const admin = new pg.Pool({ connectionString: url });
  await admin.query(`CREATE SCHEMA ${schema}`);
  const scoped = new URL(url!);
  scoped.searchParams.set("options", `-c search_path=${schema}`);
  const store = openStore(scoped.href);
  const app = buildApp({ databaseUrl: scoped.href, profileRefs: ["default", "work"],
    pairingToken: "pair", connectorToken: "connector" });
  t.after(async () => {
    await app.close();
    await store.close();
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
  });
  const paired = await app.inject({ method: "POST", url: "/mobile/v1/pairings/redeem",
    payload: { pairing_token: "pair", device_name: "目录测试" } });
  const headers = { authorization: `Bearer ${paired.json().data.token}` };
  const request = (path: string, payload?: object) => app.inject({ method: payload ? "POST" : "GET", url: "/mobile/v1" + path, headers, payload });
  const read = async <T>(path: string, payload?: object): Promise<T> => {
    const response = await request(path, payload);
    assert.equal(response.statusCode, 200, response.body.slice(0, 256));
    return response.json().data;
  };
  const active = randomUUID(), archived = randomUUID(), hidden = randomUUID();
  for (const [id, ref] of [[active, "default"], [archived, "work"], [hidden, "other"]]) {
    await store.query("INSERT INTO topics(id,profile_ref,title,status,archived) VALUES($1,$2,$3,'ready',$4)",
      [id, ref, ref + " 报告", id !== active]);
    const inbox = { inbox_id: id, title: ref, text: "测试".repeat(600), created_at: new Date().toISOString() };
    await store.query("INSERT INTO inbox(id,profile_ref,data) VALUES($1,$2,$3)", [id, ref, inbox]);
    await store.query(`INSERT INTO messages(id,topic_id,data)
      SELECT mid,$1,jsonb_build_object('role','assistant','message_id',mid,'text','你好 %_AbC ' || n,'status','final')
      FROM (SELECT gen_random_uuid() AS mid,n FROM generate_series(1,42) n) s`, [id]);
  }
  const sub = randomUUID(), user = randomUUID();
  await store.query("INSERT INTO messages(id,topic_id,data) VALUES($1,$2,$3)", [user, active, {
    role: "user", message_id: user, text: "任务", status: "streaming", submission_id: sub,
  }]);
  await store.query("INSERT INTO submissions(id,topic_id,message_id,data) VALUES($1,$2,$3,$4)", [sub, active, user, { status: "streaming" }]);
  await store.query(`INSERT INTO messages(id,topic_id,data)
    SELECT mid,$1,jsonb_build_object('role','assistant','message_id',mid,'text','新回复','status','final')
    FROM (SELECT gen_random_uuid() AS mid FROM generate_series(1,10000)) s`, [active]);
  const directory = await read<WorkspaceDirectory>("/directory");
  assert.equal(directory.topics.length, 1);
  assert.equal(directory.topics[0].activity, "running");
  assert.equal(directory.topics[0].last_submission_id, sub);
  assert.deepEqual(directory.archived_ids, [archived]);
  assert.equal(directory.inbox_index.length, 2);
  assert.ok(!JSON.stringify(directory).includes("测试"));
  assert.deepEqual(await read("/directory/topics"), directory.topics);
  const summary = await read<InboxItem[]>("/inbox/summaries", { ids: [archived, hidden, active] });
  assert.deepEqual(summary.map((row) => row.inbox_id), [archived, active]);
  assert.equal(summary[0].text.length, 240);
  assert.equal((await read<InboxItem>(`/inbox/${active}`)).text.length, 1200);
  assert.equal((await request(`/inbox/${hidden}`)).statusCode, 404);
  assert.equal((await request("/inbox/summaries", { ids: Array(41).fill(active) })).statusCode, 422);
  const archive = await read<{ topic_id: string }[]>("/directory/archives", { ids: [active, hidden, archived] });
  assert.deepEqual(archive.map((row) => row.topic_id), [archived]);
  const page = await read<MessageSearchPage>("/messages/search", { query: "你好 %_aBc", profile_id: profileId("default") });
  assert.equal(page.matches.length, 40);
  assert.ok(page.matches.every((row) => row.topic_id === active && row.snippet.includes("你好")));
  const second = await read<MessageSearchPage>("/messages/search", { query: "你好", archived: false, before: page.next_cursor });
  assert.equal(second.matches.length, 2);
  assert.equal(second.next_cursor, null);
  assert.equal(new Set([...page.matches, ...second.matches].map((row) => row.message_id)).size, 42);
  assert.equal((await read<MessageSearchPage>("/messages/search", { query: "你好", archived: true })).matches[0].topic_id, archived);
  const byTitle = await read<MessageSearchPage>("/messages/search", { query: "报告" });
  assert.deepEqual(byTitle.archived_titles, [{ topic_id: archived, title: "work 报告", archived: true }]);
  assert.equal((await request("/messages/search", { query: "报告", before: "archive:bad" })).statusCode, 422);
  await store.query(`INSERT INTO topics(id,profile_ref,title,status,archived)
    SELECT gen_random_uuid(),'work','项目报告','ready',true FROM generate_series(1,40)`);
  const firstTitles = await read<MessageSearchPage>("/messages/search", { query: "报告" });
  assert.equal(firstTitles.archived_titles?.length, 40);
  const lastTitles = await read<MessageSearchPage>("/messages/search", { query: "报告", before: firstTitles.next_cursor });
  assert.equal(lastTitles.archived_titles?.length, 1);
  assert.equal(lastTitles.next_cursor, null);
  assert.equal((await request("/messages/search", { query: "你好", before: "-1" })).statusCode, 422);
  assert.equal((await request("/messages/search", { query: "你好", profile_id: profileId("other") })).statusCode, 404);
  assert.equal((await app.inject("/mobile/v1/directory")).statusCode, 401);
  const recent = await read<{ messages: unknown[] }>(`/topics/${active}?recent=1`);
  assert.equal(recent.messages.length, 40);
  assert.equal((await read<{ message_id: string }>(`/topics/${active}/submissions/${sub}`)).message_id, user);
  assert.equal((await request(`/topics/${archived}/submissions/${sub}`)).statusCode, 404);
});
