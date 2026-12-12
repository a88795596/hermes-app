import type {
  ConfigPatchOperation,
  ConfigPathSegment,
  ProfileConfigPatch,
} from '@hermes-mobile/protocol';
import {
  isAlias,
  isMap,
  isPair,
  isScalar,
  isSeq,
  parseDocument,
  type Document,
  type YAMLMap,
  type YAMLSeq,
} from 'yaml';
import { object } from './gateway.js';
import {
  configPathKey,
  findAnchorMergePaths,
  findAnchorMergePathsFromDocument,
  isAnchorProtectedPath,
  isDelegatedConfigPath,
  isInternalConfigPath,
} from './profile-config-schema.js';

export { findAnchorMergePaths };

const REVISION_PATTERN = /^[a-f0-9]{64}$/u;
const FORBIDDEN_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype', '<<']);
const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/u;
const MAX_CHANGES = 200;
const MAX_PATH_DEPTH = 12;
const MAX_LIST_INDEX = 10_000;
const MAX_PAYLOAD_BYTES = 512 * 1024;
const MAX_STRING_BYTES = 64 * 1024;
const MAX_SECRET_BYTES = 4096;

const STANDARD_CONFIG_ROOTS = new Set([
  'agent',
  'model',
  'fallback_model',
  'terminal',
  'approvals',
  'security',
  'deny',
  'memory',
  'compression',
  'skills',
  'display',
  'logging',
  'database',
  'platforms',
  'quick_commands',
  'plugins',
  'browser',
  'voice',
  'tts',
  'stt',
  'web',
  'search',
  'gateway',
  'cron',
  'session',
  'sessions',
  'tools',
  'toolsets',
  'ui',
  'notifications',
]);

function validatePath(rawPath: unknown, onInvalid: (message: string) => never): ConfigPathSegment[] {
  if (!Array.isArray(rawPath) || rawPath.length < 1 || rawPath.length > MAX_PATH_DEPTH) {
    onInvalid('配置路径无效。');
  }
  const path: ConfigPathSegment[] = [];
  for (let index = 0; index < rawPath.length; index++) {
    const segment = rawPath[index];
    if (typeof segment === 'string') {
      if (
        !segment
        || Buffer.byteLength(segment, 'utf8') > 256
        || CONTROL_CHAR_PATTERN.test(segment)
        || Buffer.from(segment).toString() !== segment
        || FORBIDDEN_OBJECT_KEYS.has(segment)
      ) {
        onInvalid('配置路径包含不允许的键名。');
      }
      path.push(segment);
    } else if (typeof segment === 'number') {
      if (index === 0 || !Number.isSafeInteger(segment) || segment < 0 || segment >= MAX_LIST_INDEX) {
        onInvalid('配置路径中的列表下标无效。');
      }
      path.push(segment);
    } else {
      onInvalid('配置路径包含无效段类型。');
    }
  }
  if (isInternalConfigPath(path)) {
    onInvalid('不能修改 Hermes 内部元数据配置。');
  }
  if (isDelegatedConfigPath(path) !== undefined || (path.length === 1 && path[0] === 'model')) {
    onInvalid('模型核心配置与 MCP 服务器请在对应专属页面中修改。');
  }
  return path;
}

function validateConfigValue(value: unknown, onInvalid: (message: string) => never, depth = 0): unknown {
  if (depth > MAX_PATH_DEPTH) onInvalid('配置值嵌套层级过深。');
  if (value === null || typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) onInvalid('配置数值无效。');
    return value;
  }
  if (typeof value === 'string') {
    if (value.includes('\0') || Buffer.byteLength(value, 'utf8') > MAX_STRING_BYTES || Buffer.from(value).toString() !== value) {
      onInvalid('配置文本值无效或超出长度限制。');
    }
    return value;
  }
  if (Array.isArray(value)) {
    if (value.length > MAX_CHANGES) onInvalid('配置列表项过多。');
    return value.map((item) => validateConfigValue(item, onInvalid, depth + 1));
  }
  const map = object(value);
  if (map) {
    const entries = Object.entries(map);
    if (entries.length > MAX_CHANGES) onInvalid('配置对象键数量过多。');
    const clean: Record<string, unknown> = {};
    for (const [key, entryValue] of entries) {
      if (
        !key
        || Buffer.byteLength(key, 'utf8') > 256
        || CONTROL_CHAR_PATTERN.test(key)
        || Buffer.from(key).toString() !== key
        || FORBIDDEN_OBJECT_KEYS.has(key)
        || key.startsWith('_')
      ) {
        onInvalid('配置对象包含不允许的键名。');
      }
      clean[key] = validateConfigValue(entryValue, onInvalid, depth + 1);
    }
    return clean;
  }
  onInvalid('配置值类型不受支持。');
}

function validateSecretValue(value: unknown, onInvalid: (message: string) => never): string {
  if (
    typeof value !== 'string'
    || !value.trim()
    || value.includes('\0')
    || Buffer.byteLength(value, 'utf8') > MAX_SECRET_BYTES
    || Buffer.from(value).toString() !== value
  ) {
    onInvalid('敏感配置值必须为非空文本，且不超过 4096 字节。');
  }
  return value;
}

function assertExactKeys(row: Record<string, unknown>, allowed: readonly string[], onInvalid: (message: string) => never): void {
  if (Object.keys(row).some((key) => !allowed.includes(key))) {
    onInvalid('配置变更包含不支持的字段。');
  }
}

export function validateConfigPatch(input: unknown, onInvalid: (message: string) => never): ProfileConfigPatch {
  const row = object(input);
  if (!row || Object.keys(row).some((key) => key !== 'revision' && key !== 'changes')) {
    onInvalid('配置保存请求格式无效。');
  }
  if (typeof row.revision !== 'string' || !REVISION_PATTERN.test(row.revision)) {
    onInvalid('配置版本号无效，请刷新后重试。');
  }
  if (!Array.isArray(row.changes) || row.changes.length < 1 || row.changes.length > MAX_CHANGES) {
    onInvalid('配置变更条数必须在 1 至 200 之间。');
  }
  let serializedSize = 0;
  try {
    serializedSize = Buffer.byteLength(JSON.stringify(row), 'utf8');
  } catch {
    onInvalid('配置变更内容无法序列化。');
  }
  if (serializedSize > MAX_PAYLOAD_BYTES) {
    onInvalid('单次配置保存内容超出大小限制。');
  }

  const changes: ConfigPatchOperation[] = [];
  const seenRemovals = new Set<string>();

  for (const rawChange of row.changes) {
    const item = object(rawChange);
    if (!item || typeof item.op !== 'string') onInvalid('配置变更项格式无效。');
    const path = validatePath(item.path, onInvalid);
    switch (item.op) {
      case 'set': {
        assertExactKeys(item, ['op', 'path', 'value'], onInvalid);
        if (!Object.hasOwn(item, 'value') || item.value === undefined) onInvalid('配置赋值缺少值。');
        const value = validateConfigValue(item.value, onInvalid);
        changes.push({ op: 'set', path, value });
        break;
      }
      case 'unset': {
        assertExactKeys(item, ['op', 'path'], onInvalid);
        if (typeof path[path.length - 1] === 'number') onInvalid('删除列表元素请使用 list_remove 操作。');
        changes.push({ op: 'unset', path });
        break;
      }
      case 'set_secret': {
        assertExactKeys(item, ['op', 'path', 'value'], onInvalid);
        const value = validateSecretValue(item.value, onInvalid);
        changes.push({ op: 'set_secret', path, value });
        break;
      }
      case 'clear_secret': {
        assertExactKeys(item, ['op', 'path'], onInvalid);
        if (typeof path[path.length - 1] === 'number') onInvalid('删除列表元素请使用 list_remove 操作。');
        changes.push({ op: 'clear_secret', path });
        break;
      }
      case 'list_append': {
        assertExactKeys(item, ['op', 'path', 'value'], onInvalid);
        const rawObj = object(item.value);
        if (!rawObj) onInvalid('列表追加项必须为对象。');
        const value = validateConfigValue(rawObj, onInvalid) as Record<string, unknown>;
        changes.push({ op: 'list_append', path, value });
        break;
      }
      case 'list_remove': {
        assertExactKeys(item, ['op', 'path', 'index'], onInvalid);
        if (typeof item.index !== 'number' || !Number.isSafeInteger(item.index) || item.index < 0 || item.index >= MAX_LIST_INDEX) {
          onInvalid('列表删除下标无效。');
        }
        const removalKey = `${configPathKey(path)}#${item.index}`;
        if (seenRemovals.has(removalKey)) onInvalid('配置变更包含重复的列表删除项。');
        seenRemovals.add(removalKey);
        changes.push({ op: 'list_remove', path, index: item.index });
        break;
      }
      default:
        onInvalid('配置变更包含不支持的操作类型。');
    }
  }

  return { revision: row.revision, changes };
}

function isPrefixOfPath(prefix: readonly ConfigPathSegment[], full: readonly ConfigPathSegment[]): boolean {
  if (prefix.length > full.length) return false;
  for (let i = 0; i < prefix.length; i++) {
    if (prefix[i] !== full[i]) return false;
  }
  return true;
}

export function hasAnchorMergeConflict(
  changes: readonly ConfigPatchOperation[],
  anchorPaths: ReadonlySet<string>,
): boolean {
  if (anchorPaths.size === 0) return false;
  const parsedAnchors = [...anchorPaths].map((entry) => JSON.parse(entry) as ConfigPathSegment[]);
  for (const change of changes) {
    const targetPath = change.op === 'list_remove' ? [...change.path, change.index] : change.path;
    if (isAnchorProtectedPath(targetPath, anchorPaths)) return true;
    if (change.op !== 'list_append') {
      if (parsedAnchors.some((anchorPath) => isPrefixOfPath(targetPath, anchorPath))) return true;
    }
  }
  return false;
}

function isEmptyOrCommentOnlyYaml(rawYaml: string): boolean {
  if (!rawYaml.trim()) return true;
  const doc = parseDocument(rawYaml, { merge: false });
  return doc.contents == null || (isScalar(doc.contents) && doc.contents.value == null);
}

export function shouldUseRawYamlWrite(changes: readonly ConfigPatchOperation[], rawYaml: string): boolean {
  if (isEmptyOrCommentOnlyYaml(rawYaml)) return true;
  for (const change of changes) {
    if (change.op !== 'set' && change.op !== 'set_secret') return true;
    if (change.path.some((segment) => typeof segment !== 'string')) return true;
    if (typeof change.path[0] === 'string' && !STANDARD_CONFIG_ROOTS.has(change.path[0])) return true;
  }
  return false;
}

export function buildPartialConfigMerge(changes: readonly ConfigPatchOperation[]): Record<string, unknown> {
  const root: Record<string, unknown> = {};
  for (const change of changes) {
    if (change.op !== 'set' && change.op !== 'set_secret') {
      throw new Error(`Unsupported operation for partial config merge: ${change.op}`);
    }
    let cursor = root;
    for (let index = 0; index < change.path.length - 1; index++) {
      const segment = change.path[index];
      if (typeof segment !== 'string' || FORBIDDEN_OBJECT_KEYS.has(segment)) {
        throw new Error('Invalid config path segment for partial merge');
      }
      const existingObj = object(Object.hasOwn(cursor, segment) ? cursor[segment] : undefined);
      if (existingObj) {
        cursor = existingObj;
      } else {
        const next: Record<string, unknown> = {};
        cursor[segment] = next;
        cursor = next;
      }
    }
    const leaf = change.path[change.path.length - 1];
    if (typeof leaf !== 'string' || FORBIDDEN_OBJECT_KEYS.has(leaf)) {
      throw new Error('Invalid config leaf segment for partial merge');
    }
    cursor[leaf] = change.value;
  }
  return root;
}

function findMapPairIndex(map: YAMLMap, key: string): number {
  return map.items.findIndex((item) => isPair(item) && isScalar(item.key) && item.key.value != null && String(item.key.value) === key);
}

function createMapNode(doc: Document): YAMLMap {
  return doc.createNode({}) as YAMLMap;
}

function createSeqNode(doc: Document): YAMLSeq {
  return doc.createNode([]) as YAMLSeq;
}

function copyScalarComments(from: unknown, to: unknown): void {
  if (!isScalar(from) || !isScalar(to)) return;
  if (from.comment != null) to.comment = from.comment;
  if (from.commentBefore != null) to.commentBefore = from.commentBefore;
}

function applyFieldOperation(
  doc: Document,
  root: YAMLMap,
  change: Extract<ConfigPatchOperation, { op: 'set' | 'unset' | 'set_secret' | 'clear_secret' }>,
  onInvalid: (message: string) => never,
): void {
  const removing = change.op === 'unset' || change.op === 'clear_secret';
  let cursor: unknown = root;
  const ancestors: { map: YAMLMap; key: string }[] = [];

  for (let index = 0; index < change.path.length - 1; index++) {
    const segment = change.path[index];
    if (typeof segment === 'string') {
      if (!isMap(cursor)) {
        if (removing) return;
        onInvalid('目标配置路径的父节点不是映射对象。');
      }
      const currentMap = cursor;
      const pairIndex = findMapPairIndex(currentMap, segment);
      if (pairIndex < 0) {
        if (removing) return;
        if (typeof change.path[index + 1] === 'number') {
          onInvalid('目标列表不存在。');
        }
        const childMap = createMapNode(doc);
        currentMap.items.push(doc.createPair(doc.createNode(segment), childMap));
        ancestors.push({ map: currentMap, key: segment });
        cursor = childMap;
      } else {
        const pair = currentMap.items[pairIndex];
        if (!isPair(pair)) onInvalid('配置节点结构无效。');
        if (pair.value == null || (isScalar(pair.value) && pair.value.value == null)) {
          if (removing) return;
          if (typeof change.path[index + 1] === 'number') {
            onInvalid('目标列表不存在。');
          }
          pair.value = createMapNode(doc);
        }
        ancestors.push({ map: currentMap, key: segment });
        cursor = pair.value;
      }
    } else {
      if (!isSeq(cursor)) {
        if (removing) return;
        onInvalid('目标路径不是列表类型。');
      }
      if (segment < 0 || segment >= cursor.items.length) {
        onInvalid('列表下标超出范围。');
      }
      // Do not prune empty maps across a sequence element boundary.
      ancestors.length = 0;
      cursor = cursor.items[segment];
    }
  }

  const leaf = change.path[change.path.length - 1];
  if (typeof leaf === 'number') {
    if (removing) onInvalid('删除列表元素请使用 list_remove 操作。');
    if (!isSeq(cursor)) onInvalid('目标路径不是列表类型。');
    if (leaf < 0 || leaf >= cursor.items.length) onInvalid('列表下标超出范围。');
    const prev = cursor.items[leaf];
    const nextNode = doc.createNode(change.value);
    copyScalarComments(prev, nextNode);
    cursor.items[leaf] = nextNode;
    return;
  }

  if (removing) {
    if (!isMap(cursor)) return;
    const pairIndex = findMapPairIndex(cursor, leaf);
    if (pairIndex < 0) return;
    cursor.items.splice(pairIndex, 1);

    let current: YAMLMap = cursor;
    while (ancestors.length > 0 && current.items.length === 0) {
      const parent = ancestors.pop()!;
      const parentPairIndex = findMapPairIndex(parent.map, parent.key);
      if (parentPairIndex >= 0) parent.map.items.splice(parentPairIndex, 1);
      current = parent.map;
    }
    return;
  }

  if (!isMap(cursor)) {
    onInvalid('目标父节点不是映射对象。');
  }
  const existingIndex = findMapPairIndex(cursor, leaf);
  const nextNode = doc.createNode(change.value);
  if (existingIndex >= 0) {
    const existingPair = cursor.items[existingIndex];
    if (isPair(existingPair)) {
      copyScalarComments(existingPair.value, nextNode);
      existingPair.value = nextNode;
      return;
    }
  }
  cursor.items.push(doc.createPair(doc.createNode(leaf), nextNode));
}

function applyListRemove(
  root: YAMLMap,
  change: Extract<ConfigPatchOperation, { op: 'list_remove' }>,
  onInvalid: (message: string) => never,
): void {
  let cursor: unknown = root;
  for (const segment of change.path) {
    if (typeof segment === 'string') {
      if (!isMap(cursor)) onInvalid('目标列表路径无效。');
      const pairIndex = findMapPairIndex(cursor, segment);
      if (pairIndex < 0) onInvalid('目标列表不存在。');
      const pair = cursor.items[pairIndex];
      if (!isPair(pair)) onInvalid('配置节点结构无效。');
      cursor = pair.value;
    } else {
      if (!isSeq(cursor) || segment < 0 || segment >= cursor.items.length) {
        onInvalid('列表下标超出范围。');
      }
      cursor = cursor.items[segment];
    }
  }
  if (!isSeq(cursor)) onInvalid('目标路径不是列表类型。');
  if (change.index < 0 || change.index >= cursor.items.length) {
    onInvalid('要删除的列表项不存在。');
  }
  cursor.items.splice(change.index, 1);
}

function applyListAppend(
  doc: Document,
  root: YAMLMap,
  change: Extract<ConfigPatchOperation, { op: 'list_append' }>,
  onInvalid: (message: string) => never,
): void {
  let cursor: unknown = root;
  for (let index = 0; index < change.path.length - 1; index++) {
    const segment = change.path[index];
    if (typeof segment === 'string') {
      if (!isMap(cursor)) onInvalid('目标列表父节点不是映射对象。');
      const pairIndex = findMapPairIndex(cursor, segment);
      if (pairIndex < 0) {
        if (typeof change.path[index + 1] === 'number') onInvalid('目标列表不存在。');
        const childMap = createMapNode(doc);
        cursor.items.push(doc.createPair(doc.createNode(segment), childMap));
        cursor = childMap;
      } else {
        const pair = cursor.items[pairIndex];
        if (!isPair(pair)) onInvalid('配置节点结构无效。');
        if (pair.value == null || (isScalar(pair.value) && pair.value.value == null)) {
          if (typeof change.path[index + 1] === 'number') onInvalid('目标列表不存在。');
          pair.value = createMapNode(doc);
        }
        cursor = pair.value;
      }
    } else {
      if (!isSeq(cursor) || segment < 0 || segment >= cursor.items.length) {
        onInvalid('列表下标超出范围。');
      }
      cursor = cursor.items[segment];
    }
  }

  const leaf = change.path[change.path.length - 1];
  let targetSeq: YAMLSeq;
  if (typeof leaf === 'string') {
    if (!isMap(cursor)) onInvalid('目标列表父节点不是映射对象。');
    const pairIndex = findMapPairIndex(cursor, leaf);
    if (pairIndex < 0) {
      targetSeq = createSeqNode(doc);
      cursor.items.push(doc.createPair(doc.createNode(leaf), targetSeq));
    } else {
      const pair = cursor.items[pairIndex];
      if (!isPair(pair)) onInvalid('配置节点结构无效。');
      if (pair.value == null || (isScalar(pair.value) && pair.value.value == null)) {
        targetSeq = createSeqNode(doc);
        pair.value = targetSeq;
      } else if (isSeq(pair.value)) {
        targetSeq = pair.value;
      } else {
        onInvalid('目标路径不是列表类型。');
      }
    }
  } else {
    if (!isSeq(cursor) || leaf < 0 || leaf >= cursor.items.length) onInvalid('目标列表不存在。');
    const nested = cursor.items[leaf];
    if (!isSeq(nested)) onInvalid('目标路径不是列表类型。');
    targetSeq = nested;
  }

  targetSeq.items.push(doc.createNode(change.value));
}

export function applyConfigPatchToYaml(
  rawYaml: string,
  changes: readonly ConfigPatchOperation[],
  onConflict: (message: string) => never,
  onInvalid: (message: string) => never,
): string {
  const doc: Document = parseDocument(rawYaml, { merge: false, keepSourceTokens: true });
  if (doc.errors.length > 0) {
    onInvalid('当前配置文件 YAML 格式存在语法错误，无法安全修改。');
  }

  if (doc.contents == null || (isScalar(doc.contents) && doc.contents.value == null)) {
    const headerParts: string[] = [];
    if (doc.commentBefore) headerParts.push(doc.commentBefore);
    if (doc.contents && isScalar(doc.contents) && doc.contents.commentBefore) {
      headerParts.push(doc.contents.commentBefore);
    }
    if (doc.comment) {
      headerParts.push(doc.comment);
      doc.comment = null;
    }
    doc.commentBefore = headerParts.length > 0 ? headerParts.join('\n') : null;
    doc.contents = createMapNode(doc);
  }

  if (!isMap(doc.contents) || isAlias(doc.contents)) {
    onInvalid('Hermes 配置文件根节点必须为映射对象。');
  }

  const anchorPaths = findAnchorMergePathsFromDocument(doc);
  if (hasAnchorMergeConflict(changes, anchorPaths)) {
    onConflict('该配置项依赖 YAML 锚点合并（<<），为避免破坏锚点定义，请在主机上编辑。');
  }

  const root = doc.contents;

  // Deterministic ordering:
  // 1. All field-level edits (set / set_secret / unset / clear_secret) against old indices
  const fieldChanges: Extract<ConfigPatchOperation, { op: 'set' | 'unset' | 'set_secret' | 'clear_secret' }>[] = [];
  const removeChanges: Extract<ConfigPatchOperation, { op: 'list_remove' }>[] = [];
  const appendChanges: Extract<ConfigPatchOperation, { op: 'list_append' }>[] = [];

  for (const change of changes) {
    if (change.op === 'list_remove') {
      removeChanges.push(change);
    } else if (change.op === 'list_append') {
      appendChanges.push(change);
    } else {
      fieldChanges.push(change);
    }
  }

  for (const change of fieldChanges) {
    applyFieldOperation(doc, root, change, onInvalid);
  }

  // 2. list_remove sorted by deeper path first, then descending index
  removeChanges.sort((a, b) => (b.path.length - a.path.length) || (b.index - a.index));
  for (const change of removeChanges) {
    applyListRemove(root, change, onInvalid);
  }

  // 3. list_append in submission order
  for (const change of appendChanges) {
    applyListAppend(doc, root, change, onInvalid);
  }

  const nextYaml = doc.toString();
  const verification = parseDocument(nextYaml, { merge: false });
  if (verification.errors.length > 0) {
    onInvalid('生成的 YAML 配置无效，已中止写入。');
  }
  return nextYaml;
}
