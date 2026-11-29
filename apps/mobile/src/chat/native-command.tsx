import { randomUUID } from "expo-crypto";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { ActivityIndicator, ScrollView, StyleSheet, Text, View } from "react-native";
import type { NativeCommandRequest } from "@hermes-mobile/protocol";
import { compressionCommand } from "@hermes-mobile/protocol";
import { haptic } from "../ui/haptics";
import { Action, Notice, useTheme } from "../ui/theme";
import { AnswerMarkdown } from "./answer-markdown";
import { ComposerSheet } from "./composer-menu";

export function NativeCommandSheet({ command, requestId, onRequest, onClose, onOpenLink, onPrefill, onOpenTopic }: {
  command: string;
  requestId: string;
  onRequest: (requestId: string, command: string, signal: AbortSignal, approval?: "once" | "always", confirmationId?: string) =>
    Promise<Exclude<NativeCommandRequest, { status: "pending" }>>;
  onClose: () => void;
  onOpenLink: (url: string) => void;
  onOpenTopic?: (id: string, prefill?: string) => void;
  onPrefill: (text: string) => void;
}) {
  const { colors, styles } = useTheme();
  const [busy, setBusy] = useState(true);
  const [branch, setBranch] = useState<{ topic_id: string; prefill?: string }>();
  const [output, setOutput] = useState<string>();
  const [error, setError] = useState<string>();
  const [retry, setRetry] = useState(false);
  const [confirmation, setConfirmation] = useState<"once" | "always">();
  const awaitingApproval = useRef(false);
  const attempt = useRef<{ requestId: string; approval?: "once" | "always"; confirmationId?: string }>({ requestId });
  const pending = useRef<AbortController>(undefined);

  async function request(approval?: "once" | "always") {
    if (pending.current) return;
    if (approval) {
      if (!awaitingApproval.current) return;
      awaitingApproval.current = false;
      attempt.current = { requestId: randomUUID(), approval,
        ...(confirmation === "once" && { confirmationId: attempt.current.requestId }) };
      setConfirmation(undefined);
      setOutput(undefined);
    }
    const controller = new AbortController();
    pending.current = controller;
    setBusy(true);
    setError(undefined);
    setRetry(false);
    try {
      const result = await onRequest(attempt.current.requestId, command, controller.signal, attempt.current.approval, attempt.current.confirmationId);
      if (controller.signal.aborted) return;
      if (result.status === "ok") {
        setOutput(result.native_result.output);
        setBranch(result.native_result.branch);
        if (result.native_result.prefill) onPrefill(result.native_result.prefill);
        setConfirmation(result.native_result.confirmation === undefined ? undefined
          : result.native_result.confirmation_once_only ? "once" : "always");
        awaitingApproval.current = result.native_result.confirmation !== undefined;
      } else {
        haptic(result.status === "unknown" ? "warning" : "error");
        setError(result.error);
        setRetry(result.status === "unknown");
      }
    } catch (failure) {
      if (!controller.signal.aborted) {
        haptic("warning");
        setError(failure instanceof Error ? failure.message : "尚未确认命令结果。");
        setRetry(true);
      }
    } finally {
      if (pending.current === controller) pending.current = undefined;
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  const load = useEffectEvent(() => void request());
  useEffect(() => {
    load();
    return () => { pending.current?.abort(); pending.current = undefined; };
  }, []);

  const compressing = busy && compressionCommand.test(command);
  return <ComposerSheet title={confirmation !== undefined ? "命令确认" : "命令结果"} busy={busy && !compressing} onClose={onClose}>
    <Text selectable style={styles.heading}>{command}</Text>
    {busy && <ActivityIndicator accessibilityLabel="正在等待 Hermes 命令结果" color={colors.accent} />}
    {compressing && <Text style={styles.muted}>正在压缩，关闭后可再次输入此命令查看结果。</Text>}
    {error && <Notice>{error}</Notice>}
    {retry && <Action title="查看结果" disabled={busy} onPress={() => void request()} />}
    {output !== undefined && <ScrollView style={layout.output}>
      <AnswerMarkdown text={output || "命令已返回，无输出。"} onOpenLink={onOpenLink} />
    </ScrollView>}
    {branch && onOpenTopic && <Action title="打开分支" primary onPress={() => { onClose(); onOpenTopic(branch.topic_id, branch.prefill); }} />}
    {confirmation !== undefined && <View style={styles.row}>
      <Action title="仅本次" primary disabled={busy} onPress={() => void request("once")} />
      {confirmation === "always" && <Action title="始终允许" disabled={busy} onPress={() => void request("always")} />}
      <Action title="取消" disabled={busy} onPress={() => { if (!pending.current) onClose(); }} />
    </View>}
  </ComposerSheet>;
}

const layout = StyleSheet.create({ output: { flexGrow: 0, flexShrink: 1 } });
