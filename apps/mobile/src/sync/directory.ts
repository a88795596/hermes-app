import type { InboxItem, Profile, Topic, TopicDetail, WorkspaceDirectory } from "@hermes-mobile/protocol";
import type { WorkspaceRequest } from "./api";
import type { Cache } from "../db/cache";
import { isPermanentApiFailure } from "./api";

interface Capabilities {
  connector_online?: boolean;
  reasoning_supported?: boolean;
  attachments_supported?: boolean;
  native_commands_supported?: boolean;
  nous_login_supported?: boolean;
  directory_v2?: boolean;
}

export interface Directory extends Capabilities {
  profiles: Profile[];
  topics: Topic[];
  inbox: InboxItem[];
  inbox_index?: WorkspaceDirectory["inbox_index"];
  archived_ids?: string[];
}

export async function fetchDirectory(call: WorkspaceRequest, previous: Directory, topicsOnly: boolean): Promise<Directory> {
  if (topicsOnly && previous.directory_v2) {
    const topics = await call<Topic[]>("/directory/topics");
    return { ...previous, topics };
  }
  const status = await call<Capabilities>("/status");
  if (status.directory_v2) {
    const result = await call<WorkspaceDirectory>("/directory");
    return { ...result, inbox: [], ...status };
  }
  const [profiles, topics, inbox] = await Promise.all([
    call<Profile[]>("/profiles"), call<Topic[]>("/topics?include_archived=true"), call<InboxItem[]>("/inbox"),
  ]);
  return { profiles, topics, inbox, ...status, directory_v2: false };
}

export async function inboxDetail(call: WorkspaceRequest, cache: Cache, id: string, signal?: AbortSignal, legacy?: boolean) {
  const key = `inbox-detail:${id}`;
  try {
    const item = legacy ? (await call<InboxItem[]>("/inbox", { signal })).find((row) => row.inbox_id === id)
      : await call<InboxItem>(`/inbox/${encodeURIComponent(id)}`, { signal });
    if (!item || item.inbox_id !== id) throw new Error("找不到收件箱消息。");
    await cache.set(key, item).catch(() => {});
    return item;
  } catch (failure) {
    if (signal?.aborted || isPermanentApiFailure(failure)) throw failure;
    const saved = await cache.get<InboxItem>(key);
    if (saved) return saved;
    throw failure;
  }
}

export function indexPage<T extends { inbox_id: string; profile_id?: string }>(
  index: readonly T[], profile: string | undefined, unread: ReadonlySet<string> | undefined, count: number,
) {
  const ids: string[] = [];
  for (const row of index) {
    if ((profile && row.profile_id !== profile) || (unread && !unread.has(row.inbox_id))) continue;
    ids.push(row.inbox_id);
    if (ids.length > count) break;
  }
  return ids;
}

// The active conversation receives detail changes without refetching the directory.
export function withActivity(detail: TopicDetail, previous?: Topic): Topic {
  const { topic, controls, messages } = detail;
  const last = messages.findLast((row) => row.role === "user" && row.submission_id);
  const activity = controls.some((control) => control.status === "pending" || control.status === "responding") ? "waiting"
    : messages.some((row) => row.role === "user" && row.status === "streaming") ? "running"
      : messages.some((row) => row.role === "user" && (row.status === "accepted" || row.status === "queued")) ? "queued"
        : last?.status === "failed" ? "failed" : last?.status === "final" ? "completed"
          : !last && detail.history_cursor ? previous?.activity : undefined;
  return { ...topic, activity, last_submission_id: last?.submission_id ?? (detail.history_cursor ? previous?.last_submission_id : undefined) };
}

export function newlyCompleted(previous: Directory, next: Directory, visible: string | null) {
  if (!previous.directory_v2 || !next.directory_v2) return;
  const old = new Map(previous.topics.map((topic) => [topic.topic_id, topic]));
  return next.topics.find((topic) => {
    if (topic.topic_id === visible || topic.activity !== "completed" || !topic.last_submission_id) return false;
    const before = old.get(topic.topic_id);
    return before && (before.last_submission_id !== topic.last_submission_id
      || before.activity === "queued" || before.activity === "running" || before.activity === "waiting");
  });
}
