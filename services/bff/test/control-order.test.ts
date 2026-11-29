import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import pg from "pg";
import type { ConnectorEvent } from "@hermes-mobile/protocol";
import { connectorFrame } from "../src/connector-frame.js";
import { applyEvent } from "../src/ingress.js";
import { respond, submit } from "../src/mutations.js";
import { detail } from "../src/projections.js";
import { openStore } from "../src/store.js";

const prompt = { kind: "approval", prompt: "查看文件\ncat report.txt", choices: ["once", "deny"],
  approval: { command: "cat report.txt", description: "查看文件" }, status: "pending" } as const;

test("审批详情必须与原请求一致，位置仅由服务端记录", () => {
  const frame = { type: "control", topic_id: randomUUID(), event_id: randomUUID(), control_id: randomUUID(), ...prompt };
  assert.deepEqual(connectorFrame(frame), frame);
  assert.deepEqual(connectorFrame({ ...frame, prompt: "cat report.txt\n查看文件" }), { ...frame, prompt: "cat report.txt\n查看文件" });
  for (const fields of [{ kind: "clarify" }, { after_message_id: null }, { prompt: "另一个命令" },
    { approval: { ...prompt.approval, edit: { new_text: "原始文件内容" } } }]) {
    assert.throws(() => connectorFrame({ ...frame, ...fields }), { statusCode: 422 });
  }
});

const databaseUrl = process.env.TEST_DATABASE_URL;

test("PostgreSQL 固定首次审批位置，回放、答复和旧记录升级后仍可按原轮次展示", { skip: !databaseUrl }, async () => {
  const schema = `control_order_${randomUUID().replaceAll("-", "")}`;
  const database = new pg.Pool({ connectionString: databaseUrl });
  await database.query(`CREATE SCHEMA ${schema}`);
  const url = new URL(databaseUrl!);
  url.searchParams.set("options", `-c search_path=${schema}`);
  const store = openStore(url.href);
  const refs = new Set(["work"]);
  const topic = randomUUID();
  const sessions = new Map([[topic, "session"]]);
  const event = (frame: ConnectorEvent) => store.transaction((db) => applyEvent(db, frame, refs, sessions));
  const approval = () => ({ ...prompt, choices: [...prompt.choices], type: "control" as const,
    topic_id: topic, event_id: randomUUID(), control_id: randomUUID() });
  const ask = (id: string) => store.transaction((db) => submit(db, refs, topic, id, "继续", [], false));
  const history = async () => (await detail(store, topic, refs)).controls;
  try {
    await store.migrate();
    await store.query("INSERT INTO topics (id, profile_ref, title, status, session_id) VALUES ($1, 'work', '排序', 'ready', 'session')", [topic]);
    const before = approval();
    await event(before);
    const first = await ask(randomUUID());
    const answered = approval();
    await event(answered);
    await store.transaction((db) => respond(db, refs, answered.control_id, randomUUID(), "once"));
    const interim = { type: "message" as const, topic_id: topic, event_id: randomUUID(), message_id: randomUUID(),
      text: "进展", status: "streaming" as const, submission_id: first.submission_id };
    await event(interim);
    const linked = { ...approval(), submission_id: first.submission_id };
    await event(linked);
    await ask(randomUUID());
    await event(answered);
    await event({ ...answered, event_id: randomUUID(), approval: undefined, status: "closed" });
    await event({ ...interim, event_id: randomUUID(), status: "final" });
    const late = { ...approval(), status: "closed" as const, submission_id: first.submission_id };
    await event(late);
    let controls = await history();
    assert.deepEqual(controls.map((row) => row.after_message_id), [null, first.message_id, interim.message_id, undefined]);
    assert.equal(controls[3].submission_id, first.submission_id);
    assert.equal(controls[1].status, "closed");
    assert.deepEqual(controls[1].approval, prompt.approval);

    // 模拟升级前缺失位置、甚至缺失提交 ID 的旧投影。
    await store.query("UPDATE controls SET data = data - 'after_message_id' - 'submission_id'");
    await store.migrate();
    await store.migrate();
    controls = await history();
    assert.deepEqual(controls.map((row) => row.after_message_id), [undefined, first.message_id, first.message_id, first.message_id]);
    assert.equal(controls[1].submission_id, undefined);
  } finally {
    await store.close();
    await database.query(`DROP SCHEMA ${schema} CASCADE`);
    await database.end();
  }
});
