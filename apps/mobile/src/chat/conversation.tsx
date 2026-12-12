import { randomUUID } from "expo-crypto";
import { openBrowserAsync, WebBrowserPresentationStyle } from "expo-web-browser";
import { useCallback, useEffect, useRef, useState, type ComponentRef, type ReactNode } from "react";
import { ActivityIndicator, Image, Keyboard, KeyboardAvoidingView, Platform, Pressable, ScrollView, StyleSheet, Text, View, useWindowDimensions } from "react-native";
import Animated from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { MAX_ATTACHMENTS, type AttachmentUpload, type Message, type NativeCommand, type Profile, type SessionStatus, type Skill, type Topic } from "@hermes-mobile/protocol";
import type { Session } from "../auth/session";
import type { Pending, useWorkspace } from "../sync/use-workspace";
import { haptic } from "../ui/haptics";
import { useAlert } from "../ui/alerts";
import { useReduceMotion } from "../ui/motion";
import { profileLabel } from "../ui/text";
import { Action, CloseButton, Field, Icon, Notice, useTheme } from "../ui/theme";
import { AssistantStreamBorder } from "./assistant-stream-border";
import { uploadImageUri } from "./attachment-content";
import { pickAttachments } from "./attachments";
import { AttachmentMenu, ComposerMenu, ReasoningMenu, reasoningLabels } from "./composer-menu";
import { clientCommandName, clientUnavailableReason, matchingTopics, runsOnDevice } from "./client-commands";
import { BatteryLabel, changeDisplay, ClientCommandPanel, clipboardAttachment, copyResponse, deviceCommandAvailable, exportChat, type ClientPanel } from "./client-actions";
import { NousLogin } from "./nous-login";
import { ModelPicker } from "./model-picker";
import { NativeCommandSheet } from "./native-command";
import { SettingsDrawer } from "./settings-drawer";
import { useSpeechInput } from "./use-speech-input";
import { ConversationTranscript, transcriptGutter, type TranscriptHandle, type TranscriptProps } from "./conversation-transcript";

export { ConversationTranscript };

const touchSize = Platform.OS === "android" ? 48 : 44;
const tokenCount = new Intl.NumberFormat("en-US");
const profileReasoningLabel = "跟随配置档案";

function quoteMessage(message: Message) {
  const author = message.role === "user" ? "你" : "Hermes";
  const lines = [message.text, ...(message.attachments ?? []).map((file) => "附件 · " + file.name)];
  return "> " + author + "：" + lines.filter(Boolean).join("\n").replace(/\r\n?|\n/gu, "\n> ") + "\n\n";
}

function ConversationStatus({ status, contextPercent, reasoningLabel, battery, busyMark }: {
  status?: SessionStatus; contextPercent?: number; reasoningLabel: string; battery?: boolean; busyMark?: string;
}) {
  const { colors } = useTheme();
  const { width } = useWindowDimensions();
  const [expanded, setExpanded] = useState(false);
  const scroll = useRef<ComponentRef<typeof ScrollView>>(null);
  const revealCounts = useRef(false);
  const visibleReasoning = width < 360 && reasoningLabel === profileReasoningLabel ? "默认" : reasoningLabel;
  const usage = status?.context_usage;
  const estimate = usage?.estimated ? "约" : "";
  const percentage = contextPercent === undefined ? undefined
    : estimate + (contextPercent > 0 && contextPercent < 1 ? "<1%" : `${Math.floor(contextPercent)}%`);
  const context = percentage ? `上下文 ${percentage}` : "上下文用量";
  const counts = usage && expanded
    ? `${estimate}${tokenCount.format(usage.used)}${usage.max ? "/" + tokenCount.format(usage.max) : ""} tokens`
    : undefined;
  const labelStyle = [chat.statusText, { color: colors.muted }];
  return (
    <ScrollView ref={scroll} horizontal showsHorizontalScrollIndicator={false} bounces={false} keyboardShouldPersistTaps="handled"
      style={chat.statusScroll} contentContainerStyle={chat.headerStatus}>
      <View accessible accessibilityLabel={`模型 ${status?.model ?? "未知"}，思考 ${reasoningLabel}`} style={chat.statusItems}>
        <Text numberOfLines={1} style={labelStyle}>{status?.model ?? "模型 —"}</Text>
        <Text numberOfLines={1} style={labelStyle}>{`思考 ${visibleReasoning}`}</Text>
      </View>
      {usage ? <Pressable accessibilityRole="button" accessibilityState={{ expanded }}
        accessibilityLabel={counts ? `${context}，${counts}` : context}
        accessibilityHint={expanded ? "收起详细用量" : "展开详细用量"}
        onPress={() => { revealCounts.current = !expanded; setExpanded(!expanded); }} hitSlop={4} style={chat.contextUsage}>
        <Text numberOfLines={1} style={[chat.statusText, { color: colors.accent }]}>{percentage ?? "上下文"}</Text>
        {counts && <Text numberOfLines={1} style={labelStyle} onLayout={() => {
          if (revealCounts.current) {
            revealCounts.current = false;
            scroll.current?.scrollToEnd({ animated: false });
          }
        }}>{counts}</Text>}
      </Pressable> : <Text accessibilityLabel="上下文用量未知" numberOfLines={1} style={labelStyle}>—</Text>}
      {busyMark && <Text accessibilityLabel="正在处理" numberOfLines={1} style={labelStyle}>{busyMark}</Text>}
      {Platform.OS === "web" && battery && <BatteryLabel style={chat.statusText} />}
    </ScrollView>
  );
}

export function Conversation({
  id, topic, newProfileId, workspace, session, draft, onDraftChange, attachments, onAttachmentsChange,
  settingsOpen, modelSettingsOpen, onBackToSettings, settingsProfile, onCloseSettings, targetMessageId, settingsNavigation, applicationSettings, renderHeader, renderTranscript, paging = false, onSwitchBlockedChange, onOpenTopic, onExitChat,
}: {
  id: string;
  topic?: Topic;
  newProfileId?: string;
  targetMessageId?: string;
  workspace: ReturnType<typeof useWorkspace>;
  session: Session;
  draft: string;
  attachments: AttachmentUpload[];
  settingsOpen: boolean;
  modelSettingsOpen: boolean;
  onBackToSettings: () => void;
  settingsProfile?: Profile;
  onCloseSettings: () => void;
  settingsNavigation?: React.ReactNode;
  applicationSettings?: React.ReactNode;
  renderHeader?: (status: ReactNode, contextPercent?: number) => ReactNode;
  renderTranscript?: (props: TranscriptProps) => ReactNode;
  paging?: boolean;
  onSwitchBlockedChange?: (blocked: boolean) => void;
  onOpenTopic?: (topicId: string, prefill?: string) => void;
  onExitChat?: () => void;
  onDraftChange: (value: string) => void;
  onAttachmentsChange: (value: AttachmentUpload[]) => void;
}) {
  const { colors, styles } = useTheme();
  const { alert } = useAlert();
  const reduced = useReduceMotion();
  const { top: safeAreaTop } = useSafeAreaInsets();
  const [sending, setSending] = useState(false);
  const [recovering, setRecovering] = useState(false);
  const recoveryInFlight = useRef(false);
  const transcript = useRef<TranscriptHandle>(null);
  const attachTranscript = useCallback((handle: TranscriptHandle | null) => { transcript.current = handle; }, []);
  const enqueueing = useRef(false);
  const [stopping, setStopping] = useState(false);
  const [draftFocused, setDraftFocused] = useState(false);
  const [sendFocused, setSendFocused] = useState(false);
  const [menu, setMenu] = useState<"commands" | "skills" | "reasoning" | "attachments">();
  const [picking, setPicking] = useState(false);
  const choosingAttachment = useRef(false);
  const [error, setError] = useState<string>();
  const [clientPanel, setClientPanel] = useState<ClientPanel>();
  const [login, setLogin] = useState(false);
  const [redraw, setRedraw] = useState(0);
  const [clientBusy, setClientBusy] = useState(false);
  const clientInFlight = useRef(false);
  const profileId = topic?.profile_id ?? newProfileId;

  const [modelPicker, setModelPicker] = useState<boolean | string>(false);
  const [settingsBusy, setSettingsBusy] = useState(false);
  const [commandNotice, setCommandNotice] = useState<string>();
  const [composerId, setComposerId] = useState(id);
  if (composerId !== id) {
    setComposerId(id);
    setDraftFocused(false);
    setSendFocused(false);
    setError(undefined);
    setCommandNotice(undefined);
  }
  const [openingSkills, setOpeningSkills] = useState(false);
  const commandOpen = useRef(false);
  const [nativeCommand, setNativeCommand] = useState<{ command: string; requestId: string }>();
  const interruptId = useRef<string>(undefined);
  const messages = workspace.detail?.messages ?? [];
  const pending = workspace.pending
    .filter((item) => item.topic_id === id && !messages.some((message) => message.submission_id === item.submission_id))
    .sort((a, b) => a.created_at - b.created_at);
  const canWrite = !paging && (topic?.status === "ready" || (!!newProfileId && topic?.status !== "error"));
  const speech = useSpeechInput(id, canWrite && !picking, draft, onDraftChange);
  const clientAvailable = useCallback((name: string) => {
    if (name === "wake") return speech.available;
    if (name === "login") return workspace.nous_login_supported === true && !!profileId;
    if ((name === "paste" || name === "image") && workspace.attachments_supported !== true) return false;
    if (["sessions", "resume", "clear", "topic"].includes(name)) return !!onOpenTopic && !!profileId;
    if (name === "quit") return !!onExitChat;
    return deviceCommandAvailable(name);
  }, [speech.available, workspace.nous_login_supported, workspace.attachments_supported, profileId, onOpenTopic, onExitChat]);
  const canSend = canWrite && workspace.ready && !sending && !picking;
  const canControl = !paging && workspace.network === "online" && workspace.connector_online === true;
  const canEdit = canSend && !speech.busy && !clientBusy && !openingSkills;
  const isModelCommand = !attachments.length && draft.trim().toLowerCase() === "/model";
  const isNativeCommand = /^\/[a-z0-9][a-z0-9_-]*(?:\s|$)/iu.test(draft.trim());
  const canRunDraftCommand = canControl || runsOnDevice(draft);
  const activeSubmission = workspace.activity === "idle" ? undefined
    : messages.find((message) => message.role === "user" && message.status === "streaming")?.submission_id;
  const running = Boolean(activeSubmission);
  const topicBusy = sending || pending.some((item) => !item.error) || messages.some((message) => message.role === "user" &&
    ["accepted", "queued", "streaming"].includes(message.status));
  const reasoning = topic?.reasoning_effort ?? null;
  const reasoningStatus = topic?.reasoning_status;
  const reasoningLegacy = canControl && workspace.reasoning_supported !== true;
  const reasoningBlocked = reasoningLegacy && (reasoningStatus !== undefined || reasoning !== null);
  const attachmentsBlocked = canControl && workspace.attachments_supported !== true;
  const sendDisabled = !canSend || (!draft.trim() && !attachments.length && !speech.busy) || (!!attachments.length && attachmentsBlocked)
    || clientBusy || (isNativeCommand ? !canRunDraftCommand : reasoningBlocked);
  const speechVisible = !draft.length || speech.busy;
  const speechDisabled = !speechVisible || sending || speech.state === "stopping" || (!speech.busy && (!canWrite || picking || openingSkills));
  const attachmentDisabled = !canWrite || picking || sending || attachments.length >= MAX_ATTACHMENTS;
  const reasoningUnavailable = !canControl ? "重新连接 Hermes 后即可切换思考强度。"
    : reasoningLegacy ? "更新服务端和连接器后即可切换思考强度。"
    : topicBusy ? "请等待当前消息处理完成，再切换思考强度。" : undefined;
  const reasoningLabel = reasoningBlocked ? "不可用"
    : reasoningStatus === "pending" ? "切换中" : reasoningStatus === "unknown" ? "待确认"
    : reasoning !== null ? reasoningLabels[reasoning] : topic || newProfileId ? profileReasoningLabel : "—";
  const sessionStatus = workspace.sessionStatus?.topicId === id ? workspace.sessionStatus.status : undefined;
  const showStatus = workspace.displaySettings?.statusbar !== false;
  const usage = sessionStatus?.context_usage;
  const contextPercent = showStatus && usage?.max ? usage.used * 100 / usage.max : undefined;
  const reportedEffort = !reasoningBlocked && !reasoningStatus ? sessionStatus?.reasoning_effort : undefined;
  const currentProfile = workspace.profiles.find((item) => item.profile_id === (topic?.profile_id ?? newProfileId));
  const switchBlocked = speech.busy || picking || sending || recovering || openingSkills || !!nativeCommand
    || settingsOpen || !!menu || !!modelPicker || !!clientPanel || clientBusy || login;
  useEffect(() => {
    onSwitchBlockedChange?.(switchBlocked);
    return () => onSwitchBlockedChange?.(false);
  }, [onSwitchBlockedChange, switchBlocked]);

  useEffect(() => {
    Keyboard.dismiss();
  }, [id]);

  function recoverStream() {
    alert("恢复会话", "将当前会话归档后重新连接。历史记录、草稿和待发消息会保留。", [
      { text: "取消", style: "cancel" },
      { text: "恢复", onPress: () => {
        if (recoveryInFlight.current) return;
        recoveryInFlight.current = true;
        setRecovering(true);
        void workspace.setTopicArchived(id, true).catch((failure: unknown) => {
          setError(failure instanceof Error ? failure.message : "无法恢复会话，请重试。");
        }).finally(() => { recoveryInFlight.current = false; setRecovering(false); });
      } },
    ]);
  }

  const openLink = useCallback((url: string) => {
    haptic("light");
    Keyboard.dismiss();
    setError(undefined);
    void openBrowserAsync(url, {
      dismissButtonStyle: "close",
      presentationStyle: WebBrowserPresentationStyle.PAGE_SHEET,
      createTask: false,
      toolbarColor: colors.surface,
      controlsColor: colors.foreground,
      windowFeatures: { noopener: true, noreferrer: true },
    }).catch(() => { haptic("error"); setError("无法打开网页，请重试。"); });
  }, [colors.foreground, colors.surface, setError]);

  useEffect(() => {
    interruptId.current = undefined;
  }, [activeSubmission]);

  async function addAttachments(kind: "image" | "file") {
    if (choosingAttachment.current) return;
    choosingAttachment.current = true;
    setError(undefined);
    setPicking(true);
    try {
      // Keep the sheet mounted while iOS presents its system picker.
      const selected = await pickAttachments(kind, attachments);
      setMenu(undefined);
      if (selected.length) {
        onAttachmentsChange([...attachments, ...selected]);
        haptic("selection");
      }
    } catch (failure) {
      haptic("error");
      setMenu(undefined);
      setError(failure instanceof Error ? failure.message : "无法读取所选附件。");
    } finally {
      choosingAttachment.current = false;
      setPicking(false);
    }
  }

  const stop = useCallback(async () => {
    if (stopping) return;
    if (!activeSubmission || !canControl) {
      setCommandNotice(!activeSubmission ? "当前没有正在生成的回复。" : "连接 Hermes 后可停止回复。");
      return;
    }
    const request_id = interruptId.current ?? randomUUID();
    interruptId.current = request_id;
    setStopping(true);
    setError(undefined);
    setCommandNotice("正在请求停止回复…");
    try {
      await workspace.call(`/topics/${id}/interrupt`, {
        method: "POST", body: { request_id, submission_id: activeSubmission },
      });
      setCommandNotice("已请求停止回复。");
      await workspace.syncWorkspace();
    } catch (failure) {
      haptic("error");
      setCommandNotice(undefined);
      setError(failure instanceof Error ? failure.message : "无法确认停止请求是否生效。");
    } finally {
      setStopping(false);
    }
  }, [activeSubmission, canControl, id, setCommandNotice, setError, setStopping, stopping, workspace]);

  const openMenu = useCallback(async (kind: "skills" | "commands") => {
    if (openingSkills) return;
    setOpeningSkills(true);
    setMenu(undefined);
    setError(undefined);
    try {
      if (canControl && newProfileId && topic?.status !== "ready") await workspace.prepareTopic(id, newProfileId);
      setMenu(kind);
    } catch (failure) {
      haptic("error");
      setError(failure instanceof Error ? failure.message : "无法加载 Hermes 菜单。");
    } finally {
      setOpeningSkills(false);
    }
  }, [canControl, id, newProfileId, openingSkills, setError, setMenu, setOpeningSkills, topic, workspace]);

  async function runClient(name: string, args: string, raw: string) {
    if (!clientAvailable(name)) throw new Error(clientUnavailableReason(name));
    if (["clear", "history", "redraw", "palette", "image", "paste", "quit", "login"].includes(name) && args) {
      throw new Error("/" + name + " 在 App 中请不带参数执行。");
    }
    if (name === "clear" || (name === "topic" && args === "new")) {
      alert("清屏并新建会话", "将打开一个新的 Hermes 会话，原话题可以从列表中恢复。", [
        { text: "取消", style: "cancel" }, { text: "新建", onPress: () => {
          const newId = randomUUID();
          if (clientInFlight.current || !profileId) return;
          clientInFlight.current = true; setClientBusy(true);
          void workspace.prepareTopic(newId, profileId).then(() => onOpenTopic?.(newId))
            .catch((failure: unknown) => setError(failure instanceof Error ? failure.message : "无法新建会话。"))
            .finally(() => { clientInFlight.current = false; setClientBusy(false); });
        } },
      ]);
    } else if (name === "resume" || name === "sessions" || (name === "topic" && args === "list")) {
      const query = name === "topic" ? "" : args;
      const rows = matchingTopics(workspace.topics, profileId, query);
      const exact = rows.filter((row) => row.topic_id === query || row.title.toLowerCase() === query.toLowerCase());
      if (query && exact.length === 1) onOpenTopic?.(exact[0].topic_id);
      else setClientPanel({ name: "sessions", args: query });
    } else if (name === "topic") {
      if (args && args !== "id") throw new Error("App 话题支持 list、new 和 id。");
      setClientPanel({ name: "topic", args: "" });
    } else if (name === "prompt") {
      setClientPanel({ name, args: args || (draft.trim() === raw.trim() ? "" : draft) });
    } else if (name === "history") {
      const snapshot = workspace.detail?.history_cursor
        ? { topicId: id, messages: (await workspace.readFullTopic(id)).messages } : undefined;
      setClientPanel({ name, args, snapshot });
    } else if (!args && (name === "save" || name === "skin" || name === "indicator")) {
      setClientPanel({ name, args });
    } else if (name === "save") {
      if (!workspace.detail || workspace.detail.topic.topic_id !== id) throw new Error("请等聊天记录加载完成后导出。");
      const detail = workspace.detail.history_cursor ? await workspace.readFullTopic(id) : workspace.detail;
      const result = await exportChat(detail.messages, detail.topic.title, args);
      setCommandNotice(result && detail.history_cursor ? "仅导出了本地已有的记录，部分历史消息尚未下载。" : result);
    } else if (name === "copy") {
      const topicMessages = workspace.detail?.history_cursor ? (await workspace.readFullTopic(id)).messages : messages;
      setCommandNotice(await copyResponse(topicMessages, args));
    } else if (name === "paste") {
      if (attachmentsBlocked) throw new Error("当前连接器不支持图片附件。");
      onAttachmentsChange([...attachments, await clipboardAttachment(attachments)]);
    } else if (name === "image") {
      if (attachmentsBlocked) throw new Error("当前连接器不支持图片附件。");
      await addAttachments("image");
    } else if (name === "redraw") setRedraw((value) => value + 1);
    else if (name === "palette") await openMenu("commands");
    else if (name === "quit") onExitChat?.();
    else if (name === "login") setLogin(true);
    else if (name === "wake") {
      if (args === "status") setCommandNotice(speech.wake ? "前台语音唤醒已开启。" : "前台语音唤醒已关闭。");
      else if (args === "off" || (!args && speech.wake)) speech.cancel();
      else if (args === "on" || !args) {
        if (!speech.wake) await speech.start(draft.trim() === raw.trim() ? "" : draft);
      } else throw new Error("请选择 on、off 或 status。");
    }
    else setCommandNotice(await changeDisplay(name, args, workspace.displaySettings ?? {}, workspace.setDisplaySettings));
  }

  function runCommand(command: string) {
    if (commandOpen.current || paging) return;
    if (!canControl && !runsOnDevice(command)) { setError("请连接 Hermes 后执行此命令。"); return; }
    setMenu(undefined);
    setError(undefined);
    setCommandNotice(undefined);
    setClientPanel(undefined);
    const name = command.trim().toLowerCase();
    const match = /^\/([a-z0-9_-]+)(?:[ \t]+([\s\S]*))?$/iu.exec(command.trim());
    const local = match && clientCommandName(match[1]);
    if (local) {
      if (clientInFlight.current) return;
      clientInFlight.current = true; setClientBusy(true);
      void runClient(local, match[2]?.trim() ?? "", command)
        .catch((failure: unknown) => setError(failure instanceof Error ? failure.message : "命令未完成。"))
        .finally(() => { clientInFlight.current = false; setClientBusy(false); });
      return;
    }
    if (name === "/stop") {
      void stop();
    } else if (name === "/skills") {
      void openMenu("skills");
    } else if (/^\/model(?:\s|$)/u.test(name)) {
      setModelPicker(name === "/model" ? true : command);
    } else if (name === "/reasoning" && workspace.reasoning_supported === true) {
      setMenu("reasoning");
    } else {
      commandOpen.current = true;
      setNativeCommand({ command, requestId: randomUUID() });
    }
  }

  async function enqueueText(text: string) {
    const submissionId = randomUUID();
    await workspace.enqueue({ submission_id: submissionId, topic_id: id, text, created_at: Date.now(),
      ...(attachments.length && { attachments }),
      ...(newProfileId && { profile_id: newProfileId }) });
    // The outbox clears the exact draft version atomically with enqueue.
    // A second clear here could erase edits received while the write was in flight.
    setCommandNotice(undefined);
    transcript.current?.focusSubmission(id, submissionId);
  }

  async function send() {
    if (enqueueing.current || sendDisabled) return;
    enqueueing.current = true;
    setSending(true);
    setError(undefined);
    try {
      const finalDraft = await speech.stop();
      if (finalDraft === null) return;
      const text = finalDraft.trim();
      const native = /^\/[a-z0-9][a-z0-9_-]*(?:\s|$)/iu.test(text);
      if ((!text && !attachments.length) || (native ? !canControl && !runsOnDevice(text) : reasoningBlocked)) return;
      if (native && attachments.length) {
        setError("命令不能附带文件，请先移除附件。");
        return;
      }
      haptic(native ? "light" : "medium");
      if (native) {
        Keyboard.dismiss();
        if (!clientCommandName(text.slice(1).split(/\s+/u, 1)[0]) && newProfileId && topic?.status !== "ready") {
          await workspace.prepareTopic(id, newProfileId);
        }
        runCommand(finalDraft.trimStart());
        onDraftChange("");
        return;
      }
      await enqueueText(text);
    } catch (failure) {
      haptic("error");
      setError(failure instanceof Error ? failure.message : "无法保存消息。");
    } finally {
      enqueueing.current = false;
      setSending(false);
    }
  }

  function selectSkill(skill: Skill) {
    setMenu(undefined);
    onDraftChange(`请先用 skill_view 加载技能 ${JSON.stringify(skill.name)}，再处理以下任务。\n\n${draft}`);
  }

  function editPending(item: Pending) {
    if (!canEdit || !item.error || item.topic_id !== id) return;
    const restore = () => {
      if (enqueueing.current) return;
      enqueueing.current = true;
      setSending(true);
      setError(undefined);
      void workspace.editPending(item).catch((failure: unknown) => {
        haptic("error");
        setError(failure instanceof Error ? failure.message : "无法恢复未发送的消息。");
      }).finally(() => { enqueueing.current = false; setSending(false); });
    };
    if (draft || attachments.length) {
      alert("替换当前草稿？", "将用未发送的消息和附件替换输入框中的内容。", [
        { text: "取消", style: "cancel" }, { text: "替换", style: "destructive", onPress: restore },
      ]);
    } else restore();
  }

  async function branchTopic() {
    if (!canControl || topicBusy || clientInFlight.current) return;
    clientInFlight.current = true;
    setClientBusy(true);
    setError(undefined);
    try {
      const commands = await workspace.call<NativeCommand[]>("/topics/" + id + "/commands");
      if (!commands.some((command) => command.name === "branch" && command.supported)) {
        throw new Error("当前 Hermes 会话不支持创建分支。");
      }
      runCommand("/branch");
    } catch (failure) {
      haptic("error");
      setError(failure instanceof Error ? failure.message : "无法读取 Hermes 命令。");
    } finally {
      clientInFlight.current = false;
      setClientBusy(false);
    }
  }

  const modelSelection = modelPicker && <ModelPicker
    command={typeof modelPicker === "string" ? modelPicker : undefined}
    embedded={settingsOpen}
    onBusyChange={setSettingsBusy}
    profileLabel={currentProfile ? profileLabel(currentProfile) : undefined}
    enabled={canControl && !topicBusy}
    unavailable={topicBusy ? "请等待当前回复结束，再切换模型。"
      : !canControl ? "重新连接 Hermes 后即可选择模型。" : undefined}
    onClose={() => setModelPicker(false)}
    onRequest={async (requestId, selection, signal) => {
      if (newProfileId && topic?.status !== "ready") await workspace.prepareTopic(id, newProfileId, signal);
      return workspace.requestModel(id, requestId, selection, signal);
    }}
    onSelected={({ selection, type }, global) => {
      setModelPicker(false);
      setCommandNotice(type === "deferred" ? `模型切换已排队 · ${selection.model}`
        : global ? `已选择并设为默认模型 · ${selection.model}` : `已选择模型 · ${selection.model}`);
    }}
  />;

  const reasoningSelection = menu === "reasoning" && <ReasoningMenu embedded={settingsOpen}
    effort={reasoningStatus || reasoningBlocked ? undefined : reasoning}
    status={reasoningStatus} unavailable={reasoningUnavailable}
    onBusyChange={setSettingsBusy} onClose={() => setMenu(undefined)}
    onRequest={async (requestId, effort, signal) => {
      if (newProfileId && topic?.status !== "ready") await workspace.prepareTopic(id, newProfileId, signal);
      return workspace.requestReasoning(id, requestId, effort, signal);
    }} />;

  const transcriptProps: TranscriptProps = { id, topic, newProfileId, workspace, session, targetMessageId,
    onQuote: canEdit ? (message) => onDraftChange(quoteMessage(message) + draft) : undefined,
    onEditPending: canEdit ? editPending : undefined,
    ref: attachTranscript, onOpenLink: openLink, onError: setError, onRecover: recoverStream, recovering };
  // eslint-disable-next-line react-hooks/refs -- The slot only forwards the callback ref to the transcript; it never reads it.
  const transcriptView = renderTranscript ? renderTranscript(transcriptProps) : <ConversationTranscript {...transcriptProps} />;

  return (
    <KeyboardAvoidingView style={styles.frame} behavior={Platform.OS === "web" ? undefined : "padding"}
      keyboardVerticalOffset={safeAreaTop}>
      {renderHeader?.(showStatus && <ConversationStatus key={id} status={sessionStatus} contextPercent={contextPercent}
        reasoningLabel={reportedEffort ? reasoningLabels[reportedEffort] : reasoningLabel}
        battery={workspace.displaySettings?.battery} busyMark={running && workspace.displaySettings?.indicator
          ? ({ ascii: "[...]", emoji: "⏳", kaomoji: "(・ω・)", unicode: "◌" })[workspace.displaySettings.indicator] : undefined} />, contextPercent)}
      {menu === "attachments" ? (
        <AttachmentMenu busy={picking} onClose={() => setMenu(undefined)} onPick={(kind) => void addAttachments(kind)} />
      ) : menu && menu !== "reasoning" && (
        <ComposerMenu kind={menu} id={id} call={workspace.call}
          profile={workspace.profiles.find((item) => item.profile_id === (topic?.profile_id ?? newProfileId))?.label}
          connected={canControl} clientAvailable={clientAvailable}
          reasoningSupported={workspace.reasoning_supported === true}
          onClose={() => setMenu(undefined)}
          onCommand={runCommand}
          onSkill={selectSkill} />
      )}
      {clientPanel && <ClientCommandPanel key={clientPanel.name + ":" + clientPanel.args} panel={clientPanel} topic={topic}
        messages={clientPanel.name === "history" && clientPanel.snapshot?.topicId === id ? clientPanel.snapshot.messages : messages}
        topics={workspace.topics} profile={profileId} display={workspace.displaySettings ?? {}}
        canCreateTopic={canControl} onClose={() => setClientPanel(undefined)} onSelectTopic={(next) => { setClientPanel(undefined); onOpenTopic?.(next); }}
        onPrompt={(value) => { setClientPanel(undefined); onDraftChange(value); }}
        onSubmitPrompt={async (value) => {
          if (!canSend || reasoningBlocked || (attachments.length && attachmentsBlocked)) throw new Error("当前会话暂时不能发送消息。");
          if (/^\/[a-z0-9][a-z0-9_-]*(?:\s|$)/iu.test(value.trim())) {
            if (attachments.length) throw new Error("请移除附件后执行命令。");
            if (!canControl && !runsOnDevice(value)) throw new Error("请连接 Hermes 后执行此命令。");
            setClientPanel(undefined); runCommand(value.trimStart());
          } else { await enqueueText(value.trim()); setClientPanel(undefined); }
        }} onCommand={runCommand} />}
      {login && profileId && <NousLogin key={profileId} profileId={profileId} call={workspace.call} onOpenLink={openLink} onClose={() => setLogin(false)} />}
      {nativeCommand && <NativeCommandSheet key={nativeCommand.requestId} {...nativeCommand} onOpenLink={openLink} onPrefill={onDraftChange} onOpenTopic={onOpenTopic}
        onClose={() => { commandOpen.current = false; setNativeCommand(undefined); }}
        onRequest={(requestId, command, signal, approval, confirmationId) => workspace.requestNativeCommand(id, requestId, command, signal, approval, confirmationId)} />}
      <View key={redraw} style={styles.frame}>{transcriptView}</View>
      <View pointerEvents={paging ? "none" : "auto"} style={[chat.column, chat.composer, { borderTopColor: colors.edge }]}>
        {(error ?? speech.error) && <Notice>{error ?? speech.error}</Notice>}
        {speech.wake && <Action compact icon="stop" title={speech.wake === "waiting" ? "等待「嘿 Hermes」（一分钟） · 停止监听" : "正在听写 · 结束听写"}
          onPress={() => { if (speech.wake === "waiting") speech.cancel(); else void speech.stop(); }} />}
        {commandNotice && <Text accessibilityLiveRegion="polite" style={styles.muted}>{commandNotice}</Text>}
        {isModelCommand && !canControl && <Text style={styles.muted}>连接 Hermes 后即可选择模型。</Text>}
        {isNativeCommand && !isModelCommand && !canRunDraftCommand && <Text style={styles.muted}>连接 Hermes 后即可执行命令。</Text>}
        {reasoningBlocked && <Text accessibilityLiveRegion="polite" style={styles.muted}>更新 Hermes 连接器后可继续发送。</Text>}
        {!!attachments.length && attachmentsBlocked && <Notice>更新服务端和连接器后可发送附件。</Notice>}
        <ScrollView horizontal accessibilityLabel="会话操作" keyboardShouldPersistTaps="handled"
          showsHorizontalScrollIndicator={false} style={chat.toolbarScroll} contentContainerStyle={chat.toolbar}>
          <Action compact icon="command" title="命令" disabled={!canWrite || speech.busy || openingSkills || sending || clientBusy} onPress={() => { Keyboard.dismiss(); void openMenu("commands"); }} />
          <Action compact icon="skill" title={openingSkills ? "正在加载技能…" : "技能"}
            disabled={!canWrite || speech.busy || openingSkills || sending || clientBusy || (topic?.status !== "ready" && !canControl)}
            onPress={() => { Keyboard.dismiss(); void openMenu("skills"); }} />
          {running && (
            <Action compact title={stopping ? "停止中…" : "停止回复"} icon="stop"
              feedback="warning"
              accessibilityLabel={stopping ? "正在请求停止回复" : undefined} disabled={!canControl || stopping} onPress={() => void stop()} />
          )}
          {topic?.status === "ready" && workspace.native_commands_supported && onOpenTopic && (
            <Action compact icon="process" title="创建分支" disabled={!canControl || !canEdit || topicBusy}
              onPress={() => { Keyboard.dismiss(); void branchTopic(); }} />
          )}
          {!!messages.length && <Action compact icon="download" title="导出 Markdown" disabled={!canEdit}
            onPress={() => { Keyboard.dismiss(); runCommand("/save md"); }} />}
        </ScrollView>
        {!!attachments.length && (
          <ScrollView horizontal keyboardShouldPersistTaps="handled" showsHorizontalScrollIndicator={false}
            style={chat.toolbarScroll} contentContainerStyle={chat.attachmentTray}>
            {attachments.map((item, index) => {
              const uri = uploadImageUri(item);
              const remove = <CloseButton accessibilityLabel={`移除附件 ${item.name}`} disabled={sending || picking}
                onPress={() => {
                  onAttachmentsChange(attachments.filter((_item, itemIndex) => itemIndex !== index));
                  setError(undefined);
                }} />;
              return uri ? (
                <View key={index}>
                  <Image source={{ uri }} resizeMode="cover" accessibilityLabel={item.name}
                    style={[chat.draftImage, { backgroundColor: colors.tint }]} />
                  <View style={chat.removeImage}>
                    <View style={[chat.removeImageBackground, { backgroundColor: colors.surface }]} />
                    {remove}
                  </View>
                </View>
              ) : (
                <View key={index} style={[chat.attachmentChip, { backgroundColor: colors.tint, borderColor: colors.edge }]}>
                  <Icon name="attachment" size={16} color={colors.accent} />
                  <Text numberOfLines={1} style={[styles.text, chat.attachmentName, chat.chipName]}>{item.name}</Text>
                  {remove}
                </View>
              );
            })}
          </ScrollView>
        )}
        <View style={chat.composerControls}>
          <View style={[chat.composerRow,
            { backgroundColor: colors.secondary, borderColor: draftFocused ? colors.accent : colors.edge }]}>
            {speech.state === "recording" && <AssistantStreamBorder variant="composer" />}
            <Pressable accessibilityRole="button" accessibilityLabel="添加附件"
              accessibilityState={{ disabled: attachmentDisabled, busy: picking, expanded: menu === "attachments" }}
              disabled={attachmentDisabled} onPress={() => { haptic("light"); Keyboard.dismiss(); setMenu("attachments"); }}
              style={({ pressed }) => [chat.iconButton, (pressed || attachmentDisabled) && styles.faded]}>
              {picking ? <ActivityIndicator size="small" color={colors.accent} /> : <Icon name="attachment" size={22} color={colors.accent} />}
            </Pressable>
            <View style={[chat.composerDivider, { backgroundColor: colors.edge }]} />
            <Field key={id}
              accessibilityLabel="消息"
              placeholder={speech.busy ? "正在聆听…" : attachments.length ? "添加描述…" : "发消息给 Hermes"}
              style={[chat.draft, !!renderTranscript && !draftFocused && { height: touchSize }]}
              multiline
              numberOfLines={Platform.OS === "web" ? 1 : undefined}
              editable={canWrite && !sending && !speech.busy}
              value={draft}
              onChangeText={onDraftChange}
              onFocus={() => setDraftFocused(true)}
              onBlur={() => setDraftFocused(false)}
            />
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="发送"
              accessibilityState={{ disabled: sendDisabled, busy: sending }}
              disabled={sendDisabled}
              onPress={() => void send()}
              onFocus={() => setSendFocused(true)}
              onBlur={() => setSendFocused(false)}
              style={[chat.sendButton, sendFocused && !sendDisabled && { borderColor: colors.accent }]}
            >
              {({ pressed }) => (
                <View style={[
                  chat.sendCircle,
                  !sendDisabled && { backgroundColor: colors.accentFill },
                  pressed && chat.pressed,
                ]}>
                  {sending ? <ActivityIndicator size="small" color={colors.muted} /> : (
                    <Icon name="send" size={22} color={sendDisabled ? colors.muted : colors.onAccent} />
                  )}
                </View>
              )}
            </Pressable>
          </View>
          {speech.available && <Animated.View
            pointerEvents={speechVisible ? "auto" : "none"}
            accessibilityElementsHidden={!speechVisible}
            importantForAccessibility={speechVisible ? "auto" : "no-hide-descendants"}
            style={[chat.speechButton, {
              transitionProperty: ["width", "marginLeft", "opacity", "transform"],
              transitionDuration: reduced ? 0 : 360,
              transitionTimingFunction: "ease-in-out",
              width: speechVisible ? touchSize : 0,
              marginLeft: speechVisible ? 8 : 0,
              opacity: speechVisible ? 1 : 0,
              transform: [{ translateX: speechVisible ? 0 : 8 }],
            }]}>
            <Pressable accessibilityRole="button"
              accessibilityLabel={speech.busy ? "停止语音输入" : "开始语音输入"}
              accessibilityState={{ disabled: speechDisabled, selected: speech.busy,
                busy: speech.state === "starting" || speech.state === "stopping" }}
              disabled={speechDisabled} onPress={() => {
                if (speechDisabled) return;
                haptic("light");
                Keyboard.dismiss();
                setMenu(undefined);
                setError(undefined);
                if (speech.busy) void speech.stop();
                else void speech.start();
              }}
              style={({ pressed }) => [chat.iconButton, (pressed || speechDisabled) && styles.faded]}>
              {speech.state === "starting" || speech.state === "stopping"
                ? <ActivityIndicator size="small" color={colors.error} />
                : <Icon name={speech.busy ? "stop" : "microphone"} size={22} color={speech.busy ? colors.error : colors.accent} />}
            </Pressable>
          </Animated.View>}
        </View>
      </View>
      {settingsOpen ? <SettingsDrawer busy={settingsBusy} modelsOpen={modelSettingsOpen} canWrite={canWrite}
        profile={profileId ? currentProfile : settingsProfile} request={workspace.call} model={sessionStatus?.model}
        reasoningLabel={reportedEffort ? reasoningLabels[reportedEffort] : reasoningLabel}
        onBackToSettings={onBackToSettings} onBackFromSelection={() => { setModelPicker(false); setMenu(undefined); }}
        settingsNavigation={settingsNavigation} applicationSettings={applicationSettings}
        onModel={() => setModelPicker(true)} onReasoning={() => setMenu("reasoning")}
        onClose={() => { setModelPicker(false); setMenu(undefined); onCloseSettings(); }}>
        {modelSelection || reasoningSelection || undefined}
      </SettingsDrawer> : modelSelection || reasoningSelection}
    </KeyboardAvoidingView>
  );
}

const chat = StyleSheet.create({
  column: { width: "100%", maxWidth: 768, alignSelf: "center", paddingHorizontal: transcriptGutter },
  composer: { paddingVertical: 8, borderTopWidth: StyleSheet.hairlineWidth, gap: 4 },
  toolbarScroll: { flexGrow: 0 },
  toolbar: { flexDirection: "row", flexWrap: "nowrap", alignItems: "center", gap: 6 },
  attachmentName: { flexShrink: 1, fontSize: 13 },
  attachmentTray: { gap: 6, paddingVertical: 3, alignItems: "center" },
  draftImage: { width: 100, height: 100, borderRadius: 12 },
  removeImage: { position: "absolute", top: 0, right: 0, alignItems: "center", justifyContent: "center" },
  removeImageBackground: { position: "absolute", width: 26, height: 26, borderRadius: 13 },
  attachmentChip: { flexDirection: "row", gap: 6, alignItems: "center", paddingStart: 10, borderRadius: 12, borderWidth: StyleSheet.hairlineWidth },
  chipName: { maxWidth: 140 },
  iconButton: { width: touchSize, height: touchSize, alignItems: "center", justifyContent: "center" },
  composerDivider: { height: 22, width: StyleSheet.hairlineWidth, marginBottom: (touchSize - 22) / 2 },
  composerControls: { flexDirection: "row", alignItems: "flex-end" },
  statusScroll: { flexGrow: 0 },
  headerStatus: { flexGrow: 1, flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 6, paddingHorizontal: 8 },
  statusItems: { flexDirection: "row", alignItems: "center", gap: 6 },
  contextUsage: { flexDirection: "row", alignItems: "center", gap: 3 },
  statusText: { fontSize: 10, lineHeight: 13, includeFontPadding: false, fontVariant: ["tabular-nums"] },
  speechButton: { flexShrink: 0, marginBottom: 4, overflow: "hidden" },
  composerRow: {
    flex: 1,
    minWidth: 0,
    flexDirection: "row",
    alignItems: "flex-end",
    borderRadius: 24,
    borderWidth: StyleSheet.hairlineWidth,
    minHeight: touchSize + 8,
    paddingHorizontal: 3,
    paddingVertical: 3,
  },
  draft: {
    ...(Platform.OS === "web" && { fieldSizing: "content" }),
    flex: 1,
    minHeight: touchSize,
    maxHeight: 120,
    fontSize: 17,
    lineHeight: 24,
    borderWidth: 0,
    backgroundColor: "transparent",
    paddingStart: 12,
    paddingEnd: 4,
    paddingVertical: (touchSize - 24) / 2,
    textAlignVertical: "top",
  },
  sendButton: { width: touchSize, height: touchSize, alignItems: "center", justifyContent: "center",
    borderWidth: 1, borderColor: "transparent", borderRadius: touchSize / 2 },
  sendCircle: { width: 36, height: 36, borderRadius: 18, alignItems: "center", justifyContent: "center" },
  pressed: { opacity: 0.78 },
});
