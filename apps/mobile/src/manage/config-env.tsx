import { useCallback, useEffect, useMemo, useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import type { ProfileEnvEntry, ProfileEnvList } from "@hermes-mobile/protocol";
import { haptic } from "../ui/haptics";
import { Action, EmptyState, Field, Icon, Notice, SectionLabel, useTheme } from "../ui/theme";
import { envCategoryLabel } from "./config-i18n";
import {
  ActionState, Confirm, DataState, EditField, FormHeader, Group, ManagementHeader, ManagementLayout, Row,
  mono, useManagementAction, useManagementContext, useManagementData, type ManageCall,
} from "./shared";

const ENV_KEY_PATTERN = /^[A-Z_][A-Z0-9_]{0,127}$/u;
const INVALID_VALUE_PATTERN = /[\r\n\0]/u;

function isValidEnvValue(value: string): boolean {
  return value.trim().length > 0 && !INVALID_VALUE_PATTERN.test(value);
}

function EnvRow({ entry, divided, disabled, onPress }: {
  entry: ProfileEnvEntry;
  divided?: boolean;
  disabled?: boolean;
  onPress: () => void;
}) {
  const { colors, styles } = useTheme();
  const status = entry.configured ? "已设置" : "未设置";
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`${entry.key}，${status}`}
      accessibilityState={{ disabled }}
      disabled={disabled}
      onPress={() => {
        if (disabled) return;
        haptic("light");
        onPress();
      }}
      style={({ pressed }) => [
        styles.listItem,
        layout.row,
        divided && { borderTopColor: colors.edge, borderTopWidth: StyleSheet.hairlineWidth },
        pressed && { backgroundColor: colors.secondary },
      ]}
    >
      <Text numberOfLines={1} style={[styles.text, layout.mono, layout.grow]}>{entry.key}</Text>
      <Text style={[styles.caption, entry.configured && { color: colors.accent }]}>{status}</Text>
      <Icon name="chevron" size={13} color={colors.muted} />
    </Pressable>
  );
}

export function ProfileEnvScreen({ call, onBack, onOpenProviderKeys }: {
  call: ManageCall;
  onBack: () => void;
  onOpenProviderKeys?: () => void;
}): React.JSX.Element {
  const { colors, styles } = useTheme();
  const { onRequestBackChange } = useManagementContext();
  const env = useManagementData<ProfileEnvList>(call, "env.list");
  const action = useManagementAction();
  const [search, setSearch] = useState("");
  const [selected, setSelected] = useState<ProfileEnvEntry>();
  const [creating, setCreating] = useState(false);
  const [editValue, setEditValue] = useState("");
  const [newKey, setNewKey] = useState("");
  const [newValue, setNewValue] = useState("");

  const closeSubView = useCallback(() => {
    if (selected) {
      setSelected(undefined);
      setEditValue("");
      return;
    }
    if (creating) {
      setCreating(false);
      setNewKey("");
      setNewValue("");
      return;
    }
    onBack();
  }, [creating, onBack, selected]);

  useEffect(() => {
    onRequestBackChange?.(() => {
      if (!action.busy) closeSubView();
    });
    return () => onRequestBackChange?.(undefined);
  }, [action.busy, closeSubView, onRequestBackChange]);

  const query = search.trim().toLowerCase();
  const buckets = useMemo(() => {
    const entries = env.data?.entries ?? [];
    const filtered = query
      ? entries.filter((item) => {
          const category = envCategoryLabel(item.referenced_in_config ? "referenced" : item.category);
          return `${item.key} ${item.label ?? ""} ${category}`.toLowerCase().includes(query);
        })
      : entries;

    const referenced: ProfileEnvEntry[] = [];
    const builtin: ProfileEnvEntry[] = [];
    const custom: ProfileEnvEntry[] = [];
    for (const item of filtered) {
      if (item.referenced_in_config) referenced.push(item);
      else if (envCategoryLabel(item.category) === "自定义") custom.push(item);
      else builtin.push(item);
    }
    return [
      { id: "referenced", title: "配置已引用", items: referenced },
      { id: "builtin", title: "工具与平台", items: builtin },
      { id: "custom", title: "自定义", items: custom },
    ].filter((group) => group.items.length > 0);
  }, [env.data, query]);

  const selectedEntry = selected
    ? env.data?.entries.find((item) => item.key === selected.key) ?? selected
    : undefined;

  const trimmedNewKey = newKey.trim();
  const newKeyInvalid = trimmedNewKey.length > 0 && !ENV_KEY_PATTERN.test(trimmedNewKey);
  const validNewKey = ENV_KEY_PATTERN.test(trimmedNewKey);
  const validNewValue = isValidEnvValue(newValue);
  const validEditValue = isValidEnvValue(editValue);

  function saveExisting() {
    if (!selectedEntry || !validEditValue || action.busy) return;
    void action.run(async () => {
      await call("env.set", { key: selectedEntry.key, value: editValue });
      haptic("success");
      setEditValue("");
      setSelected(undefined);
      await env.reload();
      return "环境变量已保存。";
    });
  }

  function removeExisting() {
    if (!selectedEntry || action.busy) return;
    void action.run(async () => {
      await call("env.remove", { key: selectedEntry.key });
      haptic("success");
      setEditValue("");
      setSelected(undefined);
      await env.reload();
      return "环境变量已移除。";
    });
  }

  function saveNew() {
    if (!validNewKey || !validNewValue || action.busy) return;
    void action.run(async () => {
      await call("env.set", { key: trimmedNewKey, value: newValue });
      haptic("success");
      setCreating(false);
      setNewKey("");
      setNewValue("");
      await env.reload();
      return "环境变量已保存。";
    });
  }

  if (selectedEntry) {
    const categoryText = envCategoryLabel(selectedEntry.referenced_in_config ? "referenced" : selectedEntry.category);
    return (
      <ManagementLayout
        hideTabs
        header={
          <FormHeader
            title="环境变量"
            onCancel={closeSubView}
            onSave={saveExisting}
            saveLabel={action.busy ? "保存中…" : "保存"}
            disabled={action.busy || !validEditValue}
            cancelDisabled={action.busy}
          />
        }
      >
        <DataState {...env} />
        <ActionState {...action} />
        <View style={layout.headingBlock}>
          <Text selectable accessibilityRole="header" style={[styles.heading, layout.mono]}>{selectedEntry.key}</Text>
          <Text style={styles.caption}>
            {`${categoryText} · ${selectedEntry.configured ? "已设置" : "未设置"}`}
          </Text>
        </View>
        <EditField
          label="设置新值"
          value={editValue}
          onChangeText={setEditValue}
          secureTextEntry
          autoComplete="off"
          importantForAutofill="no"
          editable={!action.busy}
        />
        {INVALID_VALUE_PATTERN.test(editValue) && <Notice>环境变量值仅支持单行文本。</Notice>}
        {selectedEntry.configured && (
          <View style={[layout.removeSection, { borderTopColor: colors.edge }]}>
            <Confirm
              title="移除变量"
              description={`确定移除环境变量 ${selectedEntry.key} 吗？`}
              disabled={action.busy || env.loading}
              onConfirm={removeExisting}
            />
          </View>
        )}
      </ManagementLayout>
    );
  }

  if (creating) {
    return (
      <ManagementLayout
        hideTabs
        header={
          <FormHeader
            title="新建变量"
            onCancel={closeSubView}
            onSave={saveNew}
            saveLabel={action.busy ? "保存中…" : "保存"}
            disabled={action.busy || !validNewKey || !validNewValue}
            cancelDisabled={action.busy}
          />
        }
      >
        <ActionState {...action} />
        <EditField
          label="变量名"
          placeholder="MY_CUSTOM_KEY"
          value={newKey}
          onChangeText={setNewKey}
          autoCapitalize="characters"
          editable={!action.busy}
          style={layout.mono}
        />
        {newKeyInvalid && <Notice>变量名须以大写字母或下划线开头，仅含大写字母、数字和下划线。</Notice>}
        <EditField
          label="变量值"
          value={newValue}
          onChangeText={setNewValue}
          secureTextEntry
          autoComplete="off"
          importantForAutofill="no"
          editable={!action.busy}
        />
        {INVALID_VALUE_PATTERN.test(newValue) && <Notice>环境变量值仅支持单行文本。</Notice>}
      </ManagementLayout>
    );
  }

  return (
    <ManagementLayout
      hideTabs
      header={
        <ManagementHeader
          title="环境变量"
          backLabel="配置文件"
          onBack={onBack}
          backDisabled={action.busy}
        />
      }
    >
      <View style={styles.row}>
        <Action
          primary
          icon="plus"
          title="新建变量"
          style={layout.actionFill}
          disabled={action.busy}
          onPress={() => {
            setNewKey("");
            setNewValue("");
            setCreating(true);
          }}
        />
        <Action
          icon="refresh"
          title="刷新"
          style={layout.actionFill}
          disabled={env.loading || action.busy}
          onPress={() => void env.reload()}
        />
      </View>
      <DataState {...env} />
      <ActionState {...action} />
      {onOpenProviderKeys && (
        <Group>
          <Row title="服务商 API 密钥" icon="key" value="模型设置" disabled={action.busy} onPress={onOpenProviderKeys} />
        </Group>
      )}
      {env.data && (
        <View>
          <Field
            accessibilityLabel="搜索环境变量"
            placeholder="搜索环境变量"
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
      )}
      {buckets.length > 0 ? (
        buckets.map((group) => (
          <View key={group.id} style={layout.section}>
            <SectionLabel>{group.title}</SectionLabel>
            <Group>
              {group.items.map((item, index) => (
                <EnvRow
                  key={item.key}
                  entry={item}
                  divided={index > 0}
                  disabled={action.busy}
                  onPress={() => {
                    setEditValue("");
                    setSelected(item);
                  }}
                />
              ))}
            </Group>
          </View>
        ))
      ) : (
        env.data && <EmptyState icon="key" title={query ? "暂无匹配的环境变量" : "暂无环境变量"} />
      )}
    </ManagementLayout>
  );
}

const layout = StyleSheet.create({
  actionFill: { flexGrow: 1 },
  searchField: { paddingStart: 42 },
  searchIcon: { position: "absolute", start: 13, top: 0, bottom: 0, justifyContent: "center" },
  section: { gap: 4 },
  row: { minHeight: 60, paddingVertical: 14, gap: 12 },
  grow: { flex: 1, minWidth: 0 },
  mono: { fontFamily: mono },
  headingBlock: { gap: 4, paddingBottom: 4 },
  removeSection: { alignItems: "center", borderTopWidth: StyleSheet.hairlineWidth, paddingTop: 16, marginTop: 8 },
});
