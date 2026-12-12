import { useGlobalSearchParams, useRootNavigationState, useRouter } from "expo-router";
import { StatusBar } from "expo-status-bar";
import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { ActivityIndicator, Pressable, Text, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import type { InboxItem, Topic } from "@hermes-mobile/protocol";
import { Pairing } from "./auth/pairing";
import { loadSession, saveSession, type Session } from "./auth/session";
import { enablePushNotifications, observeNotificationOpens, pushAvailable } from "./notifications";
import { pairDevice } from "./sync/api";
import { useWorkspace } from "./sync/use-workspace";
import { setAppSkin, useTheme } from "./ui/theme";
import { useAlert } from "./ui/alerts";

export type Section = "topics" | "inbox" | "settings";
type NotificationRoute = { page?: "conversation" | "inbox-item"; topicId?: string; messageId?: string };

function useSignedInWorkspace(session: Session, onSignOut: () => Promise<void>) {
  const params = useGlobalSearchParams<{ page?: string; topicId?: string; messageId?: string; newProfileId?: string }>();
  const topicId = params.page === "conversation" && typeof params.topicId === "string" ? params.topicId : null;
  const [section, setSection] = useState<Section>("topics");
  // undefined 表示尚未检查启动通知，null 表示当前无需等待通知路由。
  const [notificationRoute, setNotificationRoute] = useState<NotificationRoute | null>();
  const atNotification = !!notificationRoute && params.page === notificationRoute.page
    && (!notificationRoute.topicId || (params.topicId === notificationRoute.topicId && params.messageId === notificationRoute.messageId));
  if (atNotification) setNotificationRoute(null);
  const openingNotification = notificationRoute !== null && !atNotification;
  const [profileId, setProfileId] = useState<string>();
  const workspace = useWorkspace(session, topicId, topicId !== null && typeof params.newProfileId === "string",
    !openingNotification && !params.page && section === "topics" ? { profileId } : undefined);
  const skin = workspace.displaySettings?.skin;
  useEffect(() => {
    setAppSkin(skin);
    return () => setAppSkin("system");
  }, [skin]);
  const [inboxProfileId, setInboxProfileId] = useState<string>();
  const [inboxItem, setInboxItem] = useState<InboxItem>();
  const drafts = Object.fromEntries(Object.values(workspace.draftItems).map((row) => [row.topic_id, row.text]));
  const { draftAttachments } = workspace;
  const [signingOut, setSigningOut] = useState(false);
  const [push, setPush] = useState<"idle" | "enabling" | "enabled">("idle");
  const [error, setError] = useState<string>();
  const archiveInFlight = useRef(false);
  const [archiving, setArchiving] = useState(false);
  return {
    session, onSignOut, workspace, section, setSection, profileId, setProfileId, inboxProfileId, setInboxProfileId,
    inboxItem, setInboxItem, drafts, draftAttachments,
    signingOut, setSigningOut, push, setPush, error, setError, archiveInFlight, archiving, setArchiving,
    openingNotification, setNotificationRoute,
  };
}

const WorkspaceContext = createContext<ReturnType<typeof useSignedInWorkspace> | null>(null);

function SignedInWorkspace({ session, onSignOut, children }: {
  session: Session; onSignOut: () => Promise<void>; children: ReactNode;
}) {
  const router = useRouter();
  const alert = useAlert();
  const rootKey = useRootNavigationState()?.key;
  const navigationInitialized = useRef(false);
  const value = useSignedInWorkspace(session, onSignOut);
  const { workspace: { ready, readInboxItem, readNotificationTopic, restoreNotificationStream, network, sessionEnded },
    setSection, setProfileId, setInboxItem, setInboxProfileId, setError, setPush, setNotificationRoute } = value;

  useEffect(() => {
    if (!pushAvailable || network !== "online" || sessionEnded) return;
    let active = true;
    void enablePushNotifications(session, false).then((enabled) => {
      if (active && enabled) setPush("enabled");
    }).catch(() => { /* 设置中的启用入口可重试注册。 */ });
    return () => { active = false; };
  }, [network, session, sessionEnded, setPush]);

  useEffect(() => {
    if (!rootKey || !ready || sessionEnded) return;
    let active = true;
    let latest = 0;
    const controller = new AbortController();
    const stop = observeNotificationOpens(async (target) => {
      const intent = ++latest;
      const requestFailed = (failure: unknown) => {
        if (active && intent === latest) throw failure;
      };
      if ("topic_id" in target) {
        const detail = await readNotificationTopic(target.topic_id, controller.signal, target.message_id).catch(requestFailed);
        if (!detail || !active || intent !== latest) return;
        if (detail.topic.topic_id !== target.topic_id || !detail.messages.some((message) => message.message_id === target.message_id)) {
          throw new Error("找不到通知对应的消息。");
        }
        const openStream = await restoreNotificationStream(detail);
        if (!active || intent !== latest) return;
        setSection("topics");
        setProfileId(detail.topic.profile_id);
        setError(undefined);
        const params = { topicId: target.topic_id, messageId: target.message_id };
        if (openStream) {
          setNotificationRoute(params);
          router.dismissTo({ pathname: "/", params });
        } else {
          const destination = { page: "conversation" as const, ...params };
          setNotificationRoute(destination);
          const route = { pathname: "/[page]" as const, params: { ...destination, ...(detail.topic.archived && { archived: "1" }) } };
          if (router.canDismiss()) router.replace(route);
          else router.push(route);
        }
      } else {
        const item = await readInboxItem(target.inbox_id, controller.signal).catch(requestFailed);
        if (!item || !active || intent !== latest) return;
        setSection("inbox");
        setInboxProfileId(item.profile_id);
        setInboxItem(item);
        setError(undefined);
        setNotificationRoute({ page: "inbox-item" });
        if (router.canDismiss()) router.dismissAll();
        router.push({ pathname: "/[page]", params: { page: "inbox-item" } });
      }
    }, (failure) => {
      if (active) {
        setNotificationRoute(null);
        alert.alert("无法打开通知", failure instanceof Error ? failure.message : "请稍后重试。");
      }
    }, () => {
      if (!navigationInitialized.current && router.canDismiss()) router.dismissTo("/");
      setNotificationRoute(null);
    });
    navigationInitialized.current = true;
    return () => { active = false; controller.abort(); stop(); };
  }, [alert, readInboxItem, readNotificationTopic, restoreNotificationStream, rootKey, ready, router, sessionEnded, setNotificationRoute,
    setError, setInboxItem, setInboxProfileId, setProfileId, setSection]);
  const { completion, dismissCompletion } = value.workspace;
  return <WorkspaceContext value={value}>
    {children}
    {completion && value.push !== "enabled" && !value.openingNotification && (
      <CompletionNotice topic={completion} dismiss={dismissCompletion} />
    )}
  </WorkspaceContext>;
}

// Expo already displays a foreground banner when notifications are enabled.
function CompletionNotice({ topic, dismiss }: { topic: Topic; dismiss: () => void }) {
  const { colors, styles } = useTheme();
  const router = useRouter();
  useEffect(() => {
    const timer = setTimeout(dismiss, 4500);
    return () => clearTimeout(timer);
  }, [dismiss, topic]);
  return <SafeAreaView edges={["top"]} pointerEvents="box-none"
    style={{ position: "absolute", top: 0, left: 16, right: 16, alignItems: "center" }}>
    <Pressable accessibilityRole="button" accessibilityLiveRegion="polite"
      style={{ backgroundColor: colors.tint, paddingVertical: 12, paddingHorizontal: 18, borderRadius: 24 }}
      onPress={() => {
        dismiss();
        router.push({ pathname: "/[page]", params: { page: "conversation", topicId: topic.topic_id } });
      }}>
      <Text numberOfLines={1} style={styles.heading}>已完成 · {topic.title}</Text>
    </Pressable>
  </SafeAreaView>;
}

export function useWorkspaceContext() {
  const context = useContext(WorkspaceContext);
  if (!context) throw new Error("WorkspaceProvider is missing.");
  return context;
}

export function WorkspaceProvider({ children }: { children: ReactNode }) {
  const { colors, dark, styles } = useTheme();
  const [session, setSession] = useState<Session | null>();
  const [error, setError] = useState<string>();
  useEffect(() => {
    void loadSession().then(setSession).catch((failure: unknown) => {
      setError(failure instanceof Error ? failure.message : "无法恢复设备会话，请重新配对。");
      setSession(null);
    });
  }, []);

  async function pair(origin: string, token: string) {
    const next = await pairDevice(origin, token);
    await saveSession(next);
    setError(undefined);
    setSession(next);
  }

  async function signOut() {
    await saveSession(null);
    setSession(null);
  }

  return <>
    <StatusBar style={dark ? "light" : "dark"} />
    {session ? (
      <SignedInWorkspace session={session} onSignOut={signOut}>{children}</SignedInWorkspace>
    ) : (
      <SafeAreaView style={styles.frame}>
        {session === undefined ? (
          <View style={styles.pairContent}>
            <ActivityIndicator accessibilityLabel="正在恢复设备会话" color={colors.accent} />
          </View>
        ) : (
          <Pairing onPair={pair} initialError={error} />
        )}
      </SafeAreaView>
    )}
  </>;
}
