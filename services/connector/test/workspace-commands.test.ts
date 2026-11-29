import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Gateway, JsonObject } from '../src/gateway.js';
import { NativeCommandFailure } from '../src/native-commands.js';
import { executeWorkspaceCommand } from '../src/workspace-commands.js';

const sid = 'current-session';
const profile = 'selected-profile';
const requestId = '6fa203de-22be-462e-84ec-69cd2305824c';
const snapshot = {
  session_id: sid, stored_session_id: 'physical', authority_epoch: 2, replay_epoch: 'replay',
  last_sequence: 10, subscription_id: 'sub', execution_generation: 7, revision: 4,
  running: false, prompts: [], pending: [],
};

function admission(id: string, status: 'unknown' | 'queued' | 'terminal') {
  return { ref: { session_id: sid, profile_id: profile }, admission_id: id, input_id: 'input-' + id,
    status, outcome: status === 'terminal' ? 'interrupted' : null, sequence: 4, authority_epoch: 2, execution_generation: 3 };
}

function commands(respond: (method: string, params: JsonObject, id?: string) => JsonObject) {
  const gateway = {
    identity: { profileId: profile, instanceId: 'owner', authorityEpoch: '2' },
    async rpc(method: string, params: JsonObject, id?: string) { return respond(method, params, id); },
  } as unknown as Gateway;
  return (name: string, args: string) => executeWorkspaceCommand(gateway, sid, name, args, requestId, profile);
}

test('/discard 只终止选中的丢失受理，并使用该受理自身的执行代次', async () => {
  const resolved: unknown[] = [];
  const run = commands((method, params) => {
    if (method === 'session.resume') {
      assert.deepEqual(params, { session_id: sid, omit_messages: true });
      return { ...snapshot, pending: [admission('first', 'unknown'), admission('selected', 'unknown'), admission('later', 'queued')] };
    }
    assert.equal(method, 'prompt.resolve_unknown');
    resolved.push(params);
    return admission('selected', 'terminal');
  });
  assert.match((await run('discard', 'selected')).native_result.output, /已结束 1 个/);
  assert.match((await run('discard', 'later')).native_result.output, /没有匹配/);
  assert.match((await run('discard', 'absent')).native_result.output, /没有匹配/);
  assert.deepEqual(resolved, [{ session_id: sid, admission_id: 'selected', execution_generation: 3 }]);
});

test('/discard 遇到其他受理的终止回执，保留已完成数量并报告结果未确定', async () => {
  const run = commands((method) => method === 'session.resume'
    ? { ...snapshot, pending: [admission('first', 'unknown'), admission('second', 'unknown')] }
    : admission('first', 'terminal'));
  await assert.rejects(run('discard', 'second'),
    e => e instanceof NativeCommandFailure && e.status === 'unknown');
  await assert.rejects(run('discard', ''),
    e => e instanceof NativeCommandFailure && e.status === 'unknown' && e.message.includes('已处理 1 个'));
});

test('/worktree 拒绝多词或路径名称，仓库根目录作为独立参数传入', async () => {
  const root = '/tmp/work trees/A&B';
  const shellCalls: string[] = [];
  const run = commands((method, params) => {
    if (method === 'cli.exec') {
      assert.deepEqual(params.argv, ['--profile', profile, 'worktree', 'prune', '--repo', root, '--dry-run']);
      return { blocked: false, code: 0, output: '预览完成' };
    }
    assert.equal(method, 'shell.exec');
    assert.equal(params.session_id, sid);
    assert.equal(typeof params.command, 'string');
    shellCalls.push(params.command as string);
    return { code: 0, stdout: root };
  });
  for (const args of ['new two words', 'new ../nested']) await assert.rejects(run('worktree', args), /使用 \/worktree/);
  assert.equal((await run('worktree', 'prune --dry-run')).native_result.output, '预览完成');
  assert.deepEqual(shellCalls, Array(3).fill('git rev-parse --show-toplevel'));
});

test('/worktree new 以当前会话快照切换目录，已创建后须收到目标目录回执', async () => {
  const root = '/tmp/work trees/A&B';
  const cwd = root + '/.worktrees/smoke';
  const calls: string[] = [];
  let confirmed = true;
  const run = commands((method, params, id) => {
    if (method === 'session.resume') return snapshot;
    if (method === 'session.mutate') {
      assert.equal(id, requestId);
      assert.deepEqual(params, { session_id: sid, request_id: requestId, operation: 'workspace', payload: { cwd },
        expected_revision: 4, expected_generation: 7 });
      return { session_id: sid, operation: 'workspace', cwd: confirmed ? cwd : root };
    }
    assert.equal(method, 'shell.exec');
    assert.equal(params.session_id, sid);
    calls.push(String(params.command));
    return { code: 0, stdout: params.command === 'git rev-parse --show-toplevel' ? root : '' };
  });
  assert.ok((await run('worktree', 'new smoke')).native_result.output.includes(cwd));
  const expected = ['git rev-parse --show-toplevel', 'git rev-parse --show-prefix', 'git worktree add -b hermes/smoke -- .worktrees/smoke HEAD'];
  assert.deepEqual(calls, expected);
  confirmed = false;
  await assert.rejects(run('worktree', 'new smoke'),
    e => e instanceof NativeCommandFailure && e.status === 'unknown' && e.message.includes(cwd));
});

test('/journey 仅接受当前档案图谱的完整编号，写操作按 Hermes 回执反馈', async () => {
  const id = 'skill:writing/outline';
  const changes: { method: string; params: JsonObject }[] = [];
  let reply: JsonObject = { ok: true };
  const run = commands((method, params) => {
    if (method === 'learning.frames') return { buckets: [{ date: '2026-11-28', nodes: [{ id, label: '写提纲' }] }] };
    changes.push({ method, params });
    return method === 'learning.detail' ? { ok: true, content: '先确定小节。' } : reply;
  });
  assert.match((await run('journey', 'list')).native_result.output, /2026-11-28 +skill:writing\/outline +写提纲/);
  await assert.rejects(run('journey', 'edit outline 新内容'), /没有这个编号/);
  await assert.rejects(run('journey', 'delete ' + id), /--yes/);
  assert.deepEqual(changes, []);
  assert.equal((await run('journey', 'show ' + id)).native_result.output, '先确定小节。');
  assert.match((await run('journey', 'edit ' + id + ' 修改后的内容')).native_result.output, /已更新/);
  assert.match((await run('journey', 'delete ' + id + ' --yes')).native_result.output, /已删除/);
  assert.deepEqual(changes, [
    { method: 'learning.detail', params: { id } },
    { method: 'learning.edit', params: { id, content: '修改后的内容' } },
    { method: 'learning.delete', params: { id } },
  ]);
  reply = { ok: false };
  await assert.rejects(run('journey', 'edit ' + id + ' 修改'), /未接受/);
  reply = {};
  await assert.rejects(run('journey', 'delete ' + id + ' --yes'),
    e => e instanceof NativeCommandFailure && e.status === 'unknown');
});
