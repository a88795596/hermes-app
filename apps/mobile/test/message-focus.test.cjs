const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const test = require("node:test");
const ts = require("typescript");

function mount(props) {
  const values = [], effects = [], calls = [];
  let cursor = 0;
  let submissions = 0;
  const exported = {};
  const jsx = (type, props, key) => type?.name === "ConversationTranscript" ? type(props) : ({ type, props, key });
  const source = ts.transpileModule(readFileSync(require.resolve("../src/chat/conversation.tsx"), "utf8"), {
    compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.CommonJS },
  }).outputText;
  new Function("exports", "require", source)(exported, (name) => {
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
        useCallback: (callback) => callback,
      };
      case "react-native": return {
        ActivityIndicator: "ActivityIndicator", Pressable: "Pressable", Text: "Text", View: "View", ScrollView: "ScrollView",
        KeyboardAvoidingView: "KeyboardAvoidingView", RefreshControl: "RefreshControl",
        StyleSheet: { create: (styles) => styles, hairlineWidth: 1 }, Platform: { OS: "ios" },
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
      case "./client-actions": return { ClientCommandPanel: "ClientCommandPanel", BatteryLabel: "BatteryLabel", deviceCommandAvailable: () => true };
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
    const transcript = find(tree, (node) => node.type === "ScrollView" && node.props.onContentSizeChange);
    transcript.props.ref.current = {
      scrollTo: (options) => calls.push({ kind: "message", ...options }),
      scrollToEnd: () => calls.push({ kind: "end" }),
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
const transcript = (tree) => find(tree, (node) => node.type === "ScrollView" && node.props.onContentSizeChange);
const message = (tree, id) => find(tree, (node) => node.key === id);
const layout = (node, y, height) => node.props.onLayout?.({ nativeEvent: { layout: { y, height } } });
const reply = (message_id) => ({ message_id, role: "assistant", status: "final", text: message_id });
const scrollEvent = (y, contentHeight = 1600, viewportHeight = 600) => ({
  nativeEvent: { contentSize: { height: contentHeight }, layoutMeasurement: { height: viewportHeight }, contentOffset: { y } },
});

test("原生会话只捕获外接鼠标中键拖动，保持触摸、笔、左键与系统滚轮原状", () => {
  const input = props();
  input.workspace.displaySettings = { mouse: "buttons" };
  const app = mount(input);
  const scroll = transcript(app.render()).props;
  scroll.onScroll(scrollEvent(200));
  const before = app.calls.length;
  const captured = [];
  const pointer = (pointerType, button, clientY, buttons) => ({
    nativeEvent: { pointerType, button, buttons, pointerId: 12, clientY }, stopPropagation() {},
    currentTarget: { setPointerCapture: (id) => captured.push(id) },
  });
  for (const type of ["touch", "pen"]) scroll.onPointerDownCapture(pointer(type, 1, 50, 4));
  scroll.onPointerDownCapture(pointer("mouse", 0, 50, 1));
  scroll.onPointerMoveCapture(pointer("mouse", -1, 20, 1));
  assert.deepEqual(captured, []);
  assert.equal(app.calls.length, before);
  scroll.onPointerDownCapture(pointer("mouse", 1, 50, 4));
  scroll.onPointerMoveCapture(pointer("mouse", -1, 25, 4));
  assert.deepEqual(captured, [12]);
  assert.deepEqual(app.calls.at(-1), { kind: "message", y: 225, animated: false });
  scroll.onPointerCancelCapture(pointer("mouse", 1, 25, 0));
  scroll.onPointerMoveCapture(pointer("mouse", -1, 10, 4));
  assert.equal(app.calls.length, before + 1);
  input.workspace.displaySettings.mouse = "off";
  assert.equal(transcript(app.render()).props.onPointerDownCapture, undefined);
});
function props(overrides = {}) {
  return { id: "topic", topic: { status: "ready" }, draft: "下一条", attachments: [], session: {},
    workspace: { ready: true, network: "online", connector_online: true, reasoning_supported: true,
      profiles: [], pending: [], detail: { messages: [] }, enqueue: async () => {} },
    onDraftChange() {}, onAttachmentsChange() {}, ...overrides };
}

test("审批按首次出现的位置与消息交错，追加提问、刷新和状态变化都不移动卡片", () => {
  const input = props();
  const detail = input.workspace.detail;
  const ask = (id) => ({ ...reply(id), role: "user", submission_id: id });
  const control = (control_id, extra = {}) => ({ control_id, kind: "approval", prompt: "请求", choices: ["deny"], status: "pending", ...extra });
  detail.messages = [ask("q1"), { ...reply("a1"), submission_id: "q1" }];
  const first = control("first", { after_message_id: "q1" });
  detail.controls = [first, control("legacy", { submission_id: "q1" }), control("during", { after_message_id: "a1" }),
    control("before", { after_message_id: null }), control("undated")];
  const keys = (node) => Array.isArray(node) ? node.flatMap(keys) : !node?.props ? [] :
    [...(node.key ? [node.key] : []), ...keys(node.props.children)];
  const order = () => keys(transcript(mount(input).render()).props.children);
  const initial = ["control-undated", "control-before", "q1", "control-first", "control-legacy", "a1", "control-during"];
  assert.deepEqual(order(), initial);
  detail.messages.push(ask("q2"), reply("a2"));
  input.workspace.pending.push({ topic_id: "topic", submission_id: "outbox", created_at: 1, text: "下一问" });
  for (const status of ["pending", "responding", "unknown", "closed"]) {
    first.status = status;
    assert.deepEqual(order(), [...initial, "q2", "a2", "outbox"]);
  }
  detail.messages[1].text = "";
  assert.ok(order().includes("control-during"), "隐藏的空回复仍然保留其后的审批");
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

  for (const { draft, bubbleTop, contentHeight, expectedHeight, expectedOffset } of [
    { draft: "下一条", bubbleTop: 948, contentHeight: 1000, expectedHeight: 1532, expectedOffset: 932 },
    { draft: "再问一条", bubbleTop: 1050, contentHeight: 1532, expectedHeight: 1634, expectedOffset: 1034 },
  ]) {
    input.draft = draft;
    tree = screen.render();
    screen.calls.length = 0;
    find(tree, (node) => node.props.accessibilityLabel === "发送").props.onPress();
    await new Promise(setImmediate);
    tree = screen.render();
    const sent = input.workspace.pending.at(-1);
    layout(message(tree, sent.submission_id), bubbleTop);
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
  layout(message(tree, sent.submission_id), 948);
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
