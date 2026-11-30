import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import test, { type TestContext } from 'node:test';
import type { ManagementOperation, ManagementRequest } from '@hermes-mobile/protocol';
import { bridgeFrame } from '../src/wire.js';

function frame(operation: ManagementOperation, input: Record<string, unknown> = {}, profile_ref = 'work'): ManagementRequest {
  return { type: 'management_request', request_id: '00000000-0000-4000-8000-000000000001', operation, profile_ref, input };
}

test('连接器协议接受不包含聊天会话的管理帧', () => {
  assert.deepEqual(bridgeFrame(JSON.stringify(frame('cron.list'))), frame('cron.list'));
  assert.throws(() => bridgeFrame(JSON.stringify(frame('cron.list', {}, 'all'))));
  assert.throws(() => bridgeFrame(JSON.stringify({ ...frame('cron.list'), operation: 'config.raw' })));
});

async function dashboard(t: TestContext, respond: (method: string, url: string, body: Record<string, unknown>) => object | string,
  fetchRelease: typeof fetch = async () => new Response(null, { status: 503 })) {
  const requests: string[] = [];
  const server = createServer(async (request, reply) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk);
    const raw = Buffer.concat(chunks).toString();
    requests.push(`${request.method} ${request.url}`);
    try {
      assert.equal(request.headers['x-hermes-session-token'], 'dashboard-test-token');
      const result = respond(request.method!, request.url!, raw ? JSON.parse(raw) : undefined);
      if (typeof result === 'string') {
        assert.equal(request.headers.range, 'bytes=-262144');
        reply.setHeader('content-type', 'text/plain');
        reply.end(result);
      } else {
        reply.setHeader('content-type', 'application/json');
        reply.end(JSON.stringify(result));
      }
    } catch {
      reply.statusCode = 500;
      reply.end('{}');
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const { createDashboardManagement } = await import('../src/management.js');
  const run = createDashboardManagement(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, 'dashboard-test-token', fetchRelease);
  return { run, requests };
}

test('主机升级校验控制台所属档案、Git 安装与两次检查的目标，确认只能触发一次', async t => {
  let method = 'git';
  let version = '0.15';
  let rollback = false;
  let refuse = false;
  const action = 'a1'.repeat(16);
  const { run, requests } = await dashboard(t, (verb, path) => {
    if (path === '/api/profiles') return { profiles: [{ name: 'work', path: '/profiles/work' }, { name: 'secondary', path: '/profiles/secondary' }] };
    if (path === '/api/profiles/active') return { current: 'work', active: 'secondary' };
    if (path === '/api/hermes/update/check?force=true') return { install_method: method, current_version: '0.14', behind: 2,
      can_apply: method === 'git', update_available: true, source_version: version, rollback_to: rollback ? version : null };
    if (path === '/api/hermes/update') {
      assert.equal(verb, 'POST');
      return refuse ? { ok: false, error: 'dashboard_update_managed_externally' } : { ok: true, pid: 138, name: 'hermes-update', action_id: action };
    }
    throw Error(path);
  });
  const update = (args: string, profile = 'work', session = 'sid') => run.updateHost!(profile, '/profiles/' + profile, session, args);
  const token = async () => {
    const notice = await update('apply');
    assert.match(notice, /所有档案.*重启/u);
    const match = /\/update confirm ([a-f0-9-]{36})/u.exec(notice);
    assert.ok(match);
    return 'confirm ' + match[1];
  };
  assert.match(await update('check'), /apply/u);
  for (method of ['docker', 'managed-runtime', 'nix', 'apt', 'desktop-app']) {
    await assert.rejects(update('apply'), /主机管理/u);
  }
  method = 'git';
  await assert.rejects(update('apply', 'secondary'), /控制台所属/u);
  await assert.rejects(run.updateHost!('work', '/wrong/host/work', 'sid', 'apply'), /不匹配/u);
  const old = await token();
  await assert.rejects(update(old, 'work', 'other-session'), /失效/u);
  version = '0.16';
  await assert.rejects(update(old), /目标已变化/u);
  assert.ok(!requests.some(item => item.startsWith('POST ')));
  rollback = true;
  assert.match(await update('apply'), /回退到 0.16/u);
  const confirmation = await token();
  const results = await Promise.allSettled([update(confirmation), update(confirmation)]);
  assert.equal(results.filter(row => row.status === 'fulfilled' && row.value.includes(action)).length, 1);
  assert.equal(requests.filter(item => item === 'POST /api/hermes/update').length, 1);
  refuse = true;
  const rejected = await token();
  await assert.rejects(update(rejected), /拒绝执行/u);
  await assert.rejects(update(rejected), /失效/u);
  assert.equal(requests.filter(item => item === 'POST /api/hermes/update').length, 2);
});

test('升级连接中断保留未知结果，按操作编号查询官方完成回执', async t => {
  const expected = 'bc'.repeat(16);
  let receipt: Record<string, unknown> = { action_id: 'a0'.repeat(16), outcome: 'success' };
  let running = true;
  const { run, requests } = await dashboard(t, (_verb, path) => {
    if (path === '/api/profiles') return { profiles: [{ name: 'work', path: '/profiles/work' }] };
    if (path === '/api/profiles/active') return { current: 'work' };
    if (path === '/api/hermes/update/check?force=true') return { install_method: 'git', current_version: '1.2', can_apply: true, update_available: true };
    if (path === '/api/actions/hermes-update/status?lines=1') return { name: 'hermes-update', running, receipt };
    throw Error('模拟失去 POST 回执');
  });
  const update = (args: string) => run.updateHost!('work', '/profiles/work', 'sid', args);
  const confirmation = (await update('apply')).match(/confirm [a-f0-9-]{36}/u)![0];
  await assert.rejects(update(confirmation), error => error instanceof Error && 'status' in error && error.status === 'unknown');
  await assert.rejects(update(confirmation), /失效/u);
  assert.equal(requests.filter(item => item.startsWith('POST ')).length, 1);
  assert.match(await update('status'), /正在升级/u);
  assert.match(await update('status ' + expected), /尚未提供此编号的完成回执/u);
  running = false;
  receipt = { action_id: expected, outcome: 'partial' };
  assert.match(await update('status ' + expected), /部分完成/u);
  receipt = { action_id: expected, outcome: 'success', post_version: '1.3', followups: [{ step: 'restart' }] };
  assert.match(await update('status ' + expected), /1\.3.*待处理/u);
});

test('版本页读取主机版本，确认同一目标后只启动一次升级，并按编号核对结果', async t => {
  const action = 'ab'.repeat(16);
  let target = '2.2';
  let method = 'git';
  let available = true;
  let receiptId = 'cd'.repeat(16);
  const { run, requests } = await dashboard(t, (verb, path) => {
    if (path === '/api/profiles/active') return { current: 'work' };
    if (path === '/api/hermes/update/check' || path === '/api/hermes/update/check?force=true') {
      return { current_version: '2.1', install_method: method, can_apply: method === 'git',
        update_available: available, behind: available ? 1 : 0, source_version: target, rollback_to: target };
    }
    if (verb === 'POST' && path === '/api/hermes/update') return { ok: true, name: 'hermes-update', action_id: action };
    if (path === '/api/actions/hermes-update/status?lines=1') return { name: 'hermes-update', running: false,
      receipt: { action_id: receiptId, outcome: 'success', post_version: target, followups: [{ step: 'restart' }] } };
    throw Error(path);
  });
  const version = await run(frame('agent.version', {}, 'secondary'));
  assert.equal(version.ok, true);
  assert.deepEqual(version.ok && version.data, { current_version: '2.1', install_method: 'git', owner_profile: 'work',
    availability: 'available', target_version: '2.2', rollback: true, refresh_supported: true });
  assert.ok(requests.includes('GET /api/hermes/update/check'));
  assert.ok(!requests.some(r => r.includes('force=true')));
  async function prepare() {
    const result = await run(frame('agent.update.prepare'));
    assert.ok(result.ok);
    const preview = result.data as { message: string; confirm: string };
    assert.match(preview.message, /回退到.*所有档案/u);
    assert.match(preview.confirm, /^[a-f0-9-]{36}$/u);
    return preview.confirm;
  }
  const apply = (confirm: string, profile = 'work') => run(frame('agent.update.apply', { confirm }, profile));
  assert.equal((await run(frame('agent.update.prepare', {}, 'secondary'))).ok, false);
  const stale = await prepare();
  target = '2.3';
  assert.equal((await apply(stale)).ok, false);
  const confirm = await prepare();
  assert.equal((await apply(confirm, 'secondary')).ok, false);
  assert.equal((await run(frame('agent.update.apply', { confirm, command: 'other' }))).ok, false);
  assert.equal(requests.filter(r => r.startsWith('POST')).length, 0);
  const started = await apply(confirm);
  assert.deepEqual(started.ok && started.data, { action_id: action, already_running: false });
  assert.equal((await apply(confirm)).ok, false);
  assert.equal(requests.filter(r => r.startsWith('POST')).length, 1);
  async function status() {
    const result = await run(frame('agent.update.status', { action_id: action }));
    assert.ok(result.ok);
    return result.data as { state: string; message: string };
  }
  assert.equal((await status()).state, 'unknown');
  receiptId = action;
  assert.match((await status()).message, /2\.3.*待处理/u);
  available = false;
  const latest = await run(frame('agent.update.prepare'));
  assert.ok(latest.ok);
  assert.equal((latest.data as { confirm?: string }).confirm, undefined);
  method = 'docker';
  const external = await run(frame('agent.version'));
  assert.equal(external.ok && (external.data as { availability: string }).availability, 'external');
  assert.equal((await run(frame('agent.update.prepare'))).ok, false);
  assert.equal(requests.filter(r => r.startsWith('POST')).length, 1);
});

test('版本页从失败缓存恢复，合并并发查询，限流时保留上次的可用版本', async t => {
  let installed = '2.1';
  let target: string | undefined = '2.2';
  let cached: string | undefined;
  let forced = 0;
  const failure = () => ({ install_method: 'git', current_version: installed, can_apply: true, behind: null, update_available: false });
  const { run, requests } = await dashboard(t, (_verb, path) => {
    if (path === '/api/profiles/active') return { current: 'work' };
    if (path === '/api/hermes/update/check?force=true') { forced++; cached = target; }
    else if (path !== '/api/hermes/update/check') throw Error(path);
    return cached ? { ...failure(), behind: 1, update_available: true, source_version: cached } : failure();
  });
  async function read(input = {}) {
    const result = await run(frame('agent.version', input));
    assert.ok(result.ok);
    return result.data as { availability: string; target_version?: string; last_known_available_version?: string };
  }
  const paired = await Promise.all([read(), read()]);
  assert.ok(paired.every(v => v.target_version === '2.2'));
  assert.equal(forced, 1);
  target = '2.3';
  assert.equal((await read({ refresh: true })).target_version, '2.3');
  target = undefined;
  const offline = await read({ refresh: true });
  assert.equal(offline.availability, 'unknown');
  assert.equal(offline.last_known_available_version, '2.3');
  assert.equal(offline.target_version, undefined);
  const attempts = forced;
  assert.equal((await read()).last_known_available_version, '2.3');
  assert.equal(forced, attempts);
  assert.equal((await run(frame('agent.update.prepare'))).ok, false);
  installed = '2.3';
  assert.equal((await read()).last_known_available_version, undefined);
  assert.equal((await run(frame('agent.version', { refresh: 'true' }))).ok, false);
  assert.ok(requests.every(item => item.startsWith('GET ')));
});

test('原生源不可用时，官方发布页可在首次读取时提供稳定版，不能用于批准升级', async t => {
  const native = (_method: string, path: string) => path === '/api/profiles/active' ? { current: 'work' }
    : { install_method: 'git', current_version: '2.1', can_apply: true, behind: null, update_available: false };
  let upstreamCalls = 0;
  const { run } = await dashboard(t, native, async (url, init) => {
    assert.equal(String(url), 'https://github.com/NousResearch/hermes-agent/releases/latest');
    assert.equal(init?.redirect, 'manual');
    assert.equal(init?.method, 'HEAD');
    assert.equal(new Headers(init?.headers).has('authorization'), false);
    upstreamCalls++;
    return new Response(null, { status: 302, headers: { location: '/NousResearch/hermes-agent/releases/tag/v2.3.4' } });
  });
  for (const profile of ['work', 'secondary']) {
    const read = await run(frame('agent.version', {}, profile));
    assert.ok(read.ok);
    assert.deepEqual(read.data, { current_version: '2.1', install_method: 'git', owner_profile: 'work',
      refresh_supported: true, availability: 'unknown', published_stable_version: '2.3.4' });
  }
  assert.equal(upstreamCalls, 1);
  assert.equal((await run(frame('agent.update.prepare'))).ok, false);
  for (const location of ['https://example.org/NousResearch/hermes-agent/releases/tag/v2.3.4',
    '/other/repo/releases/tag/v2.3.4', '/NousResearch/hermes-agent/releases/tag/v2.3.4-rc.1']) {
    const other = await dashboard(t, native, async () => new Response(null, { status: 302, headers: { location } }));
    const read = await other.run(frame('agent.version'));
    assert.ok(read.ok);
    assert.equal((read.data as { published_stable_version?: string }).published_stable_version, undefined);
  }
});

test('版本页忽略其他主机任务的回执，旧控制台仍显示运行版本', async t => {
  const { run } = await dashboard(t, (_method, path) => {
    if (path === '/api/profiles/active') return { current: 'work' };
    if (path === '/api/health') return { ok: true, version: '2.1', displayVersion: '2.1-dev.3' };
    if (path === '/api/actions/hermes-update/status?lines=1') return {
      name: 'hermes-update', running: false, receipt: { outcome: 'updates-available', action_id: null },
    };
    throw Error('此控制台未启用升级接口');
  });
  const state = await run(frame('agent.update.status'));
  assert.equal(state.ok && (state.data as { state: string }).state, 'idle');
  const info = await run(frame('agent.version'));
  assert.deepEqual(info.ok && info.data, { current_version: '2.1-dev.3', availability: 'unknown' });
});

test('Nous 登录只返回设备确认所需字段，轮询与取消绑定同一档案', async (t) => {
  const id = 'a_test_device_login_123';
  const { run, requests } = await dashboard(t, (method, path) => {
    assert.ok(path.endsWith('?profile=work'));
    if (method === 'POST') return { session_id: id, flow: 'device_code', verification_url: 'https://portal.example/device',
      user_code: 'ABCD-EFGH', device_code: 'private-token', expires_in: 600, poll_interval: 3 };
    if (method === 'GET') return { session_id: id, status: 'approved', account_email: 'private@example.com', access_token: 'private-token' };
    return {};
  });
  const start = await run(frame('nous.start'));
  assert.deepEqual(start.ok && start.data, { session_id: id, url: 'https://portal.example/device', code: 'ABCD-EFGH', expires_in: 600, interval: 3 });
  for (const operation of ['nous.poll', 'nous.cancel'] as const) {
    assert.equal((await run(frame(operation, { session_id: id }, 'other'))).ok, false);
  }
  const poll = await run(frame('nous.poll', { session_id: id }));
  assert.deepEqual(poll.ok && poll.data, { status: 'approved' });
  assert.equal((await run(frame('nous.cancel', { session_id: id }))).ok, true);
  assert.equal((await run(frame('nous.poll', { session_id: id }))).ok, false);
  assert.deepEqual(requests, ['POST /api/providers/oauth/nous/start?profile=work', 'GET /api/providers/oauth/nous/poll/' + id + '?profile=work',
    'DELETE /api/providers/oauth/sessions/' + id + '?profile=work']);
});

test('定时任务编辑仅作用于选定配置档案，并拒绝覆盖档案或修改只读字段', async (t) => {
  const { run, requests } = await dashboard(t, (method, url, body) => {
    assert.equal(method, 'PUT');
    assert.equal(url, '/api/cron/jobs/job-7?profile=work');
    assert.deepEqual(body, { updates: { name: '晨间任务', skills: ['weather'], skill: null } });
    return { id: 'job-7', name: '晨间任务', enabled: true };
  });
  assert.equal((await run(frame('cron.edit', { id: 'job-7', updates: { name: '晨间任务', skills: ['weather'] } }))).ok, true);
  for (const updates of [{ profile: 'outside' }, { next_run_at: 'now' }]) {
    assert.equal((await run(frame('cron.edit', { id: 'job-7', updates }))).ok, false);
  }
  assert.deepEqual(requests, ['PUT /api/cron/jobs/job-7?profile=work']);
});

test('返回定时任务历史时省略完整会话提示词和模型配置', async (t) => {
  const { run } = await dashboard(t, (_method, url) => {
    assert.equal(url, '/api/cron/jobs/job-7/runs?limit=20&profile=work');
    return { runs: Array.from({ length: 20 }, (_, i) => ({ id: `run-${i}`, title: '每日任务', started_at: 42,
      ended_at: null, is_active: false, system_prompt: 'x'.repeat(50 * 1024), model_config: 'server-only' })), limit: 20 };
  });
  const result = await run(frame('cron.runs', { id: 'job-7' }));
  assert.ok(result.ok);
  const { runs } = result.data as { runs: unknown[] };
  assert.equal(runs.length, 20);
  assert.deepEqual(runs[0], { id: 'run-0', title: '每日任务', started_at: 42, ended_at: null, is_active: false });
});

test('日志请求读取选定配置档案并筛选近期日志', async (t) => {
  const { run, requests } = await dashboard(t, (_method, url) => {
    if (url === '/api/profiles/active') return { active: 'work', current: 'default' };
    if (url === '/api/profiles') return { profiles: [{ name: 'work', path: '/srv/hermes/profiles/work' }] };
    if (url === '/api/config?profile=work') return { logging: { level: 'WARNING' } };
    assert.equal(url, '/api/files/download?path=%2Fsrv%2Fhermes%2Fprofiles%2Fwork%2Flogs%2Ferrors.log');
    return '2026-11-13 12:00:00,010 WARNING gateway.run: Sync 模块响应延迟\n'
      + '2026-11-13 12:00:00,011 ERROR tools.mcp_tool: Sync 模块执行失败\n'
      + '2026-11-13 12:00:00,012 ERROR gateway.run: Sync 模块执行失败\n';
  });
  const result = await run(frame('logs.read', { file: 'errors', level: 'ERROR', component: 'gateway', search: 'SYNC', lines: 50 }));
  assert.ok(result.ok);
  assert.deepEqual(result.data, { file: 'errors', level: 'WARNING', lines: ['2026-11-13 12:00:00,012 ERROR gateway.run: Sync 模块执行失败'] });
  assert.equal(requests.some((path) => path.startsWith('GET /api/logs')), false);
});

test('编辑 MCP 服务器时保留现有凭据和其他服务器', async (t) => {
  const servers = {
    weather: { url: 'https://old.example/mcp', enabled: false, headers: { Authorization: 'Bearer ${WEATHER_KEY}' } },
    local: { command: 'node', args: ['server.js'] },
  };
  const { run } = await dashboard(t, (method, url, body) => {
    if (method === 'GET' && url === '/api/config/raw?profile=work') return { yaml: [
      'http_defaults: &http_defaults', '  enabled: false', '  headers:', '    Authorization: Bearer ${WEATHER_KEY}',
      'mcp_servers:', '  weather:', '    <<: *http_defaults', '    url: https://old.example/mcp', '  local:',
      '    command: node', '    args: [server.js]',
    ].join('\n') };
    assert.equal(url, '/api/mcp/servers?profile=work');
    assert.equal(method, 'PUT');
    assert.deepEqual(body, { servers: { ...servers, weather: { ...servers.weather, url: 'https://new.example/mcp' } } });
    return { ok: true };
  });
  const result = await run(frame('mcp.edit', { name: 'weather', url: 'https://new.example/mcp' }));
  assert.equal(result.ok, true);
  assert.doesNotMatch(JSON.stringify(result), /WEATHER_KEY/);
});

test('MCP 列表保留引用原文、遮蔽内联凭据并规范化工具过滤条件', async (t) => {
  const { run } = await dashboard(t, (_method, url) => {
    assert.equal(url, '/api/config/raw?profile=work');
    return { yaml: 'mcp_servers:\n  weather:\n    command: node\n    args: [server.js, --token, "${WEATHER_KEY}", --secret=abcd]\n    tools:\n      include: lookup_*\n' };
  });
  const result = await run(frame('mcp.list'));
  assert.ok(result.ok);
  assert.deepEqual(result.data, { servers: [{ name: 'weather', transport: 'stdio', command: 'node', args: ['server.js', '--token', '${WEATHER_KEY}', '--secret=••••'],
    env_keys: [], enabled: true, tools: { include: ['lookup_*'], exclude: [] }, args_masked: true }] });
});

test('轮换 MCP Bearer 令牌时仅更新选定配置档案下该服务器托管的凭据', async (t) => {
  const { run, requests } = await dashboard(t, (method, url, body) => {
    if (method === 'GET') {
      assert.equal(url, '/api/config/raw?profile=work');
      return { yaml: [
        'mcp_servers:', '  my-weather:', '    url: https://weather.example/mcp',
        '    headers:', '      Authorization: Bearer ${MCP_MY_WEATHER_API_KEY}',
        '  custom:', '    url: https://custom.example/mcp', '    headers:', '      Authorization: Bearer ${CUSTOM_API_KEY}',
      ].join('\n') };
    }
    assert.equal(method, 'PUT');
    assert.equal(url, '/api/env?profile=work');
    assert.deepEqual(body, { key: 'MCP_MY_WEATHER_API_KEY', value: 'replacement-token' });
    return { ok: true, value: body.value };
  });
  const listing = await run(frame('mcp.list'));
  assert.ok(listing.ok);
  const { servers } = listing.data as { servers: { name: string; bearer_managed?: boolean }[] };
  assert.equal(servers.find((row) => row.name === 'my-weather')?.bearer_managed, true);
  assert.equal(servers.find((row) => row.name === 'custom')?.bearer_managed, undefined);
  const foreign = await run(frame('mcp.token', { name: 'custom', bearer_token: 'replacement-token' }));
  assert.ok(!foreign.ok);
  assert.equal(foreign.status, 422);
  const result = await run(frame('mcp.token', { name: 'my-weather', bearer_token: 'Bearer replacement-token' }));
  assert.ok(result.ok);
  assert.deepEqual(result.data, { ok: true });
  assert.equal(requests.filter((path) => path.startsWith('PUT ')).length, 1);
});

test('MCP 连接测试拒绝使用其他运行配置档案的环境变量凭据', async (t) => {
  const { run, requests } = await dashboard(t, (_method, url) => {
    if (url === '/api/config/raw?profile=work') return { yaml: 'mcp_servers:\n  weather:\n    url: https://example.com/mcp\n    headers:\n      Authorization: Bearer ${WEATHER_KEY}\n' };
    if (url === '/api/profiles/active') return { active: 'work', current: 'default' };
    throw new Error('控制台不应执行连接测试');
  });
  const result = await run(frame('mcp.test', { name: 'weather' }));
  assert.ok(!result.ok);
  assert.equal(result.status, 409);
  assert.equal(requests.some((request) => request.startsWith('POST ')), false);
});

test('为默认配置档案安装时要求控制台运行在默认档案且选中默认档案', async (t) => {
  const { run, requests } = await dashboard(t, () => ({ active: 'work', current: 'default' }));
  const result = await run(frame('skill.install', { identifier: 'official/creative/pixel-art' }, 'default'));
  assert.ok(!result.ok);
  assert.equal(result.status, 409);
  assert.deepEqual(requests, ['GET /api/profiles/active']);
});

test('安装回执归属对应配置档案，并提供启动安装的进程状态', async (t) => {
  const action = 'skills-install-official-creative-pixel-art-c9627dec';
  let pid = 42;
  let started = false;
  const { run, requests } = await dashboard(t, (method, url) => {
    if (method === 'POST') {
      assert.equal(url, '/api/skills/hub/install?profile=work');
      started = true;
      return { ok: true, name: action, pid };
    }
    assert.equal(url, `/api/actions/${action}/status?lines=60`);
    return { running: false, pid: started ? pid : 12, exit_code: 0, lines: ['Installed: creative/pixel-art'] };
  });
  const result = await run(frame('skill.install', { identifier: 'official/creative/pixel-art' }));
  assert.ok(result.ok);
  const { name } = result.data as { name: string };
  assert.notEqual(name, action);
  const other = await run(frame('action.status', { name }, 'default'));
  assert.ok(!other.ok);
  assert.equal(other.status, 404);
  const own = await run(frame('action.status', { name }));
  assert.ok(own.ok);
  assert.deepEqual(own.data, { running: false, exit_code: 0 });
  pid += 1;
  const replaced = await run(frame('action.status', { name }));
  assert.ok(replaced.ok);
  assert.deepEqual(replaced.data, { running: false, exit_code: null });
  assert.equal(requests.length, 4);
});

test('模型配置返回现有主模型接口地址，并拒绝缺少接口地址的辅助模型密钥', async (t) => {
  const { run, requests } = await dashboard(t, (_method, url) => {
    if (url === '/api/model/auxiliary?profile=work') return { main: { provider: 'custom', model: 'my-model' }, tasks: [] };
    assert.equal(url, '/api/config/raw?profile=work');
    return { yaml: 'model:\n  provider: custom\n  base_url: https://models.example/v1\n  api_key: ${MODEL_KEY}\n' };
  });
  const result = await run(frame('model.list'));
  assert.ok(result.ok);
  assert.deepEqual(result.data, { main: { provider: 'custom', model: 'my-model', base_url: 'https://models.example/v1' }, tasks: [] });
  const invalid = await run(frame('model.set', { scope: 'auxiliary', task: 'vision', provider: 'openai', model: 'my-model', api_key: 'key' }));
  assert.ok(!invalid.ok);
  assert.equal(invalid.status, 422);
  assert.equal(requests.some((request) => request.startsWith('POST ')), false);
});

test('从 MCP 目录安装时只接受目录条目声明的环境变量', async (t) => {
  const { run, requests } = await dashboard(t, (_method, url) => {
    assert.equal(url, '/api/mcp/catalog?profile=work');
    return { entries: [{ name: 'weather', required_env: [{ name: 'WEATHER_KEY' }] }] };
  });
  const result = await run(frame('mcp.install', { name: 'weather', env: { HERMES_DASHBOARD_SESSION_TOKEN: 'invalid' } }));
  assert.equal(result.ok, false);
  assert.deepEqual(requests, ['GET /api/mcp/catalog?profile=work']);
});

test('模型密钥管理仅返回服务商元数据', async (t) => {
  const { run, requests } = await dashboard(t, (method, url, body) => {
    assert.equal(url, '/api/env?profile=work');
    if (method === 'PUT') {
      assert.deepEqual(body, { key: 'OPENAI_API_KEY', value: 'replacement-key' });
      return { ok: true, value: body.value };
    }
    if (method === 'DELETE') {
      assert.deepEqual(body, { key: 'OPENAI_API_KEY' });
      return { ok: true };
    }
    return {
      OPENAI_API_KEY: { category: 'provider', provider: 'openai', provider_label: 'OpenAI', is_password: true, is_set: true, redacted_value: 'secret-preview' },
      HERMES_DASHBOARD_SESSION_TOKEN: { category: 'custom', is_password: true, is_set: true },
    };
  });
  const listing = await run(frame('model.keys'));
  assert.ok(listing.ok);
  assert.deepEqual(listing.data, [{ key: 'OPENAI_API_KEY', provider: 'openai', label: 'OpenAI', configured: true }]);
  assert.equal((await run(frame('model.key', { key: 'HERMES_DASHBOARD_SESSION_TOKEN', value: 'replacement-key' }))).ok, false);
  const written = await run(frame('model.key', { key: 'OPENAI_API_KEY', value: 'replacement-key' }));
  assert.ok(written.ok);
  assert.doesNotMatch(JSON.stringify(written), /replacement-key/);
  assert.equal((await run(frame('model.key.remove', { key: 'HERMES_DASHBOARD_SESSION_TOKEN' }))).ok, false);
  assert.equal((await run(frame('model.key.remove', { key: 'OPENAI_API_KEY' }))).ok, true);
  assert.equal(requests.filter((request) => request.startsWith('PUT')).length, 1);
  assert.equal(requests.filter((request) => request.startsWith('DELETE')).length, 1);
});
