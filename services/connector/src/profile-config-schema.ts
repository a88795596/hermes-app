import { createHash } from 'node:crypto';
import type {
  ConfigItemSchema,
  ConfigNode,
  ConfigNodeKind,
  ConfigPathSegment,
  ConfigSecretState,
  ConfigSection,
  ProfileConfigDocument,
} from '@hermes-mobile/protocol';
import { load } from 'js-yaml';
import { isAlias, isMap, isPair, isScalar, isSeq, parseDocument, type Document } from 'yaml';
import { object, type JsonObject } from './gateway.js';

export const ENV_REF_PATTERN = /^\$\{(?:env:)?[A-Za-z_][A-Za-z0-9_]*\}$/u;

const DELEGATED_MODEL_FIELDS = new Set(['provider', 'default', 'base_url', 'api_key']);
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const NON_SECRET_SCHEMA_TYPES = new Set([
  'boolean', 'bool', 'integer', 'int', 'number', 'float', 'object', 'dict', 'map', 'object_list',
]);
const BOOLEAN_PREDICATE_PREFIX = /^(?:redact|mask|hide|has|require|enable|disable|use|verify|check)[_-]/iu;
const NON_SECRET_LIMIT_PREFIX = /^(?:max|min|total|default|context|input|output|prompt|completion|redact|mask|hide|has|require|enable|disable|use|verify|check)[_-]/iu;
const SENSITIVE_KEY_PATTERN = /(?:^|[_-])(?:api[_-]?key|apikey|api[_-]?keys|token|auth[_-]?token|access[_-]?token|refresh[_-]?token|bot[_-]?token|bearer[_-]?token|session[_-]?token|secret|client[_-]?secret|signing[_-]?secret|webhook[_-]?secret|app[_-]?secret|shared[_-]?secret|password|passwd|passphrase|private[_-]?key|access[_-]?key|secret[_-]?key|signing[_-]?key|encryption[_-]?key|master[_-]?key|auth[_-]?key|ssh[_-]?key|cookie|cookies|authorization|credential|credentials|bearer|jwt)$/iu;
const SECRET_COLLECTION_KEY_PATTERN = /(?:^|[_-])(?:api[_-]?keys|apikeys|secrets|tokens|auth[_-]?tokens|access[_-]?tokens|bot[_-]?tokens|passwords|passwds|private[_-]?keys|access[_-]?keys|secret[_-]?keys|signing[_-]?keys|encryption[_-]?keys|credentials|credential|cookies)$/iu;
const SENSITIVE_HEADER_PATTERN = /^(?:authorization|proxy-authorization|cookie|set-cookie|x-[a-z0-9_-]*(?:key|token|secret|auth|password|passwd|signature|credential)[a-z0-9_-]*|[a-z0-9_-]*(?:api[-_]?key|token|secret|auth|password|passwd|credential)[a-z0-9_-]*)$/iu;
const URL_SCHEME_PATTERN = /^[a-z][a-z0-9+.-]*:\/\//iu;
const SENSITIVE_QUERY_PARAM = /^(?:api[-_]?key|key|token|access[-_]?token|auth[-_]?token|refresh[-_]?token|id[-_]?token|secret|client[-_]?secret|password|passwd|pwd|auth|authorization|bearer|signature|sig|credential|private[-_]?key|session[-_]?token)$/iu;
const SENSITIVE_HASH_PARAM = /(?:api[-_]?key|access[-_]?token|auth[-_]?token|token|secret|password|passwd)=([^&\s]+)/iu;
const DYNAMIC_MAP_KEY_NAMES = new Set(['platforms', 'quick_commands', 'plugins', 'headers', 'extra_headers', 'env']);

function isStringMapKey(key: string): boolean {
  return /^(?:.*[_-])?headers$/iu.test(key) || /^(?:.*[_-])?env$/iu.test(key);
}

function isSecretCollectionKey(key: string): boolean {
  return !NON_SECRET_LIMIT_PREFIX.test(key) && SECRET_COLLECTION_KEY_PATTERN.test(key);
}

const CONFIG_NODE_KINDS = new Set<ConfigNodeKind>([
  'boolean', 'integer', 'number', 'string', 'enum', 'secret', 'string_list', 'object', 'map', 'object_list',
]);

interface SchemaItemDef {
  kind: Exclude<ConfigNodeKind, 'object_list'>;
  fields?: Map<string, SchemaNode>;
  options?: string[];
}

interface SchemaNode {
  key: string;
  kind: ConfigNodeKind;
  title?: string;
  description?: string;
  defaultValue?: unknown;
  options?: string[];
  min?: number;
  max?: number;
  secret?: boolean;
  restartRequired?: boolean;
  category?: string;
  children?: Map<string, SchemaNode>;
  itemSchema?: SchemaItemDef;
  rawMeta?: JsonObject;
}

export function configPathKey(path: readonly ConfigPathSegment[]): string {
  return JSON.stringify(path);
}

export function isDelegatedConfigPath(path: readonly ConfigPathSegment[]): 'models' | 'mcp' | undefined {
  if (path.length === 0) return undefined;
  const [root, second] = path;
  if (root === 'auxiliary') return 'models';
  if (root === 'mcp_servers') return 'mcp';
  if (root === 'model' && typeof second === 'string' && DELEGATED_MODEL_FIELDS.has(second)) return 'models';
  return undefined;
}

export function isInternalConfigPath(path: readonly ConfigPathSegment[]): boolean {
  return path.some((segment) => typeof segment === 'string' && segment.startsWith('_'));
}

export function isSensitiveConfigKey(path: readonly ConfigPathSegment[], schemaMeta?: JsonObject): boolean {
  if (schemaMeta) {
    if (
      schemaMeta.secret === true
      || schemaMeta.sensitive === true
      || schemaMeta.is_password === true
      || schemaMeta.password === true
      || schemaMeta.format === 'password'
      || schemaMeta.type === 'secret'
      || schemaMeta.type === 'password'
      || schemaMeta.kind === 'secret'
    ) {
      return true;
    }
    const rawType = typeof schemaMeta.kind === 'string'
      ? schemaMeta.kind
      : typeof schemaMeta.type === 'string'
        ? schemaMeta.type
        : undefined;
    if (rawType && NON_SECRET_SCHEMA_TYPES.has(rawType.toLowerCase())) {
      return false;
    }
  }
  if (path.length === 0) return false;
  const leaf = path[path.length - 1];
  if (typeof leaf !== 'string') return false;
  const parent = path.length >= 2 ? path[path.length - 2] : undefined;
  if (typeof parent === 'string' && /^(?:.*[_-])?headers$/iu.test(parent)) {
    return SENSITIVE_HEADER_PATTERN.test(leaf);
  }
  for (let index = 0; index < path.length - 1; index++) {
    const ancestor = path[index];
    if (typeof ancestor === 'string' && isSecretCollectionKey(ancestor)) {
      return true;
    }
  }
  if (BOOLEAN_PREDICATE_PREFIX.test(leaf)) return false;
  return SENSITIVE_KEY_PATTERN.test(leaf);
}

export function isCredentialedUrl(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed || ENV_REF_PATTERN.test(trimmed) || !URL_SCHEME_PATTERN.test(trimmed)) return false;
  const parsed = URL.parse(trimmed);
  if (!parsed) return false;
  if (parsed.username || parsed.password) return true;
  for (const [paramKey, paramValue] of parsed.searchParams.entries()) {
    const cleanValue = paramValue.trim();
    if (!cleanValue || ENV_REF_PATTERN.test(cleanValue)) continue;
    if (SENSITIVE_QUERY_PARAM.test(paramKey)) return true;
  }
  if (parsed.hash) {
    const match = SENSITIVE_HASH_PARAM.exec(parsed.hash);
    if (match?.[1] && !ENV_REF_PATTERN.test(match[1])) return true;
  }
  return false;
}

export function computeConfigRevision(rawYaml: string): string {
  return createHash('sha256').update(rawYaml, 'utf8').digest('hex');
}

function collectAnchorMergePaths(node: unknown, path: ConfigPathSegment[], result: Set<string>): void {
  if (!node) return;
  if (isAlias(node)) {
    result.add(configPathKey(path));
    return;
  }
  if (isMap(node)) {
    for (const item of node.items) {
      if (!isPair(item)) continue;
      if (isScalar(item.key) && item.key.value === '<<') {
        result.add(configPathKey(path));
        continue;
      }
      if (isScalar(item.key) && item.key.value != null) {
        collectAnchorMergePaths(item.value, [...path, String(item.key.value)], result);
      }
    }
    return;
  }
  if (isSeq(node)) {
    for (let index = 0; index < node.items.length; index++) {
      collectAnchorMergePaths(node.items[index], [...path, index], result);
    }
  }
}

export function findAnchorMergePathsFromDocument(doc: Document): Set<string> {
  const paths = new Set<string>();
  collectAnchorMergePaths(doc.contents, [], paths);
  return paths;
}

export function findAnchorMergePaths(rawYaml: string): Set<string> {
  if (!rawYaml.trim()) return new Set<string>();
  const doc = parseDocument(rawYaml, { merge: false });
  return findAnchorMergePathsFromDocument(doc);
}

export function isAnchorProtectedPath(
  path: readonly ConfigPathSegment[],
  anchorMergePaths: ReadonlySet<string>,
): boolean {
  if (anchorMergePaths.size === 0) return false;
  if (anchorMergePaths.has('[]')) return true;
  for (let len = 1; len <= path.length; len++) {
    if (anchorMergePaths.has(configPathKey(path.slice(0, len)))) return true;
  }
  return false;
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== typeof b || a == null || b == null) return false;
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    return a.every((item, index) => deepEqual(item, b[index]));
  }
  const objA = object(a);
  const objB = object(b);
  if (!objA || !objB) return false;
  const keysA = Object.keys(objA);
  const keysB = Object.keys(objB);
  if (keysA.length !== keysB.length) return false;
  return keysA.every((key) => Object.hasOwn(objB, key) && deepEqual(objA[key], objB[key]));
}

function lookupPath(root: JsonObject | undefined, path: readonly ConfigPathSegment[]): { found: boolean; value: unknown } {
  let cursor: unknown = root;
  for (const segment of path) {
    if (typeof segment === 'number') {
      if (!Array.isArray(cursor) || segment < 0 || segment >= cursor.length) return { found: false, value: undefined };
      cursor = cursor[segment];
    } else {
      const map = object(cursor);
      if (!map || !Object.hasOwn(map, segment)) return { found: false, value: undefined };
      cursor = map[segment];
    }
  }
  return { found: true, value: cursor };
}

function isFieldDescriptor(raw: JsonObject): boolean {
  return (
    typeof raw.type === 'string'
    || typeof raw.kind === 'string'
    || Array.isArray(raw.enum)
    || Array.isArray(raw.options)
    || Array.isArray(raw.choices)
    || raw.secret === true
    || raw.sensitive === true
    || raw.is_password === true
    || raw.format === 'password'
    || Object.hasOwn(raw, 'default')
    || Object.hasOwn(raw, 'default_value')
    || typeof raw.min === 'number'
    || typeof raw.max === 'number'
    || typeof raw.minimum === 'number'
    || typeof raw.maximum === 'number'
    || object(raw.items) !== undefined
    || object(raw.item_schema) !== undefined
  );
}

function extractOptions(meta: JsonObject): string[] | undefined {
  const raw = Array.isArray(meta.enum)
    ? meta.enum
    : Array.isArray(meta.options)
      ? meta.options
      : Array.isArray(meta.choices)
        ? meta.choices
        : undefined;
  if (!raw || raw.length === 0) return undefined;
  return raw.map((item) => String(item));
}

function extractNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function descriptorToSchemaNode(key: string, meta: JsonObject): SchemaNode {
  const explicitSecret = meta.secret === true
    || meta.sensitive === true
    || meta.is_password === true
    || meta.password === true
    || meta.format === 'password'
    || meta.type === 'secret'
    || meta.type === 'password'
    || meta.kind === 'secret';

  const rawKind = typeof meta.kind === 'string' ? meta.kind.toLowerCase() : undefined;
  const rawType = typeof meta.type === 'string' ? meta.type.toLowerCase() : undefined;
  const options = extractOptions(meta);
  const propertiesObj = object(meta.properties) ?? (object(meta.fields) && !Array.isArray(meta.fields) ? object(meta.fields) : undefined);
  const fieldsArr = Array.isArray(meta.fields) ? meta.fields : undefined;
  const itemsObj = object(meta.items) ?? object(meta.item_schema);
  const additionalProps = meta.additionalProperties;

  let kind: ConfigNodeKind = 'string';
  let children: Map<string, SchemaNode> | undefined;
  let itemSchema: SchemaItemDef | undefined;

  if (explicitSecret) {
    kind = 'secret';
  } else if (rawKind && CONFIG_NODE_KINDS.has(rawKind as ConfigNodeKind)) {
    kind = rawKind as ConfigNodeKind;
  } else if (rawType === 'boolean' || rawType === 'bool') {
    kind = 'boolean';
  } else if (rawType === 'integer' || rawType === 'int') {
    kind = 'integer';
  } else if (rawType === 'number' || rawType === 'float') {
    kind = 'number';
  } else if (rawType === 'array' || rawType === 'list' || rawType === 'string_list') {
    const itemsType = typeof itemsObj?.type === 'string' ? itemsObj.type.toLowerCase() : undefined;
    const itemProps = itemsObj ? (object(itemsObj.properties) ?? object(itemsObj.fields)) : undefined;
    const itemFieldsArr = itemsObj && Array.isArray(itemsObj.fields) ? itemsObj.fields : undefined;
    if (itemsType === 'object' || itemProps || itemFieldsArr) {
      kind = 'object_list';
      const fieldMap = new Map<string, SchemaNode>();
      if (itemProps) {
        for (const [childKey, childRaw] of Object.entries(itemProps)) {
          const childMeta = object(childRaw);
          if (childMeta && !FORBIDDEN_KEYS.has(childKey) && !childKey.startsWith('_')) {
            fieldMap.set(childKey, descriptorToSchemaNode(childKey, childMeta));
          }
        }
      } else if (itemFieldsArr) {
        for (const rawField of itemFieldsArr) {
          const fieldMeta = object(rawField);
          const fieldKey = typeof fieldMeta?.key === 'string'
            ? fieldMeta.key
            : typeof fieldMeta?.name === 'string'
              ? fieldMeta.name
              : undefined;
          if (fieldMeta && fieldKey && !FORBIDDEN_KEYS.has(fieldKey) && !fieldKey.startsWith('_')) {
            fieldMap.set(fieldKey, descriptorToSchemaNode(fieldKey, fieldMeta));
          }
        }
      }
      itemSchema = { kind: 'object', ...(fieldMap.size > 0 ? { fields: fieldMap } : {}) };
    } else {
      kind = 'string_list';
      const itemOptions = itemsObj ? extractOptions(itemsObj) : undefined;
      if (itemOptions) itemSchema = { kind: 'string', options: itemOptions };
    }
  } else if (rawType === 'map' || rawType === 'dict') {
    kind = 'map';
  } else if (rawType === 'object' || propertiesObj || fieldsArr) {
    if (propertiesObj || fieldsArr) {
      kind = additionalProps && !propertiesObj && !fieldsArr ? 'map' : 'object';
    } else if (additionalProps) {
      kind = 'map';
    } else {
      kind = DYNAMIC_MAP_KEY_NAMES.has(key) ? 'map' : 'object';
    }
  } else if (options) {
    kind = 'enum';
  } else if (rawType === 'string' || rawType === 'str' || rawType === 'text' || rawType === 'path') {
    kind = 'string';
  } else if (typeof meta.default === 'boolean' || typeof meta.default_value === 'boolean') {
    kind = 'boolean';
  } else if (typeof meta.default === 'number' || typeof meta.default_value === 'number') {
    const num = (typeof meta.default === 'number' ? meta.default : meta.default_value) as number;
    kind = Number.isInteger(num) ? 'integer' : 'number';
  } else if (Array.isArray(meta.default) || Array.isArray(meta.default_value)) {
    kind = 'string_list';
  }

  if (propertiesObj) {
    children = new Map<string, SchemaNode>();
    for (const [childKey, childRaw] of Object.entries(propertiesObj)) {
      const childMeta = object(childRaw);
      if (childMeta && !FORBIDDEN_KEYS.has(childKey) && !childKey.startsWith('_')) {
        children.set(childKey, descriptorToSchemaNode(childKey, childMeta));
      }
    }
  } else if (fieldsArr) {
    children = new Map<string, SchemaNode>();
    for (const rawField of fieldsArr) {
      const fieldMeta = object(rawField);
      const fieldKey = typeof fieldMeta?.key === 'string'
        ? fieldMeta.key
        : typeof fieldMeta?.name === 'string'
          ? fieldMeta.name
          : undefined;
      if (fieldMeta && fieldKey && !FORBIDDEN_KEYS.has(fieldKey) && !fieldKey.startsWith('_')) {
        children.set(fieldKey, descriptorToSchemaNode(fieldKey, fieldMeta));
      }
    }
  }

  if (kind === 'map' && !itemSchema) {
    const valMeta = object(additionalProps) ?? itemsObj ?? object(meta.value_schema);
    if (valMeta) {
      const valNode = descriptorToSchemaNode('*', valMeta);
      const valKind = valNode.kind === 'object_list' ? 'object' : valNode.kind;
      itemSchema = {
        kind: valKind,
        ...(valNode.children ? { fields: valNode.children } : {}),
        ...(valNode.options ? { options: valNode.options } : {}),
      };
    } else if (isStringMapKey(key)) {
      itemSchema = { kind: 'string' };
    }
  }

  const listOptions = kind === 'string_list' ? (options ?? (itemsObj ? extractOptions(itemsObj) : undefined)) : options;

  return {
    key,
    kind,
    ...(typeof meta.title === 'string' && meta.title.trim() ? { title: meta.title.trim() }
      : typeof meta.label === 'string' && meta.label.trim() ? { title: meta.label.trim() } : {}),
    ...(typeof meta.description === 'string' && meta.description.trim() ? { description: meta.description.trim() }
      : typeof meta.help === 'string' && meta.help.trim() ? { description: meta.help.trim() } : {}),
    ...(Object.hasOwn(meta, 'default') ? { defaultValue: meta.default }
      : Object.hasOwn(meta, 'default_value') ? { defaultValue: meta.default_value } : {}),
    ...(listOptions ? { options: listOptions } : {}),
    ...(extractNumber(meta.min ?? meta.minimum) !== undefined ? { min: extractNumber(meta.min ?? meta.minimum) } : {}),
    ...(extractNumber(meta.max ?? meta.maximum) !== undefined ? { max: extractNumber(meta.max ?? meta.maximum) } : {}),
    ...(explicitSecret ? { secret: true } : {}),
    ...(meta.restart_required === true || meta.requires_restart === true ? { restartRequired: true } : {}),
    ...(typeof meta.category === 'string' && meta.category.trim() ? { category: meta.category.trim() } : {}),
    ...(children && children.size > 0 ? { children } : {}),
    ...(itemSchema ? { itemSchema } : {}),
    rawMeta: meta,
  };
}

function mergeSchemaNode(existing: SchemaNode, incoming: SchemaNode): SchemaNode {
  const mergedChildren = existing.children || incoming.children ? new Map(existing.children) : undefined;
  if (mergedChildren && incoming.children) {
    for (const [childKey, childNode] of incoming.children) {
      const prev = mergedChildren.get(childKey);
      mergedChildren.set(childKey, prev ? mergeSchemaNode(prev, childNode) : childNode);
    }
  }
  return {
    ...existing,
    ...incoming,
    kind: existing.kind === 'map' && incoming.kind === 'object' ? 'map' : incoming.kind,
    ...(mergedChildren ? { children: mergedChildren } : {}),
    ...(incoming.itemSchema ?? existing.itemSchema ? { itemSchema: incoming.itemSchema ?? existing.itemSchema } : {}),
  };
}

function insertSchemaByPath(root: Map<string, SchemaNode>, segments: string[], leafNode: SchemaNode): void {
  if (segments.length === 0 || segments.some((seg) => !seg || FORBIDDEN_KEYS.has(seg) || seg.startsWith('_'))) return;
  let map = root;
  for (let index = 0; index < segments.length - 1; index++) {
    const seg = segments[index];
    let container = map.get(seg);
    if (!container) {
      container = {
        key: seg,
        kind: DYNAMIC_MAP_KEY_NAMES.has(seg.toLowerCase()) ? 'map' : 'object',
        ...(isStringMapKey(seg) ? { itemSchema: { kind: 'string' } } : {}),
        children: new Map<string, SchemaNode>(),
      };
      map.set(seg, container);
    } else if (!container.children) {
      container.children = new Map<string, SchemaNode>();
      if (container.kind !== 'map') container.kind = 'object';
    }
    map = container.children!;
  }
  const leafKey = segments[segments.length - 1];
  const normalized: SchemaNode = { ...leafNode, key: leafKey };
  const prev = map.get(leafKey);
  map.set(leafKey, prev ? mergeSchemaNode(prev, normalized) : normalized);
}

function parseFieldPathSegments(rawPath: unknown, sectionId?: string): string[] {
  if (Array.isArray(rawPath)) {
    return rawPath.filter((seg): seg is string => typeof seg === 'string' && seg.length > 0);
  }
  if (typeof rawPath === 'string' && rawPath.trim()) {
    const parts = rawPath.trim().split('.').filter(Boolean);
    if (sectionId && parts.length === 1 && parts[0] !== sectionId) {
      return [sectionId, parts[0]];
    }
    return parts;
  }
  return [];
}

function parseUpstreamSchema(payload: unknown): { nodes: Map<string, SchemaNode>; sectionTitles: Map<string, string> } | undefined {
  const rootObj = object(payload);
  if (!rootObj) return undefined;

  const nodes = new Map<string, SchemaNode>();
  const sectionTitles = new Map<string, string>();

  const unwrapped = object(rootObj.schema) ?? rootObj;

  if (Array.isArray(unwrapped.sections)) {
    for (const rawSection of unwrapped.sections) {
      const sec = object(rawSection);
      const secId = typeof sec?.id === 'string' ? sec.id.trim() : typeof sec?.key === 'string' ? sec.key.trim() : undefined;
      if (!sec || !secId || FORBIDDEN_KEYS.has(secId) || secId.startsWith('_')) continue;
      if (typeof sec.title === 'string' && sec.title.trim()) sectionTitles.set(secId, sec.title.trim());
      if (Array.isArray(sec.fields)) {
        for (const rawField of sec.fields) {
          const field = object(rawField);
          if (!field) continue;
          const segments = parseFieldPathSegments(field.path ?? field.key ?? field.name, secId);
          if (segments.length > 0) insertSchemaByPath(nodes, segments, descriptorToSchemaNode(segments[segments.length - 1], field));
        }
      } else {
        const propMap = object(sec.properties) ?? object(sec.fields);
        if (propMap) {
          for (const [childKey, rawChild] of Object.entries(propMap)) {
            const child = object(rawChild);
            if (!child) continue;
            const segments = parseFieldPathSegments(child.path ?? childKey, secId);
            if (segments.length > 0) insertSchemaByPath(nodes, segments, descriptorToSchemaNode(segments[segments.length - 1], child));
          }
        }
      }
    }
    return nodes.size > 0 ? { nodes, sectionTitles } : undefined;
  }

  const sectionsObj = object(unwrapped.sections);
  if (sectionsObj) {
    for (const [secId, rawSection] of Object.entries(sectionsObj)) {
      const sec = object(rawSection);
      if (!sec || FORBIDDEN_KEYS.has(secId) || secId.startsWith('_')) continue;
      if (typeof sec.title === 'string' && sec.title.trim()) sectionTitles.set(secId, sec.title.trim());
      const propMap = object(sec.properties) ?? object(sec.fields);
      if (propMap) {
        for (const [childKey, rawChild] of Object.entries(propMap)) {
          const child = object(rawChild);
          if (!child) continue;
          const segments = parseFieldPathSegments(child.path ?? childKey, secId);
          if (segments.length > 0) insertSchemaByPath(nodes, segments, descriptorToSchemaNode(segments[segments.length - 1], child));
        }
      } else if (Array.isArray(sec.fields)) {
        for (const rawField of sec.fields) {
          const field = object(rawField);
          if (!field) continue;
          const segments = parseFieldPathSegments(field.path ?? field.key ?? field.name, secId);
          if (segments.length > 0) insertSchemaByPath(nodes, segments, descriptorToSchemaNode(segments[segments.length - 1], field));
        }
      } else if (isFieldDescriptor(sec)) {
        insertSchemaByPath(nodes, [secId], descriptorToSchemaNode(secId, sec));
      }
    }
    return nodes.size > 0 ? { nodes, sectionTitles } : undefined;
  }

  const propertiesObj = object(unwrapped.properties);
  if (propertiesObj) {
    for (const [key, rawChild] of Object.entries(propertiesObj)) {
      const child = object(rawChild);
      if (!child || FORBIDDEN_KEYS.has(key) || key.startsWith('_')) continue;
      const node = descriptorToSchemaNode(key, child);
      if (node.title) sectionTitles.set(key, node.title);
      insertSchemaByPath(nodes, [key], node);
    }
    return nodes.size > 0 ? { nodes, sectionTitles } : undefined;
  }

  if (Array.isArray(unwrapped.fields)) {
    for (const rawField of unwrapped.fields) {
      const field = object(rawField);
      if (!field) continue;
      const segments = parseFieldPathSegments(field.path ?? field.key ?? field.name);
      if (segments.length > 0) insertSchemaByPath(nodes, segments, descriptorToSchemaNode(segments[segments.length - 1], field));
    }
    return nodes.size > 0 ? { nodes, sectionTitles } : undefined;
  }

  const flatSource = object(unwrapped.fields) ?? unwrapped;
  for (const [rawKey, rawValue] of Object.entries(flatSource)) {
    const meta = object(rawValue);
    if (!meta || FORBIDDEN_KEYS.has(rawKey) || rawKey.startsWith('_')) continue;
    if (rawKey.includes('.')) {
      const segments = rawKey.split('.').filter(Boolean);
      insertSchemaByPath(nodes, segments, descriptorToSchemaNode(segments[segments.length - 1], meta));
    } else if (isFieldDescriptor(meta) || object(meta.properties) || object(meta.fields) || Array.isArray(meta.fields)) {
      const node = descriptorToSchemaNode(rawKey, meta);
      if (node.title) sectionTitles.set(rawKey, node.title);
      insertSchemaByPath(nodes, [rawKey], node);
    } else {
      // Nested section map without `properties` wrapper (e.g. `{ terminal: { timeout: { type: "integer" } } }`).
      for (const [childKey, rawChild] of Object.entries(meta)) {
        const childMeta = object(rawChild);
        if (!childMeta || FORBIDDEN_KEYS.has(childKey) || childKey.startsWith('_')) continue;
        insertSchemaByPath(nodes, [rawKey, childKey], descriptorToSchemaNode(childKey, childMeta));
      }
    }
  }

  return nodes.size > 0 ? { nodes, sectionTitles } : undefined;
}

function createFallbackSchema(): Map<string, SchemaNode> {
  const flat: Record<string, JsonObject> = {
    'agent.max_turns': { type: 'integer', min: 1, max: 500, default: 60 },
    'agent.reasoning_effort': { type: 'string', enum: ['none', 'minimal', 'low', 'medium', 'high', 'xhigh'] },
    'agent.system_prompt': { type: 'string' },
    'agent.max_tokens': { type: 'integer', min: 1 },
    'agent.temperature': { type: 'number', min: 0, max: 2 },
    'agent.tool_use_enforcement': { type: 'string', enum: ['auto', 'required', 'none'] },

    'model.provider': { type: 'string' },
    'model.default': { type: 'string' },
    'model.base_url': { type: 'string' },
    'model.api_key': { type: 'secret', secret: true },
    'model.api_mode': { type: 'string', enum: ['auto', 'chat_completions', 'responses'] },
    'model.max_tokens': { type: 'integer', min: 1 },
    'model.temperature': { type: 'number', min: 0, max: 2 },

    'fallback_model.provider': { type: 'string' },
    'fallback_model.model': { type: 'string' },
    'fallback_model.base_url': { type: 'string' },
    'fallback_model.api_key': { type: 'secret', secret: true },

    'terminal.backend': { type: 'string', enum: ['local', 'docker', 'modal', 'daytona', 'ssh', 'singularity'], default: 'local' },
    'terminal.timeout': { type: 'integer', min: 1, max: 3600, default: 180 },
    'terminal.cwd': { type: 'string' },
    'terminal.docker_image': { type: 'string' },
    'terminal.container_cpu': { type: 'number', min: 0.1 },
    'terminal.container_memory': { type: 'integer', min: 128 },
    'terminal.container_disk': { type: 'integer', min: 128 },
    'terminal.container_persistent': { type: 'boolean', default: true },
    'terminal.lifetime_seconds': { type: 'integer', min: 10 },
    'terminal.ssh_host': { type: 'string' },
    'terminal.ssh_user': { type: 'string' },
    'terminal.ssh_port': { type: 'integer', min: 1, max: 65535, default: 22 },
    'terminal.ssh_key': { type: 'secret', secret: true },

    'approvals.mode': { type: 'string', enum: ['manual', 'smart', 'auto', 'deny'], default: 'manual' },
    'approvals.timeout': { type: 'integer', min: 5, max: 3600 },
    'approvals.allowlist': { type: 'string_list' },
    'approvals.denylist': { type: 'string_list' },

    'security.redact_secrets': { type: 'boolean', default: true },
    'security.allowed_paths': { type: 'string_list' },
    'security.blocked_commands': { type: 'string_list' },

    'memory.memory_enabled': { type: 'boolean', default: true },
    'memory.user_profile_enabled': { type: 'boolean', default: true },
    'memory.memory_char_limit': { type: 'integer', min: 100 },
    'memory.user_char_limit': { type: 'integer', min: 100 },

    'compression.enabled': { type: 'boolean', default: true },
    'compression.threshold': { type: 'number', min: 0.1, max: 1, default: 0.85 },
    'compression.summary_model': { type: 'string' },
    'compression.summary_provider': { type: 'string' },

    'skills.external_dirs': { type: 'string_list' },
    'skills.creation_nudge_interval': { type: 'integer', min: 0 },
    'skills.disabled': { type: 'string_list' },

    'display.compact': { type: 'boolean', default: false },
    'display.personality': { type: 'string' },
    'display.streaming': { type: 'boolean', default: true },
    'display.skin': { type: 'string' },
    'display.tool_progress': { type: 'string', enum: ['all', 'new', 'condensed', 'off'] },
    'display.show_reasoning': { type: 'boolean', default: true },

    'logging.level': { type: 'string', enum: ['DEBUG', 'INFO', 'WARNING', 'ERROR'], default: 'INFO' },
    'logging.max_size_mb': { type: 'integer', min: 1 },
    'logging.backup_count': { type: 'integer', min: 0 },

    'database.journal_mode': { type: 'string', enum: ['wal', 'delete', 'truncate', 'persist', 'memory', 'off'], default: 'wal' },
    'database.busy_timeout_ms': { type: 'integer', min: 0 },

    platforms: { type: 'map' },
    quick_commands: { type: 'map' },
    plugins: { type: 'map' },
  };
  return parseUpstreamSchema(flat)!.nodes;
}

function inferKindFromValue(path: readonly ConfigPathSegment[], value: unknown): ConfigNodeKind {
  if (typeof value === 'boolean') return 'boolean';
  if (typeof value === 'number') return Number.isInteger(value) ? 'integer' : 'number';
  if (typeof value === 'string') {
    if (isSensitiveConfigKey(path) || isCredentialedUrl(value)) return 'secret';
    return 'string';
  }
  if (Array.isArray(value)) {
    if (value.length > 0 && value.every((item) => object(item) !== undefined)) return 'object_list';
    if (isSensitiveConfigKey(path) || value.some((item) => typeof item === 'string' && isCredentialedUrl(item))) {
      return 'secret';
    }
    return 'string_list';
  }
  const map = object(value);
  if (map) {
    const leaf = path[path.length - 1];
    if (typeof leaf === 'string' && DYNAMIC_MAP_KEY_NAMES.has(leaf.toLowerCase())) return 'map';
    const entries = Object.entries(map);
    if (
      entries.length > 0
      && entries.every(([k, v]) => object(v) !== undefined && (/[./]/u.test(k) || /^\d+$/u.test(k)))
    ) {
      return 'map';
    }
    return 'object';
  }
  if (isSensitiveConfigKey(path)) return 'secret';
  return 'string';
}

function sanitizeDefaultValue(path: readonly ConfigPathSegment[], value: unknown, kind: ConfigNodeKind): unknown {
  if (value === undefined || value === null) return undefined;
  if (kind === 'secret') {
    return typeof value === 'string' && ENV_REF_PATTERN.test(value) ? value : undefined;
  }
  if (typeof value === 'string') {
    return isCredentialedUrl(value) ? undefined : value;
  }
  if (Array.isArray(value)) {
    if (kind === 'object_list') return undefined;
    if (value.some((item) => typeof item === 'string' && isCredentialedUrl(item))) return undefined;
    return value.map((item) => String(item));
  }
  if (object(value)) return undefined;
  if (typeof value === 'boolean' || typeof value === 'number') return value;
  return undefined;
}

function schemaNodeToItemField(node: SchemaNode): Omit<ConfigNode, 'path' | 'explicit' | 'customized' | 'value' | 'secret_state' | 'env_ref'> {
  return {
    key: node.key,
    kind: node.kind,
    ...(node.defaultValue !== undefined ? { default_value: sanitizeDefaultValue([node.key], node.defaultValue, node.kind) } : {}),
    ...(node.options ? { options: node.options } : {}),
    ...(node.min !== undefined ? { min: node.min } : {}),
    ...(node.max !== undefined ? { max: node.max } : {}),
    ...(node.description ? { description: node.description } : {}),
    ...(node.title ? { title: node.title } : {}),
    ...(node.restartRequired ? { restart_required: true } : {}),
    source: 'schema',
    ...(node.itemSchema ? { item_schema: toProtocolItemSchema(node.itemSchema) } : {}),
  };
}

function toProtocolItemSchema(def: SchemaItemDef): ConfigItemSchema {
  return {
    kind: def.kind,
    ...(def.fields && def.fields.size > 0 ? { fields: [...def.fields.values()].map(schemaNodeToItemField) } : {}),
    ...(def.options ? { options: def.options } : {}),
  };
}

function inferObjectListItemSchema(items: readonly ConfigNode[][]): ConfigItemSchema {
  const seen = new Map<string, Omit<ConfigNode, 'path' | 'explicit' | 'customized' | 'value' | 'secret_state' | 'env_ref'>>();
  for (const row of items) {
    for (const field of row) {
      if (!seen.has(field.key)) {
        seen.set(field.key, {
          key: field.key,
          kind: field.kind,
          ...(field.options ? { options: field.options } : {}),
          ...(field.min !== undefined ? { min: field.min } : {}),
          ...(field.max !== undefined ? { max: field.max } : {}),
          ...(field.description ? { description: field.description } : {}),
          ...(field.title ? { title: field.title } : {}),
          source: field.source,
        });
      }
    }
  }
  return { kind: 'object', ...(seen.size > 0 ? { fields: [...seen.values()] } : {}) };
}

interface BuildContext {
  defaultsMap?: JsonObject;
  effectiveMap?: JsonObject;
  anchorMergePaths: ReadonlySet<string>;
}

function buildConfigNode(
  path: ConfigPathSegment[],
  key: string,
  schemaNode: SchemaNode | undefined,
  explicitFound: boolean,
  explicitValue: unknown,
  source: 'schema' | 'extra',
  ctx: BuildContext,
  inheritedSecret = false,
): ConfigNode {
  const delegated = isDelegatedConfigPath(path);
  const anchorReadonly = isAnchorProtectedPath(path, ctx.anchorMergePaths);

  const defaultLookup = ctx.defaultsMap ? lookupPath(ctx.defaultsMap, path) : { found: false, value: undefined };
  const effectiveLookup = !explicitFound && !defaultLookup.found && ctx.effectiveMap
    ? lookupPath(ctx.effectiveMap, path)
    : { found: false, value: undefined };
  const rawDefault = defaultLookup.found
    ? defaultLookup.value
    : schemaNode?.defaultValue !== undefined
      ? schemaNode.defaultValue
      : effectiveLookup.found
        ? effectiveLookup.value
        : undefined;

  let kind: ConfigNodeKind;
  if (schemaNode) {
    kind = schemaNode.kind;
  } else if (explicitFound) {
    kind = inferKindFromValue(path, explicitValue);
  } else if (rawDefault !== undefined) {
    kind = inferKindFromValue(path, rawDefault);
  } else {
    kind = (inheritedSecret || isSensitiveConfigKey(path)) ? 'secret' : 'string';
  }

  // Track inherited secret context BEFORE container coercion so `secret: true` ancestors
  // or secret-collection maps (`api_keys`, `secrets`, `tokens`, `credentials`) redact nested leaves.
  const childInheritedSecret = inheritedSecret
    || schemaNode?.secret === true
    || schemaNode?.kind === 'secret'
    || isSecretCollectionKey(key);

  // Upgrade to secret when key semantics, inherited secret context, or credentialed URL requires redaction.
  const isContainerValue = object(explicitValue) !== undefined
    || (Array.isArray(explicitValue) && explicitValue.length > 0 && explicitValue.every((item) => object(item) !== undefined));
  const isNonSecretPrimitive = typeof explicitValue === 'boolean' || typeof explicitValue === 'number';

  if (
    kind !== 'secret'
    && !isContainerValue
    && kind !== 'object'
    && kind !== 'map'
    && kind !== 'object_list'
  ) {
    if (
      (!isNonSecretPrimitive && (inheritedSecret || isSensitiveConfigKey(path, schemaNode?.rawMeta)))
      || (typeof explicitValue === 'string' && isCredentialedUrl(explicitValue))
      || (Array.isArray(explicitValue) && explicitValue.some((item) => typeof item === 'string' && isCredentialedUrl(item)))
    ) {
      kind = 'secret';
    }
  }

  // If schema says scalar/string but actual value in YAML is a map/object or object_list, align kind safely.
  if (explicitFound && object(explicitValue) && kind !== 'object' && kind !== 'map') {
    kind = DYNAMIC_MAP_KEY_NAMES.has(key.toLowerCase()) ? 'map' : 'object';
  }
  if (explicitFound && Array.isArray(explicitValue) && explicitValue.length > 0 && explicitValue.every((item) => object(item) !== undefined)) {
    kind = 'object_list';
  }

  const baseMeta = {
    path,
    key,
    kind,
    explicit: explicitFound,
    ...(schemaNode?.options ? { options: schemaNode.options } : {}),
    ...(schemaNode?.min !== undefined ? { min: schemaNode.min } : {}),
    ...(schemaNode?.max !== undefined ? { max: schemaNode.max } : {}),
    ...(schemaNode?.description ? { description: schemaNode.description } : {}),
    ...(schemaNode?.title ? { title: schemaNode.title } : {}),
    ...(schemaNode?.restartRequired ? { restart_required: true } : {}),
    ...(delegated ? { delegated } : {}),
    source,
    ...(anchorReadonly ? { anchor_readonly: true } : {}),
  };

  if (kind === 'secret') {
    let secretState: ConfigSecretState = 'unset';
    let envRef: string | undefined;
    if (explicitFound && explicitValue != null && explicitValue !== '') {
      if (typeof explicitValue === 'string' && ENV_REF_PATTERN.test(explicitValue)) {
        secretState = 'env_ref';
        envRef = explicitValue;
      } else {
        secretState = 'set';
      }
    }
    const safeDefault = sanitizeDefaultValue(path, rawDefault, 'secret');
    const customized = delegated
      ? false
      : secretState === 'set'
        ? true
        : secretState === 'env_ref'
          ? (safeDefault === undefined ? true : envRef !== safeDefault)
          : false;
    return {
      ...baseMeta,
      ...(safeDefault !== undefined ? { default_value: safeDefault } : {}),
      secret_state: secretState,
      ...(envRef ? { env_ref: envRef } : {}),
      customized,
    };
  }

  if (kind === 'object' || kind === 'map') {
    const rawObj = object(explicitValue);
    const defaultObj = object(rawDefault);
    const childKeys: string[] = [];
    const seen = new Set<string>();

    if (schemaNode?.children) {
      for (const childKey of schemaNode.children.keys()) {
        if (!seen.has(childKey) && !FORBIDDEN_KEYS.has(childKey) && !childKey.startsWith('_')) {
          seen.add(childKey);
          childKeys.push(childKey);
        }
      }
    }
    if (rawObj) {
      for (const childKey of Object.keys(rawObj)) {
        if (!seen.has(childKey) && !FORBIDDEN_KEYS.has(childKey) && !childKey.startsWith('_')) {
          seen.add(childKey);
          childKeys.push(childKey);
        }
      }
    }
    if (defaultObj && kind === 'object') {
      for (const childKey of Object.keys(defaultObj)) {
        if (!seen.has(childKey) && !FORBIDDEN_KEYS.has(childKey) && !childKey.startsWith('_')) {
          seen.add(childKey);
          childKeys.push(childKey);
        }
      }
    }

    const children: ConfigNode[] = [];
    for (const childKey of childKeys) {
      const childPath: ConfigPathSegment[] = [...path, childKey];
      if (isInternalConfigPath(childPath)) continue;
      const childSchema = schemaNode?.children?.get(childKey);
      const childExplicit = Boolean(rawObj && Object.hasOwn(rawObj, childKey));
      const childVal = childExplicit ? rawObj![childKey] : undefined;
      const childSource: 'schema' | 'extra' = childSchema ? 'schema' : (kind === 'map' && schemaNode ? 'schema' : 'extra');
      children.push(buildConfigNode(childPath, childKey, childSchema, childExplicit, childVal, childSource, ctx, childInheritedSecret));
    }

    const customized = delegated
      ? false
      : children.some((child) => child.customized)
        || (source === 'extra' && explicitFound && children.length === 0);

    const mapItemSchema = kind === 'map'
      ? schemaNode?.itemSchema
        ? toProtocolItemSchema(schemaNode.itemSchema)
        : isStringMapKey(key)
          ? { kind: 'string' as const }
          : undefined
      : undefined;

    return {
      ...baseMeta,
      customized,
      children,
      ...(mapItemSchema ? { item_schema: mapItemSchema } : {}),
    };
  }

  if (kind === 'object_list') {
    const rawList = Array.isArray(explicitValue) ? explicitValue : [];
    const items: ConfigNode[][] = [];
    const fieldSchemas = schemaNode?.itemSchema?.fields;

    for (let index = 0; index < rawList.length; index++) {
      const elementObj = object(rawList[index]);
      if (!elementObj) {
        items.push([]);
        continue;
      }
      const elemKeys: string[] = [];
      const seen = new Set<string>();
      if (fieldSchemas) {
        for (const fieldKey of fieldSchemas.keys()) {
          if (!seen.has(fieldKey) && !FORBIDDEN_KEYS.has(fieldKey) && !fieldKey.startsWith('_')) {
            seen.add(fieldKey);
            elemKeys.push(fieldKey);
          }
        }
      }
      for (const fieldKey of Object.keys(elementObj)) {
        if (!seen.has(fieldKey) && !FORBIDDEN_KEYS.has(fieldKey) && !fieldKey.startsWith('_')) {
          seen.add(fieldKey);
          elemKeys.push(fieldKey);
        }
      }
      const rowNodes: ConfigNode[] = [];
      for (const fieldKey of elemKeys) {
        const fieldPath: ConfigPathSegment[] = [...path, index, fieldKey];
        if (isInternalConfigPath(fieldPath)) continue;
        const fieldSchema = fieldSchemas?.get(fieldKey);
        const fieldExplicit = Object.hasOwn(elementObj, fieldKey);
        const fieldVal = fieldExplicit ? elementObj[fieldKey] : undefined;
        rowNodes.push(
          buildConfigNode(fieldPath, fieldKey, fieldSchema, fieldExplicit, fieldVal, fieldSchema ? 'schema' : 'extra', ctx, childInheritedSecret),
        );
      }
      items.push(rowNodes);
    }

    const hasSecretInList = items.some((row) => row.some((field) => field.kind === 'secret'));
    const customized = delegated
      ? false
      : !explicitFound
        ? false
        : hasSecretInList
          ? items.length > 0
          : Array.isArray(rawDefault)
            ? !deepEqual(rawList, rawDefault)
            : true;

    const itemSchema = schemaNode?.itemSchema
      ? toProtocolItemSchema(schemaNode.itemSchema)
      : inferObjectListItemSchema(items);

    return {
      ...baseMeta,
      customized,
      items,
      item_schema: itemSchema,
    };
  }

  // Leaf non-secret node: boolean, integer, number, string, enum, string_list
  let safeValue: unknown;
  let envRef: string | undefined;
  if (explicitFound && explicitValue !== undefined) {
    if (kind === 'string_list') {
      safeValue = Array.isArray(explicitValue) ? explicitValue.map((item) => String(item)) : [String(explicitValue)];
    } else {
      safeValue = explicitValue;
      if (typeof explicitValue === 'string' && ENV_REF_PATTERN.test(explicitValue)) {
        envRef = explicitValue;
      }
    }
  }

  const safeDefault = sanitizeDefaultValue(path, rawDefault, kind);
  const customized = delegated
    ? false
    : !explicitFound
      ? false
      : source === 'extra' || safeDefault === undefined
        ? true
        : !deepEqual(safeValue, safeDefault);

  return {
    ...baseMeta,
    ...(explicitFound ? { value: safeValue } : {}),
    ...(safeDefault !== undefined ? { default_value: safeDefault } : {}),
    ...(envRef ? { env_ref: envRef } : {}),
    customized,
  };
}

function countCustomizedLeaves(nodes: readonly ConfigNode[]): number {
  let count = 0;
  for (const node of nodes) {
    if (node.delegated) continue;
    if (node.kind === 'object' || node.kind === 'map') {
      if (node.children && node.children.length > 0) {
        count += countCustomizedLeaves(node.children);
      } else if (node.customized) {
        count += 1;
      }
    } else if (node.kind === 'object_list') {
      if (node.items && node.items.length > 0) {
        for (const itemFields of node.items) {
          const itemCount = countCustomizedLeaves(itemFields);
          count += itemCount > 0 ? itemCount : 1;
        }
      } else if (node.customized) {
        count += 1;
      }
    } else if (node.customized) {
      count += 1;
    }
  }
  return count;
}

function unwrapPayloadObject(payload: unknown, wrapperKey: string): JsonObject | undefined {
  const root = object(payload);
  if (!root) return undefined;
  const wrapped = object(root[wrapperKey]);
  return wrapped ?? root;
}

export function buildProfileConfigDocument(input: {
  rawYaml: string;
  schemaPayload?: unknown;
  defaultsPayload?: unknown;
  effectiveConfigPayload?: unknown;
  anchorMergePaths?: Set<string>;
}): ProfileConfigDocument {
  const revision = computeConfigRevision(input.rawYaml);
  const parsed = input.rawYaml.trim() ? load(input.rawYaml) : undefined;
  let rawConfig: JsonObject;
  if (parsed == null) {
    rawConfig = {};
  } else {
    const map = object(parsed);
    if (!map) throw new Error('Hermes 配置文件根节点必须为映射对象。');
    rawConfig = map;
  }

  const anchorMergePaths = input.anchorMergePaths ?? findAnchorMergePaths(input.rawYaml);
  const upstream = input.schemaPayload !== undefined ? parseUpstreamSchema(input.schemaPayload) : undefined;
  const schemaSource: 'hermes' | 'fallback' = upstream ? 'hermes' : 'fallback';
  const schemaMap = upstream ? upstream.nodes : createFallbackSchema();
  const sectionTitles = upstream ? upstream.sectionTitles : new Map<string, string>();

  const defaultsMap = unwrapPayloadObject(input.defaultsPayload, 'defaults');
  const effectiveMap = unwrapPayloadObject(input.effectiveConfigPayload, 'config');
  const ctx: BuildContext = { defaultsMap, effectiveMap, anchorMergePaths };

  const sections: ConfigSection[] = [];
  const handledTopKeys = new Set<string>(['auxiliary', 'mcp_servers']);
  let modelDelegatedNodes: ConfigNode[] = [];
  const scalarSectionNodes = new Map<string, ConfigNode[]>();

  for (const [topKey, schemaNode] of schemaMap) {
    if (FORBIDDEN_KEYS.has(topKey) || topKey.startsWith('_') || topKey === 'auxiliary' || topKey === 'mcp_servers') {
      continue;
    }
    handledTopKeys.add(topKey);
    const explicitFound = Object.hasOwn(rawConfig, topKey);
    const explicitVal = explicitFound ? rawConfig[topKey] : undefined;

    if (topKey === 'model') {
      const modelNode = buildConfigNode(['model'], 'model', schemaNode, explicitFound, explicitVal, 'schema', ctx);
      const children = modelNode.children ?? [];
      const delegatedNodes = children.filter((child) => child.delegated === 'models');
      const editableNodes = children.filter((child) => !child.delegated);
      modelDelegatedNodes = delegatedNodes;
      if (editableNodes.length > 0) {
        sections.push({
          id: 'model',
          ...(sectionTitles.get('model') ? { title: sectionTitles.get('model') } : {}),
          customized_count: countCustomizedLeaves(editableNodes),
          nodes: [...delegatedNodes, ...editableNodes],
        });
      }
      continue;
    }

    const built = buildConfigNode([topKey], topKey, schemaNode, explicitFound, explicitVal, 'schema', ctx);
    if (built.kind === 'object') {
      const nodes = built.children ?? [];
      sections.push({
        id: topKey,
        ...(sectionTitles.get(topKey) ? { title: sectionTitles.get(topKey) } : {}),
        customized_count: countCustomizedLeaves(nodes),
        nodes,
      });
    } else if (built.kind === 'map' || built.kind === 'object_list') {
      sections.push({
        id: topKey,
        ...(sectionTitles.get(topKey) ? { title: sectionTitles.get(topKey) } : {}),
        customized_count: countCustomizedLeaves([built]),
        nodes: [built],
      });
    } else {
      const bucket = schemaNode.category && !FORBIDDEN_KEYS.has(schemaNode.category) && !schemaNode.category.startsWith('_')
        ? schemaNode.category
        : 'general';
      const existing = scalarSectionNodes.get(bucket) ?? [];
      existing.push(built);
      scalarSectionNodes.set(bucket, existing);
    }
  }

  for (const [bucket, nodes] of scalarSectionNodes) {
    const existingSection = sections.find((sec) => sec.id === bucket);
    if (existingSection) {
      existingSection.nodes.push(...nodes);
      existingSection.customized_count = countCustomizedLeaves(existingSection.nodes);
    } else {
      sections.push({
        id: bucket,
        customized_count: countCustomizedLeaves(nodes),
        nodes,
      });
    }
  }

  // Handle `model` if present in rawConfig even when upstream schema omitted it.
  if (!handledTopKeys.has('model') && Object.hasOwn(rawConfig, 'model')) {
    handledTopKeys.add('model');
    const modelNode = buildConfigNode(['model'], 'model', undefined, true, rawConfig.model, 'extra', ctx);
    const children = modelNode.children ?? [];
    const delegatedNodes = children.filter((child) => child.delegated === 'models');
    const editableNodes = children.filter((child) => !child.delegated);
    modelDelegatedNodes = delegatedNodes;
    if (editableNodes.length > 0) {
      sections.push({
        id: 'model',
        customized_count: countCustomizedLeaves(editableNodes),
        nodes: [...delegatedNodes, ...editableNodes],
      });
    }
  }

  // Fixed delegated jump sections (`models` and `mcp`) for consistent UX and zero secret leakage.
  const hasModelSection = sections.some((sec) => sec.id === 'model');
  const auxiliaryNode: ConfigNode = {
    path: ['auxiliary'],
    key: 'auxiliary',
    kind: 'object',
    explicit: Object.hasOwn(rawConfig, 'auxiliary'),
    customized: false,
    delegated: 'models',
    source: schemaMap.has('auxiliary') ? 'schema' : 'extra',
    ...(isAnchorProtectedPath(['auxiliary'], anchorMergePaths) ? { anchor_readonly: true } : {}),
  };
  const modelsNodes: ConfigNode[] = [
    ...(hasModelSection ? [] : modelDelegatedNodes),
    auxiliaryNode,
  ];
  sections.push({
    id: 'models',
    delegated: 'models',
    customized_count: 0,
    nodes: modelsNodes,
  });

  const mcpServersNode: ConfigNode = {
    path: ['mcp_servers'],
    key: 'mcp_servers',
    kind: 'map',
    explicit: Object.hasOwn(rawConfig, 'mcp_servers'),
    customized: false,
    delegated: 'mcp',
    source: schemaMap.has('mcp_servers') ? 'schema' : 'extra',
    ...(isAnchorProtectedPath(['mcp_servers'], anchorMergePaths) ? { anchor_readonly: true } : {}),
  };
  sections.push({
    id: 'mcp',
    delegated: 'mcp',
    customized_count: 0,
    nodes: [mcpServersNode],
  });

  // Collect unknown/custom top-level keys from `config.yaml` into `extra`.
  const extraNodes: ConfigNode[] = [];
  for (const [topKey, topValue] of Object.entries(rawConfig)) {
    if (handledTopKeys.has(topKey) || FORBIDDEN_KEYS.has(topKey) || topKey.startsWith('_')) continue;
    handledTopKeys.add(topKey);
    extraNodes.push(buildConfigNode([topKey], topKey, undefined, true, topValue, 'extra', ctx));
  }

  // In fallback mode, also surface non-explicit keys discovered from `/api/config` if not already covered.
  if (schemaSource === 'fallback' && effectiveMap) {
    for (const [topKey] of Object.entries(effectiveMap)) {
      if (handledTopKeys.has(topKey) || FORBIDDEN_KEYS.has(topKey) || topKey.startsWith('_') || topKey === 'model') continue;
      handledTopKeys.add(topKey);
      extraNodes.push(buildConfigNode([topKey], topKey, undefined, false, undefined, 'extra', ctx));
    }
  }

  if (extraNodes.length > 0) {
    sections.push({
      id: 'extra',
      customized_count: countCustomizedLeaves(extraNodes),
      nodes: extraNodes,
    });
  }

  return {
    revision,
    schema_source: schemaSource,
    sections,
  };
}
