import { randomUUID } from "node:crypto";
import type { Command } from "@hermes-mobile/protocol";
import type { Store } from "./store.js";

type Route = { id: string; profile_ref: string; session_id: string };
const windowSize = 32;

// SQL 只取路由信息。归档不取消订阅，避免遗漏仍在运行的回复或待确认的请求。
export async function watchRoutes(store: Store, refs: Set<string>, current?: string) {
  const { rows } = await store.query<Route>(
    `SELECT id, profile_ref, session_id FROM topics t
     WHERE status = 'ready' AND session_id IS NOT NULL AND profile_ref = ANY($1)
     ORDER BY CASE
       WHEN EXISTS (SELECT 1 FROM commands c WHERE c.topic_id = t.id AND c.result IS NULL)
         OR EXISTS (SELECT 1 FROM submissions s WHERE s.topic_id = t.id AND s.data->>'status' IN ('accepted','queued','streaming'))
         OR EXISTS (SELECT 1 FROM controls k WHERE k.topic_id = t.id AND k.data->>'status' IN ('pending','responding')) THEN 0
       WHEN t.id = $2 THEN 1 WHEN archived THEN 3 ELSE 2 END, updated_at DESC, id`,
    [[...refs], current ?? null],
  );
  return rows;
}

export class WatchReplay {
  readonly #pending = new Map<string, Route>();
  readonly #priority = new Set<string>();
  readonly #watching = new Map<string, number>();
  #timer?: NodeJS.Timeout;

  constructor(private readonly receipts: boolean, private readonly send: (command: Command) => boolean,
    private readonly sessions: Map<string, string>, private readonly pump: () => void) {}

  start(routes: Route[]) {
    for (const route of routes) this.#pending.set(route.id, route);
    this.#drain();
    this.pump();
  }

  prioritize(id: string) {
    if (this.#pending.has(id)) this.#priority.add(id);
  }

  complete(commandId: string) {
    if (!this.#watching.delete(commandId)) return false;
    if (this.receipts && this.#pending.size && this.#watching.size <= windowSize / 2) {
      this.#drain();
      this.pump();
    }
    return true;
  }

  expired(now: number) {
    return this.receipts && [...this.#watching.values()].some(deadline => deadline < now);
  }

  close() {
    clearTimeout(this.#timer);
    this.#pending.clear();
    this.#watching.clear();
    this.#priority.clear();
  }

  #drain() {
    const count = this.receipts ? windowSize - this.#watching.size : windowSize;
    for (let i = 0; i < count && this.#pending.size; i++) {
      const id = this.#priority.values().next().value ?? this.#pending.keys().next().value!;
      const { profile_ref, session_id } = this.#pending.get(id)!;
      this.#priority.delete(id);
      this.#pending.delete(id);
      const command_id = randomUUID();
      // 重放期间可能先收到未确认的会话重置回执，不能用旧路由覆盖它。
      const session = this.sessions.get(id) ?? session_id;
      if (!this.send({ type: "command", command_id, topic_id: id, profile_ref, session_id: session, kind: "watch", body: {} })) return;
      this.sessions.set(id, session);
      this.#watching.set(command_id, Date.now() + 90_000);
    }
    // 旧版连接器不返回 watch 回执，按时间分批兼容。
    if (!this.receipts && this.#pending.size) {
      this.#timer = setTimeout(() => {
        this.#drain();
        this.pump();
      }, 250);
      this.#timer.unref();
    }
  }
}
