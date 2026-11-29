import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate as yieldTurn, setTimeout as delay } from 'node:timers/promises';
import test, { type TestContext } from 'node:test';
import type { Command, NativeCommand, NativeCommandResult } from '@hermes-mobile/protocol';
import { CanonicalConnector } from '../src/connector.js';
import { Gateway, GatewayRefusal, type JsonObject } from '../src/gateway.js';
import { NativeCommandFailure, type NativeCommands } from '../src/native-commands.js';
import { Spool } from '../src/spool.js';
import { bridgeFrame, commandDigest, stableId } from '../src/wire.js';
import { deliveryInstructions } from '../src/delivery-context.js';

function harness(t: TestContext, pending = false) {
  const directory = mkdtempSync(join(tmpdir(), 'hermes-canonical-native-'));
  const spool = new Spool(join(directory, 'spool.sqlite'));
  const binding = { topicId: randomUUID(), sessionId: 'canonical-native', profileId: 'work', profileRef: 'work' };
  const other = { ...binding, topicId: randomUUID(), sessionId: 'canonical-other' };
  for (const item of [binding, other]) {
    spool.begin(item.topicId, 'create');
    spool.finish(item.topicId, {}, item);
  }
  let mutate: (params: JsonObject) => Promise<JsonObject> = async () => { throw new Error('意外的会话变更'); };
  let missingKey = false, revision = 1;
  let extra: (name: string, params: JsonObject) => JsonObject | undefined = () => undefined;
  let messages: JsonObject[] = [{ row_id: 1, role: 'user', archived: true }, { row_id: 2, role: 'user', content: '第一轮' },
    { row_id: 3, role: 'user', display_kind: 'hidden' }, { row_id: 4, role: 'user', display_kind: 'steer', content: '补充' }];
  const calls: { method: string; sessionId: unknown; params: JsonObject }[] = [];
  let fast = 'normal', globalFast = 'normal', running = false, refuseFast = false;
  const nativeCalls: string[] = [];
  const storedIds: (string | undefined)[] = [];
  const resultCalls: { profile: string; sessionId: string; requestId: string }[] = [];
  let response: (command: string) => Promise<NativeCommandResult> = async (command) => ({ output: `原生完整输出 ${command}` });
  let resolution: () => Promise<NativeCommandResult> = async () => { throw new NativeCommandFailure('仍在执行', 'unknown'); };
  const commands: NativeCommand[] = ['status', 'version', 'new', 'undo', 'retry', 'compress', 'restart', 'insights', 'fast'].map((name) => ({
    name, aliases: name === 'new' ? ['reset'] : [], description: name, category: 'Session', supported: true,
  }));
  const native: NativeCommands = {
    async catalog() { if (missingKey) throw new NativeCommandFailure('此 Hermes 配置档案的 API 密钥未配置。'); return commands; },
    async execute(_profile, _sessionId, _requestId, command, _signal, _approval, _model, stored) {
      nativeCalls.push(command);
      storedIds.push(stored);
      return response(command);
    },
    async runtime() { return { system_prompt: binding.sessionId }; },
    async result(profile, sessionId, requestId) {
      resultCalls.push({ profile, sessionId, requestId });
      return resolution();
    },
  };
  let closed = 0;
  t.mock.method(Gateway, 'connect', async () => ({
    connected: true, identity: { profileId: 'work', authorityEpoch: '1' }, close() { closed++; },
    async rpc(method: string, params: JsonObject) {
      calls.push({ method, sessionId: params.session_id, params });
      const custom = extra(method, params);
      if (custom !== undefined) return custom;
      if (method === 'commands.catalog') return { categories: [{ name: 'Gateway', pairs: [['/plan', '计划'], ['/tui', '终端']] }], canon: { '/plan': '/plan', '/tui': '/tui' } };
      if (method === 'session.mutate') return mutate(params);
      if (method === 'slash.exec') return { type: 'send', display: '/plan 示例', message: '原生计划提示' };
      if (method === 'session.events.since') return { events: [], snapshot_required: false };
      if (method === 'session.resume') return { session_id: params.session_id, stored_session_id: params.session_id,
        subscription_id: 'subscription', authority_epoch: 1, replay_epoch: 'epoch', last_sequence: 0,
        execution_generation: 1, revision, running, pending: [], prompts: [],
        messages };
      if (method === 'config.get') return { value: params.key === 'fast' ? fast : '1' };
      if (method === 'config.set' && params.key === 'fast') {
        if (refuseFast) throw new GatewayRefusal(4002, 'fast mode is not available for this model');
        if (params.session_id) fast = String(params.value);
        else globalFast = String(params.value);
        return { key: 'fast', value: params.value };
      }
      if (method === 'prompt.submit') return { admission_id: `admission-${params.submission_id}`,
        ref: { session_id: params.session_id, profile_id: 'work' }, sequence: 1,
        status: 'queued', outcome: null, authority_epoch: 1, execution_generation: null };
      throw new Error(`意外 RPC ${method}`);
    },
  }));
  const base = { type: 'command', topic_id: binding.topicId, session_id: binding.sessionId, profile_ref: binding.profileRef } as const;
  const command = (text: string, approval?: 'once' | 'always', confirmation_id?: string): Extract<Command, {kind: 'native_command'}> =>
    ({ ...base, command_id: randomUUID(), kind: 'native_command', body: { command: text, ...(approval && { approval }),
      ...(confirmation_id && { confirmation_id }) } });
  const submit = (otherTopic = false): Command => {
    const id = randomUUID();
    return { ...base, ...(otherTopic && { topic_id: other.topicId, session_id: other.sessionId }),
      command_id: id, kind: 'submit', body: { submission_id: id, text: '继续' } };
  };
  const unresolved = command('/compress');
  if (pending) {
    spool.begin(unresolved.command_id, commandDigest(unresolved));
    spool.beginNative({ commandId: unresolved.command_id, name: 'compress', binding });
  }
  const create = () => new CanonicalConnector('unused', spool, () => {}, async () => Buffer.alloc(0), undefined, native);
  let connector = create();
  t.after(() => { connector.close(); spool.close(); rmSync(directory, { recursive: true, force: true }); });
  return { spool, get connector() { return connector; }, calls, nativeCalls, storedIds, resultCalls, binding, other, command, submit, unresolved,
    add: (name: string, aliases: string[] = [], supported = false) => commands.push({ name, aliases, description: name, category: 'Session', supported }),
    rpc: (value: typeof extra) => { extra = value; },
    modes: () => ({ fast, globalFast }), busy: () => { running = true; }, refuseFast: () => { refuseFast = true; },
    closed: () => closed, mutation: (next: typeof mutate) => { mutate = next; },
    history: (rows: JsonObject[]) => { messages = rows; }, removePluginKey: () => { missingKey = true; },
    externalTurn: () => { revision++; messages.push({ row_id: 5, role: 'user', content: '另一客户端的新消息' }); },
    reply: (next: typeof response) => { response = next; },
    resultReply: (next: typeof resolution) => { resolution = next; },
    restart: () => { connector.close(); connector = create(); },
    receipt: (request: Command) => JSON.parse(spool.command(request.command_id)!.result!) as JsonObject,
  };
}

test('Canonical fast 使用原生配置接口，区分当前会话与默认设置且重复请求不重放', async (t) => {
  const app = harness(t);
  for (const [text, modes] of [['/fast on', { fast: 'fast', globalFast: 'normal' }],
    ['/fast off --global', { fast: 'normal', globalFast: 'normal' }]] as const) {
    const request = app.command(text);
    await app.connector.command(request, () => true);
    const writes = app.calls.filter(({ method }) => method === 'config.set').length;
    await app.connector.command(request, () => true);
    assert.equal(app.receipt(request).status, 'ok');
    assert.deepEqual(app.modes(), modes);
    assert.equal(app.calls.filter(({ method }) => method === 'config.set').length, writes);
  }
  assert.deepEqual(app.calls.filter(({ method }) => method === 'config.set').map(({ params }) => params), [
    { session_id: app.binding.sessionId, key: 'fast', value: 'fast' },
    { key: 'fast', value: 'normal' },
    { session_id: app.binding.sessionId, key: 'fast', value: 'normal' },
  ]);
  const status = app.command('/fast');
  await app.connector.command(status, () => true);
  assert.equal(app.receipt(status).status, 'ok');
  assert.match(String((app.receipt(status).native_result as JsonObject).output), /普通/);
  assert.deepEqual(app.nativeCalls, []);
});

test('Canonical fast 拒绝无效参数、运行中修改和原生不支持的模型', async (t) => {
  const app = harness(t);
  const invalid = app.command('/fast turbo');
  await app.connector.command(invalid, () => true);
  assert.equal(app.receipt(invalid).status, 'error');
  app.refuseFast();
  const unsupported = app.command('/fast on');
  await app.connector.command(unsupported, () => true);
  assert.equal(app.receipt(unsupported).status, 'error');
  const writes = app.calls.filter(({ method }) => method === 'config.set').length;
  app.busy();
  const busy = app.command('/fast off');
  await app.connector.command(busy, () => true);
  assert.equal(app.receipt(busy).status, 'error');
  assert.equal(app.calls.filter(({ method }) => method === 'config.set').length, writes);
});

test('Canonical 优先保留插件 status/version 原生输出，重复请求不会再次执行', async (t) => {
  const app = harness(t);
  for (const text of ['/status', '/version']) {
    const request = app.command(text);
    await app.connector.command(request, () => true);
    await app.connector.command(request, () => true);
    assert.deepEqual(app.receipt(request).native_result, { output: `原生完整输出 ${text}` });
  }
  assert.deepEqual(app.nativeCalls, ['/status', '/version']);
  assert.equal(app.calls.some(({ method }) => ['session.info', 'subagent.list'].includes(method)), false);
});

test('Canonical 目录同时展示插件和网关的命令，保留仅终端条目的不可用原因', async (t) => {
  const app = harness(t);
  app.add('handoff');
  const data = await app.connector.query({ type: 'topic_query', request_id: randomUUID(), kind: 'commands',
    topic_id: app.binding.topicId, session_id: app.binding.sessionId, profile_ref: app.binding.profileRef });
  assert.equal(data.kind, 'commands');
  if (data.kind !== 'commands') return;
  for (const name of ['new', 'undo', 'compress', 'plan']) {
    const item = data.commands.find(entry => entry.name === name);
    assert.ok(item?.supported);
    assert.ok(item.args_hint);
  }
  const terminal = data.commands.find(entry => entry.name === 'tui');
  assert.equal(terminal?.supported, false);
  assert.ok(terminal.unavailable_reason);
  const handoff = data.commands.find(entry => entry.name === 'handoff');
  assert.equal(handoff?.supported, false);
  assert.ok(handoff?.unavailable_reason?.includes('/resume --cross-room ' + app.binding.sessionId));
  const blocked = app.command('/handoff telegram');
  await app.connector.command(blocked, () => true);
  assert.equal(app.receipt(blocked).status, 'error');
  assert.deepEqual(app.nativeCalls, []);
  const plan = app.command('/plan 示例');
  await app.connector.command(plan, () => true);
  assert.deepEqual(app.receipt(plan).native_prompt, { display: '/plan 示例', text: '原生计划提示' });
  const submit = app.submit();
  assert.ok(submit.kind === 'submit');
  await app.connector.command({ ...submit, body: { ...submit.body, text: '原生计划提示', display: '/plan 示例' } }, () => true);
  const prompt = app.calls.find(call => call.method === 'prompt.submit')!.params;
  assert.equal(prompt.text, '/plan 示例');
  assert.match(String(prompt.api_text), /^原生计划提示\n\n当前是 Hermes 移动端聊天/u);
  app.removePluginKey();
  const fallback = await app.connector.query({ type: 'topic_query', request_id: randomUUID(), kind: 'commands',
    topic_id: app.binding.topicId, session_id: app.binding.sessionId, profile_ref: app.binding.profileRef });
  assert.ok(fallback.kind === 'commands');
  assert.ok(fallback.commands.find(entry => entry.name === 'plan')?.supported);
  assert.equal(fallback.commands.find(entry => entry.name === 'tui')?.supported, false);
  assert.ok(!fallback.commands.some(entry => entry.name === 'restart'));
});

test('Canonical 确认后才撤回用户轮次或重置，提交后仍使用同一个路由', async (t) => {
  const app = harness(t);
  const id = app.binding.sessionId;
  app.mutation(async p => {
    const fields = { session_id: p.session_id, operation: p.operation, revision: 2, execution_generation: 2 };
    if (p.operation === 'rewind') return { ...fields, target_message: { id: 2 }, rewound_count: 5 };
    if (p.operation === 'rename') return { ...fields, title: '新标题' };
    return { ...fields, target_session_id: 'new-physical', previous_target_session_id: 'older-physical' };
  });
  const tooMany = app.command('/undo 8');
  await app.connector.command(tooMany, () => true);
  assert.match(String((app.receipt(tooMany).native_result as JsonObject).output), /未执行撤回/);
  for (const [command, expected] of [['/undo 2', { rewound_turns: 2, prefill: '第一轮' }], ['/reset 新标题', { reset: true, session_id: id, title: '新标题' }]] as const) {
    const confirm = app.command(command);
    const count = app.calls.filter(c => c.method === 'session.mutate').length;
    await app.connector.command(confirm, () => true);
    assert.equal((app.receipt(confirm).native_result as JsonObject).confirmation_once_only, true);
    assert.equal(app.calls.filter(c => c.method === 'session.mutate').length, count);
    const approved = app.command(command, 'once', confirm.command_id);
    assert.deepEqual(bridgeFrame(JSON.stringify(approved)), approved);
    assert.throws(() => bridgeFrame(JSON.stringify({ ...approved, body: { command, confirmation_id: confirm.command_id } })));
    assert.throws(() => bridgeFrame(JSON.stringify({ ...approved, body: { ...approved.body, confirmation_id: 'invalid' } })));
    await app.connector.command(approved, () => true);
    await app.connector.command(approved, () => true);
    const { output, ...meta } = app.receipt(approved).native_result as JsonObject;
    assert.ok(output);
    assert.deepEqual(meta, expected);
    const repeated = app.command(command, 'once', confirm.command_id);
    await app.connector.command(repeated, () => true);
    assert.match(String(app.receipt(repeated).error), /重新执行/);
  }
  const [undo, reset, rename] = app.calls.filter(c => c.method === 'session.mutate');
  assert.deepEqual(undo.params.payload, { target_message_id: 2 });
  assert.equal(undo.params.expected_generation, 1);
  assert.equal(reset.params.expected_revision, 1);
  assert.equal(rename.sessionId, 'new-physical');
  assert.deepEqual(app.nativeCalls, []);
  assert.equal(app.spool.binding(app.binding.topicId)?.sessionId, id);
  const next = app.submit();
  await app.connector.command(next, () => true);
  assert.equal(app.receipt(next).status, 'ok');
});

test('Canonical retry 只接受可还原的纯文本，未知结果按原撤回目标恢复，排除移动投递指令', { timeout: 6000 }, async (t) => {
  const app = harness(t);
  for (const content of [[{ type: 'image_url', image_url: 'test' }], [{ type: 'text', text: '问题', annotation: {} }],
    '问题\n\n@file:test.txt', '[The user sent an image. image_url: test]', '/plan 示例']) {
    app.history([{ row_id: 4, role: 'user', content }]);
    const unsupported = app.command('/retry');
    await app.connector.command(unsupported, () => true);
    assert.equal(app.receipt(unsupported).status, 'error');
  }
  assert.equal(app.calls.filter(c => c.method === 'session.mutate').length, 0);
  app.history([{ row_id: 4, role: 'user', content: [{ type: 'text', text: '问题\n\n' },
    { type: 'text', text: deliveryInstructions(app.binding.profileRef, app.binding.sessionId) }] }]);
  const request = app.command('/retry');
  app.mutation(async () => { throw new Error('执行回执丢失'); });
  await app.connector.command(request, () => true);
  assert.equal(app.receipt(request).status, 'unknown');
  app.restart();
  app.history([{ row_id: 1, role: 'user', content: '之前的问题' }]);
  app.mutation(async p => ({ session_id: app.binding.sessionId, operation: p.operation, revision: 2,
    execution_generation: 2, target_message: { id: 4 }, rewound_count: 2 }));
  const deadline = Date.now() + 4000;
  while (app.receipt(request).status === 'unknown' && Date.now() < deadline) await delay(20);
  assert.deepEqual(app.receipt(request).native_prompt, { text: '问题', display: '问题' });
  assert.deepEqual(app.receipt(request).native_result, { output: '已重新提交上一轮输入。' });
  await app.connector.command(request, () => true);
  const mutations = app.calls.filter(c => c.method === 'session.mutate');
  assert.equal(mutations.length, 2);
  assert.deepEqual(mutations[1], mutations[0]);
  assert.deepEqual(mutations[0].params.payload, { target_message_id: 4 });
});

test('Canonical 压缩回执丢失后原话题可发消息，重启仍按原请求核对回执', { timeout: 6000 }, async (t) => {
  const app = harness(t);
  app.mutation(async () => { throw new Error('网关断开'); });
  const request = app.command('/compress here 3');
  await app.connector.command(request, () => true);
  assert.equal(app.receipt(request).status, 'unknown');
  assert.equal(app.receipt(request).stable_compression_route, true);
  assert.equal(app.spool.nativePending(app.binding.topicId).length, 0);
  assert.equal(app.spool.nativeRequests(app.binding.topicId).length, 1);
  const next = app.submit();
  await app.connector.command(next, () => true);
  assert.equal(app.receipt(next).status, 'ok');
  app.restart();
  app.mutation(async p => ({ session_id: app.binding.sessionId, operation: p.operation, revision: 2, execution_generation: 2,
    target_session_id: 'child', previous_target_session_id: app.binding.sessionId, summary: { headline: '压缩完成' } }));
  const deadline = Date.now() + 4000;
  while (app.receipt(request).status === 'unknown' && Date.now() < deadline) await delay(20);
  assert.deepEqual(app.receipt(request).native_result, { output: '压缩完成' });
  const mutations = app.calls.filter(c => c.method === 'session.mutate');
  assert.equal(mutations.length, 2);
  assert.deepEqual(mutations[1], mutations[0]);
  assert.deepEqual(mutations[0].params, { session_id: app.binding.sessionId, request_id: request.command_id,
    operation: 'compress', payload: { focus: 'here 3' }, expected_revision: 1, expected_generation: 1 });
  assert.deepEqual(app.spool.nativePending(), []);
  assert.deepEqual(app.spool.nativeRequests(), []);
  assert.equal(app.spool.binding(app.binding.topicId)?.sessionId, app.binding.sessionId);
});

test('Canonical 压缩存储失败且版本未变时结束原请求，释放发送和命令查询', async t => {
  const app = harness(t);
  app.mutation(async () => { throw new GatewayRefusal(4001, 'storage_unavailable'); });
  const request = app.command('/compress');
  await app.connector.command(request, () => true);
  assert.equal(app.receipt(request).status, 'error');
  assert.match(String(app.receipt(request).error), /可以继续发送/);
  assert.deepEqual(app.spool.nativeRequests(), []);
  const next = app.submit();
  await app.connector.command(next, () => true);
  assert.equal(app.receipt(next).status, 'ok');
  assert.equal(app.calls.filter(c => c.method === 'session.mutate').length, 1);
});

test('Canonical 存储错误伴随版本变化不能断言压缩失败', async t => {
  const app = harness(t);
  app.mutation(async () => { app.externalTurn(); throw new GatewayRefusal(5001, 'storage_unavailable'); });
  const request = app.command('/compress');
  await app.connector.command(request, () => true);
  assert.equal(app.receipt(request).status, 'unknown');
  assert.equal(app.spool.nativeRequests().length, 1);
});

test('Canonical 明确拒绝、无效轮数和运行中的会话均不留下历史修改围栏', async (t) => {
  const app = harness(t);
  app.mutation(async () => { throw new GatewayRefusal(4001, 'revision_conflict'); });
  const confirm = app.command('/undo');
  await app.connector.command(confirm, () => true);
  for (const cmd of [app.command('/new', 'always'), app.command('/undo -1'), app.command('/undo', 'once', confirm.command_id)]) {
    await app.connector.command(cmd, () => true);
    assert.equal(app.receipt(cmd).status, 'error');
    assert.deepEqual(app.spool.nativePending(), []);
  }
  app.busy();
  const request = app.command('/new');
  await app.connector.command(request, () => true);
  assert.match(String(app.receipt(request).error), /等待/);
  assert.equal(app.calls.filter(c => c.method === 'session.mutate').length, 1);
});

test('Canonical 单次确认绑定原命令、会话和历史版本，外部新轮次及重启使旧确认失效', async (t) => {
  const app = harness(t);
  for (const name of ['/undo', '/new']) {
    const first = app.command(name);
    await app.connector.command(first, () => true);
    assert.equal((app.receipt(first).native_result as JsonObject).confirmation_once_only, true);
    const changedCommand = app.command(name + (name === '/undo' ? ' 2' : ' 新标题'), 'once', first.command_id);
    const changedTopic = { ...app.command(name, 'once', first.command_id), topic_id: app.other.topicId, session_id: app.other.sessionId };
    const changedKind = app.command('/restart', 'once', first.command_id);
    for (const changed of [changedCommand, changedTopic, changedKind]) {
      await app.connector.command(changed, () => true);
      assert.match(String(app.receipt(changed).error), /重新执行/);
    }
    const legacy = app.command(name, 'once');
    await app.connector.command(legacy, () => true);
    assert.match(String(app.receipt(legacy).error), /更新 App/);
    app.externalTurn();
    const approved = app.command(name, 'once', first.command_id);
    await app.connector.command(approved, () => true);
    assert.match(String(app.receipt(approved).error), /确认期间会话已变化/);
    const second = app.command(name);
    await app.connector.command(second, () => true);
    app.restart();
    const expired = app.command(name, 'once', second.command_id);
    await app.connector.command(expired, () => true);
    assert.match(String(app.receipt(expired).error), /失效/);
  }
  assert.deepEqual(app.nativeCalls, []);
  assert.ok(!app.calls.some(call => call.method === 'session.mutate'));
});

test('Canonical 同话题命令串行，其他话题仍可执行且不关闭共用网关', async (t) => {
  const app = harness(t);
  let release!: () => void;
  let entered!: () => void;
  const started = new Promise<void>((resolve) => { entered = resolve; });
  const gate = new Promise<void>((resolve) => { release = resolve; });
  app.reply(async () => { entered(); await gate; return { output: '原生状态' }; });
  const reading = app.connector.command(app.command('/status'), () => true);
  await started;
  const request = app.submit();
  const queued = app.connector.command(request, () => true);
  await yieldTurn();
  assert.equal(app.calls.some(({ method }) => method === 'prompt.submit'), false);
  const other = app.submit(true);
  await app.connector.command(other, () => true);
  assert.equal(app.receipt(other).status, 'ok');
  assert.equal(app.spool.command(request.command_id), undefined);
  release();
  await Promise.all([reading, queued]);
  assert.equal(app.receipt(request).status, 'ok');
  assert.equal(app.closed(), 0);
});

test('Canonical 未确认的历史修改重启后保留 fence，不能向旧会话继续提交', async (t) => {
  const app = harness(t, true);
  assert.equal(app.receipt(app.unresolved).status, 'unknown');
  const request = app.submit();
  await app.connector.command(request, () => true);
  assert.equal(app.receipt(request).status, 'error');
  assert.match(String(app.receipt(request).error), /尚未确认/);
  assert.equal(app.spool.nativePending(app.binding.topicId).length, 1);
  assert.deepEqual(app.calls, []);
  assert.deepEqual(app.nativeCalls, []);
});

test('Canonical 未知原生命令结果不重放，意外续接元数据不能替换绑定', async (t) => {
  const app = harness(t);
  app.reply(async () => { throw new NativeCommandFailure('执行结果未知', 'unknown'); });
  const restart = app.command('/restart');
  await app.connector.command(restart, () => true);
  await app.connector.command(restart, () => true);
  assert.equal(app.receipt(restart).status, 'unknown');
  assert.deepEqual(app.nativeCalls, ['/restart']);
  app.reply(async () => ({ output: '意外续接', session_id: 'other-session', reset: true }));
  const request = app.command('/status');
  await app.connector.command(request, () => true);
  assert.equal(app.receipt(request).status, 'unknown');
  assert.equal(app.spool.binding(app.binding.topicId)?.sessionId, app.binding.sessionId);
});

for (const restart of [false, true]) test(`Canonical 长命令${restart ? '重启后' : ''}只查询原始结果，等待时允许继续聊天`, { timeout: 6000 }, async (t) => {
  const app = harness(t);
  app.reply(async () => { throw new NativeCommandFailure('报告仍在生成', 'unknown'); });
  const request = app.command('/insights');
  await app.connector.command(request, () => true);
  assert.equal(app.receipt(request).status, 'unknown');
  assert.equal(app.spool.nativePending(app.binding.topicId).length, 0);
  assert.equal(app.spool.nativeRequests(app.binding.topicId).length, 1);
  if (restart) app.restart();
  await app.connector.command(request, () => true);
  const message = app.submit();
  await app.connector.command(message, () => true);
  assert.equal(app.receipt(message).status, 'ok');
  assert.equal(app.spool.activeTurns(app.binding.topicId).length, 1);
  app.resultReply(async () => ({ output: '已生成的原生报告' }));
  const deadline = Date.now() + 4000;
  while (app.receipt(request).status === 'unknown' && Date.now() < deadline) await delay(20);
  assert.equal(app.receipt(request).status, 'ok');
  assert.deepEqual(app.receipt(request).native_result, { output: '已生成的原生报告' });
  assert.deepEqual(app.nativeCalls, ['/insights']);
  assert.deepEqual(app.resultCalls, [{ profile: app.binding.profileRef, sessionId: app.binding.sessionId,
    requestId: request.command_id }]);
  assert.equal(app.spool.nativeRequests(app.binding.topicId).length, 0);
});


test('分支提交丢失回执后重启重放同一请求，并原子保存新话题的独立绑定及历史', { timeout: 6000 }, async (t) => {
  const app = harness(t);
  app.add('branch', ['fork']);
  const request = app.command('/fork 副本');
  app.mutation(async () => { throw new Error('回执丢失'); });
  await app.connector.command(request, () => true);
  assert.equal(app.receipt(request).status, 'unknown');
  assert.equal(app.spool.binding(request.command_id), undefined);
  app.mutation(async args => {
    assert.deepEqual(args.payload, { title: '副本' });
    return { session_id: app.binding.sessionId, operation: 'branch', revision: 2, execution_generation: 1,
      copied_messages: 1, branched_session_id: 'child' };
  });
  app.rpc((method, args) => method === 'session.resume' && args.session_id === 'child' ? {
    session_id: 'child', stored_session_id: 'child', subscription_id: 's', authority_epoch: 1, replay_epoch: 'e',
    last_sequence: 0, execution_generation: 0, revision: 1, running: false, pending: [], prompts: [],
    info: { title: '副本' }, display_messages: [{ role: 'user', text: '第一条' }],
  } : undefined);
  app.restart();
  const deadline = Date.now() + 4000;
  while (app.receipt(request).status === 'unknown' && Date.now() < deadline) await delay(20);
  assert.equal(app.receipt(request).status, 'ok');
  assert.equal(app.spool.binding(request.command_id)?.sessionId, 'child');
  assert.equal(app.spool.binding(app.binding.topicId)?.sessionId, app.binding.sessionId);
  assert.deepEqual((app.receipt(request).native_result as NativeCommandResult).branch?.history, [{ role: 'user', text: '第一条' }]);
  await app.connector.command(request, () => true);
  assert.equal(app.calls.filter(call => call.method === 'session.mutate').length, 2);
});

test('队列替换恢复原提交、绑定新受理并处理已结束的回复，不重复发送输入', { timeout: 6000 }, async (t) => {
  const app = harness(t);
  app.add('queue', ['q']);
  const original = randomUUID();
  app.spool.addIntent(app.binding.topicId, original);
  let attempts = 0;
  const row = { ref: { session_id: app.binding.sessionId, profile_id: app.binding.profileId }, sequence: 1,
    authority_epoch: 1, execution_generation: null, status: 'queued', outcome: null };
  app.rpc((method, args) => {
    if (method === 'session.resume') return { session_id: args.session_id, stored_session_id: args.session_id,
      subscription_id: 's', authority_epoch: 1, replay_epoch: 'e', last_sequence: 0, execution_generation: 1, revision: 1,
      running: true, prompts: [], pending: [{ ...row, admission_id: 'old', input_id: original, text: '原文', controls: ['replace'] }] };
    if (method === 'prompt.replace_queued') {
      assert.equal(args.admission_id, 'old'); assert.equal(args.text, '修改');
      if (!attempts++) throw Error('回执丢失');
      return { ...row, admission_id: 'replacement' };
    }
    if (method === 'prompt.receipt') return { ...row, admission_id: args.admission_id,
      status: 'terminal', outcome: 'completed', result: { final_response: '答复' } };
  });
  const request = app.command('/q edit 1 修改');
  await app.connector.command(request, () => true);
  assert.equal(app.receipt(request).status, 'unknown');
  const firstReceipt = app.spool.command(request.command_id)!.result!;
  // The gateway stream can finish first without naming the new input_id. Its durable turn must
  // acquire the submission association even if an exact retry only returns a terminal receipt.
  const bareEvent = randomUUID();
  const replyId = stableId([app.binding.topicId, 'message', 'replacement']);
  app.spool.record(app.binding.topicId, [{ id: bareEvent, body: { type: 'message', event_id: bareEvent,
    topic_id: app.binding.topicId, text: '答复', status: 'final', message_id: replyId } }], undefined,
    { topicId: app.binding.topicId, admissionId: 'replacement', submissionId: null, text: '答复', status: 'final' });
  assert.ok(!app.spool.events(new Set([app.binding.topicId]), new Set(), 100).some(event => event.id === bareEvent));
  app.restart();
  const deadline = Date.now() + 4000;
  while (app.receipt(request).status === 'unknown' && Date.now() < deadline) await delay(20);
  assert.deepEqual((app.receipt(request).native_result as NativeCommandResult).queue_replacement, {
    previous_submission_id: original, submission_id: request.command_id, admission_id: 'replacement', text: '修改' });
  assert.equal(app.spool.hasIntent(app.binding.topicId, request.command_id), true);
  const replacement = app.spool.turn(app.binding.topicId, 'replacement');
  assert.equal(replacement?.text, '答复');
  assert.equal(replacement?.status, 'final');
  assert.equal(replacement?.submissionId, request.command_id);
  const replacementEvents = () => app.spool.events(new Set([app.binding.topicId]), new Set(), 100)
    .filter(event => event.body.submission_id === request.command_id);
  assert.deepEqual(replacementEvents(), []);
  app.spool.ack(request.command_id, firstReceipt);
  assert.deepEqual(replacementEvents(), []);
  app.spool.ack(request.command_id, app.spool.command(request.command_id)!.result!);
  assert.ok(replacementEvents().some(event => event.body.type === 'message' && event.body.text === '答复' && event.body.message_id === replyId));
  assert.ok(replacementEvents().some(event => event.body.type === 'submission' && event.body.status === 'final'));
  assert.equal(app.calls.filter(call => call.method === 'prompt.submit').length, 0);
  await app.connector.command(request, () => true);
  assert.equal(attempts, 2);
});


test('插件声明可发起接续请求时优先使用插件，保留等待目标平台确认的回执', async t => {
  const app = harness(t);
  app.add('handoff', [], true);
  const data = await app.connector.query({ type: 'topic_query', request_id: randomUUID(), kind: 'commands',
    topic_id: app.binding.topicId, session_id: app.binding.sessionId, profile_ref: app.binding.profileRef });
  assert.ok(data.kind === 'commands' && data.commands.find(entry => entry.name === 'handoff')?.supported);
  app.rpc((method, args) => method === 'session.resume' ? {
    session_id: args.session_id, stored_session_id: 'stored-transfer', subscription_id: 's', authority_epoch: 1, replay_epoch: 'e',
    last_sequence: 0, execution_generation: 0, revision: 1, running: false, pending: [], prompts: [],
  } : undefined);
  app.reply(async () => ({ output: '已发送接续请求，等待目标平台确认。' }));
  const transfer = app.command('/handoff telegram');
  await app.connector.command(transfer, () => true);
  assert.deepEqual(app.nativeCalls, ['/handoff telegram']);
  assert.deepEqual(app.storedIds, ['stored-transfer']);
  assert.deepEqual(app.receipt(transfer).native_result, { output: '已发送接续请求，等待目标平台确认。' });
  assert.equal(app.spool.binding(app.binding.topicId)?.sessionId, app.binding.sessionId);
  assert.equal(app.calls.some(call => ['cli.exec', 'complete.slash'].includes(call.method)), false);
});

function handoffHarness(t: TestContext) {
  const app = harness(t);
  app.removePluginKey();
  const completion = (name: string, meta: string) => ({ text: name, display: name, kind: 'command', meta });
  const state = {
    items: [completion('telegram', '→ Home'), completion('discord', 'send this session here'), completion('bark', '→ push')],
    help: { blocked: false, code: 0, output: 'hermes send --to TARGET --json' },
    stored: 'physical-session-1', fail: false,
    receipt: { blocked: false, code: 0, output: JSON.stringify({ success: true, message_id: 42,
      note: 'Sent to telegram home channel (chat_id: 12345)' }) },
  };
  const sends: unknown[][] = [];
  app.rpc((method, p) => {
    if (method === 'commands.catalog') return { categories: [{ name: 'Session', pairs: [['/handoff', '接续'], ['/fast', '快速']] }],
      canon: { '/handoff': '/handoff', '/fast': '/fast' } };
    if (method === 'session.resume') return { session_id: p.session_id, stored_session_id: state.stored,
      subscription_id: 's', authority_epoch: 1, replay_epoch: 'r', last_sequence: 0,
      execution_generation: 1, revision: 1, running: false, pending: [], prompts: [] };
    if (method === 'complete.slash') {
      assert.deepEqual(p, { session_id: app.binding.sessionId, profile: app.binding.profileRef, text: '/handoff ' });
      return { items: state.items };
    }
    if (method === 'cli.exec' && Array.isArray(p.argv)) {
      if (p.argv.includes('--help')) {
        assert.deepEqual(p.argv, ['--profile', app.binding.profileRef, 'send', '--help']);
        return state.help;
      }
      sends.push(p.argv);
      if (state.fail) throw new Error('connection lost');
      return state.receipt;
    }
  });
  const menu = async () => {
    const data = await app.connector.query({ type: 'topic_query', request_id: randomUUID(), kind: 'commands',
      topic_id: app.binding.topicId, session_id: app.binding.sessionId, profile_ref: app.binding.profileRef });
    assert.equal(data.kind, 'commands');
    if (data.kind !== 'commands') throw Error();
    return data.commands.find(entry => entry.name === 'handoff')!;
  };
  const run = async (request: ReturnType<typeof app.command>) => {
    await app.connector.command(request, () => true);
    return app.receipt(request);
  };
  return { app, state, sends, menu, run };
}

test('无插件时菜单只读验证默认频道与命令权限，其他命令跳过探测，接续请求按持久 ID 投递一次', async t => {
  const { app, menu, run, sends } = handoffHarness(t);
  await run(app.command('/fast'));
  assert.equal(app.calls.some(call => ['cli.exec', 'complete.slash'].includes(call.method)), false);
  const entry = await menu();
  assert.equal(entry.supported, true);
  assert.deepEqual(entry.subcommands, ['telegram']);
  assert.deepEqual((await run(app.command('/handoff'))).native_result, { output: '可接续的平台：telegram' });
  for (const args of ['telegram:#arbitrary', 'discord', 'bark', 'telegram --file /file']) {
    assert.equal((await run(app.command('/handoff ' + args))).status, 'error');
  }
  assert.equal(sends.length, 0);
  const request = app.command('/handoff telegram');
  assert.deepEqual((await run(request)).native_result, { output: '接续请求已发往 telegram 的默认频道，等待目标平台管理员确认。' });
  await run(request);
  assert.deepEqual(sends, [['--profile', 'work', 'send', '--to', 'telegram', '--json',
    'Hermes App 请求在此接续会话。请有权限的管理员在此发送：\n/resume --cross-room physical-session-1']]);
  assert.equal(app.spool.binding(app.binding.topicId)?.sessionId, app.binding.sessionId);
});

test('无插件时按本次权限及默认频道展示接续能力，变化后的目标和不安全的会话标识不投递', async t => {
  const { app, state, sends, menu, run } = handoffHarness(t);
  assert.equal((await menu()).supported, true);
  state.help.blocked = true;
  assert.equal((await menu()).supported, false);
  assert.equal((await run(app.command('/handoff telegram'))).status, 'error');
  state.help.blocked = false;
  state.items = [];
  const empty = await menu();
  assert.equal(empty.supported, false);
  assert.match(empty.unavailable_reason!, /没有已设置默认频道.*\/resume --cross-room physical-session-1/u);
  assert.equal((await run(app.command('/handoff telegram'))).status, 'error');
  for (const id of ['12', 'abc MEDIA:/path']) {
    state.stored = id;
    assert.match((await menu()).unavailable_reason!, /持久会话标识/u);
    assert.equal((await run(app.command('/handoff telegram'))).status, 'error');
  }
  assert.deepEqual(sends, []);
});

test('无插件接续只认目标默认频道的送达回执，部分投递、截断和断线不重试', async t => {
  const { app, state, sends, run } = handoffHarness(t);
  const ok = JSON.parse(state.receipt.output);
  state.receipt.output = JSON.stringify(ok, null, 2) + '\nSDK diagnostic';
  assert.equal((await run(app.command('/handoff telegram'))).status, 'ok');
  const cases = [
    [JSON.stringify({ ...ok, skipped: true }), 'error'],
    [JSON.stringify({ ...ok, partial_success: true }), 'unknown'],
    [JSON.stringify({ ...ok, note: 'Sent to discord home channel (chat_id: abc)' }), 'unknown'],
    [JSON.stringify({ ...ok, message_id: null }), 'unknown'],
    ['{', 'unknown'],
  ];
  for (const [output, status] of cases) {
    state.receipt.output = output;
    assert.equal((await run(app.command('/handoff telegram'))).status, status);
  }
  state.fail = true;
  const lost = app.command('/handoff telegram');
  assert.equal((await run(lost)).status, 'unknown');
  app.restart();
  assert.equal((await run(lost)).status, 'unknown');
  assert.equal(sends.length, cases.length + 2);
});
