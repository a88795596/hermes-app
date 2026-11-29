import { useCallback, useRef, type ReactNode } from "react";
import { Pressable, ScrollView, StyleSheet, Text, View, useWindowDimensions } from "react-native";
import Animated from "react-native-reanimated";
import { SafeAreaView } from "react-native-safe-area-context";
import type { Profile } from "@hermes-mobile/protocol";
import { ManagementScreen } from "../manage";
import { Group, ManagementHeader, ManagementLayout, Row } from "../manage/shared";
import type { useWorkspace } from "../sync/use-workspace";
import { motion, useReduceMotion } from "../ui/motion";
import { OverlayModal } from "../ui/overlay";
import { PageHeader } from "../ui/page-header";
import { CloseButton, EmptyState, SectionLabel, useTheme } from "../ui/theme";

export function SettingsDrawer({ busy, modelsOpen, profile, request, canWrite, model, reasoningLabel,
  onClose, onBackToSettings, onBackFromSelection, onModel, onReasoning, children, settingsNavigation, applicationSettings }: {
  busy: boolean;
  modelsOpen: boolean;
  profile?: Profile;
  request: ReturnType<typeof useWorkspace>["call"];
  canWrite: boolean;
  model?: string;
  reasoningLabel: string;
  onClose: () => void;
  onBackToSettings: () => void;
  onBackFromSelection: () => void;
  onModel: () => void;
  onReasoning: () => void;
  children?: ReactNode;
  settingsNavigation?: ReactNode;
  applicationSettings?: ReactNode;
}) {
  const { colors, styles } = useTheme();
  const reduced = useReduceMotion();
  const { width } = useWindowDimensions();
  const drawerWidth = Math.min(680, width);
  const modelPageBack = useRef<() => void>(undefined);
  const registerBack = useCallback((handler?: () => void) => { modelPageBack.current = handler; }, []);
  function back() {
    if (busy) return;
    if (children) onBackFromSelection();
    else if (modelsOpen) (modelPageBack.current ?? onBackToSettings)();
    else onClose();
  }
  const backLabel = children || modelsOpen ? "返回上一级" : "关闭设置中心";
  const sessionSettings = <View style={drawer.sessionSection}>
    <Text accessibilityRole="header" style={styles.sectionLabel}>当前会话</Text>
    <View style={!canWrite && styles.faded}>
      <Group>
        <Row title="会话模型" icon="model" subtitle={model} disabled={!canWrite} onPress={onModel} />
        <Row divided title="思考强度" icon="reasoning" value={reasoningLabel} disabled={!canWrite} onPress={onReasoning} />
      </Group>
    </View>
  </View>;

  let content = children;
  if (!content && modelsOpen) {
    content = profile
      ? <ManagementScreen key={profile.profile_id} page="models" profile={profile} request={request}
          onBack={onBackToSettings} onRequestBackChange={registerBack} sessionSettings={sessionSettings} />
      : <ManagementLayout header={<ManagementHeader title="模型设置" onBack={onBackToSettings} backLabel="设置中心" />}>
          {sessionSettings}
          <EmptyState icon="model" title="暂无 Hermes 配置档案" />
        </ManagementLayout>;
  }
  return <OverlayModal animationType="none" statusBarTranslucent onRequestClose={back}>
    <View style={drawer.overlay}>
      <Animated.View style={[StyleSheet.absoluteFill, !reduced && motion.fade]}>
        <Pressable accessibilityRole="button" accessibilityLabel={backLabel} accessibilityState={{ disabled: busy }}
          disabled={busy} style={StyleSheet.absoluteFill} onPress={back} />
      </Animated.View>
      <Animated.View style={[drawer.panel, { width: drawerWidth, backgroundColor: colors.background }, !reduced && {
        ...motion.push,
        animationName: { from: { transform: [{ translateX: drawerWidth }] }, to: { transform: [{ translateX: 0 }] } },
      }]}>
        <SafeAreaView style={styles.frame} edges={["top", "bottom", "right"]}
          accessibilityViewIsModal importantForAccessibility="yes">
          {content ?? <>
            <PageHeader title="设置中心" trailing={<CloseButton accessibilityLabel="关闭设置中心" onPress={onClose} />} />
            <ScrollView contentContainerStyle={drawer.content}>
              {settingsNavigation}
              <SectionLabel>应用</SectionLabel>
              {applicationSettings}
            </ScrollView>
          </>}
        </SafeAreaView>
      </Animated.View>
    </View>
  </OverlayModal>;
}

const drawer = StyleSheet.create({
  overlay: { flex: 1, alignItems: "flex-end" },
  panel: { flex: 1 },
  sessionSection: { gap: 12 },
  content: { paddingHorizontal: 24, paddingBottom: 24, gap: 12 },
});
