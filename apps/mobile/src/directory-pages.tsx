import { useEffect, useRef, useState } from "react";
import { ActivityIndicator, Keyboard, Pressable, Text, View } from "react-native";
import { TOPIC_HISTORY_PAGE_SIZE, type InboxItem, type MessageSearchPage, type Topic } from "@hermes-mobile/protocol";
import { TopicList, type TopicListHandle, type TopicListRow } from "./chat/topic-list";
import { InboxList } from "./inbox/inbox";
import { isPermanentApiFailure } from "./sync/api";
import { indexPage } from "./sync/directory";
import type { useWorkspace } from "./sync/use-workspace";
import { profileLabel } from "./ui/text";
import { Action, EmptyState, Field, Icon, Notice, useTheme } from "./ui/theme";

type Workspace = ReturnType<typeof useWorkspace>;
const size = TOPIC_HISTORY_PAGE_SIZE;

function usePage<T>(workspace: Workspace, path: string, ids: string[], index: number) {
  const { call, cache } = workspace;
  const key = ids.slice(index, index + size).join(",");
  const [page, setPage] = useState<{ key: string; items: T[]; error?: string }>();
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!key || !cache) return;
    const controller = new AbortController();
    const { signal } = controller;
    const cacheKey = `history-page:${path}:${key}`;
    void (async () => {
      try {
        const items = await call<T[]>(path, { method: "POST", body: { ids: key.split(",") }, signal });
        if (signal.aborted) return;
        setPage({ key, items });
        await cache.set(cacheKey, items).catch(() => {});
      } catch (failure) {
        const saved = !isPermanentApiFailure(failure) && await cache.get<T[]>(cacheKey).catch(() => undefined);
        if (!signal.aborted) setPage({ key, items: saved || [], error: saved ? undefined : "读取失败" });
      }
    })();
    return () => controller.abort();
  }, [attempt, cache, call, key, path, workspace.archived_ids]);
  const result = page?.key === key ? page : undefined;
  return { items: result?.items ?? [], loading: !!key && !result, retry: result?.error ? () => setAttempt((n) => n + 1) : undefined };
}

function PageActions({ index, more, change, loading, retry }: {
  index: number; more: boolean; change: (index: number) => void; loading: boolean; retry?: () => void;
}) {
  const { colors, styles } = useTheme();
  return <View style={[styles.row, { justifyContent: "center" }]}>
    {index > 0 && <Action compact title="上一页" onPress={() => change(index - size)} />}
    {loading ? <ActivityIndicator color={colors.accent} /> : retry ? <Action compact title="重试" onPress={retry} />
      : (index > 0 || more) && <Text style={styles.caption}>第 {1 + index / size} 页</Text>}
    {more && <Action compact title="下一页" onPress={() => change(index + size)} />}
  </View>;
}

export function ArchivePage({ workspace, busy, list, open, restore }: {
  workspace: Workspace; busy: boolean; list: React.RefObject<TopicListHandle | null>;
  open: (row: TopicListRow) => void; restore: (row: TopicListRow) => void;
}) {
  const [offset, change] = useState(0);
  const ids = workspace.archived_ids ?? [];
  const index = Math.min(offset, Math.max(0, Math.floor((ids.length - 1) / size) * size));
  const page = usePage<Topic>(workspace, "/directory/archives", ids, index);
  const rows = page.items.map((topic) => ({
    id: topic.topic_id, title: topic.title, status: "", created_at: topic.created_at, updated_at: topic.updated_at,
    profileLabel: workspace.profiles.length > 1
      ? profileLabel(workspace.profiles.find((profile) => profile.profile_id === topic.profile_id) ?? "") : undefined,
  }));
  return <>
    {!ids.length && <EmptyState icon="archive" title="暂无已归档会话" />}
    <TopicList ref={list} rows={rows} busy={busy} archived onOpen={open} onArchive={restore} />
    <PageActions {...page} index={index} change={change} more={ids.length > index + size} />
  </>;
}

export function InboxPage({ workspace, profile, onProfile, open }: {
  workspace: Workspace; profile?: string; onProfile: (id?: string) => void; open: (item: InboxItem) => void;
}) {
  const [offset, change] = useState(0);
  const [unreadOnly, setUnreadOnly] = useState(false);
  const [failure, setFailure] = useState<string>();
  const opening = useRef<AbortController | undefined>(undefined);
  useEffect(() => () => opening.current?.abort(), []);
  const ids = indexPage(workspace.inboxIndex, profile, unreadOnly ? workspace.unreadInboxIds : undefined, offset + size);
  const index = Math.min(offset, Math.max(0, Math.floor((ids.length - 1) / size) * size));
  const page = usePage<InboxItem>(workspace, "/inbox/summaries", workspace.directory_v2 ? ids : [], index);
  const items = workspace.directory_v2 ? page.items : workspace.inbox.filter((row) => ids.slice(index, index + size).includes(row.inbox_id));
  function cancelOpen() {
    opening.current?.abort();
    setFailure(undefined);
    change(0);
  }
  async function show(item: InboxItem) {
    opening.current?.abort();
    const controller = new AbortController();
    opening.current = controller;
    setFailure(undefined);
    try {
      const detail = workspace.directory_v2 ? await workspace.readInboxItem(item.inbox_id, controller.signal) : item;
      if (!controller.signal.aborted) open(detail);
    } catch (error) {
      if (!controller.signal.aborted) setFailure(error instanceof Error ? error.message : "无法打开消息。");
    }
  }
  return <>
    {failure && <Notice>{failure}</Notice>}
    <InboxList items={items} profiles={workspace.profiles} profileId={profile} ready={workspace.ready && !page.loading && !page.retry}
      unreadIds={workspace.unreadInboxIds} unreadOnly={unreadOnly}
      onUnreadOnly={(value) => { cancelOpen(); setUnreadOnly(value); }}
      onProfile={(id) => { cancelOpen(); onProfile(id); }} onOpen={(item) => void show(item)} />
    <PageActions {...page} index={index} more={ids.length > index + size} change={(value) => { cancelOpen(); change(value); }} />
  </>;
}

export function SearchPage({ workspace, open, profile, archived }: {
  workspace: Workspace; open: (topicId: string, messageId?: string, archived?: boolean) => void;
  profile?: string; archived?: boolean;
}) {
  const { styles, colors } = useTheme();
  const [query, setQuery] = useState("");
  const [page, setPage] = useState<MessageSearchPage>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const controller = useRef<AbortController | undefined>(undefined);
  const { call, directory_v2: supported } = workspace;
  const term = query.trim();
  const activeTitles = term ? workspace.topics.filter((topic) => (!profile || profile === topic.profile_id)
    && (archived === undefined || archived === !!topic.archived) && topic.title.toLowerCase().includes(term.toLowerCase())) : [];

  const titles = [...activeTitles, ...(page?.archived_titles ?? [])];
  useEffect(() => {
    if (!term || !supported) return;
    const timer = setTimeout(() => void search(), 300);
    function search() {
      const current = new AbortController();
      controller.current = current;
      setBusy(true);
      void call<MessageSearchPage>("/messages/search", {
        method: "POST", body: { query: term, profile_id: profile, archived }, signal: current.signal,
      }).then((data) => {
        if (!current.signal.aborted) setPage(data);
      }).catch((failure) => {
        if (!current.signal.aborted) setError(failure instanceof Error ? failure.message : "无法搜索消息。");
      }).finally(() => { if (!current.signal.aborted) setBusy(false); });
    }
    return () => { clearTimeout(timer); controller.current?.abort(); };
  }, [archived, call, profile, supported, term]);
  async function more() {
    if (!page?.next_cursor || busy) return;
    const current = new AbortController();
    controller.current = current;
    setBusy(true);
    setError(undefined);
    try {
      const next = await call<MessageSearchPage>("/messages/search", {
        method: "POST", body: { query: term, profile_id: profile, archived, before: page.next_cursor }, signal: current.signal,
      });
      if (!current.signal.aborted) setPage({ ...next, matches: [...page.matches, ...next.matches],
        archived_titles: [...(page.archived_titles ?? []), ...(next.archived_titles ?? [])] });
    } catch (failure) {
      if (!current.signal.aborted) setError(failure instanceof Error ? failure.message : "无法搜索消息。");
    } finally { if (!current.signal.aborted) setBusy(false); }
  }
  async function locate(row: MessageSearchPage["matches"][number]) {
    Keyboard.dismiss();
    controller.current?.abort();
    const current = new AbortController();
    controller.current = current;
    setBusy(true);
    try {
      const result = await workspace.readNotificationTopic(row.topic_id, current.signal, row.message_id);
      if (!result?.messages.some((message) => message.message_id === row.message_id)) throw new Error("未找到这条消息。");
      if (!current.signal.aborted) open(row.topic_id, row.message_id, row.archived);
    } catch (failure) {
      if (!current.signal.aborted) setError(failure instanceof Error ? failure.message : "无法打开会话。");
    } finally { if (!current.signal.aborted) setBusy(false); }
  }
  return <>
    <Field autoFocus value={query} onChangeText={(text) => {
      if (text.trim() !== term) {
        controller.current?.abort();
        setPage(undefined);
        setError(undefined);
        setBusy(false);
      }
      setQuery(text);
    }} maxLength={128} returnKeyType="search"
      placeholder={supported ? "搜索会话和消息" : "搜索会话标题"} accessibilityLabel="搜索会话和消息" />
    {error && <Notice>{error}</Notice>}
    {titles.map((row) => <Pressable key={row.topic_id} accessibilityRole="button" style={styles.listItem}
      onPress={() => open(row.topic_id, undefined, row.archived)}>
      <Icon name="chat" color={colors.accent} /><Text numberOfLines={1} style={[styles.heading, { flex: 1 }]}>{row.archived ? "已归档 · " : ""}{row.title}</Text>
    </Pressable>)}
    {page?.matches.map((row) => <Pressable key={row.message_id} accessibilityRole="button"
      style={({ pressed }) => [{ gap: 6, paddingVertical: 8, borderBottomColor: colors.edge, borderBottomWidth: 0.5 }, pressed && styles.faded]}
      onPress={() => void locate(row)}>
      <Text numberOfLines={1} style={styles.heading}>{row.archived ? "已归档 · " : ""}{row.title}</Text>
      <Text numberOfLines={3} style={styles.muted}>{row.snippet}</Text>
    </Pressable>)}
    {busy ? <ActivityIndicator color={colors.accent} /> : page?.next_cursor ? <Action title="更多结果" compact onPress={() => void more()} />
      : term && !titles.length && !error && (page || !supported) && !page?.matches.length && <EmptyState icon="search" title="没有匹配项" />}
  </>;
}
