import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import test, { type TestContext } from 'node:test';
import type {
  ConfigNode,
  ConfigPathSegment,
  ManagementOperation,
  ManagementRequest,
  ProfileConfigDocument,
  ProfileConfigPatchResult,
  ProfileEnvList,
} from '@hermes-mobile/protocol';
import { dump, load } from 'js-yaml';
import { createDashboardManagement } from '../src/management.js';
import { applyConfigPatchToYaml, buildPartialConfigMerge } from '../src/profile-config-patch.js';
import { computeConfigRevision } from '../src/profile-config-schema.js';
import { bridgeFrame } from '../src/wire.js';

function frame(operation: ManagementOperation, input: Record<string, unknown> = {}, profile_ref = 'work'): ManagementRequest {
  return { type: 'management_request', request_id: '00000000-0000-4000-8000-000000000099', operation, profile_ref, input };
}

type MockResponse = { status?: number; body?: unknown } | Record<string, unknown>;

async function dashboard(
  t: TestContext,
  respond: (method: string, url: string, body: Record<string, unknown> | undefined) => MockResponse,
) {
  const requests: { method: string; url: string; body: Record<string, unknown> | undefined }[] = [];
  const server = createServer(async (request, reply) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk);
    const raw = Buffer.concat(chunks).toString();
    const parsedBody = raw ? JSON.parse(raw) as Record<string, unknown> : undefined;
    requests.push({ method: request.method!, url: request.url!, body: parsedBody });
    try {
      assert.equal(request.headers['x-hermes-session-token'], 'dashboard-test-token');
      const result = respond(request.method!, request.url!, parsedBody);
      const status = typeof result.status === 'number' ? result.status : undefined;
      reply.statusCode = status ?? 200;
      reply.setHeader('content-type', 'application/json');
      reply.end(JSON.stringify(status !== undefined ? (result.body ?? {}) : result));
    } catch {
      reply.statusCode = 500;
      reply.end('{}');
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const run = createDashboardManagement(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, 'dashboard-test-token');
  return { run, requests };
}

function findNode(doc: ProfileConfigDocument, targetPath: readonly ConfigPathSegment[]): ConfigNode | undefined {
  const wanted = JSON.stringify(targetPath);
  function walk(nodes: readonly ConfigNode[]): ConfigNode | undefined {
    for (const node of nodes) {
      if (JSON.stringify(node.path) === wanted) return node;
      if (node.children) {
        const hit = walk(node.children);
        if (hit) return hit;
      }
      if (node.items) {
        for (const row of node.items) {
          const hit = walk(row);
          if (hit) return hit;
        }
      }
    }
    return undefined;
  }
  for (const section of doc.sections) {
    const hit = walk(section.nodes);
    if (hit) return hit;
  }
  return undefined;
}

function deepMerge(target: Record<string, unknown>, patch: Record<string, unknown>): Record<string, unknown> {
  const next: Record<string, unknown> = { ...target };
  for (const [key, value] of Object.entries(patch)) {
    if (
      value !== null
      && typeof value === 'object'
      && !Array.isArray(value)
      && next[key] !== null
      && typeof next[key] === 'object'
      && !Array.isArray(next[key])
    ) {
      next[key] = deepMerge(next[key] as Record<string, unknown>, value as Record<string, unknown>);
    } else {
      next[key] = value;
    }
  }
  return next;
}

test('管理帧接受配置与环境变量新操作，但仍拒绝 config.raw', () => {
  for (const op of ['config.read', 'config.patch', 'env.list', 'env.set', 'env.remove'] as const) {
    assert.deepEqual(bridgeFrame(JSON.stringify(frame(op))), frame(op));
  }
  assert.throws(() => bridgeFrame(JSON.stringify({ ...frame('config.read'), operation: 'config.raw' })));
});

test('env.list 隔离系统安全键与服务商密码密钥，保留非密码服务商变量且永不下发值或预览', async (t) => {
  const rawYaml = [
    '# ${IGNORED_COMMENT_VAR}',
    'platforms:',
    '  telegram:',
    '    bot_token: ${TELEGRAM_BOT_TOKEN}',
    'custom:',
    '  webhook_secret: "${env:UNSET_REFERENCED_SECRET}"',
  ].join('\n');

  const envPayload = {
    OPENAI_API_KEY: {
      category: 'provider', provider: 'openai', provider_label: 'OpenAI',
      is_password: true, is_set: true, value: 'sk-openai-real', redacted_value: 'secret-preview',
    },
    AWS_REGION: {
      category: 'provider', provider: 'bedrock', provider_label: 'AWS Bedrock 区域',
      is_password: false, is_set: true, value: 'us-east-1', redacted_value: 'us-e...',
    },
    HERMES_DASHBOARD_SESSION_TOKEN: { category: 'custom', is_password: true, is_set: true, redacted_value: 'secret-preview' },
    PATH: { category: 'custom', is_password: false, is_set: true, value: '/usr/bin' },
    PYTHONPATH: { category: 'custom', is_password: false, is_set: true, value: '/opt/py' },
    LD_PRELOAD: { category: 'custom', is_password: false, is_set: true, value: '/lib/x.so' },
    HERMES_HOME: { category: 'custom', is_password: false, is_set: true, value: '/home/h' },
    NODE_OPTIONS: { category: 'custom', is_password: false, is_set: true, value: '--inspect' },
    SSH_AUTH_SOCK: { category: 'custom', is_password: false, is_set: true, value: '/tmp/ssh' },
    CURL_CA_BUNDLE: { category: 'custom', is_password: false, is_set: true, value: '/etc/ca' },
    TELEGRAM_BOT_TOKEN: {
      category: 'telegram', label: 'Telegram Bot', is_password: true, is_set: true,
      value: '123:tg-real-secret', redacted_value: 'secret-preview',
    },
    TAVILY_API_KEY: { category: 'search', label: 'Tavily', is_password: true, is_set: false },
    MY_CUSTOM_SET_VAR: { category: 'rare_internal', is_password: false, is_set: true, value: 'custom-val' },
    RARE_UNSET_VAR: { category: 'rare_internal', is_password: false, is_set: false },
  };

  const { run } = await dashboard(t, (_method, url) => {
    if (url === '/api/env?profile=work') return envPayload;
    if (url === '/api/config/raw?profile=work') return { yaml: rawYaml };
    throw new Error(url);
  });

  const result = await run(frame('env.list'));
  assert.ok(result.ok);
  const serialized = JSON.stringify(result.data);
  assert.doesNotMatch(serialized, /secret-preview|sk-openai-real|123:tg-real-secret|us-east-1|custom-val/);

  const { entries } = result.data as ProfileEnvList;
  const byKey = new Map(entries.map((entry) => [entry.key, entry]));

  // Blocked system keys and managed password provider keys are excluded
  for (const excluded of [
    'OPENAI_API_KEY', 'HERMES_DASHBOARD_SESSION_TOKEN', 'PATH', 'PYTHONPATH',
    'LD_PRELOAD', 'HERMES_HOME', 'NODE_OPTIONS', 'SSH_AUTH_SOCK', 'CURL_CA_BUNDLE',
    'RARE_UNSET_VAR', 'IGNORED_COMMENT_VAR',
  ]) {
    assert.equal(byKey.has(excluded), false, `expected ${excluded} to be excluded`);
  }

  // Non-password category==="provider" variable stays editable via env.*
  assert.deepEqual(byKey.get('AWS_REGION'), {
    key: 'AWS_REGION',
    category: 'provider',
    label: 'AWS Bedrock 区域',
    configured: true,
    referenced_in_config: false,
  });

  // Referenced vars (both existing and config-only) are tagged referenced_in_config: true
  assert.deepEqual(byKey.get('TELEGRAM_BOT_TOKEN'), {
    key: 'TELEGRAM_BOT_TOKEN',
    category: 'telegram',
    label: 'Telegram Bot',
    configured: true,
    referenced_in_config: true,
  });
  assert.deepEqual(byKey.get('UNSET_REFERENCED_SECRET'), {
    key: 'UNSET_REFERENCED_SECRET',
    category: 'custom',
    configured: false,
    referenced_in_config: true,
  });
  assert.deepEqual(byKey.get('TAVILY_API_KEY'), {
    key: 'TAVILY_API_KEY',
    category: 'search',
    label: 'Tavily',
    configured: false,
    referenced_in_config: false,
  });
  assert.equal(byKey.get('MY_CUSTOM_SET_VAR')?.configured, true);
});

test('env.set 与 env.remove 拦截系统安全键、大小写/空白绕过、服务商密码密钥、非法值，且错误不回显密钥', async (t) => {
  let failNextPut = false;
  const envPayload = {
    OPENAI_API_KEY: { category: 'provider', provider: 'openai', is_password: true, is_set: true },
    AWS_REGION: { category: 'provider', provider: 'bedrock', is_password: false, is_set: true },
  };
  const { run, requests } = await dashboard(t, (method, url, body) => {
    assert.equal(url, '/api/env?profile=work');
    if (method === 'GET') return envPayload;
    if (method === 'PUT') {
      if (failNextPut) {
        return { status: 422, body: { detail: `Invalid secret value: ${String(body?.value)}` } };
      }
      return { ok: true, value: body?.value };
    }
    if (method === 'DELETE') return { ok: true };
    throw new Error(`${method} ${url}`);
  });

  const blockedOrInvalidCases: Record<string, unknown>[] = [
    { key: ' path ', value: '/tmp' },
    { key: 'ld_preload', value: '/lib/evil.so' },
    { key: 'HERMES_DASHBOARD_SESSION_TOKEN', value: 'hacked' },
    { key: 'NODE_OPTIONS', value: '--require evil.js' },
    { key: 'OPENAI_API_KEY', value: 'sk-should-use-models' },
    { key: 'lower_case', value: 'ok' },
    { key: '123_BAD', value: 'ok' },
    { key: 'MY_WEBHOOK_SECRET', value: '' },
    { key: 'MY_WEBHOOK_SECRET', value: '   ' },
    { key: 'MY_WEBHOOK_SECRET', value: 'line1\nline2' },
    { key: 'MY_WEBHOOK_SECRET', value: 'line1\rline2' },
    { key: 'MY_WEBHOOK_SECRET', value: 'a'.repeat(4097) },
  ];

  for (const bad of blockedOrInvalidCases) {
    const res = await run(frame('env.set', bad));
    assert.equal(res.ok, false, `expected env.set(${JSON.stringify(bad)}) to fail`);
    if (!res.ok) assert.equal(res.status, 422);
  }
  for (const badKey of [' path ', 'ld_preload', 'HERMES_DASHBOARD_SESSION_TOKEN', 'OPENAI_API_KEY']) {
    const res = await run(frame('env.remove', { key: badKey }));
    assert.equal(res.ok, false);
    if (!res.ok) assert.equal(res.status, 422);
  }
  assert.equal(requests.filter((r) => r.method === 'PUT' || r.method === 'DELETE').length, 0);

  // Valid writes: custom secret + non-password provider variable
  const setCustom = await run(frame('env.set', { key: 'MY_WEBHOOK_SECRET', value: 'whsec-top-secret' }));
  assert.ok(setCustom.ok);
  assert.deepEqual(setCustom.data, { ok: true });
  assert.doesNotMatch(JSON.stringify(setCustom), /whsec-top-secret/);

  const setRegion = await run(frame('env.set', { key: 'AWS_REGION', value: 'ap-northeast-1' }));
  assert.ok(setRegion.ok);
  assert.deepEqual(setRegion.data, { ok: true });

  // Upstream 422 error detail must not echo the submitted secret
  failNextPut = true;
  const failed = await run(frame('env.set', { key: 'MY_WEBHOOK_SECRET', value: 'do-not-echo-this-secret' }));
  assert.equal(failed.ok, false);
  if (!failed.ok) {
    assert.equal(failed.status, 422);
    assert.doesNotMatch(failed.message, /do-not-echo-this-secret/);
  }
  failNextPut = false;

  // Remove custom variable
  const removed = await run(frame('env.remove', { key: 'MY_WEBHOOK_SECRET' }));
  assert.ok(removed.ok);
  assert.deepEqual(removed.data, { ok: true });
  assert.deepEqual(requests.find((r) => r.method === 'DELETE')?.body, { key: 'MY_WEBHOOK_SECRET' });
});

test('config.read 聚合扁平/嵌套 schema、脱敏敏感字段与凭据 URL、隔离托管区与内部键并保留点号/数字键与锚点只读', async (t) => {
  const rawYaml = [
    '_config_version: 4',
    '_internal_note: hidden',
    'http_defaults: &http_defaults',
    '  timeout: 30',
    'model:',
    '  provider: openai',
    '  default: gpt-5',
    '  base_url: https://models.example/v1',
    '  api_key: sk-main-plain-secret',
    '  api_mode: responses',
    'auxiliary:',
    '  vision:',
    '    api_key: sk-aux-plain-secret',
    'mcp_servers:',
    '  weather:',
    '    url: https://mcp.example/sse',
    '    headers:',
    '      Authorization: Bearer mcp-plain-secret',
    'fallback_model:',
    '  provider: openrouter',
    '  model: claude-sonnet',
    '  api_key: sk-fallback-plain-secret',
    'terminal:',
    '  timeout: 180',
    '  backend: docker',
    'security:',
    '  redact_secrets: true',
    'agent:',
    '  max_tokens: 4096',
    'platforms:',
    '  telegram:',
    '    bot_token: "123:plain-tg-secret"',
    '    webhook_url: "https://api.example/hook?api_key=query-secret-xyz"',
    '    safe_hook: "https://api.example/hook?api_key=${HOOK_KEY}"',
    '    proxy_url: "https://user:proxy-pass@proxy.example/v1"',
    '    ref_token: "${TELEGRAM_TOKEN}"',
    '    env_prefixed_token: "${env:MY_KEY}"',
    '    headers:',
    '      x-api-key: "sk-header-secret"',
    '      Content-Type: "application/json"',
    '  custom_anchored:',
    '    <<: *http_defaults',
    '    url: https://anchored.example/hook',
    'quick_commands:',
    '  "/deploy.prod":',
    '    type: prompt',
    'plugins:',
    '  "123":',
    '    enabled: true',
    'hooks:',
    '  - name: notify',
    '    url: https://notify.example/v1',
    '    token: hook-plain-token',
    'my_plugin:',
    '  retries: 3',
  ].join('\n');

  const flatSchema = {
    'model.provider': { type: 'string' },
    'model.default': { type: 'string' },
    'model.base_url': { type: 'string' },
    'model.api_key': { type: 'string', secret: true },
    'model.api_mode': { type: 'string', enum: ['auto', 'chat_completions', 'responses'], default: 'auto' },
    'fallback_model.provider': { type: 'string' },
    'fallback_model.model': { type: 'string' },
    'fallback_model.api_key': { type: 'string', secret: true },
    'terminal.backend': { type: 'string', enum: ['local', 'docker'], default: 'local', restart_required: true },
    'terminal.timeout': { type: 'integer', min: 1, max: 3600, default: 180 },
    'security.redact_secrets': { type: 'boolean', default: true },
    'agent.max_tokens': { type: 'integer', default: 4096 },
    platforms: { type: 'map' },
    quick_commands: { type: 'map' },
    plugins: { type: 'map' },
    hooks: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          name: { type: 'string' },
          url: { type: 'string' },
          token: { type: 'string', secret: true },
        },
      },
    },
  };

  const defaults = {
    terminal: { backend: 'local', timeout: 180 },
    security: { redact_secrets: true },
    agent: { max_tokens: 4096 },
  };

  const { run } = await dashboard(t, (_method, url) => {
    if (url === '/api/config/raw?profile=work') return { yaml: rawYaml };
    if (url === '/api/config/schema?profile=work') return flatSchema;
    if (url === '/api/config/defaults?profile=work') return defaults;
    throw new Error(url);
  });

  const result = await run(frame('config.read'));
  assert.ok(result.ok);
  const serialized = JSON.stringify(result.data);

  // Zero plaintext secret leakage across the entire document
  for (const leaked of [
    'sk-main-plain-secret',
    'sk-aux-plain-secret',
    'mcp-plain-secret',
    'sk-fallback-plain-secret',
    '123:plain-tg-secret',
    'query-secret-xyz',
    'proxy-pass',
    'sk-header-secret',
    'hook-plain-token',
    '_config_version',
    '_internal_note',
  ]) {
    assert.equal(serialized.includes(leaked), false, `leaked forbidden text: ${leaked}`);
  }

  const doc = result.data as ProfileConfigDocument;
  assert.equal(doc.schema_source, 'hermes');
  assert.equal(doc.revision, createHash('sha256').update(rawYaml, 'utf8').digest('hex'));

  // explicit vs customized
  const timeoutNode = findNode(doc, ['terminal', 'timeout']);
  assert.equal(timeoutNode?.explicit, true);
  assert.equal(timeoutNode?.customized, false);
  assert.equal(timeoutNode?.value, 180);
  assert.equal(timeoutNode?.default_value, 180);

  const backendNode = findNode(doc, ['terminal', 'backend']);
  assert.equal(backendNode?.explicit, true);
  assert.equal(backendNode?.customized, true);
  assert.equal(backendNode?.restart_required, true);
  assert.equal(doc.sections.find((s) => s.id === 'terminal')?.customized_count, 1);

  // Delegated vs editable model/fallback_model
  for (const delegatedPath of [['model', 'provider'], ['model', 'default'], ['model', 'base_url'], ['model', 'api_key'], ['auxiliary']]) {
    assert.equal(findNode(doc, delegatedPath)?.delegated, 'models');
  }
  assert.equal(findNode(doc, ['mcp_servers'])?.delegated, 'mcp');
  assert.equal(findNode(doc, ['model', 'api_key'])?.secret_state, 'set');
  assert.equal(findNode(doc, ['model', 'api_key'])?.value, undefined);

  const apiModeNode = findNode(doc, ['model', 'api_mode']);
  assert.equal(apiModeNode?.delegated, undefined);
  assert.equal(apiModeNode?.value, 'responses');
  assert.equal(apiModeNode?.customized, true);

  const fallbackProvider = findNode(doc, ['fallback_model', 'provider']);
  assert.equal(fallbackProvider?.delegated, undefined);
  assert.equal(fallbackProvider?.value, 'openrouter');
  assert.equal(findNode(doc, ['fallback_model', 'api_key'])?.secret_state, 'set');

  // Non-secret boolean/integer keys must not be false-positive redacted
  assert.equal(findNode(doc, ['security', 'redact_secrets'])?.kind, 'boolean');
  assert.equal(findNode(doc, ['agent', 'max_tokens'])?.kind, 'integer');

  // Secrets, headers, credentialed URLs, and preserved ${ENV_VAR}
  for (const secretPath of [
    ['platforms', 'telegram', 'bot_token'],
    ['platforms', 'telegram', 'webhook_url'],
    ['platforms', 'telegram', 'proxy_url'],
    ['platforms', 'telegram', 'headers', 'x-api-key'],
  ]) {
    const node = findNode(doc, secretPath);
    assert.equal(node?.kind, 'secret', `expected secret for ${JSON.stringify(secretPath)}`);
    assert.equal(node?.secret_state, 'set');
    assert.equal(node?.value, undefined);
  }
  assert.equal(findNode(doc, ['platforms', 'telegram', 'headers', 'Content-Type'])?.value, 'application/json');
  assert.equal(findNode(doc, ['platforms', 'telegram', 'safe_hook'])?.value, 'https://api.example/hook?api_key=${HOOK_KEY}');

  const refToken = findNode(doc, ['platforms', 'telegram', 'ref_token']);
  assert.equal(refToken?.kind, 'secret');
  assert.equal(refToken?.secret_state, 'env_ref');
  assert.equal(refToken?.env_ref, '${TELEGRAM_TOKEN}');
  assert.equal(refToken?.value, undefined);

  const envPrefixed = findNode(doc, ['platforms', 'telegram', 'env_prefixed_token']);
  assert.equal(envPrefixed?.kind, 'secret');
  assert.equal(envPrefixed?.secret_state, 'env_ref');
  assert.equal(envPrefixed?.env_ref, '${env:MY_KEY}');

  // Dotted key & numeric-looking string key preserve exact string path segments
  const dottedNode = findNode(doc, ['quick_commands', '/deploy.prod']);
  assert.deepEqual(dottedNode?.path, ['quick_commands', '/deploy.prod']);
  const numericKeyNode = findNode(doc, ['plugins', '123']);
  assert.deepEqual(numericKeyNode?.path, ['plugins', '123']);
  assert.equal(typeof numericKeyNode?.path[1], 'string');

  // object_list uses numeric index segments and redacts element secrets
  const hookUrl = findNode(doc, ['hooks', 0, 'url']);
  assert.equal(typeof hookUrl?.path[1], 'number');
  assert.equal(hookUrl?.value, 'https://notify.example/v1');
  const hookToken = findNode(doc, ['hooks', 0, 'token']);
  assert.equal(hookToken?.kind, 'secret');
  assert.equal(hookToken?.secret_state, 'set');
  assert.equal(hookToken?.value, undefined);

  // Unknown top-level key goes into `extra`
  const extraSection = doc.sections.find((s) => s.id === 'extra');
  assert.ok(extraSection);
  const retries = findNode(doc, ['my_plugin', 'retries']);
  assert.equal(retries?.source, 'extra');
  assert.equal(retries?.kind, 'integer');
  assert.equal(retries?.value, 3);
  assert.equal(retries?.customized, true);

  // Anchor merge key (`<<`) protection
  assert.equal(findNode(doc, ['platforms', 'custom_anchored'])?.anchor_readonly, true);
  assert.equal(findNode(doc, ['platforms', 'custom_anchored', 'url'])?.anchor_readonly, true);
  assert.equal(findNode(doc, ['platforms', 'telegram'])?.anchor_readonly, undefined);
});

test('config.read 支持嵌套 sections schema、空/纯注释 YAML 与旧版控制台 404 降级', async (t) => {
  // 1. Nested tree schema + comment-only YAML
  const nestedSchema = {
    sections: [
      {
        id: 'terminal',
        title: 'Terminal Settings',
        fields: [
          { key: 'timeout', type: 'integer', default: 180, description: 'Command timeout' },
        ],
      },
    ],
  };
  const commentOnly = await dashboard(t, (_method, url) => {
    if (url === '/api/config/raw?profile=work') return { yaml: '# profile config\n' };
    if (url === '/api/config/schema?profile=work') return nestedSchema;
    if (url === '/api/config/defaults?profile=work') return { terminal: { timeout: 180 } };
    throw new Error(url);
  });
  const commentRes = await commentOnly.run(frame('config.read'));
  assert.ok(commentRes.ok);
  const commentDoc = commentRes.data as ProfileConfigDocument;
  assert.equal(commentDoc.schema_source, 'hermes');
  assert.equal(commentDoc.sections.every((sec) => sec.customized_count === 0), true);
  assert.equal(commentDoc.sections.find((sec) => sec.id === 'terminal')?.title, 'Terminal Settings');
  assert.equal(findNode(commentDoc, ['terminal', 'timeout'])?.default_value, 180);

  // 2. Old dashboard returning 404 for /config/schema and /config/defaults falls back to /config + built-in schema
  const fallback = await dashboard(t, (_method, url) => {
    if (url === '/api/config/raw?profile=work') return { yaml: 'terminal:\n  timeout: 300\n' };
    if (url === '/api/config/schema?profile=work' || url === '/api/config/defaults?profile=work') {
      return { status: 404, body: { detail: 'Not found' } };
    }
    if (url === '/api/config?profile=work') {
      return {
        terminal: { backend: 'local', timeout: 300 },
        agent: { max_turns: 60 },
        custom_secret_block: { api_key: 'never-leak-effective-secret' },
      };
    }
    throw new Error(url);
  });
  const fallbackRes = await fallback.run(frame('config.read'));
  assert.ok(fallbackRes.ok);
  assert.doesNotMatch(JSON.stringify(fallbackRes.data), /never-leak-effective-secret/);
  const fallbackDoc = fallbackRes.data as ProfileConfigDocument;
  assert.equal(fallbackDoc.schema_source, 'fallback');
  assert.equal(findNode(fallbackDoc, ['terminal', 'timeout'])?.value, 300);
  assert.equal(findNode(fallbackDoc, ['terminal', 'timeout'])?.customized, true);
  assert.equal(findNode(fallbackDoc, ['terminal', 'backend'])?.default_value, 'local');
  assert.equal(findNode(fallbackDoc, ['terminal', 'backend'])?.customized, false);
});

test('config.patch 纯标准映射赋值走 PUT /api/config，含删键走注释保留 YAML AST 写回并保留注释与未触碰密钥', async (t) => {
  let currentYaml = [
    '# 顶层配置注释',
    'terminal:',
    '  timeout: 180 # 行尾超时注释',
    '  backend: docker',
    'agent:',
    '  max_turns: 60',
    'platforms:',
    '  telegram:',
    '    bot_token: raw-secret-keep',
    '    ref_token: "${TELEGRAM_TOKEN}"',
    'obsolete:',
    '  temp_flag: true',
  ].join('\n') + '\n';

  const { run, requests } = await dashboard(t, (method, url, body) => {
    if (method === 'GET' && url === '/api/config/raw?profile=work') return { yaml: currentYaml };
    if (method === 'PUT' && url === '/api/config?profile=work') {
      const parsed = (load(currentYaml) as Record<string, unknown>) ?? {};
      const merged = deepMerge(parsed, body?.config as Record<string, unknown>);
      currentYaml = dump(merged);
      return { ok: true, restart_required: true };
    }
    if (method === 'PUT' && url === '/api/config/raw?profile=work') {
      currentYaml = String(body?.yaml ?? '');
      return { ok: true };
    }
    throw new Error(`${method} ${url}`);
  });

  // 1. Standard mapping `set` routes to PUT /api/config
  const rev1 = computeConfigRevision(currentYaml);
  const patch1 = await run(frame('config.patch', {
    revision: rev1,
    changes: [
      { op: 'set', path: ['terminal', 'timeout'], value: 300 },
      { op: 'set', path: ['agent', 'max_turns'], value: 80 },
    ],
  }));
  assert.ok(patch1.ok);
  const putConfigReq = requests.find((r) => r.method === 'PUT' && r.url === '/api/config?profile=work');
  assert.deepEqual(putConfigReq?.body, { config: { terminal: { timeout: 300 }, agent: { max_turns: 80 } } });
  assert.equal(requests.some((r) => r.method === 'PUT' && r.url.startsWith('/api/config/raw')), false);
  const res1 = patch1.data as ProfileConfigPatchResult;
  assert.equal(res1.ok, true);
  assert.equal(res1.restart_required, true);
  assert.equal(res1.revision, computeConfigRevision(currentYaml));

  // 2. Restore commented YAML and run mixed `unset` + `set` -> uses PUT /api/config/raw preserving comments & secrets
  currentYaml = [
    '# 顶层配置注释',
    'terminal:',
    '  timeout: 300 # 行尾超时注释',
    '  backend: docker',
    'platforms:',
    '  telegram:',
    '    bot_token: raw-secret-keep',
    '    ref_token: "${TELEGRAM_TOKEN}"',
    'obsolete:',
    '  temp_flag: true',
  ].join('\n') + '\n';
  const rev2 = computeConfigRevision(currentYaml);
  const patch2 = await run(frame('config.patch', {
    revision: rev2,
    changes: [
      { op: 'unset', path: ['obsolete', 'temp_flag'] },
      { op: 'set', path: ['terminal', 'timeout'], value: 240 },
    ],
  }));
  assert.ok(patch2.ok);
  assert.match(currentYaml, /# 顶层配置注释/);
  assert.match(currentYaml, /# 行尾超时注释/);
  assert.match(currentYaml, /bot_token: raw-secret-keep/);
  assert.match(currentYaml, /\$\{TELEGRAM_TOKEN\}/);
  const parsed2 = load(currentYaml) as Record<string, Record<string, unknown>>;
  assert.equal(parsed2.terminal.timeout, 240);
  assert.equal(Object.hasOwn(parsed2, 'obsolete'), false);
});

test('config.patch 空/纯注释 YAML 首次写入保留头部注释，且正确写入含点号键与纯数字字符串键', async (t) => {
  let currentYaml = '# 我的配置\n';
  const { run, requests } = await dashboard(t, (method, url, body) => {
    if (method === 'GET' && url === '/api/config/raw?profile=work') return { yaml: currentYaml };
    if (method === 'PUT' && url === '/api/config/raw?profile=work') {
      currentYaml = String(body?.yaml ?? '');
      return { ok: true };
    }
    throw new Error(`${method} ${url}`);
  });

  const res = await run(frame('config.patch', {
    revision: computeConfigRevision(currentYaml),
    changes: [
      { op: 'set', path: ['display', 'compact'], value: true },
      { op: 'set', path: ['quick_commands', '/deploy.prod', 'type'], value: 'prompt' },
      { op: 'set', path: ['plugins', '123', 'enabled'], value: true },
    ],
  }));
  assert.ok(res.ok);
  assert.equal(requests.some((r) => r.method === 'PUT' && r.url === '/api/config/raw?profile=work'), true);
  assert.match(currentYaml, /^# 我的配置\n/u);
  const parsed = load(currentYaml) as Record<string, unknown>;
  assert.deepEqual(parsed, {
    display: { compact: true },
    quick_commands: { '/deploy.prod': { type: 'prompt' } },
    plugins: { '123': { enabled: true } },
  });
  assert.equal(Array.isArray(parsed.plugins), false);

  // Also verify buildPartialConfigMerge preserves dotted and numeric string keys as plain object keys
  const merged = buildPartialConfigMerge([
    { op: 'set', path: ['quick_commands', '/deploy.prod', 'type'], value: 'prompt' },
    { op: 'set', path: ['plugins', '123', 'enabled'], value: true },
  ]);
  assert.deepEqual(merged, {
    quick_commands: { '/deploy.prod': { type: 'prompt' } },
    plugins: { '123': { enabled: true } },
  });
  assert.equal(Array.isArray(merged.plugins), false);
});

test('config.patch 同一批次混合执行 object_list 元素字段修改、降序删除与追加并保护未触碰密钥和注释', async (t) => {
  let currentYaml = [
    '# hooks config',
    'hooks:',
    '  - name: drop-0',
    '    timeout: 5',
    '  - name: keep-1',
    '    token: keep-me-1',
    '  - name: edit-2',
    '    timeout: 15 # keep inline hook comment',
    '    token: keep-me-2',
  ].join('\n') + '\n';

  const { run, requests } = await dashboard(t, (method, url, body) => {
    if (method === 'GET' && url === '/api/config/raw?profile=work') return { yaml: currentYaml };
    if (method === 'PUT' && url === '/api/config/raw?profile=work') {
      currentYaml = String(body?.yaml ?? '');
      return { ok: true };
    }
    throw new Error(`${method} ${url}`);
  });

  const res = await run(frame('config.patch', {
    revision: computeConfigRevision(currentYaml),
    changes: [
      { op: 'list_remove', path: ['hooks'], index: 0 },
      { op: 'set', path: ['hooks', 2, 'timeout'], value: 30 },
      { op: 'list_append', path: ['hooks'], value: { name: 'new', timeout: 10 } },
    ],
  }));
  assert.ok(res.ok);
  assert.equal(requests.some((r) => r.method === 'PUT' && r.url === '/api/config/raw?profile=work'), true);
  assert.match(currentYaml, /# hooks config/);
  assert.match(currentYaml, /# keep inline hook comment/);

  const parsed = load(currentYaml) as { hooks: Record<string, unknown>[] };
  assert.equal(parsed.hooks.length, 3);
  assert.deepEqual(parsed.hooks[0], { name: 'keep-1', token: 'keep-me-1' });
  assert.deepEqual(parsed.hooks[1], { name: 'edit-2', timeout: 30, token: 'keep-me-2' });
  assert.deepEqual(parsed.hooks[2], { name: 'new', timeout: 10 });

  // Multiple list_remove submitted in ascending order are still applied descending without drift
  const multiYaml = applyConfigPatchToYaml(
    'hooks:\n  - name: a\n  - name: b\n  - name: c\n  - name: d\n',
    [
      { op: 'list_remove', path: ['hooks'], index: 0 },
      { op: 'list_remove', path: ['hooks'], index: 2 },
    ],
    (msg) => { throw new Error(msg); },
    (msg) => { throw new Error(msg); },
  );
  assert.deepEqual((load(multiYaml) as { hooks: { name: string }[] }).hooks, [{ name: 'b' }, { name: 'd' }]);
});

test('config.patch 拦截并发版本冲突、旧控制台 404、锚点合并保护、非法路径，且错误不回显密钥', async (t) => {
  let rawPutStatus = 200;
  let configPutStatus = 200;
  const currentYaml = [
    'http_defaults: &http_defaults',
    '  timeout: 30',
    'platforms:',
    '  custom:',
    '    <<: *http_defaults',
    '    url: https://example.com',
    '  telegram:',
    '    bot_token: old-token',
    'terminal:',
    '  timeout: 180',
  ].join('\n') + '\n';

  const { run, requests } = await dashboard(t, (method, url, body) => {
    if (method === 'GET' && url === '/api/config/raw?profile=work') return { yaml: currentYaml };
    if (method === 'PUT' && url === '/api/config/raw?profile=work') {
      return rawPutStatus === 200 ? { ok: true } : { status: rawPutStatus, body: { detail: 'Not found' } };
    }
    if (method === 'PUT' && url === '/api/config?profile=work') {
      if (configPutStatus !== 200) {
        return { status: configPutStatus, body: { detail: `Rejected secret: ${JSON.stringify(body)}` } };
      }
      return { ok: true };
    }
    throw new Error(`${method} ${url}`);
  });

  const validRev = computeConfigRevision(currentYaml);

  // 1. Stale revision -> 409 and zero PUTs
  const stale = await run(frame('config.patch', {
    revision: '0'.repeat(64),
    changes: [{ op: 'set', path: ['terminal', 'timeout'], value: 200 }],
  }));
  assert.equal(stale.ok, false);
  if (!stale.ok) assert.equal(stale.status, 409);

  // 2. Anchor merge (`<<`) path -> 409 on both set and unset
  for (const op of [
    { op: 'set', path: ['platforms', 'custom', 'url'], value: 'https://new.example' },
    { op: 'unset', path: ['platforms', 'custom', 'url'] },
    { op: 'unset', path: ['platforms'] },
  ]) {
    const anchored = await run(frame('config.patch', { revision: validRev, changes: [op] }));
    assert.equal(anchored.ok, false);
    if (!anchored.ok) assert.equal(anchored.status, 409);
  }

  // 3. Forbidden paths (prototype pollution, delegated paths, internal keys) -> 422
  for (const badPath of [
    ['__proto__', 'polluted'],
    ['terminal', 'constructor'],
    ['terminal', 'prototype'],
    ['terminal', '<<'],
    ['model'],
    ['model', 'provider'],
    ['model', 'api_key'],
    ['auxiliary', 'vision', 'model'],
    ['mcp_servers', 'weather', 'url'],
    ['_config_version'],
  ]) {
    const rejected = await run(frame('config.patch', {
      revision: validRev,
      changes: [{ op: 'set', path: badPath, value: 'bad' }],
    }));
    assert.equal(rejected.ok, false, `expected path ${JSON.stringify(badPath)} to be rejected`);
    if (!rejected.ok) assert.equal(rejected.status, 422);
  }
  assert.equal(requests.filter((r) => r.method === 'PUT').length, 0);

  // 4. PUT /api/config/raw 404 returns 409 Chinese upgrade prompt without falling back to PUT /api/config
  rawPutStatus = 404;
  const unsupported = await run(frame('config.patch', {
    revision: validRev,
    changes: [{ op: 'unset', path: ['terminal', 'timeout'] }],
  }));
  assert.equal(unsupported.ok, false);
  if (!unsupported.ok) {
    assert.equal(unsupported.status, 409);
    assert.match(unsupported.message, /升级 Hermes Agent/u);
  }
  assert.equal(requests.some((r) => r.method === 'PUT' && r.url === '/api/config?profile=work'), false);
  rawPutStatus = 200;

  // 5. set_secret upstream 422 must not echo the submitted secret
  configPutStatus = 422;
  const secretErr = await run(frame('config.patch', {
    revision: validRev,
    changes: [{ op: 'set_secret', path: ['platforms', 'telegram', 'bot_token'], value: 'top-secret-never-echo' }],
  }));
  assert.equal(secretErr.ok, false);
  if (!secretErr.ok) {
    assert.equal(secretErr.status, 422);
    assert.doesNotMatch(secretErr.message, /top-secret-never-echo/);
  }
});

test('config.read 脱敏嵌套凭据容器与 secret 祖先对象、正确设置动态字典 item_schema 并对齐 object_list 下标', async (t) => {
  const rawYaml = [
    'api_keys:',
    '  stripe: sk-live-stripe-secret',
    '  openai: "${OPENAI_CUSTOM_KEY}"',
    'secrets:',
    '  webhook: whsec-nested-secret',
    '  backup_codes:',
    '    - code-alpha-secret',
    '    - code-beta-secret',
    'tokens:',
    '  github: ghp-nested-token',
    'credentials:',
    '  primary: db-primary-pwd',
    '  nested:',
    '    secondary: db-secondary-pwd',
    '  enabled: true',
    'auth_blob:',
    '  client: blob-client-secret',
    '  env_val: "${BLOB_ENV_REF}"',
    'platforms:',
    '  telegram:',
    '    headers:',
    '      Content-Type: application/json',
    '      x-api-key: hdr-secret',
    'quick_commands:',
    '  "/deploy":',
    '    prompt: deploy now',
    'typed_routes:',
    '  main:',
    '    target: https://route.example',
    'hooks:',
    '  - malformed-scalar-entry',
    '  - name: second-hook',
    '    token: second-hook-secret',
  ].join('\n');

  const schema = {
    auth_blob: { type: 'string', secret: true },
    platforms: { type: 'map' },
    quick_commands: { type: 'map' },
    typed_routes: {
      type: 'map',
      additionalProperties: {
        type: 'object',
        properties: {
          target: { type: 'string' },
        },
      },
    },
    hooks: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          name: { type: 'string' },
          token: { type: 'string', secret: true },
        },
      },
    },
  };

  const { run } = await dashboard(t, (_method, url) => {
    if (url === '/api/config/raw?profile=work') return { yaml: rawYaml };
    if (url === '/api/config/schema?profile=work') return schema;
    if (url === '/api/config/defaults?profile=work') return {};
    throw new Error(url);
  });

  const result = await run(frame('config.read'));
  assert.ok(result.ok);
  const serialized = JSON.stringify(result.data);

  for (const leaked of [
    'sk-live-stripe-secret',
    'whsec-nested-secret',
    'code-alpha-secret',
    'code-beta-secret',
    'ghp-nested-token',
    'db-primary-pwd',
    'db-secondary-pwd',
    'blob-client-secret',
    'hdr-secret',
    'second-hook-secret',
  ]) {
    assert.equal(serialized.includes(leaked), false, `leaked secret: ${leaked}`);
  }

  const doc = result.data as ProfileConfigDocument;

  // Nested secret containers redact string & string_list leaves while preserving ${ENV_VAR}
  for (const secretPath of [
    ['api_keys', 'stripe'],
    ['secrets', 'webhook'],
    ['secrets', 'backup_codes'],
    ['tokens', 'github'],
    ['credentials', 'primary'],
    ['credentials', 'nested', 'secondary'],
    ['auth_blob', 'client'],
  ]) {
    const node = findNode(doc, secretPath);
    assert.equal(node?.kind, 'secret', `expected secret at ${JSON.stringify(secretPath)}`);
    assert.equal(node?.secret_state, 'set');
    assert.equal(node?.value, undefined);
  }
  assert.equal(findNode(doc, ['api_keys', 'openai'])?.secret_state, 'env_ref');
  assert.equal(findNode(doc, ['api_keys', 'openai'])?.env_ref, '${OPENAI_CUSTOM_KEY}');
  assert.equal(findNode(doc, ['auth_blob', 'env_val'])?.secret_state, 'env_ref');
  assert.equal(findNode(doc, ['auth_blob', 'env_val'])?.env_ref, '${BLOB_ENV_REF}');
  assert.equal(findNode(doc, ['credentials', 'enabled'])?.kind, 'boolean');
  assert.equal(findNode(doc, ['credentials', 'enabled'])?.value, true);

  // Dynamic map item_schema rules: string maps -> string, upstream typed -> emitted, untyped -> omitted
  assert.deepEqual(findNode(doc, ['platforms', 'telegram', 'headers'])?.item_schema, { kind: 'string' });
  assert.equal(findNode(doc, ['platforms'])?.item_schema, undefined);
  assert.equal(findNode(doc, ['quick_commands'])?.item_schema, undefined);
  const typedRoutes = findNode(doc, ['typed_routes']);
  assert.equal(typedRoutes?.item_schema?.kind, 'object');
  assert.equal(typedRoutes?.item_schema?.fields?.[0]?.key, 'target');

  // object_list preserves YAML sequence index alignment even with non-object elements
  const hooksNode = findNode(doc, ['hooks']);
  assert.equal(hooksNode?.items?.length, 2);
  assert.deepEqual(hooksNode?.items?.[0], []);
  const secondName = findNode(doc, ['hooks', 1, 'name']);
  assert.deepEqual(secondName?.path, ['hooks', 1, 'name']);
  assert.equal(secondName?.value, 'second-hook');
  assert.equal(findNode(doc, ['hooks', 1, 'token'])?.secret_state, 'set');
});
