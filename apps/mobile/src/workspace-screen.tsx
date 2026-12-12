import { randomUUID } from "expo-crypto";
import { useFocusEffect, useLocalSearchParams, useNavigation, useRouter } from "expo-router";
import { useCallback, useRef, useState, type ReactNode } from "react";
import { ActivityIndicator, BackHandler, Keyboard, Platform, Pressable, RefreshControl, ScrollView, StyleSheet, Text, View } from "react-native";
import Animated, { FadeIn, FadeOut } from "react-native-reanimated";
import { SafeAreaView } from "react-native-safe-area-context";
import { DEFAULT_TOPIC_TITLE, topicTitlePreview, type Message } from "@hermes-mobile/protocol";
import { Conversation, ConversationTranscript } from "./chat/conversation";
import { AssistantStreamBorder } from "./chat/assistant-stream-border";
import { ComposerSheet, PickerRow } from "./chat/composer-menu";
import { TopicList, type TopicListHandle, type TopicListRow } from "./chat/topic-list";
import { ArchivePage, InboxPage, SearchPage } from "./directory-pages";
import { CacheSettings, HealthDetails } from "./connection-details";
import { InboxDetail, InboxIcon, MarkInboxReadAction } from "./inbox/inbox";
import { ManagementMenu, ManagementProfileSelector, ManagementScreen, type ManagementPage } from "./manage";
import { AgentVersionSection } from "./manage/agent-version";
import { Group, Row, Toggle } from "./manage/shared";
import { enablePushNotifications, pushAvailable } from "./notifications";
import { ProfileAvatar } from "./profiles/avatar";
import { ProfileSettings } from "./profiles/settings";
import { ProfilePager } from "./profiles/pager";
import { adjacentProfile, selectProfile } from "./profiles/selection";
import { firstPendingByTopic, topicRows } from "./chat/topic-rows";
import { motion, useReduceMotion } from "./ui/motion";
import { PageHeader } from "./ui/page-header";
import { useAlert } from "./ui/alerts";
import { haptic } from "./ui/haptics";
import { formatDateTime, profileLabel } from "./ui/text";
import { Action, Card, CloseButton, EmptyState, Icon, Notice, SectionLabel, useTheme, type IconName } from "./ui/theme";
import { checkUpdateManually, currentUpdate } from "./updates";
import { useWorkspaceContext, type Section } from "./workspace-context";

const sections = {
  topics: { title: "话题", icon: "chat", activeIcon: "chatActive" },
  inbox: { title: "收件箱", icon: "inbox", activeIcon: "inboxActive" },
  settings: { title: "设置", icon: "settings", activeIcon: "settingsActive" },
} as const;
type Page = Section | "search" | "storage" | "profiles" | "manage" | "connection" | "archive" | "version" | ManagementPage;
type WorkspaceParams = {
  page?: Page | "conversation" | "inbox-item";
  topicId?: string;
  messageId?: string;
  newProfileId?: string;
  archived?: string;
  view?: string;
};
const tabs = Object.keys(sections) as Section[];
const inactiveSubmission = new Set<Message["status"]>(["final", "failed", "unknown", "cancelled"]);
function hasActiveStreaming(messages: Message[]) {
  const inactive = new Set<string>();
  for (const message of messages) {
    if (message.role === "user" && message.submission_id && inactiveSubmission.has(message.status)) {
      inactive.add(message.submission_id);
    }
  }
  return messages.some((message) => message.status === "streaming"
    && !(message.role === "assistant" && message.submission_id && inactive.has(message.submission_id)));
}

function BackLink({ title, onPress, children }: { title: string; onPress: () => void; children?: ReactNode }) {
  const { colors, styles } = useTheme();
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={`返回${title}`} onPress={() => { haptic("light"); onPress(); }}
      style={({ pressed }) => [layout.backLink, children ? layout.avatarBackLink : undefined, pressed && styles.faded]}>
      <Icon name="back" size={18} color={colors.accent} />
      {children}
    </Pressable>
  );
}

function ConnectionRow({ icon, label, value, online }: { icon: IconName; label: string; value: string; online: boolean }) {
  const { colors, styles } = useTheme();
  const reduced = useReduceMotion();
  return (
    <View style={[styles.listItem, layout.ruledRow, { borderColor: colors.edge }]}>
      <Icon name={icon} size={21} color={colors.accent} />
      <Text style={[styles.text, layout.grow]}>{label}</Text>
      {online && <View style={[layout.check, { backgroundColor: colors.accentFill }]}>
        <Icon name="check" size={12} color={colors.onAccent} />
      </View>}
      <Animated.Text style={[styles.muted, layout.value, online && { color: colors.foreground }, !reduced && motion.status]}>{value}</Animated.Text>
    </View>
  );
}

function Workspace({ params }: { params: WorkspaceParams }) {
  const alert = useAlert();
  const { colors, styles } = useTheme();
  const router = useRouter();
  const reduced = useReduceMotion();
  const navigation = useNavigation();
  const updateInFlight = useRef(false);
  const topicListRef = useRef<TopicListHandle>(null);
  const [updateStatus, setUpdateStatus] = useState<string>();
  const [profilesExpanded, setProfilesExpanded] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [chatSettingsPage, setChatSettingsPage] = useState<"center" | "models">();
  const chatSettingsOpen = chatSettingsPage !== undefined;
  const [profileSwitchBlocked, setProfileSwitchBlocked] = useState(false);
  const [paging, setPaging] = useState(false);
  const [profileTarget, setProfileTarget] = useState<string>();
  const [managementTabsVisible, setManagementTabsVisible] = useState(true);
  const updateDisabled = Platform.OS === "web" || !!updateStatus;
  const { session, onSignOut, workspace, openingNotification, section: rootSection, setSection,
    profileId, setProfileId, inboxProfileId, setInboxProfileId, inboxItem: selectedInboxItem, setInboxItem,
    drafts, draftAttachments,
    signingOut, setSigningOut, push, setPush, error, setError, archiveInFlight: archiveInFlightRef, archiving, setArchiving } = useWorkspaceContext();
  const page = params.page && params.page !== "conversation" && params.page !== "inbox-item" ? params.page : rootSection;
  const infiniteHome = workspace.infiniteFlow && !params.page && page === "topics";
  const profile = selectProfile(workspace.profiles, profileId);
  const chat = params.page === "conversation" && typeof params.topicId === "string"
    ? { id: params.topicId, newProfileId: typeof params.newProfileId === "string" ? params.newProfileId : undefined }
    : infiniteHome && profile ? { id: workspace.streamTopic?.id ?? "", newProfileId: workspace.streamTopic?.profileId } : undefined;
  const inboxItem = params.page === "inbox-item" ? selectedInboxItem : undefined;
  const inboxId = inboxItem?.inbox_id;
  const { unreadInboxIds, markInboxRead } = workspace;
  const inboxLabel = unreadInboxIds.size ? `收件箱，${unreadInboxIds.size} 条未读` : "收件箱";
  const markRead = useCallback((ids: string[]) => {
    void markInboxRead(ids).catch(() => alert.alert("无法保存已读状态", "请稍后重试。"));
  }, [alert, markInboxRead]);
  useFocusEffect(useCallback(() => {
    if (inboxId && workspace.ready && !workspace.sessionEnded && !openingNotification) markRead([inboxId]);
  }, [inboxId, markRead, openingNotification, workspace.ready, workspace.sessionEnded]));
  const topicId = chat?.id ?? null;
  const topic = workspace.detail?.topic.topic_id === topicId
    ? workspace.detail.topic : workspace.topics.find((item) => item.topic_id === topicId);
  const pendingTopics = firstPendingByTopic(workspace.pending);
  const archived = page === "archive" || params.archived === "1";
  const topicListPage = !infiniteHome && !chat && !inboxItem && (page === "topics" || (archived && !workspace.directory_v2));
  const section = page === "topics" || page === "inbox" ? page : "settings";
  const settingsPage = page === "topics" || page === "inbox" || page === "settings" ? undefined : page;
  const managementPage = settingsPage === "manage" || settingsPage === "profiles" || settingsPage === "connection"
    || settingsPage === "archive" || settingsPage === "version" || settingsPage === "search" || settingsPage === "storage" ? undefined : settingsPage;
  const pageTitle = page === "search" ? "搜索" : page === "storage" ? "本地缓存" : settingsPage === "profiles" ? "配置档案" : archived ? "已归档会话"
    : settingsPage === "connection" ? "连接" : settingsPage === "models" ? "模型设置"
    : settingsPage === "config" ? "配置文件" : settingsPage === "version" ? "版本信息"
      : settingsPage ? "管理" : sections[section].title;
  const rows = topicListPage ? topicRows(workspace, pendingTopics, profile, archived) : [];
  const pendingFirst = chat && pendingTopics.get(chat.id);
  const chatTitle = pendingFirst && (!topic || (topic.title === DEFAULT_TOPIC_TITLE
    && !workspace.detail?.messages.some((message) => message.role === "user")))
    ? topicTitlePreview(pendingFirst.text || pendingFirst.attachments?.[0]?.name || "") : topic?.title ?? (chat?.newProfileId ? DEFAULT_TOPIC_TITLE : "话题");
  const connected = workspace.network === "online" && workspace.connector_online === true;
  const disconnectDisabled = signingOut || !workspace.ready || workspace.pending.length > 0;
  const connection = workspace.network === "offline" ? "离线"
    : workspace.network === "connecting" ? "连接中…"
    : connected ? "已连接" : "连接器离线";

  const showPage = useCallback((next: Page) => {
    Keyboard.dismiss();
    setProfilesExpanded(false);
    setChatSettingsPage(undefined);
    if (next === "topics" || next === "inbox" || next === "settings") {
      setSection(next);
      if (router.canDismiss()) router.dismissAll();
    } else {
      router.push({ pathname: "/[page]", params: { page: next } });
    }
    setError(undefined);
  }, [router, setError, setSection]);

  const openChatTopic = useCallback((topicId: string, prefill?: string) => {
    if (prefill && !drafts[topicId]?.trim()) workspace.changeDraft(topicId, { text: prefill });
    Keyboard.dismiss();
    router.push({ pathname: "/[page]", params: { page: "conversation", topicId } });
  }, [drafts, router, workspace]);
  const exitChat = useCallback(() => {
    Keyboard.dismiss();
    router.replace({ pathname: "/[page]", params: { page: "topics" } });
  }, [router]);

  const goBack = useCallback(() => {
    Keyboard.dismiss();
    router.back();
  }, [router]);

  const openManagementPage = useCallback((next: ManagementPage, options?: { view?: "keys" }) => {
    Keyboard.dismiss();
    setProfilesExpanded(false);
    setChatSettingsPage(undefined);
    router.push({ pathname: "/[page]", params: { page: next, ...(options?.view && { view: options.view }) } });
    setError(undefined);
  }, [router, setError]);

  const managementPageBack = useRef<() => void>(undefined);
  const registerManagementBack = useCallback((handler?: () => void) => { managementPageBack.current = handler; }, []);
  const closeModelSettings = useCallback(() => {
    Keyboard.dismiss();
    const stack = navigation.getState();
    const previous = stack?.routes[stack.index - 1]?.params;
    if (previous && "page" in previous && previous.page === "config") {
      router.back();
      return;
    }
    setSection("settings");
    if (router.canDismiss()) router.dismissAll();
    else router.replace("/");
  }, [navigation, router, setSection]);

  const closeManagement = useCallback(() => {
    Keyboard.dismiss();
    const stack = navigation.getState();
    const previous = stack?.routes[stack.index - 1]?.params;
    if (previous && "page" in previous && (previous.page === "manage" || previous.page === "profiles" || previous.page === "config")) router.back();
    else router.replace({ pathname: "/[page]", params: { page: "manage" } });
  }, [navigation, router]);

  useFocusEffect(useCallback(() => {
    return () => topicListRef.current?.close();
  }, []));

  useFocusEffect(useCallback(() => {
    if (Platform.OS !== "android" || (params.page && params.page !== "models" && params.page !== "config")) return;
    const subscription = BackHandler.addEventListener("hardwareBackPress", () => {
      if (params.page === "models") {
        (managementPageBack.current ?? closeModelSettings)();
        return true;
      }
      if (params.page === "config") {
        (managementPageBack.current ?? closeManagement)();
        return true;
      }
      if (page !== "topics") {
        showPage("topics");
        return true;
      }
      return false;
    });
    return () => subscription.remove();
  }, [closeManagement, closeModelSettings, page, params.page, showPage]));

  async function enablePush() {
    setPush("enabling");
    setError(undefined);
    try {
      await enablePushNotifications(session);
      setPush("enabled");
      haptic("success");
    } catch (failure) {
      haptic("error");
      setPush("idle");
      setError(failure instanceof Error ? failure.message : "无法启用通知。");
    }
  }

  async function checkUpdate() {
    if (updateInFlight.current) return;
    updateInFlight.current = true;
    haptic("light");
    setUpdateStatus("检查中…");
    let downloadRequested = false;
    try {
      const message = await checkUpdateManually((update) => new Promise<boolean>((resolve) => {
        setUpdateStatus("等待确认…");
        alert.alert("发现热更新", [update.message?.trim(),
          `时间：${update.publishedAt === undefined ? "未知" : formatDateTime(update.publishedAt)}`,
          `ID：${update.id}`,
        ].filter(Boolean).join("\n\n"), [
          { text: "取消", style: "cancel", onPress: () => resolve(false) },
          { text: "下载", onPress: () => { downloadRequested = true; haptic("medium"); setUpdateStatus("下载中…"); resolve(true); } },
        ], { cancelable: true, onDismiss: () => resolve(false) });
      }), () => new Promise<boolean>((resolve) => {
        if (downloadRequested) haptic("success");
        setUpdateStatus("等待确认…");
        alert.alert("热更新已下载", "是否立即重启应用以应用更新？", [
          { text: "稍后", style: "cancel", onPress: () => resolve(false) },
          { text: "立即重启", onPress: () => { setUpdateStatus("重启中…"); resolve(true); } },
        ], { cancelable: true, onDismiss: () => resolve(false) });
      }));
      if (message) alert.alert("热更新", message);
    } catch (failure) {
      haptic("error");
      alert.alert("热更新失败", failure instanceof Error ? failure.message : "请稍后重试。");
    } finally {
      updateInFlight.current = false;
      setUpdateStatus(undefined);
    }
  }

  function confirmDisconnect(discardIds?: readonly string[]) {
    const count = Object.keys(workspace.draftItems).length;
    if (!count) return void disconnect(discardIds);
    alert.alert("清除草稿并断开连接？", `本机的 ${count} 份未发送草稿和草稿附件将被清除。`, [
      { text: "取消", style: "cancel" },
      { text: "清除并断开", style: "destructive", onPress: () => void disconnect(discardIds) },
    ]);
  }

  async function disconnect(discardIds?: readonly string[]) {
    if (signingOut) return;
    setSigningOut(true);
    setError(undefined);
    try {
      await workspace.finishSession(onSignOut, discardIds);
      haptic("success");
    } catch (failure) {
      haptic("error");
      setError(failure instanceof Error ? failure.message : "退出登录失败。");
    } finally {
      setSigningOut(false);
    }
  }

  async function changeArchive(row: TopicListRow) {
    if (archiveInFlightRef.current) return;
    archiveInFlightRef.current = true;
    setArchiving(true);
    setError(undefined);
    try {
      await workspace.setTopicArchived(row.id, !archived, row.newProfileId);
      haptic("success");
    } catch (failure) {
      haptic("error");
      setError(failure instanceof Error ? failure.message : archived ? "无法恢复会话。" : "无法归档会话。");
    } finally {
      archiveInFlightRef.current = false;
      setArchiving(false);
    }
  }

  async function changeInfiniteFlow(enabled: boolean) {
    try {
      await workspace.setInfiniteFlow(enabled);
      showPage("topics");
    } catch (failure) {
      alert.alert("无法切换会话模式", failure instanceof Error ? failure.message : "请稍后重试。");
    }
  }

  function switchProfile(direction: -1 | 1) {
    if (profileSwitchBlocked || paging) return;
    const next = adjacentProfile(workspace.profiles, profile?.profile_id, direction);
    if (!next) return;
    Keyboard.dismiss();
    haptic("selection");
    setProfileTarget(next.profile_id);
  }

  const applicationSettings = <Group>
    <Toggle label="无限会话流" value={workspace.infiniteFlow} disabled={!workspace.ready || workspace.preferencesSaving}
      onChange={(enabled) => void changeInfiniteFlow(enabled)} />
    <Row divided title="配置档案" icon="settings" onPress={() => showPage("profiles")} />
    <Row divided title="模型设置" icon="model" onPress={() => chat ? setChatSettingsPage("models") : showPage("models")} />
    <Row divided title="管理" icon="manage" onPress={() => showPage("manage")} />
    <Row divided title="连接" value={connection} icon="link" onPress={() => showPage("connection")} />
    <Row divided title="搜索会话" icon="search" onPress={() => showPage("search")} />
    <Row divided title="本地缓存" icon="layers" onPress={() => showPage("storage")} />
    <Row divided title="已归档会话" icon="archive" onPress={() => showPage("archive")} />
    <Row divided title="版本信息" icon="info" onPress={() => showPage("version")} />
  </Group>;
  const settingsNavigation = <Group>
    <Row title="聊天" icon="chat" onPress={() => showPage("topics")} />
    <Row divided title="收件箱" icon="inbox" onPress={() => showPage("inbox")} />
  </Group>;
  const profilePicker = profilesExpanded && <ComposerSheet title="选择配置档案" closeLabel="关闭配置档案选择" onClose={() => setProfilesExpanded(false)}>
    <ScrollView style={layout.profileList}>
      {workspace.profiles.map((item) => <PickerRow key={item.profile_id} title={profileLabel(item)}
        leading={<ProfileAvatar profile={item} session={session} size={40} />} selected={item.profile_id === profile?.profile_id}
        trailing={item.profile_id === profile?.profile_id ? "check" : undefined} disabled={profileSwitchBlocked}
        feedback={item.profile_id === profile?.profile_id ? false : undefined}
        onPress={() => { if (!profileSwitchBlocked) {
          Keyboard.dismiss();
          if (infiniteHome) setProfileTarget(item.profile_id);
          else setProfileId(item.profile_id);
          setProfilesExpanded(false);
        } }} />)}
      {workspace.profiles.length === 0 && <Text style={styles.muted}>暂无可用配置档案</Text>}
    </ScrollView>
  </ComposerSheet>;
  const profilePosition = infiniteHome && profile && workspace.profiles.length > 1
    ? `${workspace.profiles.findIndex((item) => item.profile_id === profile.profile_id) + 1} / ${workspace.profiles.length}` : undefined;
  const renderProfileAvatar = (contextPercent?: number) => <Pressable accessibilityRole="button" accessibilityLabel={`选择配置档案${profile ? `，${profileLabel(profile)}` : ""}`}
    accessibilityState={{ expanded: profilesExpanded, disabled: profileSwitchBlocked || paging }} disabled={profileSwitchBlocked || paging}
    onPress={() => { if (!profileSwitchBlocked && !paging) { haptic("light"); Keyboard.dismiss(); setProfilesExpanded(true); } }}
    style={({ pressed }) => [layout.avatarButton, pressed && styles.faded]}>
    <Animated.View key={profile?.profile_id} style={[layout.avatar, { backgroundColor: colors.tint }]}
      entering={infiniteHome && !reduced ? FadeIn.duration(180) : undefined}
      exiting={infiniteHome && !reduced ? FadeOut.duration(140) : undefined}>
      <ProfileAvatar profile={profile} session={session} size={48} contextPercent={contextPercent} />
    </Animated.View>
    {profilePosition && <View aria-hidden style={layout.profileDots}>
      {workspace.profiles.length <= 7 ? workspace.profiles.map((item) => <View key={item.profile_id} style={[layout.profileDot,
        { backgroundColor: item.profile_id === profile?.profile_id ? colors.accent : colors.edge }]} />)
        : <Text style={[styles.caption, layout.profileCount]}>{profilePosition}</Text>}
    </View>}
  </Pressable>;

  if (workspace.sessionEnded) {
    return (
      <ScrollView contentContainerStyle={styles.content}>
        <Text accessibilityRole="header" style={styles.title}>设备会话已结束</Text>
        {workspace.pending.length > 0 && (
          <>
            <Text style={styles.muted}>请先复制下方待发送的内容，再重新配对。这些消息的送达状态尚未确认。</Text>
            {workspace.pending.map((item) => (
              <Card key={item.submission_id}><Text selectable style={styles.text}>{item.text}</Text></Card>
            ))}
          </>
        )}
        {Object.values(workspace.draftItems).map((item) => (
          <Card key={item.topic_id}><Text selectable style={styles.text}>草稿 · {item.text || "附件"}</Text></Card>
        ))}
        {error && <Notice>{error}</Notice>}
        {workspace.storageError && <Notice>{workspace.storageError}</Notice>}
        <Action
          title={workspace.pending.length ? "丢弃待发送内容并重新配对" : "重新配对"}
          disabled={signingOut}
          feedback={workspace.pending.length ? "warning" : "medium"}
          onPress={() => confirmDisconnect(workspace.pending.map((item) => item.submission_id))}
        />
      </ScrollView>
    );
  }

  function startConversation(newProfileId: string) {
    showPage("topics");
    setProfileId(newProfileId);
    router.push({ pathname: "/[page]", params: { page: "conversation", topicId: randomUUID(), newProfileId } });
  }

  if (!workspace.ready || openingNotification) return <View style={styles.pairContent}>
    {workspace.storageError ? <Notice>{workspace.storageError}</Notice>
      : <ActivityIndicator accessibilityLabel="正在恢复工作区" color={colors.accent} />}
  </View>;

  const headerActions = <View style={layout.headerActions}>
    <Pressable accessibilityRole="button" accessibilityLabel="设置中心" accessibilityState={{ expanded: chatSettingsOpen, disabled: profileSwitchBlocked || paging }}
      disabled={profileSwitchBlocked || paging} onPress={() => {
        haptic("light");
        if (chat) { Keyboard.dismiss(); setChatSettingsPage("center"); } else showPage("settings");
      }} style={({ pressed }) => [layout.backLink, pressed && styles.faded]}>
      <Icon name="settings" size={22} color={colors.accent} />
    </Pressable>
    <Pressable accessibilityRole="button" accessibilityLabel={inboxLabel} accessibilityState={{ disabled: profileSwitchBlocked || paging }}
      disabled={profileSwitchBlocked || paging} onPress={() => {
        haptic("light");
        Keyboard.dismiss();
        setInboxProfileId(undefined);
        router.push({ pathname: "/[page]", params: { page: "inbox" } });
      }} style={({ pressed }) => [layout.backLink, pressed && styles.faded]}>
      <InboxIcon count={unreadInboxIds.size} color={colors.accent} />
    </Pressable>
  </View>;

  if (chat && workspace.draftLoading) return <View style={styles.pairContent}>
    {workspace.missingDraftFiles ? <>
      <Notice>无法恢复草稿附件。</Notice>
      <Text selectable style={styles.text}>{drafts[chat.id]}</Text>
      <Action title="重试" onPress={() => void workspace.restoreDraftFiles(chat.id)} />
      <Action title="移除附件" onPress={() => alert.alert("移除草稿附件？", "保留文字，移除无法读取的附件。", [
        { text: "取消", style: "cancel" },
        { text: "移除", style: "destructive", onPress: () => workspace.changeDraft(chat.id, { files: [] }) },
      ])} />
      <Action title="返回" onPress={goBack} />
    </>
      : <ActivityIndicator color={colors.accent} accessibilityLabel="正在恢复附件" />}
  </View>;

  if (chat) {
    const { id, newProfileId } = chat;
    const topicProfileId = topic?.profile_id ?? newProfileId ?? pendingFirst?.profile_id;
    const headerTitle = infiniteHome ? <Animated.View key={profile?.profile_id}
      entering={reduced ? undefined : FadeIn.duration(180)} exiting={reduced ? undefined : FadeOut.duration(140)}
      accessible accessibilityRole="adjustable"
      accessibilityLabel={profile ? `配置档案，${profileLabel(profile)}` : "配置档案"}
      accessibilityValue={profilePosition ? { text: profilePosition } : undefined}
      accessibilityActions={[{ name: "increment", label: "下一个配置档案" }, { name: "decrement", label: "上一个配置档案" }]}
      onAccessibilityAction={({ nativeEvent }) => switchProfile(nativeEvent.actionName === "increment" ? 1 : -1)}>
      <Text numberOfLines={1} style={[styles.heading, layout.profileName]}>{profile ? profileLabel(profile) : "Hermes"}</Text>
    </Animated.View> : chatTitle;
    return (
      <View style={styles.frame}>
        <Conversation
          key={infiniteHome ? "infinite" : id}
          id={id}
          renderHeader={(status, percent) => <PageHeader title={headerTitle} subtitle={status}
            leading={infiniteHome ? renderProfileAvatar(percent) : <BackLink title={archived ? "已归档会话" : "话题列表"} onPress={goBack}>
              {status && <ProfileAvatar profile={workspace.profiles.find((item) => item.profile_id === topicProfileId)}
                session={session} size={30} contextPercent={percent} />}
            </BackLink>}
            trailing={headerActions} />}
          targetMessageId={id === params.topicId && typeof params.messageId === "string" ? params.messageId : undefined}
          topic={topic}
          newProfileId={newProfileId}
          settingsOpen={chatSettingsOpen}
          modelSettingsOpen={chatSettingsPage === "models"}
          onBackToSettings={() => setChatSettingsPage("center")}
          settingsProfile={infiniteHome ? profile : undefined}
          settingsNavigation={settingsNavigation}
          applicationSettings={applicationSettings}
          paging={infiniteHome && paging}
          renderTranscript={infiniteHome && profile ? (props) => <ProfilePager
            key={JSON.stringify(workspace.profiles.map((item) => item.profile_id))}
            profileIds={workspace.profiles.map((item) => item.profile_id)} profileId={profile.profile_id}
            targetId={profileTarget} enabled={!profileSwitchBlocked && !profilesExpanded}
            onMovingChange={setPaging}
            onSelect={(next) => {
              Keyboard.dismiss();
              haptic("selection");
              setProfileId(next);
              setProfileTarget(undefined);
            }}>
            {workspace.profiles.map((item) => {
              const stream = workspace.streamTopics[item.profile_id];
              const detail = stream ? workspace.topicDetails[stream.id] : undefined;
              const active = item.profile_id === profile.profile_id && !paging;
              return <View key={item.profile_id} style={styles.frame} collapsable={false}
                pointerEvents={active ? "auto" : "none"} accessibilityElementsHidden={!active} aria-hidden={!active}
                importantForAccessibility={active ? "auto" : "no-hide-descendants"}>
                <ConversationTranscript {...props} ref={active ? props.ref : undefined} active={active} infiniteHistory
                  id={stream?.id ?? ""} newProfileId={item.profile_id}
                  targetMessageId={stream?.id === params.topicId ? props.targetMessageId : undefined}
                  topic={detail?.topic ?? workspace.topics.find((topic) => topic.topic_id === stream?.id)}
                  workspace={{ ...workspace, detail, streamTopic: stream ?? { id: "", profileId: item.profile_id },
                    error: active ? workspace.error : undefined, storageError: active ? workspace.storageError : undefined }} />
              </View>;
            })}
          </ProfilePager> : undefined}
          onSwitchBlockedChange={infiniteHome ? setProfileSwitchBlocked : undefined}
          onOpenTopic={openChatTopic} onExitChat={exitChat}
          onCloseSettings={() => setChatSettingsPage(undefined)}
          workspace={workspace}
          session={session}
          draft={drafts[id] ?? ""}
          onDraftChange={(text) => workspace.changeDraft(id, { text }, newProfileId)}
          attachments={draftAttachments[id] ?? []}
          onAttachmentsChange={(files) => workspace.changeDraft(id, { files }, newProfileId)}
        />
        {infiniteHome && profilePicker}
        {workspace.detail?.topic.topic_id === id && workspace.network !== "offline" && workspace.connector_online !== false
          && (workspace.activity === undefined
            ? hasActiveStreaming(workspace.detail.messages)
            : workspace.activity === "running") && <AssistantStreamBorder />}
      </View>
    );
  }

  if (inboxItem) {
    return <InboxDetail item={inboxItem} profiles={workspace.profiles} session={session} onBack={goBack} />;
  }

  const content = managementPage && profile ? (
    <ManagementScreen key={`${profile.profile_id}:${managementPage}${params.view ? `:${params.view}` : ""}`}
      page={managementPage} profile={profile} request={workspace.call}
      onBack={managementPage === "models" ? closeModelSettings : closeManagement} onTabVisibilityChange={setManagementTabsVisible}
      onRequestBackChange={managementPage === "models" || managementPage === "config" ? registerManagementBack : undefined}
      initialView={managementPage === "models" && params.view === "keys" ? "keys" : undefined}
      onOpenPage={managementPage === "config" ? openManagementPage : undefined}
      profileSelector={(managementPage === "models" || managementPage === "config")
        && <ManagementProfileSelector profiles={workspace.profiles} profile={profile} onProfile={setProfileId} />} />
  ) : (
    <>
      {page === "topics" ? (
        <PageHeader
          leading={renderProfileAvatar()}
          title={<Pressable accessibilityRole="button" accessibilityLabel={connection + "。打开连接设置"}
            onPress={() => { haptic("light"); showPage("connection"); }}
            style={({ pressed }) => [layout.connectionSummary, pressed && styles.faded]}>
            <Text accessibilityRole="header" numberOfLines={1} style={[styles.wordmark, layout.wordmark, layout.brand]}>Hermes</Text>
            <View style={[layout.dot, { backgroundColor: connected ? "#2F9461" : "#888888" }]} />
          </Pressable>}
          trailing={infiniteHome ? headerActions : <Pressable accessibilityRole="button" accessibilityLabel="新建会话" accessibilityState={{ disabled: !profile }} disabled={!profile}
            onPress={() => { if (profile) { haptic("medium"); startConversation(profile.profile_id); } }}
            style={({ pressed }) => [layout.compose, { backgroundColor: colors.accentFill }, (pressed || !profile) && styles.faded]}>
            <Icon name="compose" color={colors.onAccent} size={21} />
          </Pressable>}
        />
      ) : <PageHeader title={workspace.infiniteFlow && page === "settings" ? "设置中心" : pageTitle}
        leading={settingsPage === "models" ? <BackLink title="设置中心" onPress={closeModelSettings} />
          : settingsPage ? <BackLink title={sections[rootSection].title} onPress={goBack} />
          : params.page === "inbox" ? <BackLink title="聊天" onPress={() => router.canDismiss() ? goBack() : router.replace("/")} />
          : workspace.infiniteFlow && page === "inbox" ? <BackLink title="聊天" onPress={() => showPage("topics")} /> : undefined}
        trailing={page === "inbox" ? <MarkInboxReadAction items={workspace.inboxIndex} profileId={inboxProfileId} unreadIds={unreadInboxIds} onMarkRead={markRead} />
          : workspace.infiniteFlow && page === "settings" ? <CloseButton accessibilityLabel="返回聊天" onPress={() => showPage("topics")} /> : undefined} />}
      <ScrollView
        onScrollBeginDrag={() => topicListRef.current?.close()}
        contentContainerStyle={[styles.content, layout.page]}
        keyboardShouldPersistTaps="handled"
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={async () => {
          if (refreshing) return;
          haptic("light");
          setRefreshing(true);
          try { await workspace.refresh(); } finally { setRefreshing(false); }
        }} tintColor={colors.accent} colors={[colors.accent]} />}
      >
        {error && <Notice>{error}</Notice>}
        {workspace.error && <Notice>{workspace.error}</Notice>}
        {workspace.storageError && <Notice>{workspace.storageError}</Notice>}
        {infiniteHome && (!workspace.ready || profile ? <ActivityIndicator accessibilityLabel="正在恢复持续会话" color={colors.accent} />
          : <EmptyState icon="chat" title="暂无可用配置档案" />)}
        {page === "topics" && topicListPage && <Pressable accessibilityRole="button" accessibilityLabel="搜索会话和消息"
          style={({ pressed }) => [styles.row, { backgroundColor: colors.field, paddingHorizontal: 14, minHeight: 44, borderRadius: 12 }, pressed && styles.faded]}
          onPress={() => { haptic("light"); showPage("search"); }}>
          <Icon name="search" size={18} color={colors.muted} /><Text style={styles.muted}>搜索会话和消息</Text>
        </Pressable>}
        {page === "search" && <SearchPage workspace={workspace}
          open={(id, messageId, isArchived) => router.push({ pathname: "/[page]", params: {
            page: "conversation", topicId: id, messageId, archived: isArchived ? "1" : undefined,
          } })} />}
        {page === "storage" && <CacheSettings workspace={workspace} />}
        {page === "archive" && workspace.directory_v2 && <ArchivePage workspace={workspace} busy={archiving} list={topicListRef}
          open={({ id }) => router.push({ pathname: "/[page]", params: { page: "conversation", topicId: id, archived: "1" } })}
          restore={(row) => void changeArchive(row)} />}
        {topicListPage && (rows.length > 0 ? (
          <TopicList ref={topicListRef} key={archived ? "archive" : profile?.profile_id} rows={rows} archived={archived} busy={archiving}
            onPin={(id) => void workspace.togglePin(id).catch(() => alert.alert("无法保存置顶", "请稍后重试。"))}
            onOpen={({ id, newProfileId }) => router.push({ pathname: "/[page]", params: {
              page: "conversation", topicId: id, newProfileId, archived: archived ? "1" : undefined,
            } })} onArchive={(row) => void changeArchive(row)} />
        ) : workspace.ready ? (
          <EmptyState icon={archived ? "archive" : "topics"} title={archived ? "暂无已归档会话" : "暂无话题"}
            description={archived ? undefined : "点击新建按钮开始对话。"} />
        ) : null)}
        {page === "inbox" && <InboxPage workspace={workspace} profile={inboxProfileId}
          onProfile={setInboxProfileId} open={(item) => {
            setInboxItem(item);
            router.push({ pathname: "/[page]", params: { page: "inbox-item" } });
          }} />}
        {page === "settings" && <>{workspace.infiniteFlow && settingsNavigation}{applicationSettings}</>}
        {page === "version" && (
          <>
            <View>
              <SectionLabel>应用版本</SectionLabel>
              <View style={[styles.listItem, layout.ruledRow, { borderColor: colors.edge }]}>
                <Text style={styles.text}>热更新版本</Text>
                <Text selectable style={[styles.caption, layout.updateValue, currentUpdate.builtAt !== undefined && layout.updateId]}>{currentUpdate.id}</Text>
              </View>
              <View style={[styles.listItem, layout.ruledRow, { borderColor: colors.edge }]}>
                <Text style={styles.text}>构建时间</Text>
                <Text selectable style={[styles.caption, layout.updateValue]}>
                  {currentUpdate.builtAt === undefined ? "—" : formatDateTime(currentUpdate.builtAt)}
                </Text>
              </View>
            </View>
            <View style={layout.updateNotes}>
              <SectionLabel>更新内容</SectionLabel>
              <Text selectable style={currentUpdate.message ? styles.text : styles.muted}>
                {currentUpdate.message ?? "暂无更新说明"}
              </Text>
            </View>
            {Platform.OS !== "web" && (
              <Pressable accessibilityRole="button" accessibilityLabel={updateStatus ?? "检查更新"}
                accessibilityState={{ busy: !!updateStatus, disabled: updateDisabled }} disabled={updateDisabled}
                onPress={() => void checkUpdate()}
                style={({ pressed }) => [styles.listItem, layout.ruledRow, { borderColor: colors.edge }, pressed && styles.faded]}>
                <Icon name="refresh" size={21} color={colors.accent} />
                <Text style={[styles.text, layout.grow]}>{updateStatus ?? "检查更新"}</Text>
              </Pressable>
            )}
            <AgentVersionSection profiles={workspace.profiles} request={workspace.call} connected={connected} />
          </>
        )}
        {page === "profiles" && <ProfileSettings profiles={workspace.profiles} session={session} onSave={workspace.saveProfilePreferences}
          onOpenConfig={(id) => { setProfileId(id); showPage("config"); }} />}
        {page === "models" && !profile && <EmptyState icon="model" title="暂无 Hermes 配置档案" />}
        {(page === "manage" || (managementPage && managementPage !== "models")) && (
          <ManagementMenu profiles={workspace.profiles} profile={profile} onProfile={setProfileId} onOpen={showPage} />
        )}
        {page === "connection" && (
          <>
            <View>
              <Text accessibilityRole="header" style={styles.sectionLabel}>服务器</Text>
              <View style={[styles.listItem, layout.address, { backgroundColor: colors.tint }]}>
                <Icon name="server" size={21} color={colors.accent} />
                <Text selectable style={[styles.text, layout.grow]}>{session.origin}</Text>
              </View>
            </View>
            <View style={layout.connectionStatus}>
              <SectionLabel>连接状态</SectionLabel>
              <ConnectionRow icon="link" label="应用连接" value={{ online: "在线", offline: "离线", connecting: "连接中…" }[workspace.network]} online={workspace.network === "online"} />
              <ConnectionRow icon="activity" label="实时更新" value={workspace.live ? "已连接" : "重新连接中…"} online={workspace.live} />
              <ConnectionRow icon="server" label="Hermes 连接器" value={workspace.connector_online === undefined ? "未知" : workspace.connector_online ? "在线" : "离线"} online={workspace.connector_online === true} />
            </View>
            <View style={styles.row}>
              <Action icon="refresh" title="刷新" disabled={workspace.refreshing} onPress={() => void workspace.refresh()} />
              {pushAvailable && (
                <Action icon="bell" title={push === "enabled" ? "通知已启用" : push === "enabling" ? "启用中…" : "启用通知"}
                  disabled={push !== "idle" || workspace.network !== "online"} onPress={() => void enablePush()} />
              )}
            </View>
            <HealthDetails workspace={workspace} />
            {workspace.pending.length > 0 && (
              <Text style={styles.muted}>请先在对应的话题中处理待发送的消息，再退出登录。</Text>
            )}
            <Pressable accessibilityRole="button" accessibilityState={{ disabled: disconnectDisabled }}
              disabled={disconnectDisabled}
              onPress={() => { haptic("warning"); confirmDisconnect(); }}
              style={({ pressed }) => [layout.disconnect, { borderColor: colors.edge }, (pressed || disconnectDisabled) && styles.faded]}>
              <Icon name="logout" size={21} color={colors.error} />
              <Text style={[styles.label, { color: colors.error }]}>{signingOut ? "正在退出…" : "退出此设备"}</Text>
            </Pressable>
          </>
        )}
      </ScrollView>
    </>
  );

  return (
    <>
      <View style={styles.frame}>
        {content}
      </View>
      {page === "topics" && profilePicker}
      {!workspace.infiniteFlow && params.page !== "inbox" && (!settingsPage || (managementPage && managementTabsVisible)) && (
        <View accessibilityRole="tablist" style={[layout.tabs, { borderColor: colors.edge, backgroundColor: colors.background }]}>
          {tabs.map((id) => {
            const { title, icon, activeIcon } = sections[id];
            const active = section === id;
            const color = active ? colors.accent : colors.muted;
            return (
              <Pressable key={id} accessibilityRole="tab" accessibilityLabel={id === "inbox" ? inboxLabel : title} accessibilityState={{ selected: active }}
                onPress={() => { if (!active) haptic("selection"); showPage(id); }}
                style={({ pressed }) => [layout.tab, pressed && styles.faded]}>
                {id === "inbox" ? <InboxIcon count={unreadInboxIds.size} active={active} size={23} color={color} />
                  : <Icon name={active ? activeIcon : icon} size={23} color={color} />}
                <Text style={[layout.tabLabel, { color }]}>{title}</Text>
              </Pressable>
            );
          })}
        </View>
      )}
    </>
  );
}

export default function WorkspaceScreen() {
  const { styles } = useTheme();
  const params = useLocalSearchParams<WorkspaceParams>();
  return <SafeAreaView style={[styles.frame, layout.clip]}><Workspace key={params.messageId} params={params} /></SafeAreaView>;
}

const layout = StyleSheet.create({
  clip: { overflow: "hidden" },
  page: { width: "100%", maxWidth: 680, alignSelf: "center", paddingTop: 10 },
  wordmark: { fontSize: 18, lineHeight: 24, fontWeight: "700" },
  brand: { flexShrink: 1 },
  grow: { flex: 1, minWidth: 0 },
  compose: { width: 48, height: 48, borderRadius: 12, alignItems: "center", justifyContent: "center" },
  avatarButton: { alignItems: "center", gap: 2.5 },
  avatarBackLink: { flexDirection: "row", gap: 2, width: 50 },
  avatar: { width: 48, height: 48, borderRadius: 24, alignItems: "center", justifyContent: "center" },
  connectionSummary: { flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 8, minHeight: 48, maxWidth: "100%" },
  dot: { width: 8, height: 8, borderRadius: 4 },
  profileList: { flexGrow: 0, flexShrink: 1 },
  profileName: { textAlign: "center" },
  profileDots: { flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 2.5 },
  profileDot: { width: 2.5, height: 2.5, borderRadius: 1.5 },
  profileCount: { fontSize: 6.5, lineHeight: 9.5, includeFontPadding: false },
  updateNotes: { gap: 8 },
  ruledRow: { borderBottomWidth: StyleSheet.hairlineWidth, minHeight: 56 },
  address: { borderRadius: 12, paddingHorizontal: 16, marginTop: 8 },
  connectionStatus: { marginTop: 4 },
  check: { width: 19, height: 19, borderRadius: 10, alignItems: "center", justifyContent: "center" },
  disconnect: { borderTopWidth: StyleSheet.hairlineWidth, minHeight: 56, paddingVertical: 12, flexDirection: "row",
    alignItems: "center", justifyContent: "center", gap: 10 },
  value: { flexShrink: 1, maxWidth: "46%", textAlign: "right" },
  updateValue: { flex: 1, minWidth: 0, textAlign: "right" },
  updateId: { fontFamily: Platform.select({ ios: "Menlo", android: "monospace", default: "monospace" }) },
  backLink: { width: 48, minHeight: 48, alignItems: "center", justifyContent: "center" },
  headerActions: { flexDirection: "row", alignItems: "center" },
  tabs: { width: "100%", maxWidth: 680, alignSelf: "center", flexDirection: "row", borderTopWidth: StyleSheet.hairlineWidth, paddingHorizontal: 8 },
  tab: { flex: 1, minHeight: 56, justifyContent: "center", alignItems: "center", gap: 3, paddingVertical: 6, paddingHorizontal: 2 },
  tabLabel: { fontSize: 13, fontWeight: "600", textAlign: "center" },
});
