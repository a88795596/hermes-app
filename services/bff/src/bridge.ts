import { randomUUID } from "node:crypto";
import { COMPRESSION_TIMEOUT_MS, compressionCommand, managementOperations, managementTimeout, MAX_ATTACHMENTS } from "@hermes-mobile/protocol";
import type { BridgeFrame, Command, ConnectorFrame, ManagementRequest, ManagementResult, TopicQuery, TopicQueryResult } from "@hermes-mobile/protocol";
import type { FastifyInstance } from "fastify";
import type { WebSocket } from "ws";
import { matchesToken, readBearer } from "./auth.js";
import { connectorFrame } from "./connector-frame.js";
import { frameFailure } from "./diagnostics.js";
import { WatchReplay, watchRoutes } from "./watch-replay.js";
import { applyDelivery, applyEvent, applyResult } from "./ingress.js";
import type { Store } from "./store.js";
import { ApiError, invalid, missing, record, uuid } from "./validation.js";

export function registerBridge(api: FastifyInstance, store: Store, refs: Set<string>, secret: string, changed: (topicId?: string) => void) {
  type ManagementCall = Omit<ManagementRequest, "type" | "request_id">;
  let focusedTopic: string | undefined;
  let active: {
    watches: WatchReplay;
    lastPong: number;
    socket: WebSocket;
    reasoning: boolean;
    nativeCommands: boolean;
    nousLogin: boolean;
    attachments: boolean;
    pump: () => void;
    query: (target: Omit<TopicQuery, "type" | "request_id">) => Promise<TopicQueryResult>;
    manage?: (call: ManagementCall) => Promise<unknown>;
  } | undefined;

  api.get("/internal/connector/v1/submissions/:id/attachments/:position", async (request, reply) => {
    if (!matchesToken(readBearer(request), secret)) throw new ApiError(401, "UNAUTHORIZED", "连接器凭证无效。");
    const params = record(request.params);
    const id = uuid(params.id, "提交 ID");
    const position = Number(params.position);
    if (!Number.isInteger(position) || position < 1 || position > MAX_ATTACHMENTS) missing("附件");
    const { rows: [attachment] } = await store.query<{ content: Buffer }>(`
      SELECT a.content FROM commands c JOIN topics t ON t.id = c.topic_id
      JOIN received_attachments a ON a.profile_ref = t.profile_ref
        AND a.id = (c.receipt->'attachments'->($2::int - 1)->>'attachment_id')::uuid
      WHERE c.id = $1 AND c.payload->>'kind' = 'submit' AND c.dispatched AND c.result IS NULL AND t.profile_ref = ANY($3)`,
    [id, position, [...refs]]);
    if (!attachment) missing("附件");
    return reply.type("application/octet-stream").header("X-Content-Type-Options", "nosniff").send(attachment.content);
  });

  api.get("/internal/connector/v1/events", {
    websocket: true,
    preValidation: async (request) => {
      if (!matchesToken(readBearer(request), secret)) throw new ApiError(401, "UNAUTHORIZED", "连接器凭证无效。");
    },
  }, (socket, request) => {
    if (active) {
      socket.close(1008, "已有连接器在线");
      return;
    }
    const sent = new Map<string, number>(); // Receipt deadlines, independent of WebSocket liveness.
    const sessions = new Map<string, string>();
    const reasoning = request.headers["x-hermes-mobile-reasoning"] === "1";
    const nativeCommands = request.headers["x-hermes-mobile-native-commands"] === "1";
    const attachments = request.headers["x-hermes-mobile-attachments"] === "1";
    const agentUpdate = request.headers["x-hermes-mobile-agent-update"] === "1";
    const profileConfig = request.headers["x-hermes-mobile-profile-config"] === "1";
    const queries = new Map<string, {
      kind: TopicQuery["kind"];
      finish: (result?: TopicQueryResult) => void;
    }>();
    const management = new Map<string, (result?: ManagementResult) => void>();
    let serial = Promise.resolve();
    let queuedFrames = 0;
    let pumping = false;
    let needsPump = false;
    let alive = true;
    const isCurrent = () => active?.socket === socket && socket.readyState === socket.OPEN;
    const send = (frame: BridgeFrame) => {
      if (!isCurrent()) return false;
      if (socket.bufferedAmount > 1024 * 1024) {
        socket.close(1013, "连接器接收过慢");
        return false;
      }
      socket.send(JSON.stringify(frame));
      return true;
    };
    const run = (task: () => Promise<void>, frame?: () => ConnectorFrame | undefined) => {
      serial = serial.then(async () => {
        if (isCurrent()) await task();
      }).catch((error: unknown) => {
        const rejected = error instanceof SyntaxError || error instanceof ApiError;
        api.log.warn(frameFailure(error, frame?.()), "处理连接器消息帧失败");
        socket.close(rejected ? 1008 : 1011, rejected ? "连接器消息帧无效" : "处理连接器消息失败");
      });
    };
    const pump = () => {
      needsPump = true;
      if (pumping) return;
      pumping = true;
      run(async () => {
        try {
          do {
            needsPump = false;
            const { rows } = await store.query<{ payload: Command; reasoning_required: boolean }>(
              `SELECT c.payload, (t.reasoning_effort IS NOT NULL OR t.reasoning_status IS NOT NULL) AS reasoning_required
               FROM commands c JOIN topics t ON t.id = c.topic_id
               WHERE c.result IS NULL AND t.profile_ref = ANY($1)
               ORDER BY c.position`, [[...refs]],
            );
            for (const { payload, reasoning_required } of rows) {
              if (sent.size >= 64 || !isCurrent()) break;
              if (sent.has(payload.command_id)) continue;
              if (!reasoning && (payload.kind === "select_reasoning" || (payload.kind === "submit" && reasoning_required))) continue;
              if (!nativeCommands && payload.kind === "native_command") continue;
              if (payload.session_id && sessions.get(payload.topic_id) !== payload.session_id) {
                watches.prioritize(payload.topic_id);
                continue;
              }
              if (!attachments && payload.kind === "submit" && payload.body.attachments) continue;
              await store.query("UPDATE commands SET dispatched = true WHERE id = $1 AND NOT dispatched", [payload.command_id]);
              if (send(payload)) {
                const budget = payload.kind === "native_command" && compressionCommand.test(payload.body.command)
                  ? COMPRESSION_TIMEOUT_MS + 90_000 : 90_000;
                sent.set(payload.command_id, Date.now() + budget);
              }
            }
          } while (needsPump && isCurrent());
        } finally {
          pumping = false;
        }
      });
    };
    const query = (target: Omit<TopicQuery, "type" | "request_id">) => {
      if (target.kind === "commands" && !nativeCommands) {
        throw new ApiError(503, "NATIVE_COMMANDS_UNAVAILABLE", "请更新 Hermes 连接器以使用原生命令。");
      }
      if (request.headers["x-hermes-mobile-topic-query"] !== "1") {
        throw new ApiError(503, "TOPIC_QUERY_UNAVAILABLE", "请更新 Hermes 连接器以使用此功能。");
      }
      if (queries.size >= 8) {
        throw new ApiError(429, "TOPIC_QUERY_BUSY", "请求过多，请稍后重试。");
      }
      return new Promise<TopicQueryResult>((resolve, reject) => {
        const request_id = randomUUID();
        const timer = setTimeout(() => {
          queries.delete(request_id);
          reject(new ApiError(504, "TOPIC_QUERY_TIMEOUT", "等待 Hermes 响应超时，请重试。"));
        }, 9_000);
        const finish = (result?: TopicQueryResult) => {
          clearTimeout(timer);
          queries.delete(request_id);
          if (result) resolve(result);
          else reject(new ApiError(503, "CONNECTOR_OFFLINE", "Hermes 连接器已断开，请重试。"));
        };
        queries.set(request_id, { kind: target.kind, finish });
        if (!send({ ...target, type: "topic_query", request_id })) finish();
      });
    };
    const manage = (call: ManagementCall) => {
      if (!isCurrent()) throw new ApiError(503, "MANAGEMENT_UNAVAILABLE", "请连接 Hermes 连接器后再使用管理功能。");
      if (call.operation.startsWith("agent.") && !agentUpdate) {
        throw new ApiError(503, "AGENT_UPDATE_UNAVAILABLE", "请更新 Hermes 连接器后再使用主机版本管理。");
      }
      if ((call.operation.startsWith("config.") || call.operation.startsWith("env.")) && !profileConfig) {
        throw new ApiError(503, "PROFILE_CONFIG_UNAVAILABLE", "请更新 Hermes 连接器后再使用配置编辑功能。");
      }
      if (management.size >= 16) throw new ApiError(429, "MANAGEMENT_BUSY", "Hermes 正在处理其他管理请求。");
      const request_id = randomUUID();
      const write = managementOperations[call.operation] === "write";
      return new Promise<unknown>((resolve, reject) => {
        const finish = (result?: ManagementResult, timedOut = false) => {
          management.delete(request_id);
          clearTimeout(timeout);
          if (result?.ok) resolve(result.data);
          else if (result) reject(new ApiError(result.status, "HERMES_MANAGEMENT_ERROR", result.message));
          else reject(new ApiError(timedOut ? 504 : 503, write ? "MANAGEMENT_UNCONFIRMED" : "MANAGEMENT_UNAVAILABLE",
            write ? "Hermes 无法确认此次更改。请先刷新查看当前状态，再重试。"
              : "连接器未返回响应，请刷新后重试。"));
        };
        const timeout = setTimeout(() => finish(undefined, true), managementTimeout(call.operation) + 4_000);
        timeout.unref();
        management.set(request_id, finish);
        try {
          if (!send({ type: "management_request", request_id, ...call })) finish();
        } catch {
          finish();
        }
      });
    };
    const watches = new WatchReplay(request.headers["x-hermes-mobile-watch-receipts"] === "1", send, sessions, pump);
    active = { socket, watches, lastPong: Date.now(), reasoning, nativeCommands, attachments, pump, query, nousLogin: request.headers["x-hermes-mobile-nous-login"] === "1",
      manage: request.headers["x-hermes-mobile-management"] === "1" ? manage : undefined };
    socket.on("pong", () => {
      alive = true;
      if (active?.socket === socket) active.lastPong = Date.now();
    });
    const heartbeat = setInterval(() => {
      if (!alive || watches.expired(Date.now()) || [...sent.values()].some((deadline) => Date.now() > deadline)) return socket.terminate();
      alive = false;
      if (isCurrent()) socket.ping();
    }, 25_000);
    heartbeat.unref();
    socket.once("close", () => {
      clearInterval(heartbeat);
      watches.close();
      for (const query of queries.values()) query.finish();
      for (const finish of management.values()) finish();
      if (active?.socket === socket) {
        active = undefined;
        changed();
      }
    });
    socket.on("error", () => socket.terminate());
    socket.on("message", (raw, isBinary) => {
      if (isBinary || queuedFrames >= 128) {
        socket.close(1008, "连接器消息格式无效");
        return;
      }
      queuedFrames += 1;
      if (queuedFrames === 32) socket.pause();
      let validated: ConnectorFrame | undefined;
      run(async () => {
        try {
          const frame = connectorFrame(JSON.parse(raw.toString()));
          validated = frame;
          if (frame.type === "topic_query_result") {
            const query = queries.get(frame.request_id);
            if (!query) return;
            if ("data" in frame && frame.data.kind !== query.kind) invalid("话题查询结果类型不匹配。");
            query.finish(frame);
          } else if (frame.type === "management_result") {
            management.get(frame.request_id)?.(frame);
          } else if (frame.type === "command_result") {
            if (watches.complete(frame.command_id)) return;
            if (!sent.has(frame.command_id)) {
              // 原连接丢失确认回执时，连接器可以重发结果。
              const { rowCount } = await store.query("SELECT id FROM commands WHERE id = $1 AND dispatched", [frame.command_id]);
              if (!rowCount) invalid("此命令未通过当前连接发送。");
            }
            const topic = await store.transaction((db) => applyResult(db, frame, refs));
            if (topic.session_id) sessions.set(topic.id, topic.session_id);
            if (frame.native_result?.branch) sessions.set(frame.native_result.branch.topic_id, frame.native_result.branch.session_id);
            sent.delete(frame.command_id);
            send({ type: "ack", id: frame.command_id });
            changed(topic.id);
            if (frame.native_result?.branch) changed(frame.native_result.branch.topic_id);
            pump();
          } else if (frame.type === "delivery") {
            // shortcut: 兼容旧连接器的队列，旧部署清空队列并升级后移除。
            const applied = await store.transaction((db) => applyDelivery(db, frame, refs));
            send({ type: "ack", id: frame.event_id });
            if (applied) changed();
          } else {
            const applied = await store.transaction((db) => applyEvent(db, frame, refs, sessions));
            send({ type: "ack", id: frame.event_id });
            if (applied) changed(frame.topic_id);
          }
        } finally {
          queuedFrames -= 1;
          if (queuedFrames === 16 && isCurrent()) socket.resume();
        }
      }, () => validated);
    });
    run(async () => {
      const routes = await watchRoutes(store, refs, focusedTopic);
      if (isCurrent()) watches.start(routes);
    });
    changed();
  });

  return {
    focus: (id: string) => {
      focusedTopic = id;
      active?.watches.prioritize(id);
    },
    heartbeatAge: () => active ? Math.max(0, Date.now() - active.lastPong) : null,
    online: () => active !== undefined && active.socket.readyState === active.socket.OPEN,
    reasoningSupported: () => active?.reasoning === true && active.socket.readyState === active.socket.OPEN,
    nativeCommandsSupported: () => active?.nativeCommands === true && active.socket.readyState === active.socket.OPEN,
    nousLoginSupported: () => !!active?.manage && active.nousLogin && active.socket.readyState === active.socket.OPEN,
    attachmentsSupported: () => active?.attachments === true && active.socket.readyState === active.socket.OPEN,
    pump: () => active?.pump(),
    async query(target: Omit<TopicQuery, "type" | "request_id">) {
      if (!refs.has(target.profile_ref)) invalid("Hermes 配置档案无效。");
      if (!active || active.socket.readyState !== active.socket.OPEN) {
        throw new ApiError(503, "CONNECTOR_OFFLINE", "请连接 Hermes 后重试。");
      }
      const result = await active.query(target);
      if ("data" in result) return result.data;
      if (result.error === "too_large") {
        throw new ApiError(502, "TOPIC_QUERY_TOO_LARGE", "Hermes 查询结果超出连接器的响应大小限制。");
      }
      if (result.error === "unavailable") {
        throw new ApiError(503, "TOPIC_QUERY_UNAVAILABLE", "此 Hermes 服务器暂不支持该功能。");
      }
      throw new ApiError(502, "TOPIC_QUERY_FAILED", {
        commands: "无法获取此 Hermes 配置档案的命令目录，请重试。",
        skills: "无法获取此 Hermes 配置档案的技能列表，请重试。",
        status: "无法读取此 Hermes 会话的状态，请重试。",
        version: "无法获取 Hermes 版本，请重试。",
      }[target.kind]);
    },
    manage(call: ManagementCall) {
      if (!active?.manage) throw new ApiError(503, "MANAGEMENT_UNAVAILABLE",
        "请为 Hermes 连接器配置控制台地址和令牌，连接后即可使用管理功能。");
      return active.manage(call);
    },
  };
}
