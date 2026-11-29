import assert from 'node:assert/strict';
import test from 'node:test';
import { executeCanonicalSlash } from '../src/canonical-slash.js';
import { Gateway, GatewayRefusal, type JsonObject } from '../src/gateway.js';

const id = { profileId: '/home/profiles/work', authorityEpoch: '7', instanceId: 'owner' };
const options = { access: 'hermes', profileRef: 'work' };
const sid = 'bound-session';
function host(run: (method: string, params: JsonObject) => JsonObject | Promise<JsonObject>, identity = id) {
  return { identity, async rpc(method: string, params: JsonObject) { return await run(method, params); } };
}
function output(gateway: ReturnType<typeof host>, name: string, args = '') {
  return executeCanonicalSlash(gateway, sid, name, args, options).then(result => result.native_result.output);
}

test('主机命令使用原版 RPC，限制参数、当前会话与显示配置', async () => {
  const calls: string[] = [];
  const gw = host((method, params) => {
    calls.push(method);
    if (method === 'plugins.list') { assert.deepEqual(params, {}); return { plugins: [] }; }
    if (method === 'plugins.manage') {
      assert.deepEqual(params, { action: 'toggle', key: 'custom/test', enable: false });
      return { ok: true, name: 'custom/test', restart_required: true };
    }
    assert.equal(params.session_id, sid);
    if (method === 'tools.show') return { sections: [{ name: 'filesystem', tools: [{ name: 'read_file', description: '读文件' }] }], total: 1 };
    if (method === 'reload.env') return { updated: 0 };
    if (method === 'skills.reload') return { result: { added: [], removed: [] }, output: '2 skills available' };
    if (method === 'reload.mcp') return params.confirm ? { status: 'reloaded', message: 'reconciled' } : { status: 'confirm_required' };
    if (method === 'config.get') return { config: { display: { name: '主题', private_key: 'secret-one',
      nested: [{ auth: 'secret-two', endpoint: 'https://secret-user@example.org' }] },
      model: { default: 'secret-model' }, voice: { record_key: 'Ctrl-B', secret_voice: 'secret-voice', api_key: 'secret-key' } } };
    if (method === 'browser.manage') return { connected: true, url: 'ws://user:secret@host/devtools/browser/private-token' };
    throw Error(method);
  });
  assert.match(await output(gw, 'tools'), /read_file/u);
  assert.match(await output(gw, 'plugins'), /没有插件/u);
  assert.match(await output(gw, 'plugins', 'disable custom/test'), /需重启/u);
  assert.match(await output(gw, 'reload'), /0 项/u);
  assert.match(await output(gw, 'reload-skills'), /2 skills/u);
  assert.match(await output(gw, 'reload-mcp'), /now 确认/u);
  assert.equal(await output(gw, 'reload-mcp', 'now'), 'reconciled');
  const config = await output(gw, 'config');
  assert.match(config, /Ctrl-B/u);
  assert.doesNotMatch(config, /secret/u);
  assert.doesNotMatch(await output(gw, 'browser'), /user|token|ws:|devtools/u);
  const before = calls.length;
  await assert.rejects(output(gw, 'browser', 'connect http://example.com'), /主机/u);
  await assert.rejects(output(gw, 'plugins', 'enable ../../etc'), /用法/u);
  await assert.rejects(output(gw, 'tools', 'enable --profile other'), /用法/u);
  await assert.rejects(output(gw, 'reload', 'other'));
  assert.equal(calls.length, before);
});

test('定时任务写操作独占短连接并校验运行实例；权限拒绝不切换备用通道', async t => {
  const active = host((method, params) => {
    assert.equal(method, 'slash.exec');
    assert.deepEqual(params, { session_id: sid, command: 'cron list --all' });
    return { type: 'exec', output: '列表' };
  });
  assert.equal(await output(active, 'cron', 'list --all'), '列表');
  let closed = 0;
  let writes = 0;
  const detached = { ...host((method, params) => {
    assert.equal(method, 'slash.exec');
    assert.equal(params.command, 'cron edit id --prompt "新提示"');
    assert.equal(params.session_id, sid);
    writes++;
    throw new GatewayRefusal(4030, 'permission_denied');
  }), close() { closed++; } };
  const connect = t.mock.method(Gateway, 'connect', async () => detached as unknown as Gateway);
  await assert.rejects(output(active, 'cron', 'edit id --prompt "新提示"'), /权限/u);
  assert.equal(writes, 1);
  assert.equal(closed, 1);
  assert.deepEqual(connect.mock.calls[0].arguments[0], { binary: 'hermes', profile: 'work' });
  detached.identity = { ...id, authorityEpoch: '8' };
  await assert.rejects(output(active, 'cron', 'run id'), /运行实例/u);
  assert.equal(writes, 1);
  assert.equal(closed, 2);
});

test('宠物生成、孵化和启用按已验证的服务器回执逐步执行', async t => {
  const calls: string[] = [];
  let token = 'abcdef123456';
  const server = { ...host((method, params) => {
    calls.push(method);
    if (method === 'pet.generate.status') return { available: true };
    if (method === 'pet.generate') {
      assert.deepEqual(params, { prompt: '蓝色鲸鱼', count: 1 });
      return { ok: true, token, drafts: [{ index: 0 }] };
    }
    if (method === 'pet.hatch') {
      assert.deepEqual(params, { token, index: 0, name: '鱼', prompt: '蓝色鲸鱼' });
      return { ok: true, slug: 'whale' };
    }
    if (method === 'pet.select') {
      assert.deepEqual(params, { slug: 'whale' });
      return { ok: true, slug: 'whale', displayName: '鱼' };
    }
    throw Error(method);
  }), close() {} };
  t.mock.method(Gateway, 'connect', async () => server as unknown as Gateway);
  assert.match(await output(server, 'hatch', '鱼 | 蓝色鲸鱼'), /whale/u);
  assert.deepEqual(calls, ['pet.generate.status', 'pet.generate', 'pet.hatch', 'pet.select']);
  token = '../outside';
  await assert.rejects(output(server, 'hatch', '鱼 | 蓝色鲸鱼'), /回执/u);
  assert.deepEqual(calls.slice(4), ['pet.generate.status', 'pet.generate']);
  await assert.rejects(output(server, 'pet', '../outside'), /宠物标识/u);
});

test('主机归档须是同一档案导出的受管文件；命令行始终指定档案并用固定参数', async () => {
  const calls: string[][] = [];
  const gateway = host((method, params) => {
    assert.equal(method, 'cli.exec');
    const argv = params.argv as string[];
    calls.push(argv);
    const [prefix, profile, cmd, verb] = argv;
    assert.deepEqual([prefix, profile], ['--profile', 'work']);
    let response = '';
    if (cmd === 'profile' && verb === 'export') response = "✓ Exported 'work' to /data/profile-exports/work-20261129-133355.tar.gz";
    if (cmd === 'profile' && verb === 'import') response = "✓ Imported profile 'copy' at /data/profiles/copy";
    if (cmd === 'tools') response = '✓ Enabled: web';
    if (cmd === 'logs') response = 'Cookie: sid=secret-cookie\nCUSTOM_TOKEN=secret-val API_KEY=secret-key';
    if (cmd === 'update') response = 'No updates';
    return { blocked: false, code: 0, output: response };
  });
  const exported = await output(gateway, 'export');
  const handle = /导入编号：([a-f0-9-]+)/u.exec(exported)?.[1];
  assert.ok(handle);
  await assert.rejects(output({ ...gateway, identity: { ...id, profileId: '/other' } }, 'import', handle + ' copy'), /无效/u);
  await assert.rejects(output(gateway, 'import', '/tmp/secrets.tar.gz copy'), /无效/u);
  await assert.rejects(output(gateway, 'import', handle + ' default'), /用法/u);
  await assert.rejects(output(gateway, 'export', '/tmp/archive'), /不接受参数/u);
  assert.equal(calls.length, 1);
  assert.match(await output(gateway, 'import', handle + ' copy'), /copy/u);
  assert.deepEqual(calls.at(-1), ['--profile', 'work', 'profile', 'import',
    '/data/profile-exports/work-20261129-133355.tar.gz', '--name', 'copy']);
  assert.match(await output(gateway, 'tools', 'enable web'), /新会话/u);
  assert.doesNotMatch(await output(gateway, 'logs', '1'), /secret-/u);
  assert.deepEqual(calls.at(-1), ['--profile', 'work', 'logs', 'gateway', '--lines', '1']);
  assert.equal(await output(gateway, 'update'), 'No updates');
  assert.deepEqual(calls.at(-1), ['--profile', 'work', 'update', '--check']);
  await assert.rejects(output(gateway, 'update', 'apply'), /检查更新/u);
});

test('无插件快照仅在明确创建时调用一次原版快速备份，检查快照编号和部分备份回执', async () => {
  const calls: JsonObject[] = [];
  const name = '发布 前';
  const stamp = '20261129-110828';
  let report: JsonObject = { output: 'State snapshot created: ' + stamp + '-' + name + '-2' };
  const gateway = host((method, params) => {
    assert.equal(method, 'cli.exec');
    calls.push(params);
    return { code: 0, blocked: false, ...report };
  });
  assert.match(await output(gateway, 'snapshot'), /create/u);
  for (const args of ['restore latest', 'rewind 1', 'list', 'prune 0', 'create ../old', 'create --full', 'create 甲\n乙', 'create ' + '甲'.repeat(41)]) {
    await assert.rejects(output(gateway, 'snapshot', args));
  }
  assert.equal(calls.length, 0);
  assert.ok((await output(gateway, 'snapshot', 'create ' + name)).includes(stamp + '-' + name + '-2'));
  assert.deepEqual(calls, [{ argv: ['--profile', 'work', 'backup', '--quick', '--label', name], timeout: 600 }]);
  report = { output: 'State snapshot created: ' + stamp };
  assert.ok((await output(gateway, 'snapshot', 'create')).includes(stamp));
  assert.deepEqual(calls[1].argv, ['--profile', 'work', 'backup', '--quick']);
  report = { output: '  ⚠ CRITICAL: could not snapshot DB file(s): state.db\nState snapshot created: ' + stamp };
  await assert.rejects(output(gateway, 'snapshot', 'create'), /未完整保存/u);
  report = { output: 'No state files found to snapshot.' };
  assert.match(await output(gateway, 'snapshot', 'create'), /没有需要快照/u);
  report = { output: 'State snapshot created: ' + stamp + '-other' };
  await assert.rejects(output(gateway, 'snapshot', 'create selected'), /回执/u);
  report = { blocked: true };
  await assert.rejects(output(gateway, 'snapshot', 'create'), /权限/u);
  assert.equal(calls.length, 6);
});

test('App 主机升级仅转交已配置的控制台，并传入当前会话与网关档案身份', async () => {
  const gateway = host(() => { throw new Error('升级写操作不应执行 CLI'); });
  const calls: string[][] = [];
  const manage = Object.assign(async () => { throw Error('升级不通过普通档案管理操作'); }, {
    async updateHost(...args: string[]) { calls.push(args); return '已准备'; },
  });
  const result = await executeCanonicalSlash(gateway, sid, 'update', 'apply', { ...options, manage });
  assert.equal(result.native_result.output, '已准备');
  assert.deepEqual(calls, [[options.profileRef, id.profileId, sid, 'apply']]);
  await assert.rejects(output(gateway, 'update', 'apply'), /控制台/u);
});
