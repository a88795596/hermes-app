import { randomUUID } from 'node:crypto';
import { posix, win32 } from 'node:path';
import type { DashboardManagement } from './management.js';
import { Gateway, GatewayRefusal, integer, object, type JsonObject, type WebappAccess } from './gateway.js';
import { NativeCommandFailure } from './native-commands.js';
import { redactProcessText } from './message-process.js';
import { boundedText, text } from './wire.js';

export type HostOptions = {
  access: string | WebappAccess;
  profileRef: string;
  signal?: AbortSignal;
  manage?: DashboardManagement;
};
type Owner = Pick<Gateway, 'rpc'> & Partial<Pick<Gateway, 'identity'>>;
const maxOutput = 256 * 1024;
const segment = /^[a-z0-9][a-z0-9_-]{0,127}$/u;
const profileName = /^[a-z0-9][a-z0-9_-]{0,63}$/u;

export const hostCommands = {
  tools: { hint: '[list | enable 名称 | disable 名称，变更用于档案新会话]', choices: ['list', 'enable', 'disable'] },
  plugins: { hint: '[list | enable 插件 | disable 插件]', choices: ['list', 'enable', 'disable'] },
  reload: {},
  'reload-mcp': { choices: ['now'] },
  'reload-skills': {},
  config: {},
  browser: { hint: '[status · 查看主机浏览器]', choices: ['status'] },
  pet: { hint: '[toggle | list | off | scale 倍数 | 宠物标识]', choices: ['list', 'toggle', 'off', 'scale'] },
  hatch: { hint: '<宠物描述> 或 <名称> | <描述>' },
  logs: { hint: '[网关日志行数，1–80]' },
  subscription: {},
  update: { hint: '[check · 检查主机更新]', choices: ['check'] },
  snapshot: { hint: 'create [名称] · 创建当前档案的快速快照', choices: ['create'] },
  export: { hint: '[当前档案，保存到 Hermes 主机]' },
  import: { hint: '<本连接器签发的主机归档编号> <新档案名>' },
  cron: { hint: '[操作] [计划、任务编号或参数]',
    choices: ['list', 'list --all', 'add', 'create', 'edit', 'pause', 'resume', 'run', 'remove', 'rm', 'delete'] },
} as const;

function invalid(message: string): never { throw new NativeCommandFailure(message); }
function checked(condition: unknown): asserts condition {
  if (!condition) throw new NativeCommandFailure('Hermes 回执无效，请检查执行结果。', 'unknown');
}
const secretConfigKey = /^(api_?key|key|auth|cookie|token|access_token|refresh_token|id_token|secret|client_secret|password|passwd|authorization|private_key|bearer|jwt)$|_(api_key|token|secret|password|key|access_key)$/u;
function displayConfig(config: JsonObject): string {
  const voice = object(config.voice);
  const allowed = Object.fromEntries(['display', 'approvals', 'paste_collapse_threshold', 'paste_collapse_char_threshold']
    .filter(key => Object.hasOwn(config, key)).map(key => [key, config[key]]));
  if (voice) allowed.voice = Object.fromEntries(['record_key', 'submit_mode'].filter(key => typeof voice[key] === 'string')
    .map(key => [key, voice[key]]));
  const allowedVoice = allowed.voice;
  return JSON.stringify(allowed, function (key, value: unknown) {
    if (this !== allowedVoice && secretConfigKey.test(key.toLowerCase().replace(/-/gu, '_'))) return undefined;
    if (typeof value === 'bigint') return String(value);
    return typeof value === 'string' ? value.replace(/([a-z][a-z\d+.-]*:\/\/)[^/?#\s@]*@/giu, '$1') : value;
  }, 2);
}

function safeLog(value: string) {
  return value.replace(/(\b(?:authorization|proxy-authorization|cookie|set-cookie)\s*:\s*)[^\r\n]*/giu, '$1[已隐藏]')
    .replace(/((?:["']?)[\w.-]*(?:token|secret|password|cookie|api[_-]?key|private[_-]?key)["']?\s*[:=]\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;&]+)/giu, '$1[已隐藏]')
    .replace(/(\b(?:wss?|https?):\/\/[^\s?#]+)\?[^\s#]+/giu, '$1?[已隐藏]')
    .replace(/\beyJ[\w-]+\.[\w-]+\.[\w-]+\b/gu, '[已隐藏]');
}

function noArgs(name: string, args: string) { if (args) invalid(`/${name} 不接受参数。`); }

async function call(owner: Owner, method: string, params: JsonObject, timeout = 120_000) {
  try { return await owner.rpc(method, params, undefined, timeout); }
  catch (error) {
    if (error instanceof GatewayRefusal) {
      if (error.code === -32601 || error.reason === 'unsupported_command') invalid('当前 Hermes 网关未开放此操作。');
      if (error.reason === 'permission_denied' || error.code === 4030) invalid('当前 Hermes 连接没有执行此操作的权限。');
      if (error.reason === 'mcp_servers_unavailable') invalid('MCP 服务器未能连接，请检查该档案的 MCP 配置。');
      if (error.reason === 'session_busy') invalid('请等待当前回复完成。');
      if (error.code === -32602 || error.reason === 'invalid_params') invalid('Hermes 拒绝了此操作的参数。');
    }
    throw error;
  }
}

// The official CLI uses an unsubscribed command socket for /cron writes. A run can
// outlive a model turn; keep the viewer free to acknowledge events and requests.
async function onCommandSocket(owner: Owner, options: HostOptions | undefined, run: (socket: Owner) => Promise<string>) {
  if (!options || !owner.identity || options.signal?.aborted) invalid('无法建立此档案的 Hermes 命令连接。');
  const { access, profileRef, signal } = options;
  const socket = await Gateway.connect({ ...(typeof access === 'string' ? { binary: access } : { webapp: access }),
    profile: profileRef }, () => {}, () => {}).catch(() => invalid('无法建立此档案的 Hermes 命令连接。'));
  const close = () => socket.close();
  try {
    if (signal?.aborted || socket.identity.instanceId !== owner.identity.instanceId
      || socket.identity.profileId !== owner.identity.profileId || socket.identity.authorityEpoch !== owner.identity.authorityEpoch) {
      invalid('Hermes 命令连接的档案或运行实例已变化，请重新执行命令。');
    }
    signal?.addEventListener('abort', close, { once: true });
    return await run(socket);
  } finally {
    signal?.removeEventListener('abort', close);
    close();
  }
}

async function toolsReport(owner: Owner, sid: string) {
  const { sections, total } = await call(owner, 'tools.show', { session_id: sid });
  checked(Array.isArray(sections) && integer(total) !== undefined);
  const lines = [`当前会话共有 ${total} 个工具`];
  for (const raw of sections) {
    const section = object(raw);
    checked(section && text(section.name, 256) && Array.isArray(section.tools));
    lines.push('', section.name);
    for (const item of section.tools) {
      const tool = object(item);
      checked(tool && text(tool.name, 512) && text(tool.description, 8192, true));
      lines.push(`${tool.name}  ${tool.description}`);
    }
  }
  return lines.join('\n');
}

async function plugins(owner: Owner, args: string) {
  if (!args || args === 'list') {
    const { plugins } = await call(owner, 'plugins.list', {});
    checked(Array.isArray(plugins));
    return plugins.map(raw => {
      const row = object(raw);
      checked(row && text(row.key, 256) && typeof row.enabled === 'boolean' && text(row.error, 4096, true));
      return `${row.key} · ${row.error ? '加载失败' : row.enabled ? '已启用' : '已停用'}`;
    }).join('\n') || '此档案没有插件。';
  }
  const match = /^(enable|disable)\s+([a-z0-9][a-z0-9_-]*(?:\/[a-z0-9][a-z0-9_-]*)?)$/iu.exec(args);
  if (!match) invalid('用法：/plugins list、/plugins enable 插件 或 /plugins disable 插件。');
  const enable = match[1].toLowerCase() === 'enable';
  const reply = await call(owner, 'plugins.manage', { action: 'toggle', key: match[2], enable });
  checked(reply.ok === true && text(reply.name, 256) && typeof reply.restart_required === 'boolean');
  return `${reply.name} 已${enable ? '启用' : '停用'}。${reply.restart_required ? '需重启 Hermes 才能生效。' : ''}`;
}

async function selectPet(owner: Owner, slug: string) {
  const selected = await call(owner, 'pet.select', { slug });
  checked(selected.ok === true && selected.slug === slug && text(selected.displayName, 512));
  return `当前档案的宠物已设为 ${selected.displayName}（${slug}）。`;
}

async function pet(owner: Owner, args: string) {
  const verb = args.toLowerCase();
  if (['list', 'gallery', 'browse', 'all', '', 'toggle'].includes(verb)) {
    const toggle = !verb || verb === 'toggle';
    const gallery = await call(owner, 'pet.gallery', { localOnly: toggle });
    checked(Array.isArray(gallery.pets) && typeof gallery.enabled === 'boolean' && text(gallery.active, 256, true));
    const pets = gallery.pets.map(raw => {
      const p = object(raw);
      checked(p && text(p.slug, 128) && segment.test(p.slug) && text(p.displayName, 512) && typeof p.installed === 'boolean');
      return { slug: p.slug, label: p.displayName, installed: p.installed };
    });
    if (!toggle) return pets.map(p => `${p.slug} · ${p.label}${p.installed ? ' · 已安装' : ''}`).join('\n') || '宠物图库为空。';
    if (!gallery.enabled) {
      const installed = pets.filter(p => p.installed);
      const next = installed.find(p => p.slug === gallery.active) ?? installed[0];
      if (!next) invalid('尚未安装宠物。使用 /pet list 浏览，或输入 /pet 宠物标识 领养。');
      return selectPet(owner, next.slug);
    }
  } else if (verb.startsWith('scale ')) {
    const scale = args.slice(6).trim();
    if (!/^(?:\d+(?:\.\d+)?|\.\d+)$/u.test(scale) || !Number.isFinite(Number(scale)) || Number(scale) <= 0) invalid('请输入有效的正数倍数。');
    const reply = await call(owner, 'pet.scale', { scale: Number(scale) });
    checked(reply.ok === true && typeof reply.scale === 'number' && Number.isFinite(reply.scale));
    return `宠物大小已设为 ${reply.scale} 倍。`;
  } else if (verb !== 'off') {
    if (verb === 'scale' || !segment.test(args)) invalid('请输入有效的宠物标识，或使用 /pet scale 倍数。');
    return selectPet(owner, args);
  }
  checked((await call(owner, 'pet.disable', {})).ok === true);
  return '当前档案的宠物已隐藏。';
}

async function hatch(owner: Owner, args: string) {
  if (!text(args, 2048)) invalid('请输入宠物描述，或使用 /hatch 名称 | 描述。');
  const divider = args.indexOf('|');
  const name = divider < 0 ? [...args].slice(0, 48).join('') : args.slice(0, divider).trim();
  const prompt = divider < 0 ? args : args.slice(divider + 1).trim();
  if (!text(name, 192) || !prompt) invalid('请输入宠物名称和描述。');
  const status = await call(owner, 'pet.generate.status', {});
  if (status.available === false) invalid('当前 Hermes 档案没有可用于孵化宠物的图像模型。');
  checked(status.available === true);
  const generated = await call(owner, 'pet.generate', { prompt, count: 1 }, 660_000);
  checked(generated.ok === true && typeof generated.token === 'string' && /^[a-f0-9]{12}$/u.test(generated.token)
    && Array.isArray(generated.drafts) && generated.drafts.some(raw => object(raw)?.index === 0));
  const hatched = await call(owner, 'pet.hatch', { token: generated.token, index: 0, name, prompt }, 660_000);
  checked(hatched.ok === true && typeof hatched.slug === 'string' && segment.test(hatched.slug));
  try { return await selectPet(owner, hatched.slug); }
  catch { throw new NativeCommandFailure(`宠物 ${hatched.slug} 已生成。启用结果尚未确认，请用 /pet list 查看。`, 'unknown'); }
}

const archives = new Map<string, { path: string; profile: string; owner: string; expires: number }>();

async function cli(owner: Owner, profile: string, args: string[]) {
  const reply = await call(owner, 'cli.exec', { argv: ['--profile', profile, ...args], timeout: 115 }, 120_000);
  if (reply.blocked === true) invalid('Hermes 拒绝从此通道运行该主机命令。');
  checked(reply.blocked === false && typeof reply.code === 'number' && text(reply.output, maxOutput, true));
  if (reply.code !== 0) invalid(boundedText(redactProcessText(reply.output), 1600) || 'Hermes 主机命令未完成。');
  return reply.output;
}

async function snapshot(owner: Owner, profile: string, args: string) {
  if (!args) return '输入 /snapshot create [名称] 创建当前档案的快速快照。';
  if (/^(?:restore|rewind)(?:\s|$)/iu.test(args)) invalid('恢复快照请停止使用该档案的进程，然后在 Hermes 主机的经典 CLI 中执行。');
  if (/^(?:ls|list|prune)(?:\s|$)/iu.test(args)) invalid('查看或清理快照需要档案启用移动投递插件，或在 Hermes 主机的经典 CLI 中执行。');
  const match = /^create(?: +([\p{L}\p{N}][\p{L}\p{N} _-]*))?$/u.exec(args);
  const label = match?.[1];
  // Hermes includes the label in a directory name below state-snapshots/.
  if (!match || (label && Buffer.byteLength(label) > 120)) invalid('请输入 /snapshot create [名称]。名称可使用文字、数字、空格、下划线和短横线，最多 120 字节。');
  const argv = ['--profile', profile, 'backup', '--quick', ...(label ? ['--label', label] : [])];
  const reply = await call(owner, 'cli.exec', { argv, timeout: 600 }, 605_000);
  if (reply.blocked === true) invalid('当前 Hermes 连接没有执行档案快速快照的权限。');
  checked(reply.blocked === false && reply.code === 0 && text(reply.output, maxOutput));
  const lines = reply.output.split(/\r?\n/u).map(line => line.trim());
  const snapshotId = lines.find(line => line.startsWith('State snapshot created: '))?.slice('State snapshot created: '.length);
  const incomplete = lines.some(line => line.includes('could not snapshot DB file(s)') || line.includes('Snapshot aborted:'));
  if (incomplete) invalid(snapshotId ? `快照 ${boundedText(snapshotId, 200)} 未完整保存数据库，请在 Hermes 主机检查。` : 'Hermes 未能保存快照中的数据库。');
  if (!snapshotId && lines.includes('No state files found to snapshot.')) return '当前档案没有需要快照的文件。';
  checked(snapshotId && /^\d{8}-\d{6}/u.test(snapshotId));
  const suffix = snapshotId.slice(15);
  const requested = label ? '-' + label : '';
  checked(suffix.startsWith(requested) && /^(?:-\d+)?$/u.test(suffix.slice(requested.length)));
  return `已创建当前档案的快速快照：${snapshotId}。`;
}

async function hostFiles(owner: Owner, name: string, args: string, profile: string) {
  checked(owner.identity && text(owner.identity.profileId, 2048));
  const now = Date.now();
  for (const [key, item] of archives) if (item.expires <= now) archives.delete(key);
  if (name === 'export') {
    noArgs(name, args);
    const output = await cli(owner, profile, ['profile', 'export', profile]);
    const exported = output.split(/\r?\n/u).find(line => line.startsWith(`✓ Exported '${profile}' to `));
    const path = exported?.slice(`✓ Exported '${profile}' to `.length);
    checked(path && text(path, 4096) && (posix.isAbsolute(path) || win32.isAbsolute(path))
      && !/[\x00-\x1f\x7f]/u.test(path));
    const paths = posix.isAbsolute(path) ? posix : win32;
    const basename = paths.basename(path);
    checked(basename.startsWith(profile + '-') && /^\d{8}-\d{6}\.tar\.gz$/u.test(basename.slice(profile.length + 1)));
    const id = randomUUID();
    if (archives.size >= 256) archives.delete(archives.keys().next().value!);
    archives.set(id, { path, owner: owner.identity.profileId, profile, expires: now + 86400_000 });
    return `当前档案已导出到 Hermes 主机：${path}\n导入编号：${id}\n可在 24 小时内使用 /import ${id} 新档案名，连接器重启后编号失效。`;
  }
  const parts = args.split(/\s+/u);
  if (parts.length !== 2 || !profileName.test(parts[1]) || ['all', 'current', 'default', profile].includes(parts[1])) {
    invalid('用法：/import 本连接器签发的归档编号 新档案名。');
  }
  const archive = archives.get(parts[0]);
  if (archive?.profile !== profile || archive.owner !== owner.identity.profileId) invalid('此归档编号在当前档案中无效或已过期。');
  const out = await cli(owner, profile, ['profile', 'import', archive.path, '--name', parts[1]]);
  checked(out.split(/\r?\n/u).some(line => line.startsWith(`✓ Imported profile '${parts[1]}' at `)));
  return `已将主机归档导入新档案 ${parts[1]}。`;
}

async function subscription(owner: Owner) {
  const r = await call(owner, 'subscription.state', {});
  checked(r.ok === true && typeof r.logged_in === 'boolean');
  if (r.error) invalid('Hermes 无法查询当前档案的 Nous 订阅。');
  if (!r.logged_in) return '当前 Hermes 档案尚未登录 Nous。';
  const current = object(r.current);
  const lines = [text(current?.tier_name, 256) ? `当前订阅：${current.tier_name}` : '当前没有有效的 Nous 订阅。'];
  if (text(current?.credits_remaining, 128)) lines.push(`剩余额度：${current.credits_remaining}`);
  const base = typeof r.portal_url === 'string' ? URL.parse(r.portal_url) : null;
  if (base && base.protocol === 'https:' && !base.username && !base.password) {
    const manage = new URL('/manage-subscription', base.origin);
    if (text(r.org_id, 256)) manage.searchParams.set('org_id', r.org_id);
    lines.push(`管理订阅：${manage.href}`);
  }
  return lines.join('\n');
}

export async function executeHostCommand(owner: Owner, sid: string, name: string, args: string, options?: HostOptions): Promise<string> {
  const session = { session_id: sid };
  switch (name) {
    case 'tools': {
      if (!args) return toolsReport(owner, sid);
      if (!options || !profileName.test(options.profileRef) || ['current', 'all'].includes(options.profileRef)) {
        invalid('当前档案无法执行工具配置操作。');
      }
      if (args === 'list') return cli(owner, options.profileRef, ['tools', 'list', '--platform', 'cli']);
      const [action, ...names] = args.split(/\s+/u);
      if (!['enable', 'disable'].includes(action) || !names.length || names.length > 32
        || names.some(n => !/^[a-z0-9][a-z0-9_.-]*(?::[a-z0-9*][a-z0-9_.*-]*)?$/iu.test(n))) {
        invalid('用法：/tools enable 名称 或 /tools disable 名称。');
      }
      // Hermes source=tool inherits the cli platform toolset at session creation.
      const output = await cli(owner, options.profileRef, ['tools', action, '--platform', 'cli', ...names]);
      const clean = output.replace(/\x1b\[[0-9;]*m/gu, '');
      const marker = (action === 'enable' ? 'Enabled: ' : 'Disabled: ') + names.join(', ');
      if (!clean.split(/\r?\n/u).some(line => line.trimEnd().endsWith(marker))) {
        invalid(boundedText(clean, 1800) || 'Hermes 未确认所选工具的状态。');
      }
      return `${clean.trim()}\n此配置用于当前档案的新会话。`;
    }
    case 'plugins': return plugins(owner, args);
    case 'config': {
      noArgs(name, args);
      const config = object((await call(owner, 'config.get', { ...session, key: 'full' })).config);
      checked(config);
      return displayConfig(config);
    }
    case 'reload': {
      noArgs(name, args);
      const { updated } = await call(owner, 'reload.env', session);
      checked(integer(updated) !== undefined);
      return `已重新读取当前档案的环境配置，${updated} 项已更新。`;
    }
    case 'reload-skills': {
      noArgs(name, args);
      const reply = await call(owner, 'skills.reload', session);
      checked(text(reply.output, maxOutput) && object(reply.result));
      return reply.output;
    }
    case 'reload-mcp': {
      if (args && !['always', 'approve', 'now', 'once', 'yes'].includes(args.toLowerCase())) invalid('使用 /reload-mcp now 确认本次重载。');
      const reply = await call(owner, 'reload.mcp', { ...session, ...(args && { confirm: true }) });
      if (reply.status === 'confirm_required') return '重新加载 MCP 会刷新当前档案的所有会话。输入 /reload-mcp now 确认。';
      checked(reply.status === 'reloaded' && text(reply.message, 8192));
      return reply.message;
    }
    case 'browser': {
      if (args && args !== 'status') invalid('App 可查看主机浏览器状态。连接或断开主机浏览器请在该主机的 Hermes 客户端操作。');
      const reply = await call(owner, 'browser.manage', { ...session, action: 'status' });
      checked(typeof reply.connected === 'boolean');
      // Full CDP URLs can contain reusable browser IDs, tokens and credentials.
      return reply.connected ? '当前档案已配置主机浏览器连接。' : '当前档案正在使用 Hermes 默认浏览器。';
    }
    case 'pet': return pet(owner, args);
    case 'hatch': return onCommandSocket(owner, options, socket => hatch(socket, args));
    case 'subscription': noArgs(name, args); return subscription(owner);
    case 'cron': {
      const read = !args || /^list(?:\s+(?:--all|-a))*$/iu.test(args);
      const run = async (socket: Owner) => {
        const reply = await call(socket, 'slash.exec', { ...session, command: args ? `cron ${args}` : 'cron' },
          read ? 120_000 : 2_147_483_647);
        checked(reply.type === 'exec' && text(reply.output, maxOutput, true));
        return reply.output;
      };
      return read ? run(owner) : onCommandSocket(owner, options, run);
    }
  }
  if (!options || !profileName.test(options.profileRef) || ['current', 'all'].includes(options.profileRef)) {
    invalid('缺少此档案的主机管理连接。');
  }
  if (name === 'logs') {
    if (args && (!/^\d{1,2}$/u.test(args) || +args < 1 || +args > 80)) invalid('使用 /logs 1 至 80 查看指定行数。');
    const lines = Number(args || 20);
    if (options.manage) {
      const r = await options.manage({ type: 'management_request', request_id: randomUUID(), profile_ref: options.profileRef,
        operation: 'logs.read', input: { file: 'gateway', lines } });
      if (!r.ok) invalid(r.message);
      const rows = object(r.data)?.lines;
      checked(Array.isArray(rows) && rows.every(line => text(line, 3072, true)));
      return safeLog(rows.join('\n')) || '当前档案没有网关日志。';
    }
    return safeLog(await cli(owner, options.profileRef, ['logs', 'gateway', '--lines', String(lines)]));
  }
  if (name === 'update') {
    if (options.manage?.updateHost && owner.identity) return options.manage.updateHost(options.profileRef, owner.identity.profileId, sid, args);
    if (args && !['check', '--check'].includes(args)) invalid('此连接可检查更新。要升级主机，请连接已配置升级管理权限的 Hermes 控制台。');
    return cli(owner, options.profileRef, ['update', '--check']);
  }
  if (name === 'snapshot') return snapshot(owner, options.profileRef, args);
  if (name === 'export' || name === 'import') return hostFiles(owner, name, args, options.profileRef);
  return invalid('当前通道未开放此命令。');
}
