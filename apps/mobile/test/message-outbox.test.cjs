const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const test = require("node:test");
const ts = require("typescript");

const source = ts.transpileModule(readFileSync(require.resolve("../src/sync/use-workspace.ts"), "utf8"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS },
}).outputText;
const topic = { topic_id: "topic", status: "ready", title: "报告", profile_id: "profile" };
const session = { origin: "https://app.example", token: "paired-device" };
class ApiError extends Error {
  constructor(status, code, message, retryable) {
    super(message);
    Object.assign(this, { status, code, retryable });
  }
}

function memoryCache() {
  const values = new Map();
  return {
    async get(key) { return structuredClone(values.get(key)); },
    async set(key, value) { values.set(key, structuredClone(value)); },
    async list(prefix) { return [...values].filter(([key]) => key.startsWith(prefix)).map(([, value]) => structuredClone(value)); },
    async addToSet(prefix, members) { for (const member of members) values.set(prefix + member, member); },
    async batch(entries) {
      for (const [key, value] of entries) {
        if (value === undefined) values.delete(key);
        else values.set(key, structuredClone(value));
      }
    },
    async remove(key) { values.delete(key); },
    async clear() { values.clear(); },
    async close() {},
  };
}

async function workspace(cache, submit, messages = [], options = {}) {
  const values = [], effects = [], cleanup = [];
  const timers = new Map();
  let cursor = 0, dirty = false, current, selectedTopic = options.topicId === undefined ? "topic" : options.topicId,
    streamProfile = options.streamProfile, changeAppState, timerId = 0;
  const same = (a, b) => a && b && a.length === b.length && a.every((value, index) => Object.is(value, b[index]));
  const react = {
    useState(initial) {
      const slot = cursor++;
      if (!(slot in values)) values[slot] = initial;
      return [values[slot], (value) => {
        const next = typeof value === "function" ? value(values[slot]) : value;
        if (!Object.is(next, values[slot])) { values[slot] = next; dirty = true; }
      }];
    },
    useRef(value) { return values[cursor++] ??= { current: value }; },
    useCallback(callback, deps) {
      const slot = cursor++;
      if (!same(values[slot]?.deps, deps)) values[slot] = { deps, callback };
      return values[slot].callback;
    },
    useMemo: (compute) => compute(),
    useEffect(effect, deps) {
      const slot = cursor++;
      if (!same(values[slot], deps)) {
        values[slot] = deps;
        effects.push(() => { cleanup[slot]?.(); cleanup[slot] = effect(); });
      }
    },
  };
  const exports = {};
  const request = async (_origin, path, requestOptions = {}) => {
    if (path === "/profiles") return options.profiles ? options.profiles() : [];
    if (path === "/topics?include_archived=true") return options.topics ? options.topics() : [topic];
    if (path === "/inbox") return options.inbox ? options.inbox() : [];
    if (path === "/status") return { connector_online: true, ...options.features };
    if (path === "/ws-tickets") return { ticket: "live-ticket" };
    const status = path.match(/^\/topics\/([^/]+)\/status$/);
    if (status) return options.status ? options.status(status[1], requestOptions) : { activity: "idle" };
    if (selectedTopic && path === `/topics/${selectedTopic}?recent=1`) {
      options.recent?.(selectedTopic);
      return { topic: { ...topic, ...options.topicDetail?.(), topic_id: selectedTopic },
        messages: structuredClone(messages.slice(-40)), controls: [], history_cursor: messages.length > 40 ? "older" : null };
    }
    if (path === `/topics/${selectedTopic}`) return { topic: { ...topic, ...options.topicDetail?.(), topic_id: selectedTopic }, messages: structuredClone(messages), controls: [] };
    return submit(path, requestOptions);
  };
  // The live transport stays idle; explicit refresh exercises the real recovery path.
  class Socket { static OPEN = 1; readyState = 1; constructor() { options.socket?.(this); } close() {} }
  new Function("exports", "require", "WebSocket", "setInterval", "clearInterval", "setTimeout", "clearTimeout", source)(
    exports, (name) => {
      if (name === "react") return react;
      if (name === "@hermes-mobile/protocol") return require(name);
      if (name === "react-native") return { AppState: { currentState: "active",
        addEventListener: (_event, listener) => { changeAppState = listener; return { remove() {} }; } } };
      if (name === "../db/cache") return { openCache: async () => cache };
      if (name === "expo-crypto") return { randomUUID: require("node:crypto").randomUUID };
      if (name === "../profiles/selection" || name === "./stream-history") {
        const selection = {};
        new Function("exports", "require", ts.transpileModule(readFileSync(require.resolve(name === "./stream-history" ? "../src/sync/stream-history.ts" : "../src/profiles/selection.ts"), "utf8"), {
          compilerOptions: { module: ts.ModuleKind.CommonJS },
        }).outputText)(selection, (dependency) => {
          assert.equal(dependency, "@hermes-mobile/protocol");
          return { TOPIC_HISTORY_PAGE_SIZE: 40 };
        });
        return selection;
      }
      const api = { ApiError, request, isPermanentApiFailure: (failure) => failure instanceof ApiError && !failure.retryable && failure.status !== 429 };
      if (name === "./api") return api;
      if (["./drafts", "./directory", "./outbox", "./live-sync"].includes(name)) {
        const module = {};
        new Function("exports", "require", "WebSocket", "setInterval", "clearInterval", "setTimeout", "clearTimeout",
          ts.transpileModule(readFileSync(require.resolve(`../src/sync/${name}.ts`), "utf8"), {
            compilerOptions: { module: ts.ModuleKind.CommonJS },
          }).outputText)(module, (dependency) => dependency === "./api" ? api : require(dependency), Socket, () => 1, () => {},
            (callback, ms) => { timers.set(++timerId, { callback, ms }); return timerId; }, (id) => timers.delete(id));
        return module;
      }
      throw new Error(`Unexpected dependency: ${name}`);
    }, Socket, () => 1, () => {}, (callback, ms) => { timers.set(++timerId, { callback, ms }); return timerId; }, (id) => timers.delete(id),
  );
  const render = () => {
    dirty = false;
    cursor = 0;
    current = exports.useWorkspace(session, selectedTopic, false, streamProfile);
    effects.splice(0).forEach((effect) => effect());
  };
  const settle = async () => {
    for (let quiet = 0, turns = 0; quiet < 2 && turns < 20; turns++) {
      await new Promise(setImmediate);
      if (dirty) { render(); quiet = 0; } else quiet++;
    }
    assert.equal(dirty, false, "hook should settle");
  };
  render();
  await settle();
  return { get current() { return current; }, settle, close: () => cleanup.forEach((dispose) => dispose?.()),
    get delays() { return [...timers.values()].map(({ ms }) => ms); },
    async syncNotice() {
      for (const [id, timer] of [...timers]) if (timer.ms === 200) { timers.delete(id); timer.callback(); }
      await settle();
    },
    async pollStatus() {
      for (const [id, timer] of [...timers]) if (timer.ms === 3000 || timer.ms === 15_000) { timers.delete(id); timer.callback(); }
      await settle();
    },
    async pollCompression() {
      for (const [id, timer] of [...timers]) if (timer.ms === 650 || timer.ms === 2500) { timers.delete(id); timer.callback(); }
      await settle();
    },
    async selectTopic(id) { selectedTopic = id; render(); await settle(); },
    async selectStreamProfile(profileId) { streamProfile = { profileId }; render(); await settle(); },
    async appState(state) { changeAppState(state); await settle(); },
  };
}

const supplemental = { submission_id: "supplemental-id", topic_id: "topic", text: "加上预算", created_at: 1 };

test("收件箱合并并发已读，刷新、离线重启和迟到的新消息保留正确数量", async (t) => {
  const cache = memoryCache();
  const items = [{ inbox_id: "one" }, { inbox_id: "two" }, { inbox_id: "three" }];
  const options = { topicId: null, inbox: () => [...items] };
  const app = await workspace(cache, assert.fail, [], options);
  assert.deepEqual([...app.current.unreadInboxIds], ["one", "two", "three"]);

  const write = cache.addToSet;
  cache.addToSet = async () => { throw new Error("磁盘已满"); };
  await assert.rejects(app.current.markInboxRead(["one"]), /磁盘已满/);
  assert.equal(app.current.unreadInboxIds.size, 3);
  cache.addToSet = write;

  await Promise.all([app.current.markInboxRead(["one", "two"]), app.current.markInboxRead(["two", "push"])]);
  items.push({ inbox_id: "push" }, { inbox_id: "new" });
  await app.current.refresh();
  await app.settle();
  assert.deepEqual([...app.current.unreadInboxIds], ["three", "new"]);
  app.close();

  const restored = await workspace(cache, assert.fail, [], { ...options, inbox() { throw new Error("离线"); } });
  t.after(restored.close);
  assert.deepEqual([...restored.current.unreadInboxIds], ["three", "new"]);
  await restored.current.markInboxRead(["three", "new"]);
  await restored.settle();
  assert.equal(restored.current.unreadInboxIds.size, 0);
});

function streamServer() {
  const topics = new Map(), creates = [];
  const profiles = [{ profile_id: "daily", label: "日常助手", is_default: true }, { profile_id: "research", label: "研究助手" }];
  return {
    topics, creates,
    options: { topicId: null, streamProfile: {}, profiles: () => profiles, topics: () => [...topics.values()] },
    async request(path, options) {
      if (path === "/topics" && options.method === "POST") {
        creates.push(options.body);
        const id = options.body.request_id;
        if (!topics.has(id)) topics.set(id, { topic_id: id, profile_id: options.body.profile_id, status: "ready", title: "新会话" });
        return topics.get(id);
      }
      const id = path.match(/^\/topics\/([^/?]+)(?:\?recent=1)?$/)?.[1];
      if (id && topics.has(id)) return { topic: topics.get(id), messages: [], controls: [], ...(path.endsWith("?recent=1") && { history_cursor: null }) };
      const archivedId = path.match(/^\/topics\/([^/]+)\/archive$/)?.[1];
      if (archivedId && topics.has(archivedId)) {
        topics.get(archivedId).archived = options.body.archived;
        return topics.get(archivedId);
      }
      throw new Error(`Unexpected stream request: ${path}`);
    },
  };
}

test("无限会话流首次安装默认关闭，未开启不创建会话", async (t) => {
  const server = streamServer();
  const app = await workspace(memoryCache(), server.request, [], server.options);
  t.after(app.close);
  assert.equal(app.current.infiniteFlow, false);
  assert.equal(app.current.streamTopic, undefined);
  assert.equal(server.creates.length, 0);
});

test("无限会话流按 Profile 持久化复用，关闭再开启和重启不重复创建", async (t) => {
  const cache = memoryCache(), server = streamServer();
  const app = await workspace(cache, server.request, [], server.options);
  t.after(app.close);
  await app.current.setInfiniteFlow(true);
  await app.settle();
  const daily = app.current.streamTopic;
  assert.equal(daily.profileId, "daily");
  assert.equal(app.current.detail.topic.topic_id, daily.id);
  await app.selectStreamProfile("research");
  const research = app.current.streamTopic;
  assert.equal(research.profileId, "research");
  assert.notEqual(research.id, daily.id);
  assert.equal(app.current.detail.topic.topic_id, research.id);
  await app.selectStreamProfile("daily");
  assert.deepEqual(app.current.streamTopic, daily);
  await Promise.all([app.current.refresh(), app.current.refresh()]);
  await app.current.setInfiniteFlow(false);
  await app.settle();
  assert.equal(app.current.streamTopic, undefined);
  await app.current.setInfiniteFlow(true);
  await app.settle();
  assert.deepEqual(app.current.streamTopic, daily);
  app.close();
  const restored = await workspace(cache, server.request, [], server.options);
  t.after(restored.close);
  assert.equal(restored.current.infiniteFlow, true);
  assert.deepEqual(restored.current.streamTopic, daily);
  assert.equal(server.creates.length, 2);
  assert.equal((await cache.get("infinite-topic:daily")), daily.id);
});

test("开关落盘失败保持原模式且不创建会话", async (t) => {
  const cache = memoryCache(), server = streamServer();
  const save = cache.set;
  cache.set = async (key, value) => {
    if (key === "infinite-flow") throw new Error("磁盘已满");
    await save(key, value);
  };
  const app = await workspace(cache, server.request, [], server.options);
  t.after(app.close);
  await assert.rejects(app.current.setInfiniteFlow(true), /磁盘已满/);
  await app.settle();
  assert.equal(app.current.infiniteFlow, false);
  assert.equal(app.current.preferencesSaving, false);
  assert.equal(server.creates.length, 0);
});

test("分页预读相邻 Profile 的已有消息，不为未访问档案创建会话", async (t) => {
  const cache = memoryCache(), server = streamServer();
  const research = { topic_id: "research-stream", profile_id: "research", status: "ready", title: "研究" };
  server.topics.set(research.topic_id, research);
  await cache.set("infinite-topic:research", research.topic_id);
  const detail = { topic: research, messages: [{ message_id: "research-reply", role: "assistant", status: "final", text: "研究记录" }], controls: [] };
  await cache.set("topic:research-stream", detail);
  const app = await workspace(cache, server.request, [], server.options);
  t.after(app.close);
  await app.current.setInfiniteFlow(true);
  await app.settle();
  assert.equal(app.current.streamTopics?.research?.id, research.topic_id);
  assert.deepEqual(app.current.topicDetails[research.topic_id], detail);
  assert.equal(server.creates.length, 1, "预读已有相邻页不创建或重新准备其 session");
  const daily = app.current.streamTopic.id;
  await app.selectStreamProfile("research");
  assert.equal(app.current.streamTopic.id, research.topic_id);
  assert.equal(app.current.topicDetails[daily].topic.profile_id, "daily");
  assert.equal(app.current.detail.topic.profile_id, "research");
});

test("相邻页不展示归档或其他 Profile 的会话", async (t) => {
  for (const invalid of [{ archived: true }, { profile_id: "daily" }]) {
    const cache = memoryCache(), server = streamServer();
    const topic = { topic_id: "invalid", profile_id: "research", status: "ready", ...invalid };
    server.topics.set(topic.topic_id, topic);
    await cache.set("infinite-topic:research", topic.topic_id);
    await cache.set("topic:invalid", { topic, messages: [], controls: [] });
    const app = await workspace(cache, server.request, [], server.options);
    t.after(app.close);
    await app.current.setInfiniteFlow(true);
    await app.settle();
    assert.ok(app.current.streamTopics, "提供可分页的数据");
    assert.equal(app.current.streamTopics.research, undefined);
    assert.equal(server.creates.length, 1);
  }
});

test("持续会话逐页读取历史，刷新和重复滑动保留连续、无重复的消息", async (t) => {
  const cache = memoryCache(), server = streamServer();
  const daily = { ...topic, topic_id: "daily-stream", profile_id: "daily" };
  server.topics.set(daily.topic_id, daily);
  await cache.set("infinite-topic:daily", daily.topic_id);
  await cache.set("infinite-flow", true);
  const makeMessage = (n) => ({ message_id: "msg-" + n, role: "user", status: "final", text: String(n) });
  let head = [3, 4, 5], before = "older:3", offline = false, resolveFirst;
  const requests = [];
  const request = async (path, options) => {
    if (path === "/topics/daily-stream?recent=1") {
      if (offline) throw new Error("离线");
      return { topic: daily, controls: [], messages: head.map(makeMessage), history_cursor: before };
    }
    if (path.startsWith("/topics/daily-stream/history?")) {
      const cursor = new URL(path, session.origin).searchParams.get("before");
      requests.push(cursor);
      if (offline) throw new Error("离线");
      if (cursor === "older:3") return new Promise((resolve) => { resolveFirst = resolve; });
      if (cursor === "older:8") return { messages: [5, 6, 7].map(makeMessage), next_cursor: "older:5" };
      if (cursor === "older:20") return { messages: [17, 18, 19].map(makeMessage), next_cursor: "older:17" };
      assert.equal(cursor, "older:1");
      return { messages: [makeMessage(0)], next_cursor: null };
    }
    return server.request(path, options);
  };
  const mount = () => workspace(cache, request, [], server.options);
  const app = await mount();
  t.after(app.close);
  const id = daily.topic_id;
  const values = () => [...app.current.historyByTopic[id].messages, ...app.current.detail.messages].map((row) => Number(row.text));
  assert.deepEqual(values(), [3, 4, 5]);
  const first = app.current.loadOlderHistory(id);
  await app.current.loadOlderHistory(id);
  assert.deepEqual(requests, ["older:3"]);
  head = [4, 5, 6];
  before = "older:4";
  await app.current.refresh();
  await app.settle();
  assert.deepEqual(values(), [3, 4, 5, 6]);
  resolveFirst({ messages: [1, 2].map(makeMessage), next_cursor: "older:1" });
  await first;
  await app.settle();
  assert.deepEqual(values(), [1, 2, 3, 4, 5, 6]);
  offline = true;
  await app.current.loadOlderHistory(id);
  await app.settle();
  assert.equal(app.current.historyByTopic[id].error, "离线");
  offline = false;
  await app.current.loadOlderHistory(id);
  await app.settle();
  assert.deepEqual(values(), [0, 1, 2, 3, 4, 5, 6]);
  assert.equal(app.current.historyByTopic[id].hasMore, false);
  await app.current.loadOlderHistory(id);
  assert.deepEqual(requests, ["older:3", "older:1", "older:1"]);

  head = [8, 9, 10];
  before = "older:8";
  await app.current.refresh();
  await app.settle();
  assert.deepEqual(values(), Array.from({ length: 11 }, (_, i) => i));
  assert.equal(app.current.historyByTopic[id].hasMore, false);

  // A large gap must expose its own cursor without chasing the backlog automatically.
  head = [20, 21, 22];
  before = "older:20";
  await app.current.refresh();
  await app.settle();
  assert.deepEqual(values(), head);
  assert.equal(app.current.historyByTopic[id].hasMore, true);
  assert.deepEqual(requests.slice(3), ["older:8", "older:20"]);
});

test("历史分页缓存可离线重读，通知中的早期消息在最近一页刷新后仍可见", async (t) => {
  const cache = memoryCache(), server = streamServer();
  const daily = { ...topic, topic_id: "daily-stream", profile_id: "daily" };
  server.topics.set(daily.topic_id, daily);
  await cache.set("infinite-topic:daily", daily.topic_id);
  await cache.set("infinite-flow", true);
  const messages = ["one", "two", "three"].map((text) => ({ message_id: text, role: "assistant", status: "final", text }));
  const full = { topic: daily, controls: [], messages };
  let offline = false, fullReads = 0;
  const request = async (path, options) => {
    if (path === "/topics/daily-stream") fullReads++;
    if (path.startsWith("/topics/daily-stream") && offline) throw new Error("离线");
    if (path === "/topics/daily-stream") return full;
    if (path === "/topics/daily-stream?recent=1") return { ...full, messages: messages.slice(-1), history_cursor: "three" };
    if (path === "/topics/daily-stream/history?before=three") return { messages: messages.slice(0, 2), next_cursor: null };
    return server.request(path, options);
  };
  const mount = () => workspace(cache, request, [], server.options);
  const app = await mount();
  const id = daily.topic_id;
  await app.current.loadOlderHistory(id);
  await app.settle();
  assert.equal(await cache.get("topic:daily-stream"), undefined, "分页快照不冒充完整会话缓存");
  app.close();
  offline = true;
  const restored = await mount();
  t.after(restored.close);
  await restored.current.loadOlderHistory(id);
  await restored.settle();
  assert.deepEqual(restored.current.historyByTopic[id].messages, messages.slice(0, 2));
  assert.deepEqual((await restored.current.readFullTopic(id)).messages, messages);
  assert.equal(fullReads, 0, "已读到开头时本地命令直接复用完整消息");
  offline = false;
  const signal = new AbortController().signal;
  assert.deepEqual(await restored.current.readNotificationTopic(id, signal), full);
  assert.equal(await restored.current.restoreNotificationStream(full), true);
  await restored.current.refresh();
  await restored.settle();
  assert.deepEqual([...restored.current.historyByTopic[id].messages, ...restored.current.detail.messages], messages);
  assert.equal(restored.current.historyByTopic[id].hasMore, false);
});

test("升级后离线打开旧版完整缓存，首次和每次上翻最多展示四十条", async (t) => {
  const cache = memoryCache(), server = streamServer(), id = "daily-stream";
  const daily = { ...topic, topic_id: id, profile_id: "daily" };
  const rows = Array.from({ length: 85 }, (_, n) => ({ message_id: String(n), text: String(n), role: "user", status: "final" }));
  server.topics.set(id, daily);
  await cache.set("infinite-topic:daily", id);
  await cache.set("infinite-flow", true);
  await cache.set("topic:" + id, { topic: daily, controls: [], messages: rows });
  const app = await workspace(cache, async (path, options) => {
    if (path.startsWith("/topics/" + id)) throw new Error("离线");
    return server.request(path, options);
  }, [], server.options);
  t.after(app.close);
  assert.deepEqual(app.current.detail.messages, rows.slice(-40));
  await app.current.loadOlderHistory(id);
  await app.settle();
  assert.deepEqual(app.current.historyByTopic[id].messages, rows.slice(5, 45));
  await app.current.loadOlderHistory(id);
  await app.settle();
  assert.deepEqual([...app.current.historyByTopic[id].messages, ...app.current.detail.messages], rows);
  assert.equal(app.current.historyByTopic[id].hasMore, false);
});

test("通知恢复未预载档案的持续会话，并在旧读取后保存完成的回复", async (t) => {
  const cache = memoryCache(), server = streamServer();
  const target = { topic_id: "work-stream", profile_id: "work", status: "ready", title: "工作记录" };
  const detail = { topic: target, messages: [], controls: [] };
  const completed = { ...detail, messages: [{ message_id: "reply", role: "assistant", status: "final", text: "已完成" }] };
  await cache.set("infinite-flow", true);
  await cache.set("infinite-topic:work", target.topic_id);
  let finishEarlier;
  let reads = 0;
  const app = await workspace(cache, async (path) => {
    assert.equal(path, "/topics/work-stream");
    if (++reads === 1) return new Promise((resolve) => { finishEarlier = resolve; });
    return completed;
  }, [], { ...server.options, streamProfile: undefined, profiles: () => [...server.options.profiles(), { profile_id: "work" }] });
  t.after(app.close);
  assert.equal(app.current.streamTopics.work, undefined);
  const signal = new AbortController().signal;
  const earlier = app.current.readNotificationTopic(target.topic_id, signal);
  const opening = app.current.readNotificationTopic(target.topic_id, signal);
  assert.equal(reads, 1);
  finishEarlier(detail);
  await earlier;
  assert.deepEqual(await opening, completed);
  assert.equal(await app.current.restoreNotificationStream(completed), true);
  await app.settle();
  assert.equal(app.current.streamTopics.work.id, target.topic_id);
  assert.deepEqual(app.current.topicDetails[target.topic_id], completed);
  assert.deepEqual(await cache.get("topic:work-stream"), completed);
  assert.equal(await app.current.restoreNotificationStream({ ...completed, topic: { ...target, topic_id: "older" } }), false);
  assert.equal(await app.current.restoreNotificationStream({ ...completed, topic: { ...target, archived: true } }), false);
  assert.equal(await cache.get("infinite-topic:work"), target.topic_id);
});

test("持续会话 ID 读写短暂失败后刷新可恢复，保存成功前不创建远端会话", async (t) => {
  for (const operation of ["get", "set"]) {
    const cache = memoryCache(), server = streamServer();
    const original = cache[operation];
    let fail = true;
    cache[operation] = async (key, ...args) => {
      if (fail && key === "infinite-topic:daily") throw new Error("存储暂时不可用");
      return original(key, ...args);
    };
    const app = await workspace(cache, server.request, [], server.options);
    t.after(app.close);
    await app.current.setInfiniteFlow(true);
    await app.settle();
    assert.equal(app.current.streamTopic, undefined);
    assert.equal(server.creates.length, 0);
    assert.match(app.current.storageError, /存储暂时不可用/);
    fail = false;
    await app.current.refresh();
    await app.settle();
    assert.equal(app.current.detail.topic.status, "ready");
    assert.equal(app.current.streamTopic.id, await cache.get("infinite-topic:daily"));
    assert.equal(app.current.storageError, undefined);
    assert.equal(server.creates.length, 1);
  }
});

test("服务端创建失败不会自动换 ID，主动归档后恢复且保留原会话待发消息", async (t) => {
  const cache = memoryCache(), server = streamServer();
  let fail = true;
  const app = await workspace(cache, async (path, options) => {
    const result = await server.request(path, options);
    if (path === "/topics" && fail) Object.assign(result, { status: "error", error: "创建结果无法确认" });
    return result;
  }, [], server.options);
  t.after(app.close);
  await app.current.setInfiniteFlow(true);
  await app.settle();
  const first = app.current.streamTopic.id;
  const pending = { submission_id: "unsent", topic_id: first, profile_id: "daily", text: "保留内容", created_at: 1, error: "创建失败" };
  await cache.set("pending:unsent", pending);
  await app.current.refresh();
  await app.settle();
  assert.equal(app.current.detail.topic.status, "error");
  assert.equal(app.current.streamTopic.id, first);
  assert.equal(server.topics.size, 1);
  fail = false;
  await app.current.setTopicArchived(first, true);
  await app.settle();
  assert.notEqual(app.current.streamTopic.id, first);
  assert.equal(app.current.detail.topic.status, "ready");
  assert.equal(server.topics.get(first).archived, true);
  assert.deepEqual(await cache.get("pending:unsent"), pending);
});

test("创建失败重试保持同一幂等 ID，已归档流保留历史并创建新流", async (t) => {
  const cache = memoryCache(), server = streamServer();
  let fail = true;
  const attempts = [];
  const app = await workspace(cache, async (path, options) => {
    if (path === "/topics") {
      attempts.push(options.body.request_id);
      if (fail) throw new Error("暂时离线");
    }
    return server.request(path, options);
  }, [], server.options);
  t.after(app.close);
  await app.current.setInfiniteFlow(true);
  await app.settle();
  const first = app.current.streamTopic.id;
  fail = false;
  await app.current.refresh();
  await app.settle();
  assert.equal(app.current.detail.topic.topic_id, first);
  assert.ok(attempts.length >= 2);
  assert.ok(attempts.every((id) => id === first));
  await app.current.setInfiniteFlow(false);
  await app.settle();
  server.topics.get(first).archived = true;
  await app.current.refresh();
  await app.settle();
  await app.current.setInfiniteFlow(true);
  await app.settle();
  assert.notEqual(app.current.streamTopic.id, first);
  assert.equal(server.topics.get(first).archived, true);
});

test("原生命令断线后用同一请求编号查询，不生成普通聊天消息", async (t) => {
  const calls = [];
  let interrupted = true;
  const app = await workspace(memoryCache(), async (path, options) => {
    calls.push({ path, method: options.method, body: options.body });
    if (options.method === "POST") return { status: "pending" };
    if (interrupted) { interrupted = false; throw new Error("连接中断"); }
    return { status: "ok", native_result: { output: "原生命令输出" } };
  });
  t.after(app.close);
  const run = () => app.current.requestNativeCommand("topic", "same-request", "/commands 2", new AbortController().signal);
  await assert.rejects(run(), /连接中断/);
  assert.deepEqual(await run(), { status: "ok", native_result: { output: "原生命令输出" } });
  assert.deepEqual(calls, [
    { path: "/topics/topic/command-requests", method: "POST", body: { request_id: "same-request", command: "/commands 2" } },
    { path: "/topics/topic/command-requests/same-request", method: undefined, body: undefined },
    { path: "/topics/topic/command-requests", method: "POST", body: { request_id: "same-request", command: "/commands 2" } },
    { path: "/topics/topic/command-requests/same-request", method: undefined, body: undefined },
  ]);
  assert.deepEqual(app.current.pending, []);
  assert.deepEqual(app.current.detail.messages, []);
});

test("长会话压缩超过普通轮询上限后继续等待，关闭并重开恢复原回执", async t => {
  const cache = memoryCache(), posts = [];
  let polls = 0, finished = false;
  const app = await workspace(cache, async (path, options) => {
    if (options.method === "POST") { posts.push(options.body.request_id); return { status: "pending" }; }
    assert.match(path, /\/original$/);
    polls++;
    return finished ? { status: "ok", native_result: { output: "完成" } } : { status: "pending" };
  });
  t.after(app.close);
  const controller = new AbortController();
  const first = app.current.requestNativeCommand("topic", "original", "/compact", controller.signal);
  await app.settle();
  for (let i = 0; i < 55; i++) await app.pollCompression();
  assert.ok(polls > 50);
  const aborted = assert.rejects(first, { name: "AbortError" });
  controller.abort();
  await app.pollCompression();
  await aborted;
  finished = true;
  const result = await app.current.requestNativeCommand("topic", "reopened", "/compact", new AbortController().signal);
  assert.equal(result.native_result.output, "完成");
  assert.deepEqual(posts, ["original", "original"]);
  assert.deepEqual(await cache.list("compression-request:topic:"), []);
});

test("原生命令审批原样提交，断线重试保留请求编号、命令和审批选择", async (t) => {
  const cache = memoryCache(), calls = [], expected = [], interrupted = new Set();
  const app = await workspace(cache, async (path, options) => {
    calls.push({ path, method: options.method, body: options.body });
    if (options.method === "POST") return { status: "pending" };
    if (!interrupted.has(path)) { interrupted.add(path); throw new Error("审批后连接中断"); }
    return { status: "ok", native_result: { output: "原生命令输出" } };
  });
  t.after(app.close);
  for (const approval of ["once", "always"]) {
    const requestId = `approval-${approval}`, command = approval === "once" ? "/undo" : "/restart";
    const confirmationId = approval === "once" ? "initial-undo" : undefined;
    const run = () => app.current.requestNativeCommand("topic", requestId, command, new AbortController().signal, approval, confirmationId);
    await assert.rejects(run(), /审批后连接中断/);
    assert.deepEqual(await run(), { status: "ok", native_result: { output: "原生命令输出" } });
    for (let attempt = 0; attempt < 2; attempt++) expected.push(
      { path: "/topics/topic/command-requests", method: "POST", body: { request_id: requestId, command, approval, ...(confirmationId && { confirmation_id: confirmationId }) } },
      { path: `/topics/topic/command-requests/${requestId}`, method: undefined, body: undefined },
    );
  }
  assert.deepEqual(calls, expected);
  assert.deepEqual(app.current.pending, []);
  assert.deepEqual(app.current.detail.messages, []);
  assert.deepEqual(await cache.list("pending:"), []);
});

test("原生命令结束后重新加载服务端会话投影并更新本地缓存", async (t) => {
  const messages = [{ message_id: "last-user", role: "user", status: "final", text: "撤回这条" }];
  const cache = memoryCache();
  const app = await workspace(cache, async (_path, options) => {
    if (options.method === "POST") return { status: "pending" };
    messages.splice(0);
    return { status: "ok", native_result: { output: "已撤回", rewound_turns: 1 } };
  }, messages);
  t.after(app.close);
  assert.equal(app.current.detail.messages.length, 1);
  await app.current.requestNativeCommand("topic", "undo-request", "/undo", new AbortController().signal);
  await app.settle();
  assert.deepEqual(app.current.detail.messages, []);
  assert.deepEqual((await cache.list("recent-topic:"))[0].messages, []);
});

test("后台子任务仍执行时独立更新会话状态，不触发下拉刷新或改写已完成消息", async (t) => {
  let activity = "running", calls = 0;
  const messages = [{ role: "user", status: "final" }, { role: "assistant", status: "final" }];
  const app = await workspace(memoryCache(), () => {}, messages, { status: async () => { calls++; return { activity }; } });
  t.after(app.close);
  assert.equal(app.current.activity, "running");
  assert.equal(app.current.refreshing, false);
  assert.deepEqual(app.current.detail.messages, messages);
  activity = "idle";
  await app.pollStatus();
  assert.equal(app.current.activity, "idle");
  assert.equal(calls, 2);
});

test("会话状态查询不重叠，切换会话或进入后台后忽略旧响应并停止查询", async (t) => {
  const calls = [];
  let release;
  const app = await workspace(memoryCache(), () => {}, [], { status: (id, { signal }) => {
    calls.push({ id, signal });
    return id === "topic" ? new Promise((resolve) => { release = resolve; }) : Promise.resolve({ activity: "idle" });
  } });
  t.after(app.close);
  await app.pollStatus();
  assert.equal(calls.length, 1);
  await app.selectTopic("other");
  assert.equal(calls[0].signal.aborted, true);
  release({ activity: "running" });
  await app.settle();
  assert.equal(app.current.activity, "idle", "旧话题不能点亮新话题的流光");
  await app.appState("background");
  const before = calls.length;
  await app.pollStatus();
  assert.equal(calls.length, before);
  assert.equal(app.current.activity, undefined);
  await app.appState("active");
  assert.equal(app.current.activity, "idle");
  assert.equal(calls.length, before + 1);
});

test("模型和上下文跟随当前会话，切换期间和后续刷新均不沿用旧用量", async (t) => {
  const first = { activity: "idle", model: "model-a", context_usage: { used: 800, max: 1000 } };
  let next = { activity: "running", model: "model-b", context_usage: { used: 20, max: 200 } };
  let release;
  const app = await workspace(memoryCache(), () => {}, [], { status: (id) => id === "topic" ? first
    : new Promise((resolve) => { release = () => resolve(next); }) });
  t.after(app.close);
  assert.deepEqual(app.current.sessionStatus?.status, first);
  await app.selectTopic("other");
  assert.equal(app.current.sessionStatus, undefined);
  release();
  await app.settle();
  assert.deepEqual(app.current.sessionStatus?.status, next);
  next = { activity: "idle", model: "model-c" };
  await app.pollStatus();
  release();
  await app.settle();
  assert.deepEqual(app.current.sessionStatus?.status, next);
});

test("从设置或其他会话返回时立即恢复各自的顶栏，运行状态等实时查询确认", async (t) => {
  const first = { activity: "running", model: "model-a", reasoning_effort: "high", context_usage: { used: 80, max: 100 } };
  const other = { activity: "idle", model: "model-b", reasoning_effort: "none", context_usage: { used: 2, max: 20 } };
  let read = (id) => id === "topic" ? first : other;
  const app = await workspace(memoryCache(), () => {}, [], { status: (id) => read(id) });
  t.after(app.close);
  assert.deepEqual(app.current.sessionStatus?.status, first);
  await app.selectTopic("other");
  assert.deepEqual(app.current.sessionStatus?.status, other);

  await app.selectTopic(null);
  assert.equal(app.current.sessionStatus, undefined);
  read = () => { throw new Error("暂时无法连接"); };
  await app.selectTopic("topic");
  assert.deepEqual(app.current.sessionStatus?.status, { ...first, activity: "unknown" });
  assert.equal(app.current.activity, undefined);

  let reply;
  read = () => new Promise((resolve) => { reply = resolve; });
  await app.selectTopic("other");
  assert.deepEqual(app.current.sessionStatus?.status, { ...other, activity: "unknown" });
  assert.equal(app.current.activity, undefined);
  const fresh = { activity: "idle", model: "replacement", reasoning_effort: "low" };
  reply(fresh);
  await app.settle();
  assert.deepEqual(app.current.sessionStatus?.status, fresh);
  assert.equal(app.current.activity, "idle");
});

test("重新打开应用时从本机缓存恢复当前会话顶栏，旧运行状态不会恢复", async (t) => {
  const cache = memoryCache();
  const first = { model: "saved-model", reasoning_effort: "xhigh", context_usage: { used: 12, max: 80, estimated: true } };
  const app = await workspace(cache, () => {}, [], { status: () => ({ ...first, activity: "running" }) });
  assert.equal(app.current.activity, "running");
  app.close();

  const reopened = await workspace(cache, () => {}, [], { status: () => { throw new Error("offline"); } });
  t.after(reopened.close);
  assert.deepEqual(reopened.current.sessionStatus?.status, { ...first, activity: "unknown" });
  assert.equal(reopened.current.activity, undefined);
  await reopened.selectTopic("unvisited");
  assert.equal(reopened.current.sessionStatus, undefined);
});

test("临时查询失败不把仍在工作的会话判为空闲，后续权威状态可恢复", async (t) => {
  let fail = false, activity = "running";
  const app = await workspace(memoryCache(), () => {}, [], { status: async () => {
    if (fail) throw new Error("offline");
    return { activity };
  } });
  t.after(app.close);
  fail = true;
  await app.pollStatus();
  assert.equal(app.current.activity, "running");
  fail = false;
  activity = "idle";
  await app.pollStatus();
  assert.equal(app.current.activity, "idle");
});

test("网络服务连续不可达时切入离线状态，状态查询确认空闲后主动补拉消息", async (t) => {
  let failStatus = false;
  let activity = "running";
  const messages = [{ message_id: "u1", role: "user", submission_id: "sub-1", status: "streaming", text: "你好" }];
  const app = await workspace(memoryCache(), () => {}, messages, {
    status: async () => {
      if (failStatus) throw new Error("无法连接服务器，请检查网络和服务器地址。");
      return { activity };
    },
  });
  t.after(app.close);
  assert.equal(app.current.network, "online");
  assert.equal(app.current.activity, "running");

  failStatus = true;
  await app.pollStatus();
  assert.equal(app.current.network, "online", "单次抖动不立即判离线");
  await app.pollStatus();
  assert.equal(app.current.network, "offline", "连续网络失败后应切入离线并停止流式态");
  assert.equal(app.current.activity, undefined);

  failStatus = false;
  activity = "idle";
  await app.current.refresh();
  await app.settle();
  assert.equal(app.current.network, "online");
  assert.equal(app.current.activity, "idle");

  // 服务端已完成对账但通知丢失时，状态查询看到 idle 应主动补拉最新消息。
  messages[0] = { message_id: "u1", role: "user", submission_id: "sub-1", status: "failed", error: "网络异常", text: "你好" };
  await app.pollStatus();
  assert.equal(app.current.detail.messages[0].status, "failed");
});

test("发送消息遇网络故障立即标记离线并展示错误提示", async (t) => {
  const cache = memoryCache();
  const app = await workspace(cache, async () => {
    throw new Error("无法连接服务器，请检查网络和服务器地址。");
  });
  t.after(app.close);
  assert.equal(app.current.network, "online");
  await app.current.enqueue({ submission_id: "net-down", topic_id: "topic", text: "测试", created_at: 1 });
  await app.settle();
  assert.equal(app.current.network, "offline");
  assert.match(app.current.error ?? "", /无法连接服务器/);
});

test("更改会话思考设置时立即重查，等待新回报期间保留模型和上下文", async (t) => {
  const status = { activity: "idle", model: "model", context_usage: { used: 10, max: 100 } };
  let selected, release;
  const app = await workspace(memoryCache(), () => {}, [], {
    topicDetail: () => ({ reasoning_effort: selected }),
    status: () => selected === undefined ? { ...status, reasoning_effort: "low" }
      : new Promise((resolve) => { release = resolve; }),
  });
  t.after(app.close);
  assert.equal(app.current.sessionStatus.status.reasoning_effort, "low");
  selected = "xhigh";
  await app.current.refresh();
  await app.settle();
  assert.equal(app.current.sessionStatus.status.reasoning_effort, undefined);
  assert.equal(app.current.sessionStatus.status.model, status.model);
  assert.deepEqual(app.current.sessionStatus.status.context_usage, status.context_usage);
  release({ ...status, reasoning_effort: "high" });
  await app.settle();
  assert.equal(app.current.sessionStatus.status.reasoning_effort, "high");
});

test("新执行开始后立即丢弃上一轮空闲状态，重新查询后原生状态仍优先", async (t) => {
  const messages = [];
  let release, hold = false;
  const app = await workspace(memoryCache(), () => {}, messages, { status: () => hold
    ? new Promise((resolve) => { release = resolve; }) : Promise.resolve({ activity: "idle" }) });
  t.after(app.close);
  assert.equal(app.current.activity, "idle");
  hold = true;
  messages.push({ message_id: "new-turn", role: "user", status: "streaming" });
  await app.current.refresh();
  await app.settle();
  assert.equal(app.current.activity, undefined, "等待新状态时立即按新的 streaming 显示");
  release({ activity: "idle" });
  await app.settle();
  assert.equal(app.current.activity, "idle", "重新确认的空闲可关闭过期 streaming");
});

test("已有发送结束后立即发送补充要求，网络失败不会反复立即重试", async (t) => {
  for (const fails of [false, true]) {
    const requests = [], messages = [], cache = memoryCache();
    let release;
    const held = new Promise((resolve) => { release = resolve; });
    const app = await workspace(cache, async (path, { body }) => {
      requests.push({ path, body });
      if (body.submission_id === "ordinary-id") await held;
      if (fails) throw new Error("offline");
      const message = { message_id: body.submission_id, submission_id: body.submission_id, role: "user", text: body.text, status: "accepted" };
      messages.push(message);
      return message;
    }, messages);
    t.after(app.close);
    await app.current.enqueue({ submission_id: "ordinary-id", topic_id: "topic", text: "下一轮", created_at: 1 });
    await app.settle();
    await app.current.enqueue({ ...supplemental, created_at: 2 });
    await app.settle();
    release();
    await app.settle();
    assert.deepEqual(requests.map(({ path }) => path), ["/topics/topic/submissions", "/topics/topic/submissions"]);
    assert.equal((await cache.list("pending:")).length, fails ? 2 : 0);
  }
});

test("所有消息使用同一提交入口，不携带前端判断的模式或目标", async (t) => {
  const requests = [], messages = [], cache = memoryCache();
  const app = await workspace(cache, async (path, { body }) => {
    requests.push({ path, body });
    const message = { message_id: body.submission_id, submission_id: body.submission_id, role: "user", text: body.text, status: "accepted" };
    messages.push(message);
    return message;
  }, messages);
  t.after(app.close);
  await app.current.enqueue(supplemental);
  await app.settle();
  await app.current.enqueue({ submission_id: "next-id", topic_id: "topic", text: "下一轮", created_at: 2 });
  await app.settle();
  assert.deepEqual(requests, [
    { path: "/topics/topic/submissions", body: { submission_id: "supplemental-id", text: "加上预算" } },
    { path: "/topics/topic/submissions", body: { submission_id: "next-id", text: "下一轮" } },
  ]);
  assert.deepEqual(await cache.list("pending:"), []);
});

test("发送响应丢失后重启仍用同一请求，投影落盘前不删除待发送内容", async (t) => {
  const requests = [], messages = [], cache = memoryCache();
  const submit = async (path, { body }) => {
    requests.push({ path, body });
    if (requests.length === 1) throw new Error("connection lost after acceptance");
    return { message_id: "saved", submission_id: body.submission_id, role: "user", text: body.text, status: "accepted" };
  };
  const first = await workspace(cache, submit, messages);
  await first.current.enqueue(supplemental);
  await first.settle();
  assert.deepEqual(await cache.get("pending:supplemental-id"), supplemental);
  first.close();
  const resumed = await workspace(cache, submit, messages);
  t.after(resumed.close);
  assert.equal(requests.length, 2);
  assert.deepEqual(await cache.get("pending:supplemental-id"), supplemental, "HTTP acceptance alone must not remove the durable bubble");
  messages.push({ message_id: "saved", submission_id: "supplemental-id", role: "user", text: "加上预算", status: "final" });
  await resumed.current.refresh();
  await resumed.settle();
  assert.deepEqual(await cache.list("pending:"), []);
  assert.equal((await cache.get("recent-topic:topic")).messages[0].submission_id, "supplemental-id");
  assert.equal(requests.length, 3);
  for (const item of requests) assert.deepEqual(item, {
    path: "/topics/topic/submissions", body: { submission_id: "supplemental-id", text: "加上预算" },
  });
});

test("提交被明确拒绝时保留错误和正文，不持续重发", async (t) => {
  const requests = [], cache = memoryCache();
  const app = await workspace(cache, async (path, { body }) => {
    requests.push({ path, body });
    throw new ApiError(422, "VALIDATION_FAILED", "消息正文无效。", false);
  });
  t.after(app.close);
  await app.current.enqueue(supplemental);
  await app.settle();
  await app.current.refresh();
  await app.settle();
  assert.deepEqual(requests, [{
    path: "/topics/topic/submissions", body: { submission_id: "supplemental-id", text: "加上预算" },
  }]);
  assert.deepEqual(await cache.get("pending:supplemental-id"), { ...supplemental, error: "消息正文无效。" });
  assert.equal(app.current.pending[0].error, "消息正文无效。");
});


test("配置档案保存更新全部默认标记并落盘，拒绝的保存不覆盖已有资料", async (t) => {
  const cache = memoryCache(), requests = [];
  const original = [{ profile_id: "first", label: "default", is_default: true }, { profile_id: "second", label: "work" }];
  const updated = [{ profile_id: "first", label: "default" }, { profile_id: "second", label: "work", alias: "工作助手", is_default: true }];
  let reject = false, remote = original;
  const app = await workspace(cache, async (path, { method, body }) => {
    requests.push({ path, method, body });
    if (reject) throw new ApiError(422, "VALIDATION_FAILED", "别名过长", false);
    remote = updated;
    return updated;
  }, [], { profiles: () => remote });
  t.after(app.close);
  await app.current.saveProfilePreferences("second", { alias: "工作助手", is_default: true });
  await app.settle();
  assert.deepEqual(app.current.profiles, updated);
  assert.deepEqual((await cache.get("directory")).profiles, updated);
  assert.deepEqual(requests[0], { path: "/profiles/second/preferences", method: "PUT", body: { alias: "工作助手", is_default: true } });
  reject = true;
  await assert.rejects(app.current.saveProfilePreferences("second", { alias: "失败" }), /别名过长/);
  await app.settle();
  assert.deepEqual(app.current.profiles, updated);
  assert.deepEqual((await cache.get("directory")).profiles, updated);
});

test("配置档案保存不会被已在途的旧目录响应覆盖", async (t) => {
  const cache = memoryCache();
  const original = [{ profile_id: "first", label: "default" }];
  const updated = [{ ...original[0], alias: "助手", avatar_url: "/mobile/v1/profiles/first/avatar?v=new" }];
  let hold = false, release, remote = original;
  const app = await workspace(cache, async () => { remote = updated; return updated; }, [], { profiles: () => {
    if (hold) { hold = false; return new Promise((resolve) => { release = resolve; }); }
    return remote;
  } });
  t.after(app.close);
  hold = true;
  const refresh = app.current.refresh();
  await app.settle();
  const saving = app.current.saveProfilePreferences("first", { alias: "助手" });
  await app.settle();
  release(original);
  await Promise.all([refresh, saving]);
  await app.settle();
  assert.deepEqual(app.current.profiles, updated);
  assert.deepEqual((await cache.get("directory")).profiles, updated);
});

test("保存回执不能覆盖插件或另一设备刚刚写入的新头像和默认项", async (t) => {
  const cache = memoryCache();
  const original = [{ profile_id: "first", label: "default" }, { profile_id: "second", label: "work" }];
  const receipt = [{ ...original[0], alias: "助手" }, original[1]];
  const latest = [{ ...receipt[0], avatar_url: "/mobile/v1/profiles/first/avatar?v=plugin" }, { ...original[1], is_default: true }];
  let remote = original, release, hold = false;
  const app = await workspace(cache, async () => { remote = latest; return receipt; }, [], { profiles: () => {
    if (hold) { hold = false; return new Promise((resolve) => { release = resolve; }); }
    return remote;
  } });
  t.after(app.close);
  hold = true;
  const refresh = app.current.refresh();
  await app.settle();
  const saving = app.current.saveProfilePreferences("first", { alias: "助手" });
  await app.settle();
  release(latest);
  await Promise.all([refresh, saving]);
  await app.settle();
  assert.deepEqual(app.current.profiles, latest);
  assert.deepEqual((await cache.get("directory")).profiles, latest);
});

test("按话题保存文本与附件，退后台立即写盘，冷启动按需恢复附件且不自动发送", async (t) => {
  const cache = memoryCache();
  const files = [{ name: "draft.txt", mime: "text/plain", content_base64: "QQ==" }];
  const app = await workspace(cache, assert.fail);
  app.current.changeDraft("topic", { files });
  await app.settle();
  app.current.changeDraft("topic", { text: "保留文字" });
  app.current.changeDraft("local", { text: "新话题" }, "profile");
  assert.ok(app.delays.includes(250));
  assert.equal(await cache.get("draft:local"), undefined);
  await app.appState("background");
  assert.equal((await cache.get("draft:local")).text, "新话题");
  assert.deepEqual(await cache.get("draft-files:topic"), files);
  assert.equal((await cache.get("draft:topic")).files, undefined);
  app.close();
  const next = await workspace(cache, assert.fail, [], { topicId: null });
  t.after(next.close);
  assert.equal(next.current.draftItems.local.profile_id, "profile");
  assert.equal(next.current.draftItems.topic.text, "保留文字");
  assert.equal(next.current.draftAttachments.topic, undefined);
  await next.selectTopic("topic");
  assert.deepEqual(next.current.draftAttachments.topic, files);
  assert.equal(next.current.pending.length, 0);
  next.current.changeDraft("topic", { files: [], text: "" });
  await next.settle();
  assert.equal(await cache.get("draft:topic"), undefined);
  assert.equal(await cache.get("draft-files:topic"), undefined);
  assert.equal(next.current.draftItems.local.text, "新话题");
});

test("入队失败保留原草稿，明确拒绝的消息可连同附件移回草稿再编辑", async (t) => {
  const cache = memoryCache();
  const item = { ...supplemental, attachments: [{ name: "doc.md", content_base64: "QQ==" }] };
  let attempts = 0;
  const app = await workspace(cache, async () => { attempts++; throw new ApiError(422, "INVALID", "格式不对", false); });
  app.current.changeDraft("topic", { text: item.text, files: item.attachments });
  await app.settle();
  const write = cache.batch;
  cache.batch = async () => { throw new Error("磁盘已满"); };
  await assert.rejects(app.current.enqueue(item), /磁盘已满/);
  assert.equal((await cache.get("draft:topic")).text, item.text);
  assert.deepEqual(app.current.draftAttachments.topic, item.attachments);
  cache.batch = write;
  await app.current.enqueue(item);
  await app.settle();
  assert.equal(await cache.get("draft:topic"), undefined);
  assert.equal(await cache.get("draft-files:topic"), undefined);
  assert.equal(app.current.pending[0].error, "格式不对");
  await assert.rejects(app.current.editPending(item), /明确拒绝/);
  await app.current.editPending(app.current.pending[0]);
  await app.settle();
  assert.equal(app.current.pending.length, 0);
  assert.deepEqual(await cache.list("pending:"), []);
  app.close();
  const next = await workspace(cache, assert.fail);
  t.after(next.close);
  assert.equal(next.current.draftItems.topic.text, item.text);
  assert.deepEqual(next.current.draftAttachments.topic, item.attachments);
  assert.equal(attempts, 1);
});

test("普通会话只取最近 40 条并复用离线历史，窗口外提交须持久化回执才移除", async (t) => {
  const cache = memoryCache();
  const messages = Array.from({ length: 43 }, (_, i) => ({ message_id: "m" + i, role: "assistant", text: String(i), status: "final" }));
  const receipt = { ...messages[0], role: "user", submission_id: supplemental.submission_id };
  messages[0] = receipt;
  let confirmed = false, offline = false;
  const request = async (path) => {
    if (path === "/directory") return { profiles: [], topics: [topic], archived_ids: [], inbox_index: [] };
    if (path === "/topics/topic/submissions") return receipt;
    if (path === "/topics/topic/submissions/supplemental-id") return confirmed ? receipt : messages[1];
    if (path === "/topics/topic/history?before=older") {
      if (offline) throw new Error("断网");
      return { messages: messages.slice(0, 3), next_cursor: null };
    }
    assert.fail(path);
  };
  const mount = () => workspace(cache, request, messages, { features: { directory_v2: true } });
  const app = await mount();
  assert.equal(app.current.detail.messages.length, 40);
  await app.current.enqueue(supplemental);
  await app.settle();
  assert.equal(app.current.pending.length, 1);
  confirmed = true;
  await app.current.refresh();
  await app.settle();
  assert.equal(app.current.pending.length, 0);
  assert.deepEqual(await cache.get("submission-receipt:supplemental-id"), receipt);
  assert.equal(await cache.get("topic:topic"), undefined);
  await app.current.loadOlderHistory("topic");
  await app.settle();
  assert.deepEqual((await app.current.readFullTopic("topic")).messages, messages);
  app.close();
  offline = true;
  const restored = await mount();
  t.after(restored.close);
  await restored.current.loadOlderHistory("topic");
  await restored.settle();
  assert.deepEqual(restored.current.historyByTopic.topic.messages, messages.slice(0, 3));
});

test("目录只需索引即可跨页标记已读，置顶随设备恢复，状态查询按活跃程度降频", async (t) => {
  const cache = memoryCache();
  const inbox_index = Array.from({ length: 92 }, (_, i) => ({ inbox_id: "i" + i, profile_id: i < 90 ? "one" : "two" }));
  let activity = "idle";
  const request = async (path) => {
    if (path === "/directory") return { profiles: [], topics: [topic], archived_ids: ["old"], inbox_index };
    if (path === "/inbox/i91") return { ...inbox_index[91], text: "完整正文" };
    assert.fail(path);
  };
  const mount = () => workspace(cache, request, [], { features: { directory_v2: true }, status: () => ({ activity }) });
  const app = await mount();
  assert.equal(app.current.inbox.length, 0);
  assert.equal(app.current.unreadInboxIds.size, 92);
  assert.equal((await app.current.readInboxItem("i91")).text, "完整正文");
  await app.current.markInboxRead(app.current.inboxIndex.filter((item) => item.profile_id === "one").map((item) => item.inbox_id));
  await app.current.togglePin("topic");
  assert.ok(app.delays.includes(15_000));
  activity = "running";
  await app.pollStatus();
  assert.ok(app.delays.includes(3000));
  await app.appState("background");
  assert.ok(!app.delays.includes(3000));
  app.close();
  const restored = await mount();
  t.after(restored.close);
  assert.deepEqual([...restored.current.unreadInboxIds], ["i90", "i91"]);
  assert.deepEqual(restored.current.pinned, ["topic"]);
  await restored.current.togglePin("topic");
  await restored.settle();
  assert.deepEqual(restored.current.pinned, []);
});

test("当前会话只收详情，后台完成合并刷新一次并只提醒一次", async (t) => {
  let socket, rows = [{ ...topic, topic_id: "other", activity: "running", last_submission_id: "s1" }];
  let full = 0, partial = 0, detail = 0;
  const app = await workspace(memoryCache(), async (path) => {
    if (path === "/directory") { full++; return { profiles: [], topics: [topic, ...rows], archived_ids: [], inbox_index: [] }; }
    if (path === "/directory/topics") { partial++; return [topic, ...rows]; }
    assert.fail(path);
  }, [], { features: { directory_v2: true }, socket: (value) => { socket = value; }, recent: () => { detail++; } });
  t.after(app.close);
  const change = (id) => socket.onmessage({ data: JSON.stringify({ type: "changed", topic_id: id }) });
  const initial = detail;
  assert.equal(app.current.completion, undefined);
  change("topic");
  await app.syncNotice();
  assert.equal(detail, initial + 1);
  assert.equal(partial, 0);
  rows = [{ ...rows[0], activity: "completed" }];
  change("other");
  change("other");
  await app.syncNotice();
  assert.equal(full, 1);
  assert.equal(partial, 1);
  assert.equal(detail, initial + 1);
  assert.equal(app.current.completion.topic_id, "other");
  app.current.dismissCompletion();
  change("other");
  await app.syncNotice();
  assert.equal(app.current.completion, undefined);
});

test("通知目标在首屏时不取全量，旧消息仍能准确打开", async (t) => {
  const cache = memoryCache();
  const messages = Array.from({ length: 100 }, (_, i) => ({ message_id: "m" + i, role: "assistant", text: String(i), status: "final" }));
  const app = await workspace(cache, assert.fail, messages);
  t.after(app.close);
  const signal = new AbortController().signal;
  const latest = await app.current.readNotificationTopic("topic", signal, "m99");
  assert.equal(latest.messages.length, 40);
  assert.equal(await cache.get("topic:topic"), undefined);
  const old = await app.current.readNotificationTopic("topic", signal, "m2");
  assert.equal(old.messages[2].message_id, "m2");
  await app.current.refresh();
  await app.settle();
  assert.equal(app.current.historyByTopic.topic.messages.length, 60);
});

test("附件读取失败仍可找回草稿文字，重试成功后解除等待", async (t) => {
  const cache = memoryCache();
  await cache.set("draft:topic", { topic_id: "topic", text: "文字", fileKey: "draft-files:topic" });
  const app = await workspace(cache, assert.fail);
  t.after(app.close);
  assert.equal(app.current.missingDraftFiles, true);
  assert.equal(app.current.draftItems.topic.text, "文字");
  const files = [{ name: "a.txt", content_base64: "QQ==" }];
  await cache.set("draft-files:topic", files);
  await app.current.restoreDraftFiles("topic");
  await app.settle();
  assert.deepEqual(app.current.draftAttachments.topic, files);
  assert.equal(app.current.draftLoading, false);
});

test("慢速写盘完成时，不清除发送后继续输入的新内容和引用附件", async (t) => {
  const cache = memoryCache();
  const files = [{ name: "a.txt", content_base64: "QQ==" }];
  const app = await workspace(cache, assert.fail);
  t.after(app.close);
  app.current.changeDraft("topic", { text: supplemental.text, files });
  await app.appState("background");
  const write = cache.batch;
  let release;
  cache.batch = async (rows) => {
    if (rows[0][0].startsWith("pending:")) await new Promise((resolve) => { release = resolve; });
    await write(rows);
  };
  const saving = app.current.enqueue({ ...supplemental, attachments: files });
  await app.settle();
  app.current.changeDraft("topic", { text: "下一条消息" });
  release();
  await saving;
  await app.settle();
  assert.equal((await cache.get("draft:topic")).text, "下一条消息");
  assert.deepEqual(await cache.get("draft-files:topic"), files);
  assert.equal((await cache.list("pending:")).length, 1);
});
