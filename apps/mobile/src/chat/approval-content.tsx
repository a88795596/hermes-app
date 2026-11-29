import type { Control } from "@hermes-mobile/protocol";
import { useState } from "react";
import { Platform, Pressable, StyleSheet, Text, View } from "react-native";
import { haptic } from "../ui/haptics";
import { Icon, useTheme, type IconName } from "../ui/theme";

export const approvalChoices = new Map([
  ["once", { label: "仅允许本次", result: "已允许本次" }],
  ["session", { label: "本次会话内允许", result: "已允许本次会话" }],
  ["always", { label: "始终允许", result: "已设为始终允许" }],
  ["deny", { label: "拒绝", result: "已拒绝" }],
]);

export function ApprovalContent({ control, submitted }: { control: Control; submitted: boolean }) {
  const { colors, styles } = useTheme();
  const [expanded, setExpanded] = useState(false);
  const { approval } = control;
  const command = approval?.command ?? "";
  const tool = command.match(/^<([^>\n]+)> \(plugin approval rule\)$/u)?.[1];
  const [title, icon]: [string, IconName] = approval?.edit ? ["文件修改审批", "compose"]
    : tool ? ["工具调用审批", "mcp"] : command.trim() ? ["命令审批", "command"] : ["操作审批", "approval"];
  const target = approval?.edit ? command.replace(/^Edit /u, "") : tool ?? command;
  const description = approval?.description ?? (control.prompt === "Hermes requires an answer" ? "" : control.prompt);
  const showDescription = !!description && description !== target && !(approval?.edit && description === "Approve proposed file change");
  const canExpand = [target, showDescription ? description : ""].some((part) => part.length > 88 || part.trimEnd().split("\n", 3).length > 2);
  const previewLines = canExpand && !expanded ? 2 : undefined;
  const status = control.status === "closed" && control.answer
    ? approvalChoices.get(control.answer)?.result ?? `你的答复：${control.answer}`
    : { pending: submitted ? "答复发送中…" : "待审批", responding: "答复发送中…", closed: "已结束", unknown: "答复待确认" }[control.status];
  return (
    <View style={card.content}>
      <View style={card.header}>
        <Icon name={icon} size={18} color={colors.accent} />
        <Text accessibilityRole="header" style={[styles.heading, card.title]}>{title}</Text>
        <Text accessibilityLiveRegion="polite" style={[styles.caption, control.status === "pending" && { color: colors.accent }]}>{status}</Text>
      </View>
      {showDescription && <Text selectable numberOfLines={previewLines} style={styles.text}>{description}</Text>}
      {!!target.trim() && <View style={[card.target, { backgroundColor: colors.secondary }]}>
        <Text selectable numberOfLines={previewLines} style={[styles.text, card.code]}>{target}</Text>
      </View>}
      {canExpand && <Pressable accessibilityRole="button" accessibilityState={{ expanded }}
        onPress={() => { haptic("selection"); setExpanded((value) => !value); }}
        style={({ pressed }) => [card.disclosure, pressed && styles.faded]}>
        <Text style={[styles.caption, { color: colors.accent }]}>{expanded ? "收起详情" : "展开详情"}</Text>
        <Icon name={expanded ? "down" : "chevron"} size={13} color={colors.accent} />
      </Pressable>}
      {approval?.edit && control.status === "pending" && !submitted &&
        <Text style={styles.caption}>可在 Hermes 中查看文件差异。</Text>}
    </View>
  );
}

const card = StyleSheet.create({
  content: { gap: 8 },
  header: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", columnGap: 8, rowGap: 4 },
  title: { flexGrow: 1, fontSize: 17, lineHeight: 25 },
  target: { paddingHorizontal: 12, paddingVertical: 9, borderRadius: 10 },
  code: { fontFamily: Platform.OS === "ios" ? "Menlo" : "monospace", fontSize: 14, lineHeight: 21 },
  disclosure: { alignSelf: "flex-start", minHeight: Platform.OS === "android" ? 48 : 44, flexDirection: "row", alignItems: "center", gap: 4 },
});
