import type { ConnectorFrame, Control, InboxDelivery, MessageProcessStep, ModelResult, NativeCommand, NativeCommandResult, ReplyStatus, SessionStatus } from "@hermes-mobile/protocol";
import { MAX_CLARIFY_CHOICE_BYTES, MAX_INBOX_TITLE_BYTES, MAX_MESSAGE_PROCESS_STEPS, MAX_MESSAGE_PROCESS_TEXT_BYTES, MAX_NATIVE_PROMPT_BYTES, MAX_TOPIC_TITLE_BYTES, reasoningEfforts } from "@hermes-mobile/protocol";
import { deliverySessionId, invalid, record, string, uuid } from "./validation.js";
import { receivedAttachmentReferences } from "./received-attachments.js";

const controlStatuses = ["pending", "responding", "closed", "unknown"] as const;

function approvalDetails(value: unknown, kind: Control["kind"], prompt: string): NonNullable<Control["approval"]> {
  const fields = record(value, ["command", "description", "edit"]);
  if (kind !== "approval" || (fields.edit !== undefined && fields.edit !== true)) invalid("审批详情无效。");
  const command = string(fields.command, "待审批命令", 64 * 1024, true);
  const description = string(fields.description, "审批说明", 64 * 1024, true);
  // 两种上游传输拼接旧版提示的顺序不同，详情必须能还原同一份请求。
  if (![[command, description], [description, command]].some((parts) => parts.filter(Boolean).join("\n").trim() === prompt.trim())) {
    invalid("审批详情与请求正文不一致。");
  }
  return { command, description, ...(fields.edit && { edit: true }) };
}

function option<const T extends string>(value: unknown, allowed: readonly T[]): T {
  if (typeof value !== "string" || !allowed.includes(value as T)) invalid("连接器的枚举值无效。");
  return value as T;
}

function contextUsage(value: unknown): NonNullable<SessionStatus["context_usage"]> {
  const { used, max, estimated } = record(value, ["used", "max", "estimated"]);
  if (typeof used !== "number" || !Number.isSafeInteger(used) || used < 0) invalid("上下文占用无效。");
  if (max !== undefined && (typeof max !== "number" || !Number.isSafeInteger(max) || max < 1 || used > max)) {
    invalid("上下文窗口大小无效。");
  }
  if (estimated !== undefined && typeof estimated !== "boolean") invalid("上下文估算标记无效。");
  return { used, ...(max !== undefined && { max }), ...(estimated !== undefined && { estimated }) };
}

function replyStatus(value: unknown): ReplyStatus {
  const { warning, progress, review_summary } = record(value, ["warning", "progress", "review_summary"]);
  if (warning === undefined && progress === undefined && review_summary === undefined) invalid("回复状态无效。");
  return {
    ...(warning === undefined ? {} : { warning: string(warning, "压缩警告", MAX_MESSAGE_PROCESS_TEXT_BYTES) }),
    ...(progress === undefined ? {} : { progress: string(progress, "回复进度", MAX_MESSAGE_PROCESS_TEXT_BYTES) }),
    ...(review_summary === undefined ? {} : { review_summary: string(review_summary, "自我改进回顾", MAX_MESSAGE_PROCESS_TEXT_BYTES) }),
  };
}

export function deliveryNotice(body: Record<string, unknown>): InboxDelivery["notice"] {
  if (body.notice === undefined) return;
  if (body.session_id === undefined || body.title !== undefined || body.attachments !== undefined) invalid("会话状态提示无效。");
  const { kind, sent_at } = record(body.notice, ["kind", "sent_at"]);
  if (typeof sent_at !== "number" || !Number.isSafeInteger(sent_at) || sent_at <= 0) invalid("会话状态提示时间无效。");
  string(body.text, "会话状态提示", MAX_MESSAGE_PROCESS_TEXT_BYTES);
  return { kind: option(kind, ["warning", "progress", "review_summary"]), sent_at };
}

function messageProcess(value: unknown): MessageProcessStep[] {
  if (!Array.isArray(value) || value.length > MAX_MESSAGE_PROCESS_STEPS) invalid("回复过程无效。");
  return value.map((entry) => {
    const kind = option(record(entry).kind, ["reasoning", "commentary", "tool"]);
    if (kind === "tool") {
      const tool = record(entry, ["kind", "id", "name", "status"]);
      return { kind, id: string(tool.id, "工具调用 ID", 512), name: string(tool.name, "工具名称", 256),
        status: option(tool.status, ["running", "succeeded", "failed", "unknown"]) };
    }
    const step = record(entry, ["kind", "text"]);
    return { kind, text: string(step.text, "过程文本", MAX_MESSAGE_PROCESS_TEXT_BYTES, true) };
  });
}

function modelResult(value: unknown): ModelResult {
  const body = record(value);
  if (body.type === "catalog") {
    const catalog = record(body.catalog, ["provider", "model", "providers"]);
    if (!Array.isArray(catalog.providers)) invalid("模型提供商列表无效。");
    return { type: "catalog", catalog: {
      provider: string(catalog.provider, "模型提供商", 256, true),
      model: string(catalog.model, "模型", 512, true),
      providers: catalog.providers.map((value: unknown) => {
        const row = record(value, ["id", "name", "models"]);
        if (!Array.isArray(row.models)) invalid("提供商的模型列表无效。");
        return { id: string(row.id, "提供商 ID", 256), name: string(row.name, "提供商名称", 256),
          models: row.models.map((model: unknown) => string(model, "模型 ID", 512)) };
      }),
    } };
  }
  if (body.type === "selected" || body.type === "deferred") {
    const selection = record(body.selection, ["provider", "model"]);
    if (body.global !== undefined && typeof body.global !== "boolean") invalid("模型默认设置回执无效。");
    return { type: body.type, ...(body.global === undefined ? {} : { global: body.global }), selection: {
      provider: string(selection.provider, "模型提供商", 256), model: string(selection.model, "模型", 512),
    } };
  }
  if (body.type === "confirmation") {
    const confirm = string(body.confirm, "模型确认凭证", 64);
    if (!/^[a-f0-9]{64}$/.test(confirm)) invalid("模型确认凭证无效。");
    return { type: "confirmation", confirm, message: string(body.message, "确认提示", 16 * 1024) };
  }
  invalid("模型结果无效。");
}

function nativeResult(value: unknown): NativeCommandResult {
  const body = record(value, ["output", "title", "session_id", "rewound_turns", "reset", "confirmation", "confirmation_once_only", "prefill", "branch", "queue_replacement"]);
  const replacement = body.queue_replacement === undefined ? undefined : record(body.queue_replacement,
    ["previous_submission_id", "admission_id", "submission_id", "text"]);
  const branch = body.branch === undefined ? undefined : record(body.branch, ["topic_id", "session_id", "title", "prefill", "history"]);
  let history: { role: "user" | "assistant"; text: string }[] | undefined;
  if (branch?.history !== undefined) {
    if (!Array.isArray(branch.history) || branch.history.length > 100) invalid("分支历史超出限制。");
    history = branch.history.map((row) => {
      const message = record(row, ["role", "text"]);
      return { role: option(message.role, ["user", "assistant"]), text: string(message.text, "分支历史正文", 128 * 1024) };
    });
    if (history.reduce((bytes, message) => bytes + Buffer.byteLength(message.text), 0) > 128 * 1024) invalid("分支历史超出限制。");
  }
  if (body.reset !== undefined && body.reset !== true) invalid("会话重置回执无效。");
  if (body.confirmation_once_only !== undefined && (body.confirmation_once_only !== true || body.confirmation === undefined)) {
    invalid("仅本次选项需要原生命令确认提示。");
  }
  if (body.rewound_turns !== undefined && (typeof body.rewound_turns !== "number" || !Number.isSafeInteger(body.rewound_turns)
    || body.rewound_turns < 0)) invalid("撤回轮数无效。");
  return { output: string(body.output, "命令输出", 256 * 1024, true),
    ...(replacement && { queue_replacement: { previous_submission_id: uuid(replacement.previous_submission_id, "原提交 ID"),
      admission_id: string(replacement.admission_id, "受理 ID", 512), submission_id: uuid(replacement.submission_id, "新提交 ID"),
      text: string(replacement.text, "排队正文", MAX_NATIVE_PROMPT_BYTES) } }),
    ...(branch && { branch: { topic_id: uuid(branch.topic_id, "分支话题 ID"), session_id: string(branch.session_id, "分支会话 ID", 512),
      title: string(branch.title, "分支标题", MAX_TOPIC_TITLE_BYTES),
      ...(history && { history }),
      ...(branch.prefill !== undefined && { prefill: string(branch.prefill, "分支草稿", MAX_NATIVE_PROMPT_BYTES) }) } }),
    ...(body.title === undefined ? {} : { title: string(body.title, "话题标题", MAX_TOPIC_TITLE_BYTES) }),
    ...(body.session_id === undefined ? {} : { session_id: string(body.session_id, "会话 ID", 512) }),
    ...(body.rewound_turns === undefined ? {} : { rewound_turns: body.rewound_turns as number }),
    ...(body.reset === true ? { reset: true } : {}),
    ...(body.confirmation_once_only === true ? { confirmation_once_only: true } : {}),
    ...(body.prefill === undefined ? {} : { prefill: string(body.prefill, "撤回的输入", MAX_NATIVE_PROMPT_BYTES) }),
    ...(body.confirmation === undefined ? {} : { confirmation: string(body.confirmation, "原生命令确认提示", 16 * 1024) }) };
}

function nativeCommands(value: unknown): NativeCommand[] {
  if (!Array.isArray(value) || value.length > 1024) invalid("命令目录无效。");
  return value.map((raw) => {
    const row = record(raw, ["name", "description", "category", "aliases", "args_hint", "subcommands", "supported", "unavailable_reason"]);
    if (typeof row.supported !== "boolean" || !Array.isArray(row.aliases) || row.aliases.length > 32) invalid("命令目录条目无效。");
    if (row.subcommands !== undefined && (!Array.isArray(row.subcommands) || row.subcommands.length > 64)) invalid("命令子选项无效。");
    return { name: string(row.name, "命令名称", 128), description: string(row.description, "命令描述", 8192, true),
      category: string(row.category, "命令分类", 128, true), aliases: row.aliases.map((alias) => string(alias, "命令别名", 128)),
      supported: row.supported,
      ...(row.args_hint === undefined ? {} : { args_hint: string(row.args_hint, "命令参数", 1024, true) }),
      ...(row.subcommands === undefined ? {} : { subcommands: (row.subcommands as unknown[]).map((item) => string(item, "命令子选项", 256)) }),
      ...(row.unavailable_reason === undefined ? {} : { unavailable_reason: string(row.unavailable_reason, "不可用原因", 2048, true) }) };
  });
}

export function connectorFrame(value: unknown): ConnectorFrame {
  const { type } = record(value);
  switch (type) {
    case "management_result": {
      const { request_id, ok, data, status, message } = record(value, ["type", "request_id", "ok", "data", "status", "message"]);
      const id = uuid(request_id, "请求 ID");
      if (ok === true && data !== undefined) return { type, request_id: id, ok, data };
      if (ok === false && typeof status === "number" && [400, 404, 409, 422, 429, 502, 503, 504].includes(status)) {
        return { type, request_id: id, ok, status, message: string(message, "错误提示", 2048) };
      }
      invalid("管理操作结果无效。");
    }
    case "command_result": {
      const body = record(value, ["type", "command_id", "status", "session_id", "admission_id", "error", "control_status", "model_result", "native_result", "native_prompt", "title", "steering", "stable_compression_route"]);
      if (body.steering !== undefined && body.steering !== true) invalid("连接器的插话结果标记无效。");
      if (body.stable_compression_route !== undefined && (body.stable_compression_route !== true || body.status !== "unknown")) {
        invalid("压缩请求的会话标记无效。");
      }
      const prompt = body.native_prompt === undefined ? undefined : record(body.native_prompt, ["text", "display"]);
      return { type, command_id: uuid(body.command_id, "命令 ID"), status: option(body.status, ["ok", "error", "unknown"]),
        ...(body.steering === true ? { steering: true } : {}),
        ...(body.stable_compression_route === true ? { stable_compression_route: true } : {}),
        ...(body.session_id === undefined ? {} : { session_id: string(body.session_id, "会话 ID", 512) }),
        ...(body.admission_id === undefined ? {} : { admission_id: string(body.admission_id, "受理 ID", 512) }),
        ...(body.error === undefined ? {} : { error: string(body.error, "错误提示", 1024) }),
        ...(body.control_status === undefined ? {} : { control_status: option(body.control_status, controlStatuses) }),
        ...(body.model_result === undefined ? {} : { model_result: modelResult(body.model_result) }),
        ...(body.native_result === undefined ? {} : { native_result: nativeResult(body.native_result) }),
        ...(prompt && { native_prompt: { text: string(prompt.text, "后续消息", MAX_NATIVE_PROMPT_BYTES),
          display: string(prompt.display, "显示文本", MAX_NATIVE_PROMPT_BYTES) } }),
        ...(body.title === undefined ? {} : { title: string(body.title, "话题标题", MAX_TOPIC_TITLE_BYTES) }) };
    }
    case "topic_query_result": {
      const body = record(value, ["type", "request_id", "data", "error"]);
      const request_id = uuid(body.request_id, "请求 ID");
      if (body.error !== undefined) {
        if (body.data !== undefined) invalid("查询失败时不能包含结果数据。");
        return { type, request_id, error: option(body.error, ["unavailable", "failed", "too_large"]) };
      }
      const data = record(body.data);
      if (data.kind === "commands") return { type, request_id, data: { kind: "commands", commands: nativeCommands(data.commands) } };
      if (data.kind === "skills" && Array.isArray(data.skills)) {
        const skills = data.skills.map((raw) => {
          const skill = record(raw, ["name", "description", "category"]);
          return {
            name: string(skill.name, "技能名称", 1024),
            ...(skill.description === undefined ? {} : { description: string(skill.description, "技能描述", 8192, true) }),
            ...(skill.category === undefined ? {} : { category: string(skill.category, "技能分类", 1024, true) }),
          };
        });
        return { type, request_id, data: { kind: "skills", skills } };
      }
      if (data.kind === "version") {
        return { type, request_id, data: { kind: "version", version: string(data.version, "Hermes 版本", 128) } };
      }
      if (data.kind !== "status") invalid("查询结果无效。");
      const status = record(data.status, ["activity", "model", "message_count", "context_usage", "reasoning_effort"]);
      const count = status.message_count;
      if (count !== undefined && (typeof count !== "number" || !Number.isSafeInteger(count) || count < 0)) {
        invalid("消息数量无效。");
      }
      return { type, request_id, data: { kind: "status", status: {
        activity: option(status.activity, ["idle", "running", "queued", "unknown"]),
        ...(status.model === undefined ? {} : { model: string(status.model, "模型", 512) }),
        ...(status.reasoning_effort === undefined ? {} : { reasoning_effort: option(status.reasoning_effort, reasoningEfforts) }),
        ...(count === undefined ? {} : { message_count: count }),
        ...(status.context_usage === undefined ? {} : { context_usage: contextUsage(status.context_usage) }),
      } } };
    }
    case "delivery": {
      const body = record(value, ["type", "event_id", "delivery_id", "profile_ref", "session_id", "title", "text", "attachments", "notice"]);
      const notice = deliveryNotice(body);
      const attachments = body.attachments === undefined ? undefined : receivedAttachmentReferences(body.attachments);
      return { type, event_id: uuid(body.event_id, "事件 ID"), delivery_id: uuid(body.delivery_id, "投递 ID"),
        ...(body.session_id === undefined ? {} : { session_id: deliverySessionId(body.session_id) }),
        ...(body.title === undefined ? {} : { title: string(body.title, "消息标题", MAX_INBOX_TITLE_BYTES) }),
        ...(attachments?.length ? { attachments } : {}),
        ...(notice ? { notice } : {}),
        profile_ref: string(body.profile_ref, "配置档案名称", 256), text: string(body.text, "消息正文", 256 * 1024, !!attachments?.length) };
    }
    case "topic_title": {
      const body = record(value, ["type", "event_id", "topic_id", "session_id", "title"]);
      return { type, event_id: uuid(body.event_id, "事件 ID"), topic_id: uuid(body.topic_id, "话题 ID"),
        session_id: string(body.session_id, "会话 ID", 512), title: string(body.title, "话题标题", MAX_TOPIC_TITLE_BYTES) };
    }
    case "message": {
      const body = record(value, ["type", "event_id", "topic_id", "message_id", "submission_id", "text", "status", "process", "attachments", "reply_status"]);
      return { type, event_id: uuid(body.event_id, "事件 ID"), topic_id: uuid(body.topic_id, "话题 ID"),
        message_id: uuid(body.message_id, "消息 ID"), text: string(body.text, "消息正文", 256 * 1024, true),
        status: option(body.status, ["streaming", "final"]),
        ...(body.process === undefined ? {} : { process: messageProcess(body.process) }),
        ...(body.reply_status === undefined ? {} : { reply_status: replyStatus(body.reply_status) }),
        ...(body.attachments === undefined ? {} : { attachments: receivedAttachmentReferences(body.attachments) }),
        ...(body.submission_id === undefined ? {} : { submission_id: uuid(body.submission_id, "提交 ID") }) };
    }
    case "submission": {
      const body = record(value, ["type", "event_id", "topic_id", "submission_id", "status", "error"]);
      return { type, event_id: uuid(body.event_id, "事件 ID"), topic_id: uuid(body.topic_id, "话题 ID"),
        submission_id: uuid(body.submission_id, "提交 ID"),
        status: option(body.status, ["queued", "streaming", "final", "failed", "cancelled", "unknown"]),
        ...(body.error === undefined ? {} : { error: string(body.error, "错误提示", 1024) }) };
    }
    case "control": {
      const body = record(value, ["type", "event_id", "topic_id", "control_id", "kind", "prompt", "choices", "status",
        "multi_select", "submission_id", "approval"]);
      if (!Array.isArray(body.choices) || body.choices.length > 30) invalid("交互请求的选项无效。");
      if (body.multi_select !== undefined && (body.kind !== "clarify" || typeof body.multi_select !== "boolean")) {
        invalid("交互请求的多选标记无效。");
      }
      const kind = option(body.kind, ["approval", "clarify"]);
      const prompt = string(body.prompt, "交互请求提示", 64 * 1024);
      return { type, event_id: uuid(body.event_id, "事件 ID"), topic_id: uuid(body.topic_id, "话题 ID"),
        control_id: uuid(body.control_id, "交互请求 ID"), kind, prompt,
        ...(body.approval === undefined ? {} : { approval: approvalDetails(body.approval, kind, prompt) }),
        choices: body.choices.map((choice) => string(choice, "交互请求选项", body.kind === "clarify" ? MAX_CLARIFY_CHOICE_BYTES : 1024)),
        status: option(body.status, controlStatuses),
        ...(body.multi_select === undefined ? {} : { multi_select: body.multi_select }),
        ...(body.submission_id === undefined ? {} : { submission_id: uuid(body.submission_id, "提交 ID") }) };
    }
    default: invalid("不支持此类连接器消息帧。");
  }
}
