import type { MobileNotice } from "@hermes-mobile/protocol";
import type { RefObject } from "react";
import { ApiError, type WorkspaceRequest } from "./api";

interface LiveSync {
  origin: string;
  call: WorkspaceRequest;
  remoteTopic: RefObject<string | null>;
  revoked: RefObject<boolean>;
  syncNeedsRetry: RefObject<boolean>;
  outboxNeedsRetry: RefObject<boolean>;
  directoryLoad: RefObject<Promise<void> | undefined>;
  detailLoads: RefObject<ReadonlyMap<string, { task: Promise<unknown> }>>;
  loadDirectory: (topicsOnly: boolean) => Promise<void>;
  loadTopic: (id: string) => Promise<unknown>;
  flush: () => Promise<void>;
  syncWorkspace: () => Promise<void>;
  setLive: (live: boolean) => void;
  offline: () => void;
}

// Coalesce a burst of changes, but replay a notice received during an older fetch.
export function startLiveSync({ origin, call, remoteTopic, revoked, syncNeedsRetry, outboxNeedsRetry, directoryLoad,
  detailLoads, loadDirectory, loadTopic, flush, syncWorkspace, setLive, offline }: LiveSync) {
  let closed = false;
  let socket: WebSocket | undefined;
  let reconnect: ReturnType<typeof setTimeout> | undefined;
  let notice: ReturnType<typeof setTimeout> | undefined;
  let retry = 1000;
  let updateDirectory = false;
  const affected = new Set<string>();
  const abort = new AbortController();

  function schedule(topic?: string) {
    if (topic) affected.add(topic);
    else updateDirectory = true;
    if (notice) return;
    notice = setTimeout(() => {
      notice = undefined;
      const id = remoteTopic.current;
      if (updateDirectory || !id || [...affected].some((topic) => topic !== id)) {
        const existing = directoryLoad.current;
        if (existing) void existing.then(() => { if (!closed) schedule(); });
        else void loadDirectory(!updateDirectory && affected.size > 0);
      }
      if (id && (updateDirectory || affected.has(id))) {
        const existing = detailLoads.current.get(id)?.task;
        if (existing) void existing.then(() => { if (!closed) schedule(id); });
        else void loadTopic(id);
      }
      updateDirectory = false;
      affected.clear();
      if (outboxNeedsRetry.current) void flush();
    }, 200);
  }

  function backoff() {
    if (closed || revoked.current || reconnect) return;
    setLive(false);
    reconnect = setTimeout(() => {
      reconnect = undefined;
      void connect();
    }, retry);
    retry = Math.min(retry * 2, 15_000);
  }

  async function connect() {
    try {
      const { ticket } = await call<{ ticket: string }>("/ws-tickets", { method: "POST", signal: abort.signal });
      if (closed) return;
      const url = new URL("/mobile/v1/events", origin);
      url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
      url.searchParams.set("ticket", ticket);
      socket = new WebSocket(url.toString());
      socket.onopen = () => {
        if (closed) return;
        retry = 1000;
        setLive(true);
        void syncWorkspace();
      };
      socket.onmessage = (event) => {
        if (closed || typeof event.data !== "string") return;
        try {
          const value = JSON.parse(event.data) as MobileNotice | null;
          if (value?.type === "changed") schedule(typeof value.topic_id === "string" ? value.topic_id : undefined);
        } catch {
          syncNeedsRetry.current = true;
        }
      };
      socket.onerror = () => socket?.close();
      socket.onclose = backoff;
    } catch (failure) {
      if (!revoked.current && !closed && !(failure instanceof ApiError)) {
        syncNeedsRetry.current = true;
        offline();
      }
      backoff();
    }
  }

  void syncWorkspace();
  void connect();
  const poll = setInterval(() => {
    if (socket?.readyState !== WebSocket.OPEN || syncNeedsRetry.current) void syncWorkspace();
    else if (outboxNeedsRetry.current) void flush();
  }, 15_000);
  return () => {
    closed = true;
    setLive(false);
    abort.abort();
    clearInterval(poll);
    clearTimeout(reconnect);
    clearTimeout(notice);
    socket?.close();
  };
}
