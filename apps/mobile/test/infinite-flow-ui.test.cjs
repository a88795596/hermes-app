const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const test = require("node:test");
const ts = require("typescript");

const source = ts.transpileModule(readFileSync(require.resolve("../src/workspace-screen.tsx"), "utf8"), {
  compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.CommonJS },
}).outputText;

function mount({ enabled = false, section = "topics", params = {}, profiles } = {}) {
  const events = [], values = [];
  let cursor = 0;
  const jsx = (type, props, key) => ({ type, props, key });
  const context = {
    section, profileId: "daily", session: {}, drafts: { stream: "未发送的草稿" }, draftAttachments: {},
    archiveInFlight: { current: false },
    workspace: {
      infiniteFlow: enabled, ready: true, preferencesSaving: false, pending: [], pinned: [], draftItems: {}, network: "online", connector_online: true,
      topics: [], inbox: [], unreadInboxIds: new Set(), profiles: profiles ?? [{ profile_id: "daily", label: "日常助手" }, { profile_id: "research", label: "研究助手" }],
      streamTopic: enabled ? { id: "stream", profileId: "daily" } : undefined,
      streamTopics: { daily: { id: "stream", profileId: "daily" }, research: { id: "research-stream", profileId: "research" } },
      topicDetails: { stream: { topic: { topic_id: "stream", profile_id: "daily" }, messages: ["日常消息"] },
        "research-stream": { topic: { topic_id: "research-stream", profile_id: "research" }, messages: ["研究消息"] } },
      async setInfiniteFlow(value) { events.push(["mode", value]); context.workspace.infiniteFlow = value; },
    },
    setSection(value) { events.push(["section", value]); context.section = value; },
    setProfileId(value) { events.push(["profile", value]); context.profileId = value; },
    setError(value) { context.error = value; },
    setDrafts() {}, setDraftAttachments() {}, setInboxItem() {}, setInboxProfileId() {},
  };
  const components = (...names) => Object.fromEntries(names.map((name) => [name, name]));
  const modules = {
    "react/jsx-runtime": { jsx, jsxs: jsx, Fragment: "Fragment" },
    react: {
      useState(initial) { const slot = cursor++; if (!(slot in values)) values[slot] = initial;
        return [values[slot], (next) => { values[slot] = typeof next === "function" ? next(values[slot]) : next; }]; },
      useRef(current) { return values[cursor++] ??= { current }; },
      useCallback: (callback) => callback, useEffect() {},
    },
    "expo-crypto": { randomUUID: () => "new-id" },
    "expo-router": { useLocalSearchParams: () => params, useFocusEffect() {},
      useNavigation: () => ({ getState: () => ({ routes: [], index: 0 }) }),
      useRouter: () => ({ canDismiss: () => false, back: () => events.push(["back"]),
        push: (route) => events.push(["push", route]), replace: (route) => events.push(["replace", route]) }) },
    "react-native": { ...components("Pressable", "ScrollView", "RefreshControl", "Text", "View", "ActivityIndicator"),
      BackHandler: {}, Keyboard: { dismiss() {} }, Platform: { OS: "web", select: (values) => values.web ?? values.default },
      StyleSheet: { create: (value) => value, hairlineWidth: 1 } },
    "react-native-reanimated": { default: { Text: "Animated.Text", View: "Animated.View" } },
    "react-native-safe-area-context": components("SafeAreaView"),
    "@hermes-mobile/protocol": { DEFAULT_TOPIC_TITLE: "新会话", topicTitlePreview: (value) => value },
    "./directory-pages": components("InboxPage", "SearchPage", "ArchivePage"),
    "./connection-details": components("CacheSettings", "HealthDetails"),
    "./chat/conversation": components("Conversation", "ConversationTranscript"),
    "./profiles/pager": components("ProfilePager"),
    "./chat/composer-menu": components("ComposerSheet", "PickerRow"),
    "./chat/topic-list": components("TopicList"),
    "./chat/assistant-stream-border": components("AssistantStreamBorder"),
    "./inbox/inbox": components("InboxList", "InboxDetail", "InboxIcon", "MarkInboxReadAction"),
    "./manage": components("ManagementMenu", "ManagementScreen", "ManagementProfileSelector"),
    "./manage/agent-version": components("AgentVersionSection"),
    "./manage/shared": components("Group", "Row", "Toggle"),
    "./notifications": { pushAvailable: false },
    "./profiles/avatar": components("ProfileAvatar"),
    "./profiles/settings": components("ProfileSettings"),
    "./profiles/selection": { selectProfile: (profiles, id) => profiles.find((profile) => profile.profile_id === id) ?? profiles[0] },
    "./ui/alerts": { useAlert: () => ({ alert() {} }) },
    "./ui/haptics": { haptic() {} },
    "./ui/motion": { useReduceMotion: () => true, motion: {} },
    "./ui/page-header": components("PageHeader"),
    "./ui/text": { profileLabel: (value) => value.alias ?? value.label, formatDateTime: String },
    "./ui/theme": { ...components("Action", "Card", "CloseButton", "EmptyState", "Icon", "Notice", "SectionLabel"),
      useTheme: () => ({ colors: { accent: "#235", edge: "#eee" }, styles: {} }) },
    "./updates": { currentUpdate: {} },
    "./workspace-context": { useWorkspaceContext: () => context },
  };
  modules["./chat/topic-rows"] = {};
  new Function("exports", "require", ts.transpileModule(readFileSync(require.resolve("../src/chat/topic-rows.ts"), "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS },
  }).outputText)(modules["./chat/topic-rows"], (name) => modules[name.replace("../", "./")]);
  const exported = {};
  new Function("exports", "require", source)(exported, (name) => {
    assert.ok(name in modules, name); return modules[name];
  });
  return { context, events, render() { cursor = 0; const screen = exported.default().props.children; return screen.type(screen.props); } };
}

function find(node, predicate) {
  if (Array.isArray(node)) return node.map((child) => find(child, predicate)).find(Boolean);
  if (!node?.props) return;
  if (predicate(node)) return node;
  return find([node.props.children, node.props.leading, node.props.trailing, node.props.title,
    node.props.settingsNavigation, node.props.applicationSettings,
    node.type === "Conversation" && node.props.renderHeader?.()], predicate);
}

test("关闭模式保留普通会话列表入口，设置中提供默认关闭的开关", async () => {
  const normal = mount();
  assert.ok(find(normal.render(), (node) => node.props.accessibilityLabel === "新建会话"));
  assert.ok(find(normal.render(), (node) => node.props.accessibilityRole === "tablist"));
  const settings = mount({ section: "settings" });
  const toggle = find(settings.render(), (node) => node.type === "Toggle" && node.props.label === "无限会话流");
  assert.ok(toggle);
  assert.equal(toggle.props.value, false);
  await toggle.props.onChange(true);
  await new Promise(setImmediate);
  assert.deepEqual(settings.events, [["mode", true], ["section", "topics"]]);
});

test("独立设置页通过模型设置进入当前档案的配置", () => {
  const app = mount({ section: "settings" });
  app.context.profileId = "research";
  const settings = app.render();
  assert.equal(find(settings, (node) => node.props.title === "思考强度"), undefined);
  find(settings, (node) => node.props.title === "模型设置").props.onPress();
  const [[action, route]] = app.events;
  assert.equal(action, "push");
  assert.equal(route.params.page, "models");

  const detail = mount({ section: "settings", params: route.params });
  detail.context.profileId = "research";
  const models = () => find(detail.render(), (node) => node.type === "ManagementScreen").props;
  assert.equal(models().page, "models");
  assert.equal(models().profile.profile_id, "research");
  assert.equal(models().profileSelector.type, "ManagementProfileSelector");
  models().profileSelector.props.onProfile("daily");
  assert.equal(models().profile.profile_id, "daily");
});

test("普通和持续会话从同一个模型设置行进入抽屉内页", () => {
  for (const options of [{ enabled: true }, { params: { page: "conversation", topicId: "stream" } }]) {
    const app = mount(options);
    find(app.render(), (node) => node.props.accessibilityLabel === "设置中心").props.onPress();
    const chat = () => find(app.render(), (node) => node.type === "Conversation");
    const menu = chat().props.applicationSettings;
    assert.equal(find(menu, (node) => node.props.title === "思考强度"), undefined);
    assert.equal(chat().props.modelSettingsOpen, false);
    find(menu, (node) => node.props.title === "模型设置").props.onPress();
    assert.equal(chat().props.settingsOpen, true);
    assert.equal(chat().props.modelSettingsOpen, true);
    chat().props.onBackToSettings();
    assert.equal(chat().props.modelSettingsOpen, false);
    assert.equal(chat().props.settingsOpen, true);
    assert.deepEqual(app.events, []);
  }
});

test("开启模式首页直接显示持续会话与 Profile 头像，底部无 Tab 且无新建", async () => {
  const app = mount({ enabled: true });
  const tree = app.render();
  const chat = find(tree, (node) => node.type === "Conversation");
  assert.ok(chat);
  assert.equal(chat.props.id, "stream");
  assert.equal(chat.props.newProfileId, "daily");
  assert.equal(chat.props.draft, "未发送的草稿");
  assert.ok(find(tree, (node) => node.type === "ProfileAvatar"));
  assert.equal(find(tree, (node) => node.props.accessibilityRole === "tablist"), undefined);
  assert.equal(find(tree, (node) => node.props.accessibilityLabel === "新建会话"), undefined);
  find(chat.props.settingsNavigation, (node) => node.props.title === "收件箱").props.onPress();
  assert.deepEqual(app.events, [["section", "inbox"]]);
  const toggle = find(chat.props.applicationSettings, (node) => node.type === "Toggle");
  await toggle.props.onChange(false);
  await new Promise(setImmediate);
  assert.equal(app.context.workspace.infiniteFlow, false);
  assert.equal(app.context.section, "topics");
});

test("普通会话和无限会话在设置右侧显示未读总数，可直接进入收件箱", () => {
  for (const options of [{ enabled: true }, { params: { page: "conversation", topicId: "stream" } }]) {
    const app = mount(options);
    app.context.workspace.unreadInboxIds = new Set(["a", "b"]);
    const chat = find(app.render(), (node) => node.type === "Conversation");
    const [settings, inbox] = chat.props.renderHeader().props.trailing.props.children;
    assert.equal(settings.props.accessibilityLabel, "设置中心");
    assert.equal(inbox.props.accessibilityLabel, "收件箱，2 条未读");
    assert.equal(inbox.props.children.props.count, 2);
    inbox.props.onPress();
    assert.deepEqual(app.events, [["push", { pathname: "/[page]", params: { page: "inbox" } }]]);
  }
});

test("普通会话标题和无限会话的档案别名下方都显示当前会话状态", () => {
  for (const enabled of [false, true]) {
    const app = mount({ enabled, params: enabled ? {} : { page: "conversation", topicId: "stream" } });
    app.context.workspace.profiles[0].alias = "我的助手";
    const profileId = enabled ? "daily" : "research";
    app.context.workspace.detail = { topic: { topic_id: "stream", title: "会话标题", profile_id: profileId }, messages: [] };
    const chat = find(app.render(), (node) => node.type === "Conversation");
    const status = { type: "Status", props: {} };
    const header = chat.props.renderHeader(status, 79.9);
    assert.equal(header.type, "PageHeader");
    assert.equal(header.props.subtitle, status);
    const avatar = find(header.props.leading, (node) => node.type === "ProfileAvatar");
    assert.equal(avatar.props.profile.profile_id, profileId);
    assert.equal(avatar.props.contextPercent, 79.9);
    if (enabled) assert.ok(find(header.props.title, (node) => node.props.children === "我的助手"));
    else assert.equal(header.props.title, "会话标题");
  }
});

test("多档案滑动指示位于头像下方，圆点减半并跟随选中档案", () => {
  const app = mount({ enabled: true });
  const header = () => find(app.render(), (node) => node.type === "PageHeader");
  const style = (node) => Object.assign({}, ...[node.props.style].flat(Infinity));
  const dotRow = (tree) => find(tree, (node) => Array.isArray(node.props.children) &&
    node.props.children.length === 2 && node.props.children.every((child) => child?.type === "View" && style(child).width === 2.5));
  for (const [profileId, expectedColors] of [["daily", ["#235", "#eee"]], ["research", ["#eee", "#235"]]]) {
    app.context.profileId = profileId;
    app.context.workspace.streamTopic = app.context.workspace.streamTopics[profileId];
    const { leading, title } = header().props;
    const row = dotRow(leading);
    assert.ok(row);
    assert.ok(find(leading.props.children[0], (node) => node.type === "ProfileAvatar"));
    assert.equal(leading.props.children[1], row);
    assert.equal(style(row).gap, 2.5);
    assert.deepEqual(row.props.children.map((node) => style(node).height), [2.5, 2.5]);
    assert.deepEqual(row.props.children.map((node) => style(node).backgroundColor), expectedColors);
    assert.equal(dotRow(title), undefined);
  }
  const profiles = Array.from({ length: 8 }, (_, i) => ({ profile_id: String(i), label: String(i) }));
  const many = mount({ enabled: true, profiles });
  const manyHeader = find(many.render(), (node) => node.type === "PageHeader");
  const counter = find(manyHeader.props.leading, (node) => node.type === "Text" && [node.props.children].flat().join("") === "1 / 8");
  assert.ok(counter, "超过七个档案时头像下显示当前页与总页数");
  assert.equal(style(counter).fontSize, 6.5);
  assert.equal(manyHeader.props.title.props.accessibilityValue.text, "1 / 8");
});

test("设置中心锁住 Profile 滑动时仍可关闭无限会话流并恢复列表", async () => {
  const app = mount({ enabled: true });
  app.context.workspace.topics = [{ topic_id: "stream", profile_id: "daily", title: "已有会话", status: "ready",
    archived: false, created_at: 1, updated_at: 1 }];
  find(app.render(), (node) => node.props.accessibilityLabel === "设置中心").props.onPress();
  let chat = find(app.render(), (node) => node.type === "Conversation");
  assert.equal(chat.props.settingsOpen, true);
  chat.props.onSwitchBlockedChange(true);
  chat = find(app.render(), (node) => node.type === "Conversation");
  assert.equal(chat.props.renderTranscript({}).props.enabled, false, "打开设置中心时不能滑动切换 Profile");
  const toggle = find(chat.props.applicationSettings, (node) => node.type === "Toggle");
  assert.equal(toggle.props.disabled, false, "滑动锁不能禁用会话模式开关");
  app.context.workspace.preferencesSaving = true;
  assert.equal(find(app.render(), (node) => node.type === "Toggle").props.disabled, true, "保存期间仍需防止重复切换");
  app.context.workspace.preferencesSaving = false;
  await toggle.props.onChange(false);
  await new Promise(setImmediate);
  const tree = app.render();
  assert.equal(find(tree, (node) => node.type === "Conversation"), undefined);
  assert.equal(find(tree, (node) => node.type === "TopicList").props.rows[0].id, "stream");
  assert.ok(find(tree, (node) => node.props.accessibilityRole === "tablist"));
  assert.ok(find(tree, (node) => node.props.accessibilityLabel === "新建会话"));
  assert.equal(app.context.drafts.stream, "未发送的草稿");
});

test("无限模式收件箱和设置保留返回聊天路径，加载时也不闪现列表和新建按钮", () => {
  for (const section of ["inbox", "settings"]) {
    const app = mount({ enabled: true, section });
    const tree = app.render();
    assert.equal(find(tree, (node) => node.props.accessibilityRole === "tablist"), undefined);
    const header = find(tree, (node) => node.type === "PageHeader");
    const back = header.props.leading ?? header.props.trailing;
    assert.ok(back);
    back.props.onPress();
    assert.deepEqual(app.events, [["section", "topics"]]);
  }
  const loading = mount({ enabled: true, profiles: [] });
  loading.context.workspace.streamTopic = undefined;
  const tree = loading.render();
  assert.equal(find(tree, (node) => node.type === "TopicList"), undefined);
  assert.equal(find(tree, (node) => node.props.accessibilityLabel === "新建会话"), undefined);
  assert.ok(find(tree, (node) => node.props.accessibilityLabel === "设置中心"));
});

test("仅消息区分页，各页按 Profile 绑定数据，落页后更换顶部和固定输入草稿", () => {
  const app = mount({ enabled: true });
  let chat = find(app.render(), (node) => node.type === "Conversation");
  const pager = chat.props.renderTranscript({ ref: "scroll-ref" });
  assert.equal(pager.type, "ProfilePager");
  assert.equal(pager.props.profileId, "daily");
  const [daily, research] = pager.props.children;
  assert.equal(daily.props.children.props.infiniteHistory, true);
  assert.equal(research.props.children.props.infiniteHistory, true);
  assert.deepEqual(daily.props.children.props.workspace.detail.messages, ["日常消息"]);
  assert.deepEqual(research.props.children.props.workspace.detail.messages, ["研究消息"]);
  assert.equal(daily.props.children.props.ref, "scroll-ref");
  assert.equal(research.props.children.props.ref, undefined);
  assert.equal(research.props.pointerEvents, "none");
  assert.equal(research.props["aria-hidden"], true);
  assert.equal(find(pager, (node) => node.props.accessibilityLabel === "消息"), undefined);
  pager.props.onSelect("research");
  app.context.workspace.streamTopic = app.context.workspace.streamTopics.research;
  app.context.drafts["research-stream"] = "研究草稿";
  const next = find(app.render(), (node) => node.type === "Conversation");
  assert.equal(next.key, chat.key, "Profile 切换不能重挂载整个 Pager");
  assert.equal(next.props.draft, "研究草稿");
  assert.ok(find(app.render(), (node) => node.props.children === "研究助手"));
  app.context.workspace.streamTopic = undefined;
  assert.ok(find(app.render(), (node) => node.type === "Conversation"), "分配新会话期间不能卸载 Pager");
});

test("打开持续会话通知后只有目标会话定位回复，切换档案不会带走消息定位", () => {
  const app = mount({ enabled: true, params: { topicId: "research-stream", messageId: "reply" } });
  app.context.profileId = "research";
  app.context.workspace.streamTopic = app.context.workspace.streamTopics.research;
  let chat = find(app.render(), (node) => node.type === "Conversation");
  assert.equal(chat.props.id, "research-stream");
  assert.equal(chat.props.targetMessageId, "reply");
  const pager = chat.props.renderTranscript({ targetMessageId: chat.props.targetMessageId });
  const [daily, research] = pager.props.children;
  assert.equal(daily.props.children.props.targetMessageId, undefined);
  assert.equal(research.props.children.props.targetMessageId, "reply");
  pager.props.onSelect("daily");
  app.context.workspace.streamTopic = app.context.workspace.streamTopics.daily;
  chat = find(app.render(), (node) => node.type === "Conversation");
  assert.equal(chat.props.targetMessageId, undefined);
});

test("从通知进入普通或归档会话时，直接渲染该会话的消息", () => {
  const launching = mount();
  launching.context.openingNotification = true;
  assert.ok(find(launching.render(), (node) => node.props.accessibilityLabel === "正在恢复工作区"));
  assert.equal(find(launching.render(), (node) => node.props.accessibilityLabel === "新建会话"), undefined);
  for (const enabled of [false, true]) {
    const app = mount({ enabled, params: { page: "conversation", topicId: "old", messageId: "reply", archived: "1" } });
    const tree = app.render();
    const chat = find(tree, (node) => node.type === "Conversation");
    assert.equal(chat.props.id, "old");
    assert.equal(chat.props.targetMessageId, "reply");
    assert.equal(find(tree, (node) => node.type === "TopicList"), undefined);
  }
});
