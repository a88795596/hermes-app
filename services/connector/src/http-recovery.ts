import { setTimeout as delay } from 'node:timers/promises';
import { MAX_CLARIFY_CHOICE_BYTES, type ConnectorEvent, type Control } from '@hermes-mobile/protocol';
import type { ReceiveAttachments } from './attachments.js';
import { integer, object, string, type JsonObject } from './gateway.js';
import { addProcessText, redactProcessText, removeStreamedCommentary, updateProcessTool } from './message-process.js';
import type { Binding, Spool, Turn } from './spool.js';
import { boundedText, stableId, text } from './wire.js';

export const unconfirmedRun = 'Hermes 无法确认执行结果';
export const runId = /^run_[a-f0-9]{32}$/;

export function terminalStatus(status: unknown): 'final' | 'failed' | 'cancelled' | 'unknown' | undefined {
  switch (status) {
    case 'completed': return 'final';
    case 'failed':
    case 'error':
    case 'timeout':
    case 'timed_out': return 'failed';
    case 'cancelled':
    case 'canceled': return 'cancelled';
    case 'interrupted': return 'unknown';
  }
}

export function runErrorMessage(data: JsonObject | undefined): string | undefined {
  const raw = string(object(data?.error)?.message) ?? string(data?.error) ?? string(data?.error_message);
  return raw ? boundedText(redactProcessText(raw).trim(), 1024).trim() || undefined : undefined;
}

function httpId(...identity: unknown[]): string {
  return stableId(['hermes-http-runs', JSON.stringify(identity)]);
}

type Prompt = {
  id: string;
  generation?: number;
  control: Pick<Control, 'control_id' | 'kind' | 'prompt' | 'approval' | 'choices' | 'multi_select'>;
};

export type RunState = { text: string; prompts: Prompt[] };
export const emptyRun = JSON.stringify({ text: '', prompts: [] });

export function pendingPrompts(id: string, run: JsonObject): Prompt[] {
  const canonical = Array.isArray(run.pending_controls);
  const records: unknown[] = canonical ? run.pending_controls as unknown[] : [run.approval];
  return records.flatMap((raw) => {
    const item = object(raw);
    if (!item) return [];
    const kind = canonical ? item.kind : 'approval';
    const requestId = string(canonical ? item.prompt_id : item.request_id);
    const generation = integer(item.execution_generation);
    if ((kind !== 'approval' && kind !== 'clarify') || !requestId || (canonical && generation === undefined)) return [];
    const command = string(item.command) ?? '';
    const description = string(item.description) ?? '';
    const prompt = kind === 'clarify' ? string(item.question) ?? '' : [description, command].filter(Boolean).join('\n');
    const display = boundedText(prompt, 64 * 1024);
    if (!display.trim() || !Array.isArray(item.choices)) return [];
    // shortcut: 审批详情不完整时仅可拒绝，等能查看完整请求后再开放其他选项。
    const edit = Object.hasOwn(item, 'edit');
    const denyOnly = kind === 'approval' && (edit || display !== prompt);
    const maxChoice = kind === 'clarify' ? MAX_CLARIFY_CHOICE_BYTES : 1024;
    const choices = [...new Set(item.choices.filter((choice) => text(choice, maxChoice) && (!denyOnly || choice === 'deny')))].slice(0, 30);
    if (kind === 'approval' && !choices.length) return [];
    return [{ id: requestId, generation, control: {
      control_id: httpId(id, 'control', kind, requestId, generation), kind,
      ...(kind === 'approval' && display === prompt ? { approval: { command, description, ...(edit && { edit: true as const }) } } : {}),
      prompt: display, choices, ...(kind === 'clarify' && item.multi_select === true ? { multi_select: true } : {}),
    } }];
  });
}

type RecoveryOptions = {
  signal: AbortSignal;
  spool: Spool;
  send: (frame: JsonObject) => void;
  receiveAttachments?: ReceiveAttachments;
  request: (profile: string, path: string, options: RequestInit) => Promise<Response>;
  json: (profile: string, path: string) => Promise<{ response: Response; data?: JsonObject }>;
  syncTitle: (binding: Binding) => Promise<void>;
};

export function createHttpRecovery({ signal: shutdown, spool, send, receiveAttachments, request, json, syncTitle }: RecoveryOptions) {
  const watchers = new Map<string, AbortController>();
  const watcherTopics = new Map<string, string>();

  function record(turn: Turn, bodies: JsonObject[], sequence?: number, gap = false) {
    const cursorKey = `http-run:${turn.admissionId}`;
    const frames = bodies.map((body) => {
      const id = httpId(turn.topicId, turn.admissionId, sequence, body);
      return { id, body: { ...body, event_id: id, topic_id: turn.topicId } };
    });
    spool.record(sequence === undefined ? turn.topicId : cursorKey, frames,
      sequence === undefined ? undefined : { epoch: gap ? 'gap' : 'http', sequence: String(sequence) }, turn);
    for (const frame of frames) send(frame.body);
  }

  function message(turn: Turn, status: 'streaming' | 'final', text: string): Omit<Extract<ConnectorEvent, { type: 'message' }>, 'topic_id' | 'event_id'> {
    return { type: 'message', message_id: httpId(turn.topicId, turn.admissionId, 'message'),
      ...(turn.submissionId ? { submission_id: turn.submissionId } : {}), status, text: text.trim() ? text : '',
      ...(turn.attachments?.length ? { attachments: turn.attachments } : {}),
      ...(turn.process?.length ? { process: turn.process } : {}) };
  }

  async function finishRun(binding: Binding, turn: Turn, state: NonNullable<ReturnType<typeof terminalStatus>>, output: unknown, failureDetail?: string) {
    const saved = JSON.parse(turn.text) as RunState;
    const source = state === 'final' && typeof output === 'string' ? boundedText(output, 256 * 1024) : saved.text;
    const received = state === 'final' && receiveAttachments
      ? await receiveAttachments(binding.profileRef, turn.topicId, turn.admissionId, source) : { text: source };
    if (shutdown.aborted) return;
    const { text, attachments } = received;
    const updated = { ...turn, status: state, attachments, text: JSON.stringify({ text, prompts: [] }) };
    const frames: JsonObject[] = saved.prompts.map(({ control }) => ({
      type: 'control', ...control, submission_id: turn.submissionId, status: state === 'unknown' ? 'unknown' : 'closed',
    }));
    if (text || saved.text || updated.process?.length || attachments?.length) frames.push(message(updated, 'final', text));
    const error = state === 'unknown' ? unconfirmedRun : state === 'failed' ? (failureDetail || 'Hermes 报告执行失败') : undefined;
    if (state !== turn.status || error) {
      frames.push({ type: 'submission', submission_id: turn.submissionId, status: state, ...(error ? { error } : {}) });
    }
    record(updated, frames);
  }

  async function stream(binding: Binding, id: string, signal: AbortSignal) {
    const path = `/v1/runs/${id}/events`;
    const cursor = spool.cursor(`http-run:${id}`);
    let sequence = cursor ? Number(cursor.sequence) : -1;
    let gap = cursor?.epoch === 'gap';
    const response = await request(binding.profileRef, path, {
      headers: { accept: 'text/event-stream', 'Last-Event-ID': String(sequence) }, signal,
    });
    if (!response.ok || !response.body || !response.headers.get('content-type')?.startsWith('text/event-stream')) {
      await response.body?.cancel();
      return;
    }
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
    let buffer = '';
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done || signal.aborted) return;
        buffer += value;
        let newline = buffer.indexOf('\n');
        while (newline !== -1) {
          const line = buffer.slice(0, newline);
          buffer = buffer.slice(newline + 1);
          newline = buffer.indexOf('\n');
          if (!line.startsWith('data: ')) continue;
          const event = object(JSON.parse(line.slice(6)));
          if (event?.run_id !== id) continue;
          if (event.event === 'replay.truncated') gap = true;
          const next = integer(event.seq);
          if (next === undefined || next <= sequence) continue;
          // shortcut: Runs 流的回放缓冲区有容量限制，回放截断时从最终输出恢复文本。
          gap ||= next !== sequence + 1;
          sequence = next;
          const turn = spool.turn(binding.topicId, id);
          if (!turn || !['queued', 'streaming', 'unknown'].includes(turn.status)) return;
          if (typeof event.event === 'string' && event.event.startsWith('run.') && terminalStatus(event.event.slice(4))) {
            record(turn, [], sequence, gap);
            return;
          }
          const state = JSON.parse(turn.text) as RunState;
          let answer = state.text;
          let process = turn.process;
          if (event.event === 'message.delta' && typeof event.delta === 'string' && !gap) {
            answer = boundedText(answer + event.delta, 256 * 1024);
          } else if (event.event === 'message.interim' && typeof event.text === 'string') {
            process = addProcessText(process, 'commentary', event.text);
            if (event.already_streamed === true) answer = removeStreamedCommentary(answer, event.text);
          } else if (event.event === 'reasoning.available' || (event.event === 'reasoning.delta' && !gap)) {
            process = addProcessText(process, 'reasoning', event.text, event.event === 'reasoning.delta');
          } else if (event.event === 'tool.started' || event.event === 'tool.completed' || event.event === 'tool.failed') {
            const started = event.event === 'tool.started';
            let callId = string(event.tool_call_id);
            if (!callId) {
              // shortcut: 旧版 Runs 省略调用 ID 时按工具名匹配最早的待完成调用，升级后使用上游 ID。
              const pending = started ? undefined : process?.find((step) =>
                step.kind === 'tool' && step.name === event.tool && step.status === 'running');
              callId = pending?.kind === 'tool' ? pending.id : httpId(id, sequence, 'tool');
            }
            const status = started ? 'running' : event.event === 'tool.failed' || event.error === true ? 'failed'
              : event.error === false ? 'succeeded' : 'unknown';
            process = updateProcessTool(process, callId, event.tool, status);
          }
          const updated = { ...turn, process, text: JSON.stringify({ ...state, text: answer }) };
          const frames = answer !== state.text || process !== turn.process ? [message(updated, 'streaming', answer)] : [];
          record(updated, frames, sequence, gap);
        }
        if (buffer.length > 2 * 1024 * 1024) return;
      }
    } finally {
      await reader.cancel().catch(() => undefined);
    }
  }

  function watch(binding: Binding, initial: Turn) {
    const id = initial.admissionId;
    if (!runId.test(id) || watchers.has(id) || shutdown.aborted) return;
    const controller = new AbortController();
    const { signal } = controller;
    watchers.set(id, controller);
    watcherTopics.set(id, binding.topicId);
    let reading: Promise<void> | undefined;
    let finishing = false;
    void (async () => {
      while (!signal.aborted && !finishing) {
        reading = stream(binding, id, signal).catch(() => undefined);
        await reading;
        reading = undefined;
        if (!finishing) await delay(1000, undefined, { signal });
      }
    })().catch(() => undefined);
    void (async () => {
      while (!signal.aborted) {
        const result = await json(binding.profileRef, `/v1/runs/${id}`).catch(() => undefined);
        if (signal.aborted) return;
        const turn = spool.turn(binding.topicId, id);
        if (!turn?.submissionId || ['final', 'failed', 'cancelled'].includes(turn.status)) return;
        const data = result?.data;
        const missingRun = result?.response.status === 404 && object(data?.error)?.code === 'run_not_found';
        if (data?.run_id === id || missingRun) {
          const status = data?.status;
          const frames: JsonObject[] = [];
          const finished = missingRun ? 'unknown' : terminalStatus(status);
          if (finished) {
            finishing = true;
            // GET 状态可能先于已排入 SSE 的过程事件到达。
            const drain = reading ?? (missingRun ? undefined : stream(binding, id, signal).catch(() => undefined));
            if (drain) await Promise.race([drain, delay(1500, undefined, { signal, ref: false })]);
            if (signal.aborted) return;
            const latest = spool.turn(binding.topicId, id);
            if (latest?.submissionId) await finishRun(binding, latest, finished, data?.output, runErrorMessage(data));
            if (finished === 'final') await syncTitle(binding);
            return;
          }
          const next = pendingPrompts(id, data ?? {});
          const state: Turn['status'] | undefined = status === 'queued' ? turn.status === 'streaming' ? 'streaming' : 'queued'
            : status === 'running' || status === 'waiting_for_approval' || status === 'stopping' ? 'streaming'
            : status === 'unknown' ? 'unknown' : undefined;
          if (state !== undefined) {
            const saved = JSON.parse(turn.text) as RunState;
            for (const prompt of saved.prompts) {
              if (!next.some(({ control }) => control.control_id === prompt.control.control_id)) {
                frames.push({ type: 'control', ...prompt.control, submission_id: turn.submissionId,
                  status: state === 'unknown' ? 'unknown' : 'closed' });
              }
            }
            for (const prompt of next) {
              if (saved.prompts.some(({ control }) => control.control_id === prompt.control.control_id)) continue;
              frames.push({ type: 'control', ...prompt.control, submission_id: turn.submissionId, status: 'pending' });
            }
            const updated = { ...turn, status: state, text: JSON.stringify({ ...saved, prompts: next }) };
            if (state !== turn.status) {
              const error = state === 'unknown' ? unconfirmedRun : undefined;
              frames.push({ type: 'submission', submission_id: turn.submissionId, status: state, ...(error ? { error } : {}) });
            }
            if (frames.length) record(updated, frames);
          }
        }
        await delay(1500, undefined, { signal });
      }
    })().catch(() => undefined).finally(() => {
      controller.abort();
      watchers.delete(id);
      watcherTopics.delete(id);
    });
  }

  return {
    watch,
    finishRun,
    abortRun(id: string) {
      watchers.get(id)?.abort();
    },
    abortTopic(topicId: string) {
      for (const [id, owner] of watcherTopics) if (owner === topicId) watchers.get(id)?.abort();
    },
    close() {
      for (const controller of watchers.values()) controller.abort();
    },
  };
}
