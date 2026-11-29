const assert = require("node:assert/strict");
const test = require("node:test");
const { readFileSync } = require("node:fs");
const ts = require("typescript");
const commands = require("../src/chat/client-commands.ts");

function loadModule(file, dependencies, globals = {}) {
  const source = ts.transpileModule(readFileSync(require.resolve(file), "utf8"), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
  }).outputText;
  const output = {};
  const resolve = (name) => { assert.ok(Object.hasOwn(dependencies, name), name); return dependencies[name]; };
  new Function("exports", "require", ...Object.keys(globals), source)(output, resolve, ...Object.values(globals));
  return output;
}

const protocol = { MAX_ATTACHMENT_BYTES: 5, MAX_ATTACHMENT_TOTAL_BYTES: 8, MAX_ATTACHMENTS: 5 };
class BrowserFileReader {
  async readAsDataURL(blob) {
    this.result = "data:" + blob.type + ";base64," + Buffer.from(await blob.arrayBuffer()).toString("base64");
    this.onload();
  }
}

function actions({ platform = "ios", window, extra = {} } = {}) {
  const native = { Platform: { OS: platform } };
  const attachments = loadModule("../src/chat/attachments.ts", { "expo-document-picker": {}, "expo-file-system": {},
    "expo-image-picker": {}, "react-native": native, "@hermes-mobile/protocol": protocol }, { FileReader: BrowserFileReader });
  const device = platform === "web" ? loadModule("../src/chat/browser-device.web.ts",
    { "@hermes-mobile/protocol": protocol, "./attachments": attachments }, { window }) : loadModule("../src/chat/browser-device.ts", {});
  return loadModule("../src/chat/client-actions.tsx", { react: {}, "react/jsx-runtime": {}, "react-native": native,
    "../ui/theme": {}, "./composer-menu": {}, "./client-commands": commands, "./browser-device": device, "./load-attachment": {}, ...extra });
}

function webWindow(navigator = {}) {
  return { isSecureContext: true, navigator, matchMedia: (query) => ({ matches: query === "(any-pointer: fine)" }) };
}

test("设备支持能力按实际入口标记，跨档案和归档会话不进入恢复候选", () => {
  const entry = { name: "paste", supported: false };
  assert.equal(commands.clientCatalogEntry(entry, () => true).supported, true);
  assert.equal(commands.clientCatalogEntry(entry, () => false).supported, false);
  assert.equal(commands.clientCommandName("constructor"), undefined);
  assert.equal(commands.clientCommandName("sb"), "statusbar");
  assert.equal(commands.runsOnDevice("/history"), true);
  assert.equal(commands.runsOnDevice("/resume some chat"), true);
  for (const raw of ["/topic new", "/restart", "/clear", "/login"]) assert.equal(commands.runsOnDevice(raw), false);
  assert.deepEqual(commands.matchingTopics(["work", "other"].flatMap((profile_id) => [true, false].map((archived) => ({
    topic_id: "talk", profile_id, archived, title: "项目", status: "ready",
  }))), "work", "项目"), [{ topic_id: "talk", profile_id: "work", archived: false, title: "项目", status: "ready" }]);
});

test("导出只写入用户选择的文件，HTML 转义消息", async () => {
  const files = [];
  const messages = [{ role: "user", text: "<script>alert(1)</script>" }, { role: "assistant", text: "最终回复" }];
  const api = actions({ extra: { "./load-attachment": { saveChatFile: async (...args) => { files.push(args); return true; } } } });
  await api.exportChat(messages, "会话", "html my chat");
  assert.deepEqual(files[0].slice(0, 2), ["my chat.html", "text/html"]);
  assert.match(files[0][2], /&lt;script&gt;/);
  assert.match(files[0][2], /当前 App 话题中已加载/);
  assert.doesNotMatch(files[0][2], /<script>/);
  await assert.rejects(api.exportChat(messages, "会话", "json redact"));
  assert.equal(files.length, 1);
});

test("Web 分别判断剪贴板读写、电量和鼠标能力，服务端渲染不访问浏览器", () => {
  const window = webWindow({ clipboard: { writeText() {} }, getBattery: 0 });
  const api = actions({ platform: "web", window });
  assert.equal(api.deviceCommandAvailable("copy"), true);
  assert.equal(api.deviceCommandAvailable("paste"), false);
  assert.equal(api.deviceCommandAvailable("battery"), false);
  assert.equal(api.deviceCommandAvailable("mouse"), true);
  window.navigator.clipboard.read = () => [];
  window.navigator.getBattery = async () => ({ level: 0.5 });
  assert.equal(api.deviceCommandAvailable("paste"), true);
  assert.equal(api.deviceCommandAvailable("battery"), true);
  window.isSecureContext = false;
  assert.equal(api.deviceCommandAvailable("copy"), false);
  assert.equal(api.deviceCommandAvailable("paste"), false);
  assert.equal(api.deviceCommandAvailable("mouse"), true);
  delete window.matchMedia;
  assert.equal(api.deviceCommandAvailable("mouse"), false);
  const ssr = actions({ platform: "web" });
  for (const name of ["mouse", "paste", "copy", "battery"]) assert.equal(ssr.deviceCommandAvailable(name), false);
});

test("Web 使用浏览器剪贴板复制回复并读取图片，编码前检查附件大小和数量", async () => {
  const copied = [];
  let reads = 0;
  let blob = new Blob([Uint8Array.of(0, 1)], { type: "image/png" });
  const clipboard = { writeText: async (text) => copied.push(text), read: async () => {
    reads++;
    return [{ types: ["text/html", "image/svg+xml"] }, { types: ["image/png"], getType: async (type) => {
      assert.equal(type, "image/png");
      return blob;
    } }];
  } };
  const api = actions({ platform: "web", window: webWindow({ clipboard }) });
  const messages = [{ role: "assistant", text: "第一条" }, { role: "assistant", text: "最后一条" }];
  await api.copyResponse(messages, "1");
  await api.copyResponse(messages, "");
  assert.deepEqual(copied, ["第一条", "最后一条"]);
  assert.deepEqual(await api.clipboardAttachment([]), { name: "剪贴板图片.png", mime: "image/png", size: 2, content_base64: "AAE=" });
  await assert.rejects(api.clipboardAttachment([{ size: 7 }]), /超过/);
  await assert.rejects(api.clipboardAttachment(Array(5).fill({ size: 1 })), /数量上限/);
  assert.equal(reads, 2);
  blob = new Blob([new Uint8Array(6)], { type: "image/png" });
  await assert.rejects(api.clipboardAttachment([]), /超过/);
  blob = new Blob([], { type: "image/png" });
  await assert.rejects(api.clipboardAttachment([]), /图片为空/);
  blob = new Blob(["bad type"], { type: "text/plain" });
  await assert.rejects(api.clipboardAttachment([]), /图片格式无效/);
  clipboard.read = async () => [];
  await assert.rejects(api.clipboardAttachment([]), /没有支持的图片/);
  clipboard.read = clipboard.writeText = async () => { throw new Error("NotAllowedError"); };
  await assert.rejects(api.clipboardAttachment([]), /浏览器的剪贴板权限/);
  await assert.rejects(api.copyResponse(messages, ""), /浏览器的剪贴板权限/);
});

test("显示设置只对支持的浏览器启用电量和鼠标，读取失败时不改变保存值", async () => {
  const navigator = { getBattery: async () => ({ level: .4 }) };
  const api = actions({ platform: "web", window: webWindow(navigator) });
  const writes = [], save = async (next) => writes.push(next);
  assert.match(await api.changeDisplay("focus", "status", {}, save), /已关闭/);
  assert.deepEqual(writes, []);
  await api.changeDisplay("density", "on", {}, save);
  await api.changeDisplay("battery", "on", { density: true }, save);
  assert.deepEqual(writes, [{ density: true }, { density: true, statusbar: true, battery: true }]);
  assert.equal(commands.messageTime({}), "");
  assert.match(commands.messageTime({ created_at: "2026-11-29T08:30:00.000Z" }), /\d\d:\d\d/);
  await api.changeDisplay("mouse", "wheel", {}, save);
  assert.deepEqual(writes.at(-1), { mouse: "wheel" });
  assert.match(await api.changeDisplay("mouse", "status", writes.at(-1), save), /wheel/);
  navigator.getBattery = async () => ({ level: NaN });
  await assert.rejects(api.changeDisplay("battery", "on", {}, save), /电量读数/);
  navigator.getBattery = async () => { throw new Error("NotAllowedError"); };
  await assert.rejects(api.changeDisplay("battery", "on", {}, save), /未允许读取/);
  assert.equal(writes.length, 3);
});

test("浏览器电量显示初始值及实时变化，卸载清理订阅并忽略迟到的 API 返回", async () => {
  const manager = new EventTarget();
  manager.level = .4;
  const listeners = new Set();
  const add = manager.addEventListener.bind(manager), remove = manager.removeEventListener.bind(manager);
  manager.addEventListener = (name, listener) => { assert.equal(name, "levelchange"); listeners.add(listener); add(name, listener); };
  manager.removeEventListener = (name, listener) => { listeners.delete(listener); remove(name, listener); };
  const levels = [];
  let mount;
  const window = webWindow({ battery: manager });
  const api = actions({ platform: "web", window, extra: { react: { useState: () => [-1, (level) => levels.push(level)],
    useEffect: (effect) => { mount = effect; } }, "../ui/theme": { useTheme: () => ({}) } } });
  api.BatteryLabel();
  const dispose = mount();
  await new Promise(setImmediate);
  assert.equal(listeners.size, 1);
  manager.level = .9;
  manager.dispatchEvent(new Event("levelchange"));
  assert.deepEqual(levels, [.4, .9]);
  dispose();
  manager.dispatchEvent(new Event("levelchange"));
  assert.equal(listeners.size, 0);
  assert.deepEqual(levels, [.4, .9]);
  let release;
  window.navigator.getBattery = () => new Promise((resolve) => { release = resolve; });
  const disposePending = mount();
  disposePending();
  release(manager);
  await new Promise(setImmediate);
  assert.equal(listeners.size, 0);
  assert.deepEqual(levels, [.4, .9]);
});

test("网页版按所选鼠标模式滚动，保留触摸与缩放手势，卸载后移除监听", () => {
  const listeners = new Map();
  const captured = [];
  const element = {
    scrollTop: 60, addEventListener: (type, fn) => listeners.set(type, fn),
    removeEventListener: (type) => listeners.delete(type), setPointerCapture: (id) => captured.push(id),
    hasPointerCapture: (id) => captured.includes(id), releasePointerCapture: () => captured.pop(),
  };
  let prevented = 0;
  const event = { preventDefault: () => prevented++, pointerId: 2, pointerType: "mouse", button: 1, clientY: 40 };
  let dragStarts = 0;
  const dispose = commands.bindChatMouse(element, "buttons", () => dragStarts++);
  listeners.get("wheel")({ ...event, ctrlKey: true });
  listeners.get("pointerdown")({ ...event, pointerType: "touch" });
  assert.equal(prevented, 0);
  assert.equal(dragStarts, 0);
  listeners.get("wheel")(event);
  listeners.get("pointerdown")(event);
  listeners.get("pointermove")({ ...event, clientY: 20 });
  assert.equal(dragStarts, 1);
  assert.equal(prevented, 2);
  assert.equal(element.scrollTop, 80);
  assert.deepEqual(captured, [2]);
  dispose();
  assert.equal(listeners.size, 0);
  assert.deepEqual(captured, []);
});

test("iOS 和 Android 保留其他命令，四项浏览器命令不可用且不会写入旧设置", async () => {
  for (const platform of ["ios", "android"]) {
    const api = actions({ platform });
    const writes = [];
    const save = async (value) => writes.push(value);
    for (const name of ["copy", "paste", "battery", "mouse"]) assert.equal(api.deviceCommandAvailable(name), false);
    for (const name of ["history", "sessions", "save", "skin", "timestamps"]) assert.equal(api.deviceCommandAvailable(name), true);
    await assert.rejects(api.copyResponse([{ role: "assistant", text: "已有回复" }], ""), /剪贴板/);
    await assert.rejects(api.clipboardAttachment([]), /剪贴板/);
    for (const arg of ["on", "status"]) {
      await assert.rejects(api.changeDisplay("battery", arg, { battery: true }, save), /电量/);
      await assert.rejects(api.changeDisplay("mouse", arg, { mouse: "all" }, save), /鼠标/);
    }
    assert.deepEqual(writes, []);
    await api.changeDisplay("timestamps", "on", {}, save);
    assert.deepEqual(writes, [{ timestamps: true }]);
  }
});
