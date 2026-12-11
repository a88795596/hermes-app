import { setTimeout as delay } from 'node:timers/promises';
import { deliveryInstructions } from './delivery-context.js';
import { discoverHandoff, sendHandoff } from './canonical-handoff.js';
import { confirmHistoryMutation, executeHistoryMutation, historyCommands, prepareHistoryMutation, type HistoryMutation } from './canonical-history.js';
import { configureSessionAction, executeSessionAction, queueMenu, QueueActions, replaceQueueEntry, sessionActionNames, sideTaskCompletion } from './canonical-session-actions.js';
import { canonicalSlashNames, configureCanonicalSlash, executeCanonicalSlash, executeCanonicalTitle } from './canonical-slash.js';
import {
  canonicalInteger, encodeControlResponse, normalizeCanonicalEvent, normalizeTurnOutcome,
  parseAdmissionReceipt, parseCanonicalEvent, parseControlReceipt, parseServerRequest, parseSessionSnapshot,
} from '@hermes-mobile/hermes-adapter';
import type { CanonicalAdmission, CanonicalPrompt, PendingAdmission, ServerRequest, SessionSnapshot } from '@hermes-mobile/hermes-adapter';
import type { Command, CommandResult, ConnectorEvent, Control, NativeCommand, NativeCommandResult, SessionStatus, TopicQuery, TopicQueryData } from '@hermes-mobile/protocol';
import { compressionCommand, isReadOnlyChatCommand, isReasoningEffort, MAX_CLARIFY_CHOICE_BYTES, MAX_MESSAGE_PROCESS_TEXT_BYTES } from '@hermes-mobile/protocol';
import { attachmentBytes, attachmentFilename, hasReceivedAttachments, type DownloadAttachment, type ReceiveAttachments } from './attachments.js';
import type { createDashboardManagement } from './management.js';
import { Gateway, GatewayRefusal, integer, object } from './gateway.js';
import type { JsonObject, WebappAccess } from './gateway.js';
import { addProcessText, redactProcessText, removeStreamedCommentary, updateProcessTool } from './message-process.js';
import { DefaultModelSettings, hasModel, modelCatalog } from './models.js';
import { enableNativeCommands, NativeCommandFailure, nativeStatusOutput, resolveNativeCommand, tuiCommandList, type NativeCommands } from './native-commands.js';
import { Spool } from './spool.js';
import type { Binding, Cursor, NativePending, Turn } from './spool.js';
import { contextUsage, QueryUnavailable, queryTimeout, runtimeVersion, sessionStatus, skillList, webappSkills } from './topic-query.js';
import { topicTitleEvent } from './topic-title.js';
import { executeWorkspaceCommand, workspaceCommand, workspaceCommandNames } from './workspace-commands.js';
import { boundedText, commandDigest, result, stableId, text } from './wire.js';

type Target =
  | { type: 'prompt'; prompt: CanonicalPrompt }
  | { type: 'server'; request: ServerRequest; questionId: string };

type BufferState = { frames: JsonObject[]; bytes: number };

const maxReasoningBytes = 2 * MAX_MESSAGE_PROCESS_TEXT_BYTES;
const nativeSessionMutations = new Set<string>(historyCommands);
const gatewayArgs: Record<string, string> = { undo: '[轮数]', compress: '[主题或 --preview]', new: '[名称]', reset: '[名称]',
  fast: '[on|off|status] [--global]', branch: '[新话题名称]', rewind: '[轮次 | fork 轮次]', handoff: '<目标平台>' };

function canonicalCatalog(entries: NativeCommand[], plugin: boolean, hostUpdates: boolean) {
  const native = new Set(plugin ? entries.filter(entry => entry.supported).map(entry => entry.name) : []);
  // These handlers read the attached session's workspace, token usage, and live context.
  for (const name of ['context', 'diff', 'usage', 'title']) native.delete(name);
  const commands = enableNativeCommands(entries, ['status', 'version', 'fast', ...historyCommands])
    .map(entry => {
      if (sessionActionNames.includes(entry.name)) return configureSessionAction(entry);
      if (workspaceCommandNames.includes(entry.name)) return workspaceCommand(entry);
      if (canonicalSlashNames.includes(entry.name) && !native.has(entry.name)) {
        return configureCanonicalSlash(entry, hostUpdates);
      }
      if (entry.supported && (!entry.args_hint || entry.name === 'branch' || entry.name === 'rewind') && Object.hasOwn(gatewayArgs, entry.name)) {
        return { ...entry, args_hint: gatewayArgs[entry.name] };
      }
      return entry;
    });
  return { commands, native };
}

type Session = {
  binding: Binding;
  gateway: Gateway;
  buffer?: BufferState;
  cursor?: Cursor;
  targets: Map<string, Target>;
  reasoning: Map<string, string>;
  errors: Map<string, string>;
  resuming?: boolean;
  breakdown?: { revision: string; model?: string; expires: number; usage?: SessionStatus['context_usage'] };
};

type Profile = {
  gateway: Promise<Gateway>;
  creating?: BufferState;
};

function outcomeStatus(outcome: ReturnType<typeof normalizeTurnOutcome>): Turn['status'] {
  return outcome === 'completed' ? 'final' : outcome;
}

function receiptStatus(receipt: CanonicalAdmission): Turn['status'] {
  if (receipt.status === 'terminal') return outcomeStatus(normalizeTurnOutcome(receipt.outcome));
  if (receipt.status === 'started') return 'streaming';
  return receipt.status;
}

function knownRefusal(error: unknown): error is GatewayRefusal {
  return error instanceof GatewayRefusal && [4000, 4001, 4030, 4404, -32601, -32602].includes(error.code)
    && !['storage_unavailable', 'outcome_unknown', 'execution_unknown'].includes(error.reason ?? '');
}

function isRevision(value: unknown): boolean {
  return typeof value === 'bigint' ? value >= 0n && value <= 9_223_372_036_854_775_807n : integer(value) !== undefined;
}

function assistantMessage(turn: Turn, key: string[]): Extract<ConnectorEvent, { type: 'message' }> | undefined {
  const warning = turn.replyStatus?.warning;
  const progress = turn.status === 'streaming' ? turn.replyStatus?.progress : undefined;
  if (!turn.text && !turn.process?.length && !turn.attachments?.length && !warning && !turn.replyStatus?.progress) return;
  return {
    type: 'message', event_id: stableId([turn.topicId, 'message', ...key]), topic_id: turn.topicId,
    message_id: turn.replyMessageId ?? stableId([turn.topicId, 'message', turn.admissionId]),
    text: turn.text, status: turn.status === 'streaming' ? 'streaming' : 'final',
    ...(turn.process?.length ? { process: turn.process } : {}),
    ...(warning || progress ? { reply_status: { ...(warning && { warning }), ...(progress && { progress }) } } : {}),
    ...(turn.attachments?.length ? { attachments: turn.attachments } : {}),
    ...(turn.submissionId ? { submission_id: turn.submissionId } : {}),
  };
}

function reusedReplyText(turn: Turn | undefined, text: string | undefined): string | undefined {
  if (!turn?.replyMessageId || !text) return text;
  const commentary = boundedText(redactProcessText(text).trim(), MAX_MESSAGE_PROCESS_TEXT_BYTES);
  return turn.process?.some((step) => step.kind === 'commentary' && step.text === commentary) ? text : undefined;
}

export class CanonicalConnector {
  readonly #profiles = new Map<string, Profile>();
  readonly #sessions = new Map<string, Session>();
  readonly #queueActions = new QueueActions();
  readonly #bindings = new Map<string, Binding>();
  readonly #attaching = new Map<string, Promise<Session>>();
  readonly #receiving = new Set<string>();
  readonly #commandQueues = new Map<string, Promise<void>>();
  readonly #compressing = new Map<string, Promise<void>>();
  readonly #reconciling = new Map<string, Promise<void>>();
  readonly #defaultModels: DefaultModelSettings;
  readonly #nativeWatchers = new Set<string>();
  readonly #historyConfirmations = new Map<string, { binding: Binding; epoch: string; instance: string;
    name: string; command: string; mutation: HistoryMutation; expires: number }>();
  readonly #shutdown = new AbortController();
  #closed = false;

  constructor(
    readonly access: string | WebappAccess,
    readonly spool: Spool,
    readonly onReconnect: () => void,
    readonly downloadAttachment: DownloadAttachment,
    readonly receiveAttachments?: ReceiveAttachments,
    readonly nativeCommands?: NativeCommands,
    readonly manage?: ReturnType<typeof createDashboardManagement>,
  ) {
    this.#defaultModels = new DefaultModelSettings(manage);
    for (const binding of spool.bindings()) this.#bindings.set(binding.topicId, binding);
    // Only newer records contain the exact fenced gateway request needed to recover its durable receipt.
    for (const pending of spool.nativePending()) if (spool.transport(pending.binding.topicId) === 'canonical') {
      if (pending.history) {
        if (pending.history.action.operation === 'compress') {
          spool.finishNative(pending.commandId, { ...this.#unconfirmedCompression(pending.commandId) });
        }
        this.#watchNative(pending);
      }
      else spool.finishNative(pending.commandId, { ...result(pending.commandId, 'unknown', {
        error: '旧版原生命令的会话变更尚未确认，请先检查 Hermes 会话。',
      }) });
    }
    for (const pending of spool.nativeRequests()) {
      if (pending.mutating === false && spool.transport(pending.binding.topicId) === 'canonical') this.#watchNative(pending);
    }
  }

  close(): void {
    this.#closed = true;
    this.#shutdown.abort();
    for (const profile of this.#profiles.values()) {
      void profile.gateway.then((gateway) => gateway.close(), () => {});
    }
    this.#profiles.clear();
    this.#sessions.clear();
    this.#attaching.clear();
    this.#reconciling.clear();
    this.#historyConfirmations.clear();
  }

  #gatewayConfig(profile: string) {
    return typeof this.access === 'string' ? { binary: this.access, profile } : { webapp: this.access, profile };
  }

  async #profile(ref: string): Promise<Profile> {
    const existing = this.#profiles.get(ref);
    if (existing) {
      const gateway = await existing.gateway;
      if (gateway.connected) return existing;
      this.#profiles.delete(ref);
    }
    const profile: Profile = {
      gateway: Gateway.connect(this.#gatewayConfig(ref),
        (frame, bytes) => this.#route(ref, frame, bytes),
        () => {
          if (this.#profiles.get(ref) !== profile) return;
          this.#profiles.delete(ref);
          for (const [topicId, session] of this.#sessions) {
            if (session.binding.profileRef === ref) this.#sessions.delete(topicId);
          }
          if (!this.#closed) this.onReconnect();
        }),
    };
    this.#profiles.set(ref, profile);
    try {
      await profile.gateway;
      return profile;
    } catch (error) {
      if (this.#profiles.get(ref) === profile) this.#profiles.delete(ref);
      throw error;
    }
  }

  async #commandCatalog(binding: Binding, gateway: Gateway) {
    const [plugin, tui] = await Promise.allSettled([
      this.nativeCommands?.catalog(binding.profileRef, this.#shutdown.signal),
      gateway.rpc('commands.catalog', { session_id: binding.sessionId }, undefined, queryTimeout).then(tuiCommandList),
    ]);
    if (plugin.status === 'fulfilled' && plugin.value) {
      // Both registries describe this connection. Keep terminal-only entries visible
      // so the App can explain their availability alongside plugin commands.
      const entries = [...plugin.value];
      const known = new Set(entries.flatMap(entry => [entry.name, ...entry.aliases]));
      for (const entry of tui.status === 'fulfilled' ? tui.value : []) {
        if (known.has(entry.name) || entries.length >= 1024) continue;
        const aliases = entry.aliases.filter(alias => !known.has(alias));
        entries.push({ ...entry, aliases });
        known.add(entry.name);
        for (const alias of aliases) known.add(alias);
      }
      return canonicalCatalog(entries, true, !!this.manage?.updateHost);
    }
    if (tui.status === 'fulfilled') return canonicalCatalog(tui.value, false, !!this.manage?.updateHost);
    if (plugin.status === 'rejected' && !(plugin.reason instanceof QueryUnavailable)) throw plugin.reason;
    if (tui.reason instanceof GatewayRefusal && tui.reason.code === -32601) throw new QueryUnavailable();
    throw tui.reason;
  }

  async query({ kind, topic_id, profile_ref, session_id, include_context, include_reasoning }: TopicQuery): Promise<TopicQueryData> {
    const menuDeadline = Date.now() + queryTimeout;
    const binding = this.#bindings.get(topic_id);
    if (!binding || binding.profileRef !== profile_ref || binding.sessionId !== session_id) {
      throw new Error('无法验证 Hermes 会话绑定');
    }
    if (this.spool.nativePending(topic_id).some(p => p.history?.action.operation !== 'compress')) throw new QueryUnavailable();
    const session = await this.#attach(binding);
    const { gateway } = session;
    try {
      if (kind === 'commands') {
        const { commands, native } = await this.#commandCatalog(binding, gateway);
        return { kind, commands: await Promise.all(commands.map(async entry => {
          if (entry.name === 'handoff' && !native.has(entry.name)) return (await discoverHandoff(gateway, binding, entry, menuDeadline)).entry;
          if (entry.name === 'queue') return queueMenu(gateway, binding.sessionId, id => this.spool.hasIntent(binding.topicId, id),
            entry, Math.max(1, menuDeadline - Date.now())).catch(() => entry);
          return entry;
        })) };
      }
      if (kind === 'skills' && typeof this.access !== 'string') {
        return { kind, skills: await webappSkills(this.access, profile_ref) };
      }
      const deadline = Date.now() + queryTimeout;
      if (kind === 'status') {
        let subagents: unknown[] = [];
        try {
          // 先查子任务再读父执行，覆盖后台结果唤醒下一轮的交接。
          const roster = await gateway.rpc('subagent.list', { session_id }, undefined, queryTimeout);
          if (!Array.isArray(roster.subagents)) throw new Error('Hermes 子任务状态无效');
          subagents = roster.subagents;
        } catch (error) {
          if (!(error instanceof GatewayRefusal && (error.code === -32601 || error.reason === 'unsupported_projection'))) throw error;
        }
        const raw = await gateway.rpc('session.resume', { session_id, omit_messages: true }, undefined, Math.max(1, deadline - Date.now()));
        const snapshot = parseSessionSnapshot(raw);
        this.#checkSnapshot(session, snapshot);
        const stale = this.#staleTurns(topic_id, snapshot);
        if (stale.length) void this.#scheduleReconcile(session, stale, { snapshot });
        const info = object(raw.info);
        if (info?.profile_id !== binding.profileId) throw new Error('Hermes 返回了意外的配置档案');
        const status = sessionStatus({ ...info, running: snapshot.running, message_count: raw.message_count },
          this.spool.activeTurns(topic_id), subagents, include_context);
        if (include_reasoning) {
          const effort = isReasoningEffort(info.reasoning_effort_wire) ? info.reasoning_effort_wire : info.reasoning_effort;
          if (isReasoningEffort(effort)) status.reasoning_effort = effort;
        }
        if (include_context && !status.context_usage && (status.message_count || info.lazy === false)) {
          // A resumed session may only have a native estimate. Reuse it between identical status polls.
          const cached = session.breakdown;
          if (!cached || cached.revision !== snapshot.revision || cached.model !== status.model || cached.expires <= Date.now()) {
            const breakdown = await gateway.rpc('session.context_breakdown', { session_id }, undefined,
              Math.max(1, deadline - Date.now())).catch(() => undefined);
            session.breakdown = { revision: snapshot.revision, model: status.model, expires: Date.now() + 30_000,
              usage: contextUsage(breakdown, status.model, info.context_length) };
          }
          if (session.breakdown?.usage) status.context_usage = session.breakdown.usage;
        }
        return { kind, status };
      }
      const info = await gateway.rpc('session.info', { session_id }, undefined, Math.max(1, deadline - Date.now()));
      if (info.profile_id !== binding.profileId) throw new Error('Hermes 返回了意外的配置档案');
      if (kind === 'version') return { kind, version: runtimeVersion(info.version) };
      const categories = object(info.skills);
      if (!categories) throw new QueryUnavailable();
      const skills = Object.entries(categories).flatMap(([category, names]) => {
        if (!Array.isArray(names)) throw new Error('Hermes 技能分类无效');
        return names.map((name: unknown) => ({ name, category }));
      });
      return { kind, skills: skillList(skills) };
    } catch (error) {
      if (error instanceof GatewayRefusal && error.code === -32601) throw new QueryUnavailable();
      throw error;
    }
  }

  #enqueue(key: string, task: () => Promise<void>): Promise<void> {
    const previous = this.#commandQueues.get(key) ?? Promise.resolve();
    const next = previous.catch(() => {}).then(task);
    this.#commandQueues.set(key, next);
    void next.finally(() => {
      if (this.#commandQueues.get(key) === next) this.#commandQueues.delete(key);
    }).catch(() => {});
    return next;
  }

  command(command: Command, current: () => boolean): Promise<void> {
    const run = () => this.#command(command, current);
    if (command.kind === 'native_command' && isReadOnlyChatCommand(command.body.command)
      && this.#compressing.has(command.topic_id)) return run();
    // Each profile has one pre-binding event buffer; ordinary commands use only their topic queue.
    const queued = this.#enqueue(command.topic_id, () => command.kind === 'create'
      ? this.#enqueue(`create:${command.profile_ref}`, run) : run());
    if (command.kind === 'native_command' && compressionCommand.test(command.body.command)) {
      this.#compressing.set(command.topic_id, queued);
      void queued.finally(() => {
        if (this.#compressing.get(command.topic_id) === queued) this.#compressing.delete(command.topic_id);
      }).catch(() => {});
    }
    return queued;
  }

  async #historyDecision(session: Session, command: Extract<Command, { kind: 'native_command' }>, name: string,
    args: string): Promise<HistoryMutation | NativeCommandResult> {
    const { gateway, binding } = session;
    const { approval, confirmation_id } = command.body;
    if (approval !== undefined) {
      if (approval !== 'once') throw new NativeCommandFailure('当前网关支持单次确认，请重新选择“仅本次”。');
      if (!confirmation_id) throw new NativeCommandFailure('请更新 App 后重新执行命令，确认要修改的会话历史。');
      const saved = this.#historyConfirmations.get(confirmation_id);
      if (!saved || saved.expires <= Date.now() || saved.name !== name || saved.command !== command.body.command
        || saved.binding.topicId !== binding.topicId || saved.binding.sessionId !== binding.sessionId
        || saved.binding.profileRef !== binding.profileRef || saved.binding.profileId !== binding.profileId
        || saved.epoch !== gateway.identity.authorityEpoch || saved.instance !== gateway.identity.instanceId) {
        throw new NativeCommandFailure('此确认已失效或与当前命令不符，请重新执行命令并确认。');
      }
      this.#historyConfirmations.delete(confirmation_id);
      const snapshot = parseSessionSnapshot(await gateway.rpc('session.resume', { session_id: binding.sessionId, omit_messages: true }));
      this.#checkSnapshot(session, snapshot);
      if (snapshot.revision !== saved.mutation.revision || snapshot.executionGeneration !== saved.mutation.generation
        || snapshot.running || snapshot.pending.length || snapshot.prompts.length || snapshot.openRequests.length) {
        throw new NativeCommandFailure('确认期间会话已变化，请重新执行命令并确认。');
      }
      // A new turn can still arrive after this read. The mutation always uses the original row and fences.
      return saved.mutation;
    }
    const raw = await gateway.rpc('session.resume', { session_id: binding.sessionId,
      ...(['undo', 'retry', 'rewind'].includes(name) ? { display_projection: true } : { omit_messages: true }) });
    const snapshot = parseSessionSnapshot(raw);
    this.#checkSnapshot(session, snapshot);
    const prepared = prepareHistoryMutation(name, args, raw, snapshot, binding.profileRef, command.body.command);
    if ('output' in prepared) return prepared;
    const confirmation = await confirmHistoryMutation(gateway, binding.sessionId, prepared);
    if (!confirmation) return prepared;
    const now = Date.now();
    // Unused dialogs expire, and restarting the connector requires a fresh confirmation.
    for (const [id, saved] of this.#historyConfirmations) {
      if (saved.expires > now && this.#historyConfirmations.size < 128) break;
      this.#historyConfirmations.delete(id);
    }
    this.#historyConfirmations.set(command.command_id, { binding, epoch: gateway.identity.authorityEpoch,
      instance: gateway.identity.instanceId, name, command: command.body.command, mutation: prepared, expires: now + 10 * 60_000 });
    return confirmation;
  }

  async #command(command: Command, current: () => boolean): Promise<void> {
    if (this.#closed || !current()) return;
    const { command_id: id, topic_id: topicId, profile_ref: ref } = command;
    const binding = this.#bindings.get(topicId);
    if (command.kind === 'watch') {
      if (this.spool.nativePending(topicId).length) return;
      if (binding?.sessionId === command.session_id && binding?.profileRef === ref) {
        try {
          await this.#attach(binding);
        } catch (error) {
          if (!knownRefusal(error)) throw error;
        }
      }
      return;
    }
    const digest = commandDigest(command);
    const existing = this.spool.command(id);
    if (existing) {
      if (existing.digest !== digest) throw new Error('BFF 重复使用了命令 ID');
      return;
    }

    const finish = (status: CommandResult['status'], fields?: Partial<CommandResult>) => {
      if (this.spool.begin(id, digest)) this.spool.finish(id, { ...result(id, status, fields) });
    };
    if (command.kind === 'create') {
      if (binding) {
        finish('error', { error: '此话题已绑定 Hermes 会话' });
        return;
      }
      const profile = await this.#profile(ref);
      const gateway = await profile.gateway;
      if (!current() || !gateway.connected) return;
      if (!this.spool.begin(id, digest)) return;
      const buffer: BufferState = { frames: [], bytes: 0 };
      profile.creating = buffer;
      try {
        const snapshot = parseSessionSnapshot(await gateway.rpc('session.create', {
          source: gateway.sessionSource, request_id: command.body.request_id,
        }, id));
        if (snapshot.authorityEpoch !== gateway.identity.authorityEpoch || Buffer.byteLength(snapshot.sessionId) > 512) {
          throw new Error('新建的 Hermes 会话标识与预期不符');
        }
        const created = { topicId, sessionId: snapshot.sessionId, profileId: gateway.identity.profileId, profileRef: ref };
        this.spool.finish(id, { ...result(id, 'ok', { session_id: created.sessionId }) }, created);
        this.#bindings.set(topicId, created);
        const session: Session = { binding: created, gateway, targets: new Map(), reasoning: new Map(), errors: new Map() };
        if (gateway.connected) {
          this.#sessions.set(topicId, session);
          session.buffer = {
            ...buffer, frames: buffer.frames.filter((frame) => object(frame.params)?.session_id === created.sessionId),
          };
          this.#restoreSnapshot(session, snapshot);
          await this.#enableReasoning(session);
        }
      } catch (error) {
        this.#failedWrite(id, error);
      } finally {
        delete profile.creating;
      }
      return;
    }

    if (!binding || binding.profileRef !== ref || binding.sessionId !== command.session_id) {
      finish('error', { error: '无法验证 Hermes 会话绑定' });
      return;
    }
    const blocking = this.spool.nativePending(topicId);
    if (blocking.length && command.kind !== 'model_options' && !(command.kind === 'native_command'
      && isReadOnlyChatCommand(command.body.command) && blocking.every(p => p.history?.action.operation === 'compress'))) {
      finish('error', { error: '上一条原生命令的会话变更尚未确认，请等待结果后继续。' });
      return;
    }
    let session: Session;
    try {
      session = await this.#attach(binding);
    } catch (error) {
      if (!knownRefusal(error)) throw error;
      finish('error', { error: '此配置档案下的 Hermes 会话不可用' });
      return;
    }
    if (!current() || !session.gateway.connected) return;
    if (command.kind === 'native_command') {
      if (!this.spool.begin(id, digest)) return;
      let dispatched = false;
      let pending: NativePending | undefined;
      let receipt: CommandResult;
      try {
        const catalog = await this.#commandCatalog(binding, session.gateway);
        const selected = resolveNativeCommand(command.body.command, catalog.commands);
        const handoff = selected.entry.name === 'handoff' && !catalog.native.has('handoff')
          ? await discoverHandoff(session.gateway, binding, selected.entry) : undefined;
        const entry = handoff?.entry ?? selected.entry;
        const args = selected.args;
        if (blocking.length && !isReadOnlyChatCommand(`/${entry.name} ${args}`)) {
          throw new NativeCommandFailure('请等待当前会话的压缩完成后再执行此命令。');
        }
        if (!entry.supported) throw new NativeCommandFailure(entry.unavailable_reason || '当前会话通道未开放此原生命令。');
        if (command.body.approval !== undefined && !['new', 'reset', 'undo'].includes(entry.name)
          && !(entry.name === 'queue' && /^(?:clear$|rm\s)/iu.test(args))) {
          throw new NativeCommandFailure('此确认与当前命令不符，请重新执行命令。');
        }
        if (!current() || !session.gateway.connected) throw new NativeCommandFailure('连接已中断，命令尚未执行。');
        if (handoff) {
          dispatched = !!args;
          receipt = result(id, 'ok', { native_result: await sendHandoff(session.gateway, ref, handoff, args) });
        } else if (nativeSessionMutations.has(entry.name)) {
          const decision = await this.#historyDecision(session, command, entry.name, args);
          if ('output' in decision) {
            receipt = result(id, 'ok', { native_result: decision });
          } else {
            if (!current() || !session.gateway.connected) throw new NativeCommandFailure('连接已中断，命令尚未执行。');
            if (decision.action.operation === 'branch' && decision.action.fresh) decision.action.source = session.gateway.sessionSource;
            const request = { commandId: id, name: entry.name, binding, history: decision };
            try { this.spool.beginNative(request); }
            catch { throw new NativeCommandFailure('请等待当前会话任务结束并确认结果后再执行此命令。'); }
            pending = request;
            dispatched = true;
            receipt = result(id, 'ok', await this.#executeHistory(session.gateway, binding, id, decision));
          }
        } else if (entry.name === 'queue' && (!args || /^(?:list|edit|rm|clear|steer)(?:\s|$)/iu.test(args))) {
          dispatched = command.body.approval !== undefined || /^steer\s/iu.test(args);
          const decision = await this.#queueActions.prepare(session.gateway, binding, command, args,
            sub => this.spool.hasIntent(binding.topicId, sub), (receipt, sub) => {
              if (this.spool.hasIntent(binding.topicId, sub)) this.#applyReceipt(session, receipt, sub);
            });
          if ('output' in decision) receipt = result(id, 'ok', { native_result: decision });
          else {
            pending = { commandId: id, name: entry.name, binding, mutating: false, queueEdit: decision };
            this.spool.beginNative(pending);
            dispatched = true;
            session.buffer = { frames: [], bytes: 0 };
            receipt = result(id, 'ok', { native_result: await replaceQueueEntry(session.gateway, binding, id, decision) });
          }
        } else if (workspaceCommandNames.includes(entry.name)) {
          dispatched = true;
          receipt = result(id, 'ok', await executeWorkspaceCommand(session.gateway, binding.sessionId, entry.name, args, id, ref));
        } else if (sessionActionNames.includes(entry.name)) {
          dispatched = true;
          receipt = result(id, 'ok', await executeSessionAction(session.gateway, binding.sessionId, entry.name, args, id, command.body.command));
        } else if (entry.name === 'title') {
          dispatched = !!args;
          receipt = result(id, 'ok', await executeCanonicalTitle(session.gateway, binding.sessionId, args, id));
        } else if (canonicalSlashNames.includes(entry.name) && !catalog.native.has(entry.name)) {
          dispatched = true;
          receipt = result(id, 'ok', await executeCanonicalSlash(session.gateway, binding.sessionId, entry.name, args,
            { access: this.access, profileRef: binding.profileRef, signal: this.#shutdown.signal, manage: this.manage }));
        } else if (entry.name === 'fast') {
          const tokens = args.toLowerCase().replace(/[\u2010-\u2015\u2212]/gu, '-').split(/\s+/u);
          const global = tokens.includes('--global');
          const mode = tokens.filter((token) => token !== '--global' && token !== '--session').join(' ');
          const value = mode === 'on' ? 'fast' : mode === 'off' ? 'normal' : mode || 'status';
          if (!['fast', 'normal', 'status'].includes(value)) throw new NativeCommandFailure('/fast 请选择快速、普通或查看状态。');
          const snapshot = parseSessionSnapshot(await session.gateway.rpc('session.resume', {
            session_id: binding.sessionId, omit_messages: true,
          }));
          this.#checkSnapshot(session, snapshot);
          if (value !== 'status' && (snapshot.running || snapshot.pending.length)) {
            throw new NativeCommandFailure('请等待当前回复完成后再切换快速模式。');
          }
          let globalWritten = false;
          try {
            if (!current() || !session.gateway.connected) throw new NativeCommandFailure('连接已中断，命令尚未执行。');
            if (value !== 'status' && global) {
              dispatched = true;
              const saved = await session.gateway.rpc('config.set', { key: 'fast', value });
              globalWritten = true;
              if (saved.key !== 'fast' || saved.value !== value) {
                throw new NativeCommandFailure('Hermes 未确认默认快速模式的保存结果。', 'unknown');
              }
            }
            dispatched = value !== 'status';
            const reply = await session.gateway.rpc(value === 'status' ? 'config.get' : 'config.set', {
              session_id: binding.sessionId, key: 'fast', ...(value !== 'status' && { value }),
            });
            if (!['fast', 'normal'].includes(String(reply.value)) || (value !== 'status' && (reply.key !== 'fast' || reply.value !== value))) {
              throw new NativeCommandFailure('Hermes 未确认当前会话的快速模式。', 'unknown');
            }
            receipt = result(id, 'ok', { native_result: {
              output: `快速模式：${reply.value === 'fast' ? '快速' : '普通'}${value === 'status' ? '' : global ? '（已保存为默认）' : '（当前会话）'}`,
            } });
          } catch (error) {
            if (error instanceof GatewayRefusal) throw new NativeCommandFailure(globalWritten
              ? '默认快速模式已保存，但当前会话的切换结果尚未确认。'
              : 'Hermes 拒绝切换快速模式，请检查当前模型是否支持及网关版本。', globalWritten ? 'unknown' : 'error');
            throw error;
          }
        } else if ((entry.name === 'status' || entry.name === 'version') && !catalog.native.has(entry.name)) {
          if (args) throw new NativeCommandFailure(`/${entry.name} 不接受参数。`);
          const data = await this.query({ type: 'topic_query', request_id: id, kind: entry.name,
            topic_id: topicId, profile_ref: ref, session_id: binding.sessionId });
          const output = data.kind === 'status' ? nativeStatusOutput(data.status)
            : data.kind === 'version' ? `Hermes ${data.version}` : undefined;
          if (output === undefined) throw new Error('Hermes 查询类型不匹配');
          receipt = result(id, 'ok', { native_result: { output } });
        } else {
          if (!this.nativeCommands) throw new NativeCommandFailure('请配置 Hermes 原生命令插件连接。');
          let storedSessionId: string | undefined;
          if (entry.name === 'handoff') {
            const snapshot = parseSessionSnapshot(await session.gateway.rpc('session.resume', {
              session_id: binding.sessionId, omit_messages: true,
            }));
            this.#checkSnapshot(session, snapshot);
            if (!text(snapshot.storedSessionId, 512)) throw new NativeCommandFailure('Hermes 未返回可验证的持久会话标识。');
            storedSessionId = snapshot.storedSessionId;
          }
          const request = { commandId: id, name: entry.name, binding, mutating: false };
          this.spool.beginNative(request);
          pending = request;
          dispatched = true;
          const native_result = await this.nativeCommands.execute(ref, binding.sessionId, id, command.body.command,
            this.#shutdown.signal, command.body.approval, undefined, storedSessionId);
          this.#validateNativeMutation(entry.name, native_result);
          receipt = result(id, 'ok', { native_result });
        }
      } catch (error) {
        receipt = result(id, error instanceof NativeCommandFailure ? error.status : dispatched ? 'unknown' : 'error', {
          error: error instanceof NativeCommandFailure ? boundedText(error.message, 1024)
            : error instanceof QueryUnavailable ? '当前 Hermes 连接未提供原生命令目录。' : 'Hermes 无法确认原生命令的结果。',
        });
      }
      if (this.#closed) return;
      if (pending) {
        if (receipt.status === 'unknown' && pending.history?.action.operation === 'compress') receipt = this.#unconfirmedCompression(id);
        await this.#finishNative(pending, receipt);
        if (pending.queueEdit) this.#drain(session);
        if (receipt.status === 'unknown') this.#watchNative(pending);
      } else {
        this.spool.finish(id, { ...receipt });
      }
      return;
    }
    if (command.kind === 'select_reasoning') {
      if (!this.spool.begin(id, digest)) return;
      try {
        const snapshot = parseSessionSnapshot(await session.gateway.rpc('session.resume', {
          session_id: binding.sessionId, omit_messages: true,
        }));
        this.#checkSnapshot(session, snapshot);
        let receipt = result(id, 'unknown', { error: 'Hermes 无法确认思考强度是否已切换。' });
        if (snapshot.running || snapshot.pending.length) {
          receipt = result(id, 'error', { error: '请等待当前回复完成后再切换思考强度。' });
        } else if (current() && session.gateway.connected) {
          const reply = await session.gateway.rpc('session.mutate', {
            session_id: binding.sessionId, request_id: id, operation: 'reasoning', payload: command.body,
            expected_revision: canonicalInteger(snapshot.revision),
            expected_generation: canonicalInteger(snapshot.executionGeneration),
          }, id);
          if (reply.session_id === binding.sessionId && reply.operation === 'reasoning' && reply.effort === command.body.effort) {
            if (reply.status === 'deferred') {
              receipt = result(id, 'unknown', { error: 'Hermes 已安排稍后切换思考强度。请在回复结束后重新确认档位。' });
            } else if (reply.status === undefined && isRevision(reply.revision) && isRevision(reply.execution_generation)) {
              receipt = result(id, 'ok');
            }
          }
        }
        this.spool.finish(id, { ...receipt });
      } catch (error) {
        if (error instanceof GatewayRefusal && (error.code === -32601 || error.reason === 'invalid_params')) {
          this.spool.finish(id, { ...result(id, 'error', { error: '当前 Hermes 网关版本不支持切换思考强度。' }) });
        } else {
          this.#failedWrite(id, error);
        }
      }
      return;
    }
    if (command.kind === 'model_options' || command.kind === 'select_model') {
      if (!this.spool.begin(id, digest)) return;
      try {
        let receipt: CommandResult;
        if (command.kind === 'select_model') {
          receipt = await this.#selectModel(command, session, current);
        } else {
          const catalog = modelCatalog(await session.gateway.rpc('model.options', { session_id: binding.sessionId }));
          receipt = result(id, 'ok', { model_result: { type: 'catalog', catalog } });
        }
        this.spool.finish(id, { ...receipt });
      } catch (error) {
        if (error instanceof GatewayRefusal && error.code === -32601) {
          this.spool.finish(id, { ...result(id, 'error', { error: '当前 Hermes 网关版本不支持选择模型' }) });
        } else {
          this.#failedWrite(id, error);
        }
      }
      return;
    }
    if (command.kind === 'interrupt') {
      const turn = this.spool.activeTurns(topicId).find((item) => item.submissionId === command.body.submission_id);
      if (!turn) {
        finish('error', { error: '此消息已结束执行' });
        return;
      }
      const raw = await session.gateway.rpc('session.resume', {
        session_id: binding.sessionId, omit_messages: true,
      });
      const snapshot = parseSessionSnapshot(raw);
      this.#checkSnapshot(session, snapshot);
      const pending = Array.isArray(raw.pending) ? raw.pending.map(object) : [];
      const receipt = snapshot.pending.find((item) => item.admissionId === turn.admissionId
        && item.submissionId === command.body.submission_id);
      const claim = pending.find((item) => item?.admission_id === turn.admissionId);
      if (claim?.steering !== false || !snapshot.running || receipt?.status !== 'started' || !receipt.executionGeneration
        || receipt.executionGeneration !== snapshot.executionGeneration
        || receipt.authorityEpoch !== session.gateway.identity.authorityEpoch) {
        await this.#scheduleReconcile(session, [turn], { snapshot });
        finish('error', { error: '此消息已结束执行' });
        return;
      }
      if (!current() || !session.gateway.connected || !this.spool.begin(id, digest)) return;
      try {
        await session.gateway.rpc('session.interrupt', {
          session_id: binding.sessionId, execution_generation: canonicalInteger(receipt.executionGeneration),
        }, id);
        this.spool.finish(id, { ...result(id, 'ok') });
      } catch (error) {
        this.#failedWrite(id, error);
      }
      return;
    }
    if (command.kind === 'respond') {
      const target = session.targets.get(command.body.control_id);
      if (!target) {
        finish('error', { control_status: 'closed', error: '此请求已过期或已回答。' });
        return;
      }
      let call: { method: string; params: JsonObject };
      try {
        call = target.type === 'prompt'
          ? encodeControlResponse(binding.sessionId, target.prompt,
            target.prompt.kind === 'clarify' && command.body.answer === '' ? '\u0000skipped' : command.body.answer)
          : { method: 'clarify.lock', params: {
            request_id: target.request.requestId, question_id: target.questionId, answer: command.body.answer || null,
          } };
      } catch {
        finish('error', { error: '无法为此请求提交该回答' });
        return;
      }
      if (!this.spool.begin(id, digest)) return;
      try {
        const reply = await session.gateway.rpc(call.method, call.params, id);
        const resolved = target.type === 'prompt'
          ? parseControlReceipt(reply, target.prompt.promptId) === 'resolved'
          : reply.status === 'ok';
        if (resolved) {
          this.spool.finish(id, { ...result(id, 'ok', { control_status: 'closed' }) });
          this.#closeControls(session, [command.body.control_id], 'closed', [id, 'respond']);
        } else if (target.type === 'prompt' || reply.status === 'expired') {
          this.spool.finish(id, { ...result(id, 'error', {
            control_status: 'closed', error: '此请求已过期或已回答。',
          }) });
        } else {
          this.spool.finish(id, { ...result(id, 'unknown', { error: 'Hermes 无法确认回答' }) });
        }
      } catch (error) {
        if (error instanceof GatewayRefusal && ['stale_generation', 'approval_not_pending'].includes(error.reason ?? '')) {
          this.spool.finish(id, { ...result(id, 'error', {
            control_status: 'closed', error: '此请求已过期或已回答。',
          }) });
        } else {
          this.#failedWrite(id, error);
        }
      }
      return;
    }

    const files: string[] = [];
    const images: { path: string; mime: string }[] = [];
    try {
      for (const [index, attachment] of (command.body.attachments ?? []).entries()) {
        const content_base64 = (await attachmentBytes(this.downloadAttachment, id, index + 1, attachment)).toString('base64');
        const name = attachmentFilename(attachment.name);
        if (attachment.mime.startsWith('image/')) {
          const image = await session.gateway.rpc('image.attach_bytes', { session_id: binding.sessionId, filename: name, content_base64 });
          if (image.attached !== true || !text(image.path, 4096) || image.mime !== attachment.mime) throw new Error('无法暂存图片');
          images.push({ path: image.path, mime: attachment.mime });
        } else {
          const file = await session.gateway.rpc('file.attach', { session_id: binding.sessionId, name,
            data_url: `data:${attachment.mime};base64,${content_base64}` });
          if (file.attached !== true || !text(file.ref_text, 4096) || !file.ref_text.startsWith('@file:')) throw new Error('无法暂存文件');
          files.push(file.ref_text);
        }
      }
    } catch {
      if (current()) finish('error', { error: 'Hermes 无法读取附件，请重新发送。' });
      return;
    }
    let snapshot: SessionSnapshot | undefined;
    if (command.body.steer_if_running === true && !command.body.attachments?.length) {
      snapshot = parseSessionSnapshot(await session.gateway.rpc('session.resume', {
        session_id: binding.sessionId, omit_messages: true,
      }));
      this.#checkSnapshot(session, snapshot);
    }
    if (!current() || !session.gateway.connected || !this.spool.begin(id, digest,
      snapshot?.running ? undefined : { topicId, submissionId: command.body.submission_id })) return;
    if (snapshot?.running) {
      try {
        const reply = await session.gateway.rpc('session.steer', {
          session_id: binding.sessionId, text: command.body.text, execution_generation: canonicalInteger(snapshot.executionGeneration),
        }, id);
        const matches = reply.text === command.body.text && isRevision(reply.execution_generation)
          && String(reply.execution_generation) === snapshot.executionGeneration && isRevision(reply.authority_epoch)
          && String(reply.authority_epoch) === snapshot.authorityEpoch;
        // 原生 rejected 也可能已送达，只有 delivered:false 能安全转为普通消息。
        if (!(matches && reply.status === 'rejected' && reply.delivered === false)) {
          const accepted = matches && reply.status === 'queued' && reply.delivered === undefined;
          this.spool.finish(id, { ...result(id, accepted ? 'ok' : 'unknown', {
            steering: true, ...(!accepted && { error: '无法确认消息是否送达，请先查看回复。' }),
          }) });
          return;
        }
      } catch (error) {
        if (!(knownRefusal(error) && (error.code === -32601
          || ['stale_generation', 'unsupported_control'].includes(error.reason ?? '')))) {
          this.#failedWrite(id, error, true);
          if (!knownRefusal(error)) session.gateway.close();
          return;
        }
      }
    }
    session.buffer = { frames: [], bytes: 0 };
    try {
      if (snapshot?.running) this.spool.addIntent(topicId, command.body.submission_id);
      const text = [command.body.text, files.join('\n')].filter((part) => part.trim()).join('\n\n') || '请查看上传的图片。';
      const prompt = `${text}\n\n${deliveryInstructions(binding.profileRef, binding.sessionId)}`;
      const receipt = parseAdmissionReceipt(await session.gateway.rpc('prompt.submit', {
        session_id: binding.sessionId, submission_id: command.body.submission_id,
        // Hermes 在入站阶段补入图片识别结果，随后设置的 api_text 会将它覆盖。
        ...(images.length ? { text: prompt, attachments: images } : { text: command.body.display ?? text, api_text: prompt }),
        ...(session.gateway.clarifyBatch ? { clarify_batch: true } : {}),
      }, id));
      if (receipt.kind === 'voice_stopped') {
        this.spool.finish(id, { ...result(id, 'error', { error: 'Hermes 已将此输入用作停止语音交互的指令' }) });
      } else {
        this.#checkReceipt(session, receipt);
        this.spool.finish(id, { ...result(id, 'ok', { admission_id: receipt.admissionId }) }, undefined, {
          topicId, admissionId: receipt.admissionId, submissionId: command.body.submission_id, text: '', status: 'queued',
        });
        // 先归并 RPC 等待期间收到的过程和回复，再用回执对账。
        this.#drain(session);
        this.#applyReceipt(session, receipt, command.body.submission_id);
      }
    } catch (error) {
      this.#failedWrite(id, error);
      if (!knownRefusal(error)) session.gateway.close();
    } finally {
      this.#drain(session);
    }
  }

  async #selectModel(command: Extract<Command, { kind: 'select_model' }>, session: Session, current: () => boolean): Promise<CommandResult> {
    const { command_id: id, body: { provider, model, confirm, global } } = command;
    const { binding, gateway } = session;
    const session_id = binding.sessionId;
    const defaults = this.#defaultModels;
    if (global && !defaults.available(binding.profileRef)) {
      return result(id, 'error', { error: '无法保存默认模型，请检查当前配置档案的 Hermes 控制台连接。' });
    }
    const catalog = modelCatalog(await gateway.rpc('model.options', { session_id }));
    if (!hasModel(catalog, { provider, model })) return result(id, 'error', { error: '此模型已不可用，请重新打开 /model。' });
    const pending = global ? defaults.takeConfirmation(command) : undefined;
    if (global && confirm && !pending) return result(id, 'error', { error: '模型确认已失效，请重新选择模型。' });
    if (pending?.step === 'default') {
      if (catalog.provider !== provider || catalog.model !== model) {
        return result(id, 'error', { error: '会话模型已变化，请重新选择要保存的默认模型。' });
      }
      if (!current() || !gateway.connected) return result(id, 'error', { error: '连接已中断，尚未保存默认模型。' });
      return defaults.save(command, true, true);
    }

    const snapshot = parseSessionSnapshot(await gateway.rpc('session.resume', { session_id, omit_messages: true }));
    this.#checkSnapshot(session, snapshot);
    if (snapshot.running || snapshot.pending.length) return result(id, 'error', { error: '请等待当前回复完成后再切换模型。' });
    if (!current() || !gateway.connected) return result(id, 'error', { error: '连接已中断，尚未切换模型。' });
    const nativeConfirm = pending?.step === 'session' ? pending.nativeToken : confirm;
    const reply = await gateway.rpc('session.mutate', {
      session_id, request_id: id, operation: 'model',
      payload: { provider, model, ...(nativeConfirm && { confirm: nativeConfirm }) },
      expected_revision: canonicalInteger(snapshot.revision), expected_generation: canonicalInteger(snapshot.executionGeneration),
    }, id);
    const unknown = result(id, 'unknown', { error: global ? '无法确认会话模型的切换结果，尚未保存默认模型。' : 'Hermes 无法确认模型选择' });
    if (reply.session_id !== session_id || reply.operation !== 'model') return unknown;
    if (reply.status === 'confirmation_required' && typeof reply.confirm === 'string' &&
      /^[a-f0-9]{64}$/.test(reply.confirm) && text(reply.confirm_message, 16 * 1024)) {
      if (nativeConfirm) return result(id, 'error', { error: 'Hermes 未接受会话模型确认，请重新选择模型。' });
      return global ? defaults.confirmation(command, { step: 'session', nativeToken: reply.confirm }, reply.confirm_message)
        : result(id, 'ok', { model_result: { type: 'confirmation', confirm: reply.confirm, message: reply.confirm_message } });
    }
    if (reply.status === 'deferred') return global
      ? result(id, 'error', { error: '当前会话模型切换已排队。请在切换生效后再保存默认模型。' })
      : result(id, 'ok', { model_result: { type: 'deferred', selection: { provider, model } } });
    if (!text(reply.model, 512) || !text(reply.provider, 256)) return unknown;
    if (!global) return result(id, 'ok', { model_result: { type: 'selected', selection: { provider: reply.provider, model: reply.model } } });
    if (reply.model !== model || reply.provider !== provider || reply.status !== undefined) return unknown;
    if (!current() || !gateway.connected) return result(id, 'error', { error: '当前会话模型已切换。连接已中断，尚未保存默认模型。' });
    return defaults.save(command, false, true);
  }

  #failedWrite(id: string, error: unknown, steering = false): void {
    const refused = knownRefusal(error);
    const reason = refused && error.reason && /^[a-z0-9_]{1,64}$/u.test(error.reason) ? error.reason : undefined;
    this.spool.finish(id, { ...result(id, refused ? 'error' : 'unknown', {
      ...(steering && { steering: true }),
      error: refused ? `Hermes 拒绝了请求${reason ? `（${reason}）` : ''}`
        : 'Hermes 无法确认执行结果',
    }) });
  }

  #validateNativeMutation(name: string, receipt: NativeCommandResult): void {
    if (receipt.session_id !== undefined || receipt.rewound_turns !== undefined || receipt.reset !== undefined
      || receipt.branch !== undefined || receipt.queue_replacement !== undefined || (receipt.title !== undefined && name !== 'title')) {
      throw new NativeCommandFailure('当前网关无法验证此原生命令返回的会话变更，执行结果尚未确认。', 'unknown');
    }
  }

  #unconfirmedCompression(id: string): CommandResult {
    return result(id, 'unknown', { stable_compression_route: true, error: '压缩结果尚未确认，可以继续发送消息。' });
  }

  async #executeHistory(owner: Gateway, binding: Binding, id: string, history: HistoryMutation) {
    if (history.action.operation !== 'compress') return executeHistoryMutation(owner, binding.sessionId, id, history);
    // Most owner RPCs are serialized per socket. A summary must not queue catalog, status, or other chats behind it.
    const gateway = await Gateway.connect(this.#gatewayConfig(binding.profileRef), () => {}, () => {});
    const close = () => gateway.close();
    this.#shutdown.signal.addEventListener('abort', close, { once: true });
    try {
      this.#shutdown.signal.throwIfAborted();
      if (gateway.identity.profileId !== binding.profileId || gateway.identity.instanceId !== owner.identity.instanceId
        || gateway.identity.authorityEpoch !== owner.identity.authorityEpoch) throw new Error('Hermes 会话服务已切换。');
      return await executeHistoryMutation(gateway, binding.sessionId, id, history);
    } finally {
      this.#shutdown.signal.removeEventListener('abort', close);
      close();
    }
  }

  async #finishNative(pending: NativePending, receipt: CommandResult): Promise<void> {
    const branch = receipt.native_result?.branch;
    const child = pending.history?.action.operation === 'branch' && receipt.status === 'ok' && branch
      ? { ...pending.binding, topicId: branch.topic_id, sessionId: branch.session_id } : undefined;
    const replacement = receipt.native_result?.queue_replacement;
    const earlier = replacement && this.spool.turn(pending.binding.topicId, replacement.admission_id);
    const recovered: ConnectorEvent[] = [];
    if (pending.queueEdit && earlier && !earlier.submissionId) {
      // The acknowledgement may be the first proof that a previously unassigned (even completed)
      // gateway turn belongs to this edit. Republish its existing message ID with the new association.
      const key = [pending.commandId, earlier.admissionId, 'replacement'];
      const linked = { ...earlier, submissionId: pending.commandId };
      const message = assistantMessage(linked, key);
      if (message) recovered.push(message);
      recovered.push({ type: 'submission', topic_id: linked.topicId, submission_id: pending.commandId, status: linked.status,
        event_id: stableId([linked.topicId, 'submission', ...key]) });
    }
    this.spool.finishNative(pending.commandId, { ...receipt }, undefined, child,
      recovered.map(frame => ({ id: frame.event_id, body: { ...frame } })));
    if (child) this.#bindings.set(child.topicId, child);
    if (pending.queueEdit && receipt.status === 'ok') {
      // An edited turn may already have finished while its acknowledgement was lost.
      const session = await this.#attach(pending.binding).catch(() => undefined);
      if (session && replacement) {
        this.#drain(session);
        try {
          const raw = await session.gateway.rpc('prompt.receipt', { session_id: pending.binding.sessionId,
            admission_id: replacement.admission_id, include_result: true });
          const row = parseAdmissionReceipt(raw);
          if (row.kind === 'admission' && row.admissionId === replacement.admission_id) {
            this.#checkReceipt(session, row);
            this.#applyReceipt(session, row, pending.commandId);
          }
        } catch { session.gateway.close(); }
      }
    }
    if (!pending.history || (receipt.status === 'unknown' && !receipt.stable_compression_route)) return;
    // The history fence paused projection while the owner committed. Reattach this topic only,
    // replaying from its last durable cursor, including frames received from other Hermes clients.
    this.#sessions.delete(pending.binding.topicId);
    await this.#attach(pending.binding).catch(() => {});
  }

  #watchNative(pending: NativePending): void {
    if ((!pending.history && !pending.queueEdit && (!this.nativeCommands || pending.mutating !== false))
      || this.#closed || this.#nativeWatchers.has(pending.commandId)) return;
    this.#nativeWatchers.add(pending.commandId);
    const native = this.nativeCommands;
    const exists = () => !this.#closed && this.spool.nativeRequests(pending.binding.topicId)
      .some(({ commandId }) => commandId === pending.commandId);
    void (async () => {
      let retryDelay = 1500;
      while (exists()) {
        await delay(retryDelay, undefined, { signal: this.#shutdown.signal });
        if (pending.history?.action.operation === 'compress') retryDelay = Math.min(retryDelay * 2, 60_000);
        if (!exists()) return;
        let receipt: CommandResult;
        try {
          if (pending.queueEdit) {
            const { gateway } = await this.#attach(pending.binding);
            if (gateway.identity.profileId !== pending.binding.profileId || !exists()) continue;
            receipt = result(pending.commandId, 'ok', { native_result: await replaceQueueEntry(gateway, pending.binding,
              pending.commandId, pending.queueEdit) });
          } else if (pending.history) {
            // Canonical mutations replay their durable receipt only for the original ID, payload and fences.
            const gateway = await (await this.#profile(pending.binding.profileRef)).gateway;
            if (gateway.identity.profileId !== pending.binding.profileId || !exists()) continue;
            receipt = result(pending.commandId, 'ok', await this.#executeHistory(gateway,
              pending.binding, pending.commandId, pending.history));
          } else {
            const native_result = await native!.result(pending.binding.profileRef, pending.binding.sessionId,
              pending.commandId, this.#shutdown.signal);
            this.#validateNativeMutation(pending.name, native_result);
            receipt = result(pending.commandId, 'ok', { native_result });
          }
        } catch (error) {
          if (!(error instanceof NativeCommandFailure) || error.status !== 'error') continue;
          receipt = result(pending.commandId, 'error', { error: error.message });
        }
        await this.#enqueue(pending.binding.topicId, async () => {
          if (exists()) await this.#finishNative(pending, receipt);
        });
        return;
      }
    })().catch(() => {}).finally(() => { this.#nativeWatchers.delete(pending.commandId); });
  }

  #currentSession(session: Session): boolean {
    const current = this.#bindings.get(session.binding.topicId);
    return !this.#closed && this.#sessions.get(session.binding.topicId) === session
      && current?.sessionId === session.binding.sessionId && current.profileRef === session.binding.profileRef
      && current.profileId === session.binding.profileId;
  }

  async #attach(binding: Binding): Promise<Session> {
    const current = this.#bindings.get(binding.topicId);
    if (this.#closed || current?.sessionId !== binding.sessionId || current.profileRef !== binding.profileRef
      || current.profileId !== binding.profileId) throw new GatewayRefusal(4001, 'session_identity_mismatch');
    const inflight = this.#attaching.get(binding.topicId);
    if (inflight) return inflight;
    const previous = this.#sessions.get(binding.topicId);
    if (previous?.gateway.connected) return previous;
    const attach = this.#resume(binding);
    this.#attaching.set(binding.topicId, attach);
    try {
      return await attach;
    } finally {
      if (this.#attaching.get(binding.topicId) === attach) this.#attaching.delete(binding.topicId);
    }
  }

  async #resume(binding: Binding): Promise<Session> {
    const { gateway: pending } = await this.#profile(binding.profileRef);
    const gateway = await pending;
    if (gateway.identity.profileId !== binding.profileId) throw new GatewayRefusal(4001, 'profile_mismatch');
    const session: Session = {
      binding, gateway, cursor: this.spool.cursor(binding.topicId), buffer: { frames: [], bytes: 0 },
      targets: new Map(), reasoning: new Map(), errors: new Map(), resuming: true,
    };
    this.#sessions.set(binding.topicId, session);
    try {
      // 先查询增量再恢复订阅，以便网关补发回放与订阅之间的事件。
      const replay = await gateway.rpc('session.events.since', {
        session_id: binding.sessionId,
        ...(session.cursor && { replay_epoch: session.cursor.epoch }),
        last_sequence: canonicalInteger(session.cursor?.sequence ?? '0'),
      });
      if (!Array.isArray(replay.events) || typeof replay.snapshot_required !== 'boolean') {
        throw new Error('Hermes 回放响应无效');
      }
      if (!this.#currentSession(session)) throw new GatewayRefusal(4001, 'session_identity_mismatch');
      if (!replay.snapshot_required) {
        for (const params of replay.events) this.#frame(session, { jsonrpc: '2.0', method: 'event', params });
      }
      const snapshot = parseSessionSnapshot(await gateway.rpc('session.resume', {
        session_id: binding.sessionId, omit_messages: true,
      }));
      if (!this.#currentSession(session)) throw new GatewayRefusal(4001, 'session_identity_mismatch');
      this.#checkSnapshot(session, snapshot);
      this.#restoreSnapshot(session, snapshot);
      session.resuming = false;
      await this.#enableReasoning(session);
      for (const turn of this.spool.activeTurns(binding.topicId)) {
        try {
          const receipt = await this.#receipt(session, turn.admissionId);
          this.#applyReceipt(session, receipt, turn.submissionId);
        } catch (error) {
          if (!knownRefusal(error)) throw error;
          if (turn.submissionId) {
            this.#setTurn(session, { ...turn, status: 'unknown' }, [turn.admissionId, 'missing'], false, undefined, 'Hermes 无法确认执行结果');
          }
        }
      }
      return session;
    } catch (error) {
      if (this.#sessions.get(binding.topicId) === session) this.#sessions.delete(binding.topicId);
      throw error;
    }
  }

  #checkSnapshot(session: Session, snapshot: SessionSnapshot): void {
    if (snapshot.sessionId !== session.binding.sessionId ||
      snapshot.authorityEpoch !== session.gateway.identity.authorityEpoch) {
      throw new GatewayRefusal(4001, 'session_identity_mismatch');
    }
  }

  async #enableReasoning({ binding, gateway }: Session): Promise<void> {
    try {
      const params = { session_id: binding.sessionId, key: 'show_reasoning' };
      const current = await gateway.rpc('config.get', params, undefined, queryTimeout);
      if (current.value === '0') await gateway.rpc('config.set', { ...params, value: 'on' }, undefined, queryTimeout);
    } catch {
      // 旧网关可能不支持此会话显示选项，仍可投影它发送的过程事件。
    }
  }

  #restoreSnapshot(session: Session, snapshot: SessionSnapshot): void {
    const later: JsonObject[] = [];
    for (const frame of session.buffer?.frames ?? []) {
      const event = parseCanonicalEvent(frame);
      if (event && event.type !== 'session.replay_gap' && event.replayEpoch === snapshot.replayEpoch &&
        BigInt(event.sequence) <= BigInt(snapshot.lastSequence)) {
        this.#frame(session, frame);
      } else {
        later.push(frame);
      }
    }
    this.#snapshot(session, snapshot);
    session.buffer = { frames: later, bytes: 0 };
    this.#drain(session);
  }

  #snapshot(session: Session, snapshot: SessionSnapshot): void {
    if (!this.#currentSession(session) || this.spool.nativePending(session.binding.topicId).length) return;
    const cursor = { epoch: snapshot.replayEpoch, sequence: snapshot.lastSequence };
    if (session.cursor && session.cursor.epoch !== cursor.epoch) session.reasoning.clear();
    const open = new Set<string>();
    const running = snapshot.pending.filter((receipt) => receipt.status === 'started');
    const submissionId = running.length === 1 && this.spool.hasIntent(session.binding.topicId, running[0].submissionId)
      ? running[0].submissionId : undefined;
    for (const prompt of snapshot.prompts) {
      open.add(this.#prompt(session, prompt, [snapshot.replayEpoch, snapshot.lastSequence, 'snapshot'], submissionId));
    }
    for (const request of snapshot.openRequests) {
      for (const id of this.#request(session, request, submissionId)) open.add(id);
    }
    const closed = this.spool.controls(session.binding.topicId)
      .filter((control) => !open.has(control.control_id)).map((control) => control.control_id);
    this.#closeControls(session, closed, 'unknown', [snapshot.replayEpoch, snapshot.lastSequence, 'snapshot']);
    for (const receipt of snapshot.pending) {
      if (this.spool.hasIntent(session.binding.topicId, receipt.submissionId)) {
        this.#checkReceipt(session, receipt);
        this.#applyReceipt(session, receipt, receipt.submissionId);
      }
    }
    if (!session.cursor || session.cursor.epoch !== cursor.epoch || BigInt(session.cursor.sequence) <= BigInt(cursor.sequence)) {
      const title = topicTitleEvent(session.binding, snapshot.title, [cursor.epoch, cursor.sequence]);
      // 仅有内存中的思考增量时，快照水位不能越过仍需回放的内容。
      this.spool.record(session.binding.topicId, title ? [title] : [], session.reasoning.size ? undefined : cursor);
      session.cursor = cursor;
    }
  }

  #checkReceipt(session: Session, receipt: CanonicalAdmission): void {
    if (receipt.profileId !== session.binding.profileId || receipt.sessionId !== session.binding.sessionId) {
      throw new Error('Hermes 受理记录的作用域不符');
    }
  }

  async #receipt(session: Session, admissionId: string): Promise<CanonicalAdmission> {
    const receipt = parseAdmissionReceipt(await session.gateway.rpc('prompt.receipt', {
      session_id: session.binding.sessionId, admission_id: admissionId, include_result: true,
    }));
    if (receipt.kind !== 'admission' || receipt.admissionId !== admissionId) throw new Error('Hermes 受理记录 ID 无效');
    this.#checkReceipt(session, receipt);
    return receipt;
  }

  #staleTurns(topicId: string, state: { running?: boolean; pending?: PendingAdmission[] }): Turn[] {
    if (state.pending === undefined && state.running !== false) return [];
    const pendingIds = state.pending ? new Set(state.pending.map((item) => item.admissionId)) : undefined;
    return this.spool.activeTurns(topicId).filter((turn) => {
      if (turn.status !== 'queued' && turn.status !== 'streaming') return false;
      if (pendingIds && !pendingIds.has(turn.admissionId)) return true;
      return state.running === false && turn.status === 'streaming';
    });
  }

  #scheduleReconcile(
    session: Session,
    turns: Turn[],
    options: { error?: string; explicitError?: boolean; idleHint?: boolean; snapshot?: SessionSnapshot } = {},
  ): Promise<void> {
    const topicId = session.binding.topicId;
    const ids = [...new Set(turns.map((turn) => turn.admissionId))];
    if (!ids.length) return Promise.resolve();
    const previous = this.#reconciling.get(topicId) ?? Promise.resolve();
    const task = previous.catch(() => {}).then(() => this.#reconcileTurns(session, ids, options));
    this.#reconciling.set(topicId, task);
    void task.finally(() => {
      if (this.#reconciling.get(topicId) === task) this.#reconciling.delete(topicId);
    }).catch(() => {});
    return task;
  }

  async #reconcileTurns(
    session: Session,
    admissionIds: string[],
    options: { error?: string; explicitError?: boolean; idleHint?: boolean; snapshot?: SessionSnapshot } = {},
  ): Promise<void> {
    const topicId = session.binding.topicId;
    if (!this.#currentSession(session) || !session.gateway.connected || this.spool.nativePending(topicId).length) return;
    let confirmedIdle: SessionSnapshot | undefined;
    for (const admissionId of admissionIds) {
      if (!this.#currentSession(session) || !session.gateway.connected || this.spool.nativePending(topicId).length) return;
      const turn = this.spool.turn(topicId, admissionId);
      if (!turn || (turn.status !== 'queued' && turn.status !== 'streaming')) continue;
      const observedError = options.error ?? session.errors.get(admissionId);
      try {
        const receipt = await this.#receipt(session, admissionId);
        if (!this.#currentSession(session) || this.spool.nativePending(topicId).length) return;
        const nextStatus = receiptStatus(receipt);
        if (nextStatus === 'final' || nextStatus === 'failed' || nextStatus === 'cancelled' || nextStatus === 'unknown') {
          this.#applyReceipt(session, receipt, turn.submissionId, observedError);
          continue;
        }
        // 回执仍显示执行中但会话已报告空闲或非可恢复错误时，向网关二次核对当前运行态。
        if (turn.status === 'streaming' && (options.explicitError || options.idleHint || options.snapshot?.running === false)) {
          if (!confirmedIdle) {
            const raw = await session.gateway.rpc('session.resume', {
              session_id: session.binding.sessionId, omit_messages: true,
            });
            const fresh = parseSessionSnapshot(raw);
            this.#checkSnapshot(session, fresh);
            confirmedIdle = fresh;
          }
          if (!this.#currentSession(session) || this.spool.nativePending(topicId).length) return;
          const stillPending = confirmedIdle.pending.some((item) => item.admissionId === admissionId);
          if (!confirmedIdle.running && !stillPending) {
            const latest = this.spool.turn(topicId, admissionId);
            if (!latest || latest.status !== 'streaming') continue;
            const status: Turn['status'] = options.explicitError || observedError ? 'failed' : 'unknown';
            const detail = observedError ?? (status === 'failed'
              ? 'Hermes 报告执行失败' : 'Hermes 会话已停止运行，未能确认此消息的执行结果。');
            const reasoning = session.reasoning.get(admissionId);
            session.reasoning.delete(admissionId);
            session.errors.delete(admissionId);
            this.#setTurn(session, {
              ...latest, status,
              process: reasoning ? addProcessText(latest.process, 'reasoning', redactProcessText(reasoning)) : latest.process,
            }, [admissionId, 'reconciled', status, confirmedIdle.replayEpoch, confirmedIdle.lastSequence],
            status === 'failed', undefined, detail);
          }
        }
      } catch (error) {
        if (!knownRefusal(error)) continue;
        const latest = this.spool.turn(topicId, admissionId);
        if (!latest || (latest.status !== 'queued' && latest.status !== 'streaming')) continue;
        const status: Turn['status'] = options.explicitError && observedError ? 'failed' : 'unknown';
        const detail = observedError ?? (status === 'failed' ? 'Hermes 报告执行失败' : 'Hermes 无法确认执行结果');
        session.errors.delete(admissionId);
        this.#setTurn(session, { ...latest, status }, [admissionId, 'missing'], status === 'failed', undefined, detail);
      }
    }
  }

  #applyReceipt(session: Session, receipt: CanonicalAdmission, submissionId: string | null, fallbackError?: string): void {
    const previous = this.spool.turn(session.binding.topicId, receipt.admissionId);
    const status = receiptStatus(receipt);
    const finalText = receipt.responseReused ? reusedReplyText(previous, receipt.finalText) : receipt.finalText;
    if (previous?.status === 'streaming' && status === 'queued') return;
    if (previous && ['final', 'failed', 'cancelled'].includes(previous.status) &&
      (previous.status !== status || previous.text || previous.attachments?.length || !finalText)) return;
    const text = finalText || previous?.text || '';
    if (previous?.status === status && previous.submissionId === submissionId && previous.text === text
      && status !== 'queued') return;
    const reasoning = session.reasoning.get(receipt.admissionId);
    const terminal = status === 'final' || status === 'cancelled' || status === 'failed';
    const capturedError = session.errors.get(receipt.admissionId);
    if (terminal) {
      session.reasoning.delete(receipt.admissionId);
      session.errors.delete(receipt.admissionId);
    }
    const turnError = status === 'failed'
      ? receipt.error ?? fallbackError ?? capturedError ?? (text ? undefined : 'Hermes 报告执行失败')
      : status === 'unknown'
        ? receipt.error ?? fallbackError ?? capturedError ?? 'Hermes 无法确认执行结果'
        : undefined;
    this.#setTurn(session, {
      topicId: session.binding.topicId, admissionId: receipt.admissionId, submissionId, text, status,
      replyMessageId: previous?.replyMessageId,
      replyStatus: previous?.replyStatus,
      process: terminal && reasoning ? addProcessText(previous?.process, 'reasoning', redactProcessText(reasoning)) : previous?.process,
    }, [receipt.admissionId, 'receipt', status, receipt.authorityEpoch, receipt.executionGeneration ?? ''],
    terminal, undefined, turnError);
  }

  #route(profileRef: string, frame: JsonObject, bytes: number): void {
    const profile = this.#profiles.get(profileRef);
    if (!profile || this.#closed) return;
    const sessionId = object(frame.params)?.session_id;
    const session = [...this.#sessions.values()].find(({ binding }) =>
      binding.profileRef === profileRef && binding.sessionId === sessionId);
    const buffer = session ? session.buffer : typeof sessionId === 'string' ? profile.creating : undefined;
    if (buffer) {
      if (buffer.frames.length >= 8_192 || buffer.bytes + bytes > 8 * 1024 * 1024) {
        throw new Error('Hermes 补发事件超出缓冲区容量');
      }
      buffer.bytes += bytes;
      buffer.frames.push(frame);
      return;
    }
    if (session) {
      this.#frame(session, frame);
    } else if (frame.method !== 'event' && typeof frame.id === 'string') {
      void profile.gateway.then((gateway) => this.#rejectRequest(gateway, frame.id as string)).catch(() => {});
    }
  }

  #rejectRequest(gateway: Gateway, id: string): Promise<void> {
    return gateway.send({ jsonrpc: '2.0', id, error: { code: -32601, message: '客户端不支持此请求' } });
  }

  #drain(session: Session): void {
    const frames = session.buffer?.frames ?? [];
    delete session.buffer;
    for (const frame of frames) this.#frame(session, frame);
  }

  #frame(session: Session, frame: JsonObject): void {
    if (!this.#currentSession(session) || this.spool.nativePending(session.binding.topicId).length) return;
    const { binding } = session;
    if (frame.method !== 'event') {
      const request = parseServerRequest(frame);
      if (request?.sessionId === binding.sessionId) {
        const running = this.spool.activeTurns(binding.topicId).filter((turn) => turn.status === 'streaming');
        this.#request(session, request, running.length === 1 ? running[0].submissionId : undefined);
      } else if (typeof frame.id === 'string') {
        void this.#rejectRequest(session.gateway, frame.id).catch(() => {});
      }
      return;
    }
    const event = parseCanonicalEvent(frame);
    if (!event || event.sessionId !== binding.sessionId) return;
    if (event.type === 'session.replay_gap') {
      session.gateway.close();
      return;
    }
    if (session.cursor?.epoch === event.replayEpoch && BigInt(event.sequence) <= BigInt(session.cursor.sequence)) return;
    const cursor = { epoch: event.replayEpoch, sequence: event.sequence };
    const key = [event.replayEpoch, event.sequence];
    if (session.cursor && session.cursor.epoch !== event.replayEpoch && !session.buffer) {
      session.gateway.close();
      return;
    }
    const sideAnswer = sideTaskCompletion(event);
    if (sideAnswer) {
      const id = stableId([binding.topicId, event.type, ...key]);
      const frame: Extract<ConnectorEvent, { type: 'message' }> = {
        type: 'message', event_id: id, topic_id: binding.topicId, message_id: id, text: sideAnswer, status: 'final',
      };
      this.spool.record(binding.topicId, [{ id, body: { ...frame } }], session.reasoning.size ? undefined : cursor);
      session.cursor = cursor;
      return;
    }
    const projection = normalizeCanonicalEvent(event);
    if (projection?.type === 'review.summary') {
      const summary = boundedText(redactProcessText(projection.text).trim(), MAX_MESSAGE_PROCESS_TEXT_BYTES);
      if (summary) {
        const id = stableId([binding.topicId, 'review-summary', ...key]);
        const frame: Extract<ConnectorEvent, { type: 'message' }> = {
          type: 'message', event_id: id, topic_id: binding.topicId, message_id: id, text: '', status: 'final',
          reply_status: { review_summary: summary },
        };
        this.spool.record(binding.topicId, [{ id, body: { ...frame } }], session.reasoning.size ? undefined : cursor);
        session.cursor = cursor;
        return;
      }
    }
    let title: ReturnType<typeof topicTitleEvent>;
    if (projection?.type === 'approval.request' || projection?.type === 'clarify.request') {
      this.#prompt(session, projection, key, event.admissionId ? this.spool.turn(binding.topicId, event.admissionId)?.submissionId : undefined);
    } else if (projection?.type === 'approval.settled' || projection?.type === 'clarify.settled') {
      this.#closeControls(session, [stableId([binding.topicId, 'prompt', projection.promptId, projection.executionGeneration])],
        'closed', key);
    } else if (projection?.type === 'request.cancel') {
      const ids = [...session.targets].filter(([, target]) => target.type === 'server'
        && target.request.requestId === projection.requestId).map(([id]) => id);
      this.#closeControls(session, ids, 'closed', key);
    } else if (projection?.type === 'session.info') {
      title = topicTitleEvent(binding, projection.title, key);
      for (const receipt of projection.pending ?? []) {
        if (this.spool.hasIntent(binding.topicId, receipt.submissionId)) {
          this.#checkReceipt(session, receipt);
          this.#applyReceipt(session, receipt, receipt.submissionId);
        }
      }
      if (!session.resuming) {
        const stale = this.#staleTurns(binding.topicId, projection);
        if (stale.length) void this.#scheduleReconcile(session, stale, { idleHint: projection.running === false });
      }
    } else if (projection?.type === 'error') {
      const target = projection.admissionId
        ? [this.spool.turn(binding.topicId, projection.admissionId)].filter((turn): turn is Turn => !!turn)
        : this.spool.activeTurns(binding.topicId).filter((turn) => turn.status === 'streaming' || turn.status === 'queued');
      if (projection.message) {
        for (const turn of target) session.errors.set(turn.admissionId, projection.message);
      }
      if (!session.resuming && projection.recoverable !== true && target.length) {
        void this.#scheduleReconcile(session, target, { error: projection.message, explicitError: true });
      }
    } else if (projection?.type === 'steering.applied') {
      const turn = this.spool.turn(binding.topicId, projection.admissionId);
      if (event.authorityEpoch === session.gateway.identity.authorityEpoch && turn?.status === 'streaming'
        && !this.#receiving.has(JSON.stringify([turn.topicId, turn.admissionId]))) {
        this.#splitReply(session, turn, key, cursor);
        session.cursor = cursor;
        return;
      }
    } else if (projection?.type === 'message.complete' && !projection.admissionId
      && !(projection.submissionId && this.spool.activeTurns(binding.topicId).some((turn) => turn.submissionId === projection.submissionId))) {
      const active = this.spool.activeTurns(binding.topicId).filter((turn) => turn.status === 'streaming' || turn.status === 'queued');
      if (projection.outcome === 'failed' && projection.error) {
        for (const turn of active) session.errors.set(turn.admissionId, projection.error);
      }
      if (!session.resuming && active.length) {
        void this.#scheduleReconcile(session, active, {
          error: projection.error, explicitError: projection.outcome === 'failed',
        });
      }
    } else if (projection && 'admissionId' in projection && (projection.admissionId
      || (projection.type === 'message.complete' && projection.submissionId))) {
      const matched = !projection.admissionId && projection.type === 'message.complete' && projection.submissionId
        ? this.spool.activeTurns(binding.topicId).find((turn) => turn.submissionId === projection.submissionId)
        : undefined;
      const admissionId = projection.admissionId ?? matched?.admissionId;
      if (admissionId) {
      const existing = this.spool.turn(binding.topicId, admissionId);
      const statusUpdate = projection.type === 'status.update' || projection.type === 'agent.step';
      const applied = existing?.replyStatus?.cursor;
      // 思考分块会延迟回放游标落盘，状态帧仍按已写入的序号去重。
      if (statusUpdate && applied?.epoch === cursor.epoch && BigInt(applied.sequence) >= BigInt(cursor.sequence)) {
        this.spool.record(binding.topicId, [], session.reasoning.size ? undefined : cursor);
        session.cursor = cursor;
        return;
      }
      if (projection.type === 'reasoning.delta' && existing?.submissionId
        && !['final', 'failed', 'cancelled'].includes(existing.status)) {
        // 保留完整思考块以隐藏跨增量的凭据，重连从上一条已持久化事件补拉。
        const value = (session.reasoning.get(admissionId) ?? '') + projection.text;
        session.reasoning.set(admissionId, boundedText(value, maxReasoningBytes));
        session.cursor = cursor;
        return;
      }
      const previousText = existing?.text ?? '';
      let text = previousText;
      let process = existing?.process;
      let replyStatus = statusUpdate ? { ...existing?.replyStatus, cursor } : existing?.replyStatus;
      let status: Turn['status'] = 'streaming';
      let publishMessage = false;
      let submissionId = existing?.submissionId ?? null;
      let turnError: string | undefined;
      if (projection.type !== 'message.start' && projection.type !== 'reasoning.delta' && !statusUpdate) {
        const reasoning = session.reasoning.get(admissionId);
        if (reasoning) {
          session.reasoning.delete(admissionId);
          process = addProcessText(process, 'reasoning', redactProcessText(reasoning));
          publishMessage = process !== existing?.process;
        }
      }
      if (projection.type === 'status.update') {
        const warning = boundedText(redactProcessText(projection.text).trim(), MAX_MESSAGE_PROCESS_TEXT_BYTES);
        if (warning && warning !== replyStatus?.warning) {
          replyStatus = { ...replyStatus, warning };
          publishMessage = true;
        }
      } else if (projection.type === 'agent.step') {
        const progress = `Hermes 正在回复… · 第 ${projection.iteration} 轮迭代`;
        if (progress !== replyStatus?.progress) {
          replyStatus = { ...replyStatus, progress };
          publishMessage = true;
        }
      } else if (projection.type === 'message.delta' && projection.text) {
        text = previousText + projection.text;
        publishMessage = true;
      } else if (projection.type === 'message.interim') {
        process = addProcessText(process, 'commentary', redactProcessText(projection.text));
        if (projection.alreadyStreamed) text = removeStreamedCommentary(text, projection.text);
        publishMessage = text !== previousText || process !== existing?.process;
      } else if (projection.type === 'reasoning.available') {
        process = addProcessText(process, 'reasoning', redactProcessText(projection.text));
        publishMessage = process !== existing?.process;
      } else if (projection.type === 'tool.start' || projection.type === 'tool.complete') {
        if (projection.type === 'tool.start' && text) {
          // 原版网关将已经流式发送的阶段说明放在工具启动前的文本增量里。
          process = addProcessText(process, 'commentary', redactProcessText(text));
          text = '';
        }
        process = updateProcessTool(process, projection.toolId, projection.name, projection.status);
        publishMessage = text !== previousText || process !== existing?.process;
      } else if (projection.type === 'message.complete') {
        const provided = projection.submissionId;
        if (!submissionId && provided && this.spool.hasIntent(binding.topicId, provided)) submissionId = provided;
        status = outcomeStatus(projection.outcome);
        // 已展示的内容可能位于插话前的气泡，避免把它复制到新气泡。
        text = projection.responseReused ? previousText || reusedReplyText(existing, projection.text) || ''
          : projection.text || previousText;
        if (!process?.some((step) => step.kind === 'reasoning')) {
          process = addProcessText(process, 'reasoning', projection.reasoning && redactProcessText(projection.reasoning));
        }
        const capturedError = session.errors.get(admissionId);
        if (status === 'final' || status === 'failed' || status === 'cancelled') session.errors.delete(admissionId);
        if (status === 'failed') {
          turnError = projection.error ?? capturedError ?? (text ? undefined : 'Hermes 报告执行失败');
        } else if (status === 'unknown') {
          turnError = projection.error ?? capturedError ?? 'Hermes 无法确认执行结果';
        }
        publishMessage = true;
      }
      // 已结束的回复保留已确认的终态。
      if (projection.type !== 'reasoning.delta' && (!existing || !['final', 'failed', 'cancelled'].includes(existing.status))) {
        this.#setTurn(session, { topicId: binding.topicId, admissionId, submissionId, text, status, process, replyStatus,
          replyMessageId: existing?.replyMessageId },
          key, publishMessage, cursor, turnError);
        session.cursor = cursor;
        return;
      }
      }
    }
    this.spool.record(binding.topicId, title ? [title] : [], session.reasoning.size ? undefined : cursor);
    session.cursor = cursor;
  }

  #splitReply(session: Session, turn: Turn, key: string[], cursor: Cursor): void {
    const buffered = session.reasoning.get(turn.admissionId);
    const process = buffered ? addProcessText(turn.process, 'reasoning', redactProcessText(buffered)) : turn.process;
    const closed = assistantMessage({ ...turn, process, status: 'final' }, key);
    session.reasoning.delete(turn.admissionId);
    // 只结束旧气泡，Hermes 的受理记录保持运行。新气泡在下一条可显示的事件到达时写入。
    this.spool.record(turn.topicId, closed ? [{ id: closed.event_id, body: { ...closed } }] : [],
      session.reasoning.size ? undefined : cursor, {
        ...turn, replyMessageId: stableId([turn.topicId, 'message', turn.admissionId, 'steer', ...key]),
        text: '', process: undefined, attachments: undefined,
        replyStatus: turn.replyStatus?.cursor ? { cursor: turn.replyStatus.cursor } : undefined,
      });
  }

  #setTurn(session: Session, turn: Turn, key: string[], publishMessage = false, cursor?: Cursor, error?: string): void {
    const receivingKey = JSON.stringify([turn.topicId, turn.admissionId]);
    if (this.#receiving.has(receivingKey)) return;
    if (turn.status === 'final' && this.receiveAttachments && hasReceivedAttachments(turn.text)) {
      this.#receiving.add(receivingKey);
      // 先保留原文及未终结状态；传输中断后可按持久化回执重试。
      this.#recordTurn(session, { ...turn, status: 'streaming' }, [...key, 'attachments-pending'], false, cursor);
      void this.receiveAttachments(session.binding.profileRef, turn.topicId, turn.admissionId, turn.text).then((received) => {
        if (!this.#closed) this.#recordTurn(session, { ...turn, ...received }, key, true);
      }).catch(() => {
        if (this.#currentSession(session)) session.gateway.close();
      }).finally(() => { this.#receiving.delete(receivingKey); });
      return;
    }
    this.#recordTurn(session, turn, key, publishMessage, cursor, error);
  }

  #recordTurn(session: Session, turn: Turn, key: string[], publishMessage = false, cursor?: Cursor, error?: string): void {
    if (!this.#currentSession(session) || this.spool.nativePending(session.binding.topicId).length) return;
    const topicId = session.binding.topicId;
    const eventId = (kind: string) => stableId([topicId, kind, ...key]);
    const frames: ConnectorEvent[] = [];
    const text = turn.text.trim() ? boundedText(turn.text, 256 * 1024) : '';
    const message = publishMessage ? assistantMessage({ ...turn, text }, key) : undefined;
    if (message) frames.push(message);
    if (turn.submissionId) {
      const detail = error && (turn.status === 'failed' || turn.status === 'unknown')
        ? boundedText(redactProcessText(error).trim(), 1024).trim() : undefined;
      frames.push({
        type: 'submission', event_id: eventId(`submission-${turn.admissionId}`), topic_id: topicId,
        submission_id: turn.submissionId, status: turn.status,
        ...(detail ? { error: detail } : {}),
      });
    }
    this.spool.record(topicId, frames.map((body) => ({ id: body.event_id, body: { ...body } })),
      session.reasoning.size ? undefined : cursor, { ...turn, text });
  }

  #prompt(session: Session, prompt: CanonicalPrompt, key: string[], submissionId?: string | null): string {
    const topicId = session.binding.topicId;
    const id = stableId([topicId, 'prompt', prompt.promptId, prompt.executionGeneration]);
    const visible = boundedText(prompt.prompt, 64 * 1024);
    const choices = prompt.choices.filter((choice) => text(choice, prompt.kind === 'clarify' ? MAX_CLARIFY_CHOICE_BYTES : 1024));
    const safeChoices = prompt.kind === 'approval' && visible !== prompt.prompt
      ? choices.filter((choice) => choice === 'deny')
      : choices;
    session.targets.set(id, { type: 'prompt', prompt: { ...prompt, choices: safeChoices.slice(0, 30) } });
    this.#saveControl(session, {
      control_id: id, kind: prompt.kind, prompt: visible,
      ...(prompt.approval && visible.trim() && visible === prompt.prompt ? { approval: prompt.approval } : {}),
      choices: safeChoices, status: 'pending',
      ...(prompt.kind === 'clarify' && prompt.multiSelect ? { multi_select: true } : {}),
      ...(submissionId ? { submission_id: submissionId } : {}),
    }, key);
    return id;
  }

  #request(session: Session, request: ServerRequest, submissionId?: string | null): string[] {
    const topicId = session.binding.topicId;
    const open: string[] = [];
    for (const question of request.questions) {
      const id = stableId([topicId, 'server-request', request.requestId, question.questionId]);
      if (request.answeredQuestionIds.includes(question.questionId)) {
        this.#closeControls(session, [id], 'closed', [request.requestId, 'locked']);
      } else {
        session.targets.set(id, { type: 'server', request, questionId: question.questionId });
        this.#saveControl(session, {
          control_id: id, kind: 'clarify', prompt: question.prompt,
          choices: question.choices, status: 'pending',
          ...(question.multiSelect ? { multi_select: true } : {}),
          ...(submissionId ? { submission_id: submissionId } : {}),
        }, [request.requestId, 'open']);
        open.push(id);
      }
    }
    return open;
  }

  #saveControl(session: Session, control: Control, key: string[]): void {
    if (!this.#currentSession(session) || this.spool.nativePending(session.binding.topicId).length) return;
    const topicId = session.binding.topicId;
    const clean = {
      ...control,
      // 回放可能复用同一个事件 ID，默认提示保持字节一致，由客户端翻译。
      prompt: boundedText(control.prompt, 64 * 1024).trim() || 'Hermes requires an answer',
      choices: [...new Set(control.choices.filter((choice) => text(choice, control.kind === 'clarify' ? MAX_CLARIFY_CHOICE_BYTES : 1024)))].slice(0, 30),
    };
    const id = stableId([topicId, 'control', control.control_id, ...key, clean.submission_id ?? '', String(clean.multi_select ?? false),
      ...(clean.approval ? [JSON.stringify(clean.approval)] : [])]);
    this.spool.record(topicId, [{ id, body: { ...clean, type: 'control', event_id: id, topic_id: topicId } }],
      undefined, undefined, [clean]);
  }

  #closeControls(session: Session, ids: string[], status: 'closed' | 'unknown', key: string[]): void {
    const topicId = session.binding.topicId;
    for (const id of ids) session.targets.delete(id);
    for (const control of this.spool.controls(topicId)) {
      if (ids.includes(control.control_id)) this.#saveControl(session, { ...control, status }, key);
    }
  }
}
