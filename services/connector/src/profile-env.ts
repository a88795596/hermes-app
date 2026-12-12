import type { ProfileEnvEntry, ProfileEnvList } from '@hermes-mobile/protocol';
import { load } from 'js-yaml';
import { object } from './gateway.js';

const ENV_KEY_PATTERN = /^[A-Z_][A-Z0-9_]{0,127}$/u;
const PROVIDER_KEY_PATTERN = /^[A-Z][A-Z0-9_]{0,127}$/u;
const ENV_REF_GLOBAL_PATTERN = /\$\{(?:env:)?([A-Za-z_][A-Za-z0-9_]*)\}/gu;

const BLOCKED_ENV_PREFIXES = [
  'HERMES_DASHBOARD_',
  'HERMES_API_KEY',
  'HERMES_WEBAPP_',
  'HERMES_MOBILE_',
  'CONNECTOR_',
  'BFF_',
  'HERMES_PROFILE',
  'HERMES_CONFIG_',
  'LD_',
  'DYLD_',
  'PYTHON',
  'NODE_',
  'SSH_',
  'GIT_SSH',
] as const;

const BLOCKED_ENV_EXACT = new Set([
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'PWD',
  'OLDPWD',
  'TMPDIR',
  'TEMP',
  'TMP',
  'HERMES_HOME',
  'VIRTUAL_ENV',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'REQUESTS_CA_BUNDLE',
  'CURL_CA_BUNDLE',
]);

const COMMON_ENV_CATEGORIES = new Set([
  'telegram',
  'discord',
  'slack',
  'whatsapp',
  'signal',
  'matrix',
  'feishu',
  'lark',
  'wecom',
  'dingtalk',
  'email',
  'platform',
  'platforms',
  'messaging',
  'gateway',
  'tools',
  'tool',
  'search',
  'web',
  'browser',
  'voice',
  'tts',
  'stt',
  'audio',
  'vision',
  'image',
  'memory',
  'database',
  'storage',
  'terminal',
  'sandbox',
  'mcp',
  'skills',
  'provider',
  'custom',
  'general',
  'other',
]);

export function isManagedProviderKey(key: string, raw: unknown): boolean {
  const row = object(raw);
  return Boolean(
    row
    && row.category === 'provider'
    && row.is_password === true
    && typeof row.provider === 'string'
    && row.provider.length > 0
    && PROVIDER_KEY_PATTERN.test(key),
  );
}

export function isBlockedEnvKey(key: string): boolean {
  const normalized = key.trim().toUpperCase();
  if (!normalized) return true;
  return BLOCKED_ENV_EXACT.has(normalized)
    || BLOCKED_ENV_PREFIXES.some((prefix) => normalized.startsWith(prefix));
}

function collectRefsFromString(text: string, refs: Set<string>): void {
  for (const match of text.matchAll(ENV_REF_GLOBAL_PATTERN)) {
    if (match[1]) refs.add(match[1]);
  }
}

function collectRefsFromValue(value: unknown, refs: Set<string>, depth = 0): void {
  if (depth > 24 || value == null) return;
  if (typeof value === 'string') {
    collectRefsFromString(value, refs);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectRefsFromValue(item, refs, depth + 1);
    return;
  }
  const map = object(value);
  if (map) {
    for (const entryValue of Object.values(map)) {
      collectRefsFromValue(entryValue, refs, depth + 1);
    }
  }
}

export function extractConfigEnvRefs(rawYaml: string): Set<string> {
  const refs = new Set<string>();
  if (!rawYaml.trim()) return refs;
  try {
    const parsed = load(rawYaml);
    collectRefsFromValue(parsed, refs);
  } catch {
    collectRefsFromString(rawYaml, refs);
  }
  return refs;
}

export function validateEnvKey(value: unknown, onInvalid: (message: string) => never): string {
  if (typeof value !== 'string') onInvalid('请输入有效的环境变量名称。');
  if (isBlockedEnvKey(value)) onInvalid('不能修改系统或主机保留的环境变量。');
  if (!ENV_KEY_PATTERN.test(value)) {
    onInvalid('环境变量名称须使用大写字母、数字或下划线，且不能以数字开头。');
  }
  return value;
}

export function validateEnvValue(value: unknown, onInvalid: (message: string) => never): string {
  if (
    typeof value !== 'string'
    || !value.trim()
    || /[\0\r\n]/u.test(value)
    || Buffer.byteLength(value, 'utf8') > 4096
    || Buffer.from(value).toString() !== value
  ) {
    onInvalid('环境变量值必须为非空单行文本，且不超过 4096 字节。');
  }
  return value;
}

export function buildProfileEnvList(envMap: unknown, rawYaml: string): ProfileEnvList {
  const refs = extractConfigEnvRefs(rawYaml);
  const rows = object(envMap) ?? {};
  const entries: ProfileEnvEntry[] = [];
  const seenKeys = new Set<string>();

  for (const [key, raw] of Object.entries(rows)) {
    seenKeys.add(key);
    if (!ENV_KEY_PATTERN.test(key) || isBlockedEnvKey(key) || isManagedProviderKey(key, raw)) continue;
    const row = object(raw);
    if (!row) continue;
    const configured = row.is_set === true;
    const referencedInConfig = refs.has(key);
    const category = typeof row.category === 'string' && row.category.trim()
      ? row.category.trim().toLowerCase()
      : 'custom';
    if (!configured && !referencedInConfig && !COMMON_ENV_CATEGORIES.has(category)) continue;
    const label = typeof row.label === 'string' && row.label.trim()
      ? row.label.trim()
      : typeof row.provider_label === 'string' && row.provider_label.trim()
        ? row.provider_label.trim()
        : undefined;
    entries.push({
      key,
      category,
      ...(label ? { label } : {}),
      configured,
      referenced_in_config: referencedInConfig,
    });
  }

  for (const key of refs) {
    if (seenKeys.has(key) || !ENV_KEY_PATTERN.test(key) || isBlockedEnvKey(key)) continue;
    entries.push({
      key,
      category: 'custom',
      configured: false,
      referenced_in_config: true,
    });
  }

  entries.sort((a, b) => a.key.localeCompare(b.key));
  return { entries };
}
