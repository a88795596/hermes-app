const assert = require("node:assert/strict");
const { loadChat, renderTranscript } = require("./chat-renderer.cjs");
const test = require("node:test");

function mount(props, platform = "ios", options = {}) {
  const { infiniteHistory = false, webList } = options;
  const values = [], effects = [], calls = [];
  let cursor = 0;
  let submissions = 0;
  const jsx = (type, props, key) => type === "FlatList" ? renderTranscript(props, options)
    : type?.name === "ConversationTranscript" ? type({ ...props, infiniteHistory, active: options.active }) : ({ type, props, key });
  const exported = loadChat("conversation", (name) => {
    switch (name) {
      case "react/jsx-runtime": return { jsx, jsxs: jsx, Fragment: "Fragment" };
      case "react": return {
        useState(initial) {
          const index = cursor++;
          if (!(index in values)) values[index] = initial;
          return [values[index], (value) => { values[index] = typeof value === "function" ? value(values[index]) : value; }];
        },
        useRef(current) { return values[cursor++] ??= { current }; },
        useImperativeHandle(ref, create) { if (typeof ref === "function") ref(create()); else if (ref) ref.current = create(); },
        useEffect(effect, dependencies) {
          const index = cursor++;
          if (!values[index] || dependencies.some((value, i) => value !== values[index][i])) effects.push(effect);
          values[index] = dependencies;
        },
        useCallback: (callback) => callback, useEffectEvent: (callback) => callback, useMemo: (make) => make(),
      };
      case "react-native": return {
        ActivityIndicator: "ActivityIndicator", FlatList: "FlatList", Pressable: "Pressable", Text: "Text", View: "View", ScrollView: "ScrollView",
        KeyboardAvoidingView: "KeyboardAvoidingView", RefreshControl: "RefreshControl",
        StyleSheet: { create: (styles) => styles, hairlineWidth: 1 }, Platform: { OS: platform },
        Keyboard: { dismiss() {} }, useWindowDimensions: () => ({ width: 390 }),
      };
      case "react-native-reanimated": return { default: { View: "Animated.View" } };
      case "react-native-safe-area-context": return { useSafeAreaInsets: () => ({ top: 0 }) };
      case "expo-crypto": return { randomUUID: () => `submission-${++submissions}` };
      case "expo-web-browser": return {};
      case "@hermes-mobile/protocol": return { MAX_ATTACHMENTS: 5 };
      case "../ui/haptics": return { haptic() {} };
      case "../ui/alerts": return { useAlert: () => ({ alert() {} }) };
      case "../ui/motion": return { motion: {}, useReduceMotion: () => true };
      case "../ui/text": return { profileLabel: (label) => label };
      case "../ui/theme": return {
        useTheme: () => ({ colors: { tint: "highlight" }, styles: { caption: { color: "#735F50", fontSize: 13 } } }), Action: "Action", CloseButton: "CloseButton",
        Field: "Field", Icon: "Icon", Notice: "Notice",
      };
      case "./client-commands": return require("../src/chat/client-commands.ts");
      case "./client-actions": return { ClientCommandPanel: "ClientCommandPanel", BatteryLabel: "BatteryLabel", deviceCommandAvailable: () => true,
        copyResponse: async (messages, args) => calls.push({ kind: "copy", messages, args }),
        exportChat: async (messages, title, args) => calls.push({ kind: "save", messages, title, args }) };
      case "./nous-login": return { NousLogin: "NousLogin" };
      case "./composer-menu": return { reasoningLabels: {} };
      case "./answer-markdown": return { AnswerMarkdown: "AnswerMarkdown" };
      case "./approval-content": return { ApprovalContent: "ApprovalContent" };
      case "./assistant-stream-border": return { AssistantStreamBorder: "AssistantStreamBorder" };
      case "./message-attachments": return { MessageAttachments: "MessageAttachments" };
      case "./attachments": return {};
      case "./attachment-content": return require("../src/chat/attachment-content.ts");
      case "./model-picker": return {};
      case "./native-command": return { NativeCommandSheet: "NativeCommandSheet" };
      case "./settings-drawer": return {};
      case "./use-speech-input": return { useSpeechInput: (_id, _enabled, draft) => ({
        available: false, state: "idle", busy: false, start: async () => {}, stop: async () => draft,
      }) };
      default: throw new Error(`Unexpected dependency: ${name}`);
    }
  });
  const render = () => {
    cursor = 0;
    const tree = exported.Conversation(props);
    const transcript = find(tree, (node) => node.type === "FlatList" && node.props.onContentSizeChange);
    transcript.props.ref.current = {
      getScrollableNode: () => webList,
      scrollToOffset: ({ offset, animated }) => calls.push({ kind: "message", y: offset, animated }),
      scrollToIndex: (args) => calls.push({ kind: "index", ...args }),
      getNativeScrollRef: () => ({ scrollToEnd: () => calls.push({ kind: "end" }) }),
    };
    effects.splice(0).forEach((effect) => effect());
    return tree;
  };
  return { render, calls };
}

function find(node, predicate) {
  if (Array.isArray(node)) return node.map((child) => find(child, predicate)).find(Boolean);
  if (!node?.props) return;
  if (predicate(node)) return node;
  return find(node.props.children, predicate);
}
const transcript = (tree) => find(tree, (node) => node.type === "FlatList" && node.props.onContentSizeChange);
const message = (tree, id) => find(tree, (node) => node.key === id);
const layout = (node, y, height) => node.props.onLayout?.({ nativeEvent: { layout: { y, height } } });
const reply = (message_id) => ({ message_id, role: "assistant", status: "final", text: message_id });
const scrollEvent = (y, contentHeight = 1600, viewportHeight = 600) => ({
  nativeEvent: { contentSize: { height: contentHeight }, layoutMeasurement: { height: viewportHeight }, contentOffset: { y } },
});

test("已保存的鼠标模式不会接管 iOS 和 Android 会话的指针事件", () => {
  for (const platform of ["ios", "android"]) {
    const input = props();
    input.workspace.displaySettings = { mouse: "buttons" };
    const app = mount(input, platform);
    for (const mode of ["buttons", "all"]) {
      input.workspace.displaySettings.mouse = mode;
      const scroll = transcript(app.render()).props;
      for (const handler of ["onPointerDownCapture", "onPointerMoveCapture", "onPointerUpCapture", "onPointerCancelCapture", "onWheel"])
        assert.equal(scroll[handler], undefined);
      assert.equal(typeof scroll.onScrollBeginDrag, "function");
    }
  }
});
function props(overrides = {}) {
  return { id: "topic", topic: { status: "ready" }, draft: "下一条", attachments: [], session: {},
    workspace: { ready: true, network: "online", connector_online: true, reasoning_supported: true,
      profiles: [], pending: [], detail: { messages: [] }, enqueue: async () => {} },
    onDraftChange() {}, onAttachmentsChange() {}, ...overrides };
}

test("分页后的历史、导出和按序号复制命令仍可读取当前会话的完整消息", async () => {
  const all = [reply("first"), reply("latest")];
  for (const command of ["/history", "/save md", "/copy 1"]) {
    const input = props({ draft: command });
    const readIds = [];
    const topic = { topic_id: input.id, title: "当前会话" };
    input.workspace.detail = { topic, messages: all.slice(-1), history_cursor: "before" };
    input.workspace.readFullTopic = async (id) => { readIds.push(id); return { topic, messages: all }; };
    const screen = mount(input, "web");
    find(screen.render(), (node) => node.props.accessibilityLabel === "发送").props.onPress();
    await new Promise(setImmediate);
    assert.deepEqual(readIds, [input.id]);
    if (command === "/history") {
      const panel = find(screen.render(), (node) => node.type === "ClientCommandPanel");
      assert.deepEqual(panel.props.messages, all);
    } else {
      const { kind, messages, args } = screen.calls.at(-1);
      assert.deepEqual(messages, all);
      assert.deepEqual([kind, args], command.slice(1).split(" "));
    }
  }
});

test("审批按首次出现的位置与消息交错，追加提问、刷新和状态变化都不移动卡片", () => {
  const input = props();
  const detail = input.workspace.detail;
  const ask = (id) => ({ ...reply(id), role: "user", submission_id: id });
  const control = (control_id, extra = {}) => ({ control_id, kind: "approval", prompt: "请求", choices: ["deny"], status: "pending", ...extra });
  detail.messages = [ask("q1"), { ...reply("a1"), submission_id: "q1" }];
  const first = control("first", { after_message_id: "q1" });
  detail.controls = [first, control("legacy", { submission_id: "q1" }), control("during", { after_message_id: "a1" }),
    control("before", { after_message_id: null }), control("undated")];
  const order = () => {
    const { data, keyExtractor } = transcript(mount(input).render()).props;
    return data.map(keyExtractor);
  };
  const initial = ["control-undated", "control-before", "q1", "control-first", "control-legacy", "a1", "control-during"];
  assert.deepEqual(order(), initial);
  detail.messages.push(ask("q2"), reply("a2"));
  input.workspace.pending.push({ topic_id: "topic", submission_id: "outbox", created_at: 1, text: "下一问" });
  for (const status of ["pending", "responding", "unknown", "closed"]) {
    first.status = status;
    assert.deepEqual(order(), [...initial, "q2", "a2", "pending:outbox"]);
  }
  detail.messages[1].text = "";
  assert.ok(order().includes("control-during"), "隐藏的空回复仍然保留其后的审批");
});

test("普通话题和持续会话首次加载长记录时默认显示最新消息", () => {
  for (const infiniteHistory of [false, true]) {
    const input = props();
    input.workspace.historyByTopic = {};
    const screen = mount(input, "ios", { infiniteHistory });
    const initial = transcript(screen.render());
    layout(initial, 0, 600);
    initial.props.onContentSizeChange(390, 600);

    input.workspace.detail.messages = [reply("first"), reply("latest")];
    const list = transcript(screen.render()).props;
    screen.calls.length = 0;
    list.onScroll(scrollEvent(0, 1600));
    list.onContentSizeChange(390, 1600);
    assert.deepEqual(screen.calls.at(-1), { kind: "end" }, "首次布局上报顶部位置后仍应定位到末尾");

    screen.calls.length = 0;
    list.onScroll(scrollEvent(1000, 2000));
    list.onContentSizeChange(390, 2000);
    assert.deepEqual(screen.calls.at(-1), { kind: "end" }, "消息再次增高后仍应显示末尾");

    screen.calls.length = 0;
    list.onScroll(scrollEvent(0, 2000));
    assert.deepEqual(screen.calls.at(-1), { kind: "end" }, "最后一次布局后如仍停在顶部，也应定位到末尾");

    list.onScrollBeginDrag();
    list.onScroll(scrollEvent(400, 2000));
    screen.calls.length = 0;
    list.onContentSizeChange(390, 2200);
    assert.deepEqual(screen.calls, [], "上滑阅读历史后保留用户的位置");
  }
});

test("预加载的档案首次切入时定位到末尾，手动上滑后切回保留位置", () => {
  const input = props();
  input.workspace.historyByTopic = {};
  input.workspace.detail.messages = [reply("first"), reply("latest")];
  const options = { infiniteHistory: true, active: false };
  const screen = mount(input, "ios", options);
  screen.render();
  screen.calls.length = 0;
  options.active = true;
  const list = transcript(screen.render()).props;
  assert.deepEqual(screen.calls, [{ kind: "end" }]);

  list.onScrollBeginDrag();
  list.onScroll(scrollEvent(400));
  screen.calls.length = 0;
  options.active = false;
  screen.render();
  options.active = true;
  screen.render();
  assert.deepEqual(screen.calls, []);
});

test("普通话题和持续会话都关闭 iOS 状态栏点按回顶", () => {
  for (const infiniteHistory of [false, true]) {
    const input = props();
    input.workspace.historyByTopic = {};
    const screen = mount(input, "ios", { infiniteHistory });
    assert.equal(transcript(screen.render()).props.scrollsToTop, false);
  }
});

test("网页通过键盘或滚动条离开底部后，消息增长保留阅读位置", () => {
  const input = props();
  input.workspace.detail.messages = [reply("first"), reply("latest")];
  const screen = mount(input, "web");
  const list = transcript(screen.render()).props;
  list.onScroll(scrollEvent(1000));
  list.onScroll(scrollEvent(400));
  screen.calls.length = 0;
  list.onContentSizeChange(390, 1800);
  assert.deepEqual(screen.calls, []);

  list.onScroll(scrollEvent(1200, 1800));
  list.onContentSizeChange(390, 1900);
  assert.deepEqual(screen.calls.at(-1), { kind: "end" });
});

test("通知目标异步加载后定位，后续布局变化不跳到底部", () => {
  const input = props({ targetMessageId: "reply" });
  const screen = mount(input);
  transcript(screen.render()).props.onContentSizeChange();
  assert.deepEqual(screen.calls, [], "目标加载前不能跳到底部");
  input.workspace.detail.messages = [reply("earlier"), reply("reply"), reply("later")];
  let tree = screen.render();
  layout(message(tree, "reply"), 480);
  assert.deepEqual(screen.calls.at(-1), { kind: "message", y: 472, animated: false });
  transcript(tree).props.onScroll(scrollEvent(1000));
  transcript(tree).props.onContentSizeChange();
  assert.equal(screen.calls.at(-1).kind, "message", "程序滚动触发 onScroll 不能恢复跟随底部");
  layout(message(tree, "reply"), 620);
  assert.equal(screen.calls.at(-1).y, 612, "图片等内容改变高度后更新目标位置");
});

test("通知定位的回复保持助手样式，只有用户消息显示发送气泡", () => {
  for (const targetMessageId of [undefined, "reply"]) {
    const input = props({ targetMessageId });
    input.workspace.detail.messages = [{ ...reply("question"), role: "user" }, reply("reply")];
    const tree = mount(input).render();
    const answer = message(tree, "reply");
    const hasBubble = (node) => Object.assign({}, ...[node.props.style].flat(Infinity)).backgroundColor === "highlight";
    assert.equal(find(answer, hasBubble), undefined, "助手回复及其容器不能套用发送气泡背景");
    assert.ok(find(answer, (node) => node.type === "AnswerMarkdown" && node.props.text === "reply"));
    const question = message(tree, "question");
    assert.ok(find(question, hasBubble), "用户消息保留发送气泡");
    assert.ok(find(question, (node) => node.props.accessibilityLabel === "你：question"));
  }
});

test("回复状态行更新进度，压缩警告独立于正文且在完成后保留", () => {
  const input = props();
  const warning = "上下文压缩暂不可用。";
  const progress = "⏳ 正在处理——3 分钟";
  const question = { ...reply("question"), role: "user", status: "streaming", submission_id: "turn",
    reply_status: { progress } };
  const answer = { ...reply("answer"), status: "streaming", submission_id: "turn",
    reply_status: { warning, progress: "第 6 轮迭代" } };
  const status = (tree, value) => find(tree, (node) => node.type === "Text" && node.props.children === value);
  input.workspace.detail.messages = [question];
  const screen = mount(input);
  assert.ok(status(message(screen.render(), "question"), progress));

  input.workspace.detail.messages = [question, answer];
  const running = screen.render();
  assert.equal(status(message(running, "question"), progress), undefined);
  assert.ok(status(message(running, "answer"), progress));
  assert.ok(find(running, (node) => node.type === "Notice" && node.props.children === warning));
  assert.ok(find(running, (node) => node.type === "AnswerMarkdown" && node.props.text === "answer"));

  input.workspace.detail.messages = [{ ...question, status: "unknown" }, answer];
  assert.equal(status(screen.render(), "第 6 轮迭代"), undefined);

  input.workspace.detail.messages = [question, { ...answer, status: "final" }];
  const finished = screen.render();
  assert.equal(status(finished, progress), undefined);
  assert.ok(find(finished, (node) => node.type === "Notice" && node.props.children === warning));
});

test("自我改进回顾以正文下方的灰色小字显示", () => {
  const input = props();
  const summary = "💾 自我改进回顾：技能 'sdlc-review' 已修补";
  input.workspace.detail.messages = [reply("answer"), { ...reply("review"), text: "", reply_status: { review_summary: summary } }];
  const tree = mount(input).render();
  assert.ok(find(message(tree, "answer"), (node) => node.type === "AnswerMarkdown"));
  const review = message(tree, "review");
  assert.equal(find(review, (node) => node.type === "AnswerMarkdown"), undefined);
  const text = find(review, (node) => node.type === "Text" && node.props.children === summary);
  assert.deepEqual(Object.assign({}, ...[text?.props.style].flat()), { color: "#666666", fontSize: 13 });
});

test("切换通知目标能定位已布局的消息，切换话题不会保留旧目标", () => {
  const input = props({ targetMessageId: "first" });
  input.workspace.detail.messages = [reply("first"), reply("second")];
  const screen = mount(input);
  const tree = screen.render();
  layout(message(tree, "first"), 300);
  layout(message(tree, "second"), 700);
  input.targetMessageId = "second";
  screen.render();
  assert.deepEqual(screen.calls.at(-1), { kind: "message", y: 692, animated: false });
  input.id = "next-topic";
  input.targetMessageId = undefined;
  input.workspace.detail.messages = [];
  transcript(screen.render()).props.onContentSizeChange();
  assert.equal(screen.calls.at(-1).kind, "end");
});

test("用户拖动后不再拉回通知消息，主动滚到底部后恢复跟随", () => {
  const input = props({ targetMessageId: "reply" });
  input.workspace.detail.messages = [reply("reply")];
  const screen = mount(input);
  const tree = screen.render();
  layout(message(tree, "reply"), 480);
  const list = transcript(tree);
  list.props.onScrollBeginDrag?.();
  list.props.onScroll(scrollEvent(400));
  screen.calls.length = 0;
  list.props.onContentSizeChange();
  assert.deepEqual(screen.calls, [], "用户阅读其他消息时不强制滚动");
  list.props.onScroll(scrollEvent(1000));
  list.props.onContentSizeChange();
  assert.deepEqual(screen.calls, [{ kind: "end" }]);
});

test("每次发送都在内容足够滚动后定位到本次的气泡", async () => {
  const input = props({ targetMessageId: "reply" });
  input.workspace.detail.messages = [reply("reply")];
  input.workspace.enqueue = async (item) => { input.workspace.pending.push(item); };
  const screen = mount(input);
  let tree = screen.render();
  layout(transcript(tree), 0, 600);
  layout(message(tree, "reply"), 480);
  transcript(tree).props.onContentSizeChange(390, 1000);

  for (const { draft, rowTop, contentHeight, expectedHeight, expectedOffset } of [
    { draft: "下一条", rowTop: 940, contentHeight: 1000, expectedHeight: 1532, expectedOffset: 932 },
    { draft: "再问一条", rowTop: 1050, contentHeight: 1532, expectedHeight: 1634, expectedOffset: 1034 },
  ]) {
    input.draft = draft;
    tree = screen.render();
    screen.calls.length = 0;
    find(tree, (node) => node.props.accessibilityLabel === "发送").props.onPress();
    await new Promise(setImmediate);
    tree = screen.render();
    const sent = input.workspace.pending.at(-1);
    layout(message(tree, "pending:" + sent.submission_id), rowTop);
    transcript(tree).props.onContentSizeChange(390, contentHeight);
    assert.deepEqual(screen.calls, [], "内容高度不足时等待新的布局");

    const list = transcript(screen.render());
    const minimumHeight = Object.assign({}, ...[list.props.contentContainerStyle].flat()).minHeight;
    assert.equal(minimumHeight, expectedHeight);
    list.props.onContentSizeChange(390, minimumHeight);
    assert.deepEqual(screen.calls, [{ kind: "message", y: expectedOffset, animated: false }]);
  }
});

test("发送定位随服务端气泡更新，回复增长和手动上滑时保留阅读位置", async () => {
  const input = props();
  const earlier = reply("earlier");
  input.workspace.detail.messages = [earlier];
  input.workspace.enqueue = async (item) => { input.workspace.pending.push(item); };
  const screen = mount(input);
  let tree = screen.render();
  layout(transcript(tree), 0, 600);
  find(tree, (node) => node.props.accessibilityLabel === "发送").props.onPress();
  await new Promise(setImmediate);
  tree = screen.render();
  const sent = input.workspace.pending[0];
  layout(message(tree, "pending:" + sent.submission_id), 940);
  transcript(screen.render()).props.onContentSizeChange(390, 1532);
  screen.calls.length = 0;

  input.workspace.pending = [];
  input.workspace.detail.messages = [earlier, { ...reply("accepted"), role: "user", submission_id: sent.submission_id }, reply("answer")];
  tree = screen.render();
  layout(message(tree, "accepted"), 960);
  const list = transcript(screen.render());
  list.props.onContentSizeChange(390, 1600);
  assert.deepEqual(screen.calls, [{ kind: "message", y: 952, animated: false }]);

  screen.calls.length = 0;
  list.props.onScroll(scrollEvent(952));
  list.props.onContentSizeChange(390, 2200);
  assert.deepEqual(screen.calls, [], "回复增长不拉到末尾");

  layout(list, 0, 800);
  transcript(screen.render()).props.onContentSizeChange(390, 2200);
  assert.deepEqual(screen.calls, [{ kind: "message", y: 952, animated: false }], "可视区域变化后仍对齐到新消息");
  screen.calls.length = 0;
  list.props.onScrollBeginDrag();
  list.props.onScroll(scrollEvent(928, 1752, 800));
  layout(message(tree, "accepted"), 990);
  list.props.onContentSizeChange(390, 2400);
  assert.deepEqual(screen.calls, [], "主动翻阅后不重新定位到发送气泡");
});

test("会话流由用户回翻触发下一页，同一次上滑只请求一次，读到开头后停在原会话", async () => {
  const input = props();
  input.workspace.detail.messages = [reply("latest")];
  const history = { messages: [], hasMore: true, loading: false };
  input.workspace.historyByTopic = { topic: history };
  const requests = [];
  let resolvePage;
  input.workspace.loadOlderHistory = (id) => {
    requests.push(id);
    return new Promise((resolve) => { resolvePage = resolve; });
  };
  const app = mount(input, "android", { infiniteHistory: true });
  let tree = app.render();
  let list = transcript(tree).props;
  assert.deepEqual(list.maintainVisibleContentPosition, { minIndexForVisible: 0 }, "FlatList 自动跳过列表头");
  list.onScroll(scrollEvent(500));
  list.onScroll(scrollEvent(70));
  assert.deepEqual(requests, [], "初始化和程序滚动不会自动翻页");
  list.onScrollBeginDrag();
  list.onScroll(scrollEvent(60));
  list.onScroll(scrollEvent(20, 640, 600));
  app.calls.length = 0;
  list.onContentSizeChange(390, 1900);
  assert.deepEqual(app.calls, [], "短列表翻页期间也不能重新跳到底部");
  await list.refreshControl.props.onRefresh();
  assert.deepEqual(requests, ["topic"]);
  resolvePage();
  await new Promise(setImmediate);

  history.messages = [reply("first"), { ...reply("latest"), text: "旧副本" }];
  history.hasMore = false;
  tree = app.render();
  list = transcript(tree).props;
  assert.ok(message(tree, "first"));
  assert.ok(find(message(tree, "latest"), (node) => node.props.text === "latest"));
  assert.equal(find(tree, (node) => node.props.text === "旧副本"), undefined);
  assert.equal(find(tree, (node) => node.props.title === "加载更早消息"), undefined);
  assert.equal(list.refreshControl.props.enabled, false);
  app.calls.length = 0;
  list.onScrollBeginDrag();
  list.onScroll(scrollEvent(0));
  list.onContentSizeChange(390, 2400);
  await list.refreshControl.props.onRefresh();
  assert.deepEqual(requests, ["topic"]);
  assert.deepEqual(app.calls, []);
});

test("历史请求失败后保留原消息，可手动重试或在短列表中点按加载", async () => {
  const input = props();
  input.workspace.detail.messages = [reply("latest")];
  const history = { messages: [], hasMore: true, loading: false };
  input.workspace.historyByTopic = { topic: history };
  let requests = 0;
  input.workspace.loadOlderHistory = async () => { requests++; };
  const app = mount(input, "ios", { infiniteHistory: true });
  let tree = app.render();
  find(tree, (node) => node.props.title === "加载更早消息").props.onPress();
  await new Promise(setImmediate);
  history.error = "网络中断";
  tree = app.render();
  assert.ok(message(tree, "latest"));
  assert.ok(find(tree, (node) => node.type === "Notice" && node.props.children === "网络中断"));
  const list = transcript(tree).props;
  list.onScroll(scrollEvent(400));
  list.onScrollBeginDrag();
  list.onScroll(scrollEvent(0));
  assert.equal(requests, 1, "错误状态不会持续自动重试");
  find(tree, (node) => node.props.title === "重试加载历史消息").props.onPress();
  assert.equal(requests, 2);
});

test("网页补入历史时保持第一条可见消息的位置，忽略同时追加到末尾的回复高度", (t) => {
  class Element {}
  const original = global.HTMLElement;
  global.HTMLElement = Element;
  t.after(() => { if (original) global.HTMLElement = original; else delete global.HTMLElement; });
  const webList = new Element();
  webList.scrollTop = 40;
  webList.getBoundingClientRect = () => ({ top: 20 });
  let rowContentY = 32;
  const row = { getBoundingClientRect() {
    const top = 20 + rowContentY - webList.scrollTop;
    return { top, bottom: top + 80 };
  } };
  webList.querySelectorAll = () => [row];
  webList.contains = (element) => element === row;
  const input = props();
  input.workspace.detail.messages = [reply("reading")];
  input.workspace.historyByTopic = { topic: { messages: [], hasMore: true, loading: false } };
  input.workspace.loadOlderHistory = async () => {};
  const app = mount(input, "web", { infiniteHistory: true, webList });
  const list = transcript(app.render()).props;
  list.refreshControl.props.onRefresh();
  rowContentY += 550;
  list.onContentSizeChange(390, 2400);
  assert.equal(webList.scrollTop, 590);
  list.onContentSizeChange(390, 2500);
  assert.equal(webList.scrollTop, 590);
});

test("会话流首次同步失败后可以下拉重试", async () => {
  const input = props();
  input.workspace.historyByTopic = {};
  input.workspace.detail = undefined;
  input.workspace.error = "连接已断开";
  let refreshes = 0;
  input.workspace.refresh = async () => { refreshes++; };
  const app = mount(input, "ios", { infiniteHistory: true });
  const refresh = transcript(app.render()).props.refreshControl.props;
  assert.equal(refresh.enabled, true);
  await refresh.onRefresh();
  assert.equal(refreshes, 1);
});

test("网络断开或会话已确认空闲时，过期 streaming 消息不再显示回复中与停止按钮", () => {
  const streaming = [
    { message_id: "u1", role: "user", submission_id: "s1", status: "streaming", text: "你好" },
    { message_id: "a1", role: "assistant", submission_id: "s1", status: "streaming", text: "" },
  ];
  const findText = (tree, text) => find(tree, (node) => node.type === "Text" && node.props.children === text);

  const offline = props();
  offline.workspace.network = "offline";
  offline.workspace.detail.messages = streaming;
  const offlineTree = mount(offline).render();
  assert.equal(findText(offlineTree, "回复中…"), undefined);
  assert.equal(findText(offlineTree, "Hermes 正在回复…"), undefined);
  assert.ok(findText(offlineTree, "网络已断开"));

  const disconnected = props();
  disconnected.workspace.connector_online = false;
  disconnected.workspace.detail.messages = streaming;
  const disconnectedTree = mount(disconnected).render();
  assert.equal(findText(disconnectedTree, "回复中…"), undefined);
  assert.ok(findText(disconnectedTree, "连接器已离线"));

  const idle = props();
  idle.workspace.activity = "idle";
  idle.workspace.detail.messages = streaming;
  const idleTree = mount(idle).render();
  assert.equal(findText(idleTree, "回复中…"), undefined);
  assert.equal(findText(idleTree, "Hermes 正在回复…"), undefined);
  assert.equal(find(idleTree, (node) => node.props?.title === "停止回复"), undefined);
});

test("普通话题只挂载一批消息，能跳到未测量的通知行并回到最新", () => {
  const input = props({ targetMessageId: "m75" });
  input.workspace.detail.messages = Array.from({ length: 40 }, (_, i) => reply("m" + (i + 60)));
  input.workspace.historyByTopic = { topic: { messages: Array.from({ length: 60 }, (_, i) => reply("m" + i)), hasMore: true } };
  const measured = [];
  const options = { first: 0, onCellLayout: (index) => measured.push(index) };
  const app = mount(input, "android", options);
  const tree = app.render();
  const list = transcript(tree).props;
  assert.equal(list.data.length, 33, "通知前只需先渲染一批紧邻的消息");
  assert.ok(list.initialNumToRender < list.data.length && list.windowSize > 0);
  assert.equal(message(tree, "m75"), undefined);
  assert.ok(find(tree, (node) => node.props.title === "加载更早消息"));
  assert.deepEqual(app.calls.at(-1), { kind: "index", index: 8, animated: false });
  list.onScrollToIndexFailed({ index: 8, averageItemLength: 80 });
  assert.deepEqual(app.calls.at(-1), { kind: "message", y: 640, animated: false });
  options.first = 8;
  layout(message(app.render(), "m75"), 6250, 60);
  assert.deepEqual(measured, [8], "透传行布局事件给 FlatList");
  assert.deepEqual(app.calls.at(-1), { kind: "message", y: 6242, animated: false });
  list.onScroll(scrollEvent(6242, 9000));
  find(app.render(), (node) => node.props.accessibilityLabel === "回到最新消息").props.onPress();
  assert.equal(app.calls.at(-1).kind, "end");
  list.onContentSizeChange(390, 9200);
  assert.equal(app.calls.at(-1).kind, "end", "回到最新后恢复自动跟随");
});

test("普通话题上滑加载历史，在原生端保留首条可见消息", () => {
  const input = props();
  input.workspace.detail.messages = [reply("latest")];
  input.workspace.historyByTopic = { topic: { messages: [], hasMore: true, loading: false } };
  const requests = [];
  input.workspace.loadOlderHistory = async (id) => { requests.push(id); };
  const app = mount(input);
  const list = transcript(app.render()).props;
  assert.deepEqual(list.maintainVisibleContentPosition, { minIndexForVisible: 0 });
  list.onScroll(scrollEvent(800));
  list.onScrollBeginDrag();
  list.onScroll(scrollEvent(80));
  list.onScroll(scrollEvent(40));
  assert.deepEqual(requests, [input.id]);
});

test("澄清卡片滚出虚拟窗口再返回时保留答复，重试沿用编号", async () => {
  const input = props();
  input.workspace.detail.messages = Array.from({ length: 30 }, (_, i) => reply("m" + i));
  input.workspace.detail.controls = [{ control_id: "ask", kind: "clarify", prompt: "回复", status: "pending",
    after_message_id: "m0", choices: [] }];
  const submissions = [];
  input.workspace.answer = async (_control, id, text) => {
    submissions.push([id, text]);
    if (submissions.length === 1) throw new Error("超时");
  };
  const options = { first: 0 };
  const app = mount(input, "ios", options);
  const prompt = () => {
    const row = find(app.render(), (node) => node.props.control?.control_id === "ask");
    return row?.type(row.props);
  };
  const field = () => find(prompt(), (node) => node.props.accessibilityLabel === "澄清答复");
  field().props.onChangeText("保留答复");
  options.first = 16;
  assert.equal(prompt(), undefined);
  options.first = 0;
  assert.equal(field().props.value, "保留答复");
  const answer = () => find(prompt(), (node) => node.props.title === "回复").props.onPress();
  answer();
  await new Promise(setImmediate);
  options.first = 16;
  app.render();
  options.first = 0;
  assert.ok(find(prompt(), (node) => node.props.children === "超时"));
  answer();
  await new Promise(setImmediate);
  assert.deepEqual(submissions, [["submission-1", "保留答复"], ["submission-1", "保留答复"]]);
});

test("引用将每一行和附件名作为引用文字，原草稿和附件不丢失", () => {
  const input = props({ draft: "请核对这段话", attachments: [{ name: "原附件", mime: "text/plain" }],
    onAttachmentsChange: () => assert.fail("引用不改变附件") });
  input.workspace.detail.messages = [{ ...reply("one"), text: "/branch\r\n第二行", attachments: [{ name: "报告.pdf" }] }];
  const drafts = [];
  input.onDraftChange = (text) => drafts.push(text);
  const app = mount(input);
  find(app.render(), (node) => node.props.accessibilityLabel === "引用消息").props.onPress();
  assert.deepEqual(drafts, ["> Hermes：/branch\n> 第二行\n> 附件 · 报告.pdf\n\n请核对这段话"]);
});

test("工具栏导出 Markdown 按需读取完整话题，离线缺页时标明范围并保留草稿", async () => {
  const topic = { topic_id: "topic", title: "会话" };
  const messages = [reply("old"), reply("now")];
  for (const history_cursor of [null, "missing"]) {
    const input = props({ topic: { ...topic, status: "ready" }, onDraftChange: () => assert.fail("工具栏操作不改草稿") });
    input.workspace.detail = { topic, messages: [messages[1]], history_cursor: "before" };
    input.workspace.readFullTopic = async () => ({ topic, messages, history_cursor });
    const app = mount(input, "web");
    find(app.render(), (node) => node.props.title === "导出 Markdown").props.onPress();
    await new Promise(setImmediate);
    assert.deepEqual(app.calls.at(-1), { kind: "save", messages, title: topic.title, args: "md" });
    const warning = find(app.render(), (node) => node.props.children === "仅导出了本地已有的记录，部分历史消息尚未下载。");
    assert.equal(Boolean(warning), Boolean(history_cursor));
  }
});

test("服务端消息替换待发行时重新校准同一位置，浏览器的自动锚定不改变发送目标", async () => {
  const input = props();
  input.workspace.detail.messages = [reply("earlier")];
  input.workspace.enqueue = async (item) => { input.workspace.pending.push(item); };
  const app = mount(input, "web");
  let tree = app.render();
  layout(transcript(tree), 0, 600);
  find(tree, (node) => node.props.accessibilityLabel === "发送").props.onPress();
  await new Promise(setImmediate);
  tree = app.render();
  const sent = input.workspace.pending[0];
  layout(message(tree, "pending:" + sent.submission_id), 940);
  transcript(tree).props.onContentSizeChange(390, 1532);
  assert.deepEqual(app.calls.at(-1), { kind: "message", y: 932, animated: false });
  app.calls.length = 0;
  input.workspace.pending = [];
  input.workspace.detail.messages = [reply("earlier"), { ...reply("accepted"), role: "user", submission_id: sent.submission_id }];
  tree = app.render();
  transcript(tree).props.onScroll(scrollEvent(847));
  layout(message(tree, "accepted"), 940);
  assert.deepEqual(app.calls.at(-1), { kind: "message", y: 932, animated: false });
});

test("网页翻页时旧行被虚拟列表回收，浏览器临时限制滚动距离后仍能恢复原锚点", async (t) => {
  class Element {}
  const original = global.HTMLElement;
  global.HTMLElement = Element;
  t.after(() => { if (original) global.HTMLElement = original; else delete global.HTMLElement; });
  const webList = new Element();
  let scrollTop = 30, max = 400, contentY = 28;
  Object.defineProperty(webList, "scrollTop", {
    get: () => scrollTop, set: (y) => { scrollTop = Math.min(max, y); },
  });
  webList.getBoundingClientRect = () => ({ top: 0 });
  const row = () => ({ id: "transcript-message-reading", getBoundingClientRect: () => ({
    top: contentY - scrollTop, bottom: contentY - scrollTop + 90,
  }) });
  let mounted = [row()];
  webList.querySelectorAll = () => mounted;
  webList.contains = (node) => mounted.includes(node);
  const input = props();
  input.workspace.detail.messages = [reply("reading")];
  input.workspace.historyByTopic = { topic: { messages: [], hasMore: true, loading: false } };
  input.workspace.loadOlderHistory = async () => {};
  const app = mount(input, "web", { webList });
  await transcript(app.render()).props.refreshControl.props.onRefresh();
  mounted = [];
  input.workspace.historyByTopic.topic = {
    messages: Array.from({ length: 40 }, (_, i) => reply("m" + i)), hasMore: false, loading: false,
  };
  const list = transcript(app.render()).props;
  assert.deepEqual(app.calls.at(-1), { kind: "index", index: 40, animated: false });
  mounted = [row()];
  contentY = 6028;
  list.onContentSizeChange(390, 1000);
  assert.equal(webList.scrollTop, 400);
  list.onScroll(scrollEvent(400, 1000));
  max = 7200;
  list.onContentSizeChange(390, 7800);
  assert.equal(mounted[0].getBoundingClientRect().top, -2);
});

test("万条通知快照从目标附近挂载，本地翻页不重复请求，回到最新直接打开尾页", () => {
  const input = props({ targetMessageId: "m9350" });
  input.workspace.detail.messages = Array.from({ length: 10000 }, (_, i) => reply("m" + i));
  input.workspace.historyByTopic = { topic: { messages: [], hasMore: false } };
  input.workspace.loadOlderHistory = () => assert.fail("本地已有更早的消息");
  const app = mount(input, "web");
  const list = () => transcript(app.render()).props;
  const initial = list();
  assert.equal(initial.data[initial.initialNumToRender].key, "m9350");
  const tree = app.render();
  find(tree, (node) => node.props.title === "加载更早消息").props.onPress();
  const earlier = list();
  assert.equal(earlier.data.length - initial.data.length, 40);
  assert.equal(earlier.data[40].key, initial.data[0].key);
  earlier.onScroll(scrollEvent(500, 3000));
  find(app.render(), (node) => node.props.accessibilityLabel === "回到最新消息").props.onPress();
  const recent = list();
  assert.equal(recent.data.length, 40);
  assert.equal(recent.data.at(-1).key, "m9999");
});
