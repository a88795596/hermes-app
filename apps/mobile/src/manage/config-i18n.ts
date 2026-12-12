import type { ConfigNode, ConfigPathSegment, ConfigSection } from "@hermes-mobile/protocol";
import type { IconName } from "../ui/theme";

export type SectionTier = "common" | "delegated" | "advanced" | "extra";

export interface SectionDisplay {
  title: string;
  icon: IconName;
  tier: SectionTier;
  order: number;
}

export interface ConfigSearchHit {
  sectionId: string;
  sectionTitle: string;
  node: ConfigNode;
  breadcrumb: string[];
}

const TIER_ORDER: readonly SectionTier[] = ["common", "delegated", "advanced", "extra"];

const TIER_TITLES: Record<SectionTier, string> = {
  common: "常用配置",
  delegated: "专属管理",
  advanced: "凭据与进阶",
  extra: "其他配置",
};

const SECTION_META: Record<string, SectionDisplay> = {
  agent: { title: "智能体", icon: "reasoning", tier: "common", order: 10 },
  terminal: { title: "终端与沙箱", icon: "command", tier: "common", order: 20 },
  approvals: { title: "审批与安全", icon: "approval", tier: "common", order: 30 },
  security: { title: "安全策略", icon: "shield", tier: "common", order: 31 },
  deny: { title: "拒绝规则", icon: "shield", tier: "common", order: 32 },
  memory: { title: "记忆管理", icon: "book", tier: "common", order: 40 },
  compression: { title: "上下文压缩", icon: "layers", tier: "common", order: 41 },
  skills: { title: "技能引擎", icon: "skill", tier: "common", order: 50 },
  display: { title: "显示与交互", icon: "sparkles", tier: "common", order: 60 },
  models: { title: "模型与辅助模型", icon: "model", tier: "delegated", order: 10 },
  auxiliary: { title: "模型与辅助模型", icon: "model", tier: "delegated", order: 10 },
  mcp: { title: "MCP 服务器", icon: "mcp", tier: "delegated", order: 20 },
  mcp_servers: { title: "MCP 服务器", icon: "mcp", tier: "delegated", order: 20 },
  fallback_model: { title: "备用模型", icon: "model", tier: "advanced", order: 10 },
  model: { title: "模型扩展", icon: "model", tier: "advanced", order: 15 },
  logging: { title: "日志", icon: "logs", tier: "advanced", order: 20 },
  database: { title: "数据库", icon: "server", tier: "advanced", order: 30 },
  platforms: { title: "平台网关", icon: "topics", tier: "advanced", order: 40 },
  gateway: { title: "网关", icon: "link", tier: "advanced", order: 45 },
  quick_commands: { title: "快捷命令", icon: "command", tier: "advanced", order: 50 },
  hooks: { title: "钩子与自动化", icon: "process", tier: "advanced", order: 55 },
  browser: { title: "浏览器", icon: "link", tier: "advanced", order: 60 },
  voice: { title: "语音", icon: "microphone", tier: "advanced", order: 65 },
  tts: { title: "语音合成", icon: "microphone", tier: "advanced", order: 66 },
  stt: { title: "语音识别", icon: "microphone", tier: "advanced", order: 67 },
  plugins: { title: "插件", icon: "layers", tier: "advanced", order: 70 },
  cron: { title: "定时任务", icon: "schedule", tier: "advanced", order: 75 },
  web: { title: "联网与搜索", icon: "search", tier: "advanced", order: 80 },
  search: { title: "联网搜索", icon: "search", tier: "advanced", order: 81 },
  notifications: { title: "通知", icon: "bell", tier: "advanced", order: 85 },
  delegation: { title: "任务委派", icon: "process", tier: "advanced", order: 90 },
  subagents: { title: "子智能体", icon: "process", tier: "advanced", order: 91 },
  checkpoints: { title: "检查点", icon: "archive", tier: "advanced", order: 95 },
  snapshots: { title: "状态快照", icon: "archive", tier: "advanced", order: 96 },
  network: { title: "网络与代理", icon: "link", tier: "advanced", order: 100 },
  proxy: { title: "代理", icon: "link", tier: "advanced", order: 101 },
  toolsets: { title: "工具集", icon: "manage", tier: "advanced", order: 110 },
  tools: { title: "工具", icon: "manage", tier: "advanced", order: 111 },
  telemetry: { title: "遥测与统计", icon: "activity", tier: "advanced", order: 120 },
  metrics: { title: "统计指标", icon: "activity", tier: "advanced", order: 121 },
  extra: { title: "其他配置", icon: "more", tier: "extra", order: 999 },
};

const PATH_TITLES: Record<string, string> = {
  "agent.max_turns": "最大轮数",
  "agent.reasoning_effort": "思考强度",
  "agent.verbose": "详细输出",
  "agent.fast": "快速模式",
  "agent.personality": "人格设定",
  "agent.system_prompt": "系统提示词",
  "agent.max_tool_calls": "最大工具调用数",
  "agent.timeout": "运行超时（秒）",
  "agent.parallel_tools": "并行工具调用",
  "agent.temperature": "采样温度",
  "agent.max_tokens": "最大输出令牌数",
  "terminal.backend": "运行后端",
  "terminal.timeout": "命令超时（秒）",
  "terminal.cwd": "默认工作目录",
  "terminal.shell": "默认 Shell",
  "terminal.docker_image": "容器镜像",
  "terminal.container_cpu": "容器 CPU",
  "terminal.container_memory": "容器内存",
  "terminal.container_disk": "容器磁盘",
  "terminal.container_persistent": "持久容器",
  "terminal.network": "容器网络",
  "terminal.mount_cwd": "挂载工作目录",
  "approvals.mode": "审批模式",
  "approvals.timeout": "审批超时（秒）",
  "approvals.allowlist": "允许命令列表",
  "approvals.denylist": "禁止命令列表",
  "memory.enabled": "启用记忆",
  "memory.max_entries": "最大记忆条数",
  "memory.approval_required": "写入需审批",
  "compression.enabled": "启用上下文压缩",
  "compression.threshold": "触发阈值",
  "compression.target_ratio": "目标压缩比",
  "compression.keep_recent": "保留最近轮数",
  "skills.external_dirs": "外部技能目录",
  "skills.creation_nudge_interval": "技能沉淀提醒间隔",
  "skills.disabled": "已停用技能",
  "display.compact": "紧凑模式",
  "display.show_thinking": "显示思考过程",
  "display.show_tool_output": "显示工具输出",
  "display.show_usage": "显示用量统计",
  "display.tool_progress": "工具进度样式",
  "display.footer": "消息页脚",
  "logging.level": "日志级别",
  "logging.file": "日志文件路径",
  "logging.max_bytes": "单文件上限",
  "logging.backup_count": "保留文件数",
  "database.journal_mode": "日志模式",
  "database.path": "数据库路径",
  "database.busy_timeout": "忙等待超时（毫秒）",
  "database.wal_autocheckpoint": "WAL 自动检查点",
  "database.synchronous": "同步模式",
  "model.api_mode": "接口模式",
  "fallback_model.provider": "备用服务商",
  "fallback_model.model": "备用模型 ID",
  "fallback_model.base_url": "备用接口地址",
  "fallback_model.api_key": "备用 API 密钥",
};

const KEY_TITLES: Record<string, string> = {
  max_turns: "最大轮数",
  reasoning_effort: "思考强度",
  verbose: "详细输出",
  fast: "快速模式",
  personality: "人格设定",
  system_prompt: "系统提示词",
  max_tool_calls: "最大工具调用数",
  parallel_tools: "并行工具调用",
  stream: "流式输出",
  streaming: "流式显示",
  temperature: "采样温度",
  max_tokens: "最大输出令牌数",
  top_p: "核采样 Top-P",
  context_length: "上下文长度",
  auto_approve: "自动审批",
  working_directory: "工作目录",
  cwd: "工作目录",
  backend: "运行后端",
  timeout: "超时时间",
  shell: "默认 Shell",
  docker_image: "容器镜像",
  image: "镜像",
  container_cpu: "容器 CPU",
  container_memory: "容器内存",
  container_disk: "容器磁盘",
  container_persistent: "持久容器",
  persistent: "持久化",
  docker_network: "容器网络",
  network: "网络",
  mount_cwd: "挂载工作目录",
  mounts: "挂载卷",
  volumes: "挂载卷",
  env: "环境变量",
  ssh_host: "SSH 主机",
  ssh_user: "SSH 用户",
  ssh_port: "SSH 端口",
  ssh_key: "SSH 密钥",
  modal_app: "Modal 应用",
  daytona_target: "Daytona 目标",
  max_output_bytes: "最大输出字节数",
  max_output: "最大输出",
  mode: "模式",
  policy: "策略",
  allowlist: "允许列表",
  allowed_commands: "允许命令",
  denylist: "禁止列表",
  denied_commands: "禁止命令",
  patterns: "匹配规则",
  dangerous_commands: "危险命令",
  require_confirmation: "需要确认",
  auto_deny: "超时自动拒绝",
  sandbox: "启用沙箱",
  redact_secrets: "凭据脱敏",
  allowed_paths: "允许路径",
  denied_paths: "禁止路径",
  allowed_hosts: "允许主机",
  denied_hosts: "禁止主机",
  enabled: "启用",
  disabled: "已停用",
  provider: "服务商",
  model: "模型",
  default: "默认项",
  api_mode: "接口模式",
  base_url: "接口地址",
  api_key: "API 密钥",
  max_retries: "最大重试次数",
  retries: "重试次数",
  extra_headers: "附加请求头",
  extra_body: "附加请求体",
  headers: "请求头",
  max_entries: "最大条目数",
  max_chars: "字符上限",
  char_limit: "字符上限",
  auto_save: "自动保存",
  approval_required: "需要审批",
  threshold: "触发阈值",
  target_ratio: "目标压缩比",
  keep_recent: "保留最近轮数",
  summary_max_tokens: "摘要最大令牌数",
  strategy: "策略",
  external_dirs: "外部技能目录",
  dirs: "目录列表",
  directories: "目录列表",
  creation_nudge_interval: "沉淀提醒间隔",
  auto_load: "自动加载",
  hub_url: "技能中心地址",
  max_active: "最大启用数",
  compact: "紧凑模式",
  theme: "主题",
  skin: "皮肤",
  show_thinking: "显示思考过程",
  show_tool_output: "显示工具输出",
  show_usage: "显示用量统计",
  show_cost: "显示费用",
  tool_progress: "工具进度样式",
  footer: "消息页脚",
  timestamps: "显示时间戳",
  markdown: "Markdown 渲染",
  color: "彩色输出",
  language: "语言",
  verbosity: "详细程度",
  level: "级别",
  file: "文件路径",
  dir: "目录",
  directory: "目录",
  max_bytes: "单文件上限",
  max_size: "最大体积",
  backup_count: "保留文件数",
  max_files: "最大文件数",
  format: "格式",
  json: "JSON 格式",
  console: "控制台输出",
  rotate: "日志轮转",
  journal_mode: "日志模式",
  path: "路径",
  busy_timeout: "忙等待超时",
  wal_autocheckpoint: "WAL 检查点",
  synchronous: "同步模式",
  cache_size: "缓存大小",
  pool_size: "连接池大小",
  backup_enabled: "自动备份",
  bot_token: "机器人令牌",
  token: "访问令牌",
  app_token: "应用令牌",
  signing_secret: "签名密钥",
  webhook_secret: "Webhook 密钥",
  webhook_url: "Webhook 地址",
  allowed_users: "允许的用户",
  allowed_channels: "允许的频道",
  allowed_chats: "允许的群聊",
  default_channel: "默认频道",
  home_channel: "默认投递频道",
  host: "主机地址",
  port: "端口",
  prefix: "命令前缀",
  proxy: "代理地址",
  type: "类型",
  command: "命令",
  prompt: "提示词",
  description: "说明",
  args: "参数",
  name: "名称",
  id: "标识",
  title: "标题",
  url: "地址",
  endpoint: "端点",
  method: "请求方式",
  event: "触发事件",
  events: "事件列表",
  schedule: "执行计划",
  cron: "Cron 表达式",
  interval: "间隔",
  delay: "延迟",
  secret: "密钥",
  password: "密码",
  username: "用户名",
  email: "邮箱",
  region: "区域",
  project: "项目",
  project_id: "项目 ID",
  org: "组织",
  organization: "组织",
  debug: "调试模式",
  strict: "严格模式",
  readonly: "只读模式",
  read_only: "只读模式",
  headless: "无头模式",
  auto_update: "自动更新",
  concurrency: "并发数",
  limit: "上限",
  rate_limit: "速率限制",
  telegram: "Telegram",
  discord: "Discord",
  slack: "Slack",
  whatsapp: "WhatsApp",
  feishu: "飞书",
  lark: "Lark",
  wechat: "微信",
  dingtalk: "钉钉",
};

const OPTION_LABELS: Record<string, string> = {
  manual: "手动确认",
  smart: "智能审批",
  auto: "自动",
  deny: "一律拒绝",
  ask: "每次询问",
  yolo: "免审批",
  strict: "严格模式",
  off: "关闭",
  none: "关闭",
  minimal: "最低",
  low: "低",
  medium: "中",
  high: "高",
  xhigh: "很高",
  max: "最高",
  ultra: "极限",
  local: "本机",
  docker: "Docker 容器",
  modal: "Modal 云端",
  daytona: "Daytona 沙箱",
  ssh: "SSH 远程",
  podman: "Podman 容器",
  singularity: "Singularity",
  e2b: "E2B 沙箱",
  wal: "WAL",
  WAL: "WAL",
  delete: "DELETE",
  DELETE: "DELETE",
  truncate: "TRUNCATE",
  TRUNCATE: "TRUNCATE",
  persist: "PERSIST",
  PERSIST: "PERSIST",
  memory: "内存",
  MEMORY: "内存",
  OFF: "关闭",
  NORMAL: "标准",
  FULL: "完整",
  EXTRA: "严格",
  DEBUG: "调试",
  INFO: "信息",
  WARNING: "警告",
  ERROR: "错误",
  CRITICAL: "严重错误",
  always: "总是",
  never: "从不",
  normal: "标准",
  full: "完整",
  compact: "紧凑",
  verbose: "详细",
  silent: "静默",
  quiet: "安静",
  default: "默认",
  responses: "Responses API",
  chat_completions: "Chat Completions",
};

const PATH_OPTION_LABELS: Record<string, Record<string, string>> = {
  "approvals.mode": {
    auto: "自动批准",
    manual: "手动确认",
    smart: "智能审批",
    deny: "一律拒绝",
    off: "关闭",
    yolo: "免审批",
  },
};

const ENV_CATEGORY_LABELS: Record<string, string> = {
  referenced: "配置已引用",
  custom: "自定义",
  user: "自定义",
  other: "自定义",
  builtin: "工具与平台",
  tools: "工具与平台",
  tool: "工具与平台",
  platform: "工具与平台",
  platforms: "工具与平台",
  messaging: "工具与平台",
  telegram: "工具与平台",
  discord: "工具与平台",
  slack: "工具与平台",
  whatsapp: "工具与平台",
  feishu: "工具与平台",
  lark: "工具与平台",
  search: "工具与平台",
  voice: "工具与平台",
  tts: "工具与平台",
  stt: "工具与平台",
  memory: "工具与平台",
  browser: "工具与平台",
  gateway: "工具与平台",
  mcp: "工具与平台",
  provider: "工具与平台",
};

const IDENTIFIER_SEGMENT = /^[A-Za-z_][A-Za-z0-9_-]*$/u;

export function humanizeKey(key: string): string {
  const trimmed = key.trim();
  if (!trimmed) return key;
  if (trimmed.startsWith("/") || /^\d+$/u.test(trimmed) || (trimmed.includes(".") && !trimmed.includes("_"))) {
    return trimmed;
  }
  return trimmed
    .split(/[_-]+/u)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

export function sectionDisplay(section: ConfigSection): SectionDisplay {
  if (section.delegated === "models") return SECTION_META.models;
  if (section.delegated === "mcp") return SECTION_META.mcp;
  if (Object.hasOwn(SECTION_META, section.id)) return SECTION_META[section.id];
  return {
    title: section.title?.trim() || humanizeKey(section.id),
    icon: "settings",
    tier: "advanced",
    order: 500,
  };
}

export function fieldTitle(node: Pick<ConfigNode, "key" | "path" | "title">): string {
  if (node.path.every((segment): segment is string => typeof segment === "string")) {
    const joined = node.path.join(".");
    if (Object.hasOwn(PATH_TITLES, joined)) return PATH_TITLES[joined];
  }
  if (Object.hasOwn(KEY_TITLES, node.key)) return KEY_TITLES[node.key];
  if (node.title?.trim()) return node.title.trim();
  return humanizeKey(node.key);
}

export function optionLabel(node: Pick<ConfigNode, "key" | "path">, value: string): string {
  if (node.path.every((segment): segment is string => typeof segment === "string")) {
    const joined = node.path.join(".");
    const scoped = Object.hasOwn(PATH_OPTION_LABELS, joined) ? PATH_OPTION_LABELS[joined] : undefined;
    if (scoped && Object.hasOwn(scoped, value)) return scoped[value];
  }
  if (Object.hasOwn(OPTION_LABELS, value)) return OPTION_LABELS[value];
  return value;
}

export function envCategoryLabel(category: string): string {
  const normalized = category.trim().toLowerCase();
  if (!normalized) return "自定义";
  if (Object.hasOwn(ENV_CATEGORY_LABELS, normalized)) return ENV_CATEGORY_LABELS[normalized];
  return "工具与平台";
}

export function formatConfigPath(path: readonly ConfigPathSegment[]): string {
  let out = "";
  for (let index = 0; index < path.length; index += 1) {
    const segment = path[index];
    if (typeof segment === "number") {
      out += `[${segment}]`;
    } else if (IDENTIFIER_SEGMENT.test(segment)) {
      out += index === 0 ? segment : `.${segment}`;
    } else {
      out += index === 0 ? JSON.stringify(segment) : `[${JSON.stringify(segment)}]`;
    }
  }
  return out;
}

export function formatDefaultValue(node: ConfigNode): string | undefined {
  const value = node.default_value;
  if (value === undefined) return undefined;
  if (value === null) return "空";
  if (typeof value === "boolean") return value ? "开启" : "关闭";
  if (typeof value === "number") return String(value);
  if (typeof value === "string") {
    if (value === "") return undefined;
    return node.kind === "enum" ? optionLabel(node, value) : value;
  }
  if (Array.isArray(value)) {
    if (value.length === 0) return "空列表";
    if (value.every((item) => typeof item === "string" || typeof item === "number")) {
      return value.map(String).join("、");
    }
    return `${value.length} 项`;
  }
  if (typeof value === "object") {
    const keys = Object.keys(value);
    return keys.length === 0 ? "空对象" : `${keys.length} 项`;
  }
  return String(value);
}

export function sectionIsCustomized(section: ConfigSection): boolean {
  return section.customized_count > 0 || section.nodes.some((node) => node.customized);
}

export function groupSectionsByTier(
  sections: readonly ConfigSection[],
  onlyCustomized: boolean,
): { tier: SectionTier; title: string; sections: ConfigSection[] }[] {
  const buckets = new Map<SectionTier, { section: ConfigSection; order: number; index: number }[]>();
  for (const tier of TIER_ORDER) buckets.set(tier, []);

  sections.forEach((section, index) => {
    if (onlyCustomized && (section.delegated || !sectionIsCustomized(section))) return;
    const display = sectionDisplay(section);
    buckets.get(display.tier)!.push({ section, order: display.order, index });
  });

  const result: { tier: SectionTier; title: string; sections: ConfigSection[] }[] = [];
  for (const tier of TIER_ORDER) {
    const items = buckets.get(tier)!;
    if (items.length === 0) continue;
    items.sort((a, b) => a.order - b.order || a.index - b.index);
    result.push({
      tier,
      title: TIER_TITLES[tier],
      sections: items.map((item) => item.section),
    });
  }
  return result;
}

function nodeSearchValues(node: ConfigNode): string[] {
  const parts: string[] = [
    fieldTitle(node),
    node.key,
    formatConfigPath(node.path),
    node.path.map(String).join("."),
  ];
  if (node.title) parts.push(node.title);
  if (node.options?.length) {
    for (const option of node.options) {
      parts.push(option, optionLabel(node, option));
    }
  }
  if (node.kind !== "secret") {
    if (typeof node.value === "string" || typeof node.value === "number") parts.push(String(node.value));
    if (typeof node.default_value === "string" || typeof node.default_value === "number") parts.push(String(node.default_value));
  }
  return parts;
}

export function searchConfigNodes(
  sections: readonly ConfigSection[],
  query: string,
  onlyCustomized: boolean,
): ConfigSearchHit[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [];
  const hits: ConfigSearchHit[] = [];

  for (const section of sections) {
    if (section.delegated) continue;
    if (onlyCustomized && !sectionIsCustomized(section)) continue;
    const display = sectionDisplay(section);
    const sectionMatches = display.title.toLowerCase().includes(needle) || section.id.toLowerCase().includes(needle);

    const walk = (nodes: readonly ConfigNode[], breadcrumb: string[]) => {
      for (const node of nodes) {
        if (node.delegated) continue;
        if (onlyCustomized && !node.customized) continue;

        const ownTerms = nodeSearchValues(node);
        const ownMatch = ownTerms.some((term) => term.toLowerCase().includes(needle));
        const isContainer = node.kind === "object" || node.kind === "map" || node.kind === "object_list";
        const hasChildren = (node.children?.length ?? 0) > 0 || (node.items?.length ?? 0) > 0;

        if (!isContainer) {
          if (ownMatch || sectionMatches) {
            hits.push({ sectionId: section.id, sectionTitle: display.title, node, breadcrumb });
          }
          continue;
        }

        if (ownMatch || (!hasChildren && sectionMatches)) {
          hits.push({ sectionId: section.id, sectionTitle: display.title, node, breadcrumb });
        }

        const nextBreadcrumb = [...breadcrumb, fieldTitle(node)];
        if (node.children?.length) walk(node.children, nextBreadcrumb);
        if (node.items?.length) {
          node.items.forEach((itemFields, itemIndex) => {
            walk(itemFields, [...nextBreadcrumb, `第 ${itemIndex + 1} 项`]);
          });
        }
      }
    };

    walk(section.nodes, [display.title]);
  }

  return hits;
}
