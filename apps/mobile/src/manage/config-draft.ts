import type {
  ConfigItemSchema,
  ConfigNode,
  ConfigNodeKind,
  ConfigPatchOperation,
  ConfigPathSegment,
  ConfigSection,
} from "@hermes-mobile/protocol";

export type DraftSecretEntry = { action: "set"; value: string } | { action: "clear" };

export interface SectionDraft {
  values: Map<string, unknown>;
  unsets: Set<string>;
  secrets: Map<string, DraftSecretEntry>;
  addedMapKeys: Map<string, { key: string; node: ConfigNode }[]>;
  removedMapKeys: Set<string>;
  appendedItems: Map<string, Record<string, unknown>[]>;
  removedIndices: Map<string, Set<number>>;
}

export function pathKey(path: readonly ConfigPathSegment[]): string {
  return JSON.stringify(path);
}

export function parsePathKey(key: string): ConfigPathSegment[] {
  return JSON.parse(key) as ConfigPathSegment[];
}

export function createSectionDraft(): SectionDraft {
  return {
    values: new Map(),
    unsets: new Set(),
    secrets: new Map(),
    addedMapKeys: new Map(),
    removedMapKeys: new Set(),
    appendedItems: new Map(),
    removedIndices: new Map(),
  };
}

function cloneDraft(draft: SectionDraft): SectionDraft {
  const addedMapKeys = new Map<string, { key: string; node: ConfigNode }[]>();
  for (const [key, entries] of draft.addedMapKeys) addedMapKeys.set(key, [...entries]);

  const appendedItems = new Map<string, Record<string, unknown>[]>();
  for (const [key, items] of draft.appendedItems) {
    appendedItems.set(key, items.map((item) => ({ ...item })));
  }

  const removedIndices = new Map<string, Set<number>>();
  for (const [key, indices] of draft.removedIndices) removedIndices.set(key, new Set(indices));

  return {
    values: new Map(draft.values),
    unsets: new Set(draft.unsets),
    secrets: new Map(draft.secrets),
    addedMapKeys,
    removedMapKeys: new Set(draft.removedMapKeys),
    appendedItems,
    removedIndices,
  };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function deepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((item, index) => deepEqual(item, b[index]));
  }
  if (isPlainObject(a) && isPlainObject(b)) {
    const keysA = Object.keys(a);
    const keysB = Object.keys(b);
    return keysA.length === keysB.length && keysA.every((key) => Object.hasOwn(b, key) && deepEqual(a[key], b[key]));
  }
  return false;
}

function isPrefixPath(prefix: readonly ConfigPathSegment[], target: readonly ConfigPathSegment[], strict = false): boolean {
  if (strict ? target.length <= prefix.length : target.length < prefix.length) return false;
  return prefix.every((segment, index) => target[index] === segment);
}

function purgeSubtree(draft: SectionDraft, prefix: readonly ConfigPathSegment[], strict = false): void {
  for (const key of [...draft.values.keys()]) {
    if (isPrefixPath(prefix, parsePathKey(key), strict)) draft.values.delete(key);
  }
  for (const key of [...draft.unsets]) {
    if (isPrefixPath(prefix, parsePathKey(key), strict)) draft.unsets.delete(key);
  }
  for (const key of [...draft.secrets.keys()]) {
    if (isPrefixPath(prefix, parsePathKey(key), strict)) draft.secrets.delete(key);
  }
  for (const key of [...draft.addedMapKeys.keys()]) {
    if (isPrefixPath(prefix, parsePathKey(key), strict)) draft.addedMapKeys.delete(key);
  }
  for (const key of [...draft.removedMapKeys]) {
    if (isPrefixPath(prefix, parsePathKey(key), strict)) draft.removedMapKeys.delete(key);
  }
  for (const key of [...draft.appendedItems.keys()]) {
    if (isPrefixPath(prefix, parsePathKey(key), strict)) draft.appendedItems.delete(key);
  }
  for (const key of [...draft.removedIndices.keys()]) {
    if (isPrefixPath(prefix, parsePathKey(key), strict)) draft.removedIndices.delete(key);
  }
}

function clearAncestorRemovals(draft: SectionDraft, path: readonly ConfigPathSegment[]): void {
  for (let len = 1; len <= path.length; len += 1) {
    const ancestorKey = pathKey(path.slice(0, len));
    draft.unsets.delete(ancestorKey);
    draft.removedMapKeys.delete(ancestorKey);
  }
}

function matchesOriginalValue(value: unknown, original: ConfigNode): boolean {
  if (original.explicit) return deepEqual(value, original.value);
  if (original.default_value !== undefined) return deepEqual(value, original.default_value);
  if (original.kind === "string" && value === "") return true;
  if (original.kind === "string_list" && Array.isArray(value) && value.length === 0) return true;
  return value === undefined;
}

export function setDraftValue(
  draft: SectionDraft,
  path: readonly ConfigPathSegment[],
  value: unknown,
  original: ConfigNode,
): SectionDraft {
  const next = cloneDraft(draft);
  const key = pathKey(path);
  clearAncestorRemovals(next, path);
  if (matchesOriginalValue(value, original)) {
    next.values.delete(key);
  } else {
    next.values.set(key, value);
  }
  return next;
}

export function markDraftUnset(draft: SectionDraft, path: readonly ConfigPathSegment[]): SectionDraft {
  const next = cloneDraft(draft);
  const key = pathKey(path);
  purgeSubtree(next, path, false);
  next.unsets.add(key);
  return next;
}

export function setDraftSecret(draft: SectionDraft, path: readonly ConfigPathSegment[], value: string): SectionDraft {
  const next = cloneDraft(draft);
  const key = pathKey(path);
  clearAncestorRemovals(next, path);
  next.values.delete(key);
  if (value === "") {
    next.secrets.delete(key);
  } else {
    next.secrets.set(key, { action: "set", value });
  }
  return next;
}

export function clearDraftSecret(draft: SectionDraft, path: readonly ConfigPathSegment[]): SectionDraft {
  const next = cloneDraft(draft);
  const key = pathKey(path);
  clearAncestorRemovals(next, path);
  next.values.delete(key);
  next.secrets.set(key, { action: "clear" });
  return next;
}

export function revertDraftSecret(draft: SectionDraft, path: readonly ConfigPathSegment[]): SectionDraft {
  const next = cloneDraft(draft);
  next.secrets.delete(pathKey(path));
  return next;
}

export function addDraftMapEntry(
  draft: SectionDraft,
  mapPath: readonly ConfigPathSegment[],
  key: string,
  node: ConfigNode,
): SectionDraft {
  const next = cloneDraft(draft);
  const mapKey = pathKey(mapPath);
  const entryPath: ConfigPathSegment[] = [...mapPath, key];
  clearAncestorRemovals(next, entryPath);
  const existing = next.addedMapKeys.get(mapKey) ?? [];
  const filtered = existing.filter((entry) => entry.key !== key);
  filtered.push({ key, node });
  next.addedMapKeys.set(mapKey, filtered);
  return next;
}

export function removeDraftMapEntry(
  draft: SectionDraft,
  mapPath: readonly ConfigPathSegment[],
  key: string,
  isOriginal: boolean,
): SectionDraft {
  const next = cloneDraft(draft);
  const mapKey = pathKey(mapPath);
  const entryPath: ConfigPathSegment[] = [...mapPath, key];
  const entryKey = pathKey(entryPath);
  purgeSubtree(next, entryPath, false);

  const existing = next.addedMapKeys.get(mapKey);
  if (existing) {
    const remaining = existing.filter((entry) => entry.key !== key);
    if (remaining.length > 0) next.addedMapKeys.set(mapKey, remaining);
    else next.addedMapKeys.delete(mapKey);
  }

  if (isOriginal) {
    next.removedMapKeys.add(entryKey);
  }
  return next;
}

export function appendDraftListItem(
  draft: SectionDraft,
  listPath: readonly ConfigPathSegment[],
  item: Record<string, unknown>,
): SectionDraft {
  const next = cloneDraft(draft);
  clearAncestorRemovals(next, listPath);
  const listKey = pathKey(listPath);
  const existing = next.appendedItems.get(listKey) ?? [];
  existing.push({ ...item });
  next.appendedItems.set(listKey, existing);
  return next;
}

export function updateDraftAppendedItem(
  draft: SectionDraft,
  listPath: readonly ConfigPathSegment[],
  appendIndex: number,
  updater: (current: Record<string, unknown>) => Record<string, unknown>,
): SectionDraft {
  const next = cloneDraft(draft);
  clearAncestorRemovals(next, listPath);
  const listKey = pathKey(listPath);
  const existing = next.appendedItems.get(listKey);
  if (!existing || appendIndex < 0 || appendIndex >= existing.length) return next;
  existing[appendIndex] = updater({ ...existing[appendIndex] });
  next.appendedItems.set(listKey, existing);
  return next;
}

export function removeDraftListItem(
  draft: SectionDraft,
  listPath: readonly ConfigPathSegment[],
  index: number,
  isOriginal: boolean,
): SectionDraft {
  const next = cloneDraft(draft);
  const listKey = pathKey(listPath);
  if (isOriginal) {
    purgeSubtree(next, [...listPath, index], false);
    const removed = next.removedIndices.get(listKey) ?? new Set<number>();
    removed.add(index);
    next.removedIndices.set(listKey, removed);
    return next;
  }

  const existing = next.appendedItems.get(listKey);
  if (existing && index >= 0 && index < existing.length) {
    existing.splice(index, 1);
    if (existing.length > 0) next.appendedItems.set(listKey, existing);
    else next.appendedItems.delete(listKey);
  }
  return next;
}

export function hasDraftChanges(draft: SectionDraft): boolean {
  if (draft.values.size > 0 || draft.unsets.size > 0 || draft.secrets.size > 0 || draft.removedMapKeys.size > 0) {
    return true;
  }
  for (const entries of draft.addedMapKeys.values()) {
    if (entries.length > 0) return true;
  }
  for (const items of draft.appendedItems.values()) {
    if (items.length > 0) return true;
  }
  for (const indices of draft.removedIndices.values()) {
    if (indices.size > 0) return true;
  }
  return false;
}

export function defaultValueForKind(kind: ConfigNodeKind): unknown {
  switch (kind) {
    case "boolean": return false;
    case "integer":
    case "number": return 0;
    case "string_list": return [];
    case "object":
    case "map": return {};
    case "object_list": return [];
    default: return "";
  }
}

export function buildNodeFromItemSchema(
  entryPath: ConfigPathSegment[],
  key: string,
  schema?: ConfigItemSchema,
  fallbackKind: Exclude<ConfigNodeKind, "object_list"> = "string",
): ConfigNode {
  const kind = schema?.kind ?? fallbackKind;
  if (kind === "object" && schema?.fields?.length) {
    return {
      path: entryPath,
      key,
      kind: "object",
      explicit: true,
      customized: true,
      source: "schema",
      children: schema.fields.map((field) => ({
        ...field,
        path: [...entryPath, field.key],
        explicit: false,
        customized: false,
        ...(field.kind === "secret" ? { secret_state: "unset" as const } : {}),
      })),
    };
  }
  if (kind === "object" || kind === "map") {
    return {
      path: entryPath,
      key,
      kind: "map",
      explicit: true,
      customized: true,
      source: schema ? "schema" : "extra",
      children: [],
    };
  }
  return {
    path: entryPath,
    key,
    kind,
    value: kind === "secret" ? undefined : (schema?.options?.[0] ?? defaultValueForKind(kind)),
    options: schema?.options,
    explicit: true,
    customized: true,
    ...(kind === "secret" ? { secret_state: "unset" as const } : {}),
    source: schema ? "schema" : "extra",
  };
}

export function buildInitialListItem(schema?: ConfigItemSchema): Record<string, unknown> {
  const record: Record<string, unknown> = {};
  if (!schema?.fields?.length) return record;
  for (const field of schema.fields) {
    if (field.kind === "secret") continue;
    if (field.default_value !== undefined) {
      record[field.key] = field.default_value;
    }
  }
  return record;
}

function indexSectionNodes(section: ConfigSection): Map<string, ConfigNode> {
  const map = new Map<string, ConfigNode>();
  const walk = (nodes: readonly ConfigNode[]) => {
    for (const node of nodes) {
      map.set(pathKey(node.path), node);
      if (node.children?.length) walk(node.children);
      if (node.items?.length) {
        for (const itemFields of node.items) walk(itemFields);
      }
    }
  };
  walk(section.nodes);
  return map;
}

function isProtectedPath(path: readonly ConfigPathSegment[], index: ReadonlyMap<string, ConfigNode>): boolean {
  for (let len = 1; len <= path.length; len += 1) {
    const node = index.get(pathKey(path.slice(0, len)));
    if (node?.delegated || node?.anchor_readonly) return true;
  }
  return false;
}

export function buildConfigPatchChanges(section: ConfigSection, draft: SectionDraft): ConfigPatchOperation[] {
  const nodeIndex = indexSectionNodes(section);
  const ops: ConfigPatchOperation[] = [];
  const emittedSetOrSecret = new Set<string>();

  const hasDescendantDraftOp = (prefix: readonly ConfigPathSegment[]): boolean => {
    for (const key of draft.values.keys()) {
      if (isPrefixPath(prefix, parsePathKey(key), true)) return true;
    }
    for (const key of draft.secrets.keys()) {
      if (isPrefixPath(prefix, parsePathKey(key), true)) return true;
    }
    for (const [mk, entries] of draft.addedMapKeys) {
      if (entries.length > 0 && isPrefixPath(prefix, parsePathKey(mk), false)) return true;
    }
    for (const [lk, items] of draft.appendedItems) {
      if (items.length > 0 && isPrefixPath(prefix, parsePathKey(lk), false)) return true;
    }
    return false;
  };

  // 1. Explicit scalar / string_list / container value sets
  for (const [key, value] of draft.values) {
    const path = parsePathKey(key);
    if (isProtectedPath(path, nodeIndex)) continue;
    const node = nodeIndex.get(key);
    if (node?.kind === "secret") continue;
    ops.push({ op: "set", path, value });
    emittedSetOrSecret.add(key);
  }

  // 2. Added map entries that were not already covered by explicit draft.values / draft.secrets
  const emitAddedNode = (node: ConfigNode, entryPath: ConfigPathSegment[]) => {
    const key = pathKey(entryPath);
    if (isProtectedPath(entryPath, nodeIndex)) return;
    if (draft.unsets.has(key) || draft.removedMapKeys.has(key)) return;

    if (node.kind === "secret") {
      if (!draft.secrets.has(key) && typeof node.value === "string" && node.value.length > 0) {
        ops.push({ op: "set_secret", path: entryPath, value: node.value });
        emittedSetOrSecret.add(key);
      }
      return;
    }

    if (node.kind === "object" || node.kind === "map") {
      let emittedChild = false;
      if (node.children?.length) {
        for (const child of node.children) {
          const childPath: ConfigPathSegment[] = [...entryPath, child.key];
          const childKey = pathKey(childPath);
          if (draft.values.has(childKey) || draft.secrets.has(childKey)) {
            emittedChild = true;
            continue;
          }
          if (child.kind === "secret") {
            if (typeof child.value === "string" && child.value.length > 0) {
              ops.push({ op: "set_secret", path: childPath, value: child.value });
              emittedSetOrSecret.add(childKey);
              emittedChild = true;
            }
          } else if (child.value !== undefined) {
            ops.push({ op: "set", path: childPath, value: child.value });
            emittedSetOrSecret.add(childKey);
            emittedChild = true;
          }
        }
      }
      if (!emittedChild && !emittedSetOrSecret.has(key) && !hasDescendantDraftOp(entryPath)) {
        ops.push({ op: "set", path: entryPath, value: isPlainObject(node.value) ? node.value : {} });
        emittedSetOrSecret.add(key);
      }
      return;
    }

    if (!emittedSetOrSecret.has(key) && !draft.values.has(key)) {
      ops.push({ op: "set", path: entryPath, value: node.value !== undefined ? node.value : defaultValueForKind(node.kind) });
      emittedSetOrSecret.add(key);
    }
  };

  for (const [mapKey, entries] of draft.addedMapKeys) {
    const mapPath = parsePathKey(mapKey);
    if (isProtectedPath(mapPath, nodeIndex)) continue;
    for (const entry of entries) {
      emitAddedNode(entry.node, [...mapPath, entry.key]);
    }
  }

  // 3. Explicit secret updates & clears (untouched secrets are never present in draft.secrets)
  for (const [key, entry] of draft.secrets) {
    const path = parsePathKey(key);
    if (isProtectedPath(path, nodeIndex)) continue;
    if (entry.action === "set") {
      ops.push({ op: "set_secret", path, value: entry.value });
    } else {
      ops.push({ op: "clear_secret", path });
    }
  }

  // 4. Unsets and removed map keys
  const emittedUnsets = new Set<string>();
  for (const key of draft.unsets) {
    const path = parsePathKey(key);
    if (isProtectedPath(path, nodeIndex)) continue;
    ops.push({ op: "unset", path });
    emittedUnsets.add(key);
  }
  for (const key of draft.removedMapKeys) {
    if (emittedUnsets.has(key)) continue;
    const path = parsePathKey(key);
    if (isProtectedPath(path, nodeIndex)) continue;
    ops.push({ op: "unset", path });
    emittedUnsets.add(key);
  }

  // 5. object_list removals in descending index order
  for (const [listKey, indices] of draft.removedIndices) {
    const listPath = parsePathKey(listKey);
    if (isProtectedPath(listPath, nodeIndex)) continue;
    const sorted = [...indices].sort((a, b) => b - a);
    for (const index of sorted) {
      ops.push({ op: "list_remove", path: listPath, index });
    }
  }

  // 6. object_list appends in insertion order
  for (const [listKey, items] of draft.appendedItems) {
    const listPath = parsePathKey(listKey);
    if (isProtectedPath(listPath, nodeIndex)) continue;
    for (const item of items) {
      ops.push({ op: "list_append", path: listPath, value: { ...item } });
    }
  }

  return ops;
}

export function changesRequireRestart(section: ConfigSection, changes: readonly ConfigPatchOperation[]): boolean {
  const index = indexSectionNodes(section);
  for (const change of changes) {
    for (let len = 1; len <= change.path.length; len += 1) {
      const node = index.get(pathKey(change.path.slice(0, len)));
      if (node?.restart_required) return true;
    }
  }
  return false;
}
