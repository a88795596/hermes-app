import { randomUUID } from 'node:crypto';
import { object, type JsonObject } from './gateway.js';
import { NativeCommandFailure } from './native-commands.js';
import { text, uuid } from './wire.js';

type Request = (method: 'GET' | 'POST', path: string) => Promise<JsonObject>;
export type HostUpdate = (profile: string, profileId: string, session: string, args: string) => Promise<string>;
const actionId = /^[a-f0-9]{32}$/u;

function fail(message: string): never { throw new NativeCommandFailure(message); }

export function createDashboardUpdate(request: Request): HostUpdate {
  const pending = new Map<string, { token: string; target: string; expires: number }>();
  return async (profile, profileId, session, args) => {
    // The dashboard may be independently configured from the attached gateway.
    const { profiles } = await request('GET', '/profiles');
    if (!Array.isArray(profiles) || !profiles.some(value => {
      const row = object(value);
      return row?.name === profile && row.path === profileId;
    })) fail('此控制台与当前所连接的 Hermes 档案不匹配。');

    const [verb = '', arg, extra] = args.split(/\s+/u);
    if (verb === 'status' && !extra && (!arg || actionId.test(arg))) {
      const state = await request('GET', '/actions/hermes-update/status?lines=1');
      if (state.name !== 'hermes-update' || typeof state.running !== 'boolean') fail('Hermes 升级状态回执无效。');
      if (!arg && state.running) return '主机正在升级。';
      const receipt = object(state.receipt);
      if (!receipt || (arg && receipt.action_id !== arg)) return arg
        ? 'Hermes 尚未提供此编号的完成回执。' : '当前没有已记录的升级结果。';
      const label = arg ? '此次升级' : `最近一条升级记录${text(receipt.finished_at, 128) ? '（' + receipt.finished_at + '）' : ''}`;
      if (receipt.outcome === 'partial') return label + '部分完成。请在 Hermes 控制台查看待处理步骤。';
      if (receipt.outcome === 'failed' || receipt.outcome === 'refused') return label + '失败或被拒绝，请查看 Hermes 控制台。';
      if (receipt.outcome !== 'success') return 'Hermes 尚未确认升级结果。';
      const followups = (Array.isArray(receipt.followups) && receipt.followups.length) || receipt.user_action;
      return `${label}已完成${text(receipt.post_version, 128) ? '，版本 ' + receipt.post_version : ''}。${followups ? '请在 Hermes 控制台查看待处理步骤。' : ''}`;
    }
    const confirm = verb === 'confirm' && arg && uuid(arg) && !extra;
    if (!confirm && (arg || !['', 'check', '--check', 'apply'].includes(verb))) {
      fail('用法：/update check、/update apply 或 /update status [升级编号]。');
    }
    const owner = (await request('GET', '/profiles/active')).current;
    if (!text(owner, 128) || owner === 'custom') fail('无法确认此控制台的主档案身份。');
    if ((verb === 'apply' || confirm) && owner !== profile) {
      fail('升级会影响主机上的所有档案，请在控制台所属档案的会话中操作。');
    }
    const key = JSON.stringify([profileId, session]);
    for (const [id, entry] of pending) if (entry.expires <= Date.now()) pending.delete(id);
    const approval = pending.get(key);
    if (confirm) {
      if (approval?.token !== arg) fail('此升级确认已失效，请重新输入 /update apply。');
      pending.delete(key); // Consume before any further await, including a refused attempt.
    }

    // The dashboard update is host-wide; use the same unscoped install/channel for check and apply.
    const info = await request('GET', '/hermes/update/check?force=true');
    if (typeof info.can_apply !== 'boolean' || typeof info.update_available !== 'boolean'
      || !text(info.install_method, 64) || !text(info.current_version, 128)) fail('Hermes 升级检查回执无效。');
    const summary = `当前主机版本 ${info.current_version}（${info.install_method}）。`;
    if (!info.can_apply || info.install_method !== 'git') {
      const message = summary + '此安装方式由主机管理，请使用主机的升级方式。';
      if (verb === 'apply' || confirm) fail(message);
      return message;
    }
    if (!info.update_available) {
      if (info.behind === null || info.behind === undefined) fail(summary + '未能确认可用更新。');
      return summary + (info.held ? '当前版本已按主机通道策略保留。' : '当前没有可用更新。');
    }
    const target = JSON.stringify([info.current_version, info.source_version, info.channel, info.branch, info.behind,
      info.rollback_to, object(Array.isArray(info.commits) ? info.commits[0] : undefined)?.sha]);
    const change = text(info.rollback_to, 128) ? `升级将回退到 ${info.rollback_to}。`
      : text(info.source_version, 128) ? `可更新至 ${info.source_version}。` : '有可用更新。';
    if (verb === 'apply') {
      const token = randomUUID();
      if (pending.size >= 128) pending.delete(pending.keys().next().value!);
      pending.set(key, { token, target, expires: Date.now() + 120_000 });
      return `${summary}${change}升级影响该主机上的所有档案，网关可能短暂重启。两分钟内输入 /update confirm ${token} 确认。`;
    }
    if (!confirm) return summary + change + (profile === owner ? '输入 /update apply 准备升级。' : '请在控制台所属档案的会话中升级。');
    if (approval?.target !== target) fail('主机升级目标已变化，请重新输入 /update apply。');
    let result: JsonObject;
    try { result = await request('POST', '/hermes/update'); }
    catch (error) {
      if (error instanceof NativeCommandFailure) throw error;
      throw new NativeCommandFailure('Hermes 未确认是否已开始升级。用 /update status 查看主机活动，并在控制台核对本次请求的时间。', 'unknown');
    }
    if (result.ok === false) fail('Hermes 控制台拒绝执行此主机升级，请重新检查安装方式。');
    if (result.ok !== true || result.name !== 'hermes-update' || typeof result.action_id !== 'string' || !actionId.test(result.action_id)) {
      throw new NativeCommandFailure('Hermes 未提供有效的升级编号，请用 /update status 查看。', 'unknown');
    }
    return `${result.already_running === true ? '主机已有升级正在执行' : '主机已启动升级'}。输入 /update status ${result.action_id} 查询结果。`;
  };
}
