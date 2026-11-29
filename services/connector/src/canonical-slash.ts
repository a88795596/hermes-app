import { isNativePromptCommand, MAX_NATIVE_PROMPT_BYTES, MAX_TOPIC_TITLE_BYTES, type CommandResult, type NativeCommand } from '@hermes-mobile/protocol';
import { executeHostCommand, hostCommands, type HostOptions } from './canonical-host-actions.js';
import { GatewayRefusal, object, type Gateway } from './gateway.js';
import { redactProcessText } from './message-process.js';
import { NativeCommandFailure, nativeTitle } from './native-commands.js';
import { boundedText, text } from './wire.js';

type SlashArguments = { hint?: string; choices?: readonly string[] };

// Hermes' commands.catalog also lists terminal-only actions and skills. These are
// the registry commands served by the owner's slash.exec on an attached session.
const slashCommands: Readonly<Record<string, SlashArguments>> = {
  help: { hint: '[skills 或关键词]' },
  commands: { hint: '[页码]' },
  whoami: {},
  title: { hint: '[新标题]' },
  context: { choices: ['all'] },
  diff: { hint: '[staged | all | session] [--stat] [路径]', choices: ['staged', 'all', 'session'] },
  usage: {},
  insights: { hint: '[天数]' },
  profile: {},
  bundles: {},
  memory: { hint: '[操作] [编号或设置]', choices: ['pending', 'approve', 'reject', 'approval'] },
  skills: { hint: '[操作] [编号或设置]', choices: ['pending', 'diff', 'approve', 'apply', 'reject', 'deny', 'drop', 'approval', 'mode'] },
  kanban: { hint: '[只读操作] [参数]', choices: ['list', 'show', 'stats', 'assignees', 'context', 'runs', 'log', 'diagnostics'] },
  suggestions: {},
  toolsets: {},
  platforms: {},
  topup: {},
  egress: { choices: ['status'] },
  ...hostCommands,

  approvals: { choices: ['manual', 'smart', 'off'] },
  approve: { choices: ['session', 'always'] },
  deny: { hint: '[all] [原因]' },
  'codex-runtime': { choices: ['auto', 'codex_app_server'] },
  footer: { choices: ['status', 'on', 'off'] },
  busy: { choices: ['status', 'queue', 'steer', 'interrupt'] },
  verbose: {},
  yolo: {},
  voice: { choices: ['status', 'on', 'off'] },
  personality: { hint: '[性格名称]' },
  reasoning: { hint: '[强度或显示选项] [--global]' },
  autoprune: { choices: ['status', 'on', 'off', 'later'] },

  goal: { hint: '[目标或操作]', choices: ['show', 'status', 'pause', 'resume', 'clear'] },
  subgoal: { hint: '[附加目标 | remove 编号 | clear]' },
  heartbeat: { hint: '[every 间隔 提示词 | 操作]', choices: ['status', 'pause', 'resume', 'clear'] },
  loop: { hint: '[间隔] 提示词 [--times 次数] 或操作', choices: ['status', 'pause', 'resume', 'stop'] },
  refine: { hint: '[回顾重点]' },
  review: { hint: '[审查要求]' },
  debug: { hint: '[local 仅查看报告，留空上传]', choices: ['local'] },
  curator: { hint: '[操作] [参数]', choices: ['status', 'run', 'pause', 'resume', 'pin', 'unpin', 'restore', 'list-archived'] },
  plan: { hint: '[任务]' },
  learn: { hint: '[学习内容]' },
  init: { hint: '[额外说明]' },
  moa: { hint: '<提示词>' },
  blueprint: { hint: '[模板名] [字段=值]' },
};

export const canonicalSlashNames = Object.keys(slashCommands);

export function configureCanonicalSlash(entry: NativeCommand, hostUpdates = false): NativeCommand {
  if (!Object.hasOwn(slashCommands, entry.name)) return entry;
  if (entry.name === 'update' && hostUpdates) {
    return { ...entry, supported: true, unavailable_reason: undefined, args_hint: '[check | status 升级编号，可升级时显示 apply]',
      subcommands: ['check', 'status'] };
  }
  const { hint, choices } = slashCommands[entry.name];
  return { ...entry, supported: true, unavailable_reason: undefined,
    args_hint: hint ?? (choices ? `[${choices.join(' | ')}]` : undefined), subcommands: choices ? [...choices] : undefined };
}

const maxOutput = 256 * 1024;
// Match the official clients' deadline for a blocking slash handler.
const slashTimeout = 120_000;
function commandOutput(value: string): string {
  return boundedText(redactProcessText(value, maxOutput), maxOutput);
}

async function slashExec(gateway: Pick<Gateway, 'rpc'>, sessionId: string, command: string, requestId?: string) {
  try {
    return await gateway.rpc('slash.exec', { session_id: sessionId, command }, requestId, slashTimeout);
  } catch (error) {
    if (error instanceof GatewayRefusal) {
      if (error.code === -32601 || error.reason === 'unsupported_command') {
        throw new NativeCommandFailure('当前 Hermes 网关未开放此命令或参数。');
      }
      if (error.reason === 'permission_denied') throw new NativeCommandFailure('当前 Hermes 会话没有执行此命令的权限。');
      if (error.reason === 'session_busy') throw new NativeCommandFailure('请等待当前回复完成后再执行此命令。');
      if (error.code === -32602 || error.reason === 'invalid_params') throw new NativeCommandFailure('Hermes 无法识别此命令的参数。');
    }
    throw error;
  }
}

export async function executeCanonicalTitle(gateway: Pick<Gateway, 'rpc' | 'identity'>, sessionId: string,
  args: string, requestId: string): Promise<Required<Pick<CommandResult, 'native_result'>>> {
  const expected = args ? nativeTitle(args) : undefined;
  let output: string | undefined;
  if (expected) {
    // The handler resolves the active physical session on the owner. After /new
    // or /compress its id can differ from this topic's stable session id.
    const reply = await slashExec(gateway, sessionId, `title ${args}`, requestId);
    if ((reply.type !== undefined && reply.type !== 'exec') || !text(reply.output, maxOutput, reply.type === 'exec')) {
      throw new NativeCommandFailure('Hermes 未返回有效的标题设置结果。', 'unknown');
    }
    output = commandOutput(reply.output);
  }
  const snapshot = await gateway.rpc('session.resume', { session_id: sessionId, omit_messages: true });
  const info = object(snapshot.info);
  if (snapshot.session_id !== sessionId || !info || info.profile_id !== gateway.identity.profileId
    || (info.title != null && !text(info.title, MAX_TOPIC_TITLE_BYTES, true))) {
    throw new NativeCommandFailure('无法确认当前会话的标题。', expected ? 'unknown' : 'error');
  }
  if (expected && info.title !== expected) {
    throw new NativeCommandFailure(output || 'Hermes 未确认当前会话的标题更改。', 'unknown');
  }
  return { native_result: { output: output ?? `会话标题：${info.title || '未命名'}`, ...(expected && { title: expected }) } };
}

export async function executeCanonicalSlash(gateway: Pick<Gateway, 'rpc'> & Partial<Pick<Gateway, 'identity'>>, sessionId: string,
  name: string, args: string, options?: HostOptions): Promise<Required<Pick<CommandResult, 'native_result'>> & Pick<CommandResult, 'native_prompt'>> {
  if (!Object.hasOwn(slashCommands, name) || name === 'title') throw new NativeCommandFailure('当前会话通道未开放此原生命令。');
  if (Object.hasOwn(hostCommands, name)) {
    const output = await executeHostCommand(gateway, sessionId, name, args, options);
    return { native_result: { output: commandOutput(output) } };
  }
  const command = name + (args ? ` ${args}` : '');
  const reply = await slashExec(gateway, sessionId, command);
  if ((reply.type === 'exec' || reply.type === undefined) && text(reply.output, maxOutput, reply.type === 'exec')
    && (reply.warning === undefined || text(reply.warning, maxOutput, true))) {
    const output = reply.warning?.trim() ? `提示：${reply.warning}\n${reply.output}` : reply.output;
    return { native_result: { output: commandOutput(output) } };
  }
  const display = reply.display === undefined ? `/${command}` : reply.display;
  if (reply.type === 'send' && isNativePromptCommand(`/${command}`) && text(reply.message, MAX_NATIVE_PROMPT_BYTES)
    && text(display, MAX_NATIVE_PROMPT_BYTES) && (reply.notice === undefined || text(reply.notice, maxOutput, true))) {
    return { native_result: { output: reply.notice?.trim() ? commandOutput(reply.notice) : `已提交 /${name}。` },
      native_prompt: { text: reply.message, display } };
  }
  throw new NativeCommandFailure('Hermes 未返回有效的命令结果，请检查会话后再试。', 'unknown');
}
