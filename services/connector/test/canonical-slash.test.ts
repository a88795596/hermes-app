import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MAX_NATIVE_PROMPT_BYTES } from '@hermes-mobile/protocol';
import { configureCanonicalSlash, executeCanonicalSlash, executeCanonicalTitle } from '../src/canonical-slash.js';
import { GatewayRefusal, type JsonObject } from '../src/gateway.js';
import { NativeCommandFailure, tuiCommandList } from '../src/native-commands.js';

const entry = { name: 'kanban', description: '看板', category: '工具', supported: false,
  aliases: [], unavailable_reason: '仅限其他通道', subcommands: ['create'] };

test('Canonical 命令目录只开放有处理程序的命令和可用的选项', () => {
  const kanban = configureCanonicalSlash(entry);
  assert.equal(kanban.supported, true);
  assert.equal(kanban.unavailable_reason, undefined);
  assert.ok(kanban.subcommands?.includes('list'));
  assert.ok(!kanban.subcommands?.includes('create'));
  assert.ok(configureCanonicalSlash({ ...entry, name: 'plan' }).args_hint);
  assert.equal(configureCanonicalSlash({ ...entry, name: 'usage' }).args_hint, undefined);
  assert.equal(configureCanonicalSlash({ ...entry, name: 'usage' }).subcommands, undefined);
  assert.deepEqual(configureCanonicalSlash({ ...entry, name: 'snapshot' }).subcommands, ['create']);
  const hidden = tuiCommandList({ categories: [], canon: {}, commands: { '/approve': {}, '/deny': {} } });
  assert.deepEqual(hidden.map(item => item.name), ['approve', 'deny']);
});

test('命令传入当前会话并保留完整报告，返回给 App 前隐藏凭据', async () => {
  const lines = 'git 改动\n'.repeat(2000);
  const gateway = { async rpc(method: string, params: JsonObject, _id?: string, timeout?: number) {
    assert.equal(method, 'slash.exec');
    assert.equal(timeout, 120_000);
    assert.deepEqual(params, { session_id: 'bound-session', command: 'diff staged --stat' });
    return { type: 'exec', output: lines + 'API_KEY=private-token' };
  } };
  assert.deepEqual(await executeCanonicalSlash(gateway, 'bound-session', 'diff', 'staged --stat'), {
    native_result: { output: lines + 'API_KEY=[已隐藏]' },
  });
});

test('网关生成的下一轮必须保留原文和用户可见的命令，并经白名单与字节数检查', async () => {
  const directive = { type: 'send', message: '生成的计划提示词', display: '/plan 下一步', notice: '正在准备计划' };
  const run = (name: string, response: JsonObject) => executeCanonicalSlash({ rpc: async () => response }, 'sid', name, '');
  for (const name of ['goal', 'plan', 'learn', 'init', 'moa', 'blueprint']) {
    assert.deepEqual(await run(name, directive), { native_result: { output: directive.notice },
      native_prompt: { text: directive.message, display: directive.display } });
  }
  assert.deepEqual(await run('plan', { type: 'exec', output: '正在运行，无法生成计划' }),
    { native_result: { output: '正在运行，无法生成计划' } });
  assert.deepEqual(await run('plan', { type: 'send', message: '只发给模型的扩写' }),
    { native_result: { output: '已提交 /plan。' }, native_prompt: { text: '只发给模型的扩写', display: '/plan' } });
  assert.deepEqual(await run('whoami', { output: '报告', warning: '缺少部分数据' }),
    { native_result: { output: '提示：缺少部分数据\n报告' } });
  assert.deepEqual(await run('approve', { type: 'exec', output: '' }), { native_result: { output: '' } });
  const unknown = (error: unknown) => error instanceof NativeCommandFailure && error.status === 'unknown';
  await assert.rejects(run('whoami', directive), unknown);
  await assert.rejects(run('plan', { ...directive, type: 'skill' }), unknown);
  await assert.rejects(run('plan', { ...directive, message: '文'.repeat(Math.ceil(MAX_NATIVE_PROMPT_BYTES / 3)) }), unknown);
  await assert.rejects(run('plan', { ...directive, display: '' }), unknown);
  await assert.rejects(run('plan', { ...directive, notice: {} }), unknown);
});

test('标题通过活动会话处理器设置，核对当前档案和会话读回的实际标题', async () => {
  const calls: string[] = [];
  let actualTitle = '此前的标题';
  const gateway = { identity: { profileId: '/profile', authorityEpoch: '1', instanceId: 'instance' },
    async rpc(method: string, params: JsonObject, id?: string) {
      calls.push(method);
      assert.equal(params.session_id, 'stable-owner');
      if (method === 'slash.exec') {
        assert.equal(params.command, 'title 修订标题');
        assert.equal(id, 'request-id');
        return { type: 'exec', output: '已处理命令。' };
      }
      assert.deepEqual(params, { session_id: 'stable-owner', omit_messages: true });
      return { session_id: 'stable-owner', info: { profile_id: '/profile', title: actualTitle } };
    } };
  assert.deepEqual(await executeCanonicalTitle(gateway, 'stable-owner', '', 'request-id'),
    { native_result: { output: '会话标题：此前的标题' } });
  await assert.rejects(executeCanonicalTitle(gateway, 'stable-owner', '修订标题', 'request-id'),
    e => e instanceof NativeCommandFailure && e.status === 'unknown');
  actualTitle = '修订标题';
  assert.deepEqual(await executeCanonicalTitle(gateway, 'stable-owner', '修订标题', 'request-id'),
    { native_result: { output: '已处理命令。', title: '修订标题' } });
  assert.deepEqual(calls, ['session.resume', 'slash.exec', 'session.resume', 'slash.exec', 'session.resume']);
});

test('已拒绝的操作可辨别，连接中断保留执行结果不确定性', async () => {
  let calls = 0;
  const gateway = { async rpc() { calls++; throw new GatewayRefusal(4030, 'permission_denied'); } };
  await assert.rejects(executeCanonicalSlash(gateway, 'sid', 'suggestions', ''), /权限/);
  await assert.rejects(executeCanonicalSlash(gateway, 'sid', 'cron', 'run nightly'), /命令连接/);
  await assert.rejects(executeCanonicalSlash(gateway, 'sid', 'unsupported-test-command', ''), /未开放/);
  assert.equal(calls, 1);
  const failure = new Error('连接中断');
  await assert.rejects(executeCanonicalSlash({ async rpc() { throw failure; } }, 'sid', 'subgoal', '提交'), (e) => e === failure);
});
