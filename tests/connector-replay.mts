import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Spool } from "../services/connector/src/spool.js";

// 每次重连重新打开 SQLite，只凭持久队列恢复在途帧。
export function connectorTurn(path: string, topicId: string, submissionId: string) {
  const replyId = randomUUID();
  const turn = { topic_id: topicId, submission_id: submissionId };
  const events = [
    { ...turn, type: "submission", event_id: randomUUID(), status: "streaming" },
    { ...turn, type: "message", event_id: randomUUID(), message_id: replyId,
      status: "streaming", text: "报告已完成", reply_status: { progress: "整理中" } },
    { ...turn, type: "submission", event_id: randomUUID(), status: "final" },
  ];
  const spool = new Spool(path);
  try {
    assert.ok(spool.begin(submissionId, "test", { topicId, submissionId }));
    spool.finish(submissionId, { type: "command_result", command_id: submissionId, status: "ok", admission_id: "run" });
    spool.record(topicId, events.map((body) => ({ id: body.event_id, body })));
  } finally {
    spool.close();
  }
  return {
    replyId, terminal: events.at(-1)!.event_id,
    async replay(send: (id: string, body: unknown) => Promise<boolean>) {
      const db = new Spool(path);
      try {
        const results = db.results(new Set(), 10);
        const pending = db.events(new Set([topicId]), new Set(), 10);
        for (const { id, body } of [...results, ...pending]) {
          if (!await send(id, body)) return id;
          db.ack(id);
        }
        assert.deepEqual(db.results(new Set(), 10), []);
        assert.deepEqual(db.events(new Set([topicId]), new Set(), 10), []);
      } finally {
        db.close();
      }
    },
  };
}
