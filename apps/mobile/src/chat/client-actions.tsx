import { requireOptionalNativeModule } from "expo";
import { useEffect, useRef, useState } from "react";
import { Platform, ScrollView, Text } from "react-native";
import { MAX_ATTACHMENTS, MAX_ATTACHMENT_BYTES, MAX_ATTACHMENT_TOTAL_BYTES, type AttachmentUpload, type Message, type Topic } from "@hermes-mobile/protocol";
import { Action, Field, useTheme } from "../ui/theme";
import { ComposerSheet, PickerRow } from "./composer-menu";
import { chatExport, exportScope, matchingTopics, messageTime, type DisplaySettings } from "./client-commands";
import { saveChatFile } from "./load-attachment";

export function deviceCommandAvailable(name: string) {
  if (name === "mouse") {
    if (Platform.OS === "web") return typeof window !== "undefined" && window.matchMedia?.("(any-pointer: fine)").matches === true;
    if (Platform.OS !== "ios" && Platform.OS !== "android") return false;
    // Read the configuration embedded in the installed binary, including for OTA and development builds.
    const manifest = requireOptionalNativeModule<{ manifest?: string | { extra?: { chatPointerEvents?: boolean } } }>("ExponentConstants")?.manifest;
    try { return (typeof manifest === "string" ? JSON.parse(manifest) : manifest)?.extra?.chatPointerEvents === true; }
    catch { return false; }
  }
  if (Platform.OS !== "web") {
    if (name === "battery") return requireOptionalNativeModule<{ isSupported: boolean }>("ExpoBattery")?.isSupported === true;
    if (name === "copy" || name === "paste") return !!requireOptionalNativeModule("ExpoClipboard");
    return true;
  }
  if (name === "battery") return typeof navigator !== "undefined" && ("getBattery" in navigator || "battery" in navigator);
  if (name === "copy") return typeof navigator !== "undefined" && typeof navigator.clipboard?.writeText === "function";
  if (name === "paste") return typeof navigator !== "undefined" && typeof navigator.clipboard?.read === "function";
  return true;
}

export function BatteryLabel() {
  const [level, setLevel] = useState(-1);
  useEffect(() => {
    if (!deviceCommandAvailable("battery")) return;
    let active = true;
    let subscription: { remove: () => void } | undefined;
    void import("expo-battery").then(async (battery) => {
      if (!active) return;
      subscription = battery.addBatteryLevelListener(({ batteryLevel }) => setLevel(batteryLevel));
      const initial = await battery.getBatteryLevelAsync();
      if (active) setLevel(initial);
    }).catch(() => { if (active) setLevel(-1); });
    return () => { active = false; subscription?.remove(); };
  }, []);
  const { colors, styles } = useTheme();
  if (level < 0 || !Number.isFinite(level)) return null;
  const label = Math.round(level * 100) + "%";
  return <Text accessibilityLabel={"电量 " + label} numberOfLines={1}
    style={[styles.caption, { color: level <= 0.2 ? colors.error : colors.success }]}>{label}</Text>;
}

export async function copyResponse(messages: Message[], args: string) {
  const replies = messages.filter((message) => message.role === "assistant");
  if (args && !/^[1-9]\d*$/u.test(args)) throw new Error("请输入从 1 开始的回复序号。");
  const item = args ? replies[Number(args) - 1] : replies.findLast((reply) => reply.text.trim());
  if (!item?.text.trim()) throw new Error("没有可复制的助手回复。");
  const clipboard = await import("expo-clipboard");
  if (!await clipboard.setStringAsync(item.text)) throw new Error("系统未允许写入剪贴板。");
  return "已复制助手回复。";
}

export async function clipboardAttachment(attachments: AttachmentUpload[]): Promise<AttachmentUpload> {
  if (attachments.length >= MAX_ATTACHMENTS) throw new Error("已达到单条消息的附件数量上限。");
  const clipboard = await import("expo-clipboard");
  const image = await clipboard.getImageAsync({ format: "png" });
  if (!image) throw new Error("剪贴板中没有图片。");
  const prefix = /^data:image\/(png|jpeg|gif|webp);base64,/iu.exec(image.data);
  if (!prefix) throw new Error("剪贴板图片格式无效。");
  const format = prefix[1].toLowerCase();
  const content_base64 = image.data.slice(prefix[0].length);
  const size = (content_base64.length / 4) * 3 - (content_base64.endsWith("==") ? 2 : content_base64.endsWith("=") ? 1 : 0);
  if (!size || !Number.isInteger(size) || size > MAX_ATTACHMENT_BYTES || attachments.reduce((sum, item) => sum + item.size, size) > MAX_ATTACHMENT_TOTAL_BYTES) {
    throw new Error("剪贴板图片为空或超过消息附件大小限制。");
  }
  return { name: "剪贴板图片." + format, mime: "image/" + format, size, content_base64 };
}

export async function changeDisplay(name: string, args: string, current: DisplaySettings, save: (next: DisplaySettings) => Promise<void>) {
  if (name === "mouse") {
    if (Platform.OS !== "web") {
      const enabled = current.mouse === "buttons" || current.mouse === "all";
      if (args === "status") return "鼠标中键拖动已" + (enabled ? "开启" : "关闭") + "。滚轮由系统控制。";
      if (!["", "on", "off", "toggle", "buttons", "button", "click"].includes(args)) throw new Error("请选择 on、off、toggle 或 status。滚轮由系统控制。");
      const next = !args || args === "toggle" ? !enabled : args !== "off";
      await save({ ...current, mouse: next ? "buttons" : "off" });
      return "鼠标中键拖动已" + (next ? "开启" : "关闭") + "。滚轮由系统控制。";
    }
    if (args === "status") return "聊天窗口鼠标模式：" + (current.mouse ?? "浏览器默认");
    const aliases: Record<string, DisplaySettings["mouse"]> = { on: "all", all: "all", any: "all", full: "all", off: "off",
      wheel: "wheel", scroll: "wheel", click: "buttons", button: "buttons", buttons: "buttons" };
    const next = !args || args === "toggle" ? current.mouse === "off" || !current.mouse ? "all" : "off"
      : Object.hasOwn(aliases, args) ? aliases[args] : undefined;
    if (!next) throw new Error("请选择 all、wheel、buttons 或 off。");
    await save({ ...current, mouse: next });
    return "聊天窗口鼠标模式：" + next;
  }
  if (name === "skin") {
    if (args !== "light" && args !== "dark" && args !== "system") throw new Error("请选择 system（跟随系统）、light（浅色）或 dark（深色）。");
    await save({ ...current, skin: args });
    return "App 外观已切换。";
  }
  if (name === "indicator") {
    if (args !== "ascii" && args !== "emoji" && args !== "kaomoji" && args !== "unicode") throw new Error("请选择 ascii、emoji、kaomoji 或 unicode。");
    await save({ ...current, indicator: args });
    return "已更改回复指示样式。";
  }
  if (name !== "density" && name !== "statusbar" && name !== "focus" && name !== "timestamps" && name !== "battery") throw new Error("未知显示设置。");
  const label = { density: "紧凑排列", statusbar: "会话状态栏", focus: "专注阅读", timestamps: "消息时间", battery: "设备电量" }[name];
  const before = current[name] ?? (name === "statusbar");
  if (args === "status") return label + (before ? "已开启。" : "已关闭。");
  if (!["on", "off", "", "toggle"].includes(args)) throw new Error("请选择 on、off 或 status。");
  const enabled = args === "" || args === "toggle" ? !before : args === "on";
  if (name === "battery" && enabled && await (await import("expo-battery")).getBatteryLevelAsync() < 0) throw new Error("当前设备未提供电量读数。");
  await save({ ...current, [name]: enabled, ...(name === "battery" && enabled && { statusbar: true }) });
  return label + (enabled ? "已开启。" : "已关闭。");
}

export async function exportChat(messages: Message[], title: string, args: string) {
  const match = /^(md|html|json)(?:[ \t]+([^/\\\r\n]+))?$/iu.exec(args);
  if (!match || /(?:^|\s)(?:--)?redact(?:\s|$)/iu.test(args)) throw new Error("App 支持 /save md、/save html 或 /save json，可附文件名。当前导出未提供脱敏处理。");
  const format = match[1].toLowerCase() as "md" | "html" | "json";
  const base = (match[2]?.trim() || title || "聊天记录").replace(/[\\/:*?"<>|\p{Cc}]/gu, "_").replace(/^[. ]+|[. ]+$/gu, "").slice(0, 100) || "聊天记录";
  const filename = base.toLowerCase().endsWith("." + format) ? base : base + "." + format;
  const mime = { md: "text/markdown", html: "text/html", json: "application/json" }[format];
  return await saveChatFile(filename, mime, chatExport(messages, title || "聊天记录", format)) ? "聊天记录已导出。" : undefined;
}

export type ClientPanel = { name: "sessions" | "history" | "prompt" | "save" | "topic" | "skin" | "indicator"; args: string };

export function ClientCommandPanel({ panel, messages, topics, profile, topic, display, canCreateTopic, onClose, onSelectTopic, onPrompt, onSubmitPrompt, onCommand }: {
  panel: ClientPanel; messages: Message[]; topics: Topic[]; profile?: string; topic?: Topic; display: DisplaySettings;
  canCreateTopic: boolean; onClose: () => void; onSelectTopic: (id: string) => void; onPrompt: (value: string) => void; onSubmitPrompt: (value: string) => Promise<void>; onCommand: (command: string) => void;
}) {
  const { styles } = useTheme();
  const [busy, setBusy] = useState(false);
  const submitting = useRef(false);
  const [error, setError] = useState<string>();
  const [input, setInput] = useState(panel.args);
  const titles = { sessions: "切换话题", history: "聊天记录", prompt: "编辑消息", save: "导出聊天记录", topic: "当前话题", skin: "App 外观", indicator: "回复指示样式" };
  const candidates = matchingTopics(topics, profile, input);
  return <ComposerSheet title={titles[panel.name]} busy={busy} onClose={onClose}>
    {error && <Text accessibilityLiveRegion="polite" style={styles.muted}>{error}</Text>}
    {panel.name === "sessions" ? <>
      <Field value={input} onChangeText={setInput} placeholder="搜索话题名称或编号" accessibilityLabel="搜索当前配置档案的话题" />
      <ScrollView keyboardShouldPersistTaps="handled">
        {candidates.map((item) => <PickerRow key={item.topic_id} title={item.title} selected={item.topic_id === topic?.topic_id} disabled={false}
          onPress={() => onSelectTopic(item.topic_id)} />)}
        {!candidates.length && <Text style={styles.muted}>没有匹配的话题。</Text>}
      </ScrollView>
    </> : panel.name === "history" ? <ScrollView>
      {messages.map((message) => <Text key={message.message_id} selectable style={styles.text}>
        {(display.timestamps && messageTime(message) ? "[" + messageTime(message) + "] " : "") +
          (message.role === "user" ? "你" : "Hermes") + "\n" + [message.text, ...(message.attachments ?? []).map((file) => "附件 · " + file.name)].filter(Boolean).join("\n") + "\n"}
      </Text>)}
      {!messages.length && <Text style={styles.muted}>此话题还没有聊天记录。</Text>}
    </ScrollView> : panel.name === "prompt" ? <>
      <Field value={input} multiline autoFocus onChangeText={setInput} accessibilityLabel="编辑消息正文" placeholder="输入消息" style={{ minHeight: 140, maxHeight: 320 }} />
      <Action title="发送" primary disabled={busy || !input.trim()} onPress={() => {
        if (submitting.current) return;
        submitting.current = true;
        setBusy(true); setError(undefined);
        void onSubmitPrompt(input).catch((failure: unknown) => setError(failure instanceof Error ? failure.message : "未能发送消息。"))
          .finally(() => { submitting.current = false; setBusy(false); });
      }} />
      <Action title="带入输入框" disabled={busy || !input.trim()} onPress={() => onPrompt(input)} />
    </> : panel.name === "topic" ? <>
      {topic && <Text selectable style={styles.text}>{topic.title + "\n" + topic.topic_id}</Text>}
      <Action title="浏览当前档案的话题" onPress={() => onCommand("/sessions")} />
      <Action title="新建话题" disabled={!canCreateTopic} onPress={() => onCommand("/clear")} />
    </> : <ScrollView>
      {panel.name === "save" && <Text style={styles.muted}>{exportScope}</Text>}
      {(panel.name === "save" ? ["md", "json", "html"] : panel.name === "skin" ? ["system", "light", "dark"] : ["ascii", "emoji", "kaomoji", "unicode"]).map((choice) =>
        <PickerRow key={choice} title={({ system: "跟随系统", light: "浅色", dark: "深色", md: "Markdown" } as Record<string, string>)[choice] ?? choice}
          selected={panel.name === "skin" ? choice === (display.skin ?? "system") : panel.name === "indicator" && choice === display.indicator}
          disabled={false} onPress={() => onCommand("/" + panel.name + " " + choice)} />)}
    </ScrollView>}
  </ComposerSheet>;
}
