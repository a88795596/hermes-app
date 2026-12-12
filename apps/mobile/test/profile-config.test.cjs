const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const test = require("node:test");
const ts = require("typescript");

function transpile(relativePath) {
  return ts.transpileModule(readFileSync(require.resolve(relativePath), "utf8"), {
    compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.CommonJS },
  }).outputText;
}

function loadPure(relativePath, deps = {}) {
  const exports = {};
  new Function("exports", "require", transpile(relativePath))(exports, (name) => {
    if (name in deps) return deps[name];
    throw new Error(`Unexpected dependency in ${relativePath}: ${name}`);
  });
  return exports;
}

const i18n = loadPure("../src/manage/config-i18n.ts");
const draftApi = loadPure("../src/manage/config-draft.ts");

const flush = () => new Promise(setImmediate);

function createUiHarness({ configDoc, envList, callImpl } = {}) {
  const jsx = (type, props) => ({ type, props });
  const feedback = [];
  const alerts = [];
  const writes = [];
  const reloads = { "config.read": 0, "env.list": 0 };
  let backHandler;

  class ApiError extends Error {
    constructor(status, code, message, retryable = false) {
      super(message);
      this.status = status;
      this.code = code;
      this.retryable = retryable;
    }
  }

  // Per-component instance hook store keyed by component function
  const stores = new Map();
  let activeStore;
  let cursor = 0;

  function renderComponent(Component, props) {
    let store = stores.get(Component);
    if (!store) {
      store = { states: [], effects: [] };
      stores.set(Component, store);
    }
    const prevStore = activeStore;
    const prevCursor = cursor;
    activeStore = store;
    cursor = 0;
    try {
      return Component(props);
    } finally {
      activeStore = prevStore;
      cursor = prevCursor;
    }
  }

  function resetComponent(Component) {
    stores.delete(Component);
  }

  const react = {
    useState(initial) {
      const store = activeStore;
      const index = cursor++;
      if (!(index in store.states)) {
        store.states[index] = typeof initial === "function" ? initial() : initial;
      }
      return [
        store.states[index],
        (next) => {
          store.states[index] = typeof next === "function" ? next(store.states[index]) : next;
        },
      ];
    },
    useRef(initial) {
      const store = activeStore;
      const index = cursor++;
      if (!(index in store.states)) store.states[index] = { current: initial };
      return store.states[index];
    },
    useMemo: (factory) => factory(),
    useCallback: (fn) => fn,
    useEffect(effect) {
      effect();
    },
  };

  let busyState = false;
  let actionError;
  let actionMessage;
  let pendingAction;

  const useManagementAction = () => {
    const store = activeStore;
    const index = cursor++;
    if (!(index in store.states)) {
      store.states[index] = {
        get busy() { return busyState; },
        get error() { return actionError; },
        get message() { return actionMessage; },
        run(task) {
          if (busyState) return Promise.resolve();
          busyState = true;
          actionError = undefined;
          actionMessage = undefined;
          pendingAction = Promise.resolve()
            .then(task)
            .then((msg) => { actionMessage = msg ?? undefined; })
            .catch((failure) => {
              feedback.push("error");
              actionError = failure instanceof ApiError ? failure.message : "无法确认操作结果，请先刷新再重试。";
            })
            .finally(() => { busyState = false; });
          return pendingAction;
        },
      };
    }
    return store.states[index];
  };

  const shared = {
    ActionState: "ActionState",
    Confirm: "Confirm",
    DataState: "DataState",
    EditField: "EditField",
    FormHeader: "FormHeader",
    Group: "Group",
    ManagementHeader: "ManagementHeader",
    ManagementLayout: "ManagementLayout",
    Row: "Row",
    Toggle: "Toggle",
    mono: "monospace",
    useManagementContext: () => ({
      label: "工作助手",
      onBack() {},
      onRequestBackChange(handler) { backHandler = handler; },
    }),
    useManagementData: (_call, operation) => ({
      data: operation === "config.read" ? configDoc : operation === "env.list" ? envList : undefined,
      loading: false,
      error: undefined,
      reload: async () => { reloads[operation] = (reloads[operation] ?? 0) + 1; },
    }),
    useManagementAction,
  };

  const cache = new Map();
  function loadModule(path) {
    if (cache.has(path)) return cache.get(path);
    const exports = {};
    cache.set(path, exports);
    new Function("exports", "require", transpile(path))(exports, (name) => {
      if (name === "react") return react;
      if (name === "react/jsx-runtime") return { jsx, jsxs: jsx, Fragment: "Fragment" };
      if (name === "react-native") {
        return {
          Platform: { OS: "ios", select: (o) => o.ios },
          Pressable: "Pressable",
          ScrollView: "ScrollView",
          StyleSheet: { create: (s) => s, hairlineWidth: 1 },
          Switch: "Switch",
          Text: "Text",
          View: "View",
        };
      }
      if (name === "../chat/composer-menu") return { ComposerSheet: "ComposerSheet", PickerRow: "PickerRow" };
      if (name === "../sync/api") return { ApiError };
      if (name === "../ui/alerts") {
        return {
          useAlert: () => ({
            alert: (title, message, buttons, options) => alerts.push({ title, message, buttons, options }),
          }),
        };
      }
      if (name === "../ui/haptics") return { haptic: (kind) => feedback.push(kind) };
      if (name === "../ui/theme") {
        return {
          Action: "Action",
          CloseButton: "CloseButton",
          EmptyState: "EmptyState",
          Field: "Field",
          Icon: "Icon",
          Notice: "Notice",
          SectionLabel: "SectionLabel",
          useTheme: () => ({ colors: { accent: "#86553B", edge: "#DDD", muted: "#735", error: "#A53" }, styles: {} }),
        };
      }
      if (name === "./shared") return shared;
      if (name === "./config-i18n") return i18n;
      if (name === "./config-draft") return draftApi;
      if (name === "./config-env") return loadModule("../src/manage/config-env.tsx");
      if (name === "./config-editor") return loadModule("../src/manage/config-editor.tsx");
      throw new Error(`Unexpected dependency in ${path}: ${name}`);
    });
    return exports;
  }

  const call = async (operation, input) => {
    writes.push([operation, input]);
    if (callImpl) return callImpl(operation, input);
    return { ok: true, revision: "b".repeat(64) };
  };

  return {
    ApiError,
    call,
    writes,
    feedback,
    alerts,
    reloads,
    renderComponent,
    resetComponent,
    loadModule,
    back: () => backHandler?.(),
    settled: async () => { await pendingAction; await flush(); },
    setBusy: (value) => { busyState = value; },
    getActionState: () => ({ busy: busyState, error: actionError, message: actionMessage }),
  };
}

function collectNodes(tree) {
  if (Array.isArray(tree)) return tree.flatMap(collectNodes);
  if (!tree || typeof tree !== "object" || !tree.props) return [];
  const expanded = typeof tree.type === "function" && (tree.type.name === "FieldHeading" || tree.type.name === "EnvRow")
    ? collectNodes(tree.type(tree.props))
    : [];
  return [
    tree,
    ...expanded,
    ...collectNodes(tree.props.header),
    ...collectNodes(tree.props.leading),
    ...collectNodes(tree.props.trailing),
    ...collectNodes(tree.props.children),
  ];
}

function find(tree, predicate) {
  return collectNodes(tree).find(predicate);
}

function findAll(tree, predicate) {
  return collectNodes(tree).filter(predicate);
}

function makeFixtureDoc() {
  return {
    revision: "a".repeat(64),
    schema_source: "hermes",
    sections: [
      {
        id: "logging",
        customized_count: 0,
        nodes: [
          { path: ["logging", "level"], key: "level", kind: "enum", value: "INFO", default_value: "INFO", options: ["DEBUG", "INFO", "WARNING", "ERROR"], explicit: false, customized: false, source: "schema" },
        ],
      },
      {
        id: "extra",
        customized_count: 1,
        nodes: [
          { path: ["my_plugin", "custom_retry_delay"], key: "custom_retry_delay", kind: "integer", value: 5, explicit: true, customized: true, source: "extra" },
        ],
      },
      {
        id: "mcp",
        delegated: "mcp",
        customized_count: 0,
        nodes: [],
      },
      {
        id: "models",
        delegated: "models",
        customized_count: 0,
        nodes: [],
      },
      {
        id: "terminal",
        customized_count: 1,
        nodes: [
          {
            path: ["terminal", "backend"],
            key: "backend",
            kind: "enum",
            value: "docker",
            default_value: "local",
            options: ["local", "docker", "modal", "daytona", "ssh"],
            explicit: true,
            customized: true,
            description: "Select terminal execution backend.",
            source: "schema",
          },
          {
            path: ["terminal", "timeout"],
            key: "timeout",
            kind: "integer",
            value: 300,
            default_value: 180,
            min: 5,
            max: 3600,
            explicit: true,
            customized: true,
            description: "Command timeout in seconds.",
            restart_required: true,
            source: "schema",
          },
          {
            path: ["terminal", "docker_options"],
            key: "docker_options",
            kind: "object",
            explicit: true,
            customized: false,
            source: "schema",
            children: [
              { path: ["terminal", "docker_options", "container_memory"], key: "container_memory", kind: "string", default_value: "4g", explicit: false, customized: false, source: "schema" },
            ],
          },
        ],
      },
      {
        id: "agent",
        customized_count: 0,
        nodes: [
          { path: ["agent", "max_turns"], key: "max_turns", kind: "integer", default_value: 60, explicit: false, customized: false, source: "schema" },
          { path: ["agent", "verbose"], key: "verbose", kind: "boolean", default_value: false, explicit: false, customized: false, source: "schema" },
        ],
      },
      {
        id: "database",
        customized_count: 0,
        nodes: [
          { path: ["database", "journal_mode"], key: "journal_mode", kind: "enum", default_value: "wal", options: ["wal", "delete"], explicit: false, customized: false, source: "schema" },
        ],
      },
      {
        id: "platforms",
        customized_count: 1,
        nodes: [
          {
            path: ["platforms"],
            key: "platforms",
            kind: "map",
            explicit: true,
            customized: true,
            source: "schema",
            children: [
              {
                path: ["platforms", "telegram"],
                key: "telegram",
                kind: "object",
                explicit: true,
                customized: true,
                source: "schema",
                children: [
                  { path: ["platforms", "telegram", "bot_token"], key: "bot_token", kind: "secret", secret_state: "set", explicit: true, customized: true, source: "schema" },
                  { path: ["platforms", "telegram", "webhook_secret"], key: "webhook_secret", kind: "secret", secret_state: "env_ref", env_ref: "${TG_WEBHOOK}", explicit: true, customized: false, source: "schema" },
                  { path: ["platforms", "telegram", "anchor_field"], key: "anchor_field", kind: "string", value: "locked", explicit: true, customized: true, anchor_readonly: true, source: "schema" },
                ],
              },
            ],
          },
        ],
      },
      {
        id: "hooks",
        customized_count: 1,
        nodes: [
          {
            path: ["hooks"],
            key: "hooks",
            kind: "object_list",
            explicit: true,
            customized: true,
            source: "schema",
            item_schema: {
              kind: "object",
              fields: [
                { key: "name", kind: "string", source: "schema" },
                { key: "timeout", kind: "integer", default_value: 15, source: "schema" },
                { key: "token", kind: "secret", source: "schema" },
              ],
            },
            items: [
              [
                { path: ["hooks", 0, "name"], key: "name", kind: "string", value: "drop-me", explicit: true, customized: true, source: "schema" },
                { path: ["hooks", 0, "timeout"], key: "timeout", kind: "integer", value: 5, explicit: true, customized: true, source: "schema" },
              ],
              [
                { path: ["hooks", 1, "name"], key: "name", kind: "string", value: "keep-secret", explicit: true, customized: true, source: "schema" },
                { path: ["hooks", 1, "token"], key: "token", kind: "secret", secret_state: "set", explicit: true, customized: true, source: "schema" },
              ],
              [
                { path: ["hooks", 2, "name"], key: "name", kind: "string", value: "edit-me", explicit: true, customized: true, source: "schema" },
                { path: ["hooks", 2, "timeout"], key: "timeout", kind: "integer", value: 15, explicit: true, customized: false, source: "schema" },
                { path: ["hooks", 2, "token"], key: "token", kind: "secret", secret_state: "set", explicit: true, customized: true, source: "schema" },
              ],
            ],
          },
        ],
      },
    ],
  };
}

// --- Task 5: Pure i18n, search/filter & recursive draft diff tests ---

test("中文化词典按层级排序高频与进阶分组，并兜底格式化未知字段与路径", () => {
  const doc = makeFixtureDoc();
  const grouped = i18n.groupSectionsByTier(doc.sections, false);
  assert.deepEqual(grouped.map((g) => g.tier), ["common", "delegated", "advanced", "extra"]);
  assert.deepEqual(grouped[0].sections.map((s) => s.id), ["agent", "terminal"]);
  assert.deepEqual(grouped[1].sections.map((s) => s.id), ["models", "mcp"]);
  assert.deepEqual(grouped[2].sections.map((s) => s.id), ["logging", "database", "platforms", "hooks"]);
  assert.deepEqual(grouped[3].sections.map((s) => s.id), ["extra"]);

  assert.equal(i18n.fieldTitle({ key: "max_turns", path: ["agent", "max_turns"] }), "最大轮数");
  assert.equal(i18n.fieldTitle({ key: "custom_retry_delay", path: ["my_plugin", "custom_retry_delay"] }), "Custom Retry Delay");
  assert.equal(i18n.optionLabel({ key: "backend", path: ["terminal", "backend"] }, "docker"), "Docker 容器");
  assert.equal(i18n.optionLabel({ key: "mode", path: ["approvals", "mode"] }, "manual"), "手动确认");
  assert.equal(i18n.optionLabel({ key: "journal_mode", path: ["database", "journal_mode"] }, "wal"), "WAL");

  assert.equal(i18n.formatConfigPath(["terminal", "container_memory"]), "terminal.container_memory");
  assert.equal(i18n.formatConfigPath(["quick_commands", "/deploy.prod", "type"]), 'quick_commands["/deploy.prod"].type');
  assert.equal(i18n.formatConfigPath(["plugins", "123", "enabled"]), 'plugins["123"].enabled');
  assert.equal(i18n.formatConfigPath(["hooks", 2, "timeout"]), "hooks[2].timeout");
});

test("搜索同时匹配英文键名、中文名与枚举项，开启已自定义筛选仅保留自定义项", () => {
  const doc = makeFixtureDoc();

  const byKey = i18n.searchConfigNodes(doc.sections, "max_turns", false);
  assert.equal(byKey.length, 1);
  assert.deepEqual(byKey[0].node.path, ["agent", "max_turns"]);

  const byZh = i18n.searchConfigNodes(doc.sections, "最大轮数", false);
  assert.equal(byZh.length, 1);
  assert.deepEqual(byZh[0].node.path, ["agent", "max_turns"]);

  const byOption = i18n.searchConfigNodes(doc.sections, "wal", false);
  assert.ok(byOption.some((hit) => hit.node.path.join(".") === "database.journal_mode"));

  // agent.max_turns is not customized, so onlyCustomized filters it out
  assert.deepEqual(i18n.searchConfigNodes(doc.sections, "max_turns", true), []);

  const customOnlyGroups = i18n.groupSectionsByTier(doc.sections, true);
  assert.deepEqual(
    customOnlyGroups.flatMap((g) => g.sections.map((s) => s.id)),
    ["terminal", "platforms", "hooks", "extra"],
  );
});

test("草稿 diff 绝不发射未触碰密钥，正确处理 set/unset/set_secret/clear_secret 与回退原值", () => {
  const doc = makeFixtureDoc();
  const platforms = doc.sections.find((s) => s.id === "platforms");
  const terminal = doc.sections.find((s) => s.id === "terminal");
  const timeoutNode = terminal.nodes.find((n) => n.key === "timeout");

  let draft = draftApi.createSectionDraft();
  assert.equal(draftApi.hasDraftChanges(draft), false);
  assert.deepEqual(draftApi.buildConfigPatchChanges(platforms, draft), []);

  // Edit timeout then revert back to original value (300) -> no changes
  draft = draftApi.setDraftValue(draft, timeoutNode.path, 240, timeoutNode);
  assert.equal(draftApi.hasDraftChanges(draft), true);
  draft = draftApi.setDraftValue(draft, timeoutNode.path, 300, timeoutNode);
  assert.equal(draftApi.hasDraftChanges(draft), false);

  // Setting explicit field to equal default_value still emits set (does not silently unset)
  draft = draftApi.setDraftValue(draft, timeoutNode.path, 180, timeoutNode);
  assert.deepEqual(draftApi.buildConfigPatchChanges(terminal, draft), [
    { op: "set", path: ["terminal", "timeout"], value: 180 },
  ]);

  // Explicit restore default emits unset
  draft = draftApi.markDraftUnset(draft, timeoutNode.path);
  assert.deepEqual(draftApi.buildConfigPatchChanges(terminal, draft), [
    { op: "unset", path: ["terminal", "timeout"] },
  ]);

  // Secret update / clear / anchor_readonly protection
  let secretDraft = draftApi.createSectionDraft();
  secretDraft = draftApi.setDraftSecret(secretDraft, ["platforms", "telegram", "bot_token"], "new-token");
  secretDraft = draftApi.clearDraftSecret(secretDraft, ["platforms", "telegram", "webhook_secret"]);
  // Attempt to edit anchor_readonly node is filtered out
  const lockedNode = platforms.nodes[0].children[0].children[2];
  secretDraft = draftApi.setDraftValue(secretDraft, lockedNode.path, "hacked", lockedNode);
  assert.deepEqual(draftApi.buildConfigPatchChanges(platforms, secretDraft), [
    { op: "set_secret", path: ["platforms", "telegram", "bot_token"], value: "new-token" },
    { op: "clear_secret", path: ["platforms", "telegram", "webhook_secret"] },
  ]);
});

test("动态字典含点号与纯数字字符串键保留精确 string 路径段，object_list 生成元素级补丁并保留未触碰密钥", () => {
  assert.notEqual(draftApi.pathKey(["plugins", "123"]), draftApi.pathKey(["plugins", 123]));

  const mapSection = {
    id: "quick_commands",
    customized_count: 0,
    nodes: [
      { path: ["quick_commands"], key: "quick_commands", kind: "map", explicit: false, customized: false, source: "schema", children: [] },
      { path: ["plugins"], key: "plugins", kind: "map", explicit: false, customized: false, source: "schema", children: [] },
    ],
  };

  let mapDraft = draftApi.createSectionDraft();
  const deployNode = {
    path: ["quick_commands", "/deploy.prod"],
    key: "/deploy.prod",
    kind: "object",
    explicit: true,
    customized: true,
    source: "schema",
    children: [
      { path: ["quick_commands", "/deploy.prod", "type"], key: "type", kind: "string", explicit: false, customized: false, source: "schema" },
    ],
  };
  mapDraft = draftApi.addDraftMapEntry(mapDraft, ["quick_commands"], "/deploy.prod", deployNode);
  mapDraft = draftApi.setDraftValue(mapDraft, ["quick_commands", "/deploy.prod", "type"], "shell", deployNode.children[0]);

  const numericKeyNode = {
    path: ["plugins", "123"],
    key: "123",
    kind: "boolean",
    value: true,
    explicit: true,
    customized: true,
    source: "extra",
  };
  mapDraft = draftApi.addDraftMapEntry(mapDraft, ["plugins"], "123", numericKeyNode);

  const mapOps = draftApi.buildConfigPatchChanges(mapSection, mapDraft);
  assert.deepEqual(mapOps, [
    { op: "set", path: ["quick_commands", "/deploy.prod", "type"], value: "shell" },
    { op: "set", path: ["plugins", "123"], value: true },
  ]);
  assert.equal(typeof mapOps[0].path[1], "string");
  assert.equal(typeof mapOps[1].path[1], "string");

  // object_list: edit item[2].timeout, remove item[0], append new item, keep untouched secrets on item[1] & item[2]
  const doc = makeFixtureDoc();
  const hooks = doc.sections.find((s) => s.id === "hooks");
  const item2Timeout = hooks.nodes[0].items[2][1];

  let listDraft = draftApi.createSectionDraft();
  listDraft = draftApi.setDraftValue(listDraft, ["hooks", 2, "timeout"], 30, item2Timeout);
  listDraft = draftApi.removeDraftListItem(listDraft, ["hooks"], 0, true);
  listDraft = draftApi.appendDraftListItem(listDraft, ["hooks"], { name: "new", timeout: 10 });

  assert.deepEqual(draftApi.buildConfigPatchChanges(hooks, listDraft), [
    { op: "set", path: ["hooks", 2, "timeout"], value: 30 },
    { op: "list_remove", path: ["hooks"], index: 0 },
    { op: "list_append", path: ["hooks"], value: { name: "new", timeout: 10 } },
  ]);
});

// --- Task 6: UI interaction tests ---

test("配置文件主页展示分区、筛选、搜索定位及专属页跳转，且主列表无冗长二级描述", () => {
  const doc = makeFixtureDoc();
  const envList = {
    entries: [
      { key: "TG_WEBHOOK", category: "telegram", configured: true, referenced_in_config: true },
      { key: "MY_CUSTOM", category: "custom", configured: false, referenced_in_config: false },
    ],
  };
  const h = createUiHarness({ configDoc: doc, envList });
  const { ProfileConfig } = h.loadModule("../src/manage/config.tsx");
  const { ConfigSectionEditor } = h.loadModule("../src/manage/config-editor.tsx");
  const openedPages = [];
  const profileSelector = { type: "ProfileSelector", props: {} };
  const props = {
    call: h.call,
    profileSelector,
    onOpenPage: (page, options) => openedPages.push([page, options]),
  };

  const render = () => h.renderComponent(ProfileConfig, props);
  const tree = render();
  assert.ok(find(tree, (n) => n === profileSelector));
  assert.deepEqual(
    findAll(tree, (n) => n.type === "SectionLabel").map((n) => n.props.children),
    ["常用配置", "专属管理", "凭据与进阶", "其他配置"],
  );
  // Section rows on overview must not render verbose secondary subtitles
  const overviewRows = findAll(tree, (n) => n.type === "Row");
  for (const row of overviewRows) {
    assert.equal(row.props.subtitle, undefined, `Section row ${row.props.title} must not have secondary subtitle`);
  }

  // Delegated jumps
  find(tree, (n) => n.type === "Row" && n.props.title === "模型与辅助模型").props.onPress();
  find(tree, (n) => n.type === "Row" && n.props.title === "MCP 服务器").props.onPress();
  assert.deepEqual(openedPages, [["models", undefined], ["mcp", undefined]]);

  // Filter pill "已自定义 (4)"
  const customPill = find(tree, (n) => n.type === "Action" && n.props.title === "已自定义 (4)");
  assert.ok(customPill);
  customPill.props.onPress();
  const filtered = render();
  assert.equal(find(filtered, (n) => n.type === "Row" && n.props.title === "智能体"), undefined);
  assert.ok(find(filtered, (n) => n.type === "Row" && n.props.title === "终端与沙箱"));

  // Switch back to 全部 and search "max_turns"
  find(filtered, (n) => n.type === "Action" && n.props.title === "全部").props.onPress();
  find(render(), (n) => n.type === "Field" && n.props.accessibilityLabel === "搜索配置项或键名").props.onChangeText("max_turns");
  const searched = render();
  const hitRow = find(searched, (n) => n.type === "Row" && n.props.title === "最大轮数");
  assert.ok(hitRow);
  hitRow.props.onPress();
  const editorNode = render();
  assert.equal(editorNode.type, ConfigSectionEditor);
  assert.equal(editorNode.props.section.id, "agent");
  assert.deepEqual(editorNode.props.initialPath, ["agent", "max_turns"]);
});

test("分组编辑器支持 ⓘ 详情与恢复默认、未保存返回确认、增量保存重启提示与 409 冲突刷新", async () => {
  const doc = makeFixtureDoc();
  const terminal = doc.sections.find((s) => s.id === "terminal");
  let nextPatchBehavior = "ok";
  let backCalled = 0;
  let conflictRefreshed = 0;
  const savedResults = [];

  const h = createUiHarness({
    configDoc: doc,
    callImpl: async (op, input) => {
      if (op === "config.patch") {
        if (nextPatchBehavior === "409") {
          throw new h.ApiError(409, "CONFLICT", "主机上的配置文件已更新，请刷新后再保存。");
        }
        return { ok: true, revision: "c".repeat(64), restart_required: true };
      }
      return { ok: true };
    },
  });
  const { ConfigSectionEditor } = h.loadModule("../src/manage/config-editor.tsx");
  const props = {
    call: h.call,
    revision: doc.revision,
    section: terminal,
    onBack: () => { backCalled += 1; },
    onSaved: async (res) => { savedResults.push(res); },
    onConflict: async () => { conflictRefreshed += 1; },
  };
  const render = () => h.renderComponent(ConfigSectionEditor, props);

  // Initially save disabled
  let tree = render();
  assert.equal(tree.props.header.props.disabled, true);

  // Edit numeric timeout field to 240
  find(tree, (n) => n.type === "Field" && n.props.accessibilityLabel === "命令超时（秒）").props.onChangeText("240");
  tree = render();
  assert.equal(tree.props.header.props.disabled, false);

  // Open ⓘ detail sheet on backend (2nd info button is timeout, 1st is backend)
  const infoButtons = findAll(tree, (n) => n.props.accessibilityLabel === "查看字段详情");
  infoButtons[1].props.onPress();
  tree = render();
  const sheet = find(tree, (n) => n.type === "ComposerSheet");
  assert.ok(sheet);
  assert.ok(find(sheet, (n) => n.type === "Text" && n.props.children === "terminal.timeout"));
  assert.ok(find(sheet, (n) => n.type === "Text" && n.props.children === "180"));
  assert.ok(find(sheet, (n) => n.type === "Text" && n.props.children === "Command timeout in seconds."));
  const restoreBtn = find(sheet, (n) => n.type === "Action" && n.props.title === "恢复默认");
  assert.ok(restoreBtn);
  restoreBtn.props.onPress();
  tree = render();
  assert.equal(find(tree, (n) => n.type === "ComposerSheet"), undefined);

  // Unsaved cancel & Android hardware back prompt confirmation without exiting
  tree.props.header.props.onCancel();
  assert.equal(backCalled, 0);
  assert.equal(h.alerts.length, 1);
  assert.equal(h.alerts[0].title, "放弃未保存的更改？");

  h.back();
  assert.equal(backCalled, 0);
  assert.equal(h.alerts.length, 2);

  // Busy blocks back & double submit
  h.setBusy(true);
  render();
  h.back();
  assert.equal(h.alerts.length, 2);
  h.setBusy(false);

  // 409 conflict displays one-tap refresh button
  nextPatchBehavior = "409";
  render().props.header.props.onSave();
  await h.settled();
  tree = render();
  const refreshBtn = find(tree, (n) => n.type === "Action" && n.props.title === "刷新配置");
  assert.ok(refreshBtn);
  assert.equal(h.getActionState().error, "主机上的配置文件已更新，请刷新后再保存。");
  refreshBtn.props.onPress();
  await h.settled();
  assert.equal(conflictRefreshed, 1);

  // Re-edit and save successfully -> sends minimal patch + haptic success + restart notice
  find(render(), (n) => n.type === "Field" && n.props.accessibilityLabel === "命令超时（秒）").props.onChangeText("240");
  nextPatchBehavior = "ok";
  render().props.header.props.onSave();
  await h.settled();
  assert.deepEqual(h.writes.at(-1), [
    "config.patch",
    { revision: doc.revision, changes: [{ op: "set", path: ["terminal", "timeout"], value: 240 }] },
  ]);
  assert.equal(h.feedback.at(-1), "success");
  assert.equal(h.getActionState().message, "配置已保存，重启相应的 Hermes 进程后生效。");
  assert.equal(savedResults.length, 1);
  assert.equal(savedResults[0].restart_required, true);
});

test("分组编辑器支持深层递归子页保留草稿、secret 脱敏只写与锚点只读保护", async () => {
  const doc = makeFixtureDoc();
  const platforms = doc.sections.find((s) => s.id === "platforms");
  const h = createUiHarness({ configDoc: doc });
  const { ConfigSectionEditor } = h.loadModule("../src/manage/config-editor.tsx");
  const props = {
    call: h.call,
    revision: doc.revision,
    section: platforms,
    onBack() {},
    onSaved: async () => {},
    onConflict: async () => {},
  };
  const render = () => h.renderComponent(ConfigSectionEditor, props);

  // Drill into platforms -> telegram
  find(render(), (n) => n.type === "Row" && n.props.title.startsWith("Telegram")).props.onPress();
  let sub = render();
  assert.equal(sub.props.header.props.title, "Telegram");
  // Secret states displayed safely, env_ref preserved
  assert.ok(find(sub, (n) => n.type === "Text" && n.props.children === "已设置"));
  assert.ok(find(sub, (n) => n.type === "Text" && n.props.children === "${TG_WEBHOOK}"));
  // Anchor readonly field is disabled
  const lockedField = find(sub, (n) => n.type === "Field" && n.props.value === "locked");
  assert.equal(lockedField.props.editable, false);

  // Reveal secret password input and set new token
  const setButtons = findAll(sub, (n) => n.type === "Action" && n.props.title === "设置新值");
  setButtons[0].props.onPress();
  sub = render();
  const secretInput = find(sub, (n) => n.type === "Field" && n.props.secureTextEntry === true);
  assert.ok(secretInput);
  secretInput.props.onChangeText("brand-new-secret");

  // Go back to top-level section preserving draft, then save once
  h.back();
  const top = render();
  assert.equal(top.props.header.type, "FormHeader");
  assert.equal(top.props.header.props.disabled, false);
  top.props.header.props.onSave();
  await h.settled();

  assert.deepEqual(h.writes, [[
    "config.patch",
    {
      revision: doc.revision,
      changes: [{ op: "set_secret", path: ["platforms", "telegram", "bot_token"], value: "brand-new-secret" }],
    },
  ]]);
});

test("环境变量页按分类展示、支持服务商密钥跳转、校验新建键名并只写保存与移除", async () => {
  const envList = {
    entries: [
      { key: "TG_WEBHOOK", category: "telegram", configured: true, referenced_in_config: true },
      { key: "BRAVE_API_KEY", category: "search", configured: false, referenced_in_config: false },
      { key: "MY_TOKEN", category: "custom", configured: true, referenced_in_config: false },
    ],
  };
  const h = createUiHarness({ envList });
  const { ProfileEnvScreen } = h.loadModule("../src/manage/config-env.tsx");
  let providerKeysOpened = 0;
  const props = {
    call: h.call,
    onBack() {},
    onOpenProviderKeys: () => { providerKeysOpened += 1; },
  };
  const render = () => h.renderComponent(ProfileEnvScreen, props);

  let tree = render();
  assert.deepEqual(
    findAll(tree, (n) => n.type === "SectionLabel").map((n) => n.props.children),
    ["配置已引用", "工具与平台", "自定义"],
  );
  // Jump to provider keys
  find(tree, (n) => n.type === "Row" && n.props.title === "服务商 API 密钥").props.onPress();
  assert.equal(providerKeysOpened, 1);

  // Create new variable with key validation + secureTextEntry
  find(tree, (n) => n.type === "Action" && n.props.title === "新建变量").props.onPress();
  tree = render();
  find(tree, (n) => n.type === "EditField" && n.props.label === "变量名").props.onChangeText("invalid-key");
  tree = render();
  assert.ok(find(tree, (n) => n.type === "Notice"));
  assert.equal(tree.props.header.props.disabled, true);

  find(tree, (n) => n.type === "EditField" && n.props.label === "变量名").props.onChangeText("MY_NEW_VAR");
  const valField = find(render(), (n) => n.type === "EditField" && n.props.label === "变量值");
  assert.equal(valField.props.secureTextEntry, true);
  valField.props.onChangeText("top-secret-val");
  render().props.header.props.onSave();
  await h.settled();
  assert.deepEqual(h.writes.at(-1), ["env.set", { key: "MY_NEW_VAR", value: "top-secret-val" }]);

  // Click existing configured variable MY_TOKEN -> overwrite or remove via Confirm
  tree = render();
  const envRow = find(tree, (n) => n.props.entry?.key === "MY_TOKEN");
  assert.ok(envRow);
  envRow.props.onPress();
  tree = render();
  const editField = find(tree, (n) => n.type === "EditField" && n.props.label === "设置新值");
  assert.equal(editField.props.secureTextEntry, true);
  const confirm = find(tree, (n) => n.type === "Confirm" && n.props.title === "移除变量");
  assert.ok(confirm);
  confirm.props.onConfirm();
  await h.settled();
  assert.deepEqual(h.writes.at(-1), ["env.remove", { key: "MY_TOKEN" }]);
});

test("配置主页进入环境变量页后可直达模型 API 密钥视图，Models 支持 initialView=keys", () => {
  const doc = makeFixtureDoc();
  const envList = { entries: [{ key: "MY_TOKEN", category: "custom", configured: true, referenced_in_config: false }] };
  const h = createUiHarness({ configDoc: doc, envList });
  const { ProfileConfig } = h.loadModule("../src/manage/config.tsx");
  const { ProfileEnvScreen } = h.loadModule("../src/manage/config-env.tsx");
  const opened = [];
  const props = { call: h.call, onOpenPage: (page, options) => opened.push([page, options]) };
  const render = () => h.renderComponent(ProfileConfig, props);

  find(render(), (n) => n.type === "Row" && n.props.title === "环境变量").props.onPress();
  const envNode = render();
  assert.equal(envNode.type, ProfileEnvScreen);
  const envTree = h.renderComponent(ProfileEnvScreen, envNode.props);
  find(envTree, (n) => n.type === "Row" && n.props.title === "服务商 API 密钥").props.onPress();
  assert.deepEqual(opened, [["models", { view: "keys" }]]);

  // Verify Models opens ModelKeys directly when initialView === "keys"
  const state = new Map();
  let currentComponent;
  let idx = 0;
  const jsx = (type, p) => ({ type, props: p });
  const modelExports = {};
  new Function("exports", "require", transpile("../src/manage/models.tsx"))(modelExports, (name) => {
    if (name === "react") {
      return {
        useEffect() {},
        useState(initial) {
          const slots = state.get(currentComponent);
          const slot = idx++;
          if (!(slot in slots)) slots[slot] = typeof initial === "function" ? initial() : initial;
          return [slots[slot], (next) => { slots[slot] = next; }];
        },
      };
    }
    if (name === "react/jsx-runtime") return { jsx, jsxs: jsx };
    if (name === "react-native") return { Text: "Text", View: "View", KeyboardAvoidingView: "KeyboardAvoidingView", Keyboard: { dismiss() {} }, Platform: { OS: "ios" }, StyleSheet: { create: (s) => s } };
    if (name === "react-native-safe-area-context") return { SafeAreaView: "SafeAreaView" };
    if (name === "../ui/overlay") return { OverlayModal: "OverlayModal" };
    if (name === "../ui/haptics") return { haptic() {} };
    if (name === "../ui/motion") return { useReduceMotion: () => true };
    if (name === "../ui/page-header") return { PageHeader: "PageHeader" };
    if (name === "../ui/theme") return { Action: "Action", CloseButton: "CloseButton", Field: "Field", Icon: "Icon", useTheme: () => ({ colors: {}, styles: {} }) };
    if (name === "./shared") {
      return {
        ActionState: "ActionState", Confirm: "Confirm", DataState: "DataState", EditField: "EditField",
        FormHeader: "FormHeader", Group: "Group", ManagementHeader: "ManagementHeader", ManagementLayout: "ManagementLayout", Row: "Row",
        mono: "monospace",
        useManagementContext: () => ({ label: "工作助手" }),
        useManagementData: (_c, op) => ({
          data: op === "model.keys" ? [{ key: "OPENAI_API_KEY", provider: "openai", label: "OpenAI", configured: true }] : { main: { provider: "openai", model: "gpt-5" }, tasks: [] },
          loading: false, reload: async () => {},
        }),
        useManagementAction: () => ({ busy: false, run: () => {} }),
      };
    }
    throw new Error(`Unexpected dep in models.tsx: ${name}`);
  });
  const renderModel = (node) => {
    currentComponent = node.type;
    idx = 0;
    if (!state.has(currentComponent)) state.set(currentComponent, []);
    return currentComponent(node.props);
  };
  const keysScreen = renderModel(renderModel(jsx(modelExports.Models, { call: h.call, initialView: "keys" })));
  assert.equal(keysScreen.props.header.props.title, "API 密钥");
});

test("分组编辑器交互式编辑 object_list 与 map 动态键并在顶层一次提交", async () => {
  const doc = makeFixtureDoc();
  const hooks = doc.sections.find((s) => s.id === "hooks");
  const h = createUiHarness({ configDoc: doc });
  const { ConfigSectionEditor } = h.loadModule("../src/manage/config-editor.tsx");
  const props = {
    call: h.call,
    revision: doc.revision,
    section: hooks,
    onBack() {},
    onSaved: async () => {},
    onConflict: async () => {},
  };
  const render = () => h.renderComponent(ConfigSectionEditor, props);

  // Drill into original item 0 ("drop-me") and delete via Confirm
  find(render(), (n) => n.type === "Row" && n.props.title === "drop-me").props.onPress();
  find(render(), (n) => n.type === "Confirm" && n.props.title === "删除此项").props.onConfirm();

  // Drill into original item 2 ("edit-me"), edit timeout to 30, return to top
  find(render(), (n) => n.type === "Row" && n.props.title === "edit-me").props.onPress();
  find(render(), (n) => n.type === "Field" && n.props.accessibilityLabel === "超时时间").props.onChangeText("30");
  h.back();

  // Add new object_list item, set its name, return to top, and save once
  find(render(), (n) => n.type === "Action" && n.props.title === "添加项目").props.onPress();
  find(render(), (n) => n.type === "Field" && n.props.accessibilityLabel === "名称").props.onChangeText("fresh-hook");
  h.back();

  render().props.header.props.onSave();
  await h.settled();

  assert.deepEqual(h.writes, [[
    "config.patch",
    {
      revision: doc.revision,
      changes: [
        { op: "set", path: ["hooks", 2, "timeout"], value: 30 },
        { op: "list_remove", path: ["hooks"], index: 0 },
        { op: "list_append", path: ["hooks"], value: { timeout: 15, name: "fresh-hook" } },
      ],
    },
  ]]);
});

test("工作区接入配置文件路由、配置档案快捷跳转与 Android 返回接管", () => {
  const jsx = (type, props) => ({ type, props });
  const workspaceSource = transpile("../src/workspace-screen.tsx");
  const ManagementScreen = Symbol("ManagementScreen");

  function mountWorkspace({ params = {}, stack, androidBack } = {}) {
    const routes = [];
    const values = [];
    const focusEffects = [];
    let cursor = 0;
    const context = {
      section: "settings",
      profileId: "default",
      setSection(v) { context.section = v; },
      setProfileId(v) { context.profileId = v; },
      setError() {},
      workspace: {
        profiles: [{ profile_id: "default", label: "默认" }, { profile_id: "work", label: "工作" }],
        topics: [], pending: [], draftItems: {}, unreadInboxIds: new Set(), ready: true, network: "online",
      },
    };
    const exported = {};
    new Function("exports", "require", workspaceSource)(exported, (name) => {
      switch (name) {
        case "react/jsx-runtime": return { jsx, jsxs: jsx, Fragment: "Fragment" };
        case "react": return {
          useCallback: (cb) => cb,
          useRef(init) { const i = cursor++; return values[i] ??= { current: init }; },
          useState(init) { const i = cursor++; if (!(i in values)) values[i] = init; return [values[i], (v) => { values[i] = v; }]; },
        };
        case "react-native": return {
          Keyboard: { dismiss() {} },
          Platform: { OS: androidBack ? "android" : "ios", select: (o) => o.ios },
          BackHandler: { addEventListener: androidBack },
          StyleSheet: { create: (s) => s, hairlineWidth: 1 },
          Pressable: "Pressable", Text: "Text", View: "View", ScrollView: "ScrollView", RefreshControl: "RefreshControl",
        };
        case "expo-router": return {
          useRouter: () => ({
            canDismiss: () => false,
            back: () => routes.push("back"),
            push: (r) => routes.push(["push", r]),
            replace: (r) => routes.push(["replace", r]),
          }),
          useLocalSearchParams: () => params,
          useNavigation: () => ({ getState: () => stack }),
          useFocusEffect: (eff) => focusEffects.push(eff),
        };
        case "react-native-reanimated": return { default: { View: "Animated.View" } };
        case "react-native-safe-area-context": return { SafeAreaView: "SafeAreaView" };
        case "expo-crypto": return { randomUUID: () => "id" };
        case "@hermes-mobile/protocol": return { DEFAULT_TOPIC_TITLE: "新会话", topicTitlePreview: String };
        case "./ui/alerts": return { useAlert: () => ({ alert() {} }) };
        case "./ui/theme": return { useTheme: () => ({ colors: {}, styles: {} }), Icon: "Icon", Action: "Action", EmptyState: "EmptyState", Notice: "Notice", SectionLabel: "SectionLabel", Card: "Card", CloseButton: "CloseButton" };
        case "./ui/page-header": return { PageHeader: "PageHeader" };
        case "./ui/motion": return { useReduceMotion: () => true, motion: {} };
        case "./ui/haptics": return { haptic() {} };
        case "./ui/text": return { profileLabel: (p) => typeof p === "string" ? p : p.label, formatDateTime: String };
        case "./profiles/selection": return { selectProfile: (list, id) => list.find((p) => p.profile_id === id) ?? list[0], adjacentProfile: () => undefined };
        case "./profiles/avatar": return { ProfileAvatar: "ProfileAvatar" };
        case "./profiles/settings": return { ProfileSettings: "ProfileSettings" };
        case "./profiles/pager": return { ProfilePager: "ProfilePager" };
        case "./workspace-context": return { useWorkspaceContext: () => context };
        case "./chat/composer-menu": return { ComposerSheet: "ComposerSheet", PickerRow: "PickerRow" };
        case "./chat/topic-list": return { TopicList: "TopicList" };
        case "./chat/topic-rows": return { firstPendingByTopic: () => new Map(), topicRows: () => [] };
        case "./directory-pages": return { ArchivePage: "ArchivePage", InboxPage: "InboxPage", SearchPage: "SearchPage" };
        case "./connection-details": return { CacheSettings: "CacheSettings", HealthDetails: "HealthDetails" };
        case "./chat/assistant-stream-border": return { AssistantStreamBorder: "AssistantStreamBorder" };
        case "./chat/conversation": return {};
        case "./inbox/inbox": return {};
        case "./updates": return { currentUpdate: {} };
        case "./notifications": return {};
        case "./manage/shared": return { Group: "Group", Row: "Row", Toggle: "Toggle" };
        case "./manage/agent-version": return { AgentVersionSection: "AgentVersionSection" };
        case "./manage": return { ManagementScreen, ManagementMenu: "ManagementMenu", ManagementProfileSelector: "ManagementProfileSelector" };
        default: throw new Error(`Unexpected dep in workspace-screen.tsx: ${name}`);
      }
    });
    const inner = exported.default().props.children;
    const screen = inner.type(inner.props);
    return { screen, context, routes, focusEffects };
  }

  // 1. ProfileSettings shortcut switches profileId and pushes config
  const profilesView = mountWorkspace({ params: { page: "profiles" } });
  find(profilesView.screen, (n) => n.type === "ProfileSettings").props.onOpenConfig("work");
  assert.equal(profilesView.context.profileId, "work");
  assert.deepEqual(profilesView.routes, [["push", { pathname: "/[page]", params: { page: "config" } }]]);

  // 2. config page passes profileSelector, onOpenPage(models, { view: "keys" }), returns to profiles on back, and hooks Android hardware back
  let hardwareBack;
  const backEvents = [];
  const configView = mountWorkspace({
    params: { page: "config" },
    stack: { index: 1, routes: [{ name: "[page]", params: { page: "profiles" } }, { name: "[page]", params: { page: "config" } }] },
    androidBack: (_, handler) => { hardwareBack = handler; return { remove() {} }; },
  });
  configView.focusEffects.forEach((e) => e());
  const screenNode = find(configView.screen, (n) => n.type === ManagementScreen);
  assert.ok(screenNode.props.profileSelector);
  screenNode.props.onOpenPage("models", { view: "keys" });
  assert.deepEqual(configView.routes, [["push", { pathname: "/[page]", params: { page: "models", view: "keys" } }]]);

  screenNode.props.onRequestBackChange(() => backEvents.push("editor-back"));
  assert.equal(hardwareBack(), true);
  assert.deepEqual(backEvents, ["editor-back"]);
  screenNode.props.onRequestBackChange(undefined);
  assert.equal(hardwareBack(), true);
  assert.equal(configView.routes.at(-1), "back");

  // 3. models?view=keys passes initialView="keys"
  const keysView = mountWorkspace({ params: { page: "models", view: "keys" } });
  assert.equal(find(keysView.screen, (n) => n.type === ManagementScreen).props.initialView, "keys");

  // 4. Back from delegated models / models?view=keys opened from config returns to config (does not dismissAll)
  let modelHardwareBack;
  const delegatedModels = mountWorkspace({
    params: { page: "models", view: "keys" },
    stack: { index: 1, routes: [{ name: "[page]", params: { page: "config" } }, { name: "[page]", params: { page: "models", view: "keys" } }] },
    androidBack: (_, handler) => { modelHardwareBack = handler; return { remove() {} }; },
  });
  delegatedModels.focusEffects.forEach((e) => e());
  find(delegatedModels.screen, (n) => n.type === ManagementScreen).props.onBack();
  assert.deepEqual(delegatedModels.routes, ["back"]);
  assert.equal(modelHardwareBack(), true);
  assert.deepEqual(delegatedModels.routes, ["back", "back"]);
});

test("新增 object_list 元素的密钥字段保留输入、脱敏展示并可清除和提交", async () => {
  const doc = makeFixtureDoc();
  const hooks = doc.sections.find((s) => s.id === "hooks");
  const h = createUiHarness({ configDoc: doc });
  const { ConfigSectionEditor } = h.loadModule("../src/manage/config-editor.tsx");
  const props = {
    call: h.call,
    revision: doc.revision,
    section: hooks,
    onBack() {},
    onSaved: async () => {},
    onConflict: async () => {},
  };
  const render = () => h.renderComponent(ConfigSectionEditor, props);

  // Append a new hook item and open its secret input
  find(render(), (n) => n.type === "Action" && n.props.title === "添加项目").props.onPress();
  find(render(), (n) => n.type === "Action" && n.props.title === "设置新值").props.onPress();
  const secretField = () => find(render(), (n) => n.type === "Field" && n.props.secureTextEntry === true);
  assert.ok(secretField());

  // Typing plaintext retains value in secureTextEntry, shows "已输入新值" (never plaintext in Text), and exposes 清除
  secretField().props.onChangeText("super-secret-hook-token");
  let sub = render();
  assert.equal(secretField().props.value, "super-secret-hook-token");
  assert.ok(find(sub, (n) => n.type === "Text" && n.props.children === "已输入新值"));
  assert.equal(find(sub, (n) => n.type === "Text" && n.props.children === "super-secret-hook-token"), undefined);
  const clearBtn = find(sub, (n) => n.type === "Action" && n.props.title === "清除");
  assert.ok(clearBtn);

  // Typing ${ENV_VAR} shows env_ref verbatim, then clearing removes it
  secretField().props.onChangeText("${HOOK_TOKEN}");
  assert.ok(find(render(), (n) => n.type === "Text" && n.props.children === "${HOOK_TOKEN}"));
  clearBtn.props.onPress();
  assert.ok(find(render(), (n) => n.type === "Text" && n.props.children === "未设置"));

  // Re-enter secret, return to top, and save -> list_append carries the new secret
  find(render(), (n) => n.type === "Action" && n.props.title === "设置新值").props.onPress();
  secretField().props.onChangeText("final-secret");
  h.back();
  render().props.header.props.onSave();
  await h.settled();

  assert.deepEqual(h.writes, [[
    "config.patch",
    {
      revision: doc.revision,
      changes: [{ op: "list_append", path: ["hooks"], value: { timeout: 15, token: "final-secret" } }],
    },
  ]]);
});

test("向动态字典添加无 schema 对象条目后可继续添加子字段并提交，且删除含校验错误的条目可恢复保存", async () => {
  const mapSection = {
    id: "quick_commands",
    customized_count: 0,
    nodes: [
      {
        path: ["quick_commands"],
        key: "quick_commands",
        kind: "map",
        item_schema: { kind: "object" },
        explicit: false,
        customized: false,
        source: "schema",
        children: [
          {
            path: ["quick_commands", "/existing"],
            key: "/existing",
            kind: "object",
            explicit: true,
            customized: true,
            source: "schema",
            children: [
              { path: ["quick_commands", "/existing", "timeout"], key: "timeout", kind: "integer", value: 10, explicit: true, customized: true, source: "schema" },
            ],
          },
        ],
      },
    ],
  };

  const h = createUiHarness({});
  const { ConfigSectionEditor } = h.loadModule("../src/manage/config-editor.tsx");
  const props = {
    call: h.call,
    revision: "a".repeat(64),
    section: mapSection,
    onBack() {},
    onSaved: async () => {},
    onConflict: async () => {},
  };
  const render = () => h.renderComponent(ConfigSectionEditor, props);

  // 1. Trigger a numeric validation error inside /existing, then delete /existing -> error cleared & Save enabled
  find(render(), (n) => n.type === "Row" && n.props.title.startsWith("/existing")).props.onPress();
  find(render(), (n) => n.type === "Field" && n.props.accessibilityLabel === "超时时间").props.onChangeText("not-a-number");
  h.back();
  assert.equal(render().props.header.props.disabled, true);
  find(render(), (n) => n.type === "Row" && n.props.title.startsWith("/existing")).props.onPress();
  find(render(), (n) => n.type === "Confirm" && n.props.title === "删除条目").props.onConfirm();
  assert.equal(render().props.header.props.disabled, false);

  // 2. Click 添加条目 on schemaless { kind: "object" } map -> value-type picker is shown, choose 对象, add /deploy.prod
  find(render(), (n) => n.type === "Action" && n.props.title === "添加条目").props.onPress();
  let sheet = find(render(), (n) => n.type === "ComposerSheet");
  assert.ok(find(sheet, (n) => n.type === "Action" && n.props.title === "对象"));
  find(sheet, (n) => n.type === "EditField" && n.props.label === "键名").props.onChangeText("/deploy.prod");
  find(sheet, (n) => n.type === "Action" && n.props.title === "对象").props.onPress();
  find(render(), (n) => n.type === "Action" && n.props.title === "添加").props.onPress();

  // Inside /deploy.prod: must show 添加条目 (not dead-end 暂无子字段), add child key "enabled" (开关) and toggle to true
  let nested = render();
  assert.equal(find(nested, (n) => n.type === "EmptyState" && n.props.title === "暂无子字段"), undefined);
  find(nested, (n) => n.type === "Action" && n.props.title === "添加条目").props.onPress();
  sheet = find(render(), (n) => n.type === "ComposerSheet");
  find(sheet, (n) => n.type === "EditField" && n.props.label === "键名").props.onChangeText("enabled");
  find(sheet, (n) => n.type === "Action" && n.props.title === "开关").props.onPress();
  find(render(), (n) => n.type === "Action" && n.props.title === "添加").props.onPress();

  find(render(), (n) => n.type === "Switch").props.onValueChange(true);
  // Pop child -> pop /deploy.prod -> top-level save
  h.back();
  h.back();
  render().props.header.props.onSave();
  await h.settled();

  assert.deepEqual(h.writes, [[
    "config.patch",
    {
      revision: "a".repeat(64),
      changes: [
        { op: "set", path: ["quick_commands", "/deploy.prod", "enabled"], value: true },
        { op: "unset", path: ["quick_commands", "/existing"] },
      ],
    },
  ]]);
});

test("删除含校验错误的新增 object_list 条目会清理错误并保持兄弟条目索引对齐", () => {
  const doc = makeFixtureDoc();
  const hooks = doc.sections.find((s) => s.id === "hooks");
  const h = createUiHarness({ configDoc: doc });
  const { ConfigSectionEditor } = h.loadModule("../src/manage/config-editor.tsx");
  const props = {
    call: h.call,
    revision: doc.revision,
    section: hooks,
    onBack() {},
    onSaved: async () => {},
    onConflict: async () => {},
  };
  const render = () => h.renderComponent(ConfigSectionEditor, props);

  // Add appended item 0 with invalid timeout, return to top -> Save disabled
  find(render(), (n) => n.type === "Action" && n.props.title === "添加项目").props.onPress();
  find(render(), (n) => n.type === "Field" && n.props.accessibilityLabel === "超时时间").props.onChangeText("oops");
  h.back();
  assert.equal(render().props.header.props.disabled, true);

  // Add appended item 1 with valid name, return to top -> Save still disabled because item 0 is invalid
  find(render(), (n) => n.type === "Action" && n.props.title === "添加项目").props.onPress();
  find(render(), (n) => n.type === "Field" && n.props.accessibilityLabel === "名称").props.onChangeText("second-valid");
  h.back();
  assert.equal(render().props.header.props.disabled, true);

  // Delete appended item 0 -> stale error purged, Save becomes enabled
  find(render(), (n) => n.type === "Row" && n.props.title === "第 4 项").props.onPress();
  find(render(), (n) => n.type === "Confirm" && n.props.title === "删除此项").props.onConfirm();
  assert.equal(render().props.header.props.disabled, false);
});

test("祖先容器标记恢复默认后，再修改子节点或新增条目会自动清除祖先 unset", () => {
  const doc = makeFixtureDoc();
  const terminal = doc.sections.find((s) => s.id === "terminal");
  const memNode = terminal.nodes.find((n) => n.key === "docker_options").children[0];

  let d1 = draftApi.createSectionDraft();
  d1 = draftApi.markDraftUnset(d1, ["terminal", "docker_options"]);
  d1 = draftApi.setDraftValue(d1, memNode.path, "8g", memNode);
  assert.deepEqual(draftApi.buildConfigPatchChanges(terminal, d1), [
    { op: "set", path: ["terminal", "docker_options", "container_memory"], value: "8g" },
  ]);

  const platforms = doc.sections.find((s) => s.id === "platforms");
  let d2 = draftApi.createSectionDraft();
  d2 = draftApi.markDraftUnset(d2, ["platforms"]);
  d2 = draftApi.addDraftMapEntry(d2, ["platforms"], "discord", {
    path: ["platforms", "discord"],
    key: "discord",
    kind: "string",
    value: "on",
    explicit: true,
    customized: true,
    source: "extra",
  });
  assert.deepEqual(draftApi.buildConfigPatchChanges(platforms, d2), [
    { op: "set", path: ["platforms", "discord"], value: "on" },
  ]);

  const hooks = doc.sections.find((s) => s.id === "hooks");
  let d3 = draftApi.createSectionDraft();
  d3 = draftApi.markDraftUnset(d3, ["hooks"]);
  d3 = draftApi.appendDraftListItem(d3, ["hooks"], { name: "after-unset" });
  assert.deepEqual(draftApi.buildConfigPatchChanges(hooks, d3), [
    { op: "list_append", path: ["hooks"], value: { name: "after-unset" } },
  ]);
});

test("搜索定位进入 map 子项时不产生多余 map 中间页，标量 map 条目直接打开对应子页", () => {
  const doc = makeFixtureDoc();
  const platforms = doc.sections.find((s) => s.id === "platforms");
  const h1 = createUiHarness({ configDoc: doc });
  const { ConfigSectionEditor } = h1.loadModule("../src/manage/config-editor.tsx");

  // Search hit ["platforms", "telegram", "bot_token"] opens directly on Telegram sub-page; 1 back returns to top-level FormHeader
  const p1 = {
    call: h1.call,
    revision: doc.revision,
    section: platforms,
    initialPath: ["platforms", "telegram", "bot_token"],
    onBack() {},
    onSaved: async () => {},
    onConflict: async () => {},
  };
  assert.equal(h1.renderComponent(ConfigSectionEditor, p1).props.header.props.title, "Telegram");
  h1.back();
  assert.equal(h1.renderComponent(ConfigSectionEditor, p1).props.header.type, "FormHeader");

  // Search hit ["plugins", "123"] (scalar map entry) opens directly on "123" sub-page
  const pluginsSection = {
    id: "plugins",
    customized_count: 1,
    nodes: [
      {
        path: ["plugins"],
        key: "plugins",
        kind: "map",
        explicit: true,
        customized: true,
        source: "schema",
        children: [
          { path: ["plugins", "123"], key: "123", kind: "boolean", value: true, explicit: true, customized: true, source: "extra" },
        ],
      },
    ],
  };
  const h2 = createUiHarness({});
  const { ConfigSectionEditor: Editor2 } = h2.loadModule("../src/manage/config-editor.tsx");
  const p2 = {
    call: h2.call,
    revision: doc.revision,
    section: pluginsSection,
    initialPath: ["plugins", "123"],
    onBack() {},
    onSaved: async () => {},
    onConflict: async () => {},
  };
  const sub = h2.renderComponent(Editor2, p2);
  assert.equal(sub.props.header.props.title, "123");
  assert.ok(find(sub, (n) => n.type === "Switch" && n.props.value === true));
  h2.back();
  assert.equal(h2.renderComponent(Editor2, p2).props.header.type, "FormHeader");
});


