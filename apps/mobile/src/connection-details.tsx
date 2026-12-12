import { useEffect, useState } from "react";
import { Platform, Text, View } from "react-native";
import type { ServiceHealth } from "@hermes-mobile/protocol";
import { previewCache } from "./chat/load-attachment";
import type { useWorkspace } from "./sync/use-workspace";
import { useAlert } from "./ui/alerts";
import { Action, Notice, SectionLabel, useTheme } from "./ui/theme";
import { formatDateTime } from "./ui/text";

type Workspace = ReturnType<typeof useWorkspace>;

function Value({ label, value }: { label: string; value: string }) {
  const { styles } = useTheme();
  return <View style={[styles.row, { justifyContent: "space-between", paddingVertical: 9 }]}>
    <Text style={styles.text}>{label}</Text>
    <Text style={styles.muted}>{value}</Text>
  </View>;
}

function formatSize(size: number | undefined) {
  if (size === undefined) return "—";
  if (size < 1024) return `${size} B`;
  return size < 1024 ** 2 ? `${Math.ceil(size / 1024)} KiB` : `${(size / 1024 ** 2).toFixed(1)} MiB`;
}

export function CacheSettings({ workspace: { cache } }: { workspace: Workspace }) {
  const { alert } = useAlert();
  const [history, setHistory] = useState<number>();
  const [previews, setPreviews] = useState<number>();
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let active = true;
    void cache?.historyBytes().then((size) => {
      if (active) { setHistory(size); setPreviews(previewCache()); }
    }).catch(() => { if (active) setError("无法读取缓存大小。"); });
    return () => { active = false; };
  }, [cache]);

  async function clear(files: boolean) {
    if (!cache || busy) return;
    setBusy(true);
    setError(undefined);
    try {
      if (files) { previewCache(true); setPreviews(previewCache()); }
      else { await cache.clearHistory(); setHistory(await cache.historyBytes()); }
    } catch {
      setError("部分缓存无法清理，请稍后重试。");
    } finally { setBusy(false); }
  }

  function confirm(files: boolean) {
    alert(files ? "清理本机附件缓存" : "清理历史页缓存",
      files ? "再次打开已缓存的附件时需要重新下载。已另存的文件会保留。"
        : "再次查看早期消息或收件箱详情时需要联网。草稿、待发消息和最近一页会保留。",
      [{ text: "取消", style: "cancel" }, { text: "清理", style: "destructive", onPress: () => void clear(files) }]);
  }
  return <View>
    <SectionLabel>可清理缓存</SectionLabel>
    <Value label="历史页和收件箱" value={formatSize(history)} />
    {Platform.OS !== "web" && <Value label="本机附件" value={formatSize(previews)} />}
    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 12, marginTop: 12 }}>
      <Action compact title="清理历史页" disabled={!history || busy} onPress={() => confirm(false)} />
      {Platform.OS !== "web" && <Action compact title="清理附件" disabled={!previews || busy} onPress={() => confirm(true)} />}
    </View>
    {error && <Notice>{error}</Notice>}
  </View>;
}

const duration = (ms: number | null) => ms == null ? "—" : ms < 60_000 ? `${Math.max(0, Math.floor(ms / 1000))} 秒` : `${Math.ceil(ms / 60_000)} 分钟`;

export function HealthDetails({ workspace: { call, directory_v2: supported, lastSync, refreshing } }: { workspace: Workspace }) {
  const [status, setStatus] = useState<ServiceHealth | null>();
  useEffect(() => {
    if (!supported || refreshing) return;
    const controller = new AbortController();
    void call<ServiceHealth>("/health", { signal: controller.signal }).then((health) => {
      if (!controller.signal.aborted) setStatus(health);
    }).catch(() => { if (!controller.signal.aborted) setStatus(null); });
    return () => controller.abort();
  }, [call, refreshing, supported]);
  return <View>
    <Value label="上次同步" value={lastSync ? formatDateTime(lastSync) : "—"} />
    {supported && status === null && <Notice>暂时无法读取服务状态。</Notice>}
    {supported && status && <>
      <Value label="数据库" value={status.database === "ok" ? "正常" : "不可用"} />
      <Value label="上次连接器心跳" value={duration(status.heartbeat_age_ms)} />
      <Value label="待确认命令" value={String(status.pending_commands ?? "—")} />
      {!!status.pending_commands && <Value label="最长等待" value={duration(status.oldest_command_age_ms)} />}
      <Value label="待推送通知" value={String(status.pending_pushes ?? "—")} />
    </>}
  </View>;
}
