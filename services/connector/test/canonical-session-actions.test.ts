import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { parseSessionSnapshot } from '@hermes-mobile/hermes-adapter';
import type { Command } from '@hermes-mobile/protocol';
import { executeHistoryMutation, prepareHistoryMutation } from '../src/canonical-history.js';
import { executeSessionAction, QueueActions, queueMenu, replaceQueueEntry, sideTaskCompletion } from '../src/canonical-session-actions.js';
import { type Gateway, type JsonObject } from '../src/gateway.js';
import { deliveryInstructions } from '../src/delivery-context.js';
import { NativeCommandFailure } from '../src/native-commands.js';

const binding = { sessionId: 'parent', profileId: 'home', profileRef: 'default', topicId: randomUUID() };
const snapshot = { session_id: 'parent', stored_session_id: 'parent', authority_epoch: 1, replay_epoch: 'epoch', last_sequence: 0,
  subscription_id: 'subscription', execution_generation: 3, revision: 8, running: false, pending: [], prompts: [] };
function gateway(rpc: (name: string, args: JsonObject) => unknown): Gateway {
  return { identity: { authorityEpoch: '1', instanceId: 'worker', profileId: 'home' }, rpc: async (name, args) => rpc(name, args) } as Gateway;
}
const request = (command: string, confirmation_id?: string): Extract<Command, { kind: 'native_command' }> => ({
  type: 'command', command_id: randomUUID(), topic_id: binding.topicId, profile_ref: 'default', session_id: 'parent',
  kind: 'native_command', body: { command, ...(confirmation_id && { approval: 'once', confirmation_id }) },
});
const row = (id: string, source = 'gui') => ({ ref: { session_id: 'parent', profile_id: 'home' }, admission_id: 'admitted-' + id,
  input_id: id, text: id + '\n\n' + deliveryInstructions('default', 'parent'), controls: source === 'gui' ? ['replace'] : [],
  sequence: 1, status: 'queued', outcome: null, execution_generation: null, authority_epoch: 1 });

test('后台任务和旁问返回任务编号，独立完成事件包含答案', async () => {
  for (const [name, method, event] of [['btw', 'prompt.btw', 'btw.complete'], ['bg', 'prompt.background', 'background.complete']]) {
    const remote = gateway((verb, params) => {
      assert.equal(verb, method); assert.deepEqual(params, { session_id: 'parent', text: '问题' });
      return { task_id: 'task_1' };
    });
    assert.match((await executeSessionAction(remote, 'parent', name, '问题', 'id')).native_result.output, /task_1/);
    assert.match(sideTaskCompletion({ sessionId: 'parent', type: event, replayEpoch: 'e', sequence: '3',
      payload: { task_id: 'task_1', text: '完整结果', question: '问题' } })!, /完整结果/);
  }
});

test('运行中 steer 只在明确未送达时转为下轮输入', async () => {
  const send = (result: JsonObject) => executeSessionAction(gateway((method, params) => {
    if (method === 'session.resume') return { ...snapshot, running: true };
    assert.equal(method, 'session.steer'); assert.equal(params.execution_generation, 3);
    return { text: '补充', execution_generation: 3, authority_epoch: 1, ...result };
  }), 'parent', 'steer', '补充', 'id');
  assert.equal((await send({ status: 'queued' })).native_prompt, undefined);
  assert.deepEqual((await send({ status: 'rejected', delivered: false })).native_prompt, { text: '补充', display: '补充' });
  await assert.rejects(send({ status: 'rejected' }), (error: NativeCommandFailure) => error.status === 'unknown');
  await assert.rejects(executeSessionAction(gateway(() => ({})), 'parent', 'queue', 'move 2 1', 'id'), /通道/);
  assert.deepEqual((await executeSessionAction(gateway(() => ({})), 'parent', 'queue', 'add 　clear', 'id')).native_prompt,
    { text: 'clear', display: 'clear' });
});

test('文件检查点的列表、差异和带空格路径恢复调用原生方法，子代理输出按会话脱敏', async () => {
  const remote = gateway((method, args) => {
    assert.equal(args.session_id, 'parent');
    if (method === 'rollback.list') return { enabled: true, checkpoints: [{ hash: 'abcd', message: '更新' }] };
    if (method === 'rollback.diff') { assert.equal(args.hash, '2'); return { diff: '修改', stat: '1 file' }; }
    if (method === 'rollback.restore') {
      assert.deepEqual(args, { session_id: 'parent', hash: 'abcd', file_path: 'folder/my file', all: true });
      return { success: true, restored_to: 'abcd' };
    }
    if (method === 'subagent.list') return { subagents: [{ status: 'active', goal: '检查' }] };
    if (method === 'process.list') return { processes: [{ session_id: 'proc', command: 'API_KEY=credential' }] };
    throw Error(method);
  });
  for (const [arg, sample] of [['list', '更新'], ['diff 2', '修改'], ['abcd folder/my file --all', '已恢复']]) {
    assert.ok((await executeSessionAction(remote, 'parent', 'rollback', arg, 'id')).native_result.output.includes(sample));
  }
  assert.match((await executeSessionAction(remote, 'parent', 'agents', '', 'id')).native_result.output, /检查[\s\S]*API_KEY=\[已隐藏\]/);
});

test('回退选择只回填原文，发送时按行号回退，分支只复制选中轮之前的历史', async () => {
  const raw = { ...snapshot, messages: [{ role: 'user', row_id: 1, content: '第一条' },
    { role: 'assistant', row_id: 7, content: '答复' }, { role: 'user', row_id: 8, content: '第二条' }] };
  const current = parseSessionSnapshot(raw);
  const prepare = (args: string) => prepareHistoryMutation('rewind', args, raw, current, 'default');
  assert.match((prepare('') as { output: string }).output, /2\. 第二条/);
  assert.equal((prepare('2') as { prefill: string }).prefill, '/rewind #8 第二条');
  assert.throws(() => prepareHistoryMutation('rewind', 'fork 2', raw, current, 'default', '/rewind 　fork 2'), /请使用/);
  assert.throws(() => prepareHistoryMutation('rewind', '#8 改动', raw, current, 'default', '/rewind 　#8 改动'), /请使用/);
  assert.throws(() => prepare('#8 　'), /请输入修改后的文本/);
  const edit = prepare('#8 　修改版　');
  assert.ok('action' in edit);
  const result = await executeHistoryMutation(gateway((name, args) => {
    assert.equal(name, 'session.mutate'); assert.deepEqual(args.payload, { target_message_id: 8 });
    return { session_id: 'parent', revision: 9, execution_generation: 4, operation: 'rewind', target_message: { id: 8 }, rewound_count: 1 };
  }), 'parent', 'id', edit);
  assert.deepEqual(result.native_prompt, { text: '修改版', display: '修改版' });
  const fork = prepare('fork 2'); assert.ok('action' in fork);
  const branch = await executeHistoryMutation(gateway((name, args) => {
    if (name === 'session.mutate') {
      assert.deepEqual(args.payload, { through_message_id: 7 });
      return { session_id: 'parent', revision: 9, execution_generation: 3, operation: 'branch', copied_messages: 2, branched_session_id: 'child' };
    }
    assert.equal(name, 'session.resume'); assert.deepEqual(args, { session_id: 'child', display_projection: true });
    return { ...snapshot, session_id: 'child', stored_session_id: 'child', info: { title: '分支' },
      display_messages: [{ role: 'user', text: '第一条\n\n' + deliveryInstructions('default', 'parent') }, { role: 'assistant', text: '答复' }] };
  }), 'parent', 'id', fork);
  assert.deepEqual(branch.native_result.branch, { topic_id: 'id', session_id: 'child', title: '分支', prefill: '第二条',
    history: [{ role: 'user', text: '第一条' }, { role: 'assistant', text: '答复' }] });
  const first = prepare('fork 1'); assert.ok('action' in first && first.action.operation === 'branch' && first.action.fresh);
  assert.throws(() => prepare('#99 不存在'), /找不到/);
});

test('队列按原受理编号二次确认，后到及别的话题不受影响；替换只开放原生广告的 App 行', async () => {
  let pending = [row('one'), row('two', 'tool')];
  const cancelled: unknown[] = [];
  const remote = gateway((method, args) => {
    if (method === 'session.resume') return { ...snapshot, pending };
    if (method === 'prompt.cancel') {
      cancelled.push(args.admission_id);
      return { ...row('two'), admission_id: args.admission_id, status: 'terminal', outcome: 'cancelled' };
    }
    if (method === 'prompt.replace_queued') {
      assert.equal(args.admission_id, 'admitted-one'); assert.equal(args.text, '修改');
      return { ...row('new'), admission_id: 'replacement' };
    }
    throw Error(method);
  });
  const actions = new QueueActions();
  const prep = (cmd: ReturnType<typeof request>, args: string, other = binding) =>
    actions.prepare(remote, other, cmd, args, sub => sub === 'one', () => {});
  const menu = { name: 'queue', category: '会话', supported: true, aliases: [], description: '队列' };
  assert.ok((await queueMenu(remote, 'parent', () => false, menu)).subcommands?.includes('rm'));
  assert.ok(!(await queueMenu(remote, 'parent', () => false, menu)).subcommands?.includes('edit'));
  const cmd = request('/q rm 2');
  const decision = await prep(cmd, 'rm 2');
  assert.ok('confirmation' in decision && decision.confirmation?.includes('停止该条执行'));
  assert.ok(!decision.confirmation?.includes('投递文件'));
  pending = [row('one'), row('new')];
  const approved = request('/q rm 2', cmd.command_id);
  await assert.rejects(prep(approved, 'rm 2', { ...binding, topicId: randomUUID() }), /失效/);
  await prep(approved, 'rm 2'); assert.deepEqual(cancelled, ['admitted-two']);
  await assert.rejects(prep(approved, 'rm 2'), /失效/);
  await assert.rejects(prep(request('/q edit　1　修改'), 'edit　1　修改'), /请按队列/);
  const edit = await prep(request('/q edit 1 　修改　'), 'edit 1 　修改');
  assert.ok('previousSubmission' in edit);
  assert.deepEqual((await replaceQueueEntry(remote, binding, 'id', edit)).queue_replacement,
    { previous_submission_id: 'one', submission_id: 'id', admission_id: 'replacement', text: '修改' });
  await assert.rejects(prep(request('/q edit 2 xxx'), 'edit 2 xxx'), /不支持/);
});


test('已有排队消息只有在所有者广告转交且当前回合可接收时才能作为补充送达', async () => {
  const item = { ...row('one'), controls: ['steer'] };
  const remote = gateway((method, args) => {
    if (method === 'session.resume') return { ...snapshot, running: true, pending: [item] };
    assert.equal(method, 'prompt.steer_queued');
    assert.deepEqual(args, { session_id: 'parent', admission_id: item.admission_id });
    return { ...item, status: 'started', execution_generation: 3 };
  });
  let transferred = false;
  const actions = new QueueActions();
  const result = await actions.prepare(remote, binding, request('/q steer 1'), 'steer 1', () => true, receipt => {
    transferred = receipt.status === 'started' && receipt.admissionId === item.admission_id;
  });
  assert.ok(transferred && 'output' in result);
});
