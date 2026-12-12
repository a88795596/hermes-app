import type { ConnectorFrame } from "@hermes-mobile/protocol";
import { ApiError } from "./validation.js";

export function sqlState(error: unknown): string | undefined {
  const code = error instanceof Error && "code" in error ? error.code : undefined;
  return typeof code === "string" && /^[A-Z0-9]{5}$/u.test(code) ? code : undefined;
}

// 只从通过校验的消息中提取类型和 UUID。数据库错误详情可能包含凭据或消息正文。
export function frameFailure(error: unknown, frame: ConnectorFrame | undefined) {
  return {
    code: error instanceof ApiError ? error.code : "CONNECTOR_FRAME_FAILED",
    sqlstate: sqlState(error),
    event_type: frame?.type,
    ...(frame && "topic_id" in frame && { topic_id: frame.topic_id }),
    ...(frame && "event_id" in frame && { event_id: frame.event_id }),
    ...(frame && "command_id" in frame && { command_id: frame.command_id }),
    ...(frame && "request_id" in frame && { request_id: frame.request_id }),
    ...(frame && "submission_id" in frame && { submission_id: frame.submission_id }),
    ...(frame && "message_id" in frame && { message_id: frame.message_id }),
  };
}
