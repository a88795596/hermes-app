import { randomUUID } from "expo-crypto";
import { useCallback, useEffect, useEffectEvent, useImperativeHandle, useMemo, useRef, useState, type ComponentProps, type Ref, type RefObject } from "react";
import { ActivityIndicator, FlatList, Platform, Pressable, RefreshControl, ScrollView, StyleSheet, Text, View, useWindowDimensions, type FlatListProps } from "react-native";
import Animated from "react-native-reanimated";
import type { Attachment, Control, Message, MessageProcessStep, Topic } from "@hermes-mobile/protocol";
import type { Session } from "../auth/session";
import type { Pending, useWorkspace } from "../sync/use-workspace";
import { haptic } from "../ui/haptics";
import { motion, useReduceMotion } from "../ui/motion";
import { Action, Field, Icon, Notice, useTheme } from "../ui/theme";
import { AnswerMarkdown } from "./answer-markdown";
import { ApprovalContent, approvalChoices } from "./approval-content";
import { sentImageSize } from "./attachment-content";
import { bindChatMouse, messageTime } from "./client-commands";
import { MessageAttachments } from "./message-attachments";

const outgoingBubblePadding = 16;
const messageStatus: Record<Message["status"], string> = {
  accepted: "已接收",
  queued: "排队中",
  streaming: "回复中…",
  final: "",
  failed: "失败",
  unknown: "执行状态待确认",
  cancelled: "已停止",
};
const inactiveSubmission = new Set<Message["status"]>(["final", "failed", "unknown", "cancelled"]);

const toolStatus: Record<Extract<MessageProcessStep, { kind: "tool" }>["status"], string> = {
  running: "执行中…",
  succeeded: "已完成",
  failed: "失败",
  unknown: "结果未确认",
};

export const transcriptGutter = 24;
const transcriptTopPadding = 8;
const messageGroupSpacing = 8;
const sentBubbleTopGap = transcriptTopPadding + messageGroupSpacing;
const touchSize = Platform.OS === "android" ? 48 : 44;

function ProcessTimeline({ steps, final }: { steps: MessageProcessStep[]; final: boolean }) {
  const { colors, styles } = useTheme();
  const { height } = useWindowDimensions();
  const [expanded, setExpanded] = useState(false);
  const visibleSteps = expanded ? steps : steps.slice(-1);
  const title = steps.some((step) => step.kind === "reasoning") ? "思考" : "执行过程";
  return (
    <View style={[chat.process, { borderColor: colors.edge }, expanded && { maxHeight: height / 3 }]}>
      <Pressable accessibilityRole="button" accessibilityLabel={`${expanded ? "收起" : "展开"}${title}`}
        accessibilityState={{ expanded }}
        onPress={() => { haptic("selection"); setExpanded((current) => !current); }}
        style={({ pressed }) => [chat.sectionHeader, { minHeight: touchSize }, pressed && styles.faded]}>
        <View style={[chat.sectionIcon, { backgroundColor: colors.tint }]}>
          <Icon name="sparkle" size={17} color={colors.accent} />
        </View>
        <Text accessibilityRole="header" style={[styles.heading, chat.sectionTitle, { flex: 1 }]}>
          {title}
        </Text>
        <Icon name={expanded ? "down" : "chevron"} size={17} color={colors.muted} />
      </Pressable>
      {(expanded || !final) && <ScrollView style={chat.processScroll} contentContainerStyle={chat.processSteps}
        scrollEnabled={expanded} nestedScrollEnabled bounces={false} keyboardShouldPersistTaps="handled">
        {visibleSteps.map((step, index) => {
          const status = step.kind !== "tool" || (step.status === "running" && final) ? "unknown" : step.status;
          const complete = status === "succeeded";
          return (
            <View key={expanded ? index : steps.length - 1} style={chat.processStep}>
              {index < visibleSteps.length - 1 && <View style={[chat.processRail, { backgroundColor: colors.edge }]} />}
              <View style={[chat.processMarker, {
                borderColor: status === "failed" ? colors.error : colors.accent,
                backgroundColor: complete ? colors.accentFill : colors.background,
              }]}>{complete && <Icon name="check" size={10} color={colors.onAccent} />}</View>
              <Text selectable style={[styles.text, chat.processText]}>
                {step.kind === "tool" ? `${step.name} · ${toolStatus[status]}` : step.text}
              </Text>
            </View>
          );
        })}
      </ScrollView>}
    </View>
  );
}

// FlatList can unmount a prompt while the user reads earlier messages. Keep both
// the draft and the idempotency key for an in-flight answer with its transcript.
type AnswerDraft = {
  text?: string;
  other?: boolean;
  selected?: string[];
  sending?: boolean;
  submitted?: boolean;
  error?: string;
};
type AnswerAttempt = { id: string; answer: string; sending: boolean };

function ControlPrompt({
  control, enabled, onAnswer, draft, update, attempts,
}: {
  control: Control;
  enabled: boolean;
  draft?: AnswerDraft;
  update: (change: AnswerDraft) => void;
  attempts: RefObject<Map<string, AnswerAttempt>>;
  onAnswer: (control: Control, id: string, answer: string) => Promise<void>;
}) {
  const { colors, styles } = useTheme();
  const { text = "", other = false, selected = [], sending, submitted = false, error } = draft ?? {};
  const canAnswer = enabled && !sending && !submitted && control.status === "pending";
  const clarify = control.kind === "clarify";
  const showText = clarify && (!control.choices.length || other);
  const multiSelect = clarify && control.multi_select === true;
  const choiceLabel = (choice: string) => clarify ? choice : approvalChoices.get(choice)?.label ?? choice;
  const secondaryAction = [chat.controlAction, { backgroundColor: "transparent", borderColor: colors.edge }];

  async function answer(value: string) {
    const prior = attempts.current.get(control.control_id);
    if (!canAnswer || prior?.sending) return;
    const id = prior?.answer === value ? prior.id : randomUUID();
    const attempt = { id, answer: value, sending: true };
    attempts.current.set(control.control_id, attempt);
    update({ sending: true, error: undefined });
    try {
      await onAnswer(control, id, value);
      update({ submitted: true, sending: false });
    } catch (failure) {
      haptic("error");
      attempt.sending = false;
      update({ sending: false, error: failure instanceof Error ? failure.message : "无法确认是否已收到你的答复。" });
    }
  }

  function pick(choice: string) {
    if (!multiSelect) {
      void answer(choice);
      return;
    }
    update({ selected: selected.includes(choice) ? selected.filter((item) => item !== choice) : [...selected, choice] });
  }

  let savedAnswer = control.answer;
  if (multiSelect && savedAnswer) {
    try {
      const values: unknown = JSON.parse(savedAnswer);
      if (Array.isArray(values) && values.every((value) => typeof value === "string")) savedAnswer = values.join("、");
    } catch {
      // 旧客户端点击单个选项时保存的是纯文本。
    }
  }

  return (
    <View style={chat.control}>
      {clarify ? <>
        <View style={chat.sectionHeader}>
          <View style={[chat.sectionIcon, { backgroundColor: colors.tint }]}>
            <Icon name="sparkle" size={17} color={colors.accent} />
          </View>
          <Text accessibilityRole="header" style={[styles.heading, chat.sectionTitle]}>澄清问题</Text>
        </View>
        <Text selectable style={[styles.text, chat.messageText, chat.clarifyPrompt]}>
          {control.prompt === "Hermes requires an answer" ? "Hermes 正在等待回答。" : control.prompt}
        </Text>
      </> : <ApprovalContent control={control} submitted={submitted} />}
      {control.status !== "pending" || submitted ? (
        clarify && <Text accessibilityLiveRegion="polite" style={styles.muted}>
          {savedAnswer === "" ? "已跳过" : savedAnswer ? `你的答复：${choiceLabel(savedAnswer)}` : {
            responding: "正在发送答复…",
            pending: "正在发送答复…",
            closed: "已结束等待",
            unknown: "答复待确认",
          }[control.status]}
        </Text>
      ) : (
        <>
          {multiSelect && !other && <Text style={styles.muted}>可选择一项或多项。</Text>}
          {!other && control.choices.length > 0 && (
            <View style={chat.controlActions}>
              {control.choices.map((choice) => (
                <Action key={choice} title={choiceLabel(choice)} disabled={!canAnswer} primary={!clarify && choice === "once"}
                  selected={multiSelect ? selected.includes(choice) : undefined} style={[chat.controlAction, clarify && chat.controlChoice]}
                  feedback={multiSelect ? "selection" : choice === "deny" ? "warning" : "medium"}
                  icon={selected.includes(choice) ? "check" : undefined} onPress={() => pick(choice)} />
              ))}
            </View>
          )}
          {showText && (
            <Field accessibilityLabel="澄清答复" placeholder="输入你的答复" value={text} editable={canAnswer}
              onChangeText={(value) => update({ text: value })} autoFocus={other} />
          )}
          {clarify ? (
            <View style={chat.controlActions}>
              {showText && (
                <Action title="回复" primary style={chat.controlAction} disabled={!canAnswer || !text.trim()}
                  onPress={() => void answer(multiSelect ? JSON.stringify([text.trim()]) : text.trim())} />
              )}
              {multiSelect && !other && (
                <Action title="回复" primary style={chat.controlAction} disabled={!canAnswer || !selected.length}
                  onPress={() => void answer(JSON.stringify(selected))} />
              )}
              {control.choices.length > 0 && (
                <Action title={other ? "显示选项" : "其他"} style={secondaryAction} disabled={!canAnswer} onPress={() => update({ other: !other })} />
              )}
              <Action title="跳过" style={secondaryAction} disabled={!canAnswer} onPress={() => void answer("")} />
            </View>
          ) : !control.choices.length && <Text style={styles.muted}>暂无可用的审批选项。</Text>}
        </>
      )}
      {control.status === "pending" && !submitted && !enabled && <Text style={styles.muted}>重新连接 Hermes 后即可答复。</Text>}
      {(error ?? control.error) && <Notice>{error ?? control.error}</Notice>}
    </View>
  );
}

export type TranscriptHandle = { focusSubmission: (topicId: string, submissionId: string) => void };
type SubmissionAnchor = {
  submissionId: string;
  following: boolean;
  minHeight?: number;
  lastScroll?: { key: string; y: number; viewportHeight: number };
};

function transcriptOrder(messages: Message[], controls: Control[], userSubmissions: Map<string, Message>) {
  const messageIds = new Set(messages.map((message) => message.message_id));
  const after = new Map<string | null, Control[]>();
  const unplaced: Control[] = [];
  for (const control of controls) {
    let anchor = control.after_message_id;
    if (anchor === undefined || (anchor !== null && !messageIds.has(anchor))) {
      anchor = control.submission_id ? userSubmissions.get(control.submission_id)?.message_id : undefined;
    }
    if (anchor === undefined) {
      unplaced.push(control);
    } else {
      const group = after.get(anchor);
      if (group) group.push(control);
      else after.set(anchor, [control]);
    }
  }
  const entries: (Message | Control)[] = [...(after.get(null) ?? [])];
  for (const message of messages) {
    entries.push(message);
    for (const control of after.get(message.message_id) ?? []) entries.push(control);
  }
  return { entries: unplaced.length ? [...unplaced, ...entries] : entries, hasUnplaced: unplaced.length > 0 };
}

export type TranscriptProps = {
  id: string;
  topic?: Topic;
  newProfileId?: string;
  workspace: ReturnType<typeof useWorkspace>;
  session: Session;
  targetMessageId?: string;
  infiniteHistory?: boolean;
  active?: boolean;
  ref?: Ref<TranscriptHandle>;
  onQuote?: (message: Message) => void;
  onEditPending?: (item: Pending) => void;
  onOpenLink: (url: string) => void;
  onError: (error: string) => void;
  onRecover: () => void;
  recovering: boolean;
};

const firstBatch = 8;
const pageSize = 40;
type TranscriptRow = {
  key: string;
  submissionId?: string;
  bubbleInset: number;
  measure: (key: string, rowTop: number, submissionId?: string, inset?: number) => void;
  forget: (key: string) => void;
};
type CellProps = ComponentProps<NonNullable<FlatListProps<TranscriptRow>["CellRendererComponent"]>>;

// A notification may supply a complete, very long snapshot. With variable
// heights FlatList otherwise has to measure every preceding batch to reach it.
function useTranscriptWindow(id: string, target: string | undefined, all: string[]) {
  const [saved, setSaved] = useState<{ id: string; target?: string; first?: string; generation: number }>();
  let current = saved;
  if (!current || current.id !== id || current.target !== target) {
    const index = target ? all.indexOf(target) : all.length;
    const first = index > pageSize ? all[index - (target ? firstBatch : pageSize)] : undefined;
    current = { id, target, first, generation: (saved?.generation ?? 0) + 1 };
    if (index >= 0 && all.length) setSaved(current);
  }
  const { first, generation } = current;
  const start = first ? Math.max(0, all.indexOf(first)) : 0;
  const keys = start ? all.slice(start) : all;
  return {
    keys, start, generation,
    prepend: () => setSaved({ id, target, generation, first: start > pageSize ? all[start - pageSize] : undefined }),
    latest: () => {
      if (keys.length <= pageSize * 2) return;
      setSaved({ id, target, generation: generation + 1, first: all[all.length - pageSize] });
    },
  };
}

// Measure the cell itself. Its child's layout.y is relative to the cell, not the list.
function TranscriptCell({ item, style, children, onFocusCapture, onLayout }: CellProps) {
  const { key, forget } = item;
  useEffect(() => () => forget(key), [forget, key]);
  return <View style={style} onFocusCapture={onFocusCapture}
    nativeID={Platform.OS === "web" ? "transcript-message-" + key : undefined}
    onLayout={(event) => {
      onLayout?.(event);
      item.measure(key, event.nativeEvent.layout.y, item.submissionId, item.bubbleInset);
    }}>
    {children}
  </View>;
}

export function ConversationTranscript({ id, topic, newProfileId, workspace, session, targetMessageId,
  infiniteHistory = false, active = true, ref, onQuote, onEditPending, onOpenLink: openLink, onError: setError, onRecover: recoverStream, recovering }: TranscriptProps) {
  const { colors, styles, dark } = useTheme();
  const reduced = useReduceMotion();
  const { width } = useWindowDimensions();
  const messageWidth = Math.min(560, (width - transcriptGutter * 2) * 0.84);
  function attachmentBubbleWidth(items?: Attachment[]) {
    if (!items?.length) return;
    const imagesOnly = items.every((item) => item.mime.startsWith("image/"));
    return { width: imagesOnly ? Math.min(messageWidth, sentImageSize + 2 * outgoingBubblePadding) : messageWidth };
  }
  const scroll = useRef<FlatList<TranscriptRow>>(null);
  const pinned = useRef(!targetMessageId);
  const focusTarget = useRef(Boolean(targetMessageId));
  const messageOffsets = useRef(new Map<string, { rowTop: number; inset: number }>());
  const submissionAnchor = useRef<SubmissionAnchor>(undefined);
  const scrollSizes = useRef({ viewportHeight: 0, contentHeight: 0 });
  const [anchorSpace, setAnchorSpace] = useState<{ submissionId: string; targetMessageId?: string; minHeight: number }>();
  const [refreshing, setRefreshing] = useState(false);
  const [jumpVisible, setJumpVisible] = useState(false);
  const [answers, setAnswers] = useState<Record<string, AnswerDraft>>({});
  const attempts = useRef(new Map<string, AnswerAttempt>());
  const history = workspace.historyByTopic?.[id];
  const canRefresh = !infiniteHistory || !workspace.detail || !!workspace.error || !!workspace.storageError;
  const historyRequest = useRef<string>(undefined);
  const historyGesture = useRef<"idle" | "scrolling" | "paging">("idle");
  const scrollY = useRef(0);
  const webAnchor = useRef<{ list: HTMLElement; row: HTMLElement; top: number; contentY: number; settled: boolean }>(undefined);
  const display = workspace.displaySettings ?? {};
  const older = history?.messages;
  const { entries, hasUnplaced, userSubmissions, replied, pending } = useMemo(() => {
    const recent = workspace.detail?.messages ?? [];
    const messages = older?.length
      ? [...new Map([...older, ...recent].map((message) => [message.message_id, message])).values()]
      : recent;
    const userSubmissions = new Map<string, Message>();
    const replied = new Set<string>();
    for (const message of messages) {
      if (!message.submission_id) continue;
      if (message.role === "assistant") replied.add(message.submission_id);
      else userSubmissions.set(message.submission_id, message);
    }
    const pending = workspace.pending.filter((item) => item.topic_id === id &&
      !userSubmissions.has(item.submission_id) && !replied.has(item.submission_id)).sort((a, b) => a.created_at - b.created_at);
    return { ...transcriptOrder(messages, workspace.detail?.controls ?? [], userSubmissions), userSubmissions, replied, pending };
  }, [id, older, workspace.detail?.messages, workspace.detail?.controls, workspace.pending]);
  const lastEntry = entries.at(-1);
  const startsPendingGroup = !lastEntry || "control_id" in lastEntry || lastEntry.role !== "user";
  function submissionRowKey(submissionId: string) {
    return userSubmissions.get(submissionId)?.message_id ??
      (pending.some((item) => item.submission_id === submissionId) ? `pending:${submissionId}` : undefined);
  }
  const minHeight = anchorSpace && anchorSpace.targetMessageId === targetMessageId && submissionRowKey(anchorSpace.submissionId)
    ? anchorSpace.minHeight : undefined;
  const connected = workspace.network === "online" && workspace.connector_online === true;
  const disconnectedStatus = workspace.network === "offline" ? "网络已断开"
    : workspace.connector_online === false ? "连接器已离线" : undefined;
  const confirmedIdle = workspace.activity === "idle";
  const canControl = active && connected;
  const attachmentsBlocked = connected && workspace.attachments_supported !== true;

  function renderControl(control: Control) {
    return <Animated.View style={!reduced && motion.reveal}>
      <ControlPrompt control={control} enabled={canControl} onAnswer={workspace.answer} attempts={attempts}
        draft={answers[control.control_id]} update={(update) => setAnswers((current) => ({
          ...current, [control.control_id]: { ...current[control.control_id], ...update },
        }))} />
    </Animated.View>;
  }

  const forget = useCallback((key: string) => { messageOffsets.current.delete(key); }, []);
  const allKeys = useMemo(() => [
    ...entries.map((entry) => "control_id" in entry ? "control-" + entry.control_id : entry.message_id),
    ...pending.map((item) => "pending:" + item.submission_id),
  ], [entries, pending]);
  const { keys, start, generation, prepend, latest } = useTranscriptWindow(id, targetMessageId, allKeys);
  const rows: TranscriptRow[] = keys.map((key, offset) => {
    const index = start + offset;
    const entry = entries[index];
    const previous = entries[index - 1];
    const outgoing = entry && "message_id" in entry && entry.role === "user";
    const startGroup = entry ? outgoing && !display.density && (!previous || "control_id" in previous || previous.role !== "user")
      : index === entries.length && startsPendingGroup;
    return {
      key, measure: recordMessageLayout, forget,
      submissionId: !entry ? pending[index - entries.length].submission_id : outgoing ? entry.submission_id : undefined,
      bubbleInset: startGroup ? messageGroupSpacing : 0,
    };
  });
  const hasOlder = start > 0 || history?.hasMore === true;

  function revealUnmeasured(key: string) {
    if (!active || rows.length <= firstBatch) return;
    const index = rows.findIndex((row) => row.key === key);
    if (index >= 0) scroll.current?.scrollToIndex({ index, animated: false });
  }

  function scrollToEnd() {
    // Include content padding, which is outside FlatList's last measured cell.
    scroll.current?.getNativeScrollRef()?.scrollToEnd({ animated: false });
  }

  function jumpToLatest() {
    latest();
    webAnchor.current = undefined;
    submissionAnchor.current = undefined;
    historyGesture.current = "idle";
    focusTarget.current = false;
    pinned.current = true;
    setAnchorSpace(undefined);
    setJumpVisible(false);
    scrollToEnd();
  }

  function rowOffset(key: string, bubble = false) {
    const measured = messageOffsets.current.get(key);
    if (!measured) return;
    const inset = bubble ? measured.inset : 0;
    // A web cell can move without resizing when FlatList adjusts a spacer.
    const list: unknown = Platform.OS === "web" && scroll.current?.getScrollableNode?.();
    if (typeof HTMLElement !== "undefined" && list instanceof HTMLElement) {
      const node = list.ownerDocument?.getElementById("transcript-message-" + key);
      if (node && list.contains(node)) {
        return list.scrollTop + node.getBoundingClientRect().top - list.getBoundingClientRect().top + inset;
      }
    }
    return measured.rowTop + inset;
  }

  function keepScrollPosition() {
    const anchor = submissionAnchor.current;
    if (anchor) {
      const row = submissionRowKey(anchor.submissionId);
      const bubbleTop = row === undefined ? undefined : rowOffset(row, true);
      const { viewportHeight, contentHeight } = scrollSizes.current;
      if (row !== undefined && bubbleTop !== undefined && viewportHeight > 0) {
        const y = Math.max(0, bubbleTop - sentBubbleTopGap);
        // A short reply still needs enough scrollable space to put the sent message at the top.
        const minHeight = Math.ceil(y + viewportHeight);
        if (anchor.minHeight !== minHeight) {
          anchor.minHeight = minHeight;
          setAnchorSpace({ submissionId: anchor.submissionId, targetMessageId, minHeight });
        }
        const previous = anchor.lastScroll;
        // Replacing an outbox cell with the server row can move the browser's
        // scroll position even when the bubble has the same absolute offset.
        if (anchor.following && contentHeight + 0.5 >= y + viewportHeight &&
          (previous?.key !== row || previous.y !== y || previous.viewportHeight !== viewportHeight)) {
          anchor.lastScroll = { key: row, y, viewportHeight };
          scroll.current?.scrollToOffset({ offset: y, animated: !previous && !reduced });
        }
      } else if (row !== undefined && bubbleTop === undefined && anchor.following) {
        revealUnmeasured(row);
      } else if (row === undefined && anchor.lastScroll) {
        submissionAnchor.current = undefined;
      }
      if (anchor.following) return;
    }
    if (focusTarget.current && targetMessageId) {
      const y = rowOffset(targetMessageId);
      if (y !== undefined) scroll.current?.scrollToOffset({ offset: Math.max(0, y - transcriptTopPadding), animated: false });
      else revealUnmeasured(targetMessageId);
    } else if (pinned.current) scrollToEnd();
  }

  function recordMessageLayout(key: string, rowTop: number, submissionId?: string, bubbleInset = 0) {
    messageOffsets.current.set(key, { rowTop, inset: bubbleInset });
    if (webAnchor.current?.row.id === "transcript-message-" + key) maintainWebAnchor();
    if ((key === targetMessageId && focusTarget.current) ||
      (submissionId && submissionId === submissionAnchor.current?.submissionId)) keepScrollPosition();
  }

  const stopFollowing = useCallback(() => {
    focusTarget.current = false;
    pinned.current = false;
    if (submissionAnchor.current) submissionAnchor.current.following = false;
  }, []);

  const beginScroll = useCallback(() => {
    if (webAnchor.current?.settled) webAnchor.current = undefined;
    stopFollowing();
    historyGesture.current = "scrolling";
  }, [stopFollowing]);

  function loadOlder() {
    if (!active || !hasOlder || history?.loading || historyRequest.current === id) return;
    historyGesture.current = "paging";
    stopFollowing();
    // The native scroll view anchors its visible child. On web, measure the same row
    // before and after a prepend, including when newer messages arrive concurrently.
    const list: unknown = Platform.OS === "web" && scroll.current?.getScrollableNode?.();
    if (typeof HTMLElement !== "undefined" && list instanceof HTMLElement) {
      const top = list.getBoundingClientRect().top;
      const rows = list.querySelectorAll<HTMLElement>("[id^='transcript-message-']");
      const row = Array.from(rows).find((node) => node.getBoundingClientRect().bottom > top);
      if (row) {
        const offset = row.getBoundingClientRect().top - top;
        webAnchor.current = { list, row, top: offset, contentY: list.scrollTop + offset, settled: false };
      }
    }
    if (start > 0) { prepend(); return; }
    historyRequest.current = id;
    void workspace.loadOlderHistory(id).finally(() => {
      if (historyRequest.current === id) historyRequest.current = undefined;
    });
  }

  function maintainWebAnchor() {
    const anchor = webAnchor.current;
    if (!anchor) return;
    if (!anchor.list.contains(anchor.row)) {
      // A prepend can move the old first visible row outside the render window.
      const node = Array.from(anchor.list.querySelectorAll<HTMLElement>("[id^='transcript-message-']"))
        .find((element) => element.id === anchor.row.id);
      if (!node) {
        revealUnmeasured(anchor.row.id.slice("transcript-message-".length));
        return;
      }
      anchor.row = node;
    }
    const offset = anchor.row.getBoundingClientRect().top - anchor.list.getBoundingClientRect().top;
    const contentY = anchor.list.scrollTop + offset;
    if (!anchor.settled && Math.abs(contentY - anchor.contentY) < 0.5) {
      anchor.top = offset;
      return;
    }
    // While new cells mount, the browser may temporarily clamp scrollTop at
    // the bottom. Keep the original offset until the full height is available.
    if (Math.abs(offset - anchor.top) > 0.5) anchor.list.scrollTop += offset - anchor.top;
    anchor.contentY = contentY;
  }

  const restoreWebPosition = useEffectEvent(maintainWebAnchor);
  useEffect(() => {
    if (webAnchor.current && !history?.loading) {
      restoreWebPosition();
      webAnchor.current.settled = true;
    }
  }, [history?.messages, history?.loading, start]);

  useEffect(() => {
    if (!active || Platform.OS !== "web" || !display.mouse) return;
    // React Native types the platform-dependent node as a numeric native handle.
    const element: unknown = scroll.current?.getScrollableNode();
    if (typeof HTMLElement !== "undefined" && element instanceof HTMLElement) return bindChatMouse(element, display.mouse, beginScroll);
  }, [active, display.mouse, beginScroll, generation]);

  useEffect(() => {
    submissionAnchor.current = undefined;
    webAnchor.current = undefined;
    historyGesture.current = "idle";
    scrollY.current = 0;
    focusTarget.current = Boolean(targetMessageId);
    pinned.current = !targetMessageId;
  }, [id, targetMessageId]);

  const restorePosition = useEffectEvent(keepScrollPosition);
  useEffect(() => {
    if (active) restorePosition();
  }, [active, id, targetMessageId, rows.length]);

  useEffect(() => {
    if (!active || Platform.OS !== "web" || typeof MutationObserver === "undefined") return;
    const list: unknown = scroll.current?.getScrollableNode();
    if (!(list instanceof HTMLElement) || !list.firstElementChild) return;
    // The minimum height reserved for a short reply can mask a spacer change
    // from both the list's resize event and the sent bubble's layout event.
    let frame: number | undefined;
    const observer = new MutationObserver(() => {
      if (frame !== undefined || (!submissionAnchor.current?.following && !focusTarget.current)) return;
      frame = requestAnimationFrame(() => { frame = undefined; restorePosition(); });
    });
    observer.observe(list.firstElementChild, { childList: true, subtree: true, attributes: true, attributeFilter: ["style"] });
    return () => { observer.disconnect(); if (frame !== undefined) cancelAnimationFrame(frame); };
  }, [active, id, generation]);

  useImperativeHandle(ref, () => ({ focusSubmission(topicId, submissionId) {
    if (topicId !== id) return;
    latest();
    webAnchor.current = undefined;
    historyGesture.current = "idle";
    focusTarget.current = false;
    pinned.current = false;
    setJumpVisible(false);
    submissionAnchor.current = { submissionId, following: true };
    keepScrollPosition();
  } }));

  function renderMessage(message: Message | Control, index: number) {
    if ("control_id" in message) return renderControl(message);
    const outgoing = message.role === "user";
    if (display.focus && !outgoing && message.status === "streaming") return null;
    const process = !outgoing && !display.focus ? message.process : undefined;
    const warning = !outgoing ? message.reply_status?.warning : undefined;
    const review = !outgoing ? message.reply_status?.review_summary : undefined;
    const submittedMessage = message.submission_id ? userSubmissions.get(message.submission_id) : undefined;
    const deliveryProgress = !disconnectedStatus && !confirmedIdle && submittedMessage?.status === "streaming"
      ? submittedMessage.reply_status?.progress : undefined;
    const pendingProgress = outgoing && message.submission_id && !replied.has(message.submission_id) ? deliveryProgress : undefined;
    const replyProgress = !outgoing && !disconnectedStatus && !confirmedIdle && message.status === "streaming"
      ? deliveryProgress ?? message.reply_status?.progress : undefined;
    const stopped = !outgoing && message.status === "streaming"
      && (confirmedIdle || Boolean(submittedMessage && inactiveSubmission.has(submittedMessage.status)));
    const caption = stopped ? ""
      : message.status === "streaming" && confirmedIdle ? ""
      : message.status === "streaming" && disconnectedStatus ? (outgoing || !submittedMessage ? disconnectedStatus : "")
      : replyProgress ?? (!outgoing && !message.text && message.status === "streaming"
        ? "Hermes 正在回复…" : messageStatus[message.status]);
    if (!outgoing && !message.text && !message.attachments?.length && !process?.length && !warning && !review
      && (message.status === "final" || stopped)) return null;
    const previous = entries[index - 1];
    const startGroup = !previous || "control_id" in previous || previous.role !== message.role;
    return (
      <View style={chat.messageGroup}>
        <View style={[chat.message, outgoing ? [chat.outgoing, { maxWidth: messageWidth }] : chat.incoming, startGroup && !display.density && chat.startGroup]}>
          {display.timestamps && !!messageTime(message) && <Text style={styles.caption}>{messageTime(message)}</Text>}
          {!!process?.length && <ProcessTimeline steps={process} final={message.status === "final" || stopped} />}
          {!!warning && <Notice>{warning}</Notice>}
          {(!!message.text || !!message.attachments?.length) && (
            <View style={[
              chat.messageContent,
              outgoing ? [chat.outgoingBubble, { backgroundColor: colors.tint }] : chat.incomingBody,
              outgoing && attachmentBubbleWidth(message.attachments),
            ]}>
              {!!message.attachments?.length && <MessageAttachments items={message.attachments} session={session} outgoing={outgoing}
                onOpenLink={openLink} tint={colors.foreground} />}
              {!!message.text && (outgoing ? <Text
                selectable
                accessibilityLabel={`你：${message.text}`}
                style={[styles.text, chat.messageText]}
              >
                {message.text}
              </Text> : <AnswerMarkdown text={message.text} onOpenLink={openLink} />)}
            </View>
          )}
          {!!review && <Text selectable style={[styles.caption, { color: dark ? "#AFAFAF" : "#666666" }]}>{review}</Text>}
          {caption && !pendingProgress ? (
            <Text style={[styles.caption, outgoing && chat.outgoingStatus]}>{caption}</Text>
          ) : null}
          {(!!message.text || !!message.attachments?.length) && <Pressable accessibilityRole="button"
            accessibilityLabel="引用消息" disabled={!active || !onQuote} hitSlop={6}
            onPress={() => { haptic("selection"); onQuote?.(message); }}
            style={({ pressed }) => [chat.quote, (pressed || !onQuote) && styles.faded]}>
            <Text style={[styles.caption, { color: colors.accent }]}>引用</Text>
          </Pressable>}
          {message.error && <Notice>{message.error}</Notice>}
        </View>
        {!!pendingProgress && <Text style={styles.caption}>{pendingProgress}</Text>}
      </View>
    );
  }

  function renderPending(item: Pending, index: number) {
    return (
      <Animated.View
        style={[chat.message, chat.outgoing, { maxWidth: messageWidth }, index === 0 && startsPendingGroup && chat.startGroup,
          !reduced && motion.reveal]}>
        <View style={[chat.messageContent, chat.outgoingBubble, { backgroundColor: colors.tint },
          attachmentBubbleWidth(item.attachments)]}>
          {!!item.attachments?.length && <MessageAttachments items={item.attachments} outgoing onOpenLink={openLink} tint={colors.foreground} />}
          {!!item.text && <Text selectable accessibilityLabel={`你：${item.text}`} style={[styles.text, chat.messageText]}>
            {item.text}
          </Text>}
        </View>
        {item.error ? (
          <>
            <Notice>{item.error}</Notice>
            <Action compact title="编辑后重发" icon="compose" disabled={!active || !onEditPending}
              onPress={() => onEditPending?.(item)} />
            <Action compact disabled={!active || !onEditPending}
              title="丢弃未发送的消息"
              destructive
              onPress={() => void workspace.discard(item).catch((failure: unknown) => {
                haptic("error");
                setError(failure instanceof Error ? failure.message : "无法丢弃未发送的消息。");
              })}
            />
          </>
        ) : <Text style={[styles.caption, chat.outgoingStatus]}>
          {item.attachments?.length && attachmentsBlocked ? "更新连接器后发送" : "等待发送"}
        </Text>}
      </Animated.View>
    );
  }

  const header = (
    <View style={[chat.header, !rows.length && chat.frame]}>
      {(history || hasOlder) && <View collapsable={false} style={chat.historyHeader}>
        {history?.error && <Notice>{history.error}</Notice>}
        {hasOlder && <Action compact title={history?.loading ? "正在加载…" : history?.error ? "重试加载历史消息" : "加载更早消息"}
          disabled={!active || history?.loading} onPress={loadOlder} />}
      </View>}
      {workspace.error && <Notice>{workspace.error}</Notice>}
      {workspace.storageError && <Notice>{workspace.storageError}</Notice>}
      {topic?.status === "creating" && (
        <View style={chat.progress}>
          <ActivityIndicator color={colors.accent} />
          <Text accessibilityLiveRegion="polite" style={styles.muted}>正在创建 Hermes 会话…</Text>
        </View>
      )}
      {topic?.status === "error" && <Notice>{topic.error ?? "Hermes 无法创建此会话。"}</Notice>}
      {topic?.status === "error" && workspace.streamTopic?.id === id && <Action title={recovering ? "恢复中…" : "恢复会话"}
        icon="refresh" disabled={!canControl || recovering} onPress={recoverStream} />}
      {(topic?.status === "ready" || (!topic && newProfileId)) && !rows.length && (
        <View style={chat.empty}>
          <Icon name="chat" size={36} color={colors.accent} />
          <Text accessibilityRole="header" style={[styles.heading, chat.emptyTitle]}>开始对话</Text>
          {workspace.streamTopic?.id !== id && <Text style={[styles.muted, chat.emptyDescription]}>给 Hermes 发送一条消息。</Text>}
        </View>
      )}
      {hasUnplaced && !start && <Text style={styles.caption}>时间未知的请求</Text>}
    </View>
  );

  return (
    <View style={chat.frame}>
      <FlatList
        key={generation}
        ref={scroll}
        data={rows}
        keyExtractor={(row) => row.key}
        initialNumToRender={firstBatch}
        maxToRenderPerBatch={8}
        windowSize={5}
        CellRendererComponent={TranscriptCell}
        renderItem={({ index }) => {
          const position = start + index;
          return position < entries.length ? renderMessage(entries[position], position)
            : renderPending(pending[position - entries.length], position - entries.length);
        }}
        ItemSeparatorComponent={display.density ? CompactSeparator : Separator}
        onScrollToIndexFailed={({ index, averageItemLength }) => {
          // Seek through unmeasured cells. Their layout events correct the final offset.
          scroll.current?.scrollToOffset({ offset: index * averageItemLength, animated: false });
        }}
        ListHeaderComponentStyle={!rows.length ? chat.frame : undefined}
        ListHeaderComponent={header}
        contentContainerStyle={[chat.column, chat.transcript, minHeight !== undefined && { minHeight }]}
        keyboardShouldPersistTaps="handled"
        scrollsToTop={false}
        maintainVisibleContentPosition={(history || start) && Platform.OS !== "web" ? { minIndexForVisible: 0 } : undefined}
        refreshControl={
          <RefreshControl
            enabled={canRefresh || hasOlder}
            refreshing={refreshing}
            onRefresh={async () => {
              if (hasOlder) { loadOlder(); return; }
              if (!canRefresh || refreshing) return;
              setRefreshing(true);
              try { await workspace.refresh(); } finally { setRefreshing(false); }
            }}
            tintColor={colors.accent}
            colors={[colors.accent]}
          />
        }
        onContentSizeChange={(_width, height) => {
          scrollSizes.current.contentHeight = height;
          maintainWebAnchor();
          keepScrollPosition();
        }}
        onLayout={({ nativeEvent }) => {
          scrollSizes.current.viewportHeight = nativeEvent.layout.height;
          keepScrollPosition();
        }}
        onScrollBeginDrag={beginScroll}
        {...(Platform.OS === "web" && { onWheel: beginScroll, onTouchMove: beginScroll, onKeyDown: beginScroll })}
        onScroll={({ nativeEvent: { contentSize, layoutMeasurement, contentOffset } }) => {
          const towardsHistory = contentOffset.y < scrollY.current;
          const endY = contentSize.height - layoutMeasurement.height;
          // Keyboard and scrollbar scrolling on web can leave the measured end without a drag event.
          if (Platform.OS === "web" && active && historyGesture.current === "idle" && pinned.current &&
            towardsHistory && Math.abs(scrollY.current - endY) <= 1) beginScroll();
          scrollY.current = contentOffset.y;
          if (webAnchor.current) maintainWebAnchor();
          setJumpVisible(!pinned.current && endY - contentOffset.y > 100);
          // Layout can report the top before the initial scroll to the latest messages takes effect.
          if (historyGesture.current !== "scrolling") {
            if (active && pinned.current && layoutMeasurement.height > 0 && endY - contentOffset.y > 1) {
              scrollToEnd();
            }
            return;
          }
          if (towardsHistory || !pinned.current) {
            const sentPosition = submissionAnchor.current?.lastScroll;
            const aboveSentMessage = sentPosition && contentOffset.y < sentPosition.y - 1;
            pinned.current = !aboveSentMessage && endY - contentOffset.y < 100;
          }
          if (towardsHistory && contentOffset.y <= 100 && !history?.error) loadOlder();
        }}
        scrollEventThrottle={32}
      />
      {jumpVisible && active && <Pressable accessibilityRole="button" accessibilityLabel="回到最新消息"
        onPress={jumpToLatest} style={({ pressed }) => [chat.jump, { backgroundColor: colors.surface, borderColor: colors.edge },
          pressed && styles.faded]}>
        <Icon name="down" size={18} color={colors.accent} />
      </Pressable>}
    </View>
  );
}

function Separator() { return <View style={chat.separator} />; }
function CompactSeparator() { return <View style={chat.compactSeparator} />; }

const chat = StyleSheet.create({
  column: { width: "100%", maxWidth: 768, alignSelf: "center", paddingHorizontal: transcriptGutter },
  frame: { flex: 1 },
  transcript: { flexGrow: 1, paddingTop: transcriptTopPadding, paddingBottom: 24 },
  separator: { height: 12 },
  compactSeparator: { height: 3 },
  header: { gap: 12 },
  quote: { minWidth: 44, minHeight: 24, alignItems: "center", justifyContent: "center" },
  jump: { position: "absolute", bottom: 12, alignSelf: "center", borderRadius: touchSize / 2,
    height: touchSize, width: touchSize, alignItems: "center", justifyContent: "center", borderWidth: 1 },
  historyHeader: { alignItems: "center" },
  empty: { flex: 1, justifyContent: "center", alignItems: "center", gap: 8, paddingBottom: 32 },
  emptyTitle: { textAlign: "center", fontSize: 24, lineHeight: 32, fontWeight: "700", marginTop: 8 },
  emptyDescription: { textAlign: "center", fontSize: 16, lineHeight: 23 },
  progress: { flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 8, marginVertical: 12 },
  message: { alignItems: "flex-start", gap: 8 },
  messageGroup: { gap: 16 },
  process: { borderBottomWidth: StyleSheet.hairlineWidth, gap: 8, alignSelf: "stretch", marginBottom: 8, paddingBottom: 8 },
  sectionHeader: { flexDirection: "row", alignItems: "center", gap: 10 },
  sectionIcon: { height: 32, width: 32, borderRadius: 9, alignItems: "center", justifyContent: "center" },
  sectionTitle: { flexShrink: 1, fontSize: 17, lineHeight: 25, fontWeight: "700" },
  processScroll: { flexGrow: 0 },
  processSteps: { paddingStart: 8 },
  processStep: { flexDirection: "row", alignItems: "flex-start", gap: 12 },
  processRail: { position: "absolute", top: 12, bottom: -12, start: 7.5, width: 1 },
  processMarker: { width: 16, height: 16, marginTop: 4, borderRadius: 8, borderWidth: 1,
    alignItems: "center", justifyContent: "center" },
  processText: { flex: 1, fontSize: 15, lineHeight: 23, paddingBottom: 8 },
  control: { alignSelf: "stretch", gap: 12, paddingVertical: 8 },
  clarifyPrompt: { fontWeight: "600" },
  controlActions: { flexDirection: "row", flexWrap: "wrap", alignItems: "stretch", gap: 8, marginTop: 4 },
  controlAction: { flexGrow: 1, minWidth: 68, maxWidth: "100%", borderRadius: 14 },
  controlChoice: { minHeight: 64, paddingVertical: 12 },
  incoming: { alignSelf: "stretch" },
  outgoing: { alignSelf: "flex-end", alignItems: "flex-end" },
  startGroup: { marginTop: messageGroupSpacing },
  messageContent: { gap: 8, maxWidth: "100%" },
  incomingBody: { alignSelf: "stretch" },
  outgoingBubble: { borderRadius: 19, paddingHorizontal: outgoingBubblePadding, paddingVertical: 11 },
  messageText: { fontSize: 17, lineHeight: 26 },
  outgoingStatus: { textAlign: "right", marginEnd: 3 },
});
