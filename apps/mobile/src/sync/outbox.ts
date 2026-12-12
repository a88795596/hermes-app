import type { AttachmentUpload, Message, Topic, TopicDetail } from "@hermes-mobile/protocol";
import type { Cache } from "../db/cache";
import { ApiError, isPermanentApiFailure, type WorkspaceRequest } from "./api";

export interface Pending {
  submission_id: string;
  topic_id: string;
  profile_id?: string;
  text: string;
  attachments?: AttachmentUpload[];
  created_at: number;
  error?: string;
}

export const pendingKey = (id: string) => `pending:${id}`;

interface Outbox {
  cache: Cache;
  call: WorkspaceRequest;
  active: () => boolean;
  ensureTopic: (id: string, profileId: string) => Promise<Topic>;
  load: (id: string) => Promise<TopicDetail | undefined>;
  loadLegacy: (id: string) => Promise<TopicDetail | undefined>;
  supportsReceipts: () => boolean;
  retry: (error: unknown) => void;
}

// Keep the original ID and payload across retries. Never remove the local row
// before a server projection has made it to this device's persistent cache.
export async function deliverPending({ cache, call, active, ensureTopic, load, loadLegacy, supportsReceipts, retry }: Outbox) {
  const entries = await cache.list<Pending>("pending:");
  entries.sort((a, b) => a.created_at - b.created_at);
  const waiting = new Set<string>();
  for (const item of entries) {
    if (!active()) return;
    const { submission_id: submission, topic_id: id } = item;
    if (item.error || waiting.has(id)) continue;
    const path = `/topics/${id}/submissions`;
    try {
      if (item.profile_id) {
        const topic = await ensureTopic(id, item.profile_id);
        if (topic.status === "error") {
          throw new ApiError(409, "TOPIC_CREATE_FAILED", topic.error ?? "Hermes 无法创建此会话。", false);
        }
      }
      await call<Message>(path, {
        method: "POST", body: { submission_id: submission, text: item.text,
          ...(item.attachments?.length && { attachments: item.attachments }) },
        timeoutMs: item.attachments?.length ? 60_000 : undefined,
      });
    } catch (failure) {
      if (!active()) return;
      if (failure instanceof ApiError && failure.code === "TOPIC_NOT_READY") {
        waiting.add(id);
        const next = await load(id);
        if (next?.topic.status !== "error") continue;
        await cache.set(pendingKey(submission), { ...item, error: next.topic.error ?? "Hermes 无法创建此会话。" });
        continue;
      }
      if (!isPermanentApiFailure(failure)) {
        retry(failure);
        break;
      }
      await cache.set(pendingKey(submission), { ...item, error: failure.message });
      continue;
    }
    const next = await load(id);
    const confirmed = (message: Message) => message.role === "user" && message.submission_id === submission;
    if (!active()) return;
    if (!next?.messages.some(confirmed)) {
      if (!next?.history_cursor) break;
      if (supportsReceipts()) {
        const receipt = await call<Message>(`${path}/${submission}`);
        if (!active() || !confirmed(receipt)) break;
        await cache.set(`submission-receipt:${submission}`, receipt);
      } else if (!(await loadLegacy(id))?.messages.some(confirmed)) break;
    }
    if (!active()) return;
    await cache.remove(pendingKey(submission));
  }
}
