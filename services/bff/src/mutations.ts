import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { compressionCommand, DEFAULT_TOPIC_TITLE, isReadOnlyChatCommand, topicTitlePreview } from "@hermes-mobile/protocol";
import type { Command, Control, Message, ModelSelectionRequest, ReasoningEffort, Topic } from "@hermes-mobile/protocol";
import type { PoolClient } from "pg";
import { storeAttachment, type ValidatedUpload } from "./attachments.js";
import { profileId, topicData, topicRow } from "./projections.js";
import { ApiError, conflict, missing } from "./validation.js";

type CommandRow = { payload: Command; receipt: unknown };

async function prior<T>(db: PoolClient, id: string, kind: Command["kind"], target: string, body: object) {
  const { rows } = await db.query<CommandRow>("SELECT payload, receipt FROM commands WHERE id = $1", [id]);
  const existing = rows[0];
  if (!existing) return;
  const payload = existing.payload;
  const { title, auto_title, control_id } = existing.receipt as { title?: string; auto_title?: boolean; control_id?: string };
  const existingBody = payload.kind === "create" ? { ...payload.body, title: auto_title ? undefined : title }
    : { ...payload.body };
  if (payload.kind === "submit" && "steer_if_running" in existingBody) delete existingBody.steer_if_running;
  const existingTarget = payload.kind === "create" ? payload.profile_ref
    : payload.kind === "respond" ? control_id : payload.topic_id;
  if (payload.kind !== kind || existingTarget !== target || !isDeepStrictEqual(existingBody, body)) {
    conflict("此请求 ID 已用于另一项操作。");
  }
  return existing.receipt as T;
}

async function enqueue(db: PoolClient, payload: Command, receipt: object) {
  await db.query("INSERT INTO commands (id, topic_id, payload, receipt) VALUES ($1, $2, $3, $4)",
    [payload.command_id, payload.topic_id, payload, receipt]);
}

export async function createTopic(db: PoolClient, requestId: string, profile: string, title?: string) {
  const saved = await prior<Topic>(db, requestId, "create", profile, { request_id: requestId, title });
  if (saved) return topicData(await topicRow(db, requestId, new Set([profile])));
  const autoTitle = title === undefined;
  const row = await db.query<Parameters<typeof topicData>[0]>(
    "INSERT INTO topics (id, profile_ref, title, auto_title) VALUES ($1, $2, $3, $4) RETURNING *",
    [requestId, profile, title ?? DEFAULT_TOPIC_TITLE, autoTitle],
  );
  const topic = topicData(row.rows[0]);
  await enqueue(db, { type: "command", command_id: requestId, topic_id: topic.topic_id,
    profile_ref: profile, kind: "create", body: { request_id: requestId } }, { ...topic, auto_title: autoTitle });
  return topic;
}

export async function setTopicArchived(db: PoolClient, refs: Set<string>, id: string, archived: boolean) {
  const row = await topicRow(db, id, refs);
  if (row.archived !== archived) await db.query("UPDATE topics SET archived = $2 WHERE id = $1", [id, archived]);
  return topicData({ ...row, archived });
}

export async function touchTopic(db: PoolClient, topicId: string) {
  await db.query("UPDATE topics SET updated_at = clock_timestamp() WHERE id = $1", [topicId]);
}

function requireReady(row: Awaited<ReturnType<typeof topicRow>>) {
  if (row.status !== "ready" || !row.session_id) throw new ApiError(409, "TOPIC_NOT_READY", "话题尚未就绪。");
  return row.session_id;
}

async function requireIdle(db: PoolClient, topicId: string, message: string) {
  const { rowCount } = await db.query(`SELECT 1 FROM submissions WHERE topic_id = $1
    AND data->>'status' IN ('accepted', 'queued', 'streaming') LIMIT 1`, [topicId]);
  if (rowCount) throw new ApiError(409, "TOPIC_BUSY", message);
}

// A bare /moa only prints usage. With a prompt, Hermes sets the model for its
// next turn before returning that prompt to the client for durable submission.
export function isMoaTurn(command: string) {
  return /^\/moa[ \t]/iu.test(command) && /[^ \t]/u.test(command.slice(4));
}

async function requireNoPendingMoa(db: PoolClient, topicId: string, allowRecovery = false) {
  const { rows } = await db.query<{ status: string | null }>(`SELECT result->>'status' AS status
    FROM commands WHERE topic_id = $1 AND receipt ? 'moa_turn'
    AND (result IS NULL OR (NOT $2::boolean AND result->>'status' = 'unknown'))
    LIMIT 1`, [topicId, allowRecovery]);
  if (rows.length) throw new ApiError(409, "NATIVE_COMMAND_PENDING", rows[0].status === "unknown"
    ? "Hermes 尚未确认 /moa 的一次性模型设置。请核对话题后重新发送 /moa 和要执行的提示词。"
    : "正在为 /moa 提交提示词，请稍后再操作。");
}

// Use the same expression in PostgreSQL and the request/receipt checks so a
// disconnected session mutation holds its topic until the owner confirms it.
export const contextCommand = new RegExp(
  "^/(compress|compact|undo|retry|new|reset|branch|fork)([ \t]|$)|^/rewind[ \t]+(#[1-9][0-9]*|fork)[ \t]+", "i",
);

async function requireNoPendingContextCommand(db: PoolClient, topicId: string,
  options: { readOnly?: boolean; continueTurn?: boolean; recoverMoa?: boolean } = {}) {
  const pending = await db.query(`SELECT 1 FROM commands WHERE topic_id = $1
    AND payload->>'kind' = 'native_command'
    AND (payload->'body'->>'command') ~* $2
    AND (result IS NULL OR result->>'status' = 'unknown')
    AND NOT ($3::boolean AND (payload->'body'->>'command') ~* $4)
    AND NOT ($5::boolean AND COALESCE(result->>'stable_compression_route', '') = 'true')
    LIMIT 1`, [topicId, contextCommand.source, !!options.readOnly, compressionCommand.source, !!options.continueTurn]);
  if (pending.rowCount) throw new ApiError(409, "NATIVE_COMMAND_PENDING", "Hermes 仍在处理上下文命令，请查看原请求的执行结果，确认后再继续。");
  await requireNoPendingMoa(db, topicId, options.recoverMoa);
}

async function requireSettledCommands(db: PoolClient, topicId: string, reset: boolean) {
  // 原生 /new 会先中断已受理的回复；只有未确认的写入必须先完成。
  if (!reset) await requireIdle(db, topicId, "请等当前回复结束后再修改会话上下文。");
  const pending = await db.query(`SELECT 1 FROM commands WHERE topic_id = $1 AND
    (result IS NULL OR (result->>'status' = 'unknown' AND payload->>'kind' IN ('submit', 'select_model', 'select_reasoning', 'respond')))
    LIMIT 1`, [topicId]);
  if (pending.rowCount) throw new ApiError(409, "NATIVE_COMMAND_PENDING", "会话仍有未确认的操作，请查看原请求的执行结果，确认后再修改上下文。");
}

export async function submit(db: PoolClient, refs: Set<string>, topicId: string, submissionId: string, text: string,
  attachments: ValidatedUpload[], attachmentsSupported: boolean, nativePromptDisplay?: string) {
  const row = await topicRow(db, topicId, refs);
  const body = { submission_id: submissionId, text,
    ...(nativePromptDisplay === undefined ? {} : { display: nativePromptDisplay }),
    ...(attachments.length && { attachments: attachments.map(({ reference }) => reference) }) };
  const saved = await prior<Message>(db, submissionId, "submit", topicId, body);
  if (saved) return saved;
  const sessionId = requireReady(row);
  await requireNoPendingContextCommand(db, topicId, { continueTurn: true });
  if (attachments.length && !attachmentsSupported) {
    throw new ApiError(409, "ATTACHMENTS_UNAVAILABLE", "更新 Hermes 连接器后可发送附件。");
  }
  const displayed = nativePromptDisplay ?? text;
  if (row.auto_title && row.title === DEFAULT_TOPIC_TITLE) {
    await db.query(`UPDATE topics SET title = $2 WHERE id = $1 AND NOT EXISTS
      (SELECT 1 FROM submissions WHERE topic_id = $1)`, [topicId, topicTitlePreview(displayed.trim() || attachments[0]?.reference.name || "")]);
  }
  const files = [];
  for (const attachment of attachments) {
    files.push(await storeAttachment(db, randomUUID(), row.profile_ref, attachment));
  }
  const message: Message = { message_id: randomUUID(), role: "user", text: displayed, status: "accepted", submission_id: submissionId,
    ...(files.length && { attachments: files }) };
  await db.query("INSERT INTO messages (id, topic_id, data) VALUES ($1, $2, $3)", [message.message_id, topicId, message]);
  await db.query("INSERT INTO submissions (id, topic_id, message_id, data) VALUES ($1, $2, $3, $4)",
    [submissionId, topicId, message.message_id, { status: "accepted" }]);
  await enqueue(db, { type: "command", command_id: submissionId, topic_id: topicId, profile_ref: row.profile_ref,
    session_id: sessionId, kind: "submit", body: nativePromptDisplay === undefined ? { ...body, steer_if_running: true } : body }, message);
  await touchTopic(db, topicId);
  return message;
}

export async function interrupt(db: PoolClient, refs: Set<string>, topicId: string, requestId: string, submissionId: string) {
  const row = await topicRow(db, topicId, refs);
  const receipt = { status: "accepted" as const };
  const body = { submission_id: submissionId };
  const saved = await prior<typeof receipt>(db, requestId, "interrupt", topicId, body);
  if (saved) return saved;
  const sessionId = requireReady(row);
  await requireNoPendingMoa(db, topicId);
  const { rowCount } = await db.query(
    "SELECT id FROM submissions WHERE id = $1 AND topic_id = $2 AND data->>'status' = 'streaming'", [submissionId, topicId],
  );
  if (!rowCount) throw new ApiError(409, "NO_ACTIVE_SUBMISSION", "这条消息已不在处理中。");
  await enqueue(db, { type: "command", command_id: requestId, topic_id: topicId, profile_ref: row.profile_ref,
    session_id: sessionId, kind: "interrupt", body }, receipt);
  return receipt;
}

export async function requestModel(
  db: PoolClient, refs: Set<string>, topicId: string, requestId: string, selection?: ModelSelectionRequest,
) {
  const row = await topicRow(db, topicId, refs);
  const kind = selection ? "select_model" : "model_options";
  const receipt = { status: "pending" as const };
  const saved = await prior<typeof receipt>(db, requestId, kind, topicId, selection ?? {});
  if (saved) return saved;
  await requireNoPendingContextCommand(db, topicId);
  const envelope = { type: "command" as const, command_id: requestId, topic_id: row.id, profile_ref: row.profile_ref,
    session_id: requireReady(row) };
  if (selection) await requireIdle(db, topicId, "请等当前回复结束后再切换模型。");
  await enqueue(db, selection ? { ...envelope, kind: "select_model", body: selection }
    : { ...envelope, kind: "model_options", body: {} }, receipt);
  return receipt;
}

export async function requestReasoning(db: PoolClient, refs: Set<string>, topicId: string, requestId: string,
  effort: ReasoningEffort | null, connection: "ready" | "offline" | "legacy") {
  const row = await topicRow(db, topicId, refs);
  const body = { effort };
  const receipt = { status: "pending" as const, was_unconfirmed: row.reasoning_status === "unknown" };
  const saved = await prior<typeof receipt>(db, requestId, "select_reasoning", topicId, body);
  if (saved) return { status: saved.status };
  await requireNoPendingContextCommand(db, topicId);
  const session_id = requireReady(row);
  if (connection === "offline") throw new ApiError(503, "CONNECTOR_OFFLINE", "请连接 Hermes 后重试。");
  if (connection === "legacy") throw new ApiError(503, "REASONING_UNAVAILABLE", "请更新 Hermes 连接器以切换思考强度。");
  if (row.reasoning_status === "pending") throw new ApiError(409, "REASONING_PENDING", "Hermes 仍在处理上一次思考强度切换。");
  await requireIdle(db, topicId, "请等当前回复结束后再切换思考强度。");
  await enqueue(db, { type: "command", command_id: requestId, topic_id: row.id, profile_ref: row.profile_ref,
    session_id, kind: "select_reasoning", body }, receipt);
  await db.query("UPDATE topics SET reasoning_status = 'pending', updated_at = clock_timestamp() WHERE id = $1", [topicId]);
  return { status: receipt.status };
}

export async function requestNativeCommand(db: PoolClient, refs: Set<string>, topicId: string, requestId: string,
  command: string, connection: "ready" | "offline" | "legacy", approval?: "once" | "always", confirmationId?: string) {
  const row = await topicRow(db, topicId, refs);
  const body = { command, ...(approval === undefined ? {} : { approval }), ...(confirmationId && { confirmation_id: confirmationId }) };
  const receipt = { status: "pending" as const };
  const saved = await prior<typeof receipt>(db, requestId, "native_command", topicId, body);
  if (saved) return { status: saved.status };
  const session_id = requireReady(row);
  if (connection === "offline") throw new ApiError(503, "CONNECTOR_OFFLINE", "请连接 Hermes 后重试。");
  if (connection === "legacy") throw new ApiError(503, "NATIVE_COMMANDS_UNAVAILABLE", "请更新 Hermes 连接器以使用原生命令。");
  const moa = isMoaTurn(command);
  await requireNoPendingContextCommand(db, topicId, { readOnly: isReadOnlyChatCommand(command), recoverMoa: moa });
  if (moa || contextCommand.test(command)) {
    await requireSettledCommands(db, topicId, /^\/(?:new|reset)(?:[ \t]|$)/iu.test(command));
  }
  await enqueue(db, { type: "command", command_id: requestId, topic_id: row.id, profile_ref: row.profile_ref,
    session_id, kind: "native_command", body }, moa ? { ...receipt, moa_turn: true } : receipt);
  return receipt;
}

export async function respond(db: PoolClient, refs: Set<string>, controlId: string, responseId: string, answer: string) {
  const { rows } = await db.query<{ topic_id: string; data: Control }>("SELECT topic_id, data FROM controls WHERE id = $1", [controlId]);
  const control = rows[0];
  if (!control) missing("交互请求");
  const row = await topicRow(db, control.topic_id, refs);
  const body = { control_id: controlId, response_id: responseId, answer };
  const saved = await prior<{ status: "responding" }>(db, responseId, "respond", controlId, body);
  if (saved) return { topicId: row.id, result: { status: saved.status } };
  await requireNoPendingContextCommand(db, row.id, { continueTurn: true });
  const sessionId = requireReady(row);
  if (control.data.status !== "pending") throw new ApiError(409, "CONTROL_ALREADY_HANDLED", "此请求已不再等待答复。");
  if (control.data.kind === "approval" && !control.data.choices.includes(answer)) {
    throw new ApiError(422, "VALIDATION_FAILED", "请从给定的审批选项中选择。");
  }
  const result = { status: "responding" as const };
  await db.query("UPDATE controls SET data = $2 WHERE id = $1", [controlId, { ...control.data, ...result }]);
  await enqueue(db, { type: "command", command_id: responseId, topic_id: row.id, profile_ref: row.profile_ref,
    session_id: sessionId, kind: "respond", body }, { ...result, control_id: controlId });
  await touchTopic(db, row.id);
  return { topicId: row.id, result };
}

export function findProfile(refs: Set<string>, id: string) {
  const ref = [...refs].find((ref) => profileId(ref) === id);
  if (!ref) missing("配置档案");
  return ref;
}
