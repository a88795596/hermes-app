import type { DisplaySettings } from "../chat/client-commands";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AppState } from "react-native";
import { randomUUID } from "expo-crypto";
import { compressionCommand } from "@hermes-mobile/protocol";
import type { AttachmentUpload, Control, Message, ModelRequest, ModelSelectionRequest, NativeCommandRequest, Profile, ProfilePreferencesUpdate, ReasoningEffort, ReasoningRequest, SessionStatus, Topic, TopicDetail, TopicHistoryPage } from "@hermes-mobile/protocol";
import type { Session } from "../auth/session";
import { openCache, type Cache } from "../db/cache";
import { selectProfile } from "../profiles/selection";
import { startLiveSync } from "./live-sync";
import { Drafts } from "./drafts";
import { fetchDirectory, inboxDetail, newlyCompleted, withActivity, type Directory } from "./directory";
import { deliverPending, pendingKey, type Pending } from "./outbox";
import { ApiError, isPermanentApiFailure, request } from "./api";
import { boundedDetail, bridgeHistory, localHistoryPage, prependHistory, recentHistory, type StreamHistory } from "./stream-history";

export type { Pending } from "./outbox";

const emptyDirectory: Directory = { profiles: [], topics: [], inbox: [] };
const inboxReadPrefix = "inbox-read:";
const topicKey = (id: string) => `topic:${id}`;
const recentKey = (id: string) => `recent-topic:${id}`;
const statusKey = (id: string) => `topic-status:${id}`;
interface CachedTopicStatus {
  reasoningSetting?: Topic["reasoning_status"] | ReasoningEffort;
  status: Omit<SessionStatus, "activity">;
}
async function savedStreamDetail(cache: Cache, id: string) {
  const detail = await cache.get<TopicDetail>(recentKey(id)) ?? await cache.get<TopicDetail>(topicKey(id));
  return detail && boundedDetail(detail);
}
const revokeError = (error: unknown) => error instanceof ApiError && error.status === 401;
const inactiveSubmission = new Set<Message["status"]>(["final", "failed", "unknown", "cancelled"]);
function activeStreamingIds(messages: Message[]) {
  const inactive = new Set<string>();
  for (const message of messages) {
    if (message.role === "user" && message.submission_id && inactiveSubmission.has(message.status)) {
      inactive.add(message.submission_id);
    }
  }
  return messages.filter((message) => message.status === "streaming"
    && !(message.role === "assistant" && message.submission_id && inactive.has(message.submission_id)))
    .map((message) => message.message_id).join(",");
}

export function useWorkspace(session: Session, routedTopicId: string | null, localTopic: boolean, streamProfile?: { profileId?: string }) {
  const [cache, setCache] = useState<Cache>();
  const draftStore = useRef<Drafts | undefined>(undefined);
  const [draftState, updateDrafts] = useState<Pick<Drafts, "items" | "files">>({ items: {}, files: {} });
  const [draftError, setDraftError] = useState<string>();
  const [missingFiles, setMissingFiles] = useState<string>();
  const [completion, setCompletion] = useState<Topic>();
  const dismissCompletion = useCallback(() => setCompletion(undefined), []);
  const [pinned, setPinned] = useState<string[]>([]);
  const [lastSync, setLastSync] = useState<number>();
  const [directory, setDirectory] = useState(emptyDirectory);
  const [readInboxIds, setReadInboxIds] = useState<ReadonlySet<string>>(new Set());
  const inboxIndex = directory.inbox_index ?? directory.inbox;
  const unreadInboxIds = useMemo(() => new Set(inboxIndex.map((item) => item.inbox_id).filter((id) => !readInboxIds.has(id))),
    [inboxIndex, readInboxIds]);
  const [infiniteFlow, updateInfiniteFlow] = useState(false);
  const [displaySettings, updateDisplaySettings] = useState<DisplaySettings>({});
  const [preferencesSaving, setPreferencesSaving] = useState(false);
  const preferenceWrite = useRef(false);
  const streamLoads = useRef(new Map<string, Promise<string>>());
  const streamPreparations = useRef(new Map<string, Promise<void>>());
  const [streamTopics, setStreamTopics] = useState<Record<string, { id: string; profileId: string }>>({});
  const streamProfileId = infiniteFlow && streamProfile ? selectProfile(directory.profiles, streamProfile.profileId)?.profile_id : undefined;
  const selectedStreamProfile = useRef(streamProfileId);
  const streamTopic = !routedTopicId && streamProfileId ? streamTopics[streamProfileId] : undefined;
  const topicId = routedTopicId ?? streamTopic?.id ?? null;
  const visibleStream = useRef(streamTopic);
  const currentDirectory = useRef(directory);
  const [historyByTopic, setHistoryByTopic] = useState<Record<string, StreamHistory>>({});
  const histories = useRef(historyByTopic);
  const topicDetails = useMemo(() => Object.fromEntries(Object.entries(historyByTopic)
    .map(([id, history]) => [id, history.detail])), [historyByTopic]);
  const updateHistory = useCallback((id: string, next: StreamHistory | undefined) => {
    const updated = { ...histories.current };
    if (next) updated[id] = next;
    else delete updated[id];
    histories.current = updated;
    setHistoryByTopic(updated);
  }, []);
  const detail = topicId ? topicDetails[topicId] : undefined;
  const currentTopic = detail?.topic ?? directory.topics.find((topic) => topic.topic_id === topicId);
  const reasoningSetting = currentTopic?.reasoning_status ?? currentTopic?.reasoning_effort;
  const [statusByTopic, setStatusByTopic] = useState<Record<string, CachedTopicStatus>>({});
  const [liveActivity, setLiveActivity] = useState<{
    topicId: string; streamingIds: string; activity: SessionStatus["activity"];
  }>();
  const [pending, setPending] = useState<Pending[]>([]);
  const [foreground, setForeground] = useState(AppState.currentState !== "background");
  const [network, setNetwork] = useState<"connecting" | "online" | "offline">("connecting");
  const [live, setLive] = useState(false);
  const [error, setError] = useState<string>();
  const [storageError, setStorageError] = useState<string>();
  const [streamStorageError, setStreamStorageError] = useState<string>();
  const [refreshing, setRefreshing] = useState(false);
  const [sessionEnded, setSessionEnded] = useState(false);
  const hasRemoteTopic = !(localTopic || streamTopic) || detail?.topic.topic_id === topicId
    || directory.topics.some((topic) => topic.topic_id === topicId);
  const remoteId = hasRemoteTopic ? topicId : null;
  const streamingIds = detail?.topic.topic_id === topicId ? activeStreamingIds(detail.messages) : "";
  const active = useRef(true);
  const visibleTopic = useRef(topicId);
  const remoteTopic = useRef(remoteId);
  const directoryLoad = useRef<Promise<void>>(undefined);
  const detailLoads = useRef(new Map<string, { recent: boolean; task: Promise<TopicDetail | undefined> }>());
  const outboxLoad = useRef<Promise<void>>(undefined);
  const manualRefresh = useRef<Promise<void>>(undefined);
  const outboxNeedsRetry = useRef(false);
  const syncNeedsRetry = useRef(false);
  const revoked = useRef(false);
  const signingOut = useRef(false);
  const messageWrites = useRef(0);

  useEffect(() => {
    active.current = true;
    let cancelled = false;
    let db: Cache | undefined;
    let drafts: Drafts | undefined;
    void openCache(session).then(async (opened) => {
      db = opened;
      if (cancelled) {
        await db.close();
        return;
      }
      // Render immutable snapshots so an edited draft invalidates memoized UI,
      // without duplicating attachment content or exposing mutable store maps.
      const publishDrafts = () => {
        if (!cancelled && drafts) updateDrafts({ items: { ...drafts.items }, files: { ...drafts.files } });
      };
      drafts = new Drafts(db, publishDrafts, (failure) => {
        if (!cancelled) setDraftError(failure === undefined ? undefined : "无法保存草稿，请检查本机存储空间。");
      });
      const [ended, savedPending, savedInfiniteFlow, savedDisplay, savedReadIds, pinnedTopics] = await Promise.all([
        db.get<boolean>("session-ended"),
        db.list<Pending>("pending:"),
        db.get<boolean>("infinite-flow"),
        db.get<DisplaySettings>("chat-display"),
        db.list<string>(inboxReadPrefix),
        db.get<string[]>("pinned-topics"),
        drafts.restore(),
      ]);
      if (ended) {
        revoked.current = true;
      } else {
        const savedDirectory = await db.get<Directory>("directory");
        if (!cancelled && savedDirectory) setDirectory(savedDirectory);
      }
      if (cancelled) return;
      setSessionEnded(Boolean(ended));
      updateInfiniteFlow(savedInfiniteFlow === true);
      updateDisplaySettings(savedDisplay ?? {});
      setPending(savedPending);
      setReadInboxIds(new Set(savedReadIds));
      setPinned(pinnedTopics ?? []);
      draftStore.current = drafts;
      publishDrafts();
      setCache(db);
    }).catch((failure: unknown) => {
      if (!cancelled) setStorageError(failure instanceof Error ? failure.message : "无法访问本地历史记录。");
    });
    return () => {
      cancelled = true;
      active.current = false;
      if (db) void (drafts?.flush() ?? Promise.resolve()).catch(() => {}).then(() => db?.close()).catch(() => {});
    };
  }, [session]);

  const draft = topicId ? draftState.items[topicId] : undefined;
  const restoreDraftFiles = useCallback(async (id: string) => {
    try {
      await draftStore.current?.loadFiles(id);
      if (active.current) setMissingFiles((current) => current === id ? undefined : current);
    } catch {
      if (active.current && visibleTopic.current === id) setMissingFiles(id);
    }
  }, []);
  useEffect(() => {
    if (cache && topicId && draft?.fileKey && !sessionEnded) void restoreDraftFiles(topicId);
  }, [cache, topicId, draft, sessionEnded, restoreDraftFiles]);
  const pinWrites = useRef(Promise.resolve());
  const togglePin = useCallback((id: string) => {
    const task = pinWrites.current.then(async () => {
      if (!cache || signingOut.current || revoked.current) throw new Error("无法保存置顶设置。");
      const current = await cache.get<string[]>("pinned-topics") ?? [];
      const next = current.includes(id) ? current.filter((key) => key !== id) : [id, ...current];
      await cache.set("pinned-topics", next);
      if (active.current && !revoked.current) setPinned(next);
    });
    pinWrites.current = task.catch(() => {});
    return task;
  }, [cache]);

  const markInboxRead = useCallback(async (ids: readonly string[]) => {
    if (!cache || !active.current || revoked.current || signingOut.current) throw new Error("无法访问本地收件箱。");
    messageWrites.current += 1;
    try {
      await cache.addToSet(inboxReadPrefix, ids);
      if (active.current && !revoked.current) {
        setReadInboxIds((current) => ids.every((id) => current.has(id)) ? current : new Set([...current, ...ids]));
      }
    } finally {
      messageWrites.current -= 1;
    }
  }, [cache]);

  useEffect(() => { currentDirectory.current = directory; }, [directory]);
  useEffect(() => { visibleStream.current = streamTopic; }, [streamTopic]);
  useEffect(() => { selectedStreamProfile.current = streamProfileId; }, [streamProfileId]);

  const storedTopic = directory.topics.find((topic) => topic.topic_id === streamTopic?.id);
  const invalidStream = !!storedTopic && (storedTopic.archived || storedTopic.profile_id !== streamTopic?.profileId)
    || !!streamTopic && !!directory.archived_ids?.includes(streamTopic.id);
  const restoreStream = useCallback(() => {
    const profileId = selectedStreamProfile.current;
    if (!cache || !profileId || !active.current || revoked.current || signingOut.current) return Promise.resolve(undefined);
    let task = streamLoads.current.get(profileId);
    if (!task) {
      task = (async () => {
        const key = `infinite-topic:${profileId}`;
        let id = await cache.get<string>(key);
        const topic = currentDirectory.current.topics.find((item) => item.topic_id === id);
        if (typeof id !== "string" || !id || currentDirectory.current.archived_ids?.includes(id) || topic?.archived || (topic && topic.profile_id !== profileId)) {
          if (!active.current || revoked.current || signingOut.current) throw new Error("设备会话已结束。");
          id = randomUUID();
          await cache.set(key, id);
        }
        return id;
      })().finally(() => { streamLoads.current.delete(profileId); });
      streamLoads.current.set(profileId, task);
    }
    return task.then((id) => {
      if (!active.current || revoked.current || selectedStreamProfile.current !== profileId) return;
      setStreamStorageError(undefined);
      setStreamTopics((current) => current[profileId]?.id === id ? current : { ...current, [profileId]: { id, profileId } });
      return { id, profileId };
    }).catch((failure: unknown) => {
      if (active.current && selectedStreamProfile.current === profileId) {
        syncNeedsRetry.current = true;
        setStreamStorageError(failure instanceof Error ? failure.message : "无法保存持续会话。");
      }
    });
  }, [cache]);

  useEffect(() => {
    if (!sessionEnded) void restoreStream();
  }, [invalidStream, restoreStream, sessionEnded, streamProfileId]);

  useEffect(() => {
    if (!cache || !streamProfileId || sessionEnded) return;
    let cancelled = false;
    const index = directory.profiles.findIndex((profile) => profile.profile_id === streamProfileId);
    const adjacent = directory.profiles.filter((_, i) => Math.abs(i - index) === 1);
    void Promise.all(adjacent.map(async ({ profile_id: profileId }) => {
      const id = await cache.get<string>(`infinite-topic:${profileId}`);
      if (typeof id !== "string" || !id) return;
      const saved = await savedStreamDetail(cache, id);
      const topic = directory.topics.find((item) => item.topic_id === id) ?? saved?.topic;
      if (cancelled || !active.current || revoked.current) return;
      if (directory.archived_ids?.includes(id) || topic?.archived || (topic && topic.profile_id !== profileId) || (saved && saved.topic.profile_id !== profileId)) {
        setStreamTopics((current) => {
          if (!current[profileId]) return current;
          const next = { ...current };
          delete next[profileId];
          return next;
        });
        return;
      }
      setStreamTopics((current) => current[profileId]?.id === id ? current : { ...current, [profileId]: { id, profileId } });
      if (saved && !histories.current[id]) updateHistory(id, recentHistory(saved));
    })).catch(() => { /* 相邻页预读失败不阻塞当前会话，选中后走正常恢复。 */ });
    return () => { cancelled = true; };
  }, [cache, directory.archived_ids, directory.profiles, directory.topics, sessionEnded, streamProfileId, updateHistory]);

  async function setInfiniteFlow(enabled: boolean) {
    if (!cache || revoked.current || signingOut.current) throw new Error("无法访问本地设置。");
    if (preferenceWrite.current) return;
    preferenceWrite.current = true;
    setPreferencesSaving(true);
    try {
      await cache.set("infinite-flow", enabled);
      if (active.current && !revoked.current) updateInfiniteFlow(enabled);
    } finally {
      preferenceWrite.current = false;
      if (active.current) setPreferencesSaving(false);
    }
  }

  useEffect(() => {
    const listener = AppState.addEventListener("change", (state) => {
      setForeground(state === "active");
      if (state !== "active") void draftStore.current?.flush().catch(() => setDraftError("无法保存草稿。"));
    });
    return () => listener.remove();
  }, []);

  const endSession = useCallback(async () => {
    revoked.current = true;
    setSessionEnded(true);
    await cache?.set("session-ended", true).catch((failure: unknown) => {
      if (active.current) setStorageError(failure instanceof Error ? failure.message : "无法保存本地会话状态。");
    });
  }, [cache]);

  const call = useCallback(async <T,>(
    path: string, options: Omit<NonNullable<Parameters<typeof request>[2]>, "token"> = {},
  ) => {
    if (revoked.current) throw new Error("此设备的会话已结束。");
    try {
      return await request<T>(session.origin, path, { token: session.token, ...options });
    } catch (error) {
      if (revokeError(error) && active.current && !revoked.current) {
        await endSession();
      }
      throw error;
    }
  }, [endSession, session]);

  const cachedStatus = topicId && !sessionEnded ? statusByTopic[topicId] : undefined;
  useEffect(() => {
    if (!cache || !topicId || sessionEnded || cachedStatus) return;
    let cancelled = false;
    void cache.get<CachedTopicStatus>(statusKey(topicId)).then((saved) => {
      if (!cancelled && saved) {
        setStatusByTopic((current) => current[topicId] ? current : { ...current, [topicId]: saved });
      }
    }).catch(() => { /* 顶栏仍可从在线查询恢复。 */ });
    return () => { cancelled = true; };
  }, [cache, cachedStatus, topicId, sessionEnded]);

  const pollingTopicId = foreground && !sessionEnded && network !== "offline" && directory.connector_online ? remoteId : null;

  const createTopic = useCallback((id: string, profileId: string, signal?: AbortSignal) => call<Topic>("/topics", {
    method: "POST", body: { request_id: id, profile_id: profileId }, signal,
  }), [call]);

  const readInboxItem = useCallback(async (id: string, signal?: AbortSignal) => {
    if (!cache || revoked.current) throw new Error("无法访问收件箱。");
    const modern = currentDirectory.current.directory_v2 ?? (await call<Directory>("/status", { signal })).directory_v2;
    return inboxDetail(call, cache, id, signal, !modern);
  }, [cache, call]);

  const loadDirectory = useCallback((topicsOnly = false) => {
    if (!cache || !active.current || revoked.current) return Promise.resolve();
    if (directoryLoad.current) return directoryLoad.current;
    const task = (async () => {
      try {
        const next = await fetchDirectory(call, currentDirectory.current, topicsOnly);
        if (!active.current || revoked.current) return;
        await cache.set("directory", next);
        if (!active.current || revoked.current) return;
        setNetwork("online");
        setLastSync(Date.now());
        const completed = newlyCompleted(currentDirectory.current, next, visibleTopic.current);
        if (completed) setCompletion(completed);
        currentDirectory.current = next;
        setDirectory(next);
      } catch (failure) {
        if (!active.current || revoked.current) return;
        if (!isPermanentApiFailure(failure)) syncNeedsRetry.current = true;
        if (!(failure instanceof ApiError)) setNetwork("offline");
        setError(failure instanceof Error ? failure.message : "无法刷新工作区。");
      } finally {
        directoryLoad.current = undefined;
      }
    })();
    directoryLoad.current = task;
    return task;
  }, [cache, call]);

  async function saveProfilePreferences(id: string, update: ProfilePreferencesUpdate) {
    if (!cache || revoked.current || signingOut.current) throw new Error("无法访问本地历史记录。");
    const profiles = await call<Profile[]>(`/profiles/${id}/preferences`, { method: "PUT", body: update });
    await directoryLoad.current;
    if (!active.current || revoked.current) return;
    setDirectory((current) => ({ ...current, profiles }));
    const save = (async () => {
      try {
        const saved = await cache.get<Directory>("directory") ?? directory;
        if (active.current && !revoked.current) await cache.set("directory", { ...saved, profiles });
      } catch (failure) {
        if (active.current) setStorageError(failure instanceof Error ? failure.message : "无法保存本地配置档案。");
      } finally {
        directoryLoad.current = undefined;
      }
    })();
    directoryLoad.current = save;
    await save;
    // 保存期间其他设备或插件可能已更新资料，再读取一次服务端的最新目录。
    await loadDirectory();
  }

  async function setTopicArchived(id: string, archived: boolean, newProfileId?: string) {
    if (!cache || revoked.current || signingOut.current) throw new Error("无法访问本地历史记录。");
    if (newProfileId && !directory.topics.some((topic) => topic.topic_id === id)) await createTopic(id, newProfileId);
    const next = await call<Topic>(`/topics/${id}/archive`, { method: "PUT", body: { archived } });
    await directoryLoad.current;
    if (!active.current || revoked.current) return;
    const applyArchive = (current: Directory): Directory => ({
      ...current,
      ...(current.archived_ids && {
        archived_ids: archived ? [id, ...current.archived_ids.filter((item) => item !== id)] : current.archived_ids.filter((item) => item !== id),
      }),
      topics: current.directory_v2 && archived ? current.topics.filter((topic) => topic.topic_id !== id)
        : current.topics.some((topic) => topic.topic_id === id)
          ? current.topics.map((topic) => topic.topic_id === id ? { ...topic, archived: next.archived } : topic)
          : [...current.topics, next],
    });
    // 与目录拉取共用写入顺序，确保已确认的归档状态可离线读取。
    const save = (async () => {
      try {
        const saved = await cache.get<Directory>("directory") ?? directory;
        if (active.current && !revoked.current) await cache.set("directory", applyArchive(saved));
      } catch (failure) {
        if (active.current) setStorageError(failure instanceof Error ? failure.message : "无法保存本地归档状态。");
      } finally {
        directoryLoad.current = undefined;
      }
    })();
    directoryLoad.current = save;
    await save;
    if (active.current && !revoked.current) {
      setDirectory(applyArchive);
      void loadDirectory();
    }
  }

  const loadTopic = useCallback((id: string, notificationSignal?: AbortSignal, recent = !notificationSignal) => {
    if (!cache || !active.current || revoked.current) return Promise.resolve(undefined);
    const existing = detailLoads.current.get(id);
    if (existing?.recent === recent && !notificationSignal) return existing.task;
    const request = (async () => {
      // 通知需要完成后的快照，等较早的同步落盘再读取。
      if (existing) await existing.task;
      if (!active.current || revoked.current || notificationSignal?.aborted) return;
      try {
        const snapshot = await call<TopicDetail>(`/topics/${id}${recent ? "?recent=1" : ""}`, { signal: notificationSignal });
        if (!active.current || revoked.current || notificationSignal?.aborted) return;
        if (snapshot.topic.topic_id !== id) throw new Error("找不到对应的会话。");
        const next = recent ? boundedDetail(snapshot) : snapshot;
        if (next !== snapshot) await cache.set(topicKey(id), snapshot);
        await cache.set(recent ? recentKey(id) : topicKey(id), next);
        if (active.current && !revoked.current) {
          setNetwork((current) => current === "offline" ? "online" : current);
          if (recent) {
            const previous = histories.current[id];
            let history = recentHistory(next, previous);
            // Reconnect may have moved a whole window. Bridge at most one page
            // for a reader who already opened history, and only join at a shared row.
            if (previous && (previous.messages.length || previous.loading) && next.history_cursor
              && !next.history_cursor.startsWith("local:") && !history.messages.length && !history.loading) {
              try {
                const page = await call<TopicHistoryPage>(`/topics/${id}/history?before=${encodeURIComponent(next.history_cursor)}`);
                const latest = histories.current[id];
                if (latest) history = bridgeHistory(next, latest, page);
              } catch { /* The fresh cursor still covers the gap when the reader scrolls. */ }
            }
            if (!active.current || revoked.current) return;
            updateHistory(id, history);
          } else {
            updateHistory(id, recentHistory(next));
          }
          setLastSync(Date.now());
          setDirectory((current) => {
            const topic = current.topics.find((topic) => topic.topic_id === id);
            const updated = withActivity(next, topic);
            if (!topic || (topic.updated_at && updated.updated_at && topic.updated_at > updated.updated_at)
              || (topic.title === updated.title && topic.status === updated.status && topic.updated_at === updated.updated_at
                && topic.activity === updated.activity && topic.last_submission_id === updated.last_submission_id)) return current;
            return { ...current, topics: current.topics.map((entry) => entry.topic_id === id ? { ...updated, archived: topic.archived } : entry) };
          });
        }
        return next;
      } catch (failure) {
        if (!active.current || revoked.current || notificationSignal?.aborted) return;
        if (failure instanceof ApiError && failure.status === 404) {
          setStatusByTopic((current) => { const next = { ...current }; delete next[id]; return next; });
          updateHistory(id, undefined);
          await Promise.all([cache.remove(topicKey(id)), cache.remove(recentKey(id)), cache.remove(statusKey(id))]).catch(() => {});
        }
        if (visibleTopic.current === id) {
          if (!isPermanentApiFailure(failure)) syncNeedsRetry.current = true;
          if (!(failure instanceof ApiError)) setNetwork("offline");
          setError(failure instanceof Error ? failure.message : "无法刷新话题。");
        }
        throw failure;
      }
    })();
    const task = request.catch(() => undefined).finally(() => {
      if (detailLoads.current.get(id)?.task === task) detailLoads.current.delete(id);
    });
    detailLoads.current.set(id, { recent, task });
    return notificationSignal ? request : task;
  }, [cache, call, updateHistory]);

  useEffect(() => {
    setLiveActivity((current) => current?.topicId === pollingTopicId ? current : undefined);
    if (!cache || !pollingTopicId) return;
    const db = cache;
    const abort = new AbortController();
    const id = pollingTopicId;
    let lastSaved: string | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let failures = 0;
    let idleSyncs = 0;
    let delay = 3000;
    async function poll() {
      try {
        const { activity, ...status } = await call<SessionStatus>(`/topics/${id}/status`, { signal: abort.signal });
        if (abort.signal.aborted || revoked.current) return;
        failures = 0;
        delay = activity === "idle" && !streamingIds ? 15_000 : 3000;
        setLiveActivity({ topicId: id, streamingIds, activity });
        const reading = { reasoningSetting, status };
        const serialized = JSON.stringify(reading);
        if (serialized !== lastSaved) {
          setStatusByTopic((current) => ({ ...current, [id]: reading }));
          await db.set(statusKey(id), reading);
          lastSaved = serialized;
        }
        if (activity === "idle" && streamingIds && idleSyncs < 3) {
          idleSyncs += 1;
          void loadTopic(id);
        }
      } catch (failure) {
        if (abort.signal.aborted || revoked.current) return;
        if (failure instanceof ApiError && failure.code === "CONNECTOR_OFFLINE") {
          void loadDirectory();
        } else if (!(failure instanceof ApiError)) {
          failures += 1;
          delay = 3000;
          if (failures >= 2) {
            syncNeedsRetry.current = true;
            setNetwork("offline");
            setError(failure instanceof Error ? failure.message : "无法连接服务器，请检查网络和服务器地址。");
          }
        }
        // 单次查询失败保留最后确认的状态，下一次轮询会重试。
      } finally {
        if (!abort.signal.aborted) timer = setTimeout(poll, delay);
      }
    }
    void poll();
    return () => { abort.abort(); clearTimeout(timer); };
  }, [cache, call, loadDirectory, loadTopic, pollingTopicId, reasoningSetting, streamingIds]);

  const loadOlderHistory = useCallback(async (id: string) => {
    const current = histories.current[id];
    if (!current?.cursor || current.loading || !cache || !active.current || revoked.current || visibleTopic.current !== id) return;
    const before = current.cursor;
    const key = `history-page:${id}:${before}`;
    updateHistory(id, { ...current, loading: true, error: undefined });
    try {
      let page: TopicHistoryPage;
      if (before.startsWith("local:")) {
        const saved = await cache.get<TopicDetail>(topicKey(id));
        if (!saved) throw new Error("无法读取本地历史消息。");
        page = localHistoryPage(saved.messages, Number(before.slice(6)));
      } else {
        try {
          page = await call<TopicHistoryPage>(`/topics/${id}/history?before=${encodeURIComponent(before)}`);
          if (!active.current || revoked.current) return;
          await cache.set(key, page).catch(() => {});
        } catch (failure) {
          if (!active.current || revoked.current || isPermanentApiFailure(failure)) throw failure;
          const saved = await cache.get<TopicHistoryPage>(key);
          if (!saved) throw failure;
          page = saved;
        }
      }
      const latest = histories.current[id];
      if (active.current && !revoked.current && latest?.loading && latest.cursor === before) {
        updateHistory(id, prependHistory(latest, page));
      }
    } catch (failure) {
      const latest = histories.current[id];
      if (active.current && !revoked.current && latest?.loading && latest.cursor === before) {
        updateHistory(id, { ...latest, loading: false, error: failure instanceof Error ? failure.message : "无法加载历史消息。" });
      }
    }
  }, [cache, call, updateHistory]);

  const readFullTopic = useCallback(async (id: string) => {
    if (visibleTopic.current === id) {
      await detailLoads.current.get(id)?.task;
      const history = histories.current[id];
      if (active.current && !revoked.current && history && !history.hasMore && visibleTopic.current === id) {
        return { ...history.detail, messages: [...history.messages, ...history.detail.messages], history_cursor: null };
      }
    }
    try {
      const detail = await call<TopicDetail>(`/topics/${id}`);
      if (detail.topic.topic_id !== id) throw new Error("找不到对应的会话。");
      return detail;
    } catch (failure) {
      if (!active.current || revoked.current || isPermanentApiFailure(failure)) throw failure;
      const full = await cache?.get<TopicDetail>(topicKey(id));
      const history = histories.current[id];
      if (!history) {
        if (full) return full;
        throw failure;
      }
      const messages = new Map((full?.messages ?? []).map((row) => [row.message_id, row]));
      for (const row of history.messages) messages.set(row.message_id, row);
      for (const row of history.detail.messages) messages.set(row.message_id, row);
      return { ...history.detail, messages: [...messages.values()] };
    }
  }, [cache, call]);

  const readNotificationTopic = useCallback(async (id: string, signal: AbortSignal, target?: string) => {
    if (target) {
      const page = await loadTopic(id, signal, true);
      if (!page?.history_cursor || page.messages.some((row) => row.message_id === target)) return page;
    }
    return loadTopic(id, signal, false);
  }, [loadTopic]);

  const restoreNotificationStream = useCallback(async (detail: TopicDetail) => {
    const { topic } = detail;
    if (!infiniteFlow || topic.archived
      || !currentDirectory.current.profiles.some((profile) => profile.profile_id === topic.profile_id)) return false;
    const id = await cache?.get<string>(`infinite-topic:${topic.profile_id}`).catch(() => undefined);
    if (id !== topic.topic_id || !active.current || revoked.current) return false;
    const profileId = topic.profile_id;
    // Keep a notification's target visible even if it predates the recent window.
    updateHistory(id, recentHistory(detail));
    setStreamTopics((current) => current[profileId]?.id === id ? current : { ...current, [profileId]: { id, profileId } });
    return true;
  }, [cache, infiniteFlow, updateHistory]);

  const prepareTopic = useCallback(async (id: string, profileId: string, signal?: AbortSignal, recent = true) => {
    let topic = await createTopic(id, profileId, signal);
    for (let tries = 0; topic.status === "creating" && tries < 20; tries += 1) {
      await new Promise((resolve) => setTimeout(resolve, 500));
      signal?.throwIfAborted();
      topic = (await call<TopicDetail>(`/topics/${id}?recent=1`, { signal })).topic;
    }
    await loadTopic(id, undefined, recent);
    if (topic.status !== "ready") throw new Error(topic.error ?? "Hermes 会话尚未就绪，请稍后重试。");
  }, [call, createTopic, loadTopic]);

  const prepareStream = useCallback(async () => {
    const stream = await restoreStream();
    if (!cache || !stream || !active.current || revoked.current || signingOut.current) return Promise.resolve();
    const existing = streamPreparations.current.get(stream.id);
    if (existing) return existing;
    const task = (async () => {
      const saved = await savedStreamDetail(cache, stream.id);
      if (!active.current || revoked.current || signingOut.current || saved?.topic.status === "ready") return;
      await prepareTopic(stream.id, stream.profileId, undefined, true);
    })().catch((failure: unknown) => {
      if (active.current && !revoked.current && visibleStream.current?.id === stream.id) {
        syncNeedsRetry.current = true;
        setError(failure instanceof Error ? failure.message : "无法创建持续会话，请下拉重试。");
      }
    }).finally(() => { streamPreparations.current.delete(stream.id); });
    streamPreparations.current.set(stream.id, task);
    return task;
  }, [cache, prepareTopic, restoreStream]);

  useEffect(() => {
    visibleTopic.current = topicId;
    setCompletion((current) => current?.topic_id === topicId || !foreground ? undefined : current);
    remoteTopic.current = remoteId;
    setError(undefined);
    if (!cache || !topicId || sessionEnded) return;
    let cancelled = false;
    void (async () => {
      try {
        const saved = await savedStreamDetail(cache, topicId);
        if (!cancelled && saved && !histories.current[topicId]) updateHistory(topicId, recentHistory(saved));
      } catch (failure) {
        if (!cancelled) setError(failure instanceof Error ? failure.message : "无法读取本地历史记录。");
      }
      if (!cancelled && foreground && remoteId) await loadTopic(remoteId);
    })();
    return () => { cancelled = true; };
  }, [cache, foreground, loadTopic, remoteId, sessionEnded, streamTopic, topicId, updateHistory]);

  useEffect(() => {
    if (foreground && !sessionEnded && network === "online" && directory.connector_online) void prepareStream();
  }, [directory.connector_online, foreground, network, prepareStream, sessionEnded, streamTopic?.id]);

  const flush = useCallback(() => {
    if (!cache || !foreground || !active.current || revoked.current) return Promise.resolve();
    if (outboxLoad.current) return outboxLoad.current;
    const task = (async () => {
      try {
        await deliverPending({
          cache, call, active: () => active.current && !revoked.current,
          ensureTopic: async (id, profile) => (await savedStreamDetail(cache, id))?.topic ?? createTopic(id, profile),
          load: async (id) => {
            await detailLoads.current.get(id)?.task;
            return loadTopic(id);
          },
          loadLegacy: (id) => loadTopic(id, undefined, false),
          supportsReceipts: () => !!currentDirectory.current.directory_v2,
          retry(failure) {
            syncNeedsRetry.current = true;
            if (!(failure instanceof ApiError)) {
              setNetwork("offline");
              setError(failure instanceof Error ? failure.message : "无法发送消息。");
            }
          },
        });
      } catch (failure) {
        if (active.current && !revoked.current) {
          setError(failure instanceof Error ? failure.message : "无法更新待发送的消息。");
        }
      } finally {
        try {
          if (active.current && !revoked.current) {
            outboxNeedsRetry.current = false;
            const saved = await cache.list<Pending>("pending:");
            outboxNeedsRetry.current ||= saved.some((item) => !item.error);
            setPending(saved);
          }
        } catch (failure) {
          if (active.current) {
            outboxNeedsRetry.current = true;
            setStorageError(failure instanceof Error ? failure.message : "无法访问本地待发送的消息。");
          }
        }
        outboxLoad.current = undefined;
      }
    })();
    outboxLoad.current = task;
    return task;
  }, [cache, call, createTopic, foreground, loadTopic]);

  const syncWorkspace = useCallback(async () => {
    syncNeedsRetry.current = false;
    setError(undefined);
    const id = remoteTopic.current;
    await Promise.all([loadDirectory(), id ? loadTopic(id) : undefined]);
    await prepareStream();
    await flush();
  }, [flush, loadDirectory, loadTopic, prepareStream]);

  function refresh() {
    if (manualRefresh.current) return manualRefresh.current;
    setRefreshing(true);
    const task = syncWorkspace().finally(() => {
      manualRefresh.current = undefined;
      if (active.current) setRefreshing(false);
    });
    manualRefresh.current = task;
    return task;
  }

  useEffect(() => {
    if (!cache || !foreground || sessionEnded) return;
    return startLiveSync({ origin: session.origin, call, remoteTopic, revoked, syncNeedsRetry, outboxNeedsRetry,
      directoryLoad, detailLoads, loadDirectory, loadTopic, flush, syncWorkspace, setLive, offline: () => setNetwork("offline") });
  }, [cache, call, flush, foreground, loadDirectory, loadTopic, session.origin, sessionEnded, syncWorkspace]);

  async function enqueue(item: Pending) {
    if (!cache || revoked.current || signingOut.current) throw new Error("无法访问本地历史记录。");
    messageWrites.current += 1;
    try {
      if (!draftStore.current) throw new Error("无法读取草稿。");
      await draftStore.current.enqueue(item);
      setPending((current) => [...current.filter((row) => row.submission_id !== item.submission_id), item]);
      if (outboxLoad.current) outboxNeedsRetry.current = true;
      void (outboxLoad.current ?? Promise.resolve()).then(flush);
    } finally {
      messageWrites.current -= 1;
    }
  }

  async function editPending(item: Pending) {
    if (!draftStore.current || revoked.current || signingOut.current) throw new Error("无法修改待发消息。");
    messageWrites.current += 1;
    try {
      await draftStore.current.editPending(item);
      setPending((current) => current.filter((row) => row.submission_id !== item.submission_id));
    } finally {
      messageWrites.current -= 1;
    }
  }

  async function discard(item: Pending) {
    if (!cache || !item.error) return;
    await cache.remove(pendingKey(item.submission_id));
    setPending((current) => current.filter((row) => row.submission_id !== item.submission_id));
  }

  async function finishSession(onSignOut: () => Promise<void>, discardIds: readonly string[] = []) {
    if (!cache) throw new Error("需要能够访问本地待发送的消息才能退出。");
    if (signingOut.current || messageWrites.current || preferenceWrite.current || streamLoads.current.size) throw new Error("正在保存消息或设置，请稍后重试。");
    signingOut.current = true;
    try {
      const savedPending = await cache.list<Pending>("pending:");
      if (savedPending.some((item) => !revoked.current || !discardIds.includes(item.submission_id))) {
        setPending(savedPending);
        throw new Error(revoked.current ? "请先查看待发送的消息，再重新配对。" : "请先处理待发送的消息，再退出登录。");
      }
      if (!revoked.current) {
        try {
          await request<void>(session.origin, "/auth/session", { method: "DELETE", token: session.token });
        } catch (failure) {
          if (!revokeError(failure)) throw failure;
        }
        await endSession();
      }
      await pinWrites.current;
      await draftStore.current?.flush();
      await cache.clear();
      await onSignOut();
    } finally {
      signingOut.current = false;
    }
  }

  async function answer(control: Control, response_id: string, answer: string) {
    await call(`/controls/${control.control_id}/responses`, { method: "POST", body: { response_id, answer } });
    const id = visibleTopic.current;
    if (id) await loadTopic(id);
  }

  async function waitForRequest<T extends Exclude<ModelRequest | ReasoningRequest | NativeCommandRequest, { status: "pending" }>>(
    path: string, requestId: string, input: object | undefined, signal: AbortSignal, longRunning = false,
  ) {
    await call(path, { method: "POST", body: { request_id: requestId, ...input }, signal });
    for (let tries = 0; longRunning || tries < 50; tries += 1) {
      signal.throwIfAborted();
      const result = await call<T | { status: "pending" }>(`${path}/${requestId}`, { signal });
      if (result.status !== "pending") return result;
      await new Promise((resolve) => setTimeout(resolve, longRunning && tries >= 5 ? 2500 : 650));
    }
    throw new Error("Hermes 尚未确认请求，请重试以查看状态。");
  }

  async function requestReasoning(id: string, requestId: string, effort: ReasoningEffort | null, signal: AbortSignal) {
    try {
      return await waitForRequest<Exclude<ReasoningRequest, { status: "pending" }>>(
        `/topics/${id}/reasoning-requests`, requestId, { effort }, signal,
      );
    } finally {
      await detailLoads.current.get(id)?.task;
      await loadTopic(id);
    }
  }

  const activity = liveActivity && liveActivity.topicId === pollingTopicId && (!streamingIds || liveActivity.streamingIds === streamingIds)
    ? liveActivity.activity : undefined;
  const sessionStatus = topicId && cachedStatus ? { topicId, status: {
    ...cachedStatus.status,
    activity: activity ?? "unknown",
    ...(currentTopic && cachedStatus.reasoningSetting !== reasoningSetting && { reasoning_effort: undefined }),
  } } : undefined;
  return {
    ...directory,
    inboxIndex, readInboxItem, lastSync, pinned, togglePin,
    completion: completion?.topic_id === topicId || sessionEnded || !foreground ? undefined : completion, dismissCompletion,
    cache,
    draftItems: draftState.items,
    draftAttachments: draftState.files,
    changeDraft: (id: string, change: { text?: string; files?: AttachmentUpload[] }, profileId?: string) => {
      if (!signingOut.current && !revoked.current) draftStore.current?.change(id, change, profileId);
    },
    missingDraftFiles: missingFiles === topicId,
    restoreDraftFiles,
    draftLoading: !!draft?.fileKey && !!topicId && !draftState.files[topicId],
    editPending,
    unreadInboxIds,
    markInboxRead,
    infiniteFlow,
    displaySettings,
    setDisplaySettings: async (next: DisplaySettings) => {
      if (!cache || revoked.current || signingOut.current) throw new Error("无法访问本地显示设置。");
      await cache.set("chat-display", next);
      if (active.current && !revoked.current) updateDisplaySettings(next);
    },
    preferencesSaving,
    setInfiniteFlow,
    streamTopic,
    streamTopics,
    restoreNotificationStream,
    readNotificationTopic,
    topicDetails,
    historyByTopic,
    loadOlderHistory,
    readFullTopic,
    detail: detail?.topic.topic_id === topicId ? detail : undefined,
    sessionStatus,
    activity,
    pending,
    network,
    live,
    error,
    storageError: storageError ?? streamStorageError ?? draftError,
    refreshing,
    ready: Boolean(cache),
    refresh,
    syncWorkspace,
    call,
    setTopicArchived,
    saveProfilePreferences,
    prepareTopic,
    enqueue,
    discard,
    sessionEnded,
    finishSession,
    answer,
    requestModel: (id: string, requestId: string, selection: ModelSelectionRequest | undefined, signal: AbortSignal) =>
      waitForRequest<Exclude<ModelRequest, { status: "pending" }>>(`/topics/${id}/model-requests`, requestId, selection, signal),
    requestNativeCommand: async (id: string, requestId: string, command: string, signal: AbortSignal, approval?: "once" | "always", confirmationId?: string) => {
      const compressing = compressionCommand.test(command);
      const key = `compression-request:${id}:${command}`;
      if (compressing && cache) {
        const saved = await cache.get<string>(key);
        if (saved) requestId = saved;
        else await cache.set(key, requestId);
        signal.throwIfAborted();
      }
      const result = await waitForRequest<Exclude<NativeCommandRequest, { status: "pending" }>>(
        `/topics/${id}/command-requests`, requestId, { command, ...(approval && { approval }), ...(confirmationId && { confirmation_id: confirmationId }) }, signal, compressing,
      );
      if (compressing && result.status !== "unknown" && !signal.aborted && await cache?.get<string>(key) === requestId) {
        await cache?.remove(key);
      }
      if (result.status === "ok" && result.native_result.confirmation === undefined) {
        await Promise.all([directoryLoad.current, detailLoads.current.get(id)?.task]);
        await Promise.all([loadDirectory(), loadTopic(id)]);
      }
      return result;
    },
    requestReasoning,
  };
}
