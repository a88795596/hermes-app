const assert = require("node:assert/strict");
const test = require("node:test");
const { readFileSync } = require("node:fs");
const ts = require("typescript");
const commands = require("../src/chat/client-commands.ts");

function actions(extra = {}) {
  const source = ts.transpileModule(readFileSync(require.resolve("../src/chat/client-actions.tsx"), "utf8"), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
  }).outputText;
  const output = {};
  const dependencies = { "react": {}, "react/jsx-runtime": {}, "react-native": { Platform: { OS: "ios" } },
    "expo": { requireOptionalNativeModule: () => ({ isSupported: true }) },
    "expo-battery": {}, "expo-clipboard": {}, "@hermes-mobile/protocol": { MAX_ATTACHMENT_BYTES: 5, MAX_ATTACHMENT_TOTAL_BYTES: 8, MAX_ATTACHMENTS: 5 },
    "../ui/theme": {}, "./composer-menu": {}, "./client-commands": commands, "./load-attachment": {}, ...extra };
  new Function("exports", "require", source)(output, (name) => { assert.ok(name in dependencies, name); return dependencies[name]; });
  return output;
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
  const olderBuild = actions({ expo: { requireOptionalNativeModule: () => null } });
  for (const command of ["paste", "copy", "battery", "mouse"]) assert.equal(olderBuild.deviceCommandAvailable(command), false);
  assert.equal(actions({ expo: { requireOptionalNativeModule: () => ({ manifest: '{"extra":{"chatPointerEvents":true}}' }) } }).deviceCommandAvailable("mouse"), true);
  assert.deepEqual(commands.matchingTopics(["work", "other"].flatMap((profile_id) => [true, false].map((archived) => ({
    topic_id: "talk", profile_id, archived, title: "项目", status: "ready",
  }))), "work", "项目"), [{ topic_id: "talk", profile_id: "work", archived: false, title: "项目", status: "ready" }]);
});

test("导出只写入用户选择的文件，HTML 转义消息，剪贴板图片遵守附件限制", async () => {
  const files = [], copied = [];
  const messages = [{ role: "user", text: "<script>alert(1)</script>" }, { role: "assistant", text: "最终回复" }];
  const api = actions({ "./load-attachment": { saveChatFile: async (...args) => { files.push(args); return true; } },
    "expo-clipboard": { setStringAsync: async (text) => { copied.push(text); return true; },
      getImageAsync: async () => ({ data: "data:image/png;base64,AAE=" }) } });
  await api.exportChat(messages, "会话", "html my chat");
  assert.deepEqual(files[0].slice(0, 2), ["my chat.html", "text/html"]);
  assert.match(files[0][2], /&lt;script&gt;/);
  assert.match(files[0][2], /当前 App 话题中已加载/);
  assert.doesNotMatch(files[0][2], /<script>/);
  await assert.rejects(api.exportChat(messages, "会话", "json redact"));
  assert.equal(files.length, 1);
  await api.copyResponse(messages, "");
  assert.deepEqual(copied, ["最终回复"]);
  const png = await api.clipboardAttachment([]);
  assert.deepEqual(png, { name: "剪贴板图片.png", mime: "image/png", size: 2, content_base64: "AAE=" });
  await assert.rejects(api.clipboardAttachment([{ size: 7 }]));
});

test("显示命令的 status 不写入，设置会传给工作区，旧消息不生成虚假时间", async () => {
  const api = actions({ "expo-battery": { getBatteryLevelAsync: async () => .4 } });
  const writes = [], save = async (next) => writes.push(next);
  assert.match(await api.changeDisplay("focus", "status", {}, save), /已关闭/);
  assert.deepEqual(writes, []);
  await api.changeDisplay("density", "on", {}, save);
  await api.changeDisplay("battery", "on", { density: true, statusbar: false }, save);
  assert.deepEqual(writes, [{ density: true }, { density: true, statusbar: true, battery: true }]);
  assert.equal(commands.messageTime({}), "");
  assert.match(commands.messageTime({ created_at: "2026-11-29T08:30:00.000Z" }), /\d\d:\d\d/);
  await api.changeDisplay("mouse", "on", {}, save);
  assert.deepEqual(writes.at(-1), { mouse: "buttons" });
  assert.match(await api.changeDisplay("mouse", "status", writes.at(-1), save), /开启.*系统/);
  await assert.rejects(api.changeDisplay("mouse", "wheel", {}, save), /滚轮由系统控制/);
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
