import { parseSessionSnapshot } from '@hermes-mobile/hermes-adapter';
import type { NativeCommand, NativeCommandResult } from '@hermes-mobile/protocol';
import { GatewayRefusal, object, type Gateway } from './gateway.js';
import { NativeCommandFailure } from './native-commands.js';
import type { Binding } from './spool.js';
import { queryTimeout } from './topic-query.js';

const targetName = /^[a-z][a-z0-9_-]{0,63}$/u;
const nonChatPlatforms = new Set(['local', 'api_server', 'relay', 'webhook', 'msgraph_webhook', 'bark', 'hermes_mobile']);
const unknownDelivery = 'Hermes 未确认接续请求是否送达，请先查看目标频道。';
type Handoff = { entry: NativeCommand; storedSessionId?: string };

function unavailable(entry: NativeCommand, reason: string, storedSessionId?: string): Handoff {
  const manual = storedSessionId ? ` 可在目标平台由管理员执行 /resume --cross-room ${storedSessionId} 接续此会话。` : '';
  return { entry: { ...entry, supported: false, subcommands: [], unavailable_reason: reason + manual } };
}

export async function discoverHandoff(gateway: Gateway, binding: Binding, entry: NativeCommand,
  deadline = Date.now() + queryTimeout): Promise<Handoff> {
  const profile = binding.profileRef;
  if (gateway.identity.profileId !== binding.profileId || !/^[a-z0-9][a-z0-9_-]{0,63}$/u.test(profile)
    || ['all', 'current'].includes(profile)) return unavailable(entry, '无法验证当前 Hermes 档案。');
  let storedSessionId: string | undefined;
  function remaining() {
    const ms = deadline - Date.now();
    if (ms < 1) throw new Error('接续目标查询超时');
    return ms;
  }
  try {
    const snapshot = parseSessionSnapshot(await gateway.rpc('session.resume', {
      session_id: binding.sessionId, omit_messages: true,
    }, undefined, remaining()));
    if (snapshot.sessionId !== binding.sessionId || snapshot.authorityEpoch !== gateway.identity.authorityEpoch
      || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,511}$/u.test(snapshot.storedSessionId)
      || /^\d+$/u.test(snapshot.storedSessionId)) return unavailable(entry, 'Hermes 未返回可接续的持久会话标识。');
    storedSessionId = snapshot.storedSessionId;
    // The owner validates that this CLI profile refers to its own home. Its /handoff
    // completer marks connected platforms with a configured home as “→ <home name>”.
    const { items } = await gateway.rpc('complete.slash', { session_id: binding.sessionId, profile, text: '/handoff ' },
      undefined, remaining());
    if (!Array.isArray(items)) return unavailable(entry, '网关未返回接续目标列表。', storedSessionId);
    const targets = new Set<string>();
    for (const raw of items) {
      const row = object(raw);
      if (row?.kind === 'command' && typeof row.text === 'string' && targetName.test(row.text)
        && row.display === row.text && typeof row.meta === 'string' && /^→ \S/u.test(row.meta) && !nonChatPlatforms.has(row.text)) {
        targets.add(row.text);
      }
    }
    if (!targets.size) return unavailable(entry, '当前档案没有已设置默认频道的接续平台。请先在目标平台运行 /sethome。', storedSessionId);
    // Help never invokes the send handler. Limited gateway tickets refuse cli.exec.
    const ms = remaining();
    const help = await gateway.rpc('cli.exec', { argv: ['--profile', profile, 'send', '--help'],
      timeout: Math.max(1, Math.ceil(ms / 1000)) }, undefined, ms);
    if (help.blocked !== false || help.code !== 0 || typeof help.output !== 'string'
      || !help.output.includes('--to') || !help.output.includes('--json')) {
      return unavailable(entry, '当前网关未开放此档案的消息发送命令。', storedSessionId);
    }
    return { storedSessionId, entry: { ...entry, supported: true, unavailable_reason: undefined,
      args_hint: '[目标平台]', subcommands: Array.from(targets).sort().slice(0, 64) } };
  } catch (error) {
    const denied = error instanceof GatewayRefusal && (error.code === 4030 || error.reason === 'permission_denied');
    return unavailable(entry, denied ? '当前网关连接没有发起接续请求的权限。' : '无法验证当前档案的会话或投递能力。', storedSessionId);
  }
}

export async function sendHandoff(gateway: Gateway, profile: string, handoff: Handoff, args: string): Promise<NativeCommandResult> {
  const platforms = handoff.entry.subcommands ?? [];
  if (!handoff.entry.supported || !handoff.storedSessionId) throw new NativeCommandFailure(handoff.entry.unavailable_reason ?? '当前无法发起接续请求。');
  if (!args) return { output: `可接续的平台：${platforms.join('、')}` };
  const target = args.toLowerCase();
  if (!platforms.includes(target)) throw new NativeCommandFailure('请选择当前档案已设置默认频道的目标平台。');
  const message = `Hermes App 请求在此接续会话。请有权限的管理员在此发送：\n/resume --cross-room ${handoff.storedSessionId}`;
  let reply;
  try {
    reply = await gateway.rpc('cli.exec', { argv: ['--profile', profile, 'send', '--to', target, '--json', message], timeout: 45 },
      undefined, 50_000);
  } catch (error) {
    if (error instanceof GatewayRefusal && (error.code === 4030 || error.reason === 'permission_denied' || error.code === -32601)) {
      throw new NativeCommandFailure('当前网关未授权此档案发送接续请求。');
    }
    throw new NativeCommandFailure(unknownDelivery, 'unknown');
  }
  if (reply.blocked === true) throw new NativeCommandFailure('当前网关拒绝了此档案的消息发送命令。');
  const receipt = deliveryReceipt(reply.output);
  if (receipt?.skipped === true) throw new NativeCommandFailure('Hermes 已跳过此次投递。');
  const notePrefix = `Sent to ${target} home channel (chat_id: `;
  const messageId = receipt?.message_id;
  const hasMessageId = typeof messageId === 'string' ? !!messageId.trim()
    : typeof messageId === 'number' && Number.isSafeInteger(messageId) && messageId > 0;
  if (reply.blocked !== false || reply.code !== 0 || receipt?.success !== true || receipt.partial_success || receipt.error
    || !hasMessageId
    || typeof receipt.note !== 'string' || !receipt.note.startsWith(notePrefix) || !receipt.note.endsWith(')')
    || !receipt.note.slice(notePrefix.length, -1).trim()) throw new NativeCommandFailure(unknownDelivery, 'unknown');
  return { output: `接续请求已发往 ${target} 的默认频道，等待目标平台管理员确认。` };
}

function deliveryReceipt(output: unknown) {
  if (typeof output !== 'string') return undefined;
  // send --json prints one indented JSON object to stdout. cli.exec appends stderr
  // afterwards; a successful platform SDK may log there. Never expose either stream.
  const stdout = output.match(/^\{\n[\s\S]*?\n\}(?=\n|$)/u)?.[0] ?? output;
  try { return object(JSON.parse(stdout)); }
  catch { return undefined; }
}
