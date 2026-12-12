import { canonicalInteger, parseCanonicalEvent, parseSessionSnapshot, type SessionSnapshot } from '@hermes-mobile/hermes-adapter';
import { GatewayRefusal, type Gateway, type JsonObject } from './gateway.js';
import type { Binding, Cursor } from './spool.js';

type RecoveringSession = { gateway: Gateway; binding: Binding; cursor?: Cursor };

// 订阅前补拉增量，订阅期间收到的实时事件留给快照水位划分。每次 RPC 后重新校验所有权。
export async function replaySession({ gateway, binding, cursor }: RecoveringSession, current: () => boolean,
  apply: (frame: JsonObject) => void) {
  const replay = await gateway.rpc('session.events.since', {
    session_id: binding.sessionId,
    ...(cursor && { replay_epoch: cursor.epoch }),
    last_sequence: canonicalInteger(cursor?.sequence ?? '0'),
  });
  if (!Array.isArray(replay.events) || typeof replay.snapshot_required !== 'boolean') {
    throw new Error('Hermes 回放响应无效');
  }
  if (!current()) throw new GatewayRefusal(4001, 'session_identity_mismatch');
  if (!replay.snapshot_required) {
    for (const params of replay.events) apply({ jsonrpc: '2.0', method: 'event', params });
  }
  const snapshot = parseSessionSnapshot(await gateway.rpc('session.resume', {
    session_id: binding.sessionId, omit_messages: true,
  }));
  if (!current()) throw new GatewayRefusal(4001, 'session_identity_mismatch');
  return snapshot;
}

export function replayThroughSnapshot(frames: JsonObject[], snapshot: SessionSnapshot, apply: (frame: JsonObject) => void) {
  const later: JsonObject[] = [];
  for (const frame of frames) {
    const event = parseCanonicalEvent(frame);
    if (event && event.type !== 'session.replay_gap' && event.replayEpoch === snapshot.replayEpoch &&
      BigInt(event.sequence) <= BigInt(snapshot.lastSequence)) {
      apply(frame);
    } else {
      later.push(frame);
    }
  }
  return later;
}
