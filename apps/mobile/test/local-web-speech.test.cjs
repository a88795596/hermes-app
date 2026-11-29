const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const test = require("node:test");
const ts = require("typescript");

function browser({ installed = "zh-CN", local = true } = {}) {
  const checks = [], runs = [], window = new EventTarget(), document = new EventTarget();
  document.visibilityState = "visible";
  window.isSecureContext = true;
  class Recognizer {
    static async available(request) {
      checks.push(request);
      return request.langs[0] === installed ? "available" : "downloadable";
    }
    constructor() { runs.push(this); }
    start() { this.onstart(); }
    stop() { this.onend(); }
    abort() { this.aborted = true; }
  }
  if (local) Recognizer.prototype.processLocally = false;
  window.SpeechRecognition = Recognizer;
  const source = ts.transpileModule(readFileSync(require.resolve("../modules/speech-recognition/index.web.ts"), "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const exports = {};
  new Function("exports", "window", "document", "navigator", source)(exports, window, document, { language: "zh-CN" });
  return { api: exports.default, check: exports.refreshSpeechAvailability, document, checks, runs };
}

test("浏览器唤醒只探测已安装的离线包，不启动远程或待下载的语音服务", async () => {
  for (const options of [{ installed: "" }, { local: false }]) {
    const web = browser(options);
    assert.equal(await web.check(), false);
    await assert.rejects(web.api.start("a"), /离线语音包/);
    assert.equal(web.runs.length, 0);
    assert.ok(web.checks.every((item) => item.processLocally === true && item.quality === "dictation"));
  }
});

test("在安全可见页面以本地听写启动，累积片段，页面隐藏即中止且忽略晚到结果", async () => {
  const web = browser({ installed: "en-US" });
  assert.equal(await web.check(), true);
  assert.equal(web.runs.length, 0);
  const text = [], states = [];
  web.api.addListener("result", (value) => text.push(value.text));
  web.api.addListener("status", (value) => states.push(value.state));
  await web.api.start("a");
  const run = web.runs[0];
  assert.equal(run.processLocally, true);
  assert.equal(run.lang, "en-US");
  const result = run.onresult;
  const parts = { results: [{ 0: { transcript: "Hey Hermes" }, isFinal: true }, { 0: { transcript: "hello" }, isFinal: false }] };
  result(parts);
  assert.deepEqual(text, ["Hey Hermes hello"]);
  web.document.visibilityState = "hidden";
  web.document.dispatchEvent(new Event("visibilitychange"));
  result(parts);
  assert.equal(run.aborted, true);
  assert.deepEqual(text, ["Hey Hermes hello"]);
  assert.deepEqual(states, ["recording", "idle"]);
  await assert.rejects(web.api.start("b"), /可见/);
  web.document.visibilityState = "visible";
  await web.api.start("c");
  web.runs[1].onresult(parts);
  assert.equal(await web.api.stop("c"), "Hey Hermes hello");
});
