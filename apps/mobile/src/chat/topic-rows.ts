import { topicTitlePreview, type Profile } from "@hermes-mobile/protocol";
import type { Pending, useWorkspace } from "../sync/use-workspace";
import { profileLabel } from "../ui/text";
import type { TopicListRow } from "./topic-list";

export function firstPendingByTopic(pending: Pending[]) {
  const pendingTopics = new Map<string, Pending>();
  for (const item of pending) {
    if ((pendingTopics.get(item.topic_id)?.created_at ?? Infinity) > item.created_at) {
      pendingTopics.set(item.topic_id, item);
    }
  }
  return pendingTopics;
}

type DirectoryRows = Pick<ReturnType<typeof useWorkspace>,
  "profiles" | "topics" | "archived_ids" | "pinned" | "draftItems">;

export function topicRows(workspace: DirectoryRows, pendingTopics: Map<string, Pending>, profile: Profile | undefined, archived: boolean) {
  const order = new Map(workspace.pinned.map((id, rank) => [id, rank]));
  const archivedIds = new Set(workspace.archived_ids);
  const rows: TopicListRow[] = workspace.topics
    .filter((item) => Boolean(item.archived) === archived && (archived || !profile || item.profile_id === profile.profile_id))
    .map((item) => ({
      id: item.topic_id, newProfileId: pendingTopics.get(item.topic_id)?.profile_id, title: item.title,
      pinned: !archived && order.has(item.topic_id),
      status: item.status === "creating" ? "创建中…" : item.status === "error" ? "创建失败"
        : pendingTopics.get(item.topic_id)?.error ? "发送失败"
        : item.activity && item.activity !== "completed" ? {
          queued: "排队中", waiting: "等待回应", running: "生成中…", failed: "执行失败",
        }[item.activity] : workspace.draftItems[item.topic_id] ? "草稿"
          : item.activity === "completed" ? "已完成" : "",
      created_at: item.created_at, updated_at: item.updated_at,
      profileLabel: archived && workspace.profiles.length > 1
        ? profileLabel(workspace.profiles.find((profile) => profile.profile_id === item.profile_id) ?? "") : undefined,
    }));
  if (!archived) {
    const remoteIds = new Set(workspace.topics.map((topic) => topic.topic_id));
    for (const item of pendingTopics.values()) {
      if (!item.profile_id || item.profile_id !== profile?.profile_id || remoteIds.has(item.topic_id) || archivedIds.has(item.topic_id)) continue;
      rows.push({ id: item.topic_id, newProfileId: item.profile_id, pinned: order.has(item.topic_id), title: topicTitlePreview(item.text || item.attachments?.[0]?.name || ""),
        status: item.error ? "发送失败" : "等待发送", created_at: item.created_at, updated_at: item.created_at });
    }
    for (const draft of Object.values(workspace.draftItems)) {
      if (!draft.profile_id || draft.profile_id !== profile?.profile_id || remoteIds.has(draft.topic_id)
        || pendingTopics.has(draft.topic_id) || archivedIds.has(draft.topic_id)) continue;
      rows.push({ id: draft.topic_id, newProfileId: draft.profile_id, title: topicTitlePreview(draft.text || "附件草稿"),
        pinned: order.has(draft.topic_id), status: "草稿", updated_at: draft.updated_at });
    }
    rows.sort((a, b) => (order.get(a.id) ?? order.size) - (order.get(b.id) ?? order.size));
  }
  return rows;
}
