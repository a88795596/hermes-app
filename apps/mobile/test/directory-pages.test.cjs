const assert = require("node:assert/strict");
const test = require("node:test");
const { readFileSync } = require("node:fs");
const ts = require("typescript");

function compile(module, dependencies) {
  const exports = {};
  const { outputText } = ts.transpileModule(readFileSync(require.resolve(module), "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
  });
  new Function("exports", "require", outputText)(exports, (name) => {
    assert.ok(name in dependencies, name);
    return dependencies[name];
  });
  return exports;
}

function mount(t, name, props) {
  const values = [], effects = [], dispose = [];
  let cursor = 0;
  const react = {
    useRef() { return values[cursor++] ??= {}; },
    useState(initial) {
      const index = cursor++;
      if (!(index in values)) values[index] = initial;
      return [values[index], (next) => { values[index] = typeof next === "function" ? next(values[index]) : next; }];
    },
    useEffect(effect, deps) {
      const index = cursor++;
      if (values[index] && deps.every((dep, i) => Object.is(values[index][i], dep))) return;
      values[index] = deps;
      effects.push(() => { dispose[index]?.(); dispose[index] = effect(); });
    },
  };
  const jsx = (type, props, key) => ({ type, props, key });
  const api = { isPermanentApiFailure: () => false };
  const pages = compile("../src/directory-pages.tsx", {
    react, "react/jsx-runtime": { jsx, jsxs: jsx },
    "react-native": { Keyboard: { dismiss() {} }, Pressable: "Pressable", Text: "Text" },
    "@hermes-mobile/protocol": { TOPIC_HISTORY_PAGE_SIZE: 40 },
    "./ui/theme": { useTheme: () => ({ colors: {}, styles: {} }), Field: "Field", Action: "Action" },
    "./sync/directory": compile("../src/sync/directory.ts", { "./api": api }),
    "./sync/api": api, "./inbox/inbox": { InboxList: "InboxList" }, "./chat/topic-list": {}, "./ui/text": {},
  });
  t.after(() => dispose.forEach((cleanup) => cleanup?.()));
  return () => {
    cursor = 0;
    const nodes = pages[name](props).props.children.flat().filter(Boolean);
    effects.splice(0).forEach((effect) => effect());
    return nodes;
  };
}

const flush = () => new Promise(setImmediate);
const field = (nodes) => nodes.find((node) => node.type === "Field").props;
const list = (nodes) => nodes.find((node) => node.type === "InboxList").props;
const pager = (nodes) => nodes.find((node) => node.type?.name === "PageActions").props;

test("收件箱每次只读一页摘要，筛选从首条未读开始，详情单独读取", async (t) => {
  const inboxIndex = Array.from({ length: 110 }, (_, n) => ({ inbox_id: String(n), profile_id: n < 95 ? "a" : "b" }));
  const calls = [], details = [], opened = [];
  const workspace = {
    cache: { async set() {} }, ready: true, directory_v2: true, inboxIndex,
    unreadInboxIds: new Set(["0", "60", "89", "101"]),
    async call(path, { body }) {
      assert.equal(path, "/inbox/summaries");
      calls.push(body.ids);
      return body.ids.map((inbox_id) => ({ inbox_id, text: "摘要" }));
    },
    async readInboxItem(inbox_id) { details.push(inbox_id); return { inbox_id, text: "全文" }; },
  };
  const render = mount(t, "InboxPage", { workspace, profile: "a", open: (item) => opened.push(item) });
  render();
  await flush();
  assert.equal(list(render()).items.length, 40);
  assert.equal(pager(render()).more, true);
  pager(render()).change(40);
  render();
  await flush();
  assert.equal(list(render()).items[0].inbox_id, "40");
  list(render()).onUnreadOnly(true);
  render();
  await flush();
  assert.equal(pager(render()).index, 0);
  assert.deepEqual(calls.map((ids) => ids.length), [40, 40, 3]);
  assert.deepEqual(calls[2], ["0", "60", "89"]);
  assert.deepEqual(details, []);
  list(render()).onOpen(list(render()).items[2]);
  await flush();
  assert.deepEqual(details, ["89"]);
  assert.deepEqual(opened, [{ inbox_id: "89", text: "全文" }]);
});

test("搜索丢弃迟到结果，合并活动与归档标题，并定位指定消息", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let release;
  const opened = [];
  const match = { topic_id: "archived", title: "报告存档", message_id: "target", archived: true, snippet: "收到报告" };
  const workspace = {
    directory_v2: true, topics: [{ topic_id: "active", title: "报告" }],
    async call(path, { body }) {
      assert.equal(path, "/messages/search");
      if (body.query === "旧") return new Promise((resolve) => { release = resolve; });
      if (body.before) return { matches: [match], next_cursor: null };
      return { archived_titles: [{ ...match }], matches: [], next_cursor: "next" };
    },
    async readNotificationTopic(id, signal, messageId) {
      assert.equal(id, "archived");
      assert.equal(messageId, "target");
      assert.equal(signal.aborted, false);
      return { messages: [match] };
    },
  };
  const render = mount(t, "SearchPage", { workspace, open: (...args) => opened.push(args) });
  for (const term of ["旧", "报告"]) {
    field(render()).onChangeText(term);
    render();
    t.mock.timers.tick(300);
    await flush();
  }
  release({ matches: [{ ...match, message_id: "stale" }], next_cursor: null });
  await flush();
  render().find((node) => node.type === "Action").props.onPress();
  await flush();
  const results = render().filter((node) => node.type === "Pressable");
  assert.deepEqual(results.map((row) => row.key), ["active", "archived", "target"]);
  results[2].props.onPress();
  await flush();
  assert.deepEqual(opened, [["archived", "target", true]]);
});
