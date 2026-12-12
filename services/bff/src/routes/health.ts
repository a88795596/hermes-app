import type { ServiceHealth } from "@hermes-mobile/protocol";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { registerBridge } from "../bridge.js";
import { sqlState } from "../diagnostics.js";
import type { Store } from "../store.js";
import { ApiError } from "../validation.js";

type Queues = Pick<ServiceHealth, "pending_commands" | "oldest_command_age_ms" | "pending_pushes">;

export async function registerHealthRoute(app: FastifyInstance) {
  app.get("/health", () => ({ status: "ok" }));
}

export function registerReadinessRoutes(api: FastifyInstance, store: Store,
  bridge: Pick<ReturnType<typeof registerBridge>, "online" | "heartbeatAge">,
  authenticate: (request: FastifyRequest) => Promise<string>) {
  // 离线时仍可查看历史和排队发信。对外探针只反映数据库是否就绪。
  api.get("/ready", async (_request, reply) => {
    try {
      await store.query("SELECT 1 FROM commands, push_outbox, push_turn_outbox LIMIT 0");
      return { status: "ready" };
    } catch (error) {
      api.log.warn({ sqlstate: sqlState(error) }, "数据库未就绪");
      return reply.code(503).send({ status: "unavailable" });
    }
  });

  api.get("/mobile/v1/health", { onRequest: async (request) => {
    try {
      await authenticate(request);
    } catch (error) {
      if (error instanceof ApiError) throw error;
      api.log.warn({ sqlstate: sqlState(error) }, "无法验证设备凭据");
      throw new ApiError(503, "DATABASE_UNAVAILABLE", "数据库暂时不可用。");
    }
  } }, async (request, reply) => {
    const connector = { connector_online: bridge.online(), heartbeat_age_ms: bridge.heartbeatAge() };
    const response = (data: ServiceHealth) => ({ data, request_id: request.id, server_time: new Date().toISOString() });
    try {
      const { rows: [queues] } = await store.query<Queues>(`
        SELECT count(*)::int AS pending_commands,
          floor(extract(epoch FROM (now() - min(created_at))) * 1000)::float8 AS oldest_command_age_ms,
          ((SELECT count(*) FROM push_outbox) + (SELECT count(*) FROM push_turn_outbox))::int AS pending_pushes
        FROM commands WHERE result IS NULL`);
      return response({ database: "ok", ...connector, ...queues });
    } catch (error) {
      api.log.warn({ sqlstate: sqlState(error) }, "无法查询队列状态");
      return reply.code(503).send(response({ database: "unavailable", ...connector,
        pending_commands: null, oldest_command_age_ms: null, pending_pushes: null }));
    }
  });
}
