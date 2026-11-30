import { useEffect, useState } from "react";
import { StyleSheet, Text, View } from "react-native";
import type { AgentUpdatePreview, AgentUpdateStarted, AgentUpdateStatus, AgentVersionInfo, Profile } from "@hermes-mobile/protocol";
import type { useWorkspace } from "../sync/use-workspace";
import { Action, Notice, SectionLabel, useTheme } from "../ui/theme";
import { ActionState, useManagementAction, useManagementCall, useManagementData } from "./shared";

export function AgentVersionSection({ profiles, request, connected }: {
  profiles: Profile[]; request: ReturnType<typeof useWorkspace>["call"]; connected: boolean;
}) {
  const { colors, styles } = useTheme();
  const canRead = connected && profiles.length > 0;
  const read = useManagementCall(request, profiles[0]?.profile_id);
  const { data, error, loading, reload } = useManagementData<AgentVersionInfo>(read, "agent.version", undefined, canRead);
  const [preview, setPreview] = useState<AgentUpdatePreview>();
  const info = preview?.version ?? data;
  const owner = profiles.find(profile => profile.label === info?.owner_profile);
  const update = useManagementCall(request, owner?.profile_id);
  const action = useManagementAction();
  const [watch, setWatch] = useState<{ action_id?: string }>();
  const [activity, setActivity] = useState<AgentUpdateStatus>();
  const [statusError, setStatusError] = useState<string>();
  const canCheckStatus = canRead && !!data?.owner_profile;

  useEffect(() => {
    if (!canCheckStatus) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    let wasRunning = !!watch?.action_id;
    let retries = 0;
    async function check() {
      try {
        const next = await read<AgentUpdateStatus>("agent.update.status", watch, controller.signal);
        if (controller.signal.aborted) return;
        setActivity(next);
        setStatusError(undefined);
        if (next.state === "running") {
          wasRunning = true;
          retries = 0;
          timer = setTimeout(check, 3000);
        } else if (wasRunning && next.state === "unknown" && retries++ < 6) {
          timer = setTimeout(check, 5000);
        } else if (wasRunning) {
          void reload();
        }
      } catch (failure) {
        if (controller.signal.aborted) return;
        setStatusError(failure instanceof Error ? failure.message : "暂时无法读取升级状态。");
        if (wasRunning && retries++ < 6) timer = setTimeout(check, 5000);
      }
    }
    void check();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [canCheckStatus, read, reload, watch]);

  const running = activity?.state === "running";
  const available = info?.availability === "available";
  const external = info?.availability === "external";
  const canUpgrade = canRead && !!owner && !external && !running && !loading && !error && !action.busy;
  const current = !connected ? "未连接" : !profiles.length ? "暂无配置档案"
    : info?.current_version ?? (loading ? "读取中…" : "暂不可用");
  const hint = external ? `此安装由主机管理（${info.install_method}），请在主机上升级。`
    : info && !info.owner_profile ? "控制台暂时无法提供升级信息。"
    : info && !owner ? "当前配对范围不包含控制台所属档案。"
    : info?.availability === "held" ? "当前更新通道保留此版本。"
    : info?.availability === "current" ? "已是最新版本"
    : info?.availability === "unknown" && !info.published_stable_version ? "更新源暂未返回版本，可点刷新重试。"
    : available && !info.target_version ? "有可用更新" : undefined;

  function prepare() {
    if (!canUpgrade) return;
    void action.run(async () => {
      const result = await update<AgentUpdatePreview>("agent.update.prepare");
      if (result.confirm) { setPreview(result); return; }
      await reload();
      return result.message;
    });
  }

  function apply() {
    const confirm = preview?.confirm;
    if (!confirm || !canUpgrade) return;
    void action.run(async () => {
      setPreview(undefined);
      try {
        const started = await update<AgentUpdateStarted>("agent.update.apply", { confirm });
        setActivity({ state: "running", message: started.already_running ? "主机已有升级正在执行。" : "已启动升级。" });
        setWatch({ action_id: started.action_id });
      } catch (failure) {
        setWatch({});
        void reload();
        throw failure;
      }
    });
  }

  const row = [styles.listItem, layout.row, { borderColor: colors.edge }];
  return <View style={layout.section}>
    <View style={layout.header}>
      <View style={layout.heading}><SectionLabel>Hermes Agent</SectionLabel></View>
      <Action compact icon="refresh" title="刷新" accessibilityLabel="刷新 Hermes Agent 版本和升级状态"
        disabled={!canRead || loading || action.busy || !!preview}
        onPress={() => { void reload(data?.refresh_supported ? { refresh: true } : undefined); setWatch(previous => ({ ...previous })); }} />
    </View>
    <View>
      <View style={row}><Text style={styles.text}>当前版本</Text><Text selectable style={[styles.caption, layout.value]}>{current}</Text></View>
      {canRead && available && !!info.target_version && <View style={row}>
        <Text style={styles.text}>{info.rollback ? "回退版本" : "可用版本"}</Text>
        <Text selectable style={[styles.caption, layout.value]}>{info.target_version}</Text>
      </View>}
      {canRead && info?.availability === "unknown" && !!(info.published_stable_version || info.last_known_available_version) && <View style={row}>
        <Text style={styles.text}>{info.published_stable_version ? "官方最新稳定版" : "上次可用版本"}</Text>
        <Text selectable style={[styles.caption, layout.value]}>{info.published_stable_version ?? info.last_known_available_version}</Text>
      </View>}
    </View>
    {canRead && error && <Notice>{error}</Notice>}
    {canRead && !error && hint && <Text style={styles.muted}>{hint}</Text>}
    {canRead && activity && activity.state !== "idle" && <Text accessibilityLiveRegion="polite" style={styles.text}>{activity.message}</Text>}
    {canRead && statusError && !error && <Notice>{statusError}</Notice>}
    {preview?.confirm ? <>
      <Text accessibilityLiveRegion="polite" style={styles.text}>{preview.message}</Text>
      <View style={styles.row}>
        <Action title="取消" onPress={() => setPreview(undefined)} />
        <Action primary title="确认升级" disabled={!canUpgrade} onPress={apply} />
      </View>
    </> : <Action icon="download" title={running ? "正在升级…" : action.busy ? "正在处理…" : "升级 Hermes Agent"}
      disabled={!canUpgrade} onPress={prepare} />}
    <ActionState {...action} />
  </View>;
}

const layout = StyleSheet.create({
  section: { gap: 10 },
  header: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 12 },
  heading: { flex: 1 },
  row: { minHeight: 56, borderBottomWidth: StyleSheet.hairlineWidth },
  value: { flex: 1, minWidth: 0, textAlign: "right" },
});
