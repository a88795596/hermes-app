import { canonicalInteger, parseAdmissionReceipt, parseSessionSnapshot, type CanonicalAdmission, type CanonicalEvent } from '@hermes-mobile/hermes-adapter';
import { nativePromptArgument, type Command, type CommandResult, type NativeCommand, type NativeCommandResult } from '@hermes-mobile/protocol';
import { GatewayRefusal, object, type Gateway, type JsonObject } from './gateway.js';
import { deliveryInstructions } from './delivery-context.js';
import type { Binding } from './spool.js';
import { redactProcessText } from './message-process.js';
import { NativeCommandFailure } from './native-commands.js';
import { queryTimeout } from './topic-query.js';
import { boundedText, text } from './wire.js';

const actionHints: Record<string, string> = {
  bg: '<后台任务>', btw: '<旁问>', agents: '', rollback: '[list | diff 编号 | 编号 [文件] [--all]]',
  queue: '[待发送的文本 | list | add 文本]', steer: '<补充说明>',
};
export const sessionActionNames = Object.keys(actionHints);

export function configureSessionAction(entry: NativeCommand): NativeCommand {
  const subcommands = entry.name === 'queue' ? ['list', 'add'] : entry.name === 'rollback' ? ['list', 'diff'] : undefined;
  return { ...entry, supported: true, unavailable_reason: undefined, args_hint: actionHints[entry.name] || undefined, subcommands };
}

function refused(error: GatewayRefusal): 'error' | 'unknown' {
  return [4000, 4001, 4030, 4404, -32601, -32602].includes(error.code)
    && !['storage_unavailable', 'outcome_unknown', 'execution_unknown'].includes(error.reason || '') ? 'error' : 'unknown';
}

const output = (value: string) => ({ native_result: { output: boundedText(redactProcessText(value, 128 * 1024), 128 * 1024) } });

function requireReceipt(condition: unknown): asserts condition {
  if (!condition) throw new NativeCommandFailure('Hermes 返回的操作回执无效，无法确认结果。', 'unknown');
}

function lines(values: unknown): JsonObject[] {
  requireReceipt(Array.isArray(values));
  return values.map(value => { const row = object(value); requireReceipt(row); return row; });
}

function label(value: unknown): string {
  return typeof value === 'string' ? boundedText(value, 2048) : '';
}

export function sideTaskCompletion(event: CanonicalEvent): string | undefined {
  const { task_id: taskId, text: answer, question } = event.payload;
  if (!['btw.complete', 'background.complete'].includes(event.type) || !text(taskId, 128) || typeof answer !== 'string') return;
  const title = event.type === 'btw.complete' ? '旁问' : '后台任务';
  return boundedText([title + ' ' + taskId, label(question), answer.trim() || 'Hermes 已结束任务，未返回文本。']
    .filter(Boolean).join('\n\n'), 256 * 1024);
}

async function rollback(gateway: Gateway, sessionId: string, args: string) {
  const params = { session_id: sessionId };
  if (!args || /^(?:list|ls)$/iu.test(args)) {
    const reply = await gateway.rpc('rollback.list', params);
    if (reply.enabled === false) return output('当前会话未启用文件检查点。');
    const rows = lines(reply.checkpoints);
    return output(rows.length ? rows.map((row, i) => `${i + 1}. ${label(row.hash)}  ${label(row.timestamp)}  ${label(row.message)}`).join('\n')
      : '当前会话没有文件检查点。');
  }
  const words = args.split(/\s+/u);
  const diff = words[0].toLowerCase() === 'diff';
  if (diff) words.shift();
  const hash = words.shift() || '';
  if (!/^(?:[1-9]\d*|[a-f0-9]{4,64})$/iu.test(hash) || (diff && words.length)) {
    throw new NativeCommandFailure('请使用 /rollback list、/rollback diff 编号 或 /rollback 编号 [文件] [--all]。');
  }
  if (diff) {
    const reply = await gateway.rpc('rollback.diff', { ...params, hash });
    requireReceipt(typeof reply.diff === 'string' && typeof reply.stat === 'string');
    return output([reply.stat, reply.diff].filter(Boolean).join('\n') || '没有文件差异。');
  }
  const all = words.includes('--all');
  const file = words.filter(word => word !== '--all').join(' ');
  if (file.startsWith('-') || file.startsWith('/') || file.split(/[\\/]/u).includes('..')) {
    throw new NativeCommandFailure('请输入检查点内的相对文件路径。');
  }
  const reply = await gateway.rpc('rollback.restore', { ...params, hash, ...(file && { file_path: file }), ...(all && { all: true }) });
  if (reply.success === false) throw new NativeCommandFailure(label(reply.error) || 'Hermes 拒绝恢复检查点。');
  requireReceipt(reply.success === true && text(reply.restored_to, 512));
  return output([`已恢复检查点 ${reply.restored_to}。`, label(reply.reason),
    reply.history_removed ? `Hermes 同时撤回了 ${String(reply.history_removed)} 条上下文记录。` : ''].filter(Boolean).join('\n'));
}

export async function executeSessionAction(gateway: Gateway, sessionId: string, name: string, args: string, id: string, command = `/${name} ${args}`):
Promise<Required<Pick<CommandResult, 'native_result'>> & Pick<CommandResult, 'native_prompt'>> {
  const params = { session_id: sessionId };
  try {
    if (name === 'rollback') return await rollback(gateway, sessionId, args);
    if (name === 'agents') {
      if (args) throw new NativeCommandFailure('/agents 不接受参数。');
      const [agents, processes] = await Promise.all([gateway.rpc('subagent.list', params), gateway.rpc('process.list', params)]);
      const tasks = lines(agents.subagents).map(row => `子代理 · ${label(row.status)} · ${label(row.goal) || label(row.subagent_id)}`);
      for (const row of lines(processes.processes)) {
        if (!row.status || row.status === 'running') tasks.push(`进程 · ${label(row.session_id)} · ${label(row.command)}`);
      }
      return output(tasks.join('\n') || '当前会话没有子代理或运行中的后台进程。');
    }
    if (name === 'bg' || name === 'btw') {
      if (!args) throw new NativeCommandFailure(name === 'bg' ? '请输入要在后台运行的任务。' : '请输入旁问内容。');
      const reply = await gateway.rpc(name === 'bg' ? 'prompt.background' : 'prompt.btw', { ...params, text: args }, id);
      requireReceipt(text(reply.task_id, 128));
      return output(`${name === 'bg' ? '后台任务' : '旁问'} ${reply.task_id} 已开始，完成后会在此话题显示结果。`);
    }
    if (name !== 'steer' && name !== 'queue') throw new NativeCommandFailure('未知的会话操作。');
    if (name === 'queue' && /^move(?:\s|$)/iu.test(args)) {
      throw new NativeCommandFailure('Hermes 按加入顺序处理消息，当前通道不支持队列重排。');
    }
    const prompt = nativePromptArgument(command);
    if (!prompt) throw new NativeCommandFailure(name === 'queue'
      ? '请使用 /queue list 查看当前队列，或用 /queue add 文本 添加消息。' : '请输入希望补充给 Hermes 的内容。');
    if (name === 'steer') {
      const snapshot = parseSessionSnapshot(await gateway.rpc('session.resume', { ...params, omit_messages: true }));
      requireReceipt(snapshot.sessionId === sessionId && snapshot.authorityEpoch === gateway.identity.authorityEpoch);
      if (snapshot.running) {
        try {
          const reply = await gateway.rpc('session.steer', { ...params, execution_generation: canonicalInteger(snapshot.executionGeneration), text: prompt }, id);
          if (reply.voice_stopped === true) return output('Hermes 已停止语音交互。');
          requireReceipt(reply.text === prompt && String(reply.execution_generation) === snapshot.executionGeneration
            && String(reply.authority_epoch) === snapshot.authorityEpoch);
          if (reply.status === 'queued' && reply.delivered === undefined) return output('已向正在运行的回复补充说明。');
          requireReceipt(reply.status === 'rejected' && reply.delivered === false);
        } catch (error) {
          if (!(error instanceof GatewayRefusal && ['stale_generation', 'unsupported_control'].includes(error.reason || ''))) throw error;
        }
      }
    }
    return { ...output('已加入此话题的发送队列。'), native_prompt: { text: prompt, display: prompt } };
  } catch (error) {
    if (!(error instanceof GatewayRefusal)) throw error;
    const reason = error.reason && /^[a-z_]{1,64}$/u.test(error.reason) ? `（${error.reason}）` : '';
    throw new NativeCommandFailure(`Hermes 返回会话操作错误${reason}。`, refused(error));
  }
}

export type QueueEdit = { previousAdmission: string; previousSubmission: string; text: string; clarifyBatch: boolean };
type QueueTarget = { admissionId: string; submissionId: string; preview: string; canEdit: boolean; canSteer: boolean };

async function queuedRows(gateway: Gateway, sessionId: string, timeout?: number) {
  const raw = await gateway.rpc('session.resume', { session_id: sessionId, omit_messages: true }, undefined, timeout);
  const snapshot = parseSessionSnapshot(raw);
  requireReceipt(snapshot.sessionId === sessionId && snapshot.authorityEpoch === gateway.identity.authorityEpoch);
  const entries = lines(raw.pending);
  return snapshot.pending.flatMap((row, i): QueueTarget[] => {
    if (row.status !== 'queued') return [];
    requireReceipt(row.sessionId === sessionId && row.profileId === gateway.identity.profileId);
    const source = label(entries[i].text).split('\n\n当前是 Hermes 移动端聊天。向本 App 投递文件或消息时，')[0];
    return [{ admissionId: row.admissionId, submissionId: row.submissionId, preview: boundedText(redactProcessText(source || row.admissionId), 160),
      canSteer: snapshot.running && Array.isArray(entries[i].controls) && entries[i].controls.includes('steer'),
      canEdit: Array.isArray(entries[i].controls) && entries[i].controls.includes('replace') }];
  });
}

export async function queueMenu(gateway: Gateway, sessionId: string, owns: (id: string) => boolean, entry: NativeCommand, timeout = queryTimeout) {
  const rows = await queuedRows(gateway, sessionId, timeout);
  const options = ['list', 'add', ...(rows.length ? ['rm', 'clear'] : []),
    ...(rows.some(row => row.canSteer && owns(row.submissionId)) ? ['steer'] : []),
    ...(rows.some(row => row.canEdit && owns(row.submissionId)) ? ['edit'] : [])];
  return { ...entry, subcommands: options, args_hint: '[文本 | ' + options.map(option =>
    option === 'rm' || option === 'steer' ? `${option} 序号` : option === 'add' ? 'add 文本' : option === 'edit' ? 'edit 序号 新文本' : option).join(' | ') + ']' };
}

export class QueueActions {
  readonly #confirmations = new Map<string, { scope: string; command: string; targets: QueueTarget[]; expires: number }>();

  async prepare(gateway: Gateway, binding: Binding, command: Extract<Command, { kind: 'native_command' }>, args: string,
    owns: (id: string) => boolean, onReceipt: (receipt: CanonicalAdmission, previous: string) => void):
    Promise<NativeCommandResult | QueueEdit> {
    const scope = JSON.stringify([binding, gateway.identity.instanceId, gateway.identity.authorityEpoch]);
    const id = command.command_id;
    const approval = command.body.approval;
    if (approval) {
      const token = command.body.confirmation_id;
      const saved = token && this.#confirmations.get(token);
      if (approval !== 'once' || !saved || saved.expires < Date.now() || saved.scope !== scope || saved.command !== command.body.command) {
        throw new NativeCommandFailure('确认已失效，请重新选择要移除的排队消息并确认。');
      }
      this.#confirmations.delete(token!);
      let completed = 0;
      for (const target of saved.targets) {
        try {
          const params = { admission_id: target.admissionId, session_id: binding.sessionId };
          // An exact cancellation may stop this same admission if the owner has already started it.
          let raw: JsonObject;
          try { raw = await gateway.rpc('prompt.cancel', params); }
          catch (error) {
            if (error instanceof GatewayRefusal) throw error;
            raw = await gateway.rpc('prompt.receipt', { ...params, include_result: true });
          }
          const receipt = parseAdmissionReceipt(raw);
          requireReceipt(receipt.kind === 'admission' && receipt.admissionId === target.admissionId
            && receipt.sessionId === binding.sessionId && receipt.profileId === binding.profileId);
          onReceipt(receipt, target.submissionId);
          if (receipt.status === 'terminal') completed++;
          else throw new NativeCommandFailure('Hermes 尚未确认该消息已经停止。', 'unknown');
        } catch (error) {
          throw new NativeCommandFailure(`已确认结束 ${completed}/${saved.targets.length} 条消息，请重新查看队列。`,
            error instanceof GatewayRefusal || error instanceof NativeCommandFailure && error.status === 'error' ? 'error' : 'unknown');
        }
      }
      return { output: `已确认所选的 ${completed} 条消息均已结束。` };
    }
    const rows = await queuedRows(gateway, binding.sessionId);
    if (!args || args.toLowerCase() === 'list') {
      return output(rows.length ? rows.map((row, i) => `${i + 1}. ${row.preview}`).join('\n') : '当前会话没有排队中的消息。').native_result;
    }
    const rawCommand = command.body.command.replace(/[ \t]+$/u, '');
    const match = /^\/(?:queue|q)[ \t]+(rm|edit|steer)[ \t]+([1-9]\d*)(?:[ \t]+(.+))?$/iu.exec(rawCommand);
    const target = match ? rows[Number(match[2]) - 1] : undefined;
    if (match && !target) throw new NativeCommandFailure('此队列序号已无对应消息，请重新查看队列。');
    if (match?.[1].toLowerCase() === 'steer' && !match[3]) {
      if (!target!.canSteer || !owns(target!.submissionId)) throw new NativeCommandFailure('当前 Hermes 会话无法将这条排队消息交给正在运行的回复。');
      try {
        const result = parseAdmissionReceipt(await gateway.rpc('prompt.steer_queued', {
          session_id: binding.sessionId, admission_id: target!.admissionId,
        }, id));
        requireReceipt(result.kind === 'admission' && result.admissionId === target!.admissionId
          && result.sessionId === binding.sessionId && result.profileId === binding.profileId
          && (result.status === 'started' || result.status === 'terminal' && result.outcome === 'steered'));
        onReceipt(result, target!.submissionId);
        return { output: '已将所选排队消息交给正在运行的回复。' };
      } catch (error) {
        if (error instanceof GatewayRefusal) throw new NativeCommandFailure('Hermes 未确认转交这条排队消息。', refused(error));
        throw error;
      }
    }
    const editedText = match?.[3]?.trim();
    if (match?.[1].toLowerCase() === 'edit' && editedText) {
      if (!target!.canEdit || !owns(target!.submissionId)) throw new NativeCommandFailure('当前 Hermes 会话不支持替换此排队消息。');
      return { previousAdmission: target!.admissionId, previousSubmission: target!.submissionId,
        text: editedText, clarifyBatch: !!gateway.clarifyBatch };
    }
    const targets = /^\/(?:queue|q)[ \t]+clear$/iu.test(rawCommand) ? rows : match?.[1].toLowerCase() === 'rm' && !match[3] ? [target!] : undefined;
    if (!targets) throw new NativeCommandFailure('请按队列中的序号使用 /queue rm 序号 或 /queue edit 序号 新文本。');
    if (!targets.length) return { output: '当前会话没有排队中的消息。' };
    const now = Date.now();
    for (const [key, item] of this.#confirmations) {
      if (item.expires > now && this.#confirmations.size < 128) break;
      this.#confirmations.delete(key);
    }
    const summary = boundedText(targets.map(item => item.preview).join('\n'), 3000);
    const confirmation = `移除所选的 ${targets.length} 条排队消息？若其中某条已开始运行，Hermes 将停止该条执行。\n${summary}`;
    this.#confirmations.set(id, { scope, command: command.body.command, targets, expires: now + 600_000 });
    return { output: confirmation, confirmation, confirmation_once_only: true };
  }
}

export async function replaceQueueEntry(gateway: Gateway, binding: Binding, id: string, edit: QueueEdit) {
  try {
    const receipt = parseAdmissionReceipt(await gateway.rpc('prompt.replace_queued', { session_id: binding.sessionId,
      admission_id: edit.previousAdmission, submission_id: id, text: edit.text,
      api_text: edit.text + '\n\n' + deliveryInstructions(binding.profileRef, binding.sessionId),
      ...(edit.clarifyBatch && { clarify_batch: true }) }, id));
    requireReceipt(receipt.kind === 'admission' && receipt.sessionId === binding.sessionId && receipt.profileId === binding.profileId
      && receipt.admissionId !== edit.previousAdmission);
    return { output: '已编辑排队消息，Hermes 已将新内容排至队尾。', queue_replacement: {
      previous_submission_id: edit.previousSubmission, admission_id: receipt.admissionId, submission_id: id, text: edit.text } };
  } catch (error) {
    if (error instanceof GatewayRefusal) throw new NativeCommandFailure('Hermes 未确认此次队列替换，请重新查看排队消息。', refused(error));
    throw error;
  }
}
