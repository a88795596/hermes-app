import type { Message, NativeCommand, Topic } from "@hermes-mobile/protocol";

export type DisplaySettings = {
  density?: boolean; focus?: boolean; timestamps?: boolean; statusbar?: boolean; battery?: boolean;
  mouse?: "all" | "buttons" | "wheel" | "off";
  skin?: "light" | "dark" | "system";
  indicator?: "ascii" | "emoji" | "kaomoji" | "unicode";
};

type Definition = [label: string, args?: string, choices?: string[]];
const switchOptions = ["on", "off", "status"];
const definitions: Record<string, Definition> = {
  wake: ["前台语音唤醒", "[on|off|status]", switchOptions],
  mouse: ["聊天窗口鼠标操作", "[on|off|toggle|status|wheel|buttons|all]", ["on", "off", "toggle", "status", "wheel", "buttons", "all"]],
  login: ["登录 Nous"], clear: ["清屏并新建会话"], redraw: ["刷新会话"], history: ["查看聊天记录"],
  save: ["导出聊天记录", "[格式] [文件名]", ["md", "json", "html"]], prompt: ["编辑下一条消息", "[初始内容]"],
  resume: ["切换话题", "[话题名称或编号]"], sessions: ["浏览话题"], topic: ["管理当前话题", "[操作]", ["list", "new", "id"]],
  palette: ["打开命令面板"], copy: ["复制助手回复", "[回复序号]"], paste: ["粘贴剪贴板图片"],
  image: ["从设备选择图片"], quit: ["离开聊天"], statusbar: ["显示会话状态栏", "[on|off|status]", switchOptions],
  density: ["紧凑排列消息", "[on|off|toggle]", ["on", "off", "toggle"]],
  focus: ["专注阅读", "[on|off|status]", switchOptions], timestamps: ["显示消息时间", "[on|off|status]", switchOptions],
  battery: ["显示设备电量", "[on|off|status]", switchOptions], skin: ["切换 App 外观", "[主题]", ["system", "light", "dark"]],
  indicator: ["选择回复指示样式", "[样式]", ["ascii", "emoji", "kaomoji", "unicode"]],
};
const aliases: Record<string, string> = { compose: "prompt", switch: "resume", sb: "statusbar", ts: "timestamps", exit: "quit" };

export function clientCommandName(value: string): string | undefined {
  const name = value.toLowerCase();
  const resolved = Object.hasOwn(aliases, name) ? aliases[name] : name;
  return Object.hasOwn(definitions, resolved) ? resolved : undefined;
}

export function runsOnDevice(command: string) {
  const [head, ...args] = command.trim().toLowerCase().split(/\s+/u);
  const name = head.startsWith("/") && clientCommandName(head.slice(1));
  return !!name && !["clear", "login", "palette"].includes(name) && !(name === "topic" && args[0] === "new");
}

export function clientCatalogEntry(entry: NativeCommand, available: (name: string) => boolean): NativeCommand {
  const name = clientCommandName(entry.name);
  if (!name) return entry;
  const [description, args_hint, subcommands] = definitions[name];
  if (!available(name)) return { ...entry, description, supported: false, unavailable_reason: clientUnavailableReason(name) };
  return { ...entry, description, supported: true, args_hint, subcommands, unavailable_reason: undefined };
}

export function appCommandCatalog(server: NativeCommand[], available: (name: string) => boolean, reasoningSupported: boolean, nativeMouse = false) {
  const entries = server.map((entry) => clientCatalogEntry(entry, available));
  const used = new Set(server.flatMap((entry) => [entry.name, ...entry.aliases]));
  for (const name of Object.keys(definitions)) {
    const spellings = [name, ...Object.keys(aliases).filter((alias) => aliases[alias] === name)];
    const match = entries.findIndex((entry) => spellings.includes(entry.name));
    const free = spellings.filter((spelling) => !used.has(spelling));
    if (match >= 0) {
      if (free.length) entries[match] = { ...entries[match], aliases: [...entries[match].aliases, ...free] };
    } else if (free.includes(name)) {
      entries.push(clientCatalogEntry({ name, aliases: free.filter((alias) => alias !== name), category: "App",
        description: "", supported: false }, available));
    }
    for (const spelling of free) used.add(spelling);
  }
  // These open existing App controls. Argument support still comes from the server catalog.
  const controls: Record<string, string> = { model: "选择模型", skills: "浏览技能", stop: "停止执行" };
  if (reasoningSupported) controls.reasoning = "调整思考强度";
  for (const [name, description] of Object.entries(controls)) {
    if (!used.has(name)) entries.push({ name, description, category: "App", aliases: [], supported: false });
  }
  return entries.map((entry) => nativeMouse && entry.name === "mouse" ? {
    ...entry, description: "外接鼠标中键拖动", args_hint: "[on|off|toggle|status]", subcommands: ["on", "off", "toggle", "status"],
  } : entry);
}

export function clientUnavailableReason(name: string) {
  const reasons: Record<string, string> = {
    login: "当前连接未提供 Nous 登录。",
    wake: "前台语音唤醒需要设备离线识别，网页版需具备可用的中英文离线语音包之一。",
    mouse: "需要支持外接鼠标指针事件的 App 版本，或连接鼠标、触控板的网页版。",
    battery: "此设备或浏览器未提供电量读数。",
    paste: "需要设备剪贴板图片读取和连接器附件支持。",
    image: "当前连接器未提供图片附件功能。",
    copy: "当前设备或浏览器未提供剪贴板写入。",
  };
  return reasons[name] ?? "当前设备或会话暂时无法执行此命令。";
}

export function matchingTopics(topics: Topic[], profile: string | undefined, search: string) {
  const query = search.trim().toLowerCase();
  return topics.filter((row) => row.profile_id === profile && row.status === "ready" && !row.archived &&
    (row.title.toLowerCase().includes(query) || row.topic_id.toLowerCase().includes(query)));
}

export function messageTime(message: Message) {
  const date = new Date(message.created_at ?? "");
  return Number.isFinite(date.getTime()) ? date.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit", hour12: false }) : "";
}

export const exportScope = "包含当前 App 话题中已加载的消息正文和附件信息。";

export function chatExport(messages: Message[], title: string, format: "json" | "md" | "html") {
  const rows = messages.map((message) => ({ role: message.role, text: message.text,
    ...(message.created_at && { created_at: message.created_at }),
    ...(message.attachments?.length && { attachments: message.attachments.map(({ name, mime, size }) => ({ name, mime, size })) }) }));
  if (format === "json") return JSON.stringify({ title, scope: exportScope, messages: rows }, null, 2);
  const role = (name: string) => name === "user" ? "你" : "Hermes";
  const body = (row: typeof rows[number]) => [row.text, ...(row.attachments ?? []).map((item) => "附件 · " + item.name)].filter(Boolean).join("\n");
  if (format === "md") return "# " + title + "\n\n" + exportScope + "\n\n" + rows.map((row) => "## " + role(row.role) + "\n\n" + body(row)).join("\n\n");
  const escape = (s: string) => s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  return '<!doctype html><html lang="zh"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>' +
    escape(title) + '</title><style>body{max-width:48rem;margin:2rem auto;padding:0 1rem;font-family:system-ui}p{white-space:pre-wrap;overflow-wrap:anywhere}</style><h1>' +
    escape(title) + "</h1><p>" + exportScope + "</p>" + rows.map((row) => "<section><h2>" + role(row.role) + "</h2><p>" + escape(body(row)) + "</p></section>").join("") + "</html>";
}

// Bind only to the web transcript. Touch scrolling, text selection and browser zoom keep their native gestures.
export function bindChatMouse(element: HTMLElement, mode: NonNullable<DisplaySettings["mouse"]>, onDragStart?: () => void) {
  const wheel = (event: WheelEvent) => {
    if (!event.ctrlKey && (mode === "buttons" || mode === "off")) event.preventDefault();
  };
  let drag: { id: number; y: number; top: number } | undefined;
  const start = (event: PointerEvent) => {
    if (event.pointerType !== "mouse" || event.button !== 1 || (mode !== "buttons" && mode !== "all")) return;
    event.preventDefault();
    onDragStart?.();
    drag = { id: event.pointerId, y: event.clientY, top: element.scrollTop };
    element.setPointerCapture(event.pointerId);
  };
  const move = (event: PointerEvent) => {
    if (drag?.id === event.pointerId && drag) element.scrollTop = drag.top + drag.y - event.clientY;
  };
  const end = (event: PointerEvent) => {
    if (drag?.id === event.pointerId) drag = undefined;
  };
  element.addEventListener("wheel", wheel, { passive: false });
  element.addEventListener("pointerdown", start);
  element.addEventListener("pointermove", move);
  element.addEventListener("lostpointercapture", end);
  return () => {
    element.removeEventListener("wheel", wheel);
    element.removeEventListener("pointerdown", start);
    element.removeEventListener("pointermove", move);
    element.removeEventListener("lostpointercapture", end);
    if (drag && element.hasPointerCapture(drag.id)) element.releasePointerCapture(drag.id);
  };
}
