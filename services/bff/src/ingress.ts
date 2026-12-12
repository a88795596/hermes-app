import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { Command, CommandResult, ConnectorEvent, Control, DeliveryFrame, InboxDelivery, InboxItem, Message } from "@hermes-mobile/protocol";
import { compressionCommand, inboxTitle, isNativePromptCommand, nativePromptArgument } from "@hermes-mobile/protocol";
import type { PoolClient } from "pg";
import { messageDigest } from "./event-receipt.js";
import { contextCommand, isMoaTurn, submit, touchTopic } from "./mutations.js";
import { profileId, topicRow } from "./projections.js";
import { queueInboxPush, queueTurnPush } from "./push.js";
import { validateReceivedAttachments } from "./received-attachments.js";
import { ApiError, conflict, invalid, missing } from "./validation.js";

const terminal = new Set<Message["status"]>(["final", "failed", "cancelled"]);

async function applySubmission(db: PoolClient, topicId: string, id: string, status: Message["status"], error?: string, admissionId?: string) {
  const { rows } = await db.query<{ message_id: string; data: { status: Message["status"]; admission_id?: string; streaming_started_at?: number } }>(
    "SELECT message_id, data FROM submissions WHERE id = $1 AND topic_id = $2 FOR UPDATE", [id, topicId],
  );
  const submission = rows[0];
  if (!submission) missing("消息提交记录");
  const old = submission.data.status;
  if (terminal.has(old) || (old === "streaming" && status === "queued")) status = old;
  const startedAt = status === "streaming" ? (old === "streaming" ? submission.data.streaming_started_at : undefined) ?? Date.now() : undefined;
  await db.query("UPDATE submissions SET data = $2 WHERE id = $1", [id, {
    ...submission.data, status, ...(admissionId ? { admission_id: admissionId } : {}),
    ...(startedAt === undefined ? {} : { streaming_started_at: startedAt }),
  }]);
  if (status === old && (terminal.has(old) || !error)) return;
  const removed = status === "streaming" ? ["error"] : ["error", "reply_status", "reply_progress_at"];
  await db.query("UPDATE messages SET data = (data - $3::text[]) || $2::jsonb WHERE id = $1", [submission.message_id, {
    status, ...(error ? { error } : {}),
  }, removed]);
  if (terminal.has(status)) {
    await db.query(
      `UPDATE messages SET data = jsonb_set(
         CASE
           WHEN data ? 'reply_status' AND ((data->'reply_status') - 'progress') = '{}'::jsonb THEN data - 'reply_status'
           WHEN data ? 'reply_status' THEN jsonb_set(data, '{reply_status}', (data->'reply_status') - 'progress')
           ELSE data
         END,
         '{status}', '"final"'::jsonb
       ) WHERE topic_id = $1 AND data->>'role' = 'assistant' AND data->>'submission_id' = $2 AND data->>'status' = 'streaming'`,
      [topicId, id],
    );
  }
  await touchTopic(db, topicId);
  return status === "final";
}

export async function applyResult(db: PoolClient, frame: CommandResult, refs: Set<string>) {
  type RetiredTitleCommand = Pick<Command, "topic_id" | "profile_ref" | "session_id"> & { kind: "summarize_title" };
  const { rows } = await db.query<{ payload: Command | RetiredTitleCommand; result: CommandResult | null; receipt: { was_unconfirmed?: boolean } }>(
    "SELECT payload, result, receipt FROM commands WHERE id = $1", [frame.command_id],
  );
  const command = rows[0];
  if (!command) missing("命令");
  const { payload, result } = command;
  const topic = await topicRow(db, payload.topic_id, refs);
  if (payload.profile_ref !== topic.profile_ref) invalid("命令绑定已不匹配。");
  if (frame.stable_compression_route && (payload.kind !== "native_command" || !compressionCommand.test(payload.body.command)
    || frame.status !== "unknown")) invalid("此请求不能确认压缩会话的路由。");
  if (payload.kind === "summarize_title") return topic;
  if (result) {
    // 压缩成功后绑定已旋转；相同的持久回执重发仍然需要确认。
    if (isDeepStrictEqual(result, frame)) return topic;
    const recoveredRoute = frame.stable_compression_route && !result.stable_compression_route;
    if (payload.kind !== "native_command" || result.status !== "unknown" || (frame.status === "unknown" && !recoveredRoute)) {
      conflict("命令结果与已保存的结果冲突。");
    }
  }
  // 旧会话的后台报告可以补齐原请求；任何会话变更仍须匹配当前绑定。
  const historicalOutput = result?.status === "unknown" && payload.kind === "native_command"
    && !contextCommand.test(payload.body.command)
    && ((frame.status === "ok" && frame.native_result !== undefined && Object.keys(frame.native_result).length === 1
      && Object.hasOwn(frame.native_result, "output")) || (frame.status === "error" && frame.native_result === undefined));
  if (payload.session_id && payload.session_id !== topic.session_id && !historicalOutput) invalid("命令绑定已不匹配。");
  const isModel = payload.kind === "model_options" || payload.kind === "select_model";
  const isNative = payload.kind === "native_command";
  if (result?.stable_compression_route && frame.native_result && Object.keys(frame.native_result).some(key => key !== "output")) {
    invalid("原地续接的压缩回执只能返回命令输出。");
  }
  if ((frame.native_result !== undefined && (!isNative || frame.status !== "ok")) ||
      (isNative && frame.status === "ok" && !frame.native_result)) invalid("命令的原生结果无效。");
  if (isNative && (frame.session_id !== undefined || frame.admission_id !== undefined || frame.control_status !== undefined)) {
    invalid("原生命令回执包含无关结果。");
  }
  if (frame.native_prompt && (!isNative || frame.status !== "ok" || !frame.native_result
    || Object.keys(frame.native_result).length !== 1 || !isNativePromptCommand(payload.body.command)
    || (result && !/^\/retry(?:[ \t]|$)|^\/rewind[ \t]+#/iu.test(payload.body.command)))) {
    invalid("此命令回执不能追加会话消息。");
  }
  const reset = frame.native_result?.reset === true;
  const branch = frame.native_result?.branch;
  if (branch && (!isNative || !/^\/(?:branch|fork)(?:[ \t]|$)|^\/rewind[ \t]+fork(?:[ \t]|$)/iu.test(payload.body.command)
    || !payload.session_id || branch.session_id === payload.session_id || branch.topic_id !== frame.command_id || branch.topic_id === topic.id
    || Object.keys(frame.native_result!).length !== 2)) invalid("此命令不能创建分支话题。");
  if (frame.native_prompt && isNative) {
    const requested = nativePromptArgument(payload.body.command);
    if (requested !== undefined && (frame.native_prompt.display !== requested || frame.native_prompt.text !== requested)) {
      invalid("排队或补充指令的消息与请求不匹配。");
    }
  }
  if (frame.native_result?.prefill !== undefined) {
    const edit = isNative && /^\/rewind[ \t]+[1-9][0-9]*[ \t]*$/iu.test(payload.body.command)
      && /^\/rewind #[1-9][0-9]* /u.test(frame.native_result.prefill) && Object.keys(frame.native_result).length === 2;
    if (!edit && (!frame.native_result.rewound_turns || frame.native_result.confirmation !== undefined)) {
      invalid("草稿必须引用本次选中或撤回的输入。");
    }
  }
  if (frame.native_result?.confirmation !== undefined && (!isNative || !/^\/(?:new|reset|undo)(?:[ \t]|$)|^\/(?:queue|q)[ \t]+(?:rm[ \t]+[1-9]\d*|clear)[ \t]*$/iu.test(payload.body.command)
    || frame.native_result.session_id !== undefined || frame.native_result.reset !== undefined
    || frame.native_result.rewound_turns !== undefined || frame.native_result.title !== undefined)) {
    invalid("原生命令确认回执不能包含执行结果。");
  }
  if (reset && (!isNative || !/^\/(?:new|reset)(?:[ \t]|$)/iu.test(payload.body.command) || !frame.native_result?.session_id)) {
    invalid("原生命令不能重置会话。");
  }
  if (frame.native_result?.title !== undefined && (!isNative || (!reset && !/^\/title(?:[ \t]|$)/iu.test(payload.body.command)))) {
    invalid("原生命令不能修改话题标题。");
  }
  if (frame.native_result?.session_id !== undefined && (!isNative || (!reset && !/^\/(?:compress|compact)(?:[ \t]|$)/iu.test(payload.body.command))
    || !payload.session_id || (!reset && frame.native_result.session_id === payload.session_id))) invalid("原生命令不能旋转会话绑定。");
  if (frame.native_result?.rewound_turns !== undefined && (!isNative || !/^\/undo(?:[ \t]|$)/iu.test(payload.body.command))) {
    invalid("原生命令不能撤回上下文。");
  }
  if ((frame.model_result !== undefined && (!isModel || frame.status !== "ok" ||
      (frame.model_result.type === "catalog") !== (payload.kind === "model_options"))) ||
      (isModel && frame.status === "ok" && !frame.model_result)) invalid("命令的模型结果无效。");
  if (frame.title !== undefined) invalid("命令的标题结果无效。");
  if (frame.steering !== undefined && (frame.steering !== true || payload.kind !== "submit"
    || payload.body.steer_if_running !== true || payload.body.attachments !== undefined
    || frame.admission_id !== undefined || frame.session_id !== undefined
    || frame.control_status !== undefined || frame.model_result !== undefined || frame.native_result !== undefined)) invalid("命令的插话结果无效。");
  if (payload.kind === "create") {
    if (frame.status === "ok" && !frame.session_id) invalid("创建结果缺少会话 ID。");
    const success = frame.status === "ok";
    await db.query("UPDATE topics SET session_id = $2, status = $3, error = $4, updated_at = clock_timestamp() WHERE id = $1", [
      topic.id, success ? frame.session_id : null, success ? "ready" : "error",
      success ? null : (frame.error ?? "Hermes 无法确认会话是否创建成功。"),
    ]);
    topic.session_id = success ? frame.session_id! : null;
    topic.status = success ? "ready" : "error";
  } else if (payload.kind === "submit") {
    if (frame.status === "ok" && !frame.steering && !frame.admission_id) invalid("提交结果缺少受理 ID。");
    const status = frame.status === "ok" ? (frame.steering ? "final" : "queued") : frame.status === "error" ? "failed" : "unknown";
    await applySubmission(db, topic.id, payload.body.submission_id, status, frame.error, frame.admission_id);
    // 清理旧版待发队列里遗留的暂存副本。
    if (payload.body.attachments) await db.query("DELETE FROM submission_attachments WHERE submission_id = $1", [frame.command_id]);
  } else if (isNative) {
    const replacement = frame.native_result?.queue_replacement;
    if (replacement) {
      const edit = /^\/(?:queue|q)[ \t]+edit[ \t]+[1-9]\d*[ \t]+(.+)$/iu.exec(payload.body.command);
      if (!edit || edit[1].trim() !== replacement.text || replacement.submission_id !== frame.command_id
        || replacement.previous_submission_id === frame.command_id || Object.keys(frame.native_result!).length !== 2) {
        invalid("排队消息替换结果与请求不匹配。");
      }
      const old = await db.query("SELECT id FROM submissions WHERE topic_id = $1 AND id = $2 AND data->>'status' IN ('queued','cancelled')",
        [topic.id, replacement.previous_submission_id]);
      if (!old.rowCount) invalid("原排队消息与当前话题不匹配。");
      await applySubmission(db, topic.id, replacement.previous_submission_id, "cancelled");
      const mid = randomUUID();
      await db.query("INSERT INTO messages (id, topic_id, data) VALUES ($1, $2, $3)", [mid, topic.id,
        { message_id: mid, role: "user", text: replacement.text, status: "queued", submission_id: replacement.submission_id }]);
      await db.query("INSERT INTO submissions (id, topic_id, message_id, data) VALUES ($1, $2, $3, $4)",
        [replacement.submission_id, topic.id, mid, { status: "queued", admission_id: replacement.admission_id }]);
      await touchTopic(db, topic.id);
    }
    if (branch) {
      await db.query("INSERT INTO topics (id, profile_ref, title, status, session_id) VALUES ($1, $2, $3, 'ready', $4)",
        [branch.topic_id, topic.profile_ref, branch.title, branch.session_id]);
      for (const entry of branch.history ?? []) {
        const id = randomUUID();
        await db.query("INSERT INTO messages (id, topic_id, data, created_at) VALUES ($1, $2, $3, NULL)",
          [id, branch.topic_id, { ...entry, message_id: id, status: "final" }]);
      }
    }
    if (frame.native_result?.session_id !== undefined) {
      const updated = await db.query(`UPDATE topics SET session_id = $2, updated_at = clock_timestamp()
        WHERE id = $1 AND profile_ref = $3 AND session_id = $4`,
      [topic.id, frame.native_result.session_id, payload.profile_ref, payload.session_id]);
      if (updated.rowCount !== 1) conflict("原生命令执行期间会话绑定已变更。");
      topic.session_id = frame.native_result.session_id;
    }
    if (reset) {
      // Canonical 重置同一路由的上下文时保留 Hermes 的会话模型与思考设置。
      if (frame.native_result?.session_id !== payload.session_id) {
        await db.query("UPDATE topics SET reasoning_effort = NULL, reasoning_status = NULL WHERE id = $1", [topic.id]);
      }
      await db.query("UPDATE controls SET data = data || '{\"status\":\"closed\"}'::jsonb WHERE topic_id = $1 AND data->>'status' <> 'closed'", [topic.id]);
    }
    if (frame.native_result?.title !== undefined) {
      await db.query("UPDATE topics SET title = $2, auto_title = false, updated_at = clock_timestamp() WHERE id = $1",
        [topic.id, frame.native_result.title]);
    }
  } else if (payload.kind === "select_reasoning") {
    await db.query("UPDATE topics SET reasoning_effort = $2, reasoning_status = $3, updated_at = clock_timestamp() WHERE id = $1", [topic.id,
      frame.status === "ok" ? payload.body.effort : topic.reasoning_effort,
      frame.status === "unknown" || (frame.status === "error" && command.receipt.was_unconfirmed) ? "unknown" : null]);
  } else if (frame.model_result?.type === "selected" || frame.model_result?.type === "deferred") {
    await touchTopic(db, topic.id);
  } else if (payload.kind === "respond") {
    const closed = frame.control_status === "closed";
    const answer = closed && frame.status === "ok" ? payload.body.answer : undefined;
    const result = await db.query(`UPDATE controls SET data = data || $3::jsonb ||
      jsonb_build_object('status', CASE WHEN data->>'status' = 'closed' THEN 'closed' ELSE $4::text END)
      WHERE id = $1 AND topic_id = $2 AND data->>'status' <> 'pending'`,
      [payload.body.control_id, topic.id,
        { ...(answer === undefined ? {} : { answer }), ...(frame.error ? { error: frame.error } : {}) },
        closed ? "closed" : "unknown"]);
    if (result.rowCount) await touchTopic(db, topic.id);
  }
  await db.query("UPDATE commands SET result = $2 WHERE id = $1", [frame.command_id, frame]);
  if (frame.native_prompt) {
    if (payload.kind === "native_command" && isMoaTurn(payload.body.command)) {
      // A repeated /moa before a turn preserves Hermes' earliest model restore
      // snapshot. Release earlier uncertain attempts only with a new, confirmed
      // turn in that same session; a plain text refusal cannot release them.
      await db.query(`UPDATE commands SET receipt = receipt - 'moa_turn'
        WHERE topic_id = $1 AND payload->>'session_id' = $2 AND receipt ? 'moa_turn'
        AND result->>'status' = 'unknown'`, [topic.id, payload.session_id]);
    }
    // Release the command and enqueue its next turn in the same transaction.
    await submit(db, refs, topic.id, randomUUID(), frame.native_prompt.text, [], false, frame.native_prompt.display);
  }
  return topic;
}

async function recordEvent(db: PoolClient, kind: string, id: string, payload: object) {
  const receipt = kind === "event" && "type" in payload && payload.type === "message"
    ? messageDigest("$3::jsonb") : "$3::jsonb";
  const inserted = await db.query(
    `INSERT INTO connector_ingest (kind, id, payload) VALUES ($1, $2, ${receipt}) ON CONFLICT DO NOTHING`, [kind, id, payload],
  );
  if (inserted.rowCount) return true;
  const { rows } = await db.query<{ matches: boolean }>(
    `SELECT payload = $3::jsonb OR payload = ${receipt} AS matches FROM connector_ingest WHERE kind = $1 AND id = $2`,
    [kind, id, payload],
  );
  if (!rows[0]?.matches) {
    conflict(kind === "delivery" ? "同一个投递 ID 对应不同的数据。" : "不同的事件数据使用了同一个连接器事件 ID。");
  }
  return false;
}

export async function applyEvent(db: PoolClient, frame: ConnectorEvent, refs: Set<string>, sessions: Map<string, string>) {
  const topic = await topicRow(db, frame.topic_id, refs);
  if (topic.status !== "ready" || sessions.get(topic.id) !== topic.session_id) invalid("连接器未绑定此话题对应的会话。");
  if (frame.type === "topic_title" && frame.session_id !== topic.session_id) invalid("标题事件的 Hermes 会话不匹配。");
  if (!await recordEvent(db, "event", frame.event_id, frame)) return false;

  if (frame.type === "topic_title") {
    const updated = await db.query("UPDATE topics SET title = $2 WHERE id = $1 AND auto_title AND title IS DISTINCT FROM $2",
      [topic.id, frame.title]);
    return !!updated.rowCount;
  }
  if (frame.type === "submission") {
    if (await applySubmission(db, topic.id, frame.submission_id, frame.status, frame.error)) {
      await queueTurnPush(db, frame.submission_id);
    }
    return true;
  }
  if (frame.type === "message") {
    if (frame.submission_id) {
      const { rowCount } = await db.query("SELECT id FROM submissions WHERE id = $1 AND topic_id = $2", [frame.submission_id, topic.id]);
      if (!rowCount) missing("消息提交记录");
    }
    const { rows } = await db.query<{ topic_id: string; data: Message }>("SELECT topic_id, data FROM messages WHERE id = $1", [frame.message_id]);
    const existing = rows[0];
    if (existing && (existing.topic_id !== topic.id || existing.data.role !== "assistant" ||
      (frame.submission_id && existing.data.submission_id && frame.submission_id !== existing.data.submission_id))) {
      conflict("该消息 ID 已用于其他记录。");
    }
    if (existing?.data.status === "final" && frame.status === "streaming") return false;
    const submissionId = frame.submission_id ?? existing?.data.submission_id;
    const process = frame.process ?? existing?.data.process;
    const attachments = frame.attachments ?? existing?.data.attachments;
    const replyStatus = { ...existing?.data.reply_status, ...frame.reply_status };
    if (frame.status === "final") delete replyStatus.progress;
    await validateReceivedAttachments(db, attachments, topic.profile_ref);
    const message: Message = { message_id: frame.message_id, role: "assistant", text: frame.text, status: frame.status,
      ...(process?.length ? { process } : {}),
      ...(Object.keys(replyStatus).length ? { reply_status: replyStatus } : {}),
      ...(attachments?.length ? { attachments } : {}),
      ...(submissionId ? { submission_id: submissionId } : {}) };
    await db.query("INSERT INTO messages (id, topic_id, data) VALUES ($1, $2, $3) ON CONFLICT (id) DO UPDATE SET data = excluded.data",
      [message.message_id, topic.id, message]);
  } else {
    const { rows } = await db.query<{ topic_id: string; data: Control }>("SELECT topic_id, data FROM controls WHERE id = $1", [frame.control_id]);
    const existing = rows[0];
    if (existing && (existing.topic_id !== topic.id || existing.data.kind !== frame.kind)) conflict("该交互请求 ID 已用于其他记录。");
    if (existing?.data.status === "closed" || (existing && existing.data.status !== "pending" && frame.status === "pending")) return false;
    const submissionId = existing?.data.submission_id ?? frame.submission_id;
    if (submissionId && !existing?.data.submission_id) {
      const { rowCount } = await db.query("SELECT id FROM submissions WHERE id = $1 AND topic_id = $2", [submissionId, topic.id]);
      if (!rowCount) invalid("交互请求关联的消息提交记录无效。");
    }
    const control: Control = { ...existing?.data, control_id: frame.control_id, kind: frame.kind,
      prompt: frame.prompt, choices: frame.choices, status: frame.status,
      ...(frame.multi_select === undefined ? {} : { multi_select: frame.multi_select }),
      ...(submissionId ? { submission_id: submissionId } : {}) };
    if (frame.approval) control.approval = frame.approval;
    else if (existing?.data.prompt !== frame.prompt) delete control.approval;
    // 回放可能只补回关闭事件，此时已知的所属轮次比回放时的末条消息更准确。
    if (!existing && !(frame.status === "closed" && submissionId)) {
      const last = await db.query<{ id: string }>("SELECT id FROM messages WHERE topic_id = $1 ORDER BY position DESC LIMIT 1", [topic.id]);
      control.after_message_id = last.rows[0]?.id ?? null;
    }
    await db.query("INSERT INTO controls (id, topic_id, data) VALUES ($1, $2, $3) ON CONFLICT (id) DO UPDATE SET data = excluded.data",
      [control.control_id, topic.id, control]);
  }
  await touchTopic(db, topic.id);
  return true;
}

export async function applyDelivery(db: PoolClient, frame: DeliveryFrame, refs: Set<string>) {
  const applied = await applyInboxDelivery(db, frame, refs);
  await recordEvent(db, "event", frame.event_id, frame);
  return applied;
}

export async function applyInboxDelivery(db: PoolClient, { delivery_id, profile_ref, session_id, title, text, attachments, notice }: InboxDelivery, refs: Set<string>) {
  if (!refs.has(profile_ref)) missing("配置档案");
  await validateReceivedAttachments(db, attachments, profile_ref);
  if (!await recordEvent(db, "delivery", delivery_id, { profile_ref, text, ...(title === undefined ? {} : { title }),
    ...(session_id === undefined ? {} : { session_id }),
    ...(attachments?.length ? { attachments } : {}), ...(notice ? { notice } : {}) })) return false;
  if (session_id !== undefined) {
    const { rows: [topic] } = await db.query<{ id: string; status: string }>(
      "SELECT id, status FROM topics WHERE profile_ref = $1 AND session_id = $2", [profile_ref, session_id]);
    if (!topic) throw new ApiError(404, "DELIVERY_TARGET_NOT_FOUND", "找不到投递目标会话。");
    if (topic.status !== "ready") throw new ApiError(409, "DELIVERY_TARGET_NOT_READY", "投递目标会话尚未就绪。");
    if (notice?.kind === "progress") {
      const updated = await db.query(
        "UPDATE messages AS m SET data = m.data || jsonb_build_object('reply_status', jsonb_build_object('progress', $3::text), 'reply_progress_at', $2::bigint) " +
        "FROM (SELECT user_message.id, (s.data->>'streaming_started_at')::bigint AS started_at FROM messages user_message " +
        "JOIN submissions s ON s.message_id = user_message.id " +
        "WHERE user_message.topic_id = $1 AND user_message.data->>'status' = 'streaming' " +
        "ORDER BY user_message.position DESC LIMIT 1) AS active " +
        "WHERE m.id = active.id AND m.data->>'status' = 'streaming' AND active.started_at <= $2::bigint " +
        "AND COALESCE((m.data->>'reply_progress_at')::bigint, 0) <= $2::bigint",
        [topic.id, notice.sent_at, text],
      );
      if (!updated.rowCount) return false;
      await touchTopic(db, topic.id);
      return true;
    }
    const message: Message = { message_id: delivery_id, role: "assistant", text: notice ? "" : text, status: "final",
      ...(notice ? { reply_status: { [notice.kind]: text } } : {}),
      ...(attachments?.length ? { attachments } : {}) };
    const inserted = await db.query("INSERT INTO messages (id, topic_id, data) VALUES ($1, $2, $3) ON CONFLICT (id) DO NOTHING",
      [delivery_id, topic.id, message]);
    if (!inserted.rowCount) conflict("该消息 ID 已用于其他记录。");
    await touchTopic(db, topic.id);
    return true;
  }
  const item: InboxItem = { inbox_id: delivery_id, profile_id: profileId(profile_ref), title: title ?? inboxTitle(text.trim() || attachments?.[0]?.name || ""),
    text, ...(attachments?.length ? { attachments } : {}), created_at: new Date().toISOString() };
  await db.query("INSERT INTO inbox (id, profile_ref, data) VALUES ($1, $2, $3)", [item.inbox_id, profile_ref, item]);
  await queueInboxPush(db, item.inbox_id);
  return true;
}
