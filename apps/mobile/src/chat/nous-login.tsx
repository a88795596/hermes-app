import { useEffect, useRef, useState } from "react";
import { ActivityIndicator, Text } from "react-native";
import type { useWorkspace } from "../sync/use-workspace";
import { Action, Notice, useTheme } from "../ui/theme";
import { ComposerSheet } from "./composer-menu";

type Login = { session_id: string; url: string; code: string; expires_in: number; interval: number };
const outcomes: Record<string, string> = { approved: "此配置档案已登录 Nous。", denied: "此次登录已被拒绝。",
  expired: "登录已过期。", cancelled: "登录已取消。", error: "Hermes 未能完成登录。" };

export function NousLogin({ profileId, call, onClose, onOpenLink }: {
  profileId: string; call: ReturnType<typeof useWorkspace>["call"]; onClose: () => void; onOpenLink: (url: string) => void;
}) {
  const { styles, colors } = useTheme();
  const [login, setLogin] = useState<Login>();
  const [starting, setStarting] = useState(false);
  const [notice, setNotice] = useState("");
  const [pollAttempt, setPollAttempt] = useState(0);
  const [pollError, setPollError] = useState(false);
  const live = useRef(false);
  const current = useRef<Login | undefined>(undefined);
  const inFlight = useRef(false);
  const path = `/profiles/${profileId}/manage/nous.`;
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
      const session = current.current;
      current.current = undefined;
      if (session) void call(path + "cancel", { method: "POST", body: { input: { session_id: session.session_id } } }).catch(() => {});
    };
  }, [call, path]);

  async function start() {
    if (inFlight.current || current.current) return;
    inFlight.current = true;
    setStarting(true); setNotice(""); setPollError(false);
    try {
      const next = await call<Login>(path + "start", { method: "POST", body: {} });
      if (!live.current) {
        void call(path + "cancel", { method: "POST", body: { input: { session_id: next.session_id } } }).catch(() => {});
        return;
      }
      current.current = next;
      setLogin(next);
    } catch (error) {
      if (live.current) setNotice(error instanceof Error ? error.message : "无法开始登录。");
    } finally {
      inFlight.current = false;
      if (live.current) setStarting(false);
    }
  }

  useEffect(() => {
    if (!login) return;
    const { session_id, interval } = login;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      try {
        const reply = await call<{ status: string }>(path + "poll", { method: "POST", signal: controller.signal,
          body: { input: { session_id } } });
        if (controller.signal.aborted) return;
        if (reply.status === "pending") { timer = setTimeout(poll, interval * 1000); return; }
        current.current = undefined; setLogin(undefined);
        setNotice(outcomes[reply.status] ?? "Hermes 未确认登录结果。");
      } catch (error) {
        if (!controller.signal.aborted) {
          setNotice(error instanceof Error ? error.message : "无法查询登录状态。");
          setPollError(true);
        }
      }
    }
    timer = setTimeout(poll, 250);
    return () => { controller.abort(); clearTimeout(timer); };
  }, [call, login, path, pollAttempt]);

  return <ComposerSheet title="登录 Nous" onClose={onClose}>
    {starting && <ActivityIndicator accessibilityLabel="正在获取登录码" color={colors.accent} />}
    {!!notice && <Notice>{notice}</Notice>}
    {login ? <>
      <Text selectable style={styles.heading}>{login.code}</Text>
      <Text style={styles.caption}>在 Nous 授权页面核对并确认此登录码。</Text>
      <Action title="打开授权页面" primary onPress={() => onOpenLink(login.url)} />
      {pollError && <Action title="重新查询" onPress={() => { setNotice(""); setPollError(false); setPollAttempt((value) => value + 1); }} />}
      <Action title="取消登录" onPress={onClose} />
    </> : !starting && notice !== outcomes.approved && <Action title="获取登录码" primary onPress={() => void start()} />}
  </ComposerSheet>;
}
