import { setTimeout as delay } from 'node:timers/promises';
import type { Command, ModelSelection, NativeCommandResult, ReasoningEffort, TopicQuery, TopicQueryData } from '@hermes-mobile/protocol';
import { isReadOnlyChatCommand, MAX_TOPIC_TITLE_BYTES } from '@hermes-mobile/protocol';
import { attachmentBytes, attachmentFilename, type DownloadAttachment, type ReceiveAttachments } from './attachments.js';
import { deliveryInstructions } from './delivery-context.js';
import { integer, object, string } from './gateway.js';
import type { JsonObject, WebappAccess } from './gateway.js';
import {
  createHttpRecovery, emptyRun, pendingPrompts, runErrorMessage, runId, terminalStatus, unconfirmedRun, type RunState,
} from './http-recovery.js';
import { DefaultModelSettings, hasModel, modelCatalog } from './models.js';
import { createNativeCommands, enableNativeCommands, NativeCommandFailure, nativeStatusOutput, nativeTitle, resolveNativeCommand, type NativeCommands } from './native-commands.js';
import type { createDashboardManagement } from './management.js';
import type { Binding, NativePending, Spool, Turn } from './spool.js';
import { QueryUnavailable, queryTimeout, runtimeVersion, sessionStatus, skillList, webappSkills } from './topic-query.js';
import { topicTitleEvent } from './topic-title.js';
import { boundedText, commandDigest, result, text } from './wire.js';

const profileName = /^[a-z0-9][a-z0-9_-]{0,63}$/i;

type Options = {
  url: string;
  token: string;
  send: (frame: JsonObject) => void;
  spool: Spool;
  downloadAttachment: DownloadAttachment;
  receiveAttachments?: ReceiveAttachments;
  webapp?: WebappAccess;
  manage?: ReturnType<typeof createDashboardManagement>;
  nativeCommands?: NativeCommands;
};

export function createHttpConnector({ url, token, send, spool, downloadAttachment, receiveAttachments, webapp, manage, nativeCommands }: Options) {
  const endpoint = URL.parse(url);
  if (!endpoint || !['http:', 'https:'].includes(endpoint.protocol) ||
      !['127.0.0.1', '[::1]'].includes(endpoint.hostname) || endpoint.username || endpoint.password ||
      endpoint.pathname !== '/' || endpoint.search || endpoint.hash || !token.trim() || /[\r\n]/.test(token)) {
    throw new Error('Hermes HTTP 模式需要本机回环地址和 API 密钥');
  }
  const origin = endpoint.origin;
  const native = nativeCommands ?? createNativeCommands(origin, token);
  const shutdown = new AbortController();
  const nativeWatchers = new Set<string>();
  const topicQueues = new Map<string, Promise<void>>();
  const commands = new Set<string>();
  const defaults = new DefaultModelSettings(manage);

  function request(profile: string, path: string, options: RequestInit = {}, timeoutMs = 15_000): Promise<Response> {
    return fetch(new URL(`/p/${encodeURIComponent(profile)}${path}`, origin), {
      ...options,
      redirect: 'error',
      headers: { authorization: `Bearer ${token}`, ...options.headers },
      signal: AbortSignal.any([shutdown.signal, AbortSignal.timeout(timeoutMs), ...(options.signal ? [options.signal] : [])]),
    });
  }

  async function json(profile: string, path: string, body?: JsonObject, idempotencyKey?: string, timeoutMs?: number) {
    const response = await request(profile, path, body && {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {}) },
      body: JSON.stringify(body),
    }, timeoutMs);
    return { response, data: object(await response.json().catch(() => undefined)) };
  }

  async function prepareInput(command: Extract<Command, { kind: 'submit' }>) {
    const { text: description, attachments } = command.body;
    const documents: string[] = [];
    const images: JsonObject[] = [];
    for (const [index, attachment] of (attachments ?? []).entries()) {
      const content = await attachmentBytes(downloadAttachment, command.command_id, index + 1, attachment);
      if (attachment.mime.startsWith('image/')) {
        images.push({ type: 'image_url', image_url: { url: `data:${attachment.mime};base64,${content.toString('base64')}` } });
      } else {
        if (!webapp) throw new QueryUnavailable();
        const form = new FormData();
        const bytes = Uint8Array.from(content);
        form.set('file', new Blob([bytes], { type: attachment.mime }), attachmentFilename(attachment.name));
        const url = new URL('/api/chat/file-upload', webapp.origin);
        url.searchParams.set('profile', command.profile_ref);
        const response = await fetch(url, { method: 'POST', body: form, redirect: 'error',
          headers: { authorization: 'Bearer ' + webapp.token },
          signal: AbortSignal.any([shutdown.signal, AbortSignal.timeout(20_000)]) });
        const data = object(await response.json().catch(() => undefined));
        const path = data?.path;
        if (!response.ok || data?.ok !== true || data.size !== attachment.size ||
          !text(path, 4096) || /[\p{Cc}]/u.test(path)) throw new Error('无法暂存文件');
        documents.push(`用户附上了文件 ${JSON.stringify(attachment.name)}，保存在 ${JSON.stringify(path)}。请使用文件工具读取或提取其内容。`);
      }
    }
    const prompt = [description, ...documents].filter((part) => part.trim()).join('\n\n') || '请查看上传的图片。';
    return images.length ? [{ role: 'user', content: [{ type: 'text', text: prompt }, ...images] }] : prompt;
  }

  async function query({ kind, topic_id, profile_ref, session_id, include_context, include_reasoning }: TopicQuery): Promise<TopicQueryData> {
    const binding = spool.binding(topic_id);
    if (!binding || binding.profileRef !== profile_ref || binding.sessionId !== session_id || spool.transport(topic_id) !== 'http') {
      throw new Error('无法验证 Hermes 会话绑定');
    }
    if (kind === 'commands') {
      return { kind, commands: enableNativeCommands(await native.catalog(profile_ref, shutdown.signal), ['status', 'title']) };
    }
    const path = kind === 'skills' ? '/v1/skills'
      : kind === 'version' ? '/v1/health'
      : `/api/sessions/${encodeURIComponent(session_id)}`;
    const response = await request(profile_ref, path, { signal: AbortSignal.timeout(queryTimeout) });
    if (!response.ok) {
      await response.body?.cancel();
      if (kind === 'skills' && webapp && [404, 500, 501].includes(response.status)) {
        return { kind, skills: await webappSkills(webapp, profile_ref, shutdown.signal) };
      }
      if (response.status === 404 || response.status === 501) throw new QueryUnavailable();
      throw new Error('Hermes 拒绝了查询');
    }
    const data = object(await response.json());
    if (kind === 'skills') return { kind, skills: skillList(data?.data) };
    if (kind === 'version') return { kind, version: runtimeVersion(data?.version) };
    const session = object(data?.session);
    if (session?.id !== session_id) throw new Error('Hermes 返回了意外的会话');
    const model = spool.modelSelection(topic_id)?.model ?? session.model;
    const status = sessionStatus({ ...session, model }, spool.activeTurns(topic_id), [], include_context);
    const effort = include_reasoning ? spool.reasoningEffort(topic_id) : undefined;
    if (effort) status.reasoning_effort = effort;
    return { kind, status };
  }

  async function syncTitle(binding: Binding) {
    const session = await json(binding.profileRef, `/api/sessions/${encodeURIComponent(binding.sessionId)}`)
      .then(({ response, data }) => response.ok ? object(data?.session) : undefined, () => undefined);
    if (session?.id !== binding.sessionId || shutdown.signal.aborted || spool.binding(binding.topicId)?.sessionId !== binding.sessionId) return;
    const event = topicTitleEvent(binding, session.title, [String(session.last_active ?? '')]);
    if (event) {
      spool.record(binding.topicId, [event]);
      send(event.body);
    }
  }

  const recovery = createHttpRecovery({ signal: shutdown.signal, spool, send, receiveAttachments, request, json, syncTitle });

  function validateNativeMutation(name: string, receipt: NativeCommandResult): void {
    const resetting = (name === 'new' || name === 'reset') && receipt.reset === true;
    if ((receipt.session_id !== undefined && name !== 'compress' && !resetting)
      || (receipt.rewound_turns !== undefined && name !== 'undo')
      || (receipt.title !== undefined && name !== 'title' && !resetting)
      || (receipt.reset !== undefined && !resetting)
      || (receipt.confirmation !== undefined && !['new', 'reset', 'undo'].includes(name))) {
      throw new NativeCommandFailure('Hermes 返回了与命令不匹配的会话变更回执。', 'unknown');
    }
  }

  async function stopForReset(binding: Binding): Promise<void> {
    const active = spool.activeTurns(binding.topicId);
    if (!active.length) return;
    for (const turn of active) {
      if (!runId.test(turn.admissionId)) throw new NativeCommandFailure('当前任务状态尚未确认，无法重置会话。');
      const { response, data } = await json(binding.profileRef, `/v1/runs/${turn.admissionId}/stop`, {});
      if (!response.ok || data?.run_id !== turn.admissionId) throw new NativeCommandFailure('无法确认当前回复已停止，尚未重置会话。');
    }
    const deadline = Date.now() + 15_000;
    while (spool.activeTurns(binding.topicId).length && Date.now() < deadline && !shutdown.signal.aborted) {
      for (const turn of spool.activeTurns(binding.topicId)) {
        const { response, data } = await json(binding.profileRef, `/v1/runs/${turn.admissionId}`);
        if (!response.ok || data?.run_id !== turn.admissionId) continue;
        const state = terminalStatus(data.status);
        if (state && state !== 'unknown') {
          recovery.abortRun(turn.admissionId);
          await recovery.finishRun(binding, turn, state, data.output, runErrorMessage(data));
        }
      }
      if (spool.activeTurns(binding.topicId).length) await delay(250, undefined, { signal: shutdown.signal });
    }
    if (spool.activeTurns(binding.topicId).length) throw new NativeCommandFailure('已请求停止回复，等待执行结束后才能重置会话。');
  }

  function finishNative(pending: NativePending, receipt: ReturnType<typeof result>): void {
    const sessionId = receipt.status === 'ok' ? receipt.native_result?.session_id : undefined;
    spool.finishNative(pending.commandId, { ...receipt }, sessionId);
    if (sessionId && sessionId !== pending.binding.sessionId) {
      recovery.abortTopic(pending.binding.topicId);
    }
    const saved = spool.command(pending.commandId)?.result;
    if (saved) send(JSON.parse(saved) as JsonObject);
  }

  function watchNative(pending: NativePending): void {
    if (nativeWatchers.has(pending.commandId) || shutdown.signal.aborted) return;
    nativeWatchers.add(pending.commandId);
    void (async () => {
      while (!shutdown.signal.aborted && spool.nativeRequests(pending.binding.topicId)
        .some(({ commandId }) => commandId === pending.commandId)) {
        await delay(1500, undefined, { signal: shutdown.signal });
        try {
          const native_result = await native.result(pending.binding.profileRef, pending.binding.sessionId,
            pending.commandId, shutdown.signal);
          validateNativeMutation(pending.name, native_result);
          finishNative(pending, result(pending.commandId, 'ok', { native_result }));
          return;
        } catch (error) {
          if (error instanceof NativeCommandFailure && error.status === 'error') {
            finishNative(pending, result(pending.commandId, 'error', { error: error.message }));
            return;
          }
          // A missing, pending, or unverified receipt leaves the durable admission fence in place.
        }
      }
    })().catch(() => {}).finally(() => { nativeWatchers.delete(pending.commandId); });
  }

  function command(command: Command, current: () => boolean): Promise<void> {
    const previous = topicQueues.get(command.topic_id) ?? Promise.resolve();
    const next = previous.catch(() => {}).then(() => runCommand(command, current));
    topicQueues.set(command.topic_id, next);
    void next.finally(() => { if (topicQueues.get(command.topic_id) === next) topicQueues.delete(command.topic_id); }).catch(() => {});
    return next;
  }

  async function runCommand(command: Command, current: () => boolean): Promise<void> {
    if (!current() || shutdown.signal.aborted) return;
    const { command_id, topic_id, profile_ref } = command;
    const existing = spool.binding(topic_id);
    const bound = existing?.profileRef === profile_ref && existing.sessionId === command.session_id &&
      spool.transport(topic_id) === 'http' ? existing : undefined;
    if (command.kind === 'watch') {
      if (bound) {
        for (const turn of spool.activeTurns(topic_id)) recovery.watch(bound, turn);
        await syncTitle(bound);
      }
      return;
    }
    const digest = commandDigest(command);
    const saved = spool.command(command_id);
    if (saved && saved.digest !== digest) throw new Error('BFF 重复使用了命令 ID');
    if (saved?.result) {
      send(JSON.parse(saved.result) as JsonObject);
      return;
    }
    if (commands.has(command_id)) return;
    let input: Awaited<ReturnType<typeof prepareInput>> | undefined;
    if (command.kind === 'submit' && bound && command.body.attachments && !saved) {
      try {
        input = await prepareInput(command);
      } catch {
        if (current() && !shutdown.signal.aborted && spool.begin(command_id, digest)) {
          const receipt = result(command_id, 'error', { error: 'Hermes 无法读取附件，请重新发送。' });
          spool.finish(command_id, { ...receipt });
          send({ ...receipt });
        }
        return;
      }
      if (!current() || shutdown.signal.aborted) return;
    }
    if (!spool.begin(command_id, digest)) {
      const uncertain = result(command_id, 'unknown', { error: unconfirmedRun });
      spool.finish(command_id, { ...uncertain });
      send({ ...uncertain });
      return;
    }

    commands.add(command_id);
    let receipt = result(command_id, 'unknown', { error: unconfirmedRun });
    let turn: Turn | undefined;
    let selection: ((ModelSelection | { effort: ReasoningEffort | null }) & { topicId: string }) | undefined;
    let pendingNative: NativePending | undefined;
    try {
      if (!profileName.test(profile_ref)) {
        receipt = result(command_id, 'error', { error: 'Hermes 配置档案无效' });
      } else if (!bound) {
        receipt = result(command_id, 'error', { error: 'Hermes 会话与话题的绑定不匹配' });
      } else if (spool.nativePending(topic_id).length && command.kind !== 'native_command' && command.kind !== 'model_options') {
        receipt = result(command_id, 'error', { error: '上一条原生命令的会话变更尚未确认，请等待结果后继续。' });
      } else if (command.kind === 'native_command') {
        let dispatched = false;
        try {
          const originalCatalog = await native.catalog(profile_ref, shutdown.signal);
          const catalog = enableNativeCommands(originalCatalog, ['status', 'title']);
          const { entry, args } = resolveNativeCommand(command.body.command, catalog);
          if (!entry.supported) throw new NativeCommandFailure(entry.unavailable_reason || '当前会话通道未开放此原生命令。');
          if (spool.nativePending(topic_id).length && !isReadOnlyChatCommand(`/${entry.name} ${args}`)
            && (args || !['profile', 'bundles', 'title', 'restart'].includes(entry.name))) {
            throw new NativeCommandFailure('上一条原生命令的会话变更尚未确认，请等待结果后继续。');
          }
          if (!current() || shutdown.signal.aborted) throw new NativeCommandFailure('连接已中断，命令尚未执行。');
          if (entry.name === 'new' || entry.name === 'reset') await stopForReset(bound);
          if (['undo', 'compress', 'new', 'reset', 'fast'].includes(entry.name)) {
            pendingNative = { commandId: command_id, name: entry.name, binding: bound };
            try { spool.beginNative(pendingNative); }
            catch { pendingNative = undefined; throw new NativeCommandFailure('请等待当前会话任务结束并确认结果后再执行此命令。'); }
          }
          if ((entry.name === 'status' || entry.name === 'title') && !originalCatalog.find(({ name }) => name === entry.name)?.supported) {
            if (entry.name === 'status' && args) throw new NativeCommandFailure('/status 不接受参数。');
            const writing = entry.name === 'title' && !!args;
            const expectedTitle = writing ? nativeTitle(args) : undefined;
            dispatched = writing;
            const response = await request(profile_ref, `/api/sessions/${encodeURIComponent(bound.sessionId)}`, writing ? {
              method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ title: args }),
            } : {});
            const data = object(await response.json().catch(() => undefined));
            if (!response.ok) throw new NativeCommandFailure(`Hermes 拒绝了会话命令（${response.status}）。`,
              writing && response.status >= 500 ? 'unknown' : 'error');
            const snapshot = object(data?.session);
            if (snapshot?.id !== bound.sessionId || (writing
              && (!text(snapshot.title, MAX_TOPIC_TITLE_BYTES) || snapshot.title !== expectedTitle))) {
              throw new NativeCommandFailure('Hermes 返回了不匹配的会话命令回执。', writing ? 'unknown' : 'error');
            }
            const output = entry.name === 'status' ? nativeStatusOutput(sessionStatus(snapshot, spool.activeTurns(topic_id)))
              : `会话标题：${typeof snapshot.title === 'string' && snapshot.title ? snapshot.title : '未命名'}`;
            receipt = result(command_id, 'ok', { native_result: { output, ...(writing && { title: snapshot.title as string }) } });
          } else {
            if (!pendingNative) {
              const pending = { commandId: command_id, name: entry.name, binding: bound, mutating: false };
              spool.beginNative(pending);
              pendingNative = pending;
            }
            dispatched = true;
            const native_result = await native.execute(profile_ref, bound.sessionId, command_id, command.body.command,
              shutdown.signal, command.body.approval, entry.name === 'fast' ? spool.modelSelection(topic_id)?.model : undefined);
            validateNativeMutation(entry.name, native_result);
            receipt = result(command_id, 'ok', { native_result });
          }
        } catch (error) {
          receipt = result(command_id, error instanceof NativeCommandFailure ? error.status : dispatched ? 'unknown' : 'error', {
            error: error instanceof NativeCommandFailure ? error.message
              : error instanceof QueryUnavailable ? '请更新并启用 Hermes 移动端命令插件。' : 'Hermes 无法确认原生命令的结果。',
          });
        }
      } else if (command.kind === 'model_options' || command.kind === 'select_model') {
        receipt = result(command_id, 'error', { error: 'Hermes 无法加载模型目录' });
        const { response, data } = await json(profile_ref, '/api/model/options?include_unconfigured=false');
        if (!response.ok) {
          receipt = result(command_id, 'error', {
            error: response.status === 404 ? '当前 Hermes API 版本不支持查询模型选项' : 'Hermes 无法加载模型目录',
          });
        } else {
          const catalog = modelCatalog(data, spool.modelSelection(topic_id));
          if (command.kind === 'model_options') {
            receipt = result(command_id, 'ok', { model_result: { type: 'catalog', catalog } });
          } else {
            const { provider, model, confirm, global } = command.body;
            if (!hasModel(catalog, { provider, model }) || (confirm && !global)) {
              receipt = result(command_id, 'error', { error: '此模型已不可用，请重新打开 /model。' });
            } else if (current() && !shutdown.signal.aborted) {
              if (global) {
                const pending = defaults.takeConfirmation(command);
                receipt = confirm && pending?.step !== 'default'
                  ? result(command_id, 'error', { error: '模型确认已失效，请重新选择模型。' })
                  : await defaults.save(command, !!confirm);
              } else {
                receipt = result(command_id, 'ok', { model_result: { type: 'selected', selection: { provider, model } } });
              }
              if (receipt.model_result?.type === 'selected') selection = { topicId: topic_id, provider, model };
            }
          }
        }
      } else if (command.kind === 'select_reasoning') {
        receipt = result(command_id, 'error', { error: '无法访问 Hermes 会话，请检查连接后重试。' });
        const { response, data } = await json(profile_ref, `/api/sessions/${encodeURIComponent(bound.sessionId)}`);
        if (response.ok && object(data?.session)?.id === bound.sessionId && current() && !shutdown.signal.aborted) {
          selection = { topicId: topic_id, effort: command.body.effort };
          receipt = result(command_id, 'ok');
        }
      } else if (command.kind === 'submit') {
        let runtime: Awaited<ReturnType<NativeCommands['runtime']>>;
        try {
          runtime = await native.runtime(profile_ref, bound.sessionId, shutdown.signal);
          spool.markNativeRuntimeSupported(profile_ref);
        } catch (error) {
          if (error instanceof QueryUnavailable && !spool.nativeRuntimeSupported(profile_ref)) runtime = { system_prompt: '' };
          else {
            receipt = result(command_id, 'error', { error: '无法读取 Hermes 当前会话运行配置，请检查原生命令插件连接后重试。' });
            throw new Error('Native runtime configuration unavailable before admission');
          }
        }
        const effort = spool.reasoningEffort(topic_id);
        const { response, data } = await json(profile_ref, '/v1/runs', {
          session_id: bound.sessionId, input: input ?? command.body.text, ...spool.modelSelection(topic_id),
          instructions: [runtime.system_prompt, deliveryInstructions(bound.profileRef, bound.sessionId)].filter(Boolean).join('\n\n'),
          ...((effort || runtime.service_tier !== undefined) && { model_options: {
            ...(effort && { reasoning_effort: effort }),
            ...(runtime.service_tier !== undefined && { service_tier: runtime.service_tier }),
          } }),
        }, command_id);
        const id = string(data?.run_id);
        if (response.status === 202 && id && runId.test(id)) {
          turn = { topicId: topic_id, admissionId: id, submissionId: command.body.submission_id, text: emptyRun, status: 'queued' };
          receipt = result(command_id, 'ok', { admission_id: id });
        } else if (response.status >= 400 && response.status < 500 && response.status !== 408) {
          receipt = result(command_id, 'error', { error: 'Hermes 拒绝执行' });
        }
      } else if (command.kind === 'interrupt') {
        const submissionId = command.body.submission_id;
        const active = spool.activeTurns(topic_id).find((item) => item.submissionId === submissionId);
        if (active && runId.test(active.admissionId)) {
          const { response, data } = await json(profile_ref, `/v1/runs/${active.admissionId}/stop`, {});
          if (response.ok && data?.run_id === active.admissionId && (data.status === 'stopping' || data.status === 'cancelled')) {
            receipt = result(command_id, 'ok');
          }
        }
      } else if (command.kind === 'respond') {
        receipt = result(command_id, 'error', {
          control_status: 'closed', error: '此请求已过期或已回答。',
        });
        const active = spool.activeTurns(topic_id).find((turn) => runId.test(turn.admissionId) &&
          (JSON.parse(turn.text) as RunState).prompts.some(({ control }) => control.control_id === command.body.control_id));
        if (active) {
          receipt = result(command_id, 'unknown', { error: 'Hermes 无法确认回答' });
          const path = `/v1/runs/${active.admissionId}`;
          const { response: snapshot, data } = await json(profile_ref, path);
          const prompt = data?.run_id === active.admissionId
            ? pendingPrompts(active.admissionId, data).find(({ control }) => control.control_id === command.body.control_id)
            : undefined;
          if (!prompt && (data?.run_id === active.admissionId ||
            (snapshot.status === 404 && object(data?.error)?.code === 'run_not_found'))) {
            receipt = result(command_id, 'error', { control_status: 'closed', error: '此请求已过期或已回答。' });
          } else if (prompt && current() && !shutdown.signal.aborted) {
            const { kind, choices } = prompt.control;
            if (kind === 'approval' && !choices.includes(command.body.answer)) {
              receipt = result(command_id, 'error', { error: '无法为此请求提交该回答' });
            } else {
              const { response, data: reply } = await json(profile_ref, `${path}/${kind}`, {
                request_id: prompt.id,
                ...(prompt.generation === undefined ? {} : { execution_generation: prompt.generation }),
                // 网关用特殊值区分主动跳过和等待回答。
                [kind === 'approval' ? 'choice' : 'answer']: kind === 'clarify' && command.body.answer === ''
                  ? '\u0000skipped' : command.body.answer,
              });
              if (response.ok && reply?.run_id === active.admissionId &&
                  ((reply.prompt_id === prompt.id && reply.status === 'resolved') ||
                    (reply.request_id === prompt.id && (integer(reply.resolved) ?? 0) > 0))) {
                receipt = result(command_id, 'ok', { control_status: 'closed' });
              } else if ((reply?.prompt_id === prompt.id && reply.status === 'already_resolved') ||
                (response.status === 409 && ['stale_generation', 'approval_not_pending'].includes(String(object(reply?.error)?.code)))) {
                receipt = result(command_id, 'error', { control_status: 'closed', error: '此请求已过期或已回答。' });
              }
            }
          }
        }
      }
    } catch {
      // 连接中断之前，请求可能已送达 Hermes。
    } finally {
      commands.delete(command_id);
    }
    if (pendingNative) {
      try { finishNative(pendingNative, receipt); }
      catch { finishNative(pendingNative, result(command_id, 'unknown', { error: '原生命令的会话变更尚未确认，请等待原生回执。' })); }
      if (spool.nativeRequests(topic_id).some(({ commandId }) => commandId === command_id)) watchNative(pendingNative);
    } else {
      if (shutdown.signal.aborted) return;
      spool.finish(command_id, { ...receipt }, undefined, turn, selection);
      send({ ...receipt });
    }
    if (turn && bound) recovery.watch(bound, turn);
  }

  for (const pending of spool.nativeRequests()) if (spool.transport(pending.binding.topicId) === 'http') watchNative(pending);

  return {
    command,
    query,
    close() {
      shutdown.abort();
      recovery.close();
    },
  };
}
