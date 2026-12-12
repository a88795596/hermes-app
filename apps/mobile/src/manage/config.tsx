import { useMemo, useState, type ReactNode } from "react";
import { StyleSheet, Text, View } from "react-native";
import type {
  ConfigNode,
  ConfigPathSegment,
  ConfigSection,
  ProfileConfigDocument,
  ProfileEnvList,
} from "@hermes-mobile/protocol";
import { Action, EmptyState, Field, Icon, SectionLabel, useTheme } from "../ui/theme";
import { ConfigSectionEditor } from "./config-editor";
import { ProfileEnvScreen } from "./config-env";
import {
  fieldTitle,
  groupSectionsByTier,
  optionLabel,
  searchConfigNodes,
  sectionDisplay,
  type SectionTier,
} from "./config-i18n";
import {
  ActionState, DataState, Group, ManagementHeader, ManagementLayout, Row,
  useManagementContext, useManagementData, type ManageCall,
} from "./shared";

const EMPTY_SECTIONS: ConfigSection[] = [];

function compactNodeValue(node: ConfigNode): string | undefined {
  if (node.kind === "secret") {
    if (node.secret_state === "env_ref" && node.env_ref) return node.env_ref;
    return node.secret_state === "set" ? "已设置" : "未设置";
  }
  const value = node.explicit ? node.value : node.default_value;
  if (value === undefined || value === null) return undefined;
  if (typeof value === "boolean") return value ? "开启" : "关闭";
  if (typeof value === "number") return String(value);
  if (typeof value === "string") {
    if (!value) return undefined;
    return node.kind === "enum" ? optionLabel(node, value) : value;
  }
  if (Array.isArray(value)) return `${value.length} 项`;
  return undefined;
}

export function ProfileConfig({ call, profileSelector, onOpenPage }: {
  call: ManageCall;
  profileSelector?: ReactNode;
  onOpenPage?: (page: "models" | "mcp", options?: { view?: "keys" }) => void;
}): React.JSX.Element {
  const { colors, styles } = useTheme();
  const { label } = useManagementContext();
  const config = useManagementData<ProfileConfigDocument>(call, "config.read");
  const env = useManagementData<ProfileEnvList>(call, "env.list");

  const [search, setSearch] = useState("");
  const [onlyCustomized, setOnlyCustomized] = useState(false);
  const [activeSectionId, setActiveSectionId] = useState<string>();
  const [initialPath, setInitialPath] = useState<ConfigPathSegment[]>();
  const [showEnv, setShowEnv] = useState(false);
  const [message, setMessage] = useState<string>();

  const sections = config.data?.sections ?? EMPTY_SECTIONS;
  const totalCustomized = useMemo(
    () => sections.reduce((sum, section) => sum + section.customized_count, 0),
    [sections],
  );
  const envConfiguredCount = useMemo(
    () => env.data?.entries.filter((entry) => entry.configured).length,
    [env.data],
  );
  const query = search.trim();
  const searchHits = useMemo(
    () => (query ? searchConfigNodes(sections, query, onlyCustomized) : []),
    [onlyCustomized, query, sections],
  );
  const tieredGroups = useMemo(() => {
    const groups = groupSectionsByTier(sections, onlyCustomized);
    const includeEnv = !onlyCustomized || (envConfiguredCount ?? 0) > 0;
    if (!includeEnv) return groups.map((group) => ({ ...group, includeEnv: false }));

    const result: { tier: SectionTier; title: string; sections: ConfigSection[]; includeEnv: boolean }[] = [];
    let insertedEnv = false;
    for (const group of groups) {
      if (group.tier === "advanced") {
        result.push({ ...group, includeEnv: true });
        insertedEnv = true;
      } else {
        if (group.tier === "extra" && !insertedEnv) {
          result.push({ tier: "advanced", title: "凭据与进阶", sections: [], includeEnv: true });
          insertedEnv = true;
        }
        result.push({ ...group, includeEnv: false });
      }
    }
    if (!insertedEnv) {
      result.push({ tier: "advanced", title: "凭据与进阶", sections: [], includeEnv: true });
    }
    return result;
  }, [envConfiguredCount, onlyCustomized, sections]);

  const activeSection = activeSectionId
    ? sections.find((section) => section.id === activeSectionId)
    : undefined;

  if (showEnv) {
    return (
      <ProfileEnvScreen
        call={call}
        onBack={() => {
          setShowEnv(false);
          void env.reload();
        }}
        onOpenProviderKeys={onOpenPage ? () => onOpenPage("models", { view: "keys" }) : undefined}
      />
    );
  }

  if (activeSection && config.data) {
    return (
      <ConfigSectionEditor
        key={`${config.data.revision}:${activeSection.id}`}
        call={call}
        revision={config.data.revision}
        section={activeSection}
        initialPath={initialPath}
        onBack={() => {
          setActiveSectionId(undefined);
          setInitialPath(undefined);
        }}
        onSaved={async (result) => {
          setMessage(result.restart_required ? "配置已保存，重启相应的 Hermes 进程后生效。" : "配置已保存。");
          setActiveSectionId(undefined);
          setInitialPath(undefined);
          await config.reload();
        }}
        onConflict={async () => {
          await config.reload();
        }}
        onOpenDelegated={onOpenPage ? (target) => onOpenPage(target) : undefined}
      />
    );
  }

  const envValue = envConfiguredCount !== undefined
    ? (envConfiguredCount > 0 ? `${envConfiguredCount} 项已设置` : "未设置")
    : undefined;

  return (
    <ManagementLayout
      header={
        <ManagementHeader
          title="配置文件"
          trailing={
            <Action
              compact
              icon="refresh"
              title="刷新"
              accessibilityLabel="刷新配置"
              disabled={config.loading}
              onPress={() => {
                setMessage(undefined);
                void config.reload();
                void env.reload();
              }}
            />
          }
        />
      }
    >
      {profileSelector ?? <Text accessibilityRole="header" style={styles.sectionLabel}>{`配置档案 · ${label}`}</Text>}
      <ActionState message={message} />
      <DataState {...config} />
      {config.data && (
        <>
          <View>
            <Field
              accessibilityLabel="搜索配置项或键名"
              placeholder="搜索配置项或键名"
              value={search}
              onChangeText={setSearch}
              autoCapitalize="none"
              autoCorrect={false}
              returnKeyType="search"
              style={layout.searchField}
            />
            <View pointerEvents="none" style={layout.searchIcon}>
              <Icon name="search" size={18} color={colors.muted} />
            </View>
          </View>
          <View style={styles.row}>
            <Action
              title="全部"
              selected={!onlyCustomized}
              style={layout.filterPill}
              onPress={() => setOnlyCustomized(false)}
            />
            <Action
              title={`已自定义 (${totalCustomized})`}
              selected={onlyCustomized}
              style={layout.filterPill}
              onPress={() => setOnlyCustomized(true)}
            />
          </View>
          {query ? (
            searchHits.length > 0 ? (
              <Group>
                {searchHits.map((hit, index) => (
                  <Row
                    key={`${hit.sectionId}:${JSON.stringify(hit.node.path)}`}
                    divided={index > 0}
                    title={hit.node.customized ? `${fieldTitle(hit.node)} ·` : fieldTitle(hit.node)}
                    subtitle={hit.breadcrumb.join(" · ")}
                    value={compactNodeValue(hit.node)}
                    onPress={() => {
                      setMessage(undefined);
                      setInitialPath(hit.node.path);
                      setActiveSectionId(hit.sectionId);
                    }}
                  />
                ))}
              </Group>
            ) : (
              <EmptyState icon="search" title="暂无匹配的配置项" />
            )
          ) : tieredGroups.length > 0 ? (
            tieredGroups.map((group) => (
              <View key={group.tier} style={layout.tier}>
                <SectionLabel>{group.title}</SectionLabel>
                <Group>
                  {group.includeEnv && (
                    <Row
                      title="环境变量"
                      icon="key"
                      value={envValue}
                      onPress={() => {
                        setMessage(undefined);
                        setShowEnv(true);
                      }}
                    />
                  )}
                  {group.sections.map((section, index) => {
                    const display = sectionDisplay(section);
                    const divided = group.includeEnv || index > 0;
                    const delegatedTarget = section.delegated
                      ?? (display.tier === "delegated"
                        ? (section.id === "mcp" || section.id === "mcp_servers" ? "mcp" : "models")
                        : undefined);
                    if (delegatedTarget) {
                      return (
                        <Row
                          key={section.id}
                          divided={divided}
                          title={display.title}
                          icon={display.icon}
                          value={delegatedTarget === "models" ? "模型设置" : "MCP 管理"}
                          onPress={() => onOpenPage?.(delegatedTarget)}
                        />
                      );
                    }
                    return (
                      <Row
                        key={section.id}
                        divided={divided}
                        title={display.title}
                        icon={display.icon}
                        value={section.customized_count > 0 ? `${section.customized_count} 项已改` : undefined}
                        onPress={() => {
                          setMessage(undefined);
                          setInitialPath(undefined);
                          setActiveSectionId(section.id);
                        }}
                      />
                    );
                  })}
                </Group>
              </View>
            ))
          ) : (
            <EmptyState icon="settings" title="暂无已自定义的配置" />
          )}
        </>
      )}
    </ManagementLayout>
  );
}

const layout = StyleSheet.create({
  searchField: { paddingStart: 42 },
  searchIcon: { position: "absolute", start: 13, top: 0, bottom: 0, justifyContent: "center" },
  filterPill: { paddingHorizontal: 14, paddingVertical: 6, borderRadius: 10 },
  tier: { gap: 4 },
});
