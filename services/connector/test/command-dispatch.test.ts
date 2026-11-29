import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { WebSocketServer, type WebSocket } from 'ws';
import type { CommandResult } from '@hermes-mobile/protocol';
import { Spool } from '../src/spool.js';

test('生产 WebSocket 入口并行处理不同话题，同话题命令和同档案会话创建仍按序', { timeout: 10000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'hermes-mobile-dispatch-'));
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  t.after(() => {
    for (const peer of server.clients) peer.terminate();
    server.close();
    rmSync(dir, { recursive: true, force: true });
  });
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const origin = 'ws://127.0.0.1:' + address.port;
  const endpoint = { profile_id: 'default', instance_id: 'test', authority_epoch: 1 };
  const protocol = 'hermes-gateway-v1';
  const binary = join(dir, 'hermes');
  writeFileSync(binary, `#!/bin/sh\ncat <<'JSON'\n${JSON.stringify({ endpoint, url: origin + '/api/ws', ticket: 'test',
    protocol, protocols: [protocol, 'hermes-gateway-ticket.test'] })}\nJSON\n`, { mode: 0o700 });
  const dbPath = join(dir, 'spool.sqlite');
  const seed = new Spool(dbPath);
  const topics = [randomUUID(), randomUUID()];
  for (const topicId of topics) {
    seed.begin(topicId, 'created');
    seed.finish(topicId, {}, { topicId, sessionId: topicId, profileRef: 'default', profileId: 'default' });
  }
  seed.close();

  let onConnected!: (peer: WebSocket) => void;
  const connected = new Promise<WebSocket>(resolve => { onConnected = resolve; });
  const results = new Map<string, CommandResult>();
  const queryResults = new Map<string, string>();
  let compressionPeer: WebSocket | undefined;
  let releaseCreate: (() => void) | undefined, releaseCompress: (() => void) | undefined;
  let creates = 0;
  server.on('connection', (peer, req) => {
    if (req.url !== '/api/ws') {
      onConnected(peer);
      peer.on('message', raw => {
        const result = JSON.parse(String(raw));
        if (result.type === 'command_result') results.set(result.command_id, result);
        if (result.type === 'topic_query_result') queryResults.set(result.request_id, result.data?.kind);
      });
      return;
    }
    peer.send(JSON.stringify({ jsonrpc: '2.0', method: 'event', params: { type: 'gateway.ready', payload: { session_authority: true } } }));
    peer.on('message', raw => {
      const { id, method, params: p } = JSON.parse(String(raw));
      assert.notEqual(peer, compressionPeer, '长时间压缩不能占住查询连接');
      const reply = (result: object) => peer.send(JSON.stringify({ jsonrpc: '2.0', id, result }));
      const snapshot = { session_id: p.session_id ?? id, stored_session_id: p.session_id ?? id,
        authority_epoch: 1, replay_epoch: 'epoch', last_sequence: 0, subscription_id: 'sub', revision: 0,
        execution_generation: 0, running: false, pending: [], prompts: [], info: { profile_id: 'default' } };
      switch (method) {
        case 'runtime.describe': return reply({ ...endpoint, capabilities: ['durable-admission-v1', 'event-replay-v1'],
          session_create: { sources: ['cli', 'tool'], parameters: ['source', 'request_id'] } });
        case 'client.capabilities': return reply({ server_requests: [] });
        case 'session.events.since': return reply({ snapshot_required: false, events: [] });
        case 'session.resume': return reply(snapshot);
        case 'config.get': return reply({ value: '1' });
        case 'commands.catalog': return reply({ categories: [{ name: 'Session', pairs: [['/compress', '压缩'], ['/version', '版本']] }],
          canon: { '/compress': '/compress', '/version': '/version' } });
        case 'session.info': return reply({ profile_id: 'default', version: 'demo' });
        case 'session.mutate': compressionPeer = peer; releaseCompress = () => reply({ session_id: p.session_id, operation: 'compress',
          status: 'preview', lines: ['预览'] }); return;
        case 'session.create':
          assert.equal(p.source, 'cli');
          if (++creates === 1) releaseCreate = () => reply(snapshot);
          else reply(snapshot);
          return;
      }
    });
  });
  const child = spawn(process.execPath, ['--import', 'tsx', 'src/index.ts'], {
    cwd: new URL('../', import.meta.url), stdio: 'ignore',
    env: { PATH: process.env.PATH, BFF_URL: origin, CONNECTOR_TOKEN: 'test', CONNECTOR_DB_PATH: dbPath, HERMES_BIN: binary },
  });
  const exited = once(child, 'exit');
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); });
  const bridge = await connected;
  const create = () => {
    const id = randomUUID();
    bridge.send(JSON.stringify({ type: 'command', kind: 'create', topic_id: id, command_id: id,
      profile_ref: 'default', body: { request_id: id } }));
    return id;
  };
  const command = (topicId: string, text: string) => {
    const id = randomUUID();
    bridge.send(JSON.stringify({ type: 'command', kind: 'native_command', topic_id: topicId, command_id: id,
      session_id: topicId, profile_ref: 'default', body: { command: text } }));
    return id;
  };
  const createA = create(), createB = create();
  const compress = command(topics[0], '/compress --preview');
  const queued = command(topics[0], '/version'), other = command(topics[1], '/version');
  async function until(done: () => boolean) {
    const deadline = Date.now() + 4000;
    while (!done() && Date.now() < deadline) await delay(10);
    assert.ok(done(), '未收到预期的网关操作或回执');
  }
  await until(() => !!releaseCreate && !!releaseCompress && results.has(other));
  const read = command(topics[0], '/version');
  const menu = randomUUID();
  bridge.send(JSON.stringify({ type: 'topic_query', request_id: menu, kind: 'commands', topic_id: topics[0],
    session_id: topics[0], profile_ref: 'default' }));
  await until(() => queryResults.get(menu) === 'commands' && results.get(read)?.status === 'ok');
  assert.equal(creates, 1);
  await until(() => results.get(queued)?.status === 'ok');
  releaseCreate!();
  releaseCompress!();
  await until(() => [createA, createB, compress, queued, other].every(id => results.get(id)?.status === 'ok'));
  releaseCompress = undefined;
  const interrupted = command(topics[0], '/compress');
  await until(() => !!releaseCompress);
  child.kill('SIGTERM');
  assert.deepEqual(await exited, [0, null]);
  const recovered = new Spool(dbPath);
  try { assert.equal(recovered.nativePending(topics[0])[0]?.commandId, interrupted); }
  finally { recovered.close(); }
});
