import { canonicalInteger, parseSessionSnapshot, type SessionSnapshot } from '@hermes-mobile/hermes-adapter';
import { COMPRESSION_TIMEOUT_MS, isNativePromptCommand, nativePromptArgument, MAX_NATIVE_PROMPT_BYTES, MAX_TOPIC_TITLE_BYTES, type NativeCommandResult, type CommandResult } from '@hermes-mobile/protocol';
import { deliveryInstructions } from './delivery-context.js';
import { GatewayRefusal, integer, object, type Gateway, type JsonObject } from './gateway.js';
import { NativeCommandFailure, nativeTitle } from './native-commands.js';
import { boundedText, stableId, text } from './wire.js';

export const historyCommands = ['undo', 'retry', 'compress', 'new', 'reset', 'rewind', 'branch'] as const;

// Store the exact compare-and-set tuple for retries, including all 64 bits of row IDs and revisions.
export type HistoryMutation = {
  revision: string;
  generation: string;
  action: { operation: 'reset'; title?: string } | { operation: 'rewind'; rowId: string; turns: number; prompt?: string; retry?: true; edited?: true }
    | { operation: 'compress'; focus: string }
    | { operation: 'branch'; title?: string; through?: string; fresh?: true; source?: 'cli' | 'tool'; prefill?: string };
};

const compactionMarkers = ['[CONTEXT COMPACTION', '[CONTEXT SUMMARY]:', '[END OF PRIOR CONTEXT'];
const unsigned = (value: unknown) => typeof value === 'bigint' && value >= 0n && value <= 9223372036854775807n
  || integer(value) !== undefined;

// A flattened display string alone is insufficient: image and annotated parts cannot be sent back as plain text.
function rewindText(row: JsonObject, display: JsonObject | undefined, deliverySuffix: string): string | undefined {
  const content = row.content;
  let source = '';
  for (const part of Array.isArray(content) ? content : [content]) {
    if (typeof part === 'string') source += part;
    else {
      const value = object(part);
      if (!value || !['text', 'input_text', 'output_text'].includes(String(value.type))
        || typeof value.text !== 'string' || Object.keys(value).length !== 2) return;
      source += value.text;
    }
  }
  if (/(?:^|\s)@file:|^\[The user (?:sent|attached) an image|\[Image attached(?: at)?: |\n\n--- (?:Attached Context|Context Warnings) ---\n/u.test(source)
    || display?.display_kind === 'skill_invocation') return;
  // The native display projection restores a withheld prompt and removes a mid-turn /steer marker.
  let prompt = typeof display?.text === 'string' ? display.text : source;
  if (prompt.endsWith(deliverySuffix)) prompt = prompt.slice(0, -deliverySuffix.length);
  else prompt = withoutLegacyDeliveryText(prompt);
  if (text(prompt, MAX_NATIVE_PROMPT_BYTES)) return prompt;
}

// Older admissions stored the mobile routing note with the user's text. Its target may belong to
// an ancestor of a branch; match the repeated destination and the fixed CLI form before removing it.
function withoutLegacyDeliveryText(source: string): string {
  const suffix = /\n\n当前是 Hermes 移动端聊天。向本 App 投递文件或消息时，优先使用当前会话目标 ("hermes_mobile:[^"\r\n]+")。可用 send_message 的 target=\1，文件可用 hermes --profile "[a-z0-9_-]+" mobile-send --to \1 --file <文件路径>。用户明确指定其他目标时按用户要求投递[。；][^\n]*$/iu;
  return source.replace(suffix, '');
}

export function prepareHistoryMutation(name: string, args: string, raw: JsonObject,
  snapshot: SessionSnapshot, profileRef: string, command = `/${name} ${args}`): HistoryMutation | NativeCommandResult {
  if (snapshot.running || snapshot.pending.length || snapshot.prompts.length || snapshot.openRequests.length) {
    throw new NativeCommandFailure('请等待当前回复和交互结束后再修改会话历史。');
  }
  const fence = { revision: snapshot.revision, generation: snapshot.executionGeneration };
  if (name === 'compress') return { ...fence, action: { operation: 'compress', focus: args } };
  if (name === 'branch') {
    if (/^--/u.test(args)) throw new NativeCommandFailure('/branch 会创建新话题，请直接输入可选的话题名称。');
    return { ...fence, action: { operation: 'branch', ...(args && { title: nativeTitle(args) }) } };
  }
  if (!['undo', 'retry', 'rewind'].includes(name)) return { ...fence, action: { operation: 'reset', ...(args && { title: nativeTitle(args) }) } };

  if (name === 'retry' && args) throw new NativeCommandFailure('/retry 不接受参数。');
  if (name !== 'rewind' && args && (!/^[1-9][0-9]*$/u.test(args) || !Number.isSafeInteger(Number(args)))) {
    throw new NativeCommandFailure('/undo 的轮数必须是正整数。');
  }
  if (!Array.isArray(raw.messages) || raw.messages_omitted) throw new NativeCommandFailure('Hermes 未提供可撤回的会话历史。');
  // Match the gateway TUI's stored-row rewind targets. The display projection may include archived rows.
  const users = raw.messages.map(object).filter(row => {
    if (row?.role !== 'user' || row.archived || (row.display_kind && row.display_kind !== 'steer')) return false;
    const content = row.content;
    return typeof content !== 'string' || !compactionMarkers.some(marker => content.includes(marker));
  });
  if (name === 'rewind') {
    const displays = new Map((Array.isArray(raw.display_messages) ? raw.display_messages : [])
      .map(object).filter(item => item?.role === 'user').map(item => [String(item!.row_id), item!]));
    const suffix = `\n\n${deliveryInstructions(profileRef, snapshot.sessionId)}`;
    const targets = users.map((row, i) => ({ row: row!, turn: i + 1,
      prompt: rewindText(row!, displays.get(String(row!.row_id)), suffix) }));
    if (!args) {
      const recent = targets.filter(target => target.prompt).slice(-100);
      return { output: recent.length ? recent.map(target => `${target.turn}. ${boundedText(target.prompt!, 256)}`).join('\n')
        + '\n使用 /rewind 轮次 编辑，或 /rewind fork 轮次 创建分支。' : '没有可编辑的历史文本。' };
    }
    const edit = /^\/rewind[ \t]+#([1-9]\d*)[ \t]+.+$/iu.exec(command);
    const pick = /^\/rewind[ \t]+(?:(fork)[ \t]+)?([1-9]\d*)[ \t]*$/iu.exec(command);
    if (!edit && !pick) throw new NativeCommandFailure('请使用 /rewind 轮次 或 /rewind fork 轮次。');
    const target = edit ? targets.find(item => String(item.row.row_id) === edit[1]) : targets[Number(pick![2]) - 1];
    if (!target?.prompt || !unsigned(target.row.row_id)) throw new NativeCommandFailure('找不到可还原的原始文本，请重新查看 /rewind。');
    const rowId = String(target.row.row_id);
    if (edit) {
      const prompt = nativePromptArgument(command);
      if (!prompt) throw new NativeCommandFailure('请输入修改后的文本，会话历史已保留。');
      return { ...fence, action: { operation: 'rewind', rowId, turns: users.length - target.turn + 1,
        retry: true, edited: true, prompt } };
    }
    if (pick?.[1]) {
      const earlier = raw.messages.map(object).slice(0, raw.messages.indexOf(target.row)).filter(row => row && !row.archived);
      const before = earlier.at(-1);
      if (before && (!unsigned(before.row_id) || String(before.row_id) === '0')) {
        throw new NativeCommandFailure('Hermes 未提供分支边界的消息编号，无法创建该分支。');
      }
      return { ...fence, action: { operation: 'branch', ...(before ? { through: String(before.row_id) } : { fresh: true as const }),
        prefill: target.prompt } };
    }
    const prefix = `/rewind #${rowId} `;
    const prefill = prefix + target.prompt;
    const fits = text(prefill, 8192) && !/[\r\n\u2028\u2029]/u.test(prefill);
    return { output: fits ? '已将原始输入放入编辑框。发送修改后的命令时才会回退。'
      : '该轮为多行或长文本。请在编辑框的消息编号后输入新的单行内容。', prefill: fits ? prefill : prefix };
  }
  const turns = Number(args || 1);
  if (users.length < turns) return { output: `当前 Hermes 上下文中只有 ${users.length} 轮用户消息，未执行撤回。` };
  const row = users[users.length - turns]!;
  const rowId = row.row_id;
  if (!unsigned(rowId) || String(rowId) === '0') throw new NativeCommandFailure('Hermes 未提供撤回目标的消息编号。');
  const display = Array.isArray(raw.display_messages) ? raw.display_messages.map(object)
    .find(item => item?.role === 'user' && item.row_id === rowId) : undefined;
  const prompt = rewindText(row, display, `\n\n${deliveryInstructions(profileRef, snapshot.sessionId)}`);
  if (name === 'retry' && (!prompt || isNativePromptCommand(prompt))) {
    throw new NativeCommandFailure('无法将上一轮输入完整还原为纯文本，已保留会话历史。');
  }
  return { ...fence, action: { operation: 'rewind', rowId: String(rowId), turns, ...(prompt && { prompt }),
    ...(name === 'retry' && { retry: true }) } };
}

export async function confirmHistoryMutation(gateway: Gateway, sessionId: string,
  { action }: HistoryMutation): Promise<NativeCommandResult | undefined> {
  if (action.operation === 'compress' || action.operation === 'branch' || (action.operation === 'rewind' && action.retry)) return;
  // Hermes applies its profile-wide destructive-slash preference to both /undo and /new.
  const settings = await gateway.rpc('config.get', { session_id: sessionId, key: 'full' }).catch(() => undefined);
  if (object(object(settings?.config)?.approvals)?.destructive_slash_confirm === false) return;
  const confirmation = action.operation === 'reset' ? '重置 Hermes 上下文并开始新会话？App 将保留此话题的聊天记录。'
    : `从 Hermes 上下文撤回最近 ${action.turns} 轮对话？`;
  return { output: confirmation, confirmation, confirmation_once_only: true };
}

function checked(condition: unknown): asserts condition {
  if (!condition) throw new NativeCommandFailure('Hermes 会话变更回执无效，执行结果尚未确认。', 'unknown');
}

export async function executeHistoryMutation(gateway: Gateway, sessionId: string, id: string,
  { revision, generation, action }: HistoryMutation): Promise<Required<Pick<CommandResult, 'native_result'>> & Pick<CommandResult, 'native_prompt'>> {
  const { operation } = action;
  if (action.operation === 'branch' && action.fresh) {
    // A fresh fork saved by an older Connector already used the tool source for this request ID.
    const created = parseSessionSnapshot(await gateway.rpc('session.create', { source: action.source ?? 'tool', request_id: id }, id));
    checked(created.authorityEpoch === gateway.identity.authorityEpoch && created.sessionId !== sessionId && text(created.sessionId, 512));
    return branchReceipt(gateway, id, created.sessionId, action);
  }
  const payload = action.operation === 'rewind' ? { target_message_id: canonicalInteger(action.rowId) }
    : action.operation === 'branch' ? { ...(action.title && { title: action.title }),
      ...(action.through && { through_message_id: canonicalInteger(action.through) }) }
    : action.operation === 'compress' && action.focus ? { focus: action.focus } : {};
  let reply: JsonObject;
  try {
    reply = await gateway.rpc('session.mutate', { session_id: sessionId, request_id: id, operation, payload,
      expected_revision: canonicalInteger(revision), expected_generation: canonicalInteger(generation) }, id,
      // The native CLI allows eleven minutes for an LLM-backed manual compression.
      operation === 'compress' ? COMPRESSION_TIMEOUT_MS : undefined);
  } catch (error) {
    if (!(error instanceof GatewayRefusal)) throw error;
    if (operation === 'compress' && (error.reason === 'storage_unavailable' || error.code === -32603)) {
      // A projection may fail after commit. Only unchanged owner fences prove no compression was published.
      const state = parseSessionSnapshot(await gateway.rpc('session.resume', { session_id: sessionId, omit_messages: true }));
      if (state.sessionId === sessionId && state.authorityEpoch === gateway.identity.authorityEpoch
        && state.revision === revision && state.executionGeneration === generation) {
        throw new NativeCommandFailure('Hermes 未能保存压缩结果，原会话已保留，可以继续发送消息。');
      }
    }
    const messages: Record<string, string> = {
      session_busy: '当前会话正在运行，请等待回复结束。',
      unknown_execution: '当前回复的状态尚未确认，无法修改会话历史。',
      revision_conflict: '会话历史已变化，请重新检查后再执行。',
      stale_generation: '会话历史已变化，请重新检查后再执行。',
      invalid_params: 'Hermes 拒绝了本次会话操作的参数。',
      unsupported_compress_options: '当前网关不支持此压缩选项。',
      nothing_to_compress: '当前会话没有可压缩的内容。',
      compression_checkpoint_required: '当前 Hermes 配置要求压缩前创建检查点。',
      runtime_coordination_required: '当前 Hermes 运行模式无法完成此会话操作。',
    };
    if (error.code === -32601) throw new NativeCommandFailure('当前 Hermes 网关版本不支持修改会话历史。');
    if (error.code === -32602) throw new NativeCommandFailure('当前网关不支持此会话操作的参数。');
    if (error.reason && Object.hasOwn(messages, error.reason)) throw new NativeCommandFailure(messages[error.reason]);
    if (error.reason && ['permission_denied', 'profile_mismatch', 'not_found'].includes(error.reason)) {
      throw new NativeCommandFailure('Hermes 拒绝对当前会话执行此操作。');
    }
    throw error;
  }
  checked(reply.session_id === sessionId && reply.operation === operation);
  if (action.operation === 'branch') {
    checked(reply.status === undefined && unsigned(reply.revision) && BigInt(String(reply.revision)) > BigInt(revision)
      && String(reply.execution_generation) === generation && text(reply.branched_session_id, 512)
      && reply.branched_session_id !== sessionId && unsigned(reply.copied_messages));
    return branchReceipt(gateway, id, reply.branched_session_id, action);
  }
  if (operation === 'compress' && reply.status === 'preview') {
    checked(Array.isArray(reply.lines) && reply.lines.length && reply.lines.every(line => text(line, 8192, true)));
    const output = reply.lines.join('\n');
    checked(text(output, 128 * 1024));
    return { native_result: { output } };
  }
  const summary = object(reply.summary);
  const report = summary && [summary.headline, summary.token_line, summary.note]
    .filter((line): line is string => text(line, 8192)).join('\n');
  if (operation === 'compress' && reply.status === 'noop') {
    checked(report);
    return { native_result: { output: report } };
  }
  checked(reply.status === undefined && unsigned(reply.revision) && BigInt(String(reply.revision)) > BigInt(revision)
    && unsigned(reply.execution_generation) && BigInt(String(reply.execution_generation)) > BigInt(generation));
  if (action.operation === 'rewind') {
    checked((integer(reply.rewound_count) ?? 0) > 0 && String(object(reply.target_message)?.id) === action.rowId);
    if (action.retry) {
      checked(action.prompt);
      return { native_result: { output: action.edited ? '已重新提交修改后的输入。' : '已重新提交上一轮输入。' }, native_prompt: { text: action.prompt, display: action.prompt } };
    }
    return { native_result: { output: `已从 Hermes 上下文撤回最近 ${action.turns} 轮对话。`,
      rewound_turns: action.turns, ...(action.prompt && { prefill: action.prompt }) } };
  }
  checked(text(reply.target_session_id, 512) && text(reply.previous_target_session_id, 512));
  if (action.operation === 'compress') return { native_result: { output: report || '已压缩当前会话。' } };
  checked(reply.target_session_id !== reply.previous_target_session_id);
  const reset = { output: '已开始新会话。', reset: true, session_id: sessionId } as const;
  if (!action.title) return { native_result: reset };
  // Reset creates a fresh physical transcript at revision zero; rename only that exact child.
  const titleId = stableId([id, 'reset-title']);
  try {
    const renamed = await gateway.rpc('session.mutate', { session_id: reply.target_session_id, request_id: titleId,
      expected_revision: 0, operation: 'rename', payload: { title: action.title } }, titleId);
    if (renamed.session_id === reply.target_session_id && renamed.operation === 'rename' && renamed.title === action.title
      && unsigned(renamed.revision) && BigInt(String(renamed.revision)) > 0n) {
      return { native_result: { ...reset, title: action.title, output: `已开始新会话「${action.title}」。` } };
    }
  } catch {
    // The reset has already committed; keep the App's history consistent even when the title fails.
  }
  return { native_result: { ...reset, output: '已开始新会话，Hermes 未确认新标题。' } };
}

async function branchReceipt(gateway: Gateway, topicId: string, childId: string,
  action: Extract<HistoryMutation['action'], { operation: 'branch' }>) {
  // Read the child itself: /rewind fork copies a prefix and compressed sessions use their active continuation.
  let child: SessionSnapshot | undefined;
  try {
    const raw = await gateway.rpc('session.resume', { session_id: childId, display_projection: true });
    const snapshot = parseSessionSnapshot(raw);
    if (snapshot.sessionId === childId && snapshot.authorityEpoch === gateway.identity.authorityEpoch
      && Array.isArray(raw.display_messages)) child = snapshot;
  } catch {
    // The owner has committed the child. A transcript beyond the socket limit must not strand its binding.
  }
  const title = boundedText(child?.title?.trim() || action.title || '新话题', MAX_TOPIC_TITLE_BYTES);
  const history: { role: 'assistant' | 'user'; text: string }[] = [];
  let remaining = 128 * 1024;
  const rows = child?.messages ?? [];
  let partial = false;
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i];
    if (remaining <= 0 || history.length === 100) { partial = true; break; }
    const source = (row.role === 'user' ? withoutLegacyDeliveryText(row.text) : row.text).trim();
    if (!source) continue;
    const visible = boundedText(source, remaining);
    if (!visible) { partial = true; break; }
    partial ||= visible !== source;
    remaining -= Buffer.byteLength(visible);
    history.push({ role: row.role, text: visible });
  }
  const historyNote = !child ? 'Hermes 未返回可展示的分支历史。' : partial ? '仅显示最近部分历史文本。' : '已复制可显示的历史文本。';
  return { native_result: { output: `已创建分支「${title}」。${historyNote}`,
    branch: { topic_id: topicId, session_id: childId, title, ...(child && { history: history.reverse() }),
      ...(action.prefill && { prefill: action.prefill }) } } };
}
