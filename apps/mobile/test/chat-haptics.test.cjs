const assert = require("node:assert/strict");
const { loadChat, renderTranscript } = require("./chat-renderer.cjs");
const test = require("node:test");

function mount(file, name, props, speech, reduceMotion = true, platform = "ios") {
  const values = [], effects = [], feedback = [], alerts = [];
  const dimensions = { width: 390, height: 844 };
  let cursor = 0;
  let requestSequence = 0;
  const jsx = (type, props, key) => type === "FlatList" && props.CellRendererComponent ? renderTranscript(props)
    : ["ConversationTranscript", "ConversationStatus"].includes(type?.name) ? { ...type(props), key } : ({ type, props, key });
  const exported = loadChat(file, (dependency) => {
    switch (dependency) {
      case "react/jsx-runtime": return { jsx, jsxs: jsx, Fragment: "Fragment" };
      case "react": return {
        useState(initial) {
          const index = cursor++;
          if (!(index in values)) values[index] = initial;
          return [values[index], (next) => { values[index] = typeof next === "function" ? next(values[index]) : next; }];
        },
        useRef(current) { const index = cursor++; return values[index] ??= { current }; },
        useEffect(effect, deps) { const index = cursor++; if (!values[index] || !deps || deps.some((v, i) => v !== values[index][i])) effects.push(effect); values[index] = deps ?? []; },
        useImperativeHandle(ref, create) { if (typeof ref === "function") ref(create()); else if (ref) ref.current = create(); },
        useCallback: (callback) => callback, useMemo: (make) => make(),
        useEffectEvent: (callback) => callback,
      };
      case "react-native": return {
        ActivityIndicator: "ActivityIndicator", FlatList: "FlatList", Image: "Image", Modal: "Modal", Pressable: "Pressable",
        Text: "Text", View: "View", ScrollView: "ScrollView", KeyboardAvoidingView: "KeyboardAvoidingView", RefreshControl: "RefreshControl",
        StyleSheet: { create: (styles) => styles, hairlineWidth: 1 }, Platform: { OS: platform },
        Keyboard: { dismiss() {} }, useWindowDimensions: () => dimensions,
      };
      case "react-native-reanimated": return { default: { View: "Animated.View" } };
      case "react-native-safe-area-context": return { SafeAreaView: "SafeAreaView", useSafeAreaInsets: () => ({ top: 0 }) };
      case "expo-crypto": return { randomUUID: () => `request-${++requestSequence}` };
      case "expo-web-browser": return { openBrowserAsync: async () => {}, WebBrowserPresentationStyle: { PAGE_SHEET: "pageSheet" } };
      case "@hermes-mobile/protocol": return { ...require("@hermes-mobile/protocol"), MAX_ATTACHMENTS: 5, reasoningEfforts: ["low", "high"] };
      case "../ui/overlay": return { OverlayModal: "Modal" };
      case "../ui/haptics": return { haptic: (kind) => feedback.push(kind) };
      case "../ui/alerts": return { useAlert: () => ({ alert: (title, message, buttons, options) => alerts.push({ title, message, buttons, options }) }) };
      case "../ui/motion": return { motion: {}, useReduceMotion: () => reduceMotion };
      case "../ui/text": return { profileLabel: (profile) => typeof profile === "string" ? profile : profile.alias || profile.label };
      case "../ui/page-header": return { PageHeader: "PageHeader" };
      case "../ui/theme": return {
        useTheme: () => ({ colors: {}, styles: {} }), Action: "Action", Card: "Card", CloseButton: "CloseButton",
        EmptyState: "EmptyState", Field: "Field", Icon: "Icon", Notice: "Notice",
      };
      case "./client-commands": return require("../src/chat/client-commands.ts");
      case "./client-actions": return { ClientCommandPanel: "ClientCommandPanel", BatteryLabel: "BatteryLabel", deviceCommandAvailable: () => true };
      case "./nous-login": return { NousLogin: "NousLogin" };
      case "./composer-menu": return {
        reasoningLabels: { none: "关闭", low: "低", high: "高", xhigh: "很高" },
        AttachmentMenu: "AttachmentMenu", ComposerMenu: "ComposerMenu", ReasoningMenu: "ReasoningMenu",
        ComposerSheet: "ComposerSheet", PickerRow: "PickerRow",
      };
      case "./model-picker": return { ModelPicker: "ModelPicker" };
      case "./settings-drawer": return { SettingsDrawer: "SettingsDrawer" };
      case "./answer-markdown": return { AnswerMarkdown: "AnswerMarkdown" };
      case "./approval-content": return { ApprovalContent: "ApprovalContent" };
      case "./assistant-stream-border": return { AssistantStreamBorder: "AssistantStreamBorder" };
      case "./message-attachments": return { MessageAttachments: "MessageAttachments" };
      case "./native-command": return { NativeCommandSheet: "NativeCommandSheet" };
      case "./attachments": return { pickAttachments: async () => [] };
      case "./attachment-content": return require("../src/chat/attachment-content.ts");
      case "./use-speech-input": return { useSpeechInput: (_id, _enabled, draft) => speech ?? {
        available: false, state: "idle", busy: false, start: async () => {}, stop: async () => draft,
      } };
      default: throw new Error(`Unexpected dependency: ${dependency}`);
    }
  });
  const render = (nextProps) => { Object.assign(props, nextProps); cursor = 0; return exported[name](props); };
  return { render, feedback, effects, dimensions, alerts, renderChild(predicate) {
    const child = find(render(), predicate);
    return child?.type(child.props);
  } };
}

function find(node, predicate) {
  if (Array.isArray(node)) return node.map((child) => find(child, predicate)).find(Boolean);
  if (!node?.props) return;
  if (predicate(node)) return node;
  return find([node.props.children, node.props.leading, node.props.trailing, node.props.back], predicate);
}
const flush = () => new Promise(setImmediate);
const findSend = (tree) => find(tree, (node) => node.props.accessibilityLabel === "发送");
const findList = (tree) => find(tree, (node) => node.type === "FlatList");

test("命令和旧版长审批可展开原文，文件修改和工具调用分别展示目标", () => {
  const command = "REPORT=./report.txt\n" + "echo checking\n".repeat(14) + "wc -l \"$REPORT\"";
  const screen = (fields) => mount("approval-content", "ApprovalContent", { control: {
    kind: "approval", prompt: command, status: "closed", answer: "once", ...fields,
  }, submitted: false });
  const label = (tree, value) => find(tree, (node) => node.type === "Text" && node.props.children === value);
  for (const approval of [undefined, { command, description: "核对报表" }]) {
    const card = screen({ approval });
    let tree = card.render();
    assert.ok(label(tree, approval ? "命令审批" : "操作审批"));
    assert.ok(label(tree, "已允许本次"));
    if (approval) assert.ok(label(tree, "核对报表"));
    assert.equal(label(tree, command).props.numberOfLines, 2);
    find(tree, (node) => node.props.accessibilityState?.expanded === false).props.onPress();
    tree = card.render();
    assert.equal(label(tree, command).props.numberOfLines, undefined);
    assert.equal(label(tree, command).props.selectable, true);
    assert.ok(label(tree, "收起详情"));
  }
  const edit = screen({ approval: { command: "Edit src/main.ts", description: "Approve proposed file change", edit: true } }).render();
  assert.ok(label(edit, "文件修改审批"));
  assert.ok(label(edit, "src/main.ts"));
  const tool = screen({ approval: { command: "<search> (plugin approval rule)", description: "访问团队索引" } }).render();
  assert.ok(label(tool, "工具调用审批"));
  assert.ok(label(tool, "search"));
  assert.ok(label(tool, "访问团队索引"));
  assert.ok(label(screen({ approval: { command: "", description: "访问索引？" } }).render(), "访问索引？"));
});

test("底部选择框的返回、标题和关闭共用顶栏，忙碌时保留关闭保护", () => {
  let closed = 0;
  const back = { type: "Back", props: {} };
  for (const busy of [true, false]) {
    const sheet = mount("composer-menu", "ComposerSheet", {
      title: "选择模型", subtitle: "当前配置档案", back, busy, onClose: () => closed++,
    }).render();
    const header = find(sheet, (node) => node.type === "PageHeader");
    assert.equal(header.props.title, "选择模型");
    assert.equal(header.props.leading, back);
    assert.equal(header.props.trailing.props.disabled, busy);
    assert.ok(find(sheet, (node) => node.props.children === "当前配置档案"));
    sheet.props.onRequestClose();
  }
  assert.equal(closed, 1);
});

function conversation(enqueue, draft = "测试消息", { messages = [], workspace = {}, speech, reduceMotion, platform, ...props } = {}) {
  return mount("conversation", "Conversation", {
    id: "topic", topic: { status: "ready" }, draft, attachments: [], session: {},
    workspace: { ready: true, network: "online", connector_online: true, reasoning_supported: true, profiles: [], pending: [],
      detail: { messages }, enqueue, ...workspace },
    onDraftChange() {}, onAttachmentsChange() {},
    renderHeader: (subtitle, contextPercent) => ({ type: "PageHeader", props: { subtitle, contextPercent } }),
    ...props,
  }, speech, reduceMotion, platform);
}

test("模型设置绑定当前会话的档案，两个选择器返回后仍在模型设置", () => {
  const profiles = [{ profile_id: "daily", label: "日常" }, { profile_id: "work", label: "工作" }];
  const chat = conversation(async () => {}, "", {
    topic: { status: "ready", profile_id: "work" }, settingsOpen: true, modelSettingsOpen: true, settingsProfile: profiles[0],
    workspace: { profiles, sessionStatus: { topicId: "topic", status: { activity: "idle", model: "active-model", reasoning_effort: "low" } } },
  });
  const drawer = () => find(chat.render(), (node) => node.type === "SettingsDrawer").props;
  assert.equal(drawer().profile, profiles[1]);
  assert.equal(drawer().model, "active-model");
  assert.equal(drawer().reasoningLabel, "低");
  for (const [open, component] of [["onModel", "ModelPicker"], ["onReasoning", "ReasoningMenu"]]) {
    drawer()[open]();
    assert.equal(drawer().children.type, component);
    assert.equal(drawer().children.props.embedded, true);
    drawer().onBackFromSelection();
    assert.equal(drawer().modelsOpen, true);
    assert.equal(drawer().children, undefined);
  }
});

const headerStatus = (tree) => find(tree, (node) => node.type === "PageHeader").props.subtitle;
const spokenStatus = (status) => find(status, (node) => node.props.accessibilityLabel?.startsWith("模型 ")).props.accessibilityLabel;

const contextButton = (status) => find(status, (node) => node.props.accessibilityRole === "button"
  && node.props.accessibilityLabel?.startsWith("上下文"));
const statusText = (status, value) => find(status, (node) => node.type === "Text" && node.props.children === value);

test("会话顶栏默认只显示上下文比例，点按可查看精确用量并再次收起", () => {
  const model = "provider/very-long-model-name";
  for (const [usage, percent, display, counts] of [
    [{ used: 32_000, max: 128_000 }, 25, "25%", "32,000/128,000 tokens"],
    [{ used: 0, max: 128_000 }, 0, "0%", "0/128,000 tokens"],
    [{ used: 100, max: 128_000 }, 0.078125, "<1%", "100/128,000 tokens"],
    [{ used: 799, max: 1000 }, 79.9, "79%", "799/1,000 tokens"],
    [{ used: 128_000, max: 128_000 }, 100, "100%", "128,000/128,000 tokens"],
    [{ used: 32_000, max: 128_000, estimated: true }, 25, "约25%", "约32,000/128,000 tokens"],
    [{ used: 9250, estimated: true }, undefined, "上下文", "约9,250 tokens"],
    [undefined, undefined, "—"],
  ]) {
    const app = conversation(async () => {}, "", {
      workspace: { sessionStatus: { topicId: "topic", status: { activity: "idle", model, context_usage: usage } } },
    });
    const header = find(app.render(), (node) => node.type === "PageHeader");
    assert.equal(header.props.contextPercent, percent);
    const initial = header.props.subtitle;
    assert.equal(statusText(initial, display)?.props.numberOfLines, 1);
    assert.ok(spokenStatus(initial).includes(model));
    assert.ok(spokenStatus(initial).includes("思考 跟随配置档案"));
    const toggle = contextButton(initial);
    if (!usage) {
      assert.equal(toggle, undefined);
      assert.equal(statusText(initial, display).props.accessibilityLabel, "上下文用量未知");
      continue;
    }
    assert.equal(toggle.props.accessibilityState.expanded, false);
    assert.equal(statusText(initial, counts), undefined);
    assert.ok(!toggle.props.accessibilityLabel.includes("tokens"));
    toggle.props.onPress();
    const expanded = headerStatus(app.render());
    assert.equal(contextButton(expanded).props.accessibilityState.expanded, true);
    assert.ok(contextButton(expanded).props.accessibilityLabel.includes(counts));
    assert.equal(statusText(expanded, counts)?.props.numberOfLines, 1);
    contextButton(expanded).props.onPress();
    const collapsed = headerStatus(app.render());
    assert.equal(contextButton(collapsed).props.accessibilityState.expanded, false);
    assert.equal(statusText(collapsed, counts), undefined);
  }
});

test("顶栏上下文按话题重新挂载，隐藏顶栏或查看其他话题时不沿用当前用量", () => {
  const sessionStatus = { topicId: "topic", status: { activity: "idle", model: "model", context_usage: { used: 1, max: 2 } } };
  const app = conversation(async () => {}, "", { workspace: { sessionStatus } });
  const current = headerStatus(app.render());
  contextButton(current).props.onPress();
  assert.ok(contextButton(headerStatus(app.render())).props.accessibilityState.expanded);
  const previous = find(app.render({ id: "previous" }), (node) => node.type === "PageHeader");
  assert.notEqual(previous.props.subtitle.key, current.key);
  assert.equal(previous.props.contextPercent, undefined);
  assert.equal(contextButton(previous.props.subtitle), undefined);
  assert.ok(statusText(previous.props.subtitle, "模型 —"));
  const hidden = find(app.render({ id: "topic", workspace: { sessionStatus, displaySettings: { statusbar: false },
    detail: { messages: [] }, pending: [], profiles: [] } }), (node) => node.type === "PageHeader");
  assert.equal(hidden.props.contextPercent, undefined);
  assert.equal(hidden.props.subtitle, false);
  // 隐去顶栏，检查剩余会话区域里没有重复状态行。
  const body = conversation(async () => {}, "草稿", { renderHeader: () => null }).render();
  assert.ok(find(body, (node) => node.props.accessibilityLabel === "消息"));
  assert.ok(findSend(body));
  assert.equal(find(body, (node) => node.props.accessibilityLabel?.startsWith("模型 ")), undefined);
});

test("窄屏顶栏可在同一行读完长模型名、思考、用量和设备状态", () => {
  const model = "provider/very-long-model-name-with-an-extra-long-version";
  const app = conversation(async () => {}, "", {
    platform: "web", messages: [{ role: "user", status: "streaming", submission_id: "running" }],
    workspace: {
      displaySettings: { battery: true, indicator: "emoji" },
      sessionStatus: { topicId: "topic", status: { activity: "running", model, context_usage: { used: 10, max: 100 } } },
    },
  });
  app.dimensions.width = 320;
  const status = headerStatus(app.render());
  const scroll = find(status, (node) => node.type === "ScrollView" && node.props.horizontal);
  assert.ok(scroll, "窄屏下可以横向读完所有信息");
  assert.notEqual(status.props.pointerEvents, "none", "横向滚动需要接收触摸");
  for (const value of [model, "思考 默认", "10%", "⏳"]) {
    const label = find(scroll, (node) => node.type === "Text" && node.props.children === value);
    assert.equal(label?.props.numberOfLines, 1, value);
    const style = Object.assign({}, ...[label.props.style].flat());
    assert.equal(style.fontSize, 10, value);
  }
  const battery = find(scroll, (node) => node.type === "BatteryLabel");
  assert.equal(battery.props.style.fontSize, 10);
  const wraps = (styles) => [styles].flat().some((style) => style?.flexWrap === "wrap");
  assert.equal(wraps(scroll.props.contentContainerStyle), false);
  assert.equal(find(scroll, (node) => wraps(node.props.style)), undefined);
  const reveals = [];
  scroll.props.ref.current = { scrollToEnd: (options) => reveals.push(options) };
  contextButton(status).props.onPress();
  const details = statusText(headerStatus(app.render()), "10/100 tokens");
  details.props.onLayout();
  details.props.onLayout();
  assert.deepEqual(reveals, [{ animated: false }], "展开时滚入视野，重新布局时保留用户滚动位置");
});

test("会话顶栏显示本会话实际思考强度，兼容旧服务和未确认的切换", () => {
  for (const [topic, reported, label, supported = true] of [
    [{ reasoning_effort: "xhigh" }, "high", "高"],
    [{}, "low", "低"],
    [{ reasoning_effort: "none" }, undefined, "关闭"],
    [{ reasoning_status: "pending" }, "low", "切换中"],
    [{ reasoning_status: "unknown" }, "high", "待确认"],
    [{ reasoning_effort: "low" }, undefined, "不可用", false],
  ]) {
    const tree = conversation(async () => {}, "", { topic: { status: "ready", ...topic },
      workspace: { reasoning_supported: supported, sessionStatus: { topicId: "topic",
        status: { activity: "idle", reasoning_effort: reported } } } }).render();
    const status = headerStatus(tree);
    assert.ok(spokenStatus(status).includes("思考 " + label));
    const text = find(status, (node) => node.props.children === "思考 " + label);
    assert.equal(text?.props.numberOfLines, 1, label);
  }
  const other = conversation(async () => {}, "", { id: "other", topic: { status: "ready", reasoning_effort: "low" },
    workspace: { sessionStatus: { topicId: "topic", status: { activity: "idle", reasoning_effort: "high" } } } }).render();
  assert.ok(find(headerStatus(other), (node) => node.props.children === "思考 低"));
  const loading = conversation(async () => {}, "", { topic: undefined });
  assert.ok(find(headerStatus(loading.render()), (node) => node.props.children === "思考 —"));
  loading.dimensions.width = 320;
  const draft = headerStatus(loading.render({ newProfileId: "default" }));
  assert.ok(find(draft, (node) => node.props.children === "思考 默认"));
  assert.ok(spokenStatus(draft).includes("思考 跟随配置档案"));
});

test("顶栏保留运行指示，已保存的电量偏好只在网页版显示", () => {
  const screen = (platform, displaySettings) => conversation(async () => {}, "", {
    platform, messages: [{ role: "user", status: "streaming", submission_id: "running" }], workspace: { displaySettings },
  }).render();
  for (const platform of ["ios", "android", "web"]) {
    assert.ok(!headerStatus(screen(platform, { statusbar: false, battery: true, indicator: "emoji" })));
    const status = headerStatus(screen(platform, { battery: true, indicator: "emoji" }));
    assert.equal(Boolean(find(status, (node) => node.type === "BatteryLabel")), platform === "web");
    assert.ok(find(status, (node) => node.props.children === "⏳"));
  }
});

test("输入栏上方的图片草稿显示 100 × 100 缩略图，可单独移除并保留其他附件", () => {
  const photo = { name: "横图.png", mime: "image/png", size: 3, content_base64: "AQID" };
  const document = { name: "报告.pdf", mime: "application/pdf", size: 3, content_base64: "BAUG" };
  let remaining;
  const tree = conversation(async () => {}, "图片描述", {
    attachments: [photo, document], onAttachmentsChange: (next) => { remaining = next; },
  }).render();
  const tray = find(tree, (node) => node.type === "ScrollView" && !!find(node.props.children,
    (child) => child.props.accessibilityLabel === "移除附件 横图.png"));
  const thumbnail = find(tray, (node) => node.type === "Image");
  assert.ok(thumbnail, "所选图片立即显示缩略图");
  assert.equal(thumbnail.props.source.uri, "data:image/png;base64,AQID");
  const size = Object.assign({}, ...[thumbnail.props.style].flat(Infinity));
  assert.deepEqual([size.width, size.height, thumbnail.props.resizeMode], [100, 100, "cover"]);
  assert.equal(find(tray, (node) => node.type === "Text" && node.props.children === photo.name), undefined);
  assert.ok(find(tray, (node) => node.props.children === document.name));
  find(tray, (node) => node.props.accessibilityLabel === "移除附件 横图.png").props.onPress();
  assert.deepEqual(remaining, [document]);
});

test("无限会话录音和弹层阻止切页，输入栏独立于分页消息区", () => {
  for (const busy of [true, false]) {
    const blocked = [];
    const app = conversation(async () => {}, "", { onSwitchBlockedChange: (value) => blocked.push(value),
      renderTranscript: () => ({ type: "Pager", props: { children: "消息区" } }),
      speech: { available: true, state: busy ? "recording" : "idle", busy } });
    const tree = app.render();
    const pager = find(tree, (node) => node.type === "Pager");
    assert.ok(pager);
    app.effects.splice(0).forEach((effect) => effect());
    assert.equal(blocked.at(-1), busy);
    assert.equal(find(pager, (node) => node.props.accessibilityLabel === "消息"), undefined);
    assert.ok(find(tree, (node) => node.props.accessibilityLabel === "消息"));
    app.render({ settingsOpen: true });
    app.effects.splice(0).forEach((effect) => effect());
    assert.equal(blocked.at(-1), true);
  }
});

test("落页后重置输入焦点和高度，保留目标 Profile 的文字附件草稿", () => {
  const screen = conversation(async () => {}, "原草稿", {
    renderTranscript: () => ({ type: "Pager", props: {} }),
    onDraftChange: () => assert.fail("切页不能清空文字"),
    onAttachmentsChange: () => assert.fail("切页不能移除附件"),
  });
  let field = find(screen.render(), (node) => node.type === "Field");
  screen.effects.splice(0).forEach((effect) => effect());
  field.props.onFocus();
  screen.render({ id: "research", draft: "研究草稿", attachments: [{ name: "报告.pdf", mime: "application/pdf" }] });
  screen.effects.splice(0).forEach((effect) => effect());
  const tree = screen.render();
  field = find(tree, (node) => node.type === "Field");
  assert.equal(field.key, "research");
  assert.equal(field.props.value, "研究草稿");
  assert.equal(field.props.style.at(-1).height, 44);
  assert.ok(find(tree, (node) => node.props.children === "报告.pdf"));
  assert.equal(findSend(screen.render({ paging: true })).props.disabled, true);
});

test("失败的无限会话可确认归档恢复，不改写草稿和待发消息", async () => {
  const archived = [];
  const screen = conversation(async () => assert.fail("不能发送失败会话"), "保留草稿", {
    topic: { status: "error", error: "创建结果待确认" },
    onDraftChange: () => assert.fail("恢复不丢弃旧草稿"),
    workspace: { streamTopic: { id: "topic", profileId: "daily" },
      setTopicArchived: async (...args) => archived.push(args) },
  });
  find(screen.render(), (node) => node.props.title === "恢复会话").props.onPress();
  assert.equal(archived.length, 0, "不自动重建结果待确认的会话");
  assert.match(screen.alerts[0].message, /历史记录、草稿和待发消息/);
  screen.alerts[0].buttons.find((button) => button.text === "恢复").onPress();
  await flush();
  assert.deepEqual(archived, [["topic", true]]);
  assert.equal(find(screen.render({ topic: { status: "ready" } }), (node) => node.props.title === "恢复会话"), undefined);
  const regular = conversation(async () => {}, "", { topic: { status: "error" } });
  assert.equal(find(regular.render(), (node) => node.props.title === "恢复会话"), undefined);
});

test("原生命令单独执行，保留菜单外草稿且不进入模型消息队列", async () => {
  const screen = conversation(async () => assert.fail("命令不能进入消息队列"), "保留草稿", {
    onDraftChange: () => assert.fail("菜单命令不改写草稿"),
  });
  find(screen.render(), (node) => node.props.icon === "command").props.onPress();
  await flush();
  const menu = find(screen.render(), (node) => node.type === "ComposerMenu");
  menu.props.onCommand("/restart");
  menu.props.onCommand("/restart");
  const sheet = find(screen.render(), (node) => node.type === "NativeCommandSheet");
  assert.equal(sheet.props.command, "/restart");
  assert.equal(sheet.props.requestId, "request-1", "重复点击不能生成第二个执行请求");
});

test("菜单与直接输入 new 都使用原生命令，别名交中间层解析", async () => {
  const screen = conversation(async () => assert.fail("命令不能进入消息队列"), "保留草稿", {
    onDraftChange: () => assert.fail("菜单新建不改写旧草稿"),
  });
  find(screen.render(), (node) => node.props.icon === "command").props.onPress();
  await flush();
  await find(screen.render(), (node) => node.type === "ComposerMenu").props.onCommand("/new");
  assert.equal(find(screen.render(), (node) => node.type === "NativeCommandSheet").props.command, "/new");
  for (const command of ["/new", "/reset", "/new 命名会话"]) {
    const typed = conversation(async () => assert.fail("命令不能进入消息队列"), command);
    findSend(typed.render()).props.onPress();
    await flush();
    assert.equal(find(typed.render(), (node) => node.type === "NativeCommandSheet").props.command, command);
  }
});

test("菜单与直接输入 stop 复用原生 interrupt，并显示停止结果", async () => {
  for (const typed of [false, true]) {
    const calls = [];
    let synced = 0;
    const screen = conversation(async () => assert.fail("停止不能作为消息发送"), typed ? "/stop" : "保留草稿", {
      messages: [{ message_id: "message", submission_id: "active-turn", role: "user", status: "streaming", text: "处理中" }],
      workspace: { call: async (...args) => calls.push(args), syncWorkspace: async () => synced++ },
    });
    if (typed) findSend(screen.render()).props.onPress();
    else {
      find(screen.render(), (node) => node.props.icon === "command").props.onPress();
      await flush();
      await find(screen.render(), (node) => node.type === "ComposerMenu").props.onCommand("/stop");
    }
    await flush();
    assert.deepEqual(calls, [["/topics/topic/interrupt", { method: "POST", body: { request_id: "request-1", submission_id: "active-turn" } }]]);
    assert.equal(synced, 1);
    assert.ok(find(screen.render(), (node) => node.props.children === "已请求停止回复。"));
    assert.equal(find(screen.render(), (node) => node.type === "NativeCommandSheet"), undefined);
  }
  const idle = conversation(async () => assert.fail("停止不能作为消息发送"), "/stop");
  findSend(idle.render()).props.onPress();
  await flush();
  assert.ok(find(idle.render(), (node) => node.props.children === "当前没有正在生成的回复。"));
});

test("技能和思考命令按参数进入原生处理，模型命令由选择器统一处理", async () => {
  for (const [command, type] of [["/skills", "ComposerMenu"], ["/model", "ModelPicker"], ["/reasoning", "ReasoningMenu"]]) {
    const screen = conversation(async () => assert.fail("命令不能进入消息队列"), command);
    findSend(screen.render()).props.onPress();
    await flush();
    const picker = find(screen.render(), (node) => node.type === type);
    assert.ok(picker);
    if (command === "/skills") assert.equal(picker.props.kind, "skills");
    assert.equal(find(screen.render(), (node) => node.type === "NativeCommandSheet"), undefined);
  }
  for (const command of ["/skills search text", "/reasoning high --global", "/reasoning show"]) {
    const screen = conversation(async () => assert.fail("命令不能进入消息队列"), command);
    findSend(screen.render()).props.onPress();
    await flush();
    assert.equal(find(screen.render(), (node) => node.type === "NativeCommandSheet").props.command, command);
  }
  const command = "/model Model-Name --provider Provider --global";
  const model = conversation(async () => assert.fail("模型命令不能进入消息队列"), command);
  findSend(model.render()).props.onPress();
  await flush();
  assert.equal(find(model.render(), (node) => node.type === "ModelPicker").props.command, command);
  const native = conversation(async () => assert.fail("命令不能进入消息队列"), "/reasoning", {
    workspace: { reasoning_supported: false },
  });
  findSend(native.render()).props.onPress();
  await flush();
  assert.equal(find(native.render(), (node) => node.type === "NativeCommandSheet").props.command, "/reasoning");
});

test("带参数的模型命令按目录解析服务商，保留风险确认，不执行歧义或未支持的写法", async () => {
  for (const [command, target, error] of [
    ["/model Example --global --provider other", { model: "Example", provider: "other", global: true }],
    ["/model Example --session", { model: "Example", provider: "current", global: false }],
    ["/model Ambiguous", undefined, /多个服务商/],
    ["/model Missing", undefined, /目录/],
    ["/model Example --provider bad", undefined, /目录/],
    ["/model Example --once", undefined, /用法/],
    ["/model Example --global --session", undefined, /用法/],
  ]) {
    const calls = [];
    const screen = mount("model-picker", "ModelPicker", { command, enabled: true, onClose() {},
      onSelected() {}, onRequest: async (_id, selection) => {
        if (!selection) return { status: "ok", model_result: { type: "catalog", catalog: { provider: "current", model: "Start",
          providers: [{ id: "current", models: ["Example"] }, { id: "other", models: ["Example", "Ambiguous"] }, { id: "third", models: ["Ambiguous"] }] } } };
        calls.push(selection);
        return { status: "ok", model_result: selection.confirm
          ? { type: "selected", selection, global: selection.global }
          : { type: "confirmation", confirm: "risk", message: "请确认费用" } };
      },
    });
    screen.render();
    screen.effects.forEach((effect) => effect());
    await flush();
    if (error) {
      assert.deepEqual(calls, []);
      assert.match(find(screen.render(), (node) => node.type === "Notice").props.children, error);
    } else {
      assert.deepEqual(calls, [target]);
      find(screen.render(), (node) => node.props.title === "确认切换").props.onPress();
      await flush();
      assert.deepEqual(calls.at(-1), { ...target, confirm: "risk" });
    }
  }
});

test("直接输入命令保留完整参数，未知命令也不能当普通提示词发送", async () => {
  for (const command of ["/ReStArT", '/title   中文 "原样"  ', "/unknown-command 参数", "/123 参数"]) {
    const drafts = [];
    const screen = conversation(async () => assert.fail("命令不能作为普通消息发送"), command, {
      onDraftChange: (value) => drafts.push(value),
    });
    findSend(screen.render()).props.onPress();
    await flush();
    const sheet = find(screen.render(), (node) => node.type === "NativeCommandSheet");
    assert.equal(sheet.props.command, command);
    assert.deepEqual(drafts, [""]);
  }
  assert.equal(findSend(conversation(async () => {}, "/restart", { workspace: { network: "offline" } }).render()).props.disabled, true);
});

test("命令不能夹带附件，文件路径仍作为普通消息发送", async () => {
  const queued = [];
  const screen = conversation(async (item) => queued.push(item), "/restart", {
    attachments: [{ name: "notes.txt", mime: "text/plain", size: 1, content_base64: "YQ==" }],
    workspace: { attachments_supported: true },
  });
  findSend(screen.render()).props.onPress();
  await flush();
  assert.deepEqual(queued, []);
  assert.ok(find(screen.render(), (node) => node.type === "Notice" && /命令不能附带文件/.test(node.props.children)));
  const path = conversation(async (item) => queued.push(item), "/Users/me/project");
  findSend(path.render()).props.onPress();
  await flush();
  assert.equal(queued[0].text, "/Users/me/project");
});

test("命令结果显示原生输出，网络失败后只查询同一个执行请求", async () => {
  const calls = [];
  let close = 0;
  const screen = mount("native-command", "NativeCommandSheet", {
    command: "/restart", requestId: "same-request", onClose: () => close++,
    onRequest: async (...args) => {
      calls.push(args);
      if (calls.length === 1) throw new Error("连接已断开");
      return { status: "ok", native_result: { output: "正在等待 2 个任务结束，然后重启。" } };
    },
  });
  assert.equal(screen.render().props.busy, true);
  screen.effects.forEach((effect) => effect());
  await flush();
  const retry = find(screen.render(), (node) => node.props.title === "查看结果");
  retry.props.onPress();
  retry.props.onPress();
  await flush();
  assert.deepEqual(calls.map((args) => args.slice(0, 2)), [["same-request", "/restart"], ["same-request", "/restart"]]);
  assert.equal(find(screen.render(), (node) => node.type === "AnswerMarkdown").props.text, "正在等待 2 个任务结束，然后重启。");
  assert.equal(screen.render().props.busy, false);
  assert.deepEqual(screen.feedback, ["warning"], "收到原生响应不等于重启已完成");
  screen.render().props.onClose();
  assert.equal(close, 1);
});

test("原生命令明确拒绝或结果未知时不自动创建新请求", async () => {
  for (const status of ["error", "unknown"]) {
    const calls = [];
    const screen = mount("native-command", "NativeCommandSheet", {
      command: "/undo", requestId: "request", onClose() {},
      onRequest: async (...args) => { calls.push(args); return { status, error: "当前会话不支持此命令。" }; },
    });
    screen.render();
    screen.effects.forEach((effect) => effect());
    await flush();
    assert.equal(calls.length, 1);
    assert.ok(find(screen.render(), (node) => node.type === "Notice" && node.props.children === "当前会话不支持此命令。"));
    const query = find(screen.render(), (node) => node.props.title === "查看结果");
    if (status === "error") assert.equal(query, undefined);
    else {
      assert.ok(query, "结果未知时可以手动查询同一个请求");
      query.props.onPress();
      query.props.onPress();
      await flush();
      assert.deepEqual(calls.map((args) => args.slice(0, 2)), [["request", "/undo"], ["request", "/undo"]]);
    }
  }
});

test("只按 Hermes 原生确认显示允许选项，确认与重查保留各自的请求编号", async () => {
  for (const [approval, title, onceOnly] of [["once", "仅本次", false], ["always", "始终允许", false], ["once", "仅本次", true]]) {
    const calls = [], restored = [];
    const screen = mount("native-command", "NativeCommandSheet", {
      command: "/undo 2", requestId: "initial-request", onClose() {},
      onPrefill: (text) => restored.push(text),
      onRequest: async (...args) => {
        calls.push(args);
        if (calls.length === 1) return { status: "ok", native_result: { confirmation: "undo", output: "Hermes 原生确认提示",
          ...(onceOnly && { confirmation_once_only: true }) } };
        if (calls.length === 2) throw new Error("连接中断");
        return { status: "ok", native_result: { output: "已撤回两轮。", prefill: "撤回的原文" } };
      },
    });
    screen.render();
    screen.effects.forEach((effect) => effect());
    await flush();
    assert.equal(calls.length, 1, "显示原生确认不能自行批准执行");
    assert.deepEqual(restored, []);
    assert.equal(find(screen.render(), (node) => node.type === "AnswerMarkdown").props.text, "Hermes 原生确认提示");
    assert.ok(find(screen.render(), (node) => node.props.title === "取消"));
    if (onceOnly) assert.equal(find(screen.render(), (node) => node.props.title === "始终允许"), undefined);
    const approve = find(screen.render(), (node) => node.props.title === title);
    assert.ok(approve);
    approve.props.onPress();
    approve.props.onPress();
    await flush();
    assert.equal(calls.length, 2);
    assert.notEqual(calls[1][0], calls[0][0], "批准是新请求，不能复用只返回确认提示的旧编号");
    assert.equal(find(screen.render(), (node) => node.props.title === title), undefined);
    approve.props.onPress();
    await flush();
    assert.equal(calls.length, 2, "过期确认按钮不能创建另一个执行请求");
    const retry = find(screen.render(), (node) => node.props.title === "查看结果");
    retry.props.onPress();
    retry.props.onPress();
    await flush();
    assert.deepEqual(calls.map(([id, command, _signal, choice]) => [id, command, choice]), [
      ["initial-request", "/undo 2", undefined], ["request-1", "/undo 2", approval], ["request-1", "/undo 2", approval],
    ]);
    assert.deepEqual(calls.map((args) => args[4]), [undefined, onceOnly ? "initial-request" : undefined, onceOnly ? "initial-request" : undefined]);
    assert.equal(find(screen.render(), (node) => node.type === "AnswerMarkdown").props.text, "已撤回两轮。");
    assert.deepEqual(restored, ["撤回的原文"]);
  }
});

test("取消原生确认只关闭结果页，普通结果不自行增加确认流程", async () => {
  for (const confirmation of ["new", undefined]) {
    let calls = 0, closed = 0;
    const screen = mount("native-command", "NativeCommandSheet", {
      command: "/new", requestId: "request", onClose: () => closed++,
      onRequest: async () => { calls++; return { status: "ok", native_result: { output: "原生输出", ...(confirmation && { confirmation }) } }; },
    });
    screen.render();
    screen.effects.forEach((effect) => effect());
    await flush();
    const cancel = find(screen.render(), (node) => node.props.title === "取消");
    if (confirmation) {
      assert.ok(cancel);
      cancel.props.onPress();
      assert.equal(closed, 1);
    } else {
      assert.equal(cancel, undefined);
      assert.equal(find(screen.render(), (node) => node.props.title === "仅本次"), undefined);
      assert.equal(find(screen.render(), (node) => node.props.title === "始终允许"), undefined);
    }
    assert.equal(calls, 1);
  }
});

test("会话将原生命令确认选择传入工作区请求", async () => {
  const calls = [];
  const screen = conversation(async () => assert.fail("命令不能进入消息队列"), "/new", {
    workspace: { requestNativeCommand: async (...args) => { calls.push(args); return { status: "ok", native_result: { output: "已新建" } }; } },
  });
  findSend(screen.render()).props.onPress();
  await flush();
  const signal = new AbortController().signal;
  await find(screen.render(), (node) => node.type === "NativeCommandSheet").props.onRequest("approved-id", "/new", signal, "once", "initial-id");
  assert.deepEqual(calls, [["topic", "approved-id", "/new", signal, "once", "initial-id"]]);
});

test("语音按钮独立位于输入框外侧右边，点击开始与停止都不发送消息", async () => {
  let started = 0, stopped = 0;
  const drafts = [];
  const speech = { available: true, state: "idle", busy: false,
    start: async () => { started++; }, stop: async () => { stopped++; return "已有草稿 语音"; } };
  const screen = conversation(async () => assert.fail("麦克风按钮不能发送消息"), "", {
    speech, onDraftChange: (text) => drafts.push(text),
  });
  const tree = screen.render();
  assert.equal(find(tree, (node) => node.type === "AssistantStreamBorder"), undefined);
  const mic = find(tree, (node) => node.props.accessibilityLabel === "开始语音输入");
  assert.ok(mic, "可用设备显示语音入口");
  const row = find(tree, (node) => Array.isArray(node.props.children)
    && node.props.children.some((child) => child?.props?.accessibilityLabel === "消息"));
  const labels = row.props.children.filter((child) => child?.type === "Pressable" || child?.type === "Field")
    .map((child) => child.props.accessibilityLabel);
  assert.deepEqual(labels, ["添加附件", "消息", "发送"]);
  const controls = find(tree, (node) => Array.isArray(node.props.children) && node.props.children.includes(row));
  const speechSlot = find(tree, (node) => node.props.children === mic);
  assert.deepEqual(controls.props.children, [row, speechSlot], "语音按钮在输入框边框外，独立排列在右侧");
  mic.props.onPress();
  await flush();
  assert.equal(started, 1);
  for (const state of ["starting", "recording"]) {
    speech.state = state;
    speech.busy = true;
    const tree = screen.render({ draft: "实时识别文字" });
    const border = find(tree, (node) => node.type === "AssistantStreamBorder");
    assert.equal(border?.props.variant, state === "recording" ? "composer" : undefined, "仅实际录音时显示输入框流光");
    if (border) {
      const row = find(tree, (node) => Array.isArray(node.props.children) && node.props.children.includes(border));
      assert.ok(row.props.children.some((child) => child?.props?.accessibilityLabel === "消息"), "流光限于输入框内");
    }
    const stop = find(tree, (node) => node.props.accessibilityLabel === "停止语音输入");
    const slot = find(tree, (node) => node.props.children === stop);
    assert.equal(slot.props.accessibilityElementsHidden, false, "识别出文字后仍保留停止入口");
    assert.equal(slot.props.pointerEvents, "auto");
    assert.equal(Object.assign({}, ...slot.props.style).width, 44);
    assert.equal(stop.props.disabled, false, "等待权限时也能停止");
    assert.equal(stop.props.accessibilityState.selected, true);
    assert.equal(find(tree, (node) => node.props.accessibilityLabel === "消息").props.editable, false);
    assert.equal(find(tree, (node) => node.props.icon === "skill").props.disabled, true);
    assert.equal(find(tree, (node) => node.props.icon === "command").props.disabled, true, "命令中的技能入口也不能改写录音草稿");
    stop.props.onPress();
    await flush();
  }
  assert.equal(stopped, 2);
  assert.deepEqual(drafts, [], "停止按钮不清空已有草稿");
  speech.state = "stopping";
  assert.equal(find(screen.render(), (node) => node.props.accessibilityLabel === "停止语音输入").props.disabled, true);
  assert.equal(find(screen.render(), (node) => node.type === "AssistantStreamBorder"), undefined);
  speech.state = "idle";
  speech.busy = false;
  assert.equal(find(screen.render(), (node) => node.type === "AssistantStreamBorder"), undefined);
  assert.equal(find(screen.render(), (node) => node.props.accessibilityLabel === "消息").props.editable, true);
  assert.equal(find(conversation(async () => {}).render(), (node) => node.props.accessibilityLabel === "开始语音输入"), undefined);
});

test("输入任意文字后语音按钮淡出并释放空位，清空后恢复且遵循减少动态效果设置", () => {
  for (const reduceMotion of [false, true]) {
    let started = 0;
    const speech = { available: true, state: "idle", busy: false, start: () => { started++; }, stop: async () => "" };
    const screen = conversation(async () => {}, "", { speech, reduceMotion });
    for (const draft of ["", "你好", " ", "\n", "", "再次输入", ""]) {
      const tree = screen.render({ draft });
      const mic = find(tree, (node) => node.props.accessibilityLabel === "开始语音输入");
      const slot = find(tree, (node) => node.props.children === mic);
      const style = Object.assign({}, ...slot.props.style);
      const visible = draft.length === 0;
      assert.equal(style.width + style.marginLeft, visible ? 52 : 0, "隐藏时同时收回按钮与间距");
      assert.equal(style.opacity, visible ? 1 : 0);
      assert.deepEqual(style.transform, [{ translateX: visible ? 0 : 8 }]);
      assert.equal(style.transitionDuration, reduceMotion ? 0 : 360);
      assert.equal(style.transitionTimingFunction, "ease-in-out");
      assert.equal(slot.props.pointerEvents, visible ? "auto" : "none");
      assert.equal(slot.props.accessibilityElementsHidden, !visible);
      assert.equal(slot.props.importantForAccessibility, visible ? "auto" : "no-hide-descendants");
      assert.equal(mic.props.disabled, !visible);
      assert.equal(mic.props.accessibilityState.disabled, !visible);
      if (!visible) mic.props.onPress();
      const controls = find(tree, (node) => Array.isArray(node.props.children) && node.props.children.includes(slot));
      assert.equal(controls.props.style.gap ?? 0, 0, "父容器不能残留按钮间距");
    }
    assert.equal(started, 0, "不可见的按钮不能开始录音");
  }
});

test("不支持语音的设备不保留语音按钮占位", () => {
  const tree = conversation(async () => {}, "").render();
  const row = find(tree, (node) => Array.isArray(node.props.children)
    && node.props.children.some((child) => child?.props?.accessibilityLabel === "消息"));
  const controls = find(tree, (node) => Array.isArray(node.props.children) && node.props.children.includes(row));
  assert.deepEqual(controls.props.children.filter(Boolean), [row]);
  assert.equal(controls.props.style.gap ?? 0, 0);
});

test("录音中发送等待最后转写，快速重复点击只提交一份完整草稿", async () => {
  const queued = [], drafts = [];
  let finish, stopped = 0;
  const ending = new Promise((resolve) => { finish = resolve; });
  const speech = { available: true, state: "recording", busy: true, start: async () => {},
    stop: () => { stopped++; return ending; } };
  const screen = conversation(async (item) => queued.push(item), "已有草稿 识别到一半", {
    speech, onDraftChange: (text) => drafts.push(text),
  });
  const send = findSend(screen.render());
  send.props.onPress();
  send.props.onPress();
  await flush();
  assert.equal(stopped, 1);
  assert.deepEqual(queued, []);
  assert.deepEqual(drafts, []);
  assert.equal(findSend(screen.render()).props.disabled, true);
  finish("已有草稿 识别到最后一句");
  await flush();
  assert.equal(queued.length, 1);
  assert.equal(queued[0].text, "已有草稿 识别到最后一句");
  assert.deepEqual(drafts, [], "草稿由队列按版本清理");
});

test("尚无实时文字时也能发送来结束录音，空结果或会话失效不会提交或清空草稿", async () => {
  for (const final of ["最后一句", "", null]) {
    const queued = [], drafts = [];
    const speech = { available: true, state: "recording", busy: true, start: async () => {}, stop: async () => final };
    const screen = conversation(async (item) => queued.push(item), "", { speech, onDraftChange: (text) => drafts.push(text) });
    const send = findSend(screen.render());
    assert.equal(send.props.disabled, false);
    send.props.onPress();
    await flush();
    assert.deepEqual(queued.map((item) => item.text), final ? [final] : []);
    assert.deepEqual(drafts, [], "会话不在异步入队后覆盖草稿");
  }
});

test("发送使用最终语音文本识别 model 命令，排队失败保留草稿", async () => {
  const speech = { available: true, state: "recording", busy: true, start: async () => {}, stop: async () => "/model" };
  const drafts = [];
  const screen = conversation(async () => assert.fail("model 命令不进入消息队列"), "/mo", {
    speech, onDraftChange: (text) => drafts.push(text),
  });
  findSend(screen.render()).props.onPress();
  await flush();
  assert.ok(find(screen.render(), (node) => node.type === "ModelPicker"));
  assert.deepEqual(drafts, [""]);
  const failed = conversation(async () => { throw new Error("disk full"); }, "已有草稿", {
    speech: { ...speech, stop: async () => "已有草稿 最后一句" }, onDraftChange: () => assert.fail("失败不能清空草稿"),
  });
  findSend(failed.render()).props.onPress();
  await flush();
  assert.ok(find(failed.render(), (node) => node.type === "Notice" && node.props.children === "disk full"));
});

test("其他页面刷新不会启动会话详情的下拉刷新控件", () => {
  const screen = conversation(async () => {}, "", { workspace: { refreshing: true } });
  const control = findList(screen.render()).props.refreshControl;
  assert.equal(control.props.refreshing, false);
});

test("详情自己的下拉刷新等待请求结束，成功和失败都会收起指示器", async () => {
  for (const fails of [false, true]) {
    let finish;
    const pending = new Promise((resolve, reject) => { finish = () => fails ? reject(new Error("刷新失败")) : resolve(); });
    void pending.catch(() => {});
    const screen = conversation(async () => {}, "", { workspace: { refreshing: false, refresh: () => pending } });
    const control = () => findList(screen.render()).props.refreshControl;
    const result = control().props.onRefresh();
    try {
      assert.equal(control().props.refreshing, true, "请求未结束时保持本页刷新指示器");
    } finally {
      finish();
      await Promise.resolve(result).catch(() => {});
      await flush();
    }
    assert.equal(control().props.refreshing, false, "请求结束后清理本页刷新指示器");
  }
});

const activeMessage = { message_id: "original", role: "user", text: "整理报告", status: "streaming", submission_id: "active-turn" };

test("执行中与空闲时始终使用同一个发送入口，不由前端选择插话目标", async () => {
  for (const status of ["streaming", "final"]) {
    const queued = [], drafts = [];
    const screen = conversation(async (item) => { queued.push(item); }, " 加上预算 ", {
      messages: [{ ...activeMessage, status }], onDraftChange: (value) => drafts.push(value),
    });
    const tree = screen.render();
    assert.equal(find(tree, (node) => node.props.title === "插话"), undefined);
    const send = findSend(tree);
    assert.ok(send, "发送入口不随运行状态改变");
    assert.equal(send.props.disabled, false);
    send.props.onPress();
    send.props.onPress();
    await flush();
    assert.equal(queued.length, 1);
    assert.deepEqual(Object.keys(queued[0]).sort(), ["created_at", "submission_id", "text", "topic_id"]);
    assert.equal(queued[0].text, "加上预算");
    assert.deepEqual(drafts, [], "草稿由队列按版本清理");
    assert.deepEqual(screen.feedback, ["medium"]);
  }
});

test("执行中仍允许离线保存和发送附件，不要求客户端知道插话能力", async () => {
  for (const options of [
    { workspace: { connector_online: false, network: "offline" } },
    { workspace: { attachments_supported: true }, attachments: [{ name: "报告.pdf", mime: "application/pdf", size: 10 }] },
  ]) {
    const queued = [];
    const screen = conversation(async (item) => queued.push(item), "补充要求", { messages: [activeMessage], ...options });
    const send = findSend(screen.render());
    assert.ok(send);
    assert.equal(send.props.disabled, false);
    send.props.onPress();
    await flush();
    assert.equal(queued.length, 1);
    assert.equal(queued[0].target_submission_id, undefined);
    assert.deepEqual(queued[0].attachments, options.attachments);
  }
});

test("发送触感确认点击，消息只保存到本地队列时不宣告送达", async () => {
  let queued = 0;
  const screen = conversation(async () => { queued++; });
  const send = findSend(screen.render());
  send.props.onPress();
  await flush();
  assert.equal(queued, 1);
  assert.deepEqual(screen.feedback, ["medium"]);
});

test("本地消息保存失败提示错误，禁用的发送不触发触感", async () => {
  const failed = conversation(async () => { throw new Error("disk full"); });
  findSend(failed.render()).props.onPress();
  await flush();
  assert.deepEqual(failed.feedback, ["medium", "error"]);
  const disabled = conversation(async () => assert.fail("empty message must not enqueue"), "");
  findSend(disabled.render()).props.onPress();
  await flush();
  assert.deepEqual(disabled.feedback, []);
});

test("已完成的过程收起后只保留标题，展开仍能查看全部记录", () => {
  const messages = [{ message_id: "reply", role: "assistant", text: "已整理。", status: "final", process: [
    { kind: "reasoning", text: "先按紧急程度整理。" },
    { kind: "tool", id: "tool", name: "读取笔记", status: "running" },
  ] }];
  const screen = conversation(async () => {}, "", { messages });
  const render = () => screen.renderChild((node) => node.props.steps === messages[0].process);
  const header = (tree) => find(tree, (node) => node.props.accessibilityRole === "button");
  for (const expanded of [false, true, false]) {
    const tree = render();
    assert.ok(tree, "完成后仍保留可展开的过程标题");
    assert.equal(header(tree).props.accessibilityState.expanded, expanded);
    assert.equal(Boolean(find(tree, (node) => node.props.children === "先按紧急程度整理。")), expanded);
    assert.equal(Boolean(find(tree, (node) => node.props.children === "读取笔记 · 结果未确认")), expanded);
    assert.equal(Boolean(find(tree, (node) => node.type === "ScrollView")), expanded);
    header(tree).props.onPress();
  }
  assert.equal(find(screen.render(), (node) => node.type === "AnswerMarkdown").props.text, "已整理。");
  assert.deepEqual(screen.feedback, ["selection", "selection", "selection"]);
});

test("收起的过程跟随最新流式 item，展开后新 item 仍保留完整列表", () => {
  const message = { message_id: "reply", role: "assistant", text: "", status: "streaming", process: [
    { kind: "tool", id: "tool", name: "读取笔记", status: "running" },
  ] };
  const screen = conversation(async () => {}, "", { messages: [message] });
  const render = () => screen.renderChild((node) => node.props.steps === message.process);
  assert.ok(find(render(), (node) => node.props.children === "读取笔记 · 执行中…"));
  message.process = [...message.process, { kind: "reasoning", text: "根据笔记整理\n保留完整的第二行。" }];
  let tree = render();
  assert.equal(find(tree, (node) => node.props.children === "读取笔记 · 执行中…"), undefined);
  const latest = find(tree, (node) => node.props.children === "根据笔记整理\n保留完整的第二行。");
  assert.ok(latest);
  assert.equal(latest.props.numberOfLines, undefined);
  message.status = "final";
  tree = render();
  assert.equal(find(tree, (node) => node.props.children === "根据笔记整理\n保留完整的第二行。"), undefined);
  assert.equal(find(tree, (node) => node.type === "ScrollView"), undefined);
  message.status = "streaming";
  tree = render();
  find(tree, (node) => node.props.accessibilityRole === "button").props.onPress();
  message.process = [...message.process, { kind: "tool", id: "save", name: "保存笔记", status: "succeeded" }];
  tree = render();
  for (const text of ["读取笔记 · 执行中…", "根据笔记整理\n保留完整的第二行。", "保存笔记 · 已完成"]) {
    assert.ok(find(tree, (node) => node.props.children === text));
  }
  message.status = "final";
  tree = render();
  assert.equal(find(tree, (node) => node.props.accessibilityRole === "button").props.accessibilityState.expanded, true);
  assert.ok(find(tree, (node) => node.props.children === "保存笔记 · 已完成"));
});

test("展开的过程高度限制为当前屏幕三分之一，完整记录支持内部滚动", () => {
  const steps = Array.from({ length: 20 }, (_, index) => ({ kind: "reasoning", text: `思考记录 ${index + 1}` }));
  const message = { message_id: "reply", role: "assistant", text: "", status: "streaming", process: steps };
  const screen = conversation(async () => {}, "", { messages: [message] });
  const render = () => screen.renderChild((node) => node.props.steps === steps);
  let tree = render();
  assert.equal(Object.assign({}, ...tree.props.style).maxHeight, undefined);
  find(tree, (node) => node.props.accessibilityRole === "button").props.onPress();
  for (const [height, maxHeight] of [[900, 300], [600, 200]]) {
    screen.dimensions.height = height;
    tree = render();
    assert.equal(Object.assign({}, ...tree.props.style).maxHeight, maxHeight);
    const content = find(tree, (node) => node.type === "ScrollView");
    assert.ok(content, "超出高度的过程必须可以滚动");
    assert.equal(content.props.nestedScrollEnabled, true);
    assert.equal(content.props.scrollEnabled, true);
    assert.equal(find(content, (node) => node.props.accessibilityRole === "button"), undefined, "标题保留在滚动区域外");
    assert.ok(find(content, (node) => node.props.children === "思考记录 1"));
    assert.ok(find(content, (node) => node.props.children === "思考记录 20"));
  }
});

test("纯附件回复保留文件，没有过程的回复不显示空模块", () => {
  const attachments = [{ attachment_id: "file", name: "报告.pdf", mime: "application/pdf", size: 10 }];
  const messages = [{ message_id: "delivery", role: "assistant", text: "", status: "final", attachments }];
  const screen = conversation(async () => {}, "", { messages }).render();
  assert.deepEqual(find(screen, (node) => node.type === "MessageAttachments")?.props.items, attachments);
  assert.equal(find(screen, (node) => Array.isArray(node.props.steps)), undefined);
});

test("发出的纯附件消息在等待发送和进入历史后都有可容纳文件预览的气泡", () => {
  const attachment = { name: "录像.mp4", mime: "video/mp4", size: 30 };
  const session = { origin: "https://example.test", token: "device" };
  for (const pending of [true, false]) {
    const item = { topic_id: "topic", submission_id: "submit", message_id: "message", role: "user", text: "",
      attachments: [pending ? attachment : { ...attachment, attachment_id: "file" }], status: "accepted" };
    const screen = conversation(async () => {}, "", { session, messages: pending ? [] : [item],
      workspace: { pending: pending ? [item] : [] } });
    const tree = screen.render();
    const files = find(tree, (node) => node.type === "MessageAttachments");
    assert.deepEqual(files.props.items, item.attachments);
    assert.equal(files.props.outgoing, true);
    if (!pending) assert.equal(files.props.session, session);
    const bubble = find(tree, (node) => [node.props.children].flat().includes(files));
    const width = Object.assign({}, ...[bubble.props.style].flat(Infinity)).width;
    assert.ok(width >= 180 && width < screen.dimensions.width, "纯附件气泡应能显示文件名和播放控件");
  }
});

async function selectModel(result, { aborted = false, currentModel = "old", global = false, onSelected = () => {} } = {}) {
  const screen = mount("model-picker", "ModelPicker", {
    enabled: true, onClose() {}, onSelected,
    onRequest: async (_id, selection) => selection ? result : {
      status: "ok", model_result: { type: "catalog", catalog: { provider: "p", model: currentModel, providers: [{ id: "p", name: "Provider", models: ["new"] }] } },
    },
  });
  screen.render();
  const cleanup = screen.effects.map((effect) => effect());
  await flush();
  assert.deepEqual(screen.feedback, [], "catalog loading stays silent");
  let list = findList(screen.render());
  list.props.renderItem({ item: list.props.data[0] }).props.onPress();
  list = findList(screen.render());
  list.props.renderItem({ item: list.props.data[0] }).props.onPress();
  find(screen.render(), (node) => node.props.title === (global ? "设为默认模型" : "仅当前会话")).props.onPress();
  if (aborted) cleanup.forEach((dispose) => dispose?.());
  await flush();
  return screen.feedback;
}

test("仅已生效的模型切换提示成功，排队与取消请求保持静默", async () => {
  const selection = { provider: "p", model: "new" };
  assert.deepEqual(await selectModel({ status: "ok", model_result: { type: "selected", selection } }), ["success"]);
  assert.deepEqual(await selectModel({ status: "ok", model_result: { type: "deferred", selection } }), []);
  assert.deepEqual(await selectModel({ status: "ok", model_result: { type: "selected", selection } }, { aborted: true }), []);
  assert.deepEqual(await selectModel({ status: "ok", model_result: { type: "selected", selection } }, { currentModel: "new" }), []);
});

test("旧服务端未回执 Global 时不宣告默认模型保存成功", async () => {
  const feedback = await selectModel({ status: "ok", model_result: {
    type: "selected", selection: { provider: "p", model: "new" },
  } }, { global: true, onSelected: () => assert.fail("缺少默认模型保存回执不能报成功") });
  assert.deepEqual(feedback, ["warning"]);
});

test("模型风险确认与明确失败使用对应提示，自动加载失败不振动", async () => {
  assert.deepEqual(await selectModel({ status: "ok", model_result: { type: "confirmation", confirm: "token", message: "费用变化" } }), ["warning"]);
  assert.deepEqual(await selectModel({ status: "error", error: "切换失败" }), ["error"]);
  assert.deepEqual(await selectModel({ status: "unknown", error: "结果待确认" }), ["warning"]);
  const screen = mount("model-picker", "ModelPicker", {
    enabled: true, onClose() {}, onSelected() {}, onRequest: async () => { throw new Error("offline"); },
  });
  screen.render();
  screen.effects.forEach((effect) => effect());
  await flush();
  assert.deepEqual(screen.feedback, []);
});

test("选定模型后先确认范围，仅设为默认时发送 Global，取消不提交", async () => {
  for (const global of [false, true, undefined]) {
    const writes = [], selected = [];
    const screen = mount("model-picker", "ModelPicker", {
      enabled: true, profileLabel: "日常助手", onClose() {},
      onSelected: (...args) => selected.push(args),
      onRequest: async (_id, selection) => {
        if (!selection) return { status: "ok", model_result: { type: "catalog", catalog: {
          provider: "p", model: "old", providers: [{ id: "p", name: "Provider", models: ["new"] }],
        } } };
        writes.push(selection);
        return { status: "ok", model_result: { type: "selected", global: selection.global, selection: { provider: "p", model: "new" } } };
      },
    });
    screen.render();
    screen.effects.forEach((effect) => effect());
    await flush();
    for (let i = 0; i < 2; i++) {
      const list = findList(screen.render());
      list.props.renderItem({ item: list.props.data[0] }).props.onPress();
    }
    assert.deepEqual(writes, [], "选择模型不能跳过范围确认直接修改配置");
    assert.ok(find(screen.render(), (node) => node.type === "Text"
      && JSON.stringify(node.props.children).includes("日常助手")));
    if (global === undefined) {
      find(screen.render(), (node) => node.props.accessibilityLabel === "返回模型列表").props.onPress();
      assert.ok(findList(screen.render()), "取消范围选择后回到模型列表");
      assert.deepEqual(writes, []);
    } else {
      find(screen.render(), (node) => node.props.title === (global ? "设为默认模型" : "仅当前会话")).props.onPress();
      await flush();
      assert.deepEqual(writes, [{ provider: "p", model: "new", global }]);
      assert.equal(selected[0][1], global);
    }
  }
});

test("默认模型的费用确认和网络重试保留 Global 与原请求编号", async () => {
  const writes = [], selected = [];
  const props = {
    enabled: true, onClose() {}, onSelected: (...args) => selected.push(args),
    onRequest: async (id, selection) => {
      if (!selection) return { status: "ok", model_result: { type: "catalog", catalog: {
        provider: "p", model: "old", providers: [{ id: "p", name: "Provider", models: ["new"] }],
      } } };
      writes.push({ id, ...selection });
      if (writes.length === 1) return { status: "ok", model_result: {
        type: "confirmation", confirm: "expense-token", message: "费用变化",
      } };
      if (writes.length === 2) throw new Error("网络中断");
      return { status: "ok", model_result: { type: "selected", global: true, selection: { provider: "p", model: "new" } } };
    },
  };
  const screen = mount("model-picker", "ModelPicker", props);
  screen.render();
  screen.effects.forEach((effect) => effect());
  await flush();
  for (let i = 0; i < 2; i++) {
    const list = findList(screen.render());
    list.props.renderItem({ item: list.props.data[0] }).props.onPress();
  }
  find(screen.render(), (node) => node.props.title === "设为默认模型").props.onPress();
  await flush();
  assert.deepEqual(selected, []);
  find(screen.render(), (node) => node.props.title === "确认切换").props.onPress();
  await flush();
  assert.deepEqual(selected, []);
  assert.equal(find(screen.render(), (node) => node.props.title === "确认切换").props.disabled, true);
  props.enabled = false;
  find(screen.render(), (node) => node.props.title === "重新查询请求状态").props.onPress();
  await flush();
  assert.ok(writes.every((selection) => selection.global === true));
  assert.deepEqual(writes[1], writes[2], "重试必须使用带相同确认凭证的原请求");
  assert.equal(writes[1].confirm, "expense-token");
  assert.equal(selected[0][1], true);
});

test("思考强度只在确认完成后提示成功，取消后不触发反馈", async () => {
  for (const [result, expected, aborted, effort = "low"] of [
    [{ status: "ok" }, ["success"], false],
    [{ status: "error", error: "切换失败" }, ["error"], false],
    [{ status: "unknown", error: "结果待确认" }, ["warning"], false],
    [{ status: "ok" }, [], true],
    [{ status: "ok" }, [], false, "high"],
  ]) {
    const screen = mount("composer-menu", "ReasoningMenu", {
      effort, onClose() {}, onRequest: async () => result,
    });
    const tree = screen.render();
    const cleanup = screen.effects.map((effect) => effect());
    find(tree, (node) => node.props.title === "高").props.onPress();
    if (aborted) cleanup.forEach((dispose) => dispose?.());
    await flush();
    assert.deepEqual(screen.feedback, expected);
  }
});

test("思考强度请求超时后只允许查询同一档位的请求", async () => {
  const requests = [];
  const props = {
    effort: "low", onClose() {},
    async onRequest(id, effort) {
      requests.push({ id, effort });
      if (requests.length === 1) throw new Error("Hermes 尚未确认请求");
      return { status: "ok" };
    },
  };
  const screen = mount("composer-menu", "ReasoningMenu", props);
  const row = (title) => find(screen.render(), (node) => node.props.title === title).props;
  row("高").onPress();
  await flush();
  props.status = "pending";
  assert.equal(row("低").disabled, true);
  assert.equal(row("高").disabled, false);
  row("高").onPress();
  await flush();
  assert.deepEqual(requests, [{ id: "request-1", effort: "high" }, { id: "request-1", effort: "high" }]);
});

test("打开新分支时把回填文本交给子话题，原话题草稿保持原样", async () => {
  const opened = [];
  const screen = mount("native-command", "NativeCommandSheet", {
    command: "/rewind fork 2", requestId: "fork", onClose() {},
    onPrefill: () => assert.fail("不能覆盖原草稿"), onOpenTopic: (...args) => opened.push(args),
    onRequest: async () => ({ status: "ok", native_result: { output: "已创建分支",
      branch: { topic_id: "child", session_id: "hermes-child", title: "分支", prefill: "旧消息" } } }),
  });
  screen.render(); screen.effects.forEach((effect) => effect()); await flush();
  find(screen.render(), (node) => node.props.title === "打开分支").props.onPress();
  assert.deepEqual(opened, [["child", "旧消息"]]);
});

test("客户端恢复命令只切换当前配置档案已绑定的话题，清屏确认后创建全新话题", async () => {
  const topics = [
    { topic_id: "other", profile_id: "another", title: "工作", status: "ready" },
    { topic_id: "ours", profile_id: "work", title: "工作", status: "ready" },
  ];
  const calls = [];
  const props = { topic: { profile_id: "work", status: "ready" }, workspace: { topics,
    prepareTopic: async (...args) => calls.push(["prepare", ...args]) }, onOpenTopic: (...args) => calls.push(["open", ...args]) };
  const screen = conversation(async () => assert.fail("不能作为消息发送"), "/resume 工作", props);
  findSend(screen.render()).props.onPress(); await flush();
  assert.deepEqual(calls, [["open", "ours"]]);
  const clear = conversation(async () => assert.fail("不能作为消息发送"), "/clear", props);
  findSend(clear.render()).props.onPress(); await flush();
  assert.equal(calls.length, 1);
  clear.alerts[0].buttons.find((button) => button.text === "新建").onPress(); await flush();
  assert.deepEqual(calls.slice(1), [["prepare", "request-1", "work"], ["open", "request-1"]]);
});

test("Nous 登录命令依据当前连接能力打开对应 profile 的登录页", async () => {
  for (const supported of [true, false]) {
    const screen = conversation(async () => assert.fail("不能作为消息发送"), "/login", {
      topic: { status: "ready", profile_id: "work" }, workspace: { nous_login_supported: supported },
    });
    findSend(screen.render()).props.onPress(); await flush();
    assert.equal(find(screen.render(), (node) => node.type === "NousLogin")?.props.profileId, supported ? "work" : undefined);
    if (!supported) assert.match(find(screen.render(), (node) => node.type === "Notice").props.children, /未提供/);
  }
});

test("入队完成后不再覆盖异步写入期间的新文字和附件", async () => {
  let finish;
  const pending = new Promise((resolve) => { finish = resolve; });
  const screen = conversation(() => pending, "已发送的内容", {
    attachments: [{ name: "原文件", mime: "text/plain" }], workspace: { attachments_supported: true },
    onDraftChange: () => assert.fail("不得覆盖新草稿"),
    onAttachmentsChange: () => assert.fail("不得清空新附件"),
  });
  findSend(screen.render()).props.onPress();
  await flush();
  const tree = screen.render({ draft: "新文字", attachments: [{ name: "新文件", mime: "text/plain" }] });
  assert.equal(find(tree, (node) => node.props.accessibilityLabel === "消息").props.editable, false);
  finish();
  await flush();
  assert.equal(find(screen.render(), (node) => node.props.accessibilityLabel === "消息").props.value, "新文字");
});

test("编辑后重发先确认替换草稿，恢复原文和附件，不自动提交", async () => {
  const item = { submission_id: "bad", topic_id: "topic", text: "文件", error: "文件过大",
    attachments: [{ name: "图.png", mime: "image/png", size: 2, data_base64: "YWI=" }] };
  for (const hasDraft of [false, true]) {
    const restored = [];
    const screen = conversation(() => assert.fail("恢复时不自动提交"), "", {
      attachments: hasDraft ? [{ name: "手稿", mime: "text/plain" }] : [],
      workspace: { pending: [item], editPending: async (value) => restored.push(value) },
    });
    const edit = () => find(screen.render(), (node) => node.props.title === "编辑后重发").props.onPress();
    edit();
    if (hasDraft) {
      assert.equal(screen.alerts[0].title, "替换当前草稿？");
      assert.deepEqual(restored, []);
      const restore = screen.alerts[0].buttons.find((button) => button.text === "替换").onPress;
      restore();
      restore();
    } else assert.deepEqual(screen.alerts, []);
    await flush();
    assert.deepEqual(restored, [item]);
  }
});

test("创建分支查询当前会话的命令能力，仅调用支持的原生 branch，保留原有草稿", async () => {
  for (const supported of [false, true]) {
    const calls = [];
    const screen = conversation(() => assert.fail("原生命令不入队"), "原草稿", {
      onOpenTopic() {}, onDraftChange: () => assert.fail("原草稿应保留"),
      workspace: { native_commands_supported: true, call: async (url) => {
        calls.push(url); return [{ name: "branch", aliases: ["fork"], supported }];
      } },
    });
    const button = find(screen.render(), (node) => node.props.title === "创建分支");
    button.props.onPress();
    button.props.onPress();
    await flush();
    assert.deepEqual(calls, ["/topics/topic/commands"]);
    const tree = screen.render();
    const sheet = find(tree, (node) => node.type === "NativeCommandSheet");
    if (supported) assert.equal(sheet.props.command, "/branch");
    else {
      assert.equal(sheet, undefined);
      assert.ok(find(tree, (node) => node.props.children === "当前 Hermes 会话不支持创建分支。"));
    }
  }
});
