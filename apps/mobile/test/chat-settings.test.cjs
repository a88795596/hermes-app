const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const test = require("node:test");
const ts = require("typescript");

function renderDrawer(props, reduced = false) {
  const jsx = (type, props) => ({ type, props });
  const source = ts.transpileModule(readFileSync(require.resolve("../src/chat/settings-drawer.tsx"), "utf8"), {
    compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.CommonJS },
  }).outputText;
  const exports = {};
  const modules = {
    react: { useRef: (current) => ({ current }), useCallback: (callback) => callback },
    "react/jsx-runtime": { jsx, jsxs: jsx, Fragment: "Fragment" },
    "react-native": { Modal: "Modal", Pressable: "Pressable", Text: "Text", View: "View", Switch: "Switch", ScrollView: "ScrollView",
      StyleSheet: { create: (styles) => styles, absoluteFill: {}, hairlineWidth: 1 }, useWindowDimensions: () => ({ width: 390 }) },
    "react-native-reanimated": { __esModule: true, default: { View: "Animated.View" } },
    "react-native-safe-area-context": { SafeAreaView: "SafeAreaView" },
    "../ui/overlay": { OverlayModal: "Modal" },
    "../ui/haptics": { haptic() {} },
    "../ui/motion": { motion: { push: { animationDuration: 210 }, fade: {} }, useReduceMotion: () => reduced },
    "../ui/page-header": { PageHeader: "PageHeader" },
    "../ui/theme": { Icon: "Icon", EmptyState: "EmptyState", CloseButton: "CloseButton", SectionLabel: "SectionLabel", useTheme: () => ({ colors: {}, styles: {} }) },
    "../manage": { ManagementScreen: "ManagementScreen" },
    "../manage/shared": { Group: "Group", Row: "Row" },
  };
  new Function("exports", "require", source)(exports, (name) => {
    assert.ok(name in modules, name);
    return modules[name];
  });
  return exports.SettingsDrawer({ canWrite: true, reasoningLabel: "高", ...props });
}

function find(node, predicate) {
  if (Array.isArray(node)) return node.map((child) => find(child, predicate)).find(Boolean);
  if (!node?.props) return;
  if (predicate(node)) return node;
  return find([node.props.children, node.props.trailing, node.props.sessionSettings], predicate);
}

test("模型设置页提供当前会话的模型和思考强度操作", () => {
  for (const canWrite of [true, false]) {
    const events = [];
    const profile = { profile_id: "work", label: "工作" };
    const tree = renderDrawer({ canWrite, modelsOpen: true, profile, model: "gpt-5",
      onModel: () => events.push("model"), onReasoning: () => events.push("reasoning"),
      onBackToSettings: () => events.push("settings") });
    assert.equal(tree.type, "Modal");
    const hub = find(tree, (node) => node.type === "ManagementScreen");
    assert.equal(hub.props.page, "models");
    assert.equal(hub.props.profile, profile);
    for (const [title, value] of [["会话模型", "gpt-5"], ["思考强度", "高"]]) {
      const row = find(hub.props.sessionSettings, (node) => node.props.title === title);
      assert.equal(title === "会话模型" ? row.props.subtitle : row.props.value, value);
      assert.equal(row.props.disabled, !canWrite);
      if (canWrite) row.props.onPress();
    }
    tree.props.onRequestClose();
    assert.deepEqual(events, canWrite ? ["model", "reasoning", "settings"] : ["settings"]);
  }
});

test("思考请求处理中屏蔽系统返回和遮罩关闭，子页保持同一弹出层", () => {
  let closed = 0;
  for (const busy of [true, false]) {
    const child = { type: "ModelPicker", props: { embedded: true } };
    const tree = renderDrawer({ busy, modelsOpen: true, children: child, onBackFromSelection: () => closed++,
      onClose: () => assert.fail("应先退出选择器") });
    const scrim = find(tree, (node) => node.type === "Pressable" && node.props.accessibilityRole === "button");
    assert.equal(scrim.props.disabled, busy);
    tree.props.onRequestClose();
    scrim.props.onPress();
    assert.equal(find(tree, (node) => node.type === "ModelPicker"), child);
    assert.equal(find(tree, (node) => node.type === "Switch"), undefined);
  }
  assert.equal(closed, 2);
});

test("减少动态效果时关闭右侧滑入动画", () => {
  for (const reduced of [true, false]) {
    const tree = renderDrawer({}, reduced);
    const panel = find(tree, (node) => node.type === "Animated.View" && node.props.style.some((style) => style?.width));
    const style = Object.assign({}, ...panel.props.style);
    assert.equal(style.width, 390);
    assert.equal(Boolean(style.animationName), !reduced);
  }
});

test("设置中心首页只显示导航和应用入口", () => {
  const settingsNavigation = { type: "Navigation", props: { children: "收件箱" } };
  const applicationSettings = { type: "Application", props: { children: "无限会话流" } };
  const tree = renderDrawer({ settingsNavigation, applicationSettings });
  assert.equal(find(tree, (node) => node.type === "PageHeader").props.title, "设置中心");
  assert.equal(find(tree, (node) => node.type === "Navigation"), settingsNavigation);
  assert.equal(find(tree, (node) => node.type === "Application"), applicationSettings);
  assert.ok(find(tree, (node) => node.type === "ScrollView"));
  assert.equal(find(tree, (node) => /模型|思考/.test(node.props.accessibilityLabel ?? "")), undefined);
  assert.equal(find(tree, (node) => node.type === "SafeAreaView").props.accessibilityViewIsModal, true);
});
