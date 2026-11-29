import { canonicalInteger, parseAdmissionReceipt, parseSessionSnapshot } from '@hermes-mobile/hermes-adapter';
import { posix, win32 } from 'node:path';
import type { NativeCommand } from '@hermes-mobile/protocol';
import { GatewayRefusal, object, type Gateway } from './gateway.js';
import { NativeCommandFailure } from './native-commands.js';
import { redactProcessText } from './message-process.js';
import { boundedText, text } from './wire.js';

const hints: Record<string, string> = {
  discard: '[丢失的受理编号；留空处理本会话所有丢失的任务]',
  journey: '[list | show 编号 | edit 编号 新内容 | delete 编号 --yes]',
  worktree: '[list | new 名称 | prune [--dry-run]]',
};
export const workspaceCommandNames = Object.keys(hints);
export function workspaceCommand(entry: NativeCommand): NativeCommand {
  return Object.hasOwn(hints, entry.name) ? { ...entry, supported: true, unavailable_reason: undefined, args_hint: hints[entry.name] } : entry;
}
const invalid = (message: string): never => { throw new NativeCommandFailure(message); };
function check(receipt: unknown): asserts receipt {
  if (!receipt) throw new NativeCommandFailure('Hermes 的回执不完整，请检查原请求结果。', 'unknown');
}
async function discard(gateway: Gateway, sid: string, args: string) {
  const snap = parseSessionSnapshot(await gateway.rpc('session.resume', { session_id: sid, omit_messages: true }));
  check(snap.sessionId === sid && snap.authorityEpoch === gateway.identity.authorityEpoch);
  const lost = snap.pending.filter(row => row.status === 'unknown' && (!args || row.admissionId === args));
  if (!lost.length) return '当前会话没有匹配的丢失任务。';
  let count = 0;
  for (const row of lost) {
    check(row.sessionId === sid && row.profileId === gateway.identity.profileId && row.executionGeneration !== null);
    try {
      const receipt = parseAdmissionReceipt(await gateway.rpc('prompt.resolve_unknown', { session_id: sid, admission_id: row.admissionId,
        execution_generation: canonicalInteger(row.executionGeneration) }));
      check(receipt.kind === 'admission' && receipt.sessionId === sid && receipt.profileId === row.profileId
        && receipt.admissionId === row.admissionId && receipt.status === 'terminal' && receipt.outcome === 'interrupted');
      count++;
    } catch (error) {
      if (count) throw new NativeCommandFailure(`已处理 ${count} 个丢失任务，其余任务的状态需重新检查。`, 'unknown');
      throw error;
    }
  }
  return `已结束 ${count} 个丢失任务，后续消息可继续执行。`;
}

async function journey(gateway: Gateway, args: string) {
  if (!args || args === 'list') {
    const result = await gateway.rpc('learning.frames', { cols: 64, rows: 16, frames: 1 });
    check(Array.isArray(result.buckets));
    const lines: string[] = [];
    for (const bucket of result.buckets) {
      const group = object(bucket);
      check(group && Array.isArray(group.nodes));
      for (const raw of group.nodes) {
        const node = object(raw);
        check(node && text(node.id, 2048) && text(node.label, 4096));
        lines.push(`${typeof group.date === 'string' ? group.date : ''}  ${node.id}  ${node.label}`);
      }
    }
    return lines.join('\n') || '此档案还没有学习记录。';
  }
  const match = /^(show|edit|delete)\s+(\S+)(?:\s+(.+))?$/u.exec(args);
  if (!match || (match[1] === 'show' && match[3]) || (match[1] === 'edit' && !match[3])
    || (match[1] === 'delete' && match[3] !== '--yes')) invalid('用法：/journey show 编号、edit 编号 新内容、delete 编号 --yes。');
  const [, action, id, content] = match!;
  // learning.edit / delete use IDs from the active profile's graph. The owner may
  // expose path-like skill IDs, so never accept an ID absent from its inventory.
  const graph = await gateway.rpc('learning.frames', { cols: 24, rows: 10, frames: 1 });
  if (!Array.isArray(graph.buckets) || !graph.buckets.some((b: unknown) => {
    const nodes = object(b)?.nodes;
    return Array.isArray(nodes) && nodes.some((node: unknown) => object(node)?.id === id);
  })) invalid('当前档案的学习图谱中没有这个编号。');
  const result = await gateway.rpc('learning.' + (action === 'show' ? 'detail' : action), { id, ...(action === 'edit' && { content }) });
  if (result.ok === false) invalid('Hermes 未接受此学习记录操作。');
  check(result.ok === true);
  if (action === 'show') { check(typeof result.content === 'string'); return result.content || '这项记录没有正文。'; }
  return action === 'edit' ? '已更新学习记录。' : '已删除学习记录。';
}

async function worktree(gateway: Gateway, sid: string, args: string, requestId: string, profile: string) {
  // The owner runs this fixed git query in the session's own checkout and
  // rejects remote/sandboxed backends that cannot access it.
  async function shell(command: string) {
    const r = await gateway.rpc('shell.exec', { session_id: sid, command });
    if (r.code !== 0) invalid('Hermes 无法在当前工作目录完成 Git 操作。');
    check(typeof r.stdout === 'string');
    return r.stdout.trim();
  }
  if (!args || ['list', 'ls'].includes(args)) return await shell('git worktree list') || '当前仓库没有工作树。';
  const root = await shell('git rev-parse --show-toplevel');
  const paths = win32.isAbsolute(root) && !posix.isAbsolute(root) ? win32 : posix;
  if (!paths.isAbsolute(root) || /[\p{Cc}]/u.test(root)) invalid('未能识别当前会话的工作树根目录。');
  if (/^prune(?:\s+(?:--dry-run|-n))?$/u.test(args)) {
    const r = await gateway.rpc('cli.exec', { argv: ['--profile', profile, 'worktree', 'prune', '--repo', root,
      ...(args === 'prune' ? [] : ['--dry-run'])], timeout: 90 }, undefined, 100_000);
    check(r.blocked === false && r.code === 0 && typeof r.output === 'string');
    return r.output || 'Hermes 已完成工作树清理。';
  }
  const match = /^new(?:\s+([A-Za-z0-9][A-Za-z0-9_-]{0,39}))?$/u.exec(args);
  if (!match) invalid('使用 /worktree list、new 名称 或 prune --dry-run。');
  const name = match![1] || `hermes-${requestId.slice(0, 8)}`;
  const snapshot = parseSessionSnapshot(await gateway.rpc('session.resume', { session_id: sid, omit_messages: true }));
  if (snapshot.sessionId !== sid || snapshot.running || snapshot.pending.length) invalid('请等待会话空闲后再创建工作树。');
  // Only the verified slug enters the shell grammar. All arbitrary paths
  // remain RPC arguments; git --show-prefix tells us if we are at repo root.
  if ((await shell('git rev-parse --show-prefix')) !== '') invalid('请在仓库根目录的会话中创建工作树。');
  await shell(`git worktree add -b hermes/${name} -- .worktrees/${name} HEAD`);
  const cwd = paths.join(root, '.worktrees', name);
  try {
    const moved = await gateway.rpc('session.mutate', { session_id: sid, request_id: requestId, operation: 'workspace', payload: { cwd },
      expected_revision: canonicalInteger(snapshot.revision), expected_generation: canonicalInteger(snapshot.executionGeneration) }, requestId);
    check(moved.session_id === sid && moved.operation === 'workspace' && moved.cwd === cwd);
  } catch {
    throw new NativeCommandFailure(`已从当前 HEAD 创建工作树 ${cwd}，Hermes 未确认会话已切换目录。`, 'unknown');
  }
  return `已从当前 HEAD 创建工作树并将会话切换至 ${cwd}。`;
}

export async function executeWorkspaceCommand(gateway: Gateway, sid: string, name: string, args: string, id: string, profile: string) {
  try {
    const output = name === 'discard' ? await discard(gateway, sid, args) : name === 'journey' ? await journey(gateway, args)
      : await worktree(gateway, sid, args, id, profile);
    return { native_result: { output: boundedText(redactProcessText(output, 128 * 1024), 128 * 1024) } };
  } catch (error) {
    if (error instanceof GatewayRefusal) invalid('当前 Hermes 网关拒绝了此操作，请检查会话权限或工作目录。');
    throw error;
  }
}
