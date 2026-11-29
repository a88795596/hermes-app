import { randomBytes } from 'node:crypto';
import type { Command, CommandResult, ModelCatalog, ModelSelection } from '@hermes-mobile/protocol';
import { object, string } from './gateway.js';
import type { createDashboardManagement } from './management.js';
import { boundedText, result, text } from './wire.js';

export function modelCatalog(data: unknown, selected?: ModelSelection): ModelCatalog {
  const source = object(data);
  if (!Array.isArray(source?.providers)) throw new Error('Hermes 模型目录无效');
  const providers: ModelCatalog['providers'] = [];
  const seen = new Set<string>();
  let current = '';
  for (const value of source.providers) {
    const row = object(value);
    if (!row || !text(row.slug, 256) || !text(row.name, 256) || seen.has(row.slug) || row.authenticated === false) continue;
    const unavailable = new Set(Array.isArray(row.unavailable_models) ? row.unavailable_models : []);
    const models = Array.isArray(row.models) ? [...new Set(row.models.filter(
      (id): id is string => text(id, 512) && !unavailable.has(id),
    ))] : [];
    providers.push({ id: row.slug, name: row.name, models });
    if (row.slug === source.provider || row.name === source.provider ||
      (Array.isArray(row.aliases) && row.aliases.includes(source.provider))) current = row.slug;
    else if (row.is_current === true && !current) current = row.slug;
    seen.add(row.slug);
  }
  const catalog: ModelCatalog = {
    provider: current,
    model: text(source.model, 512, true) ? source.model : '',
    ...selected,
    providers,
  };
  // shortcut: 模型目录使用单个转发帧，超出容量时改为分页传输。
  if (Buffer.byteLength(JSON.stringify(catalog)) > 768 * 1024) throw new Error('Hermes 模型目录超出大小限制');
  return catalog;
}

export function hasModel(catalog: ModelCatalog, { provider, model }: ModelSelection): boolean {
  return catalog.providers.some((row) => row.id === provider && row.models.includes(model));
}

type ModelCommand = Extract<Command, { kind: 'select_model' }>;
type ModelConfirmation = { step: 'session'; nativeToken: string } | { step: 'default' };

function selectionKey(command: ModelCommand): string {
  return JSON.stringify([command.topic_id, command.profile_ref, command.session_id, command.body.provider, command.body.model]);
}

export class DefaultModelSettings {
  readonly #confirmations = new Map<string, { selection: string; expires: number; next: ModelConfirmation }>();

  constructor(readonly manage?: ReturnType<typeof createDashboardManagement>) {}

  available(profile: string): boolean {
    return !!this.manage && !['all', 'current'].includes(profile);
  }

  confirmation(command: ModelCommand, next: ModelConfirmation, message: string): CommandResult {
    const token = randomBytes(32).toString('hex');
    if (this.#confirmations.size >= 64) this.#confirmations.delete(this.#confirmations.keys().next().value!);
    this.#confirmations.set(token, { selection: selectionKey(command), expires: Date.now() + 5 * 60_000, next });
    return result(command.command_id, 'ok', { model_result: { type: 'confirmation', confirm: token, message } });
  }

  takeConfirmation(command: ModelCommand): ModelConfirmation | undefined {
    const token = command.body.confirm;
    const pending = token && this.#confirmations.get(token);
    if (!token || !pending || pending.selection !== selectionKey(command)) return;
    this.#confirmations.delete(token);
    if (pending.expires > Date.now()) return pending.next;
  }

  async save(command: ModelCommand, confirmed: boolean, sessionSelected = false): Promise<CommandResult> {
    const { command_id, profile_ref, body: { provider, model } } = command;
    const prefix = sessionSelected ? '当前会话模型已切换。' : '';
    const unknown = result(command_id, 'unknown', { error: prefix + 'Hermes 无法确认默认模型是否已保存。' });
    if (!this.manage || !this.available(profile_ref)) {
      return result(command_id, 'error', { error: '无法保存默认模型，请检查当前配置档案的 Hermes 控制台连接。' });
    }
    try {
      const response = await this.manage({ type: 'management_request', request_id: command_id, profile_ref,
        operation: 'model.set', input: { scope: 'main', provider, model, ...(confirmed && { confirm_expensive_model: true }) } });
      if (!response.ok) return result(command_id, response.status >= 500 ? 'unknown' : 'error', {
        error: boundedText(prefix + '保存默认模型时，' + response.message, 1024),
      });
      const data = object(response.data);
      if (data?.confirm_required === true) {
        if (confirmed) return result(command_id, 'error', { error: prefix + 'Hermes 未接受默认模型确认，请重新选择模型。' });
        return this.confirmation(command, { step: 'default' },
          prefix + (string(data.confirm_message) ?? 'Hermes 要求确认保存此默认模型，是否继续？'));
      }
      if (data?.ok !== true) return unknown;
      return result(command_id, 'ok', { model_result: { type: 'selected', selection: { provider, model }, global: true } });
    } catch {
      return unknown;
    }
  }
}
