import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { WebSocketServer, type WebSocket } from 'ws';
import { CanonicalConnector } from '../src/connector.js';
import type { JsonObject } from '../src/gateway.js';
import { createHttpConnector } from '../src/http-mode.js';
import { Spool } from '../src/spool.js';

async function canonicalHarness(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'hermes-network-failure-'));
  const spool = new Spool(join(dir, 'connector.sqlite'));
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  const binary = join(dir, 'hermes');
  const connector = new CanonicalConnector(binary, spool, () => {}, async () => Buffer.alloc(0));
  t.after(() => {
    connector.close();
    for (const socket of server.clients) socket.terminate();
    server.close();
    spool.close();
    rmSync(dir, { recursive: true, force: true });
  });
  await new Promise<void>((resolve) => server.once('listening', resolve));
  const address = server.address();
  assert(address && typeof address !== 'string');
  const endpoint = { profile_id: 'default', instance_id: 'test', authority_epoch: 1 };
  const sessionId = 'session-network-failure';
  const topicId = randomUUID();
  const submissionId = randomUUID();
  const admissionId = 'admission-network-failure';
  const protocol = 'hermes-gateway-v1';
  writeFileSync(binary, `#!/bin/sh\ncat <<'ATTACH'\n${JSON.stringify({
    endpoint, url: `ws://127.0.0.1:${address.port}/api/ws`, ticket: 'test', protocol,
    protocols: [protocol, 'hermes-gateway-ticket.test'],
  })}\nATTACH\n`, { mode: 0o700 });

  let receipt: JsonObject = {
    admission_id: admissionId, ref: { session_id: sessionId, profile_id: 'default' },
    sequence: 1, status: 'started', outcome: null, authority_epoch: 1, execution_generation: 2,
  };
  const snapshot: JsonObject = {
    session_id: sessionId, stored_session_id: sessionId, authority_epoch: 1,
    replay_epoch: 'epoch', last_sequence: 0, subscription_id: 'subscription', execution_generation: 2,
    revision: 1, running: true, prompts: [], pending: [{ ...receipt, input_id: submissionId, steering: false }],
    info: { profile_id: 'default', model: 'test-model' },
  };
  let viewer: WebSocket | undefined;
  let seq = 0;
  const publish = (type: string, payload: JsonObject, scope: JsonObject = {}) => {
    const params: JsonObject = {
      type, payload, session_id: sessionId, replay_epoch: 'epoch', seq: ++seq,
      admission_id: admissionId, execution_generation: 2, authority_epoch: 1, ...scope,
    };
    if (params.admission_id === undefined) delete params.admission_id;
    snapshot.last_sequence = seq;
    viewer!.send(JSON.stringify({ jsonrpc: '2.0', method: 'event', params }));
    return params;
  };
  server.on('connection', (socket) => {
    viewer = socket;
    const send = (frame: JsonObject) => socket.send(JSON.stringify({ jsonrpc: '2.0', ...frame }));
    send({ method: 'event', params: { type: 'gateway.ready', payload: { session_authority: true } } });
    socket.on('message', (raw) => {
      const { id, method } = JSON.parse(String(raw));
      const reply = (result: JsonObject) => send({ id, result });
      if (method === 'runtime.describe') reply({
        ...endpoint, capabilities: ['durable-admission-v1', 'event-replay-v1'],
        session_create: { sources: ['tool'], parameters: ['source', 'request_id'] },
      });
      else if (method === 'client.capabilities') reply({ server_requests: [] });
      else if (method === 'session.create') reply({ ...snapshot, running: false, pending: [], execution_generation: 0 });
      else if (method === 'session.events.since') reply({ snapshot_required: false, events: [] });
      else if (method === 'session.resume') reply(snapshot);
      else if (method === 'subagent.list') reply({ subagents: [] });
      else if (method === 'config.get') reply({ value: '1' });
      else if (method === 'prompt.submit') reply(receipt);
      else if (method === 'prompt.receipt') reply(receipt);
    });
  });

  const base = { type: 'command', topic_id: topicId, profile_ref: 'default' } as const;
  await connector.command({ ...base, command_id: topicId, kind: 'create', body: { request_id: topicId } }, () => true);
  await connector.command({
    ...base, session_id: sessionId, command_id: submissionId, kind: 'submit',
    body: { submission_id: submissionId, text: '测试网络断开' },
  }, () => true);
  const progress = publish('agent.step', { iteration: 1 });
  while (spool.cursor(topicId)?.sequence !== String(progress.seq)) await delay(5, undefined, { signal: t.signal });
  assert.equal(spool.turn(topicId, admissionId)?.status, 'streaming');

  const events = () => spool.events(new Set([topicId]), new Set(), 100).map(({ body }) => body);
  async function waitUntil(predicate: () => boolean, label: string) {
    const deadline = Date.now() + 2000;
    while (!predicate() && Date.now() < deadline) await delay(10, undefined, { signal: t.signal });
    assert.ok(predicate(), label);
  }
  return {
    connector, spool, topicId, sessionId, submissionId, admissionId, snapshot,
    setReceipt: (next: JsonObject) => { receipt = { ...receipt, ...next }; },
    publish, events, waitUntil,
  };
}

test('上游网络失败发出 error 事件并结束会话时，退出 streaming 并保留脱敏错误原因', { timeout: 5000 }, async (t) => {
  const { spool, topicId, submissionId, admissionId, snapshot, setReceipt, publish, events, waitUntil } = await canonicalHarness(t);
  const rawError = 'APIConnectionError: http://user:secret-pass@127.0.0.1:7890 connection refused';
  snapshot.running = false;
  snapshot.pending = [];
  setReceipt({ status: 'terminal', outcome: 'failed', result: { error: rawError } });
  publish('error', { message: rawError });
  publish('session.info', { running: false, pending: [] }, { admission_id: undefined });

  await waitUntil(() => spool.turn(topicId, admissionId)?.status === 'failed', '失败轮次应从 streaming 转为 failed');
  assert.deepEqual(spool.activeTurns(topicId), []);
  const submission = events().filter((frame) => frame.type === 'submission' && frame.submission_id === submissionId).at(-1);
  assert.equal(submission?.status, 'failed');
  assert.match(String(submission?.error), /APIConnectionError/);
  assert.ok(!String(submission?.error).includes('secret-pass'), '错误原因中不能泄露代理凭据');
  const reply = events().filter((frame) => frame.type === 'message').at(-1);
  assert.equal(reply?.status, 'final');
  assert.equal(reply?.reply_status, undefined);
});

test('可恢复 error 重试期间不中断 streaming，不可恢复 error 且会话已空闲时即使回执滞后也结束', { timeout: 5000 }, async (t) => {
  const { spool, topicId, submissionId, admissionId, snapshot, publish, events, waitUntil } = await canonicalHarness(t);
  publish('error', { message: 'Temporary connection reset', recoverable: true });
  await delay(50);
  assert.equal(spool.turn(topicId, admissionId)?.status, 'streaming', '仍在重试的会话不能误判失败');

  snapshot.running = false;
  snapshot.pending = [];
  publish('error', { message: 'Network service unavailable', recoverable: false }, { admission_id: undefined });

  await waitUntil(() => spool.turn(topicId, admissionId)?.status === 'failed', '会话已停止且收到不可恢复错误后必须结束 streaming');
  const submission = events().filter((frame) => frame.type === 'submission' && frame.submission_id === submissionId).at(-1);
  assert.equal(submission?.status, 'failed');
  assert.match(String(submission?.error), /Network service unavailable/);
});

test('message.complete 返回 outcome=error 或省略 admission_id 时仍正确结束轮次', { timeout: 5000 }, async (t) => {
  await t.test('带 admission_id 且 outcome=error', async (t) => {
    const { spool, topicId, submissionId, admissionId, publish, events, waitUntil } = await canonicalHarness(t);
    publish('message.complete', { status: 'error', outcome: 'error', error: 'Upstream connection failed', text: '' });
    await waitUntil(() => spool.turn(topicId, admissionId)?.status === 'failed', 'outcome=error 应映射为 failed');
    const submission = events().filter((frame) => frame.type === 'submission' && frame.submission_id === submissionId).at(-1);
    assert.equal(submission?.status, 'failed');
    assert.match(String(submission?.error), /Upstream connection failed/);
  });

  await t.test('省略 admission_id 的失败完成事件通过回执对账结束', async (t) => {
    const { spool, topicId, submissionId, admissionId, snapshot, setReceipt, publish, events, waitUntil } = await canonicalHarness(t);
    snapshot.running = false;
    snapshot.pending = [];
    setReceipt({ status: 'terminal', outcome: 'error', result: { error: 'Proxy unreachable' } });
    publish('message.complete', { status: 'error', error: 'Proxy unreachable', text: '' }, { admission_id: undefined });
    await waitUntil(() => spool.turn(topicId, admissionId)?.status === 'failed', '无 admission_id 的完成事件应触发对账');
    const submission = events().filter((frame) => frame.type === 'submission' && frame.submission_id === submissionId).at(-1);
    assert.equal(submission?.status, 'failed');
    assert.match(String(submission?.error), /Proxy unreachable/);
  });
});

test('遗漏完成事件时，session.info、状态查询和停止命令都能对账并解除 streaming', { timeout: 8000 }, async (t) => {
  for (const trigger of ['session.info', 'status_query', 'interrupt'] as const) {
    await t.test(trigger, async (t) => {
      const { connector, spool, topicId, sessionId, submissionId, admissionId, snapshot, setReceipt, publish, waitUntil } = await canonicalHarness(t);
      snapshot.running = false;
      snapshot.pending = [];
      setReceipt({ status: 'terminal', outcome: 'failed', result: { error: 'Connection closed' } });
      if (trigger === 'session.info') {
        publish('session.info', { running: false, pending: [] }, { admission_id: undefined });
      } else if (trigger === 'status_query') {
        const res = await connector.query({
          type: 'topic_query', kind: 'status', request_id: randomUUID(),
          topic_id: topicId, profile_ref: 'default', session_id: sessionId,
        });
        assert.equal(res.kind === 'status' && res.status.activity, 'idle');
      } else {
        await connector.command({
          type: 'command', command_id: randomUUID(), topic_id: topicId, profile_ref: 'default',
          session_id: sessionId, kind: 'interrupt', body: { submission_id: submissionId },
        }, () => true);
      }
      await waitUntil(() => spool.turn(topicId, admissionId)?.status === 'failed', `${trigger} 应结束陈旧的 streaming 状态`);
    });
  }

  await t.test('session.info 空闲且回执仍滞后在 started 时通过二次核对退出 streaming', async (t) => {
    const { spool, topicId, submissionId, admissionId, snapshot, publish, events, waitUntil } = await canonicalHarness(t);
    snapshot.running = false;
    snapshot.pending = [];
    publish('session.info', { running: false, pending: [] }, { admission_id: undefined });
    await waitUntil(() => spool.turn(topicId, admissionId)?.status === 'unknown', '空闲快照二次核对后应结束 streaming');
    assert.equal(spool.activeTurns(topicId).some((turn) => turn.status === 'streaming' || turn.status === 'queued'), false);
    const submission = events().filter((frame) => frame.type === 'submission' && frame.submission_id === submissionId).at(-1);
    assert.equal(submission?.status, 'unknown');
    assert.match(String(submission?.error), /停止运行/);
  });
});

test('HTTP Runs 返回 error 或 timeout 状态时立即结束轮询并报告失败', { timeout: 5000 }, async (t) => {
  for (const upstreamStatus of ['error', 'timeout'] as const) {
    await t.test(upstreamStatus, async (t) => {
      const dir = mkdtempSync(join(tmpdir(), 'hermes-http-network-failure-'));
      const spool = new Spool(join(dir, 'connector.sqlite'));
      const topicId = randomUUID();
      const sessionId = 'mobile_netfail';
      const runId = 'run_' + '2'.repeat(32);
      spool.begin(topicId, 'create');
      spool.finish(topicId, {}, { topicId, sessionId, profileId: 'default', profileRef: 'default' });
      let phase: 'running' | typeof upstreamStatus = 'running';
      const frames: JsonObject[] = [];
      const server = createServer((req, res) => {
        res.setHeader('content-type', 'application/json');
        if (req.url === '/p/default/api/platforms/hermes_mobile/events') res.end(JSON.stringify({ system_prompt: '' }));
        else if (req.url === '/p/default/v1/runs' && req.method === 'POST') res.writeHead(202).end(JSON.stringify({ run_id: runId }));
        else if (req.url === `/p/default/v1/runs/${runId}`) {
          const current = phase;
          phase = upstreamStatus;
          res.end(JSON.stringify({
            run_id: runId, status: current,
            ...(current !== 'running' ? { error: { message: 'Upstream network timeout' } } : {}),
          }));
        } else res.writeHead(404).end('{}');
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const address = server.address();
      assert(address && typeof address !== 'string');
      const connector = createHttpConnector({
        url: `http://127.0.0.1:${address.port}`, token: 'test-key', spool,
        send: (frame) => frames.push(frame), downloadAttachment: async () => Buffer.alloc(0),
      });
      t.after(() => {
        connector.close();
        spool.close();
        server.close();
        server.closeAllConnections();
        rmSync(dir, { recursive: true, force: true });
      });
      const submissionId = randomUUID();
      await connector.command({
        type: 'command', command_id: submissionId, topic_id: topicId, profile_ref: 'default',
        session_id: sessionId, kind: 'submit', body: { submission_id: submissionId, text: '测试' },
      }, () => true);
      const deadline = Date.now() + 3000;
      while (spool.turn(topicId, runId)?.status !== 'failed' && Date.now() < deadline) await delay(20, undefined, { signal: t.signal });
      assert.equal(spool.turn(topicId, runId)?.status, 'failed');
      const submission = frames.filter((frame) => frame.type === 'submission' && frame.submission_id === submissionId).at(-1);
      assert.equal(submission?.status, 'failed');
      assert.match(String(submission?.error), /Upstream network timeout/);
    });
  }
});
