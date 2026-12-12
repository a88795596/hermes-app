import { useCallback, useEffect, useMemo, useState } from "react";
import { Pressable, ScrollView, StyleSheet, Switch, Text, View, Platform } from "react-native";
import type {
  ConfigItemSchema,
  ConfigNode,
  ConfigNodeKind,
  ConfigPathSegment,
  ConfigSection,
  ProfileConfigPatchResult,
} from "@hermes-mobile/protocol";
import { ComposerSheet, PickerRow } from "../chat/composer-menu";
import { ApiError } from "../sync/api";
import { useAlert } from "../ui/alerts";
import { haptic } from "../ui/haptics";
import { Action, CloseButton, EmptyState, Field, Icon, Notice, useTheme } from "../ui/theme";
import {
  addDraftMapEntry,
  appendDraftListItem,
  buildConfigPatchChanges,
  buildInitialListItem,
  buildNodeFromItemSchema,
  changesRequireRestart,
  clearDraftSecret,
  createSectionDraft,
  deepEqual,
  defaultValueForKind,
  hasDraftChanges,
  markDraftUnset,
  parsePathKey,
  pathKey,
  removeDraftListItem,
  removeDraftMapEntry,
  revertDraftSecret,
  setDraftSecret,
  setDraftValue,
  updateDraftAppendedItem,
  type SectionDraft,
} from "./config-draft";
import {
  fieldTitle,
  formatConfigPath,
  formatDefaultValue,
  optionLabel,
  sectionDisplay,
} from "./config-i18n";
import {
  ActionState, Confirm, EditField, FormHeader, Group, ManagementHeader, ManagementLayout, Row,
  mono, useManagementAction, useManagementContext, type ManageCall,
} from "./shared";

const ENV_REF_PATTERN = /^\$\{(?:env:)?[A-Za-z_][A-Za-z0-9_]*\}$/u;
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const TECHNICAL_KEY_PATTERN = /(?:path|dir|file|url|endpoint|host|command|shell|image|pattern|cron|proxy|network|key|token)$/iu;
const MULTILINE_KEY_PATTERN = /(?:prompt|template|script|system_prompt)$/iu;

const KIND_LABELS: Record<ConfigNodeKind, string> = {
  boolean: "开关",
  integer: "整数",
  number: "数值",
  string: "文本",
  enum: "枚举",
  secret: "密钥",
  string_list: "文本列表",
  object: "对象",
  map: "字典",
  object_list: "对象列表",
};

const MAP_VALUE_KINDS: readonly { kind: Exclude<ConfigNodeKind, "object_list">; label: string }[] = [
  { kind: "string", label: "文本" },
  { kind: "number", label: "数字" },
  { kind: "boolean", label: "开关" },
  { kind: "string_list", label: "列表" },
  { kind: "object", label: "对象" },
];

type SubPage =
  | { kind: "node"; path: ConfigPathSegment[] }
  | { kind: "list_item"; listPath: ConfigPathSegment[]; index: number; isOriginal: boolean };

interface ResolvedNode {
  node: ConfigNode;
  parentMapPath?: ConfigPathSegment[];
  isOriginalMapEntry?: boolean;
  anchorReadonly: boolean;
}

function isConflictError(failure: unknown): boolean {
  if (failure instanceof ApiError && failure.status === 409) return true;
  return typeof failure === "object" && failure !== null && "status" in failure
    && (failure as { status?: unknown }).status === 409;
}

function isPrefixPath(prefix: readonly ConfigPathSegment[], target: readonly ConfigPathSegment[]): boolean {
  return target.length >= prefix.length && prefix.every((segment, index) => target[index] === segment);
}

function effectiveMapEntries(node: ConfigNode, draft: SectionDraft): { key: string; node: ConfigNode; isOriginal: boolean }[] {
  const result: { key: string; node: ConfigNode; isOriginal: boolean }[] = [];
  const seen = new Set<string>();
  for (const child of node.children ?? []) {
    const childKey = pathKey(child.path);
    if (draft.removedMapKeys.has(childKey) || draft.unsets.has(childKey)) continue;
    result.push({ key: child.key, node: child, isOriginal: true });
    seen.add(child.key);
  }
  const added = draft.addedMapKeys.get(pathKey(node.path)) ?? [];
  for (const entry of added) {
    if (seen.has(entry.key)) continue;
    result.push({ key: entry.key, node: entry.node, isOriginal: false });
    seen.add(entry.key);
  }
  return result;
}

function resolveInitialStack(section: ConfigSection, initialPath?: ConfigPathSegment[]): SubPage[] {
  if (!initialPath?.length) return [];
  const stack: SubPage[] = [];

  const descendMapChildren = (children: readonly ConfigNode[]) => {
    for (const entry of children) {
      if (!isPrefixPath(entry.path, initialPath)) continue;
      stack.push({ kind: "node", path: entry.path });
      if (entry.path.length === initialPath.length) return;
      if (entry.kind === "map") {
        if (entry.children?.length) descendMapChildren(entry.children);
      } else if (entry.kind === "object") {
        if (entry.children?.length) descend(entry.children);
      } else if (entry.kind === "object_list") {
        const nextSeg = initialPath[entry.path.length];
        if (typeof nextSeg === "number" && entry.items?.[nextSeg]) {
          stack.push({ kind: "list_item", listPath: entry.path, index: nextSeg, isOriginal: true });
          descend(entry.items[nextSeg]);
        }
      }
      return;
    }
  };

  const descend = (nodes: readonly ConfigNode[]) => {
    for (const node of nodes) {
      if (!isPrefixPath(node.path, initialPath)) continue;
      if (node.kind === "map") {
        if (node.path.length < initialPath.length && node.children?.length) {
          descendMapChildren(node.children);
        }
        return;
      }
      if (node.path.length === initialPath.length) {
        if (node.kind === "object") {
          stack.push({ kind: "node", path: node.path });
        }
        return;
      }
      if (node.kind === "object") {
        stack.push({ kind: "node", path: node.path });
        if (node.children?.length) descend(node.children);
        return;
      }
      if (node.kind === "object_list") {
        const nextSeg = initialPath[node.path.length];
        if (typeof nextSeg === "number" && node.items?.[nextSeg]) {
          stack.push({ kind: "list_item", listPath: node.path, index: nextSeg, isOriginal: true });
          descend(node.items[nextSeg]);
        }
        return;
      }
    }
  };

  descend(section.nodes);
  return stack;
}

function findNodeInSection(
  section: ConfigSection,
  draft: SectionDraft,
  targetPath: readonly ConfigPathSegment[],
): ResolvedNode | undefined {
  const targetKey = pathKey(targetPath);

  const search = (
    nodes: readonly ConfigNode[],
    inheritedReadonly: boolean,
    parentMapPath?: ConfigPathSegment[],
    isOriginalParentMap?: boolean,
  ): ResolvedNode | undefined => {
    for (const node of nodes) {
      const nodeReadonly = inheritedReadonly || Boolean(node.anchor_readonly);
      if (pathKey(node.path) === targetKey) {
        return {
          node,
          parentMapPath,
          isOriginalMapEntry: isOriginalParentMap,
          anchorReadonly: nodeReadonly,
        };
      }
      if (!isPrefixPath(node.path, targetPath)) continue;

      if (node.kind === "map") {
        const entries = effectiveMapEntries(node, draft);
        for (const entry of entries) {
          const found = search([entry.node], nodeReadonly, node.path, entry.isOriginal);
          if (found) return found;
        }
      } else if (node.kind === "object" && node.children?.length) {
        const found = search(node.children, nodeReadonly);
        if (found) return found;
      } else if (node.kind === "object_list" && node.items?.length) {
        const nextSeg = targetPath[node.path.length];
        if (typeof nextSeg === "number" && node.items[nextSeg]) {
          const found = search(node.items[nextSeg], nodeReadonly);
          if (found) return found;
        }
      }
    }
    return undefined;
  };

  return search(section.nodes, false);
}

function inferKindFromValue(value: unknown): Exclude<ConfigNodeKind, "object_list"> {
  if (typeof value === "boolean") return "boolean";
  if (typeof value === "number") return Number.isInteger(value) ? "integer" : "number";
  if (Array.isArray(value)) return "string_list";
  if (typeof value === "object" && value !== null) return "object";
  return "string";
}

function listItemTitle(fieldsOrRecord: readonly ConfigNode[] | Record<string, unknown>, draft: SectionDraft, displayIndex: number): string {
  const preferredKeys = ["name", "id", "title"];
  if (Array.isArray(fieldsOrRecord)) {
    const getVal = (field: ConfigNode): unknown => {
      const pk = pathKey(field.path);
      if (draft.unsets.has(pk)) return field.default_value;
      if (draft.values.has(pk)) return draft.values.get(pk);
      return field.explicit ? field.value : field.default_value;
    };
    for (const key of preferredKeys) {
      const found = fieldsOrRecord.find((field) => field.key === key && field.kind !== "secret");
      const value = found ? getVal(found) : undefined;
      if (typeof value === "string" && value.trim()) return value.trim();
    }
    for (const field of fieldsOrRecord) {
      if (field.kind === "secret") continue;
      const value = getVal(field);
      if (typeof value === "string" && value.trim()) return value.trim();
    }
    return `第 ${displayIndex + 1} 项`;
  }

  const record = fieldsOrRecord as Record<string, unknown>;
  for (const key of preferredKeys) {
    const value = record[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  for (const value of Object.values(record)) {
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return `第 ${displayIndex + 1} 项`;
}

function effectiveNodeValue(node: ConfigNode, draft: SectionDraft): unknown {
  const pk = pathKey(node.path);
  if (draft.unsets.has(pk)) return node.default_value;
  if (draft.values.has(pk)) return draft.values.get(pk);
  return node.explicit ? node.value : node.default_value;
}

function hasSubtreeDraftChange(prefix: readonly ConfigPathSegment[], draft: SectionDraft): boolean {
  for (const key of draft.values.keys()) {
    if (isPrefixPath(prefix, parsePathKey(key))) return true;
  }
  for (const key of draft.secrets.keys()) {
    if (isPrefixPath(prefix, parsePathKey(key))) return true;
  }
  for (const key of draft.unsets) {
    if (isPrefixPath(prefix, parsePathKey(key))) return true;
  }
  for (const [key, entries] of draft.addedMapKeys) {
    if (entries.length > 0 && isPrefixPath(prefix, parsePathKey(key))) return true;
  }
  for (const key of draft.removedMapKeys) {
    if (isPrefixPath(prefix, parsePathKey(key))) return true;
  }
  for (const [key, items] of draft.appendedItems) {
    if (items.length > 0 && isPrefixPath(prefix, parsePathKey(key))) return true;
  }
  for (const [key, indices] of draft.removedIndices) {
    if (indices.size > 0 && isPrefixPath(prefix, parsePathKey(key))) return true;
  }
  return false;
}

function effectiveCustomized(node: ConfigNode, draft: SectionDraft): boolean {
  const pk = pathKey(node.path);
  if (draft.unsets.has(pk) || draft.removedMapKeys.has(pk)) return false;
  if (node.kind === "secret") {
    const secretDraft = draft.secrets.get(pk);
    if (secretDraft?.action === "clear") return false;
    if (secretDraft?.action === "set") return true;
    return node.customized;
  }
  if (draft.values.has(pk)) {
    const next = draft.values.get(pk);
    return node.default_value === undefined ? true : !deepEqual(next, node.default_value);
  }
  if (node.kind === "object" || node.kind === "map" || node.kind === "object_list") {
    return node.customized || hasSubtreeDraftChange(node.path, draft);
  }
  return node.customized;
}

function countCustomizedNodes(nodes: readonly ConfigNode[], draft: SectionDraft): number {
  let count = 0;
  for (const node of nodes) {
    if (node.delegated) continue;
    if (effectiveCustomized(node, draft)) count += 1;
  }
  return count;
}

function parseNumericInput(text: string, node: ConfigNode): { valid: boolean; value?: number; error?: string } {
  const trimmed = text.trim();
  if (!trimmed) {
    return node.explicit
      ? { valid: false, error: "请输入有效数字，或在详情中恢复默认。" }
      : { valid: true, value: undefined };
  }
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed)) {
    return { valid: false, error: node.kind === "integer" ? "请输入有效整数。" : "请输入有效数字。" };
  }
  if (node.kind === "integer" && !Number.isInteger(parsed)) {
    return { valid: false, error: "请输入整数。" };
  }
  if (node.min !== undefined && parsed < node.min) {
    return { valid: false, error: `不能小于 ${node.min}。` };
  }
  if (node.max !== undefined && parsed > node.max) {
    return { valid: false, error: `不能大于 ${node.max}。` };
  }
  return { valid: true, value: parsed };
}

function formatRangeConstraint(node: ConfigNode): string | undefined {
  if (node.min !== undefined && node.max !== undefined) return `${node.min} ～ ${node.max}`;
  if (node.min !== undefined) return `≥ ${node.min}`;
  if (node.max !== undefined) return `≤ ${node.max}`;
  return undefined;
}

function buildAppendedFields(
  listPath: readonly ConfigPathSegment[],
  appendIndex: number,
  record: Record<string, unknown>,
  schema?: ConfigItemSchema,
): ConfigNode[] {
  const fields: ConfigNode[] = [];
  const seen = new Set<string>();
  const syntheticBase: ConfigPathSegment[] = [...listPath, `new:${appendIndex}`];

  for (const field of schema?.fields ?? []) {
    const hasVal = Object.hasOwn(record, field.key);
    const val = record[field.key];
    fields.push({
      ...field,
      path: [...syntheticBase, field.key],
      value: field.kind === "secret" ? undefined : val,
      explicit: hasVal,
      customized: hasVal,
      ...(field.kind === "secret"
        ? {
            secret_state: typeof val === "string" && val.length > 0
              ? (ENV_REF_PATTERN.test(val) ? "env_ref" as const : "set" as const)
              : "unset" as const,
            ...(typeof val === "string" && ENV_REF_PATTERN.test(val) ? { env_ref: val } : {}),
          }
        : {}),
    });
    seen.add(field.key);
  }

  for (const [key, val] of Object.entries(record)) {
    if (seen.has(key)) continue;
    fields.push({
      path: [...syntheticBase, key],
      key,
      kind: inferKindFromValue(val),
      value: val,
      explicit: true,
      customized: true,
      source: "extra",
    });
  }
  return fields;
}

function prunePathMap<T>(record: Record<string, T>, prefix: readonly ConfigPathSegment[]): Record<string, T> {
  let changed = false;
  const next: Record<string, T> = {};
  for (const [key, value] of Object.entries(record)) {
    if (isPrefixPath(prefix, parsePathKey(key))) {
      changed = true;
    } else {
      next[key] = value;
    }
  }
  return changed ? next : record;
}

function removeAppendedIndexFromMap<T>(
  record: Record<string, T>,
  listPath: readonly ConfigPathSegment[],
  deletedIndex: number,
): Record<string, T> {
  let changed = false;
  const next: Record<string, T> = {};
  for (const [key, value] of Object.entries(record)) {
    const parsed = parsePathKey(key);
    if (
      parsed.length > listPath.length
      && isPrefixPath(listPath, parsed)
      && typeof parsed[listPath.length] === "string"
      && String(parsed[listPath.length]).startsWith("new:")
    ) {
      const idx = Number(String(parsed[listPath.length]).slice(4));
      if (idx === deletedIndex) {
        changed = true;
        continue;
      }
      if (Number.isInteger(idx) && idx > deletedIndex) {
        const shifted = [...parsed];
        shifted[listPath.length] = `new:${idx - 1}`;
        next[pathKey(shifted)] = value;
        changed = true;
        continue;
      }
    }
    next[key] = value;
  }
  return changed ? next : record;
}

function isSchemalessObjectSchema(schema?: ConfigItemSchema): boolean {
  return !schema || (schema.kind === "object" && !schema.fields?.length);
}

function FieldHeading({ title, customized, anchorReadonly, onInfo }: {
  title: string;
  customized: boolean;
  anchorReadonly?: boolean;
  onInfo: () => void;
}) {
  const { colors, styles } = useTheme();
  return (
    <View style={layout.fieldHeader}>
      <View style={layout.fieldTitleGroup}>
        <Text style={styles.label}>
          {title}
          {customized && <Text style={{ color: colors.accent }}> ·</Text>}
        </Text>
        {anchorReadonly && <Text style={styles.caption}>锚点只读</Text>}
      </View>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel="查看字段详情"
        onPress={() => {
          haptic("light");
          onInfo();
        }}
        style={({ pressed }) => [layout.infoButton, pressed && styles.faded]}
      >
        <Icon name="info" size={17} color={colors.muted} />
      </Pressable>
    </View>
  );
}

export function ConfigSectionEditor({
  call,
  revision,
  section,
  initialPath,
  onBack,
  onSaved,
  onConflict,
  onOpenDelegated,
}: {
  call: ManageCall;
  revision: string;
  section: ConfigSection;
  initialPath?: ConfigPathSegment[];
  onBack: () => void;
  onSaved: (result: ProfileConfigPatchResult) => Promise<void>;
  onConflict: () => Promise<void>;
  onOpenDelegated?: (target: "models" | "mcp") => void;
}): React.JSX.Element {
  const { colors, styles } = useTheme();
  const alert = useAlert();
  const { onRequestBackChange } = useManagementContext();
  const action = useManagementAction();

  const [draft, setDraft] = useState<SectionDraft>(() => createSectionDraft());
  const [subStack, setSubStack] = useState<SubPage[]>(() => resolveInitialStack(section, initialPath));
  const [rawNumbers, setRawNumbers] = useState<Record<string, string>>({});
  const [numberErrors, setNumberErrors] = useState<Record<string, string>>({});
  const [listInputs, setListInputs] = useState<Record<string, string>>({});
  const [editingSecrets, setEditingSecrets] = useState<Record<string, boolean>>({});
  const [infoState, setInfoState] = useState<{ node: ConfigNode; appended?: boolean; anchorReadonly?: boolean }>();
  const [enumSheet, setEnumSheet] = useState<{ node: ConfigNode; currentValue: string; onSelect: (value: string) => void }>();
  const [addMapTarget, setAddMapTarget] = useState<{
    kind: "map";
    node: ConfigNode;
  } | {
    kind: "list_field";
    listPath: ConfigPathSegment[];
    appendIndex: number;
  }>();
  const [newEntryKey, setNewEntryKey] = useState("");
  const [newEntryKind, setNewEntryKind] = useState<Exclude<ConfigNodeKind, "object_list">>("string");
  const [conflict, setConflict] = useState(false);

  const sectionInfo = sectionDisplay(section);
  const dirty = useMemo(() => hasDraftChanges(draft), [draft]);
  const hasValidationError = useMemo(() => Object.keys(numberErrors).length > 0, [numberErrors]);
  const currentSub = subStack.at(-1);

  const popSubPage = useCallback(() => {
    setSubStack((current) => current.slice(0, -1));
  }, []);

  const handleCancel = useCallback(() => {
    if (action.busy) return;
    if (dirty) {
      alert.alert(
        "放弃未保存的更改？",
        "当前分组有尚未保存的配置修改。",
        [
          { text: "继续编辑", style: "cancel" },
          { text: "放弃", style: "destructive", onPress: onBack },
        ],
        { cancelable: true },
      );
      return;
    }
    onBack();
  }, [action.busy, alert, dirty, onBack]);

  const handleBack = useCallback(() => {
    if (action.busy) return;
    if (infoState) {
      setInfoState(undefined);
      return;
    }
    if (enumSheet) {
      setEnumSheet(undefined);
      return;
    }
    if (addMapTarget) {
      setAddMapTarget(undefined);
      setNewEntryKey("");
      return;
    }
    if (subStack.length > 0) {
      popSubPage();
      return;
    }
    handleCancel();
  }, [action.busy, addMapTarget, enumSheet, handleCancel, infoState, popSubPage, subStack.length]);

  useEffect(() => {
    onRequestBackChange?.(handleBack);
    return () => onRequestBackChange?.(undefined);
  }, [handleBack, onRequestBackChange]);

  const purgeLocalState = useCallback((prefix: readonly ConfigPathSegment[]) => {
    setRawNumbers((current) => prunePathMap(current, prefix));
    setNumberErrors((current) => prunePathMap(current, prefix));
    setListInputs((current) => prunePathMap(current, prefix));
    setEditingSecrets((current) => prunePathMap(current, prefix));
  }, []);

  const purgeAppendedListItemState = useCallback((listPath: readonly ConfigPathSegment[], deletedIndex: number) => {
    setRawNumbers((current) => removeAppendedIndexFromMap(current, listPath, deletedIndex));
    setNumberErrors((current) => removeAppendedIndexFromMap(current, listPath, deletedIndex));
    setListInputs((current) => removeAppendedIndexFromMap(current, listPath, deletedIndex));
    setEditingSecrets((current) => removeAppendedIndexFromMap(current, listPath, deletedIndex));
  }, []);

  const handleSave = useCallback(() => {
    if (action.busy || !dirty || hasValidationError) return;
    const changes = buildConfigPatchChanges(section, draft);
    if (changes.length === 0) return;

    void action.run(async () => {
      setConflict(false);
      try {
        const result = await call<ProfileConfigPatchResult>("config.patch", { revision, changes });
        haptic("success");
        const restartRequired = result.restart_required === true || changesRequireRestart(section, changes);
        setDraft(createSectionDraft());
        setRawNumbers({});
        setNumberErrors({});
        setListInputs({});
        setEditingSecrets({});
        setSubStack([]);
        await onSaved({ ...result, restart_required: restartRequired });
        return restartRequired ? "配置已保存，重启相应的 Hermes 进程后生效。" : "配置已保存。";
      } catch (failure) {
        if (isConflictError(failure)) setConflict(true);
        throw failure;
      }
    });
  }, [action, call, dirty, draft, hasValidationError, onSaved, revision, section]);

  const handleConflictRefresh = useCallback(() => {
    if (action.busy) return;
    void action.run(async () => {
      setConflict(false);
      setDraft(createSectionDraft());
      setRawNumbers({});
      setNumberErrors({});
      setEditingSecrets({});
      setSubStack([]);
      await onConflict();
    });
  }, [action, onConflict]);

  const openAddMapSheet = useCallback((node: ConfigNode) => {
    setNewEntryKey("");
    setNewEntryKind(node.item_schema?.kind ?? "string");
    setAddMapTarget({ kind: "map", node });
  }, []);

  const confirmAddMapEntry = useCallback(() => {
    if (!addMapTarget) return;
    const trimmed = newEntryKey.trim();
    if (!trimmed || FORBIDDEN_KEYS.has(trimmed)) return;

    if (addMapTarget.kind === "map") {
      const mapNode = addMapTarget.node;
      const existing = effectiveMapEntries(mapNode, draft);
      if (existing.some((entry) => entry.key === trimmed)) return;
      const entryPath: ConfigPathSegment[] = [...mapNode.path, trimmed];
      const effectiveSchema = isSchemalessObjectSchema(mapNode.item_schema) ? undefined : mapNode.item_schema;
      const newNode = buildNodeFromItemSchema(entryPath, trimmed, effectiveSchema, newEntryKind);
      setDraft((current) => addDraftMapEntry(current, mapNode.path, trimmed, newNode));
      setAddMapTarget(undefined);
      setNewEntryKey("");
      setSubStack((current) => [...current, { kind: "node", path: entryPath }]);
      return;
    }

    const { listPath, appendIndex } = addMapTarget;
    setDraft((current) => updateDraftAppendedItem(current, listPath, appendIndex, (record) => {
      if (Object.hasOwn(record, trimmed)) return record;
      return { ...record, [trimmed]: defaultValueForKind(newEntryKind) };
    }));
    setAddMapTarget(undefined);
    setNewEntryKey("");
  }, [addMapTarget, draft, newEntryKey, newEntryKind]);

  const renderField = (
    node: ConfigNode,
    options?: {
      appendedList?: { listPath: ConfigPathSegment[]; appendIndex: number; record: Record<string, unknown> };
      inheritedReadonly?: boolean;
    },
  ): React.JSX.Element | null => {
    if (node.delegated) return null;
    const pk = pathKey(node.path);
    const title = fieldTitle(node);
    const anchorReadonly = Boolean(options?.inheritedReadonly || node.anchor_readonly);
    const readOnly = action.busy || anchorReadonly;
    const appended = options?.appendedList;
    const customized = appended ? true : effectiveCustomized(node, draft);
    const defaultText = formatDefaultValue(node);

    const openInfo = () => setInfoState({ node, appended: Boolean(appended), anchorReadonly });

    const updateValue = (nextValue: unknown) => {
      if (appended) {
        setDraft((current) => updateDraftAppendedItem(current, appended.listPath, appended.appendIndex, (record) => ({
          ...record,
          [node.key]: nextValue,
        })));
      } else {
        setDraft((current) => setDraftValue(current, node.path, nextValue, node));
      }
    };

    const currentVal = appended ? node.value : effectiveNodeValue(node, draft);

    if (node.kind === "boolean") {
      const checked = Boolean(currentVal);
      return (
        <View key={pk} style={[layout.booleanRow, { borderBottomColor: colors.edge }]}>
          <View style={layout.booleanLeft}>
            <Text style={styles.label}>
              {title}
              {customized && <Text style={{ color: colors.accent }}> ·</Text>}
            </Text>
            {anchorReadonly && <Text style={styles.caption}>锚点只读</Text>}
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="查看字段详情"
              onPress={() => {
                haptic("light");
                openInfo();
              }}
              style={({ pressed }) => [layout.infoButton, pressed && styles.faded]}
            >
              <Icon name="info" size={17} color={colors.muted} />
            </Pressable>
          </View>
          <Switch
            accessibilityLabel={title}
            disabled={readOnly}
            value={checked}
            onValueChange={(next) => {
              if (readOnly) return;
              haptic("selection");
              updateValue(next);
            }}
            trackColor={{ false: colors.edge, true: colors.accentFill }}
            thumbColor={Platform.OS === "ios" ? undefined : colors.surface}
            {...(Platform.OS === "web" ? { activeThumbColor: colors.surface } : {})}
          />
        </View>
      );
    }

    if (node.kind === "enum") {
      const opts = node.options ?? [];
      const selected = typeof currentVal === "string" ? currentVal : "";
      if (opts.length <= 5) {
        return (
          <View key={pk} style={layout.fieldBlock}>
            <FieldHeading title={title} customized={customized} anchorReadonly={anchorReadonly} onInfo={openInfo} />
            <View style={styles.row}>
              {opts.map((opt) => (
                <Action
                  key={opt}
                  title={optionLabel(node, opt)}
                  selected={selected === opt}
                  disabled={readOnly}
                  onPress={() => updateValue(opt)}
                  style={layout.choice}
                />
              ))}
            </View>
          </View>
        );
      }

      const displayValue = selected ? optionLabel(node, selected) : (defaultText ? `${defaultText}（默认）` : "请选择");
      return (
        <View key={pk} style={layout.fieldBlock}>
          <FieldHeading title={title} customized={customized} anchorReadonly={anchorReadonly} onInfo={openInfo} />
          <Group>
            <Row
              title={displayValue}
              disabled={readOnly}
              onPress={() => setEnumSheet({
                node,
                currentValue: selected,
                onSelect: (opt) => {
                  updateValue(opt);
                  setEnumSheet(undefined);
                },
              })}
            />
          </Group>
        </View>
      );
    }

    if (node.kind === "integer" || node.kind === "number") {
      const isUnset = !appended && draft.unsets.has(pk);
      const hasRaw = Object.hasOwn(rawNumbers, pk);
      const displayText = hasRaw
        ? rawNumbers[pk]
        : isUnset
          ? ""
          : appended
            ? (node.value !== undefined && node.value !== null ? String(node.value) : "")
            : draft.values.has(pk)
              ? String(draft.values.get(pk))
              : node.explicit && node.value !== undefined && node.value !== null
                ? String(node.value)
                : "";
      const validationError = numberErrors[pk];

      return (
        <View key={pk} style={layout.fieldBlock}>
          <FieldHeading title={title} customized={customized} anchorReadonly={anchorReadonly} onInfo={openInfo} />
          <Field
            accessibilityLabel={title}
            keyboardType={node.kind === "integer" ? "numeric" : "decimal-pad"}
            placeholder={defaultText ? `${defaultText}（默认）` : undefined}
            value={displayText}
            editable={!readOnly}
            autoCapitalize="none"
            autoCorrect={false}
            onChangeText={(text) => {
              setRawNumbers((current) => ({ ...current, [pk]: text }));
              const check = parseNumericInput(text, appended ? { ...node, explicit: false } : node);
              if (!check.valid) {
                setNumberErrors((current) => ({ ...current, [pk]: check.error! }));
                return;
              }
              setNumberErrors((current) => {
                if (!Object.hasOwn(current, pk)) return current;
                const next = { ...current };
                delete next[pk];
                return next;
              });
              if (check.value !== undefined) {
                updateValue(check.value);
              } else if (appended) {
                setDraft((current) => updateDraftAppendedItem(current, appended.listPath, appended.appendIndex, (record) => {
                  const next = { ...record };
                  delete next[node.key];
                  return next;
                }));
              } else {
                setDraft((current) => setDraftValue(current, node.path, node.default_value, node));
              }
            }}
          />
          {validationError && <Text style={[styles.caption, { color: colors.error }]}>{validationError}</Text>}
        </View>
      );
    }

    if (node.kind === "string") {
      const isUnset = !appended && draft.unsets.has(pk);
      const displayText = isUnset
        ? ""
        : appended
          ? (typeof node.value === "string" ? node.value : "")
          : draft.values.has(pk)
            ? String(draft.values.get(pk) ?? "")
            : node.explicit && typeof node.value === "string"
              ? node.value
              : "";
      const isTechnical = TECHNICAL_KEY_PATTERN.test(node.key);
      const isMultiline = MULTILINE_KEY_PATTERN.test(node.key);

      return (
        <View key={pk} style={layout.fieldBlock}>
          <FieldHeading title={title} customized={customized} anchorReadonly={anchorReadonly} onInfo={openInfo} />
          <Field
            accessibilityLabel={title}
            placeholder={defaultText ? `${defaultText}（默认）` : undefined}
            value={displayText}
            editable={!readOnly}
            multiline={isMultiline}
            autoCapitalize="none"
            autoCorrect={false}
            style={[isTechnical && layout.mono, isMultiline && layout.multiline]}
            onChangeText={(text) => updateValue(text)}
          />
        </View>
      );
    }

    if (node.kind === "secret") {
      const secretDraft = appended ? undefined : draft.secrets.get(pk);
      const rawAppended = appended ? appended.record[node.key] : undefined;
      const appendedVal = typeof rawAppended === "string" ? rawAppended : "";
      const isEditing = Boolean(editingSecrets[pk]);

      let statusText = "未设置";
      let statusMono = false;
      if (appended) {
        if (appendedVal) {
          if (ENV_REF_PATTERN.test(appendedVal)) {
            statusText = appendedVal;
            statusMono = true;
          } else {
            statusText = "已输入新值";
          }
        }
      } else if (secretDraft?.action === "clear") {
        statusText = "保存后清除";
      } else if (secretDraft?.action === "set") {
        if (ENV_REF_PATTERN.test(secretDraft.value)) {
          statusText = secretDraft.value;
          statusMono = true;
        } else {
          statusText = "已输入新值";
        }
      } else if (draft.unsets.has(pk)) {
        statusText = "保存后恢复默认";
      } else if (node.secret_state === "env_ref" && node.env_ref) {
        statusText = node.env_ref;
        statusMono = true;
      } else if (node.secret_state === "set") {
        statusText = "已设置";
      }

      const canClear = appended
        ? appendedVal.length > 0
        : node.secret_state === "set" || node.secret_state === "env_ref" || secretDraft?.action === "set";

      return (
        <View key={pk} style={layout.fieldBlock}>
          <FieldHeading title={title} customized={customized} anchorReadonly={anchorReadonly} onInfo={openInfo} />
          <View style={layout.secretBar}>
            <Text selectable={statusMono} style={[styles.caption, statusMono && layout.mono, layout.grow]}>
              {statusText}
            </Text>
            {!readOnly && (
              <View style={styles.row}>
                <Action
                  compact
                  title={isEditing ? "收起输入" : "设置新值"}
                  disabled={action.busy}
                  onPress={() => setEditingSecrets((current) => ({ ...current, [pk]: !current[pk] }))}
                />
                {!appended && secretDraft?.action === "clear" ? (
                  <Action
                    compact
                    title="撤销清除"
                    disabled={action.busy}
                    onPress={() => setDraft((current) => revertDraftSecret(current, node.path))}
                  />
                ) : (
                  canClear && (
                    <Action
                      compact
                      destructive
                      title="清除"
                      disabled={action.busy}
                      onPress={() => {
                        setEditingSecrets((current) => ({ ...current, [pk]: false }));
                        if (appended) {
                          setDraft((current) => updateDraftAppendedItem(current, appended.listPath, appended.appendIndex, (record) => {
                            const next = { ...record };
                            delete next[node.key];
                            return next;
                          }));
                        } else {
                          setDraft((current) => clearDraftSecret(current, node.path));
                        }
                      }}
                    />
                  )
                )}
              </View>
            )}
          </View>
          {isEditing && !readOnly && (
            <Field
              accessibilityLabel={`${title}新值`}
              placeholder="输入新值或 ${ENV_VAR}"
              value={appended ? appendedVal : (secretDraft?.action === "set" ? secretDraft.value : "")}
              secureTextEntry
              autoComplete="off"
              importantForAutofill="no"
              autoCapitalize="none"
              autoCorrect={false}
              onChangeText={(text) => {
                if (appended) {
                  if (text === "") {
                    setDraft((current) => updateDraftAppendedItem(current, appended.listPath, appended.appendIndex, (record) => {
                      const next = { ...record };
                      delete next[node.key];
                      return next;
                    }));
                  } else {
                    updateValue(text);
                  }
                } else {
                  setDraft((current) => setDraftSecret(current, node.path, text));
                }
              }}
            />
          )}
        </View>
      );
    }

    if (node.kind === "string_list") {
      const items = Array.isArray(currentVal) ? currentVal.map(String) : [];
      const pendingText = listInputs[pk] ?? "";

      const addListItem = () => {
        const trimmed = pendingText.trim();
        if (!trimmed || readOnly) return;
        updateValue([...items, trimmed]);
        setListInputs((current) => ({ ...current, [pk]: "" }));
      };

      const removeAt = (index: number) => {
        if (readOnly) return;
        updateValue(items.filter((_, itemIndex) => itemIndex !== index));
      };

      return (
        <View key={pk} style={layout.fieldBlock}>
          <FieldHeading title={title} customized={customized} anchorReadonly={anchorReadonly} onInfo={openInfo} />
          {!!node.options?.length && (
            <View style={styles.row}>
              {node.options.map((opt) => {
                const included = items.includes(opt);
                return (
                  <Action
                    key={opt}
                    title={optionLabel(node, opt)}
                    selected={included}
                    disabled={readOnly}
                    style={layout.choice}
                    onPress={() => {
                      updateValue(included ? items.filter((entry) => entry !== opt) : [...items, opt]);
                    }}
                  />
                );
              })}
            </View>
          )}
          {items.length > 0 && (
            <View style={[layout.listItems, { borderColor: colors.edge }]}>
              {items.map((item, index) => (
                <View
                  key={`${item}:${index}`}
                  style={[
                    layout.stringListRow,
                    index > 0 && { borderTopColor: colors.edge, borderTopWidth: StyleSheet.hairlineWidth },
                  ]}
                >
                  <Text selectable style={[styles.text, layout.mono, layout.grow]}>{item}</Text>
                  {!readOnly && (
                    <CloseButton accessibilityLabel={`移除 ${item}`} onPress={() => removeAt(index)} />
                  )}
                </View>
              ))}
            </View>
          )}
          {!readOnly && (
            <View style={layout.listInputRow}>
              <Field
                accessibilityLabel={`添加${title}`}
                placeholder="输入新条目"
                value={pendingText}
                onChangeText={(text) => setListInputs((current) => ({ ...current, [pk]: text }))}
                autoCapitalize="none"
                autoCorrect={false}
                returnKeyType="done"
                onSubmitEditing={addListItem}
                style={layout.grow}
              />
              <Action icon="plus" title="添加" disabled={!pendingText.trim()} onPress={addListItem} />
            </View>
          )}
        </View>
      );
    }

    if (node.kind === "object") {
      const children = (node.children ?? []).filter((child) => !child.delegated);
      const customCount = countCustomizedNodes(children, draft);
      const summary = customCount > 0 ? `已自定义 ${customCount} 项` : `${children.length} 项`;
      return (
        <View key={pk} style={layout.containerRowWrap}>
          <View style={layout.grow}>
            <Group>
              <Row
                title={customized ? `${title} ·` : title}
                value={summary}
                onPress={() => setSubStack((current) => [...current, { kind: "node", path: node.path }])}
              />
            </Group>
          </View>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="查看字段详情"
            onPress={() => {
              haptic("light");
              openInfo();
            }}
            style={({ pressed }) => [layout.infoButton, pressed && styles.faded]}
          >
            <Icon name="info" size={17} color={colors.muted} />
          </Pressable>
        </View>
      );
    }

    if (node.kind === "map") {
      const entries = effectiveMapEntries(node, draft);
      return (
        <View key={pk} style={layout.fieldBlock}>
          <FieldHeading title={title} customized={customized} anchorReadonly={anchorReadonly} onInfo={openInfo} />
          {entries.length > 0 ? (
            <Group>
              {entries.map((entry, index) => {
                const entryCustomized = effectiveCustomized(entry.node, draft);
                const entryTitle = fieldTitle(entry.node);
                const childCount = entry.node.children?.length;
                const valueSummary = entry.node.kind === "object" || entry.node.kind === "map"
                  ? (childCount ? `${childCount} 项` : undefined)
                  : entry.node.kind === "secret"
                    ? (entry.node.secret_state === "set" ? "已设置" : entry.node.env_ref ?? "未设置")
                    : undefined;
                return (
                  <Row
                    key={entry.key}
                    divided={index > 0}
                    title={entryCustomized ? `${entryTitle} ·` : entryTitle}
                    value={valueSummary}
                    onPress={() => setSubStack((current) => [...current, { kind: "node", path: [...node.path, entry.key] }])}
                  />
                );
              })}
            </Group>
          ) : (
            <Text style={styles.caption}>暂无条目</Text>
          )}
          {!readOnly && (
            <View style={layout.leadingAction}>
              <Action icon="plus" title="添加条目" onPress={() => openAddMapSheet(node)} />
            </View>
          )}
        </View>
      );
    }

    if (node.kind === "object_list") {
      const removed = draft.removedIndices.get(pk) ?? new Set<number>();
      const originalItems = (node.items ?? [])
        .map((fields, index) => ({ fields, index }))
        .filter((item) => !removed.has(item.index));
      const appendedItems = draft.appendedItems.get(pk) ?? [];

      return (
        <View key={pk} style={layout.fieldBlock}>
          <FieldHeading title={title} customized={customized} anchorReadonly={anchorReadonly} onInfo={openInfo} />
          {originalItems.length + appendedItems.length > 0 ? (
            <Group>
              {originalItems.map((item, displayIndex) => (
                <Row
                  key={`orig:${item.index}`}
                  divided={displayIndex > 0}
                  title={listItemTitle(item.fields, draft, displayIndex)}
                  onPress={() => setSubStack((current) => [
                    ...current,
                    { kind: "list_item", listPath: node.path, index: item.index, isOriginal: true },
                  ])}
                />
              ))}
              {appendedItems.map((record, appendIndex) => {
                const displayIndex = originalItems.length + appendIndex;
                return (
                  <Row
                    key={`new:${appendIndex}`}
                    divided={displayIndex > 0}
                    title={listItemTitle(record, draft, displayIndex)}
                    value="新增"
                    onPress={() => setSubStack((current) => [
                      ...current,
                      { kind: "list_item", listPath: node.path, index: appendIndex, isOriginal: false },
                    ])}
                  />
                );
              })}
            </Group>
          ) : (
            <Text style={styles.caption}>暂无项目</Text>
          )}
          {!readOnly && (
            <View style={layout.leadingAction}>
              <Action
                icon="plus"
                title="添加项目"
                onPress={() => {
                  const nextIndex = appendedItems.length;
                  const initialRecord = buildInitialListItem(node.item_schema);
                  setDraft((current) => appendDraftListItem(current, node.path, initialRecord));
                  setSubStack((current) => [
                    ...current,
                    { kind: "list_item", listPath: node.path, index: nextIndex, isOriginal: false },
                  ]);
                }}
              />
            </View>
          )}
        </View>
      );
    }

    return null;
  };

  // Resolve active view (top-level section vs nested sub-page)
  const delegatedTargets = useMemo(() => {
    const targets: ("models" | "mcp")[] = [];
    for (const node of section.nodes) {
      if (node.delegated && !targets.includes(node.delegated)) targets.push(node.delegated);
    }
    return targets;
  }, [section.nodes]);

  const editableTopNodes = useMemo(
    () => section.nodes.filter((node) => !node.delegated),
    [section.nodes],
  );

  let header: React.JSX.Element;
  let body: React.JSX.Element;

  if (!currentSub) {
    header = (
      <FormHeader
        title={sectionInfo.title}
        onCancel={handleCancel}
        onSave={handleSave}
        saveLabel={action.busy ? "保存中…" : "保存"}
        disabled={action.busy || !dirty || hasValidationError}
        cancelDisabled={action.busy}
      />
    );
    body = (
      <>
        {delegatedTargets.length > 0 && (
          <Group>
            {delegatedTargets.map((target, index) => (
              <Row
                key={target}
                divided={index > 0}
                title={target === "models" ? "模型与辅助模型" : "MCP 服务器"}
                icon={target === "models" ? "model" : "mcp"}
                value={target === "models" ? "模型设置" : "MCP 管理"}
                onPress={() => onOpenDelegated?.(target)}
              />
            ))}
          </Group>
        )}
        {editableTopNodes.length > 0 ? (
          editableTopNodes.map((node) => renderField(node))
        ) : (
          <EmptyState icon="settings" title="暂无可编辑字段" />
        )}
      </>
    );
  } else if (currentSub.kind === "node") {
    const resolved = findNodeInSection(section, draft, currentSub.path);
    const parentLabel = subStack.length === 1 ? sectionInfo.title : "上一级";
    const subTitle = resolved ? fieldTitle(resolved.node) : String(currentSub.path.at(-1) ?? "");
    header = (
      <ManagementHeader
        title={subTitle}
        backLabel={parentLabel}
        onBack={popSubPage}
        backDisabled={action.busy}
      />
    );
    if (!resolved) {
      body = <EmptyState icon="settings" title="条目不存在" />;
    } else {
      const { node, parentMapPath, isOriginalMapEntry, anchorReadonly } = resolved;
      body = (
        <>
          {node.kind === "object" ? (
            (node.children?.length ?? 0) > 0
              ? node.children!.map((child) => renderField(child, { inheritedReadonly: anchorReadonly }))
              : <EmptyState icon="settings" title="暂无子字段" />
          ) : (
            renderField(node, { inheritedReadonly: anchorReadonly })
          )}
          {parentMapPath && !anchorReadonly && (
            <View style={[layout.removeSection, { borderTopColor: colors.edge }]}>
              <Confirm
                title="删除条目"
                description={`确定删除「${node.key}」吗？`}
                disabled={action.busy}
                onConfirm={() => {
                  purgeLocalState([...parentMapPath, node.key]);
                  setDraft((current) => removeDraftMapEntry(current, parentMapPath, node.key, Boolean(isOriginalMapEntry)));
                  popSubPage();
                }}
              />
            </View>
          )}
        </>
      );
    }
  } else {
    const listResolved = findNodeInSection(section, draft, currentSub.listPath);
    const listNode = listResolved?.node;
    const listReadonly = Boolean(listResolved?.anchorReadonly || listNode?.anchor_readonly);
    const parentLabel = subStack.length === 1 ? sectionInfo.title : "上一级";

    if (currentSub.isOriginal) {
      const fields = listNode?.items?.[currentSub.index] ?? [];
      const itemTitle = listItemTitle(fields, draft, currentSub.index);
      header = (
        <ManagementHeader
          title={itemTitle}
          backLabel={parentLabel}
          onBack={popSubPage}
          backDisabled={action.busy}
        />
      );
      body = (
        <>
          {fields.length > 0
            ? fields.map((field) => renderField(field, { inheritedReadonly: listReadonly }))
            : <EmptyState icon="settings" title="暂无字段" />}
          {!listReadonly && (
            <View style={[layout.removeSection, { borderTopColor: colors.edge }]}>
              <Confirm
                title="删除此项"
                description={`确定删除「${itemTitle}」吗？`}
                disabled={action.busy}
                onConfirm={() => {
                  purgeLocalState([...currentSub.listPath, currentSub.index]);
                  setDraft((current) => removeDraftListItem(current, currentSub.listPath, currentSub.index, true));
                  popSubPage();
                }}
              />
            </View>
          )}
        </>
      );
    } else {
      const listKey = pathKey(currentSub.listPath);
      const record = draft.appendedItems.get(listKey)?.[currentSub.index];
      const itemTitle = record ? listItemTitle(record, draft, currentSub.index) : "新增项目";
      const syntheticFields = record
        ? buildAppendedFields(currentSub.listPath, currentSub.index, record, listNode?.item_schema)
        : [];
      header = (
        <ManagementHeader
          title={itemTitle}
          backLabel={parentLabel}
          onBack={popSubPage}
          backDisabled={action.busy}
        />
      );
      body = (
        <>
          {syntheticFields.length > 0 && record
            ? syntheticFields.map((field) => renderField(field, {
                appendedList: { listPath: currentSub.listPath, appendIndex: currentSub.index, record },
              }))
            : <Text style={styles.caption}>暂无字段</Text>}
          {!listNode?.item_schema?.fields?.length && (
            <View style={layout.leadingAction}>
              <Action
                icon="plus"
                title="添加字段"
                disabled={action.busy}
                onPress={() => {
                  setNewEntryKey("");
                  setNewEntryKind("string");
                  setAddMapTarget({ kind: "list_field", listPath: currentSub.listPath, appendIndex: currentSub.index });
                }}
              />
            </View>
          )}
          <View style={[layout.removeSection, { borderTopColor: colors.edge }]}>
            <Confirm
              title="删除此项"
              description={`确定删除「${itemTitle}」吗？`}
              disabled={action.busy}
              onConfirm={() => {
                purgeAppendedListItemState(currentSub.listPath, currentSub.index);
                setDraft((current) => removeDraftListItem(current, currentSub.listPath, currentSub.index, false));
                popSubPage();
              }}
            />
          </View>
        </>
      );
    }
  }

  const infoNode = infoState?.node;
  const infoKey = infoNode ? pathKey(infoNode.path) : undefined;
  const infoDefault = infoNode ? formatDefaultValue(infoNode) : undefined;
  const infoRange = infoNode ? formatRangeConstraint(infoNode) : undefined;
  const infoAlreadyUnset = Boolean(
    infoKey && infoNode && (draft.unsets.has(infoKey) || (infoNode.kind === "secret" && draft.secrets.get(infoKey)?.action === "clear")),
  );

  const trimmedNewKey = newEntryKey.trim();
  const duplicateNewKey = addMapTarget?.kind === "map"
    ? effectiveMapEntries(addMapTarget.node, draft).some((entry) => entry.key === trimmedNewKey)
    : false;
  const forbiddenNewKey = trimmedNewKey.length > 0 && FORBIDDEN_KEYS.has(trimmedNewKey);

  return (
    <ManagementLayout hideTabs header={header}>
      <ActionState {...action} />
      {conflict && (
        <View style={layout.leadingAction}>
          <Action
            primary
            icon="refresh"
            title="刷新配置"
            disabled={action.busy}
            onPress={handleConflictRefresh}
          />
        </View>
      )}
      {body}
      {infoNode && (
        <ComposerSheet
          title={fieldTitle(infoNode)}
          closeLabel="关闭字段详情"
          onClose={() => setInfoState(undefined)}
        >
          <ScrollView style={layout.sheetScroll} contentContainerStyle={layout.sheetBody}>
            <View style={layout.infoItem}>
              <Text style={styles.caption}>配置路径</Text>
              <Text selectable style={[styles.text, layout.mono]}>{formatConfigPath(infoNode.path)}</Text>
            </View>
            <View style={layout.infoItem}>
              <Text style={styles.caption}>类型</Text>
              <Text style={styles.text}>
                {[
                  KIND_LABELS[infoNode.kind],
                  infoRange,
                  infoNode.restart_required ? "需重启生效" : undefined,
                  infoState.anchorReadonly ? "锚点只读" : undefined,
                ].filter(Boolean).join(" · ")}
              </Text>
            </View>
            {infoDefault !== undefined && (
              <View style={layout.infoItem}>
                <Text style={styles.caption}>默认值</Text>
                <Text selectable style={styles.text}>{infoDefault}</Text>
              </View>
            )}
            {!!infoNode.description && (
              <View style={layout.infoItem}>
                <Text style={styles.caption}>说明</Text>
                <Text selectable style={styles.text}>{infoNode.description}</Text>
              </View>
            )}
            {infoNode.explicit && !infoState.appended && !infoState.anchorReadonly && (
              infoAlreadyUnset ? (
                <Text style={styles.caption}>保存后将恢复默认值。</Text>
              ) : (
                <Action
                  destructive
                  title="恢复默认"
                  disabled={action.busy}
                  onPress={() => {
                    purgeLocalState(infoNode.path);
                    setDraft((current) => (
                      infoNode.kind === "secret"
                        ? clearDraftSecret(current, infoNode.path)
                        : markDraftUnset(current, infoNode.path)
                    ));
                    setInfoState(undefined);
                  }}
                />
              )
            )}
          </ScrollView>
        </ComposerSheet>
      )}
      {enumSheet && (
        <ComposerSheet
          title={fieldTitle(enumSheet.node)}
          closeLabel="关闭选项列表"
          onClose={() => setEnumSheet(undefined)}
        >
          <ScrollView style={layout.sheetScroll}>
            {(enumSheet.node.options ?? []).map((opt) => (
              <PickerRow
                key={opt}
                title={optionLabel(enumSheet.node, opt)}
                selected={enumSheet.currentValue === opt}
                trailing={enumSheet.currentValue === opt ? "check" : undefined}
                disabled={action.busy}
                onPress={() => enumSheet.onSelect(opt)}
              />
            ))}
          </ScrollView>
        </ComposerSheet>
      )}
      {addMapTarget && (
        <ComposerSheet
          title={addMapTarget.kind === "map" ? "添加条目" : "添加字段"}
          closeLabel="关闭添加"
          onClose={() => {
            setAddMapTarget(undefined);
            setNewEntryKey("");
          }}
        >
          <ScrollView style={layout.sheetScroll} contentContainerStyle={layout.sheetBody} keyboardShouldPersistTaps="handled">
            <EditField
              label="键名"
              placeholder={addMapTarget.kind === "map" ? "例如 /deploy.prod" : "字段名"}
              value={newEntryKey}
              onChangeText={setNewEntryKey}
              style={layout.mono}
            />
            {forbiddenNewKey && <Notice>该键名为保留字，无法使用。</Notice>}
            {duplicateNewKey && <Notice>该键名已存在。</Notice>}
            {(addMapTarget.kind === "list_field" || isSchemalessObjectSchema(addMapTarget.node.item_schema)) && (
              <View style={layout.infoItem}>
                <Text style={styles.caption}>值类型</Text>
                <View style={styles.row}>
                  {MAP_VALUE_KINDS.map((item) => (
                    <Action
                      key={item.kind}
                      title={item.label}
                      selected={newEntryKind === item.kind}
                      style={layout.choice}
                      onPress={() => setNewEntryKind(item.kind)}
                    />
                  ))}
                </View>
              </View>
            )}
            <Action
              primary
              title="添加"
              disabled={!trimmedNewKey || forbiddenNewKey || duplicateNewKey}
              onPress={confirmAddMapEntry}
            />
          </ScrollView>
        </ComposerSheet>
      )}
    </ManagementLayout>
  );
}

const layout = StyleSheet.create({
  fieldBlock: { gap: 10 },
  fieldHeader: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 },
  fieldTitleGroup: { flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 8 },
  infoButton: { minWidth: 36, minHeight: 36, alignItems: "center", justifyContent: "center" },
  booleanRow: { minHeight: 56, flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 12,
    borderBottomWidth: StyleSheet.hairlineWidth, paddingVertical: 6 },
  booleanLeft: { flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: 6 },
  choice: { paddingHorizontal: 10, paddingVertical: 6, borderRadius: 9 },
  mono: { fontFamily: mono },
  multiline: { minHeight: 110, textAlignVertical: "top" },
  grow: { flex: 1, minWidth: 0 },
  secretBar: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 10 },
  listItems: { borderTopWidth: StyleSheet.hairlineWidth, borderBottomWidth: StyleSheet.hairlineWidth },
  stringListRow: { minHeight: 48, flexDirection: "row", alignItems: "center", gap: 8, paddingVertical: 6 },
  listInputRow: { flexDirection: "row", alignItems: "center", gap: 8 },
  containerRowWrap: { flexDirection: "row", alignItems: "center", gap: 4 },
  leadingAction: { alignSelf: "flex-start" },
  removeSection: { alignItems: "center", borderTopWidth: StyleSheet.hairlineWidth, paddingTop: 16, marginTop: 12 },
  sheetScroll: { flexGrow: 0, flexShrink: 1 },
  sheetBody: { gap: 14, paddingBottom: 8 },
  infoItem: { gap: 4 },
});
