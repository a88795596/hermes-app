import { normalizeTurnOutcome, type CanonicalAdmission, type CanonicalProjection } from '@hermes-mobile/hermes-adapter';
import { MAX_MESSAGE_PROCESS_TEXT_BYTES, type ConnectorEvent } from '@hermes-mobile/protocol';
import { addProcessText, redactProcessText, removeStreamedCommentary, updateProcessTool } from './message-process.js';
import type { Cursor, Turn } from './spool.js';
import { boundedText, stableId } from './wire.js';

const maxReasoningBytes = 2 * MAX_MESSAGE_PROCESS_TEXT_BYTES;

function outcomeStatus(outcome: ReturnType<typeof normalizeTurnOutcome>): Turn['status'] {
  return outcome === 'completed' ? 'final' : outcome;
}

export function receiptStatus(receipt: CanonicalAdmission): Turn['status'] {
  if (receipt.status === 'terminal') return outcomeStatus(normalizeTurnOutcome(receipt.outcome));
  if (receipt.status === 'started') return 'streaming';
  return receipt.status;
}

export function assistantMessage(turn: Turn, key: string[]): Extract<ConnectorEvent, { type: 'message' }> | undefined {
  const warning = turn.replyStatus?.warning;
  const progress = turn.status === 'streaming' ? turn.replyStatus?.progress : undefined;
  if (!turn.text && !turn.process?.length && !turn.attachments?.length && !warning && !turn.replyStatus?.progress) return;
  return {
    type: 'message', event_id: stableId([turn.topicId, 'message', ...key]), topic_id: turn.topicId,
    message_id: turn.replyMessageId ?? stableId([turn.topicId, 'message', turn.admissionId]),
    text: turn.text, status: turn.status === 'streaming' ? 'streaming' : 'final',
    ...(turn.process?.length ? { process: turn.process } : {}),
    ...(warning || progress ? { reply_status: { ...(warning && { warning }), ...(progress && { progress }) } } : {}),
    ...(turn.attachments?.length ? { attachments: turn.attachments } : {}),
    ...(turn.submissionId ? { submission_id: turn.submissionId } : {}),
  };
}

export function reusedReplyText(turn: Turn | undefined, text: string | undefined): string | undefined {
  if (!turn?.replyMessageId || !text) return text;
  const commentary = boundedText(redactProcessText(text).trim(), MAX_MESSAGE_PROCESS_TEXT_BYTES);
  return turn.process?.some((step) => step.kind === 'commentary' && step.text === commentary) ? text : undefined;
}

type TurnEvent = Extract<CanonicalProjection, { admissionId?: string }>;
type PendingState = { reasoning: Map<string, string>; errors: Map<string, string> };

export function projectTurn(session: PendingState, projection: TurnEvent, existing: Turn | undefined,
  topicId: string, admissionId: string, cursor: Cursor, hasIntent: (submission: string) => boolean) {
  const statusUpdate = projection.type === 'status.update' || projection.type === 'agent.step';
  const applied = existing?.replyStatus?.cursor;
  // 思考分块会延迟回放游标落盘，状态帧仍按已写入的序号去重。
  if (statusUpdate && applied?.epoch === cursor.epoch && BigInt(applied.sequence) >= BigInt(cursor.sequence)) {
    return;
  }
  if (projection.type === 'reasoning.delta' && existing?.submissionId
    && !['final', 'failed', 'cancelled'].includes(existing.status)) {
    // 保留完整思考块以隐藏跨增量的凭据，重连从上一条已持久化事件补拉。
    const value = (session.reasoning.get(admissionId) ?? '') + projection.text;
    session.reasoning.set(admissionId, boundedText(value, maxReasoningBytes));
    return;
  }
  const previousText = existing?.text ?? '';
  let text = previousText;
  let process = existing?.process;
  let replyStatus = statusUpdate ? { ...existing?.replyStatus, cursor } : existing?.replyStatus;
  let status: Turn['status'] = 'streaming';
  let publishMessage = false;
  let submissionId = existing?.submissionId ?? null;
  let turnError: string | undefined;
  if (projection.type !== 'message.start' && projection.type !== 'reasoning.delta' && !statusUpdate) {
    const reasoning = session.reasoning.get(admissionId);
    if (reasoning) {
      session.reasoning.delete(admissionId);
      process = addProcessText(process, 'reasoning', redactProcessText(reasoning));
      publishMessage = process !== existing?.process;
    }
  }
  if (projection.type === 'status.update') {
    const warning = boundedText(redactProcessText(projection.text).trim(), MAX_MESSAGE_PROCESS_TEXT_BYTES);
    if (warning && warning !== replyStatus?.warning) {
      replyStatus = { ...replyStatus, warning };
      publishMessage = true;
    }
  } else if (projection.type === 'agent.step') {
    const progress = `Hermes 正在回复… · 第 ${projection.iteration} 轮迭代`;
    if (progress !== replyStatus?.progress) {
      replyStatus = { ...replyStatus, progress };
      publishMessage = true;
    }
  } else if (projection.type === 'message.delta' && projection.text) {
    text = previousText + projection.text;
    publishMessage = true;
  } else if (projection.type === 'message.interim') {
    process = addProcessText(process, 'commentary', redactProcessText(projection.text));
    if (projection.alreadyStreamed) text = removeStreamedCommentary(text, projection.text);
    publishMessage = text !== previousText || process !== existing?.process;
  } else if (projection.type === 'reasoning.available') {
    process = addProcessText(process, 'reasoning', redactProcessText(projection.text));
    publishMessage = process !== existing?.process;
  } else if (projection.type === 'tool.start' || projection.type === 'tool.complete') {
    if (projection.type === 'tool.start' && text) {
      // 原版网关将已经流式发送的阶段说明放在工具启动前的文本增量里。
      process = addProcessText(process, 'commentary', redactProcessText(text));
      text = '';
    }
    process = updateProcessTool(process, projection.toolId, projection.name, projection.status);
    publishMessage = text !== previousText || process !== existing?.process;
  } else if (projection.type === 'message.complete') {
    const provided = projection.submissionId;
    if (!submissionId && provided && hasIntent(provided)) submissionId = provided;
    status = outcomeStatus(projection.outcome);
    // 已展示的内容可能位于插话前的气泡，避免把它复制到新气泡。
    text = projection.responseReused ? previousText || reusedReplyText(existing, projection.text) || ''
      : projection.text || previousText;
    if (!process?.some((step) => step.kind === 'reasoning')) {
      process = addProcessText(process, 'reasoning', projection.reasoning && redactProcessText(projection.reasoning));
    }
    const capturedError = session.errors.get(admissionId);
    if (status === 'final' || status === 'failed' || status === 'cancelled') session.errors.delete(admissionId);
    if (status === 'failed') {
      turnError = projection.error ?? capturedError ?? (text ? undefined : 'Hermes 报告执行失败');
    } else if (status === 'unknown') {
      turnError = projection.error ?? capturedError ?? 'Hermes 无法确认执行结果';
    }
    publishMessage = true;
  }
  if (projection.type === 'reasoning.delta' || (existing && ['final', 'failed', 'cancelled'].includes(existing.status))) return;
  const turn: Turn = { topicId, admissionId, submissionId, text, status, process, replyStatus,
    replyMessageId: existing?.replyMessageId };
  return { turn, publishMessage, turnError };
}
