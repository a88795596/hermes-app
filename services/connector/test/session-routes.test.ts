import assert from 'node:assert/strict';
import test from 'node:test';
import { projectTurn } from '../src/canonical-projection.js';
import { SessionRoutes } from '../src/session-routes.js';
import type { Binding, Turn } from '../src/spool.js';

test('会话按档案和 ID 定位，替换路由和断开档案同步清空旧索引', () => {
  const routes = new SessionRoutes<{ binding: Binding }>();
  for (const profile of ['work', 'home']) {
    for (let i = 0; i < 1_000; i++) {
      routes.set({ binding: { profileRef: profile, profileId: profile, topicId: profile + i, sessionId: String(i) } });
    }
  }
  const previous = routes.get('home999')!;
  assert.equal(routes.lookup('home', '999'), previous);
  assert.equal(routes.lookup('work', '999'), routes.get('work999'));
  assert.equal(routes.lookup('home', 999), undefined);
  assert.throws(() => routes.set({ binding: { ...previous.binding, topicId: 'other' } }));
  const replacement = { binding: { ...previous.binding, sessionId: 'new' } };
  routes.set(replacement);
  assert.equal(routes.lookup('home', '999'), undefined);
  assert.equal(routes.lookup('home', 'new'), replacement);
  routes.deleteProfile('work');
  assert.equal(routes.get('work999'), undefined);
  assert.equal(routes.lookup('work', '999'), undefined);
  assert.equal(routes.lookup('home', 'new'), replacement);
  routes.clear();
  assert.equal(routes.lookup('home', 'new'), undefined);
});

test('相同或乱序的进度帧不重复发布，终态忽略迟到的增量', () => {
  const state = { reasoning: new Map<string, string>(), errors: new Map<string, string>() };
  const turn: Turn = { topicId: 'topic', admissionId: 'a', submissionId: 's', text: '', status: 'streaming' };
  const progress = (sequence: string, current: Turn) => projectTurn(state, { type: 'agent.step', iteration: Number(sequence) },
    current, 'topic', 'a', { epoch: 'first', sequence }, () => false);
  const first = progress('2', turn)!;
  assert.ok(first.publishMessage);
  assert.equal(progress('1', first.turn), undefined);
  assert.equal(progress('2', first.turn), undefined);
  const final = projectTurn(state, { type: 'message.complete', text: '完成', outcome: 'completed', responseReused: false },
    first.turn, 'topic', 'a', { epoch: 'first', sequence: '3' }, () => false)!;
  assert.equal(final.turn.status, 'final');
  assert.equal(projectTurn(state, { type: 'message.delta', text: '迟到' }, final.turn,
    'topic', 'a', { epoch: 'first', sequence: '4' }, () => false), undefined);
  assert.equal(final.turn.text, '完成');
});
