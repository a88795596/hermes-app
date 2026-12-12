import { DatabaseSync } from "node:sqlite";
import { isAbsolute } from "node:path";

// 停止 Connector 后运行。只传输绑定和附件 ID，避免外发 SQLite、正文、命令或配置。
export function connectorInventory(path) {
  if (!isAbsolute(path)) throw new Error("请指定 Connector 队列的绝对路径。");
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    db.exec("BEGIN");
    const bindings = db.prepare("SELECT topic_id, profile_ref, session_id FROM bindings").all();
    const attachments = db.prepare(`
      SELECT json_extract(a.value, '$.attachment_id') AS id FROM events e, json_each(e.body, '$.attachments') a
      UNION SELECT json_extract(a.value, '$.attachment_id') AS id FROM turns t, json_each(t.attachments) a
    `).all();
    return { captured_at: Date.now(), bindings, protected_attachment_ids: attachments.map(({ id }) => id) };
  } finally {
    db.close();
  }
}

if (import.meta.main) console.log(JSON.stringify(connectorInventory(process.argv[2])));
