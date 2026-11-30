import { randomUUID } from 'node:crypto';
import type { AgentUpdatePreview, AgentUpdateStarted, AgentUpdateStatus, AgentVersionInfo } from '@hermes-mobile/protocol';
import { object, type JsonObject } from './gateway.js';
import { NativeCommandFailure } from './native-commands.js';
import { text, uuid } from './wire.js';

type Request = (method: 'GET' | 'POST', path: string, timeoutMs?: number) => Promise<JsonObject>;
export type HostUpdate = (profile: string, profileId: string, session: string, args: string) => Promise<string>;
const actionId = /^[a-f0-9]{32}$/u;

function fail(message: string): never { throw new NativeCommandFailure(message); }

function describe(version: AgentVersionInfo) {
  const summary = `当前主机版本 ${version.current_version}（${version.install_method}）。`;
  switch (version.availability) {
    case 'external': return summary + '此安装方式由主机管理，请使用主机的升级方式。';
    case 'current': return summary + '当前没有可用更新。';
    case 'held': return summary + '当前版本已按主机通道策略保留。';
    case 'unknown': return summary + '未能确认可用更新。';
    case 'available': return summary + (version.rollback ? `升级将回退到 ${version.target_version}。`
      : version.target_version ? `可更新至 ${version.target_version}。` : '有可用更新。');
  }
}

// GitHub's public latest-release page resolves the official stable tag independently of the API quota.
function publishedStableVersion(fetchRelease: typeof fetch) {
  const releases = 'https://github.com/NousResearch/hermes-agent/releases';
  let cached: Promise<string | undefined> | undefined;
  let expires = 0;
  return () => {
    if (cached && Date.now() < expires) return cached;
    expires = Date.now() + 60_000;
    cached = fetchRelease(`${releases}/latest`, { method: 'HEAD', redirect: 'manual', signal: AbortSignal.timeout(3500) })
      .then(response => {
        const location = response.headers.get('location');
        if (!location || ![301, 302, 303, 307, 308].includes(response.status)) return;
        const target = new URL(location, `${releases}/latest`).href;
        const prefix = `${releases}/tag/v`;
        const tag = target.slice(prefix.length);
        if (!target.startsWith(prefix) || !/^\d{1,10}\.\d{1,10}\.\d{1,10}$/u.test(tag)) return;
        expires = Date.now() + 10 * 60_000;
        return tag;
      }).catch(() => undefined);
    return cached;
  };
}

export function createDashboardUpdate(request: Request, fetchRelease: typeof fetch = fetch) {
  const pending = new Map<string, { token: string; target: string; expires: number }>();
  const publishedVersion = publishedStableVersion(fetchRelease);
  let lastAvailable: AgentVersionInfo | undefined;
  let refreshingVersion: Promise<AgentVersionInfo> | undefined;
  let retryUnknownAfter = 0;

  async function inspect(force: boolean, timeoutMs?: number) {
    // Check and apply must use the same host-wide installation and channel.
    const [info, { current: owner }] = await Promise.all([
      request('GET', '/hermes/update/check' + (force ? '?force=true' : ''), timeoutMs), request('GET', '/profiles/active', timeoutMs),
    ]);
    if (typeof info.can_apply !== 'boolean' || typeof info.update_available !== 'boolean'
      || !text(info.install_method, 64) || !text(info.current_version, 128)) fail('Hermes 升级检查回执无效。');
    const rollback = text(info.rollback_to, 128) ? info.rollback_to : undefined;
    const version: AgentVersionInfo = {
      current_version: info.current_version, install_method: info.install_method,
      ...(text(owner, 128) && owner !== 'custom' && { owner_profile: owner }),
      availability: !info.can_apply || info.install_method !== 'git' ? 'external' : info.update_available ? 'available'
        : info.behind == null ? 'unknown' : info.held ? 'held' : 'current',
      ...(rollback ? { target_version: rollback, rollback: true }
        : text(info.source_version, 128) && { target_version: info.source_version }),
    };
    const target = JSON.stringify([info.current_version, info.source_version, info.channel, info.branch, info.behind,
      info.rollback_to, object(Array.isArray(info.commits) ? info.commits[0] : undefined)?.sha]);
    if (version.availability !== 'unknown') {
      lastAvailable = version.availability === 'available' && !version.rollback && version.target_version ? version : undefined;
    } else if (lastAvailable?.current_version !== version.current_version || lastAvailable.owner_profile !== version.owner_profile) {
      lastAvailable = undefined;
    }
    return { version, target };
  }

  async function withPublishedVersion(info: AgentVersionInfo): Promise<AgentVersionInfo> {
    const published = await publishedVersion();
    if (published) return { ...info, published_stable_version: published };
    if (lastAvailable?.current_version === info.current_version
      && lastAvailable.owner_profile === info.owner_profile && lastAvailable.target_version) {
      return { ...info, last_known_available_version: lastAvailable.target_version };
    }
    return info;
  }

  async function version(refresh = false): Promise<AgentVersionInfo> {
    try {
      let info = (await inspect(false, 8000)).version;
      // Hermes caches failed source checks for an hour. Share a fresh check across profiles.
      const retry = info.availability === 'unknown' && (refreshingVersion !== undefined || Date.now() >= retryUnknownAfter);
      if (info.install_method === 'git' && info.availability !== 'external' && (refresh || retry)) {
        refreshingVersion ??= inspect(true, 14_000).then(result => result.version).finally(() => {
          refreshingVersion = undefined;
          retryUnknownAfter = Date.now() + 60_000;
        });
        try { info = await refreshingVersion; }
        catch {
          info = { current_version: info.current_version, owner_profile: info.owner_profile,
            install_method: info.install_method, availability: 'unknown' };
        }
      }
      if (info.install_method === 'git' && info.availability !== 'external') info = { ...info, refresh_supported: true };
      return info.availability === 'unknown' ? withPublishedVersion(info) : info;
    } catch {
      // Older dashboards may serve the running version without the update API.
      const health = await request('GET', '/health');
      const current = text(health.displayVersion, 128) ? health.displayVersion : health.version;
      if (health.ok !== true || !text(current, 128)) fail('无法读取 Hermes Agent 版本。');
      return withPublishedVersion({ current_version: current, availability: 'unknown' });
    }
  }

  function requireOwner(info: AgentVersionInfo, profile: string) {
    if (!info.owner_profile) fail('无法确认此控制台的主档案身份。');
    if (info.owner_profile !== profile) fail('升级会影响主机上的所有档案，请使用控制台所属档案升级。');
  }

  async function preview(profile: string, scope: string, arm: boolean): Promise<AgentUpdatePreview> {
    const { version, target } = await inspect(true);
    const message = describe(version);
    if (arm) requireOwner(version, profile);
    if (version.availability === 'unknown' || (arm && version.availability === 'external')) fail(message);
    if (!arm || version.availability !== 'available') return { version, message };
    const now = Date.now();
    for (const [key, entry] of pending) if (entry.expires <= now) pending.delete(key);
    if (pending.size >= 128) pending.delete(pending.keys().next().value!);
    const token = randomUUID();
    pending.set(scope, { token, target, expires: now + 120_000 });
    return { version, confirm: token, message: message + '升级影响该主机上的所有档案，网关可能短暂重启。' };
  }

  async function apply(profile: string, scope: string, token: string): Promise<AgentUpdateStarted> {
    const approval = pending.get(scope);
    if (approval?.token !== token || approval.expires <= Date.now()) fail('此升级确认已失效，请重新检查更新。');
    pending.delete(scope); // Consume before the next await, including a refused attempt.
    const { version, target } = await inspect(true);
    requireOwner(version, profile);
    if (version.availability !== 'available') fail(describe(version));
    if (approval.target !== target) fail('主机升级目标已变化，请重新检查更新。');
    let result: JsonObject;
    try { result = await request('POST', '/hermes/update'); }
    catch (error) {
      if (error instanceof NativeCommandFailure) throw error;
      throw new NativeCommandFailure('Hermes 未确认是否已开始升级，请查看主机升级状态。', 'unknown');
    }
    if (result.ok === false) fail('Hermes 控制台拒绝执行此主机升级，请重新检查安装方式。');
    if (result.ok !== true || result.name !== 'hermes-update' || typeof result.action_id !== 'string' || !actionId.test(result.action_id)) {
      throw new NativeCommandFailure('Hermes 未提供有效的升级编号，请查看主机升级状态。', 'unknown');
    }
    return { action_id: result.action_id, already_running: result.already_running === true };
  }

  async function status(id?: string, includeHostHistory = false): Promise<AgentUpdateStatus> {
    if (id !== undefined && !actionId.test(id)) fail('Hermes 升级编号无效。');
    const state = await request('GET', '/actions/hermes-update/status?lines=1');
    if (state.name !== 'hermes-update' || typeof state.running !== 'boolean') fail('Hermes 升级状态回执无效。');
    const receipt = object(state.receipt);
    if (state.running && (!id || receipt?.action_id !== id)) return {
      state: 'running', message: id ? '主机正在升级，Hermes 尚未提供此编号的完成回执。' : '主机正在升级。',
    };
    // The root-wide latest receipt can belong to a plugin check or a manual CLI run.
    const dashboardReceipt = typeof receipt?.action_id === 'string' && actionId.test(receipt.action_id);
    if (!receipt || (!dashboardReceipt && !includeHostHistory) || (id && receipt.action_id !== id)) return id
      ? { state: 'unknown', message: 'Hermes 尚未提供此编号的完成回执。' }
      : { state: 'idle', message: '当前没有已记录的升级结果。' };
    const label = id ? '此次升级' : `最近一条升级记录${text(receipt.finished_at, 128) ? '（' + receipt.finished_at + '）' : ''}`;
    if (receipt.outcome === 'partial') return { state: 'partial', message: label + '部分完成。请在 Hermes 控制台查看待处理步骤。' };
    if (receipt.outcome === 'failed' || receipt.outcome === 'refused') return { state: 'failed', message: label + '失败或被拒绝，请查看 Hermes 控制台。' };
    if (receipt.outcome !== 'success') return { state: 'unknown', message: 'Hermes 尚未确认升级结果。' };
    const followups = (Array.isArray(receipt.followups) && receipt.followups.length) || receipt.user_action;
    return { state: 'success', message: `${label}已完成${text(receipt.post_version, 128) ? '，版本 ' + receipt.post_version : ''}。${followups ? '请在 Hermes 控制台查看待处理步骤。' : ''}` };
  }

  const command: HostUpdate = async (profile, profileId, session, args) => {
    const { profiles } = await request('GET', '/profiles');
    if (!Array.isArray(profiles) || !profiles.some(value => {
      const row = object(value);
      return row?.name === profile && row.path === profileId;
    })) fail('此控制台与当前所连接的 Hermes 档案不匹配。');
    const [verb = '', arg, extra] = args.split(/\s+/u);
    const scope = JSON.stringify(['chat', profileId, session]);
    if (verb === 'status' && !extra && (!arg || actionId.test(arg))) return (await status(arg, true)).message;
    if (verb === 'confirm' && uuid(arg) && !extra) {
      const result = await apply(profile, scope, arg);
      return `${result.already_running ? '主机已有升级正在执行' : '主机已启动升级'}。输入 /update status ${result.action_id} 查询结果。`;
    }
    if (arg || !['', 'check', '--check', 'apply'].includes(verb)) fail('用法：/update check、/update apply 或 /update status [升级编号]。');
    const result = await preview(profile, scope, verb === 'apply');
    if (result.confirm) return result.message + `两分钟内输入 /update confirm ${result.confirm} 确认。`;
    if (result.version.availability !== 'available') return result.message;
    return result.message + (profile === result.version.owner_profile
      ? '输入 /update apply 准备升级。' : '请在控制台所属档案的会话中升级。');
  };

  return { command, version, status,
    prepare: (profile: string) => preview(profile, JSON.stringify(['settings', profile]), true),
    apply: (profile: string, token: string) => apply(profile, JSON.stringify(['settings', profile]), token),
  };
}
