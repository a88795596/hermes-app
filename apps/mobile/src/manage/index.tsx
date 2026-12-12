import { useEffect, useMemo, type ReactNode } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import type { Profile } from "@hermes-mobile/protocol";
import type { useWorkspace } from "../sync/use-workspace";
import { profileLabel } from "../ui/text";
import { EmptyState, useTheme, type IconName } from "../ui/theme";
import { haptic } from "../ui/haptics";
import { ProfileConfig } from "./config";
import { ScheduledTasks } from "./cron";
import { Models } from "./models";
import { Logs } from "./logs";
import { Skills } from "./skills";
import { Mcp } from "./mcp";
import { Group, ManagementContext, Row, useManagementCall, type ManageCall } from "./shared";

const pages = {
  config: { title: "配置文件", summary: "管理配置参数与环境变量", icon: "settings", Screen: ProfileConfig },
  cron: { title: "定时任务", summary: "执行计划与运行记录", icon: "schedule", Screen: ScheduledTasks },
  logs: { title: "日志", summary: "查看 Hermes 日志与设置日志级别", icon: "logs", Screen: Logs },
  skills: { title: "技能", summary: "已安装的技能和 SKILL.md", icon: "skill", Screen: Skills },
  mcp: { title: "MCP 服务器", summary: "管理服务器和工具，测试连接", icon: "mcp", Screen: Mcp },
} satisfies Record<string, {
  title: string;
  summary: string;
  icon: IconName;
  Screen: (props: {
    call: ManageCall;
    profileSelector?: ReactNode;
    onOpenPage?: (page: "models" | "mcp", options?: { view?: "keys" }) => void;
  }) => React.JSX.Element;
}>;

export type ManagementPage = keyof typeof pages | "models";

type ProfileSelectorProps = {
  profiles: Profile[]; profile: Profile; onProfile: (id: string) => void;
};

export function ManagementProfileSelector({ profiles, profile, onProfile }: ProfileSelectorProps) {
  const { colors, styles } = useTheme();
  return <View style={layout.profileSection}>
    <Text accessibilityRole="header" style={styles.sectionLabel}>配置档案</Text>
    <View style={[layout.profiles, { borderColor: colors.edge }]}>
      {profiles.map((item) => <Pressable key={item.profile_id} accessibilityRole="button" accessibilityLabel={profileLabel(item)}
        accessibilityState={{ selected: item.profile_id === profile.profile_id }}
        onPress={() => { if (item.profile_id !== profile.profile_id) { haptic("selection"); onProfile(item.profile_id); } }}
        style={({ pressed }) => [layout.profile, item.profile_id === profile.profile_id && { backgroundColor: colors.tint }, pressed && styles.faded]}>
        <Text style={styles.label}>{profileLabel(item)}</Text>
      </Pressable>)}
    </View>
  </View>;
}

export function ManagementMenu({ profiles, profile, onProfile, onOpen }: {
  profiles: Profile[]; profile?: Profile; onProfile: (id: string) => void; onOpen: (page: ManagementPage) => void;
}) {
  if (!profile) return <EmptyState icon="manage" title="暂无 Hermes 配置档案" description="连接服务器后刷新以加载配置档案。" />;
  return <>
    <ManagementProfileSelector profiles={profiles} profile={profile} onProfile={onProfile} />
    <Group>{(Object.keys(pages) as (keyof typeof pages)[]).map((page, index) => <Row key={page} divided={index > 0}
      title={pages[page].title} icon={pages[page].icon} onPress={() => onOpen(page)} />)}</Group>
  </>;
}

export function ManagementScreen({
  page, profile, request, onBack, onTabVisibilityChange, sessionSettings, profileSelector, onRequestBackChange, initialView, onOpenPage,
}: {
  page: ManagementPage; profile: Profile; request: ReturnType<typeof useWorkspace>["call"];
  onBack: () => void; onTabVisibilityChange?: (visible: boolean) => void;
  sessionSettings?: ReactNode; profileSelector?: ReactNode;
  onRequestBackChange?: (handler: (() => void) | undefined) => void;
  initialView?: "keys";
  onOpenPage?: (page: ManagementPage, options?: { view?: "keys" }) => void;
}) {
  const call = useManagementCall(request, profile.profile_id);

  const context = useMemo(() => ({ label: profileLabel(profile), onBack, onTabVisibilityChange, onRequestBackChange }),
    [profile, onBack, onTabVisibilityChange, onRequestBackChange]);
  useEffect(() => () => onTabVisibilityChange?.(true), [onTabVisibilityChange]);
  if (page === "models") {
    return <ManagementContext.Provider value={context}>
      <Models call={call} sessionSettings={sessionSettings} profileSelector={profileSelector} initialView={initialView} />
    </ManagementContext.Provider>;
  }
  const Screen = pages[page].Screen;
  return <ManagementContext.Provider value={context}>
    <Screen call={call} profileSelector={profileSelector} onOpenPage={onOpenPage} />
  </ManagementContext.Provider>;
}

const layout = StyleSheet.create({
  profileSection: { gap: 12 },
  profiles: { flexDirection: "row", flexWrap: "wrap", borderWidth: StyleSheet.hairlineWidth, borderRadius: 13, overflow: "hidden", alignSelf: "flex-start" },
  profile: { minHeight: 46, minWidth: 120, paddingHorizontal: 22, paddingVertical: 10, alignItems: "center", justifyContent: "center", borderRadius: 12 },
});
