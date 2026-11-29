import { TOPIC_HISTORY_PAGE_SIZE, type Message, type TopicDetail, type TopicHistoryPage } from "@hermes-mobile/protocol";

export interface StreamHistory {
  detail: TopicDetail;
  messages: Message[];
  cursor: string | null;
  hasMore: boolean;
  loading: boolean;
  error?: string;
}

// Older App versions cached a complete topic. Keep it readable in pages offline.
export function localHistoryPage(messages: Message[], end: number): TopicHistoryPage {
  const start = Math.max(0, end - TOPIC_HISTORY_PAGE_SIZE);
  return { messages: messages.slice(start, end), next_cursor: start ? `local:${start}` : null };
}

export function boundedDetail(detail: TopicDetail) {
  if (detail.history_cursor !== undefined || detail.messages.length <= TOPIC_HISTORY_PAGE_SIZE) return detail;
  const page = localHistoryPage(detail.messages, detail.messages.length);
  return { ...detail, messages: page.messages, history_cursor: page.next_cursor };
}

// Retain a continuous range across live refreshes. If a reconnect skipped a whole
// window, restart from its server cursor so the missing interval stays reachable.
export function recentHistory(detail: TopicDetail, previous?: StreamHistory): StreamHistory {
  const cursor = detail.history_cursor ?? null;
  const fresh = { detail, messages: [], cursor, hasMore: cursor !== null, loading: false };
  if (!cursor || !previous || previous.detail.history_cursor === undefined) return fresh;
  const first = detail.messages[0]?.message_id;
  const oldHead = previous.detail.messages;
  if (first === oldHead[0]?.message_id) {
    if (!previous.messages.length && !previous.loading && previous.cursor !== cursor) return fresh;
    return { ...previous, detail };
  }
  const overlap = first ? oldHead.findIndex((row) => row.message_id === first) : -1;
  if (overlap < 0) return fresh;
  const evicted = oldHead.slice(0, overlap);
  return { ...previous, detail, messages: [...previous.messages, ...evicted] };
}

export function bridgeHistory(detail: TopicDetail, previous: StreamHistory, page: TopicHistoryPage) {
  const first = page.messages[0]?.message_id;
  const overlap = previous.detail.messages.findIndex((row) => row.message_id === first);
  if (overlap < 0) return recentHistory(detail, previous);
  const messages = [...previous.messages, ...previous.detail.messages.slice(0, overlap), ...page.messages];
  return { ...previous, detail, messages };
}

export function prependHistory(current: StreamHistory, page: TopicHistoryPage): StreamHistory {
  const loaded = new Set(current.messages.map((message) => message.message_id));
  for (const row of current.detail.messages) loaded.add(row.message_id);
  const earlier = page.messages.filter((message) => !loaded.has(message.message_id));
  return { ...current, messages: [...earlier, ...current.messages], cursor: page.next_cursor,
    hasMore: page.next_cursor !== null, loading: false, error: undefined };
}
