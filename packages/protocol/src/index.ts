export interface PairingResult {
  token: string;
  device_id: string;
}

export interface Profile {
  profile_id: string;
  label: string;
  alias?: string;
  avatar_url?: string;
  is_default?: boolean;
}

export const MAX_PROFILE_AVATAR_BYTES = 2 * 1024 * 1024;
export const MAX_PROFILE_ALIAS_LENGTH = 64;

export interface ProfilePreferencesUpdate {
  alias?: string | null;
  avatar?: AttachmentUpload | null;
  is_default?: boolean;
}

export interface Topic {
  topic_id: string;
  profile_id: string;
  title: string;
  status: "creating" | "ready" | "error";
  // 旧版服务端和移动端缓存可能缺少这些字段。
  created_at?: string;
  updated_at?: string;
  archived?: boolean;
  error?: string;
  reasoning_effort?: ReasoningEffort;
  reasoning_status?: "pending" | "unknown";
  activity?: "waiting" | "running" | "queued" | "failed" | "completed";
  last_submission_id?: string;
}

// The index is small enough to compute unread counts locally across pages.
export interface WorkspaceDirectory {
  profiles: Profile[];
  topics: Topic[];
  archived_ids: string[];
  inbox_index: Pick<InboxItem, "inbox_id" | "profile_id">[];
}

export interface MessageSearchPage {
  archived_titles?: Pick<Topic, "topic_id" | "title" | "archived">[];
  matches: { topic_id: string; message_id: string; title: string; snippet: string; archived: boolean }[];
  next_cursor: string | null;
}

export interface ServiceHealth {
  database: "ok" | "unavailable";
  connector_online: boolean;
  heartbeat_age_ms: number | null;
  pending_commands: number | null;
  oldest_command_age_ms: number | null;
  pending_pushes: number | null;
}

export const DEFAULT_TOPIC_TITLE = "新会话";
// Hermes 原生标题最多 100 个 Unicode 字符，每个字符最多 4 个 UTF-8 字节。
export const MAX_TOPIC_TITLE_BYTES = 400;

export function topicTitlePreview(text: string): string {
  const characters = Array.from(text.replace(/[\s\p{Cc}]+/gu, " ").trim());
  return characters.length > 64 ? characters.slice(0, 63).join("").trimEnd() + "…"
    : characters.join("") || DEFAULT_TOPIC_TITLE;
}

export type MessageStatus = "accepted" | "queued" | "streaming" | "final" | "failed" | "unknown" | "cancelled";

export const MAX_ATTACHMENTS = 10;
export const MAX_ATTACHMENT_BYTES = 5 * 1024 * 1024;
export const MAX_ATTACHMENT_TOTAL_BYTES = 6 * 1024 * 1024;
export const MAX_RECEIVED_ATTACHMENT_BYTES = 50 * 1024 * 1024;

export interface Attachment {
  attachment_id?: string;
  name: string;
  mime: string;
  size: number;
}

export type AttachmentUpload = Attachment & { content_base64: string };
export type AttachmentReference = Attachment & { sha256: string };

export function isAttachmentName(name: string): boolean {
  return !!name.trim() && name !== "." && name !== ".." && !/[\\/\p{Cc}]/u.test(name);
}

export function isAttachmentMime(value: string): boolean {
  return value.length <= 127 && /^[a-z0-9][a-z0-9.+_-]*\/[a-z0-9][a-z0-9.+_-]*$/u.test(value);
}

export const MAX_MESSAGE_PROCESS_STEPS = 64;
export const MAX_MESSAGE_PROCESS_TEXT_BYTES = 4096;

export type MessageProcessStep =
  | { kind: "reasoning" | "commentary"; text: string }
  | { kind: "tool"; id: string; name: string; status: "running" | "succeeded" | "failed" | "unknown" };

export interface ReplyStatus {
  warning?: string;
  progress?: string;
  review_summary?: string;
}

export interface Message {
  message_id: string;
  created_at?: string;
  role: "user" | "assistant";
  text: string;
  attachments?: Attachment[];
  status: MessageStatus;
  submission_id?: string;
  error?: string;
  process?: MessageProcessStep[];
  reply_status?: ReplyStatus;
}

export interface Control {
  control_id: string;
  kind: "approval" | "clarify";
  prompt: string;
  approval?: { command: string; description: string; edit?: true };
  choices: string[];
  multi_select?: boolean;
  submission_id?: string;
  // BFF 首次收到请求时，其前一条消息的 ID。null 表示请求在第一条消息之前。
  after_message_id?: string | null;
  status: "pending" | "responding" | "closed" | "unknown";
  answer?: string;
  error?: string;
}

export interface ModelSelection {
  provider: string;
  model: string;
}

export interface ModelSelectionRequest extends ModelSelection {
  global?: boolean;
  confirm?: string;
}

export interface ModelCatalog extends ModelSelection {
  providers: { id: string; name: string; models: string[] }[];
}

export const MAX_CLARIFY_CHOICE_BYTES = 32 * 1024;
export const MAX_CONTROL_ANSWER_BYTES = 192 * 1024;

export type ModelResult =
  | { type: "catalog"; catalog: ModelCatalog }
  | { type: "selected" | "deferred"; selection: ModelSelection; global?: boolean }
  | { type: "confirmation"; confirm: string; message: string };

export type ModelRequest =
  | { status: "pending" }
  | { status: "ok"; model_result: ModelResult }
  | { status: "error" | "unknown"; error: string };

export const reasoningEfforts = ["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"] as const;
export type ReasoningEffort = (typeof reasoningEfforts)[number];

export function isReasoningEffort(value: unknown): value is ReasoningEffort {
  return reasoningEfforts.some((effort) => effort === value);
}

export type ReasoningRequest =
  | { status: "pending" }
  | { status: "ok" }
  | { status: "error" | "unknown"; error: string };

export interface TopicDetail {
  topic: Topic;
  messages: Message[];
  controls: Control[];
  history_cursor?: string | null;
}

export const TOPIC_HISTORY_PAGE_SIZE = 40;

export interface TopicHistoryPage {
  messages: Message[];
  next_cursor: string | null;
}

export type PushNotificationData =
  | { inbox_id: string }
  | { topic_id: string; message_id: string };

export interface Skill {
  name: string;
  description?: string;
  category?: string;
}

export interface SessionStatus {
  activity: "idle" | "running" | "queued" | "unknown";
  model?: string;
  reasoning_effort?: ReasoningEffort;
  message_count?: number;
  context_usage?: { used: number; max?: number; estimated?: boolean };
}

export type TopicQueryData =
  | { kind: "commands"; commands: NativeCommand[] }
  | { kind: "skills"; skills: Skill[] }
  | { kind: "status"; status: SessionStatus }
  | { kind: "version"; version: string };

export interface TopicQuery {
  type: "topic_query";
  request_id: string;
  topic_id: string;
  profile_ref: string;
  session_id: string;
  kind: TopicQueryData["kind"];
  /** Send extended status fields only when the BFF requests them. */
  include_context?: true;
  include_reasoning?: true;
}

export interface NativeCommand {
  name: string;
  description: string;
  category: string;
  aliases: string[];
  args_hint?: string;
  subcommands?: string[];
  supported: boolean;
  unavailable_reason?: string;
}

export interface NativeCommandResult {
  output: string;
  queue_replacement?: { previous_submission_id: string; admission_id: string; submission_id: string; text: string };
  branch?: { topic_id: string; session_id: string; title: string; prefill?: string; history?: { role: "user" | "assistant"; text: string }[] };
  title?: string;
  session_id?: string;
  rewound_turns?: number;
  reset?: true;
  confirmation?: string;
  confirmation_once_only?: true;
  prefill?: string;
}

export const MAX_NATIVE_PROMPT_BYTES = 64 * 1024;

/** Text the user explicitly requested to submit, shared with the receipt validator. */
export function nativePromptArgument(command: string): string | undefined {
  const input = /^\/(queue|q|steer|s|rewind)[ \t]+(.+)$/iu.exec(command);
  if (!input) return;
  let argument = input[2].trim();
  switch (input[1].toLowerCase()) {
    case "rewind": {
      const edit = /^#[1-9][0-9]*[ \t]+(.+)$/u.exec(argument);
      return edit?.[1].trim() || undefined;
    }
    case "queue":
    case "q":
      if (/^add[ \t]+/iu.test(argument)) argument = argument.replace(/^add[ \t]+/iu, "").trim();
      else if (/^(?:list|add|rm|clear|move|edit|steer)(?:\s|$)/iu.test(argument)) return;
  }
  return argument || undefined;
}

/** Commands whose successful receipt may enqueue a follow-up user turn. */
export function isNativePromptCommand(command: string): boolean {
  return /^\/(?:goal|plan|learn|init|moa|blueprint|bp|retry)(?:[ \t]|$)/iu.test(command) || nativePromptArgument(command) !== undefined;
}

/** Manual compression uses Hermes' LLM-backed mutation deadline. */
export const COMPRESSION_TIMEOUT_MS = 11 * 60_000;
export const compressionCommand = /^\/(?:compress|compact)(?:[ \t]|$)/i;

export function isReadOnlyChatCommand(command: string): boolean {
  return /^\/(?:status|version|usage|context|whoami)[ \t]*$/i.test(command)
    || /^\/(?:help|commands)(?:[ \t]|$)/i.test(command);
}

export type NativeCommandRequest =
  | { status: "pending" }
  | { status: "ok"; native_result: NativeCommandResult }
  | { status: "error" | "unknown"; error: string };

export type TopicQueryResult = { type: "topic_query_result"; request_id: string } & (
  | { data: TopicQueryData }
  | { error: "unavailable" | "failed" | "too_large" }
);

export interface InboxItem {
  inbox_id: string;
  // 旧版服务端和移动端缓存可能缺少标题与配置档案。
  profile_id?: string;
  title?: string;
  text: string;
  attachments?: Attachment[];
  created_at: string;
}

export const MAX_INBOX_TEXT_BYTES = 128 * 1024;
export const MAX_INBOX_TITLE_BYTES = 256;

export function inboxTitle(text: string): string {
  const firstLine = text.split(/\r\n?|\n/u).find((line) => line.trim())?.trim().replace(/^#{1,6}(?:\s+|$)/u, "").trim();
  return firstLine ? topicTitlePreview(firstLine) : "新消息";
}

export interface InboxDelivery {
  delivery_id: string;
  profile_ref: string;
  session_id?: string;
  title?: string;
  text: string;
  attachments?: Attachment[];
  notice?: { kind: keyof ReplyStatus; sent_at: number };
}

export interface MobileNotice {
  type: "changed";
  topic_id?: string;
}

interface CommandEnvelope {
  type: "command";
  command_id: string;
  topic_id: string;
  profile_ref: string;
  session_id?: string;
}

export type Command = CommandEnvelope & (
  | { kind: "create"; body: { request_id: string } }
  | { kind: "submit"; body: { submission_id: string; text: string; display?: string; attachments?: AttachmentReference[]; steer_if_running?: true } }
  | { kind: "interrupt"; body: { submission_id: string } }
  | { kind: "respond"; body: { control_id: string; response_id: string; answer: string } }
  | { kind: "model_options"; body: Record<string, never> }
  | { kind: "select_model"; body: ModelSelectionRequest }
  | { kind: "select_reasoning"; body: { effort: ReasoningEffort | null } }
  | { kind: "native_command"; body: { command: string; approval?: "once" | "always"; confirmation_id?: string } }
  | { kind: "watch"; body: Record<string, never> }
);

export interface CommandResult {
  type: "command_result";
  command_id: string;
  status: "ok" | "error" | "unknown";
  session_id?: string;
  admission_id?: string;
  steering?: boolean;
  /** A lost canonical compression receipt cannot change the logical address used for new input. */
  stable_compression_route?: true;
  error?: string;
  control_status?: Control["status"];
  model_result?: ModelResult;
  native_result?: NativeCommandResult;
  /** Internal continuation, queued together with the slash command receipt. */
  native_prompt?: { text: string; display: string };
  /** 兼容升级前连接器队列中的标题回执。 */
  title?: string;
}

interface EventEnvelope {
  event_id: string;
  topic_id: string;
}

export interface DeliveryFrame extends InboxDelivery {
  type: "delivery";
  event_id: string;
}

export type ConnectorEvent =
  | (EventEnvelope & { type: "topic_title"; session_id: string; title: string })
  | (EventEnvelope & Pick<Message, "message_id" | "submission_id" | "text" | "process" | "attachments" | "reply_status"> & { type: "message"; status: "streaming" | "final" })
  | (EventEnvelope & { type: "submission"; submission_id: string; status: Exclude<MessageStatus, "accepted">; error?: string })
  | (EventEnvelope & Omit<Control, "answer" | "error" | "after_message_id"> & { type: "control" });

export type ConnectorFrame = CommandResult | ConnectorEvent | DeliveryFrame | TopicQueryResult | ManagementResult;
export type BridgeFrame = Command | { type: "ack"; id: string } | TopicQuery | ManagementRequest;

export interface AgentVersionInfo {
  current_version: string;
  availability: "available" | "current" | "held" | "external" | "unknown";
  install_method?: string;
  owner_profile?: string;
  target_version?: string;
  refresh_supported?: true;
  published_stable_version?: string;
  last_known_available_version?: string;
  rollback?: true;
}

export interface AgentUpdatePreview {
  version: AgentVersionInfo;
  message: string;
  confirm?: string;
}

export interface AgentUpdateStarted {
  action_id: string;
  already_running: boolean;
}

export interface AgentUpdateStatus {
  state: "idle" | "running" | "success" | "partial" | "failed" | "unknown";
  message: string;
}

export type ConfigPathSegment = string | number;

export type ConfigNodeKind =
  | "boolean"
  | "integer"
  | "number"
  | "string"
  | "enum"
  | "secret"
  | "string_list"
  | "object"
  | "map"
  | "object_list";

export type ConfigSecretState = "unset" | "set" | "env_ref";

export interface ConfigItemSchema {
  kind: Exclude<ConfigNodeKind, "object_list">;
  fields?: Omit<ConfigNode, "path" | "explicit" | "customized" | "value" | "secret_state" | "env_ref">[];
  options?: string[];
}

export interface ConfigNode {
  path: ConfigPathSegment[];
  key: string;
  kind: ConfigNodeKind;
  value?: unknown;
  default_value?: unknown;
  explicit: boolean;
  customized: boolean;
  secret_state?: ConfigSecretState;
  env_ref?: string;
  options?: string[];
  min?: number;
  max?: number;
  description?: string;
  title?: string;
  restart_required?: boolean;
  delegated?: "models" | "mcp";
  source: "schema" | "extra";
  children?: ConfigNode[];
  item_schema?: ConfigItemSchema;
  items?: ConfigNode[][];
  anchor_readonly?: boolean;
}

export interface ConfigSection {
  id: string;
  title?: string;
  delegated?: "models" | "mcp";
  customized_count: number;
  nodes: ConfigNode[];
}

export interface ProfileConfigDocument {
  revision: string;
  schema_source: "hermes" | "fallback";
  sections: ConfigSection[];
}

export type ConfigPatchOperation =
  | { op: "set"; path: ConfigPathSegment[]; value: unknown }
  | { op: "unset"; path: ConfigPathSegment[] }
  | { op: "set_secret"; path: ConfigPathSegment[]; value: string }
  | { op: "clear_secret"; path: ConfigPathSegment[] }
  | { op: "list_append"; path: ConfigPathSegment[]; value: Record<string, unknown> }
  | { op: "list_remove"; path: ConfigPathSegment[]; index: number };

export interface ProfileConfigPatch {
  revision: string;
  changes: ConfigPatchOperation[];
}

export interface ProfileConfigPatchResult {
  ok: true;
  revision: string;
  restart_required?: boolean;
}

export interface ProfileEnvEntry {
  key: string;
  category: string;
  label?: string;
  configured: boolean;
  referenced_in_config: boolean;
}

export interface ProfileEnvList {
  entries: ProfileEnvEntry[];
}

export const managementOperations = {
  "agent.version": "read", "agent.update.prepare": "read", "agent.update.apply": "write", "agent.update.status": "read",
  "nous.start": "write", "nous.poll": "read", "nous.cancel": "write",
  "cron.list": "read", "cron.runs": "read", "cron.create": "write", "cron.edit": "write",
  "cron.pause": "write", "cron.resume": "write", "cron.trigger": "write", "cron.remove": "write",
  "model.list": "read", "model.options": "read", "model.set": "write",
  "model.keys": "read", "model.key": "write", "model.key.remove": "write",
  "config.read": "read", "config.patch": "write",
  "env.list": "read", "env.set": "write", "env.remove": "write",
  "logs.read": "read", "logs.level": "write",
  "skill.list": "read", "skill.read": "read", "skill.create": "write", "skill.edit": "write",
  "skill.toggle": "write", "skill.install": "write",
  "mcp.list": "read", "mcp.add": "write", "mcp.edit": "write", "mcp.token": "write", "mcp.toggle": "write", "mcp.test": "read",
  "mcp.remove": "write", "mcp.catalog": "read", "mcp.install": "write", "action.status": "read",
} as const;

export type ManagementOperation = keyof typeof managementOperations;

export function isManagementOperation(value: unknown): value is ManagementOperation {
  return typeof value === "string" && Object.hasOwn(managementOperations, value);
}

export function managementTimeout(operation: ManagementOperation): number {
  return operation === "mcp.test" ? 45_000 : 28_000;
}

export interface ManagementRequest {
  type: "management_request";
  request_id: string;
  profile_ref: string;
  operation: ManagementOperation;
  input: Record<string, unknown>;
}

export type ManagementResult = { type: "management_result"; request_id: string } & (
  | { ok: true; data: unknown }
  | { ok: false; status: number; message: string }
);

export interface ApiSuccess<T> {
  data: T;
  request_id: string;
  server_time: string;
}

export interface ApiFailure {
  error: { code: string; message: string; retryable: boolean };
  request_id: string;
}
