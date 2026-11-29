import type { SpeechResult, SpeechState } from "./index";
export type { SpeechResult, SpeechState } from "./index";

type Events = {
  result: SpeechResult;
  status: { id: string; state: SpeechState };
  error: { id: string; message: string };
};
type Result = { 0: { transcript: string }; isFinal: boolean };
type Recognition = {
  lang: string; continuous: boolean; interimResults: boolean; processLocally: boolean;
  onstart: (() => void) | null; onend: (() => void) | null;
  onresult: ((event: { results: ArrayLike<Result> }) => void) | null;
  onerror: ((event: { error: string }) => void) | null;
  start(): void; stop(): void; abort(): void;
};
type Constructor = {
  new(): Recognition;
  available(options: { langs: string[]; processLocally: true; quality: "dictation" }): Promise<string>;
};

function localRecognition(): Constructor | undefined {
  if (typeof window === "undefined" || !window.isSecureContext) return;
  const browser = window as Window & { SpeechRecognition?: Constructor; webkitSpeechRecognition?: Constructor };
  const api = browser.SpeechRecognition ?? browser.webkitSpeechRecognition;
  if (api && typeof api.available === "function" && "processLocally" in api.prototype) return api;
}

let language: string | undefined;
export async function refreshSpeechAvailability() {
  const api = localRecognition();
  let installed: string | undefined;
  if (api) {
    const preferred = navigator.language;
    const candidates = new Set([...(preferred && /^(zh|en)(-|$)/iu.test(preferred) ? [preferred] : []), "zh-CN", "en-US"]);
    for (const lang of candidates) {
      try {
        if (await api.available({ langs: [lang], processLocally: true, quality: "dictation" }) === "available") {
          installed = lang;
          break;
        }
      } catch { /* A language or browser policy may prevent local recognition. */ }
    }
  }
  language = installed;
  return !!language;
}

const listeners = new EventTarget();
function emit<K extends keyof Events>(kind: K, detail: Events[K]) {
  listeners.dispatchEvent(new CustomEvent(kind, { detail }));
}

type Run = { id: string; recognizer: Recognition; text: string; done: Promise<string>; cancel(): void };
let current: Run | undefined;
const speech = {
  isAvailable: () => !!language,
  addListener<K extends keyof Events>(kind: K, callback: (event: Events[K]) => void) {
    const listener = (event: Event) => callback((event as CustomEvent<Events[K]>).detail);
    listeners.addEventListener(kind, listener);
    return { remove: () => listeners.removeEventListener(kind, listener) };
  },
  async start(id: string) {
    const api = localRecognition();
    if (!api || !language) throw new Error("当前浏览器没有可用的中文或英文离线语音包。");
    if (current || document.visibilityState !== "visible") throw new Error("请在当前聊天页可见时开始语音输入。");
    const recognizer = new api();
    recognizer.processLocally = true;
    if (recognizer.processLocally !== true) throw new Error("浏览器未启用本地语音识别。");
    recognizer.lang = language;
    recognizer.interimResults = true;
    recognizer.continuous = true;
    let finish!: (text: string) => void;
    const done = new Promise<string>((resolve) => { finish = resolve; });
    await new Promise<void>((resolve, reject) => {
      let started = false;
      const run: Run = { id, recognizer, done, text: "", cancel: () => end(true) };
      const visibility = () => { if (document.visibilityState !== "visible") run.cancel(); };
      function end(abort: boolean, error?: string) {
        if (current !== run) return;
        current = undefined;
        document.removeEventListener("visibilitychange", visibility);
        window.removeEventListener("pagehide", run.cancel);
        recognizer.onstart = recognizer.onresult = recognizer.onerror = recognizer.onend = null;
        if (abort) { try { recognizer.abort(); } catch { /* The recognizer may already have ended. */ } }
        if (!started) reject(new Error(error ?? "语音输入已停止。"));
        if (error) emit("error", { id, message: error });
        emit("status", { id, state: "idle" });
        finish(run.text);
      }
      recognizer.onstart = () => { started = true; emit("status", { id, state: "recording" }); resolve(); };
      recognizer.onresult = ({ results }) => {
        if (current !== run || document.visibilityState !== "visible") return;
        const parts = Array.from(results);
        run.text = parts.map((part) => part[0].transcript.trim()).filter(Boolean).join(" ");
        emit("result", { id, text: run.text, isFinal: parts.every((part) => part.isFinal) });
      };
      recognizer.onerror = ({ error }) => {
        if (error === "language-not-supported") language = undefined;
        const message = error === "not-allowed" || error === "service-not-allowed" ? "浏览器未允许使用麦克风或离线语音识别。"
          : error === "language-not-supported" ? "当前离线语音包已不可用。"
          : error === "audio-capture" ? "浏览器无法读取麦克风。" : "本地语音识别已中断。";
        end(true, message);
      };
      recognizer.onend = () => end(false);
      current = run;
      document.addEventListener("visibilitychange", visibility);
      window.addEventListener("pagehide", run.cancel);
      try { recognizer.start(); } catch { end(true, "浏览器未能启动本地语音识别。"); }
    });
  },
  async stop(id: string) {
    const run = current;
    if (!run || run.id !== id) return "";
    const timeout = setTimeout(run.cancel, 2_000);
    try {
      run.recognizer.stop();
      return await run.done;
    } catch { run.cancel(); return run.text; }
    finally { clearTimeout(timeout); }
  },
  async cancel(id: string) {
    if (current?.id === id) current.cancel();
  },
};
export default speech;
