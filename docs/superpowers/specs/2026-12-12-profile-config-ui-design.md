# 档案配置文件（config.yaml 与 .env）可视化编辑设计

## 1. 意图与目标

Hermes Agent 的每个配置档案（profile）在主机侧都对应独立的 `config.yaml` 与 `.env` 文件。当前移动端 App 仅覆盖模型配置、MCP 服务器和日志级别三小块，修改其他行为参数（智能体轮数与思考强度、终端沙箱、审批安全、记忆与压缩、技能路径、平台网关、快捷命令、插件配置等）或自定义环境变量时仍需登录主机手改文件。

本次改造的目标是在不改动原版 Hermes Agent 源码的前提下，基于 Hermes 控制台原生配置与环境变量接口，为移动端提供**按档案、全量结构化、中文极简布局**的可视化配置管理能力。

### 核心目标

- **全量结构化覆盖**：基于 Hermes 原生 `/api/config/schema`、`/api/config/defaults` 与 `/api/config/raw` 动态呈现每个档案的全部 `config.yaml` 配置，随上游 Hermes 升级自动识别新字段。
- **档案级 `.env` 管理**：在配置页内增加「环境变量」区块，支持安全管理非系统、非服务商的自定义与内置环境变量。
- **凭据不出主机**：延续仓库安全边界，连接器永不向移动端下发明文凭据，所有敏感字段与 `.env` 值仅脱敏展示状态并支持只写更新。
- **中文极简体验**：高频分组与字段提供中文词典与专用控件，默认不堆二级描述，通过分组布局、占位符默认值与按需 `ⓘ` 详情浮层表达信息。
- **安全写回与兼容**：保留用户原有的 YAML 注释、格式、`${ENV_VAR}` 引用及未触碰的自定义键，并防并发覆盖。

### 非目标与反目标

- **不做原始 YAML 文本编辑器**：不在移动端提供裸 YAML 文本编辑框，避免手机端手写缩进出错或绕过脱敏边界。
- **不做档案生命周期管理**：不新建、克隆、删除 Hermes profile（BFF 档案列表由 `HERMES_PROFILES` 静态声明），也不做跨档案配置复制/对比。
- **不重复实现已有专属页**：不在通用配置页重复渲染 `model` 核心配置、`auxiliary`、`mcp_servers` 以及 `.env` 中的服务商密钥表单。
- **反目标（即使技术可行也不可接受）**：
  - 将主机上的任意明文 API Key、Token、Secret 或系统环境变量泄露给移动端或错误详情；
  - 修改某一字段时静默丢弃 `config.yaml` 中的注释、`${ENV_VAR}` 引用、或 schema 未收录的自定义/插件字段；
  - 放行 `HERMES_DASHBOARD_SESSION_TOKEN`、`PATH`、`PYTHONPATH`、`LD_PRELOAD` 等主机控制/进程劫持类环境变量。

---

## 2. 方案对比与选型

重点权衡连接器（`services/connector`）与 Hermes 控制台的读写架构：

| 方案 | 做法 | 权衡 |
| --- | --- | --- |
| **方案 A（已选定）**：连接器聚合规范化 + 混合写回 | 读取时连接器并发拉取 `/api/config/raw`、`/api/config/schema`、`/api/config/defaults`，在连接器侧完成脱敏、托管区标注、未知键归类与 `revision` 计算。写入时普通赋值走 Hermes 原生 `PUT /api/config`；涉及删键/恢复默认时用注释保留 YAML AST 原地修改并走 `PUT /api/config/raw`。 | 连接器逻辑稍复杂，但安全边界 100% 收口在连接器；既精准区分「显式覆盖 vs 继承默认」并保留 `${ENV_VAR}` 与注释，又保留 Hermes 原生 `PUT /api/config` 校验与运行时钩子，同时支持真正的删键/恢复默认。 |
| 方案 B：全量走 YAML AST 读写 `/api/config/raw` | 所有改动与删键统一在连接器用 YAML AST 原地 patch 后经 `PUT /api/config/raw` 写回。 | 读写路径单一确定，但绕过了 `PUT /api/config` 可能附带的 Hermes 控制台服务端校验或运行时同步逻辑。 |
| 方案 C：纯薄代理（只用 `GET/PUT /api/config` + `schema`） | 连接器仅做简单脱敏透传，不碰 `/api/config/raw` 和 YAML AST。 | 连接器最薄，但 `GET /api/config` 返回已合并默认值且可能展开 `${ENV_VAR}`，难以准确区分显式自定义项，且难以在保留原文件结构的前提下真正删键恢复默认。 |

**选定方案 A**。设计约定（实施决策）：
- 若单批改动仅含标量/非数组普通字段赋值，优先走 Hermes 原生 `PUT /api/config?profile=<ref>`（前提是在实施阶段核验目标上游 `PUT /api/config` 不剥离注释、`${ENV_VAR}` 与 `extra` 未知键；若实测 `PUT /api/config` 会丢弃上述任意项，则自动统一走注释保留 YAML AST 写回 `/api/config/raw` 而不拆两条路）。
- 若单批改动包含删键/恢复默认（`unset`/`clear_secret`）或任何 `object_list` 变更，在连接器侧于**单次原子提交**内统一走注释保留 YAML AST 写回 `PUT /api/config/raw?profile=<ref>`，避免拆成两次写产生半成功状态。
- 若旧版 Hermes 控制台对 `PUT /api/config/raw` 返回 `404`，连接器不静默回退到有损写入，而是返回明确中文错误（`409`：「当前 Hermes 控制台版本不支持删除配置键或恢复默认，请升级 Hermes Agent 后重试。」）。

---

## 3. 架构与协议契约

### 3.1 端到端数据流

```text
Mobile App ──POST /mobile/v1/profiles/:id/manage/:op──▶ BFF ──WS management_request──▶ Connector ──Loopback HTTP──▶ Hermes Dashboard
```

- **新增 `ManagementOperation`**（`packages/protocol/src/index.ts`）：
  - `"config.read": "read"`
  - `"config.patch": "write"`
  - `"env.list": "read"`
  - `"env.set": "write"`
  - `"env.remove": "write"`
  - 继续拒绝未声明操作（包括禁止暴露 `"config.raw"`，保持现有回归测试成立）。
- **连接器能力协商**（`services/connector/src/index.ts` 与 `services/bff/src/bridge.ts`）：
  - 连接器启用控制台管理时在 WS 握手头增加 `X-Hermes-Mobile-Profile-Config: 1`（复用 `X-Hermes-Mobile-Agent-Update` 模式）。
  - BFF 在 `bridge.manage` 中针对 `config.*` 和 `env.*` 检查该能力位；若连接器未升级，返回 `503` 及中文提示「请更新 Hermes 连接器后再使用配置编辑功能。」。
- **错误详情脱敏**（`services/connector/src/management.ts`）：
  - 将 `config.patch`、`env.set` 加入写操作敏感清单，确保 Hermes 控制台返回 400/422 校验错误时不会把用户输入的新密钥回显到移动端错误信息中。

### 3.2 `config.read` 数据模型

连接器并发请求 Hermes 控制台（均附带 `?profile=<profile_ref>`）：
1. `GET /api/config/raw`（必需）：获取原始 YAML 文本，计算 `revision = sha256(rawYaml)`，并解析出当前档案**显式写入**的配置树（保留 `${ENV_VAR}` 原文）。
2. `GET /api/config/schema`（可选，404/不可用时降级）：获取上游字段元数据（分组、类型、枚举、范围、默认值、说明、敏感标记、是否需重启等）。
3. `GET /api/config/defaults`（可选，404/不可用时降级为 `GET /api/config` 或内置基础默认参考）：获取 Hermes 默认值，用于占位符提示与计算「是否已自定义」。

连接器输出规范化结构 `ProfileConfigDocument`：
- `revision: string`（64 位 hex sha256）
- `schema_source: "hermes" | "fallback"`（标识是否命中原生 schema，供降级调试与 UI 容错）
- `sections: ConfigSection[]`：每个分组包含 `id`、`title?`（上游标题，移动端优先用中文词典映射）、`delegated?: "models" | "mcp"`（专属托管跳转区）、`customized_count: number`、`nodes: ConfigNode[]`
- `ConfigNode` 支持递归结构，关键字段：
  - `path: Array<string | number>`（从根开始的精确路径段数组：`string` 表示映射键，`number` 表示 `object_list` 的 0-based 数组下标；支持含点号或纯数字的映射键，杜绝点号拼接与数组/字典歧义）
  - `key: string`（当前段键名）
  - `kind: "boolean" | "integer" | "number" | "string" | "enum" | "secret" | "string_list" | "object" | "map" | "object_list"`
  - `value?: unknown`（已脱敏的当前显式值；`secret` 类型**绝不下发明文**，改为 `secret_state: "unset" | "set" | "env_ref"` + `env_ref?: string`）
  - `default_value?: unknown`（脱敏后的默认值）
  - `explicit: boolean`（该键是否显式写在当前档案的 `config.yaml` 中，用于决定 `ⓘ` 浮层是否可触发「恢复默认」以移除显式覆盖）
  - `customized: boolean`（用于「已自定义 (N)」筛选与 `·` 轻视觉标记，设计决策：**以有效值偏离 Hermes 默认值为准**，避免模板初始化写入的默认键值淹没「已自定义」列表；对于无默认值的字段、`extra` 未知字段或已设置的明文 `secret` 字段，显式存在即记为 `customized: true`；容器节点在其任一后代 `customized === true` 时为 `true`）
  - `options?: string[]`（`enum` 或 `string_list` 的可选枚举项）
  - `min?: number`, `max?: number`（数值约束）
  - `description?: string`（上游说明，供 `ⓘ` 详情浮层展示）
  - `restart_required?: boolean`（是否需重启进程生效）
  - `delegated?: "models" | "mcp"`（子节点级托管标记，例如 `model` 分组内核心字段跳转至模型设置，同组内非核心扩展字段照常编辑）
  - `source: "schema" | "extra"`（区分 schema 声明字段与 `config.yaml` 中已有的未知/插件字段）
  - `children?: ConfigNode[]`（用于 `object` / `map`）
  - `item_schema?: ConfigItemSchema`（用于 `map` 动态新增键与 `object_list` 动态新增元素）
  - `items?: ConfigNode[][]`（用于 `object_list` 的当前元素列表）
  - `anchor_readonly?: boolean`（若节点依赖 YAML merge key `<<: *anchor` 无法安全原地改写，标记为只读保护，防止破坏锚点定义）

### 3.3 重叠区块托管边界

连接器在规范化与写入校验两处同时执行以下边界：

| `config.yaml` 路径 | 归属 | 配置页表现 | `config.patch` 写校验 |
| --- | --- | --- | --- |
| `model.provider`、`model.default`、`model.base_url`、`model.api_key` | 「模型设置」专属页 | 在专属管理区（及 `model` 分组顶部）展示跳转入口 | 拒绝修改（422） |
| `auxiliary`（整段） | 「模型设置」专属页 | 归入「模型与辅助模型」跳转入口 | 拒绝修改（422） |
| `mcp_servers`（整段） | 「MCP 服务器」专属页 | 在专属管理区展示跳转入口 | 拒绝修改（422） |
| `model.*` 其余非核心字段（如 `api_mode`）、`fallback_model` | 配置页 | 正常可视化编辑 | 允许 |
| `logging`（含 `logging.level` 及其他日志项） | 配置页与日志设置共用同一配置 | 正常可视化编辑 | 允许 |
| `skills`（如 `external_dirs`、`creation_nudge_interval`） | 配置页（技能引擎参数，不与已安装技能列表冲突） | 正常可视化编辑 | 允许 |
| `_config_version` 及其他下划线开头的内部元数据键 | Hermes 内部迁移管理 | 隐藏不展示 | 拒绝修改（422） |

### 3.4 敏感字段识别与脱敏规则

1. **环境变量引用优先保留**：任意字符串值匹配 `/^\$\{(?:env:)?[A-Za-z_][A-Za-z0-9_]*\}$/u` 时，视为安全引用，原样下发为 `env_ref` 并允许编辑。
2. **敏感字段判定**（命中任一即归为 `kind: "secret"`）：
   - 上游 schema 标记为敏感/密码（如 `secret: true`、`sensitive: true`、`is_password: true`、`format: "password"`）；
   - 键名匹配凭据规则（如 `api_key`、`apikey`、`token`、`secret`、`password`、`passwd`、`private_key`、`access_key`、`client_secret`、`signing_secret`、`webhook_secret`、`cookie`、`authorization`、`credential` 等后缀或整词）；
   - 位于 `headers` 映射下且键名含认证/密钥语义（如 `Authorization`、`X-Api-Key`、`Cookie` 等）；
   - 任意字符串值属于含用户/密码或敏感查询参数的 URL（复用并扩展 `displayedUrl` 规则：检测出明文账密 URL 时按敏感字段脱敏保护，绝不下发明文口令）。
3. **写操作契约**：
   - 移动端对敏感字段只能发送：`set_secret`（写入新明文或 `${ENV_VAR}` 引用）或 `clear_secret`（删除/清空该字段）。
   - 未触碰的敏感字段不包含在增量 patch 中，连接器写回时完整保留原值。

### 3.5 `config.patch` 增量写入与冲突保护

请求入参（`ConfigPathSegment = string | number`）：
```ts
{
  revision: string;
  changes: Array<
    | { op: "set"; path: ConfigPathSegment[]; value: unknown }
    | { op: "unset"; path: ConfigPathSegment[] }
    | { op: "set_secret"; path: ConfigPathSegment[]; value: string }
    | { op: "clear_secret"; path: ConfigPathSegment[] }
    | { op: "list_append"; path: ConfigPathSegment[]; value: Record<string, unknown> }
    | { op: "list_remove"; path: ConfigPathSegment[]; index: number }
  >;
}
```

设计决策（`object_list` 变更与元素级凭据保护）：
- 移动端修改 `object_list` 中已有元素的单个字段时，**绝不整表覆盖数组**，而是按精确元素下标发送字段级 `set` / `unset` / `set_secret` / `clear_secret`（如 `path: ["hooks", 1, "timeout"]`），从而完整保留同一元素内及兄弟元素内未触碰的 `secret` 字段与 YAML 注释。
- 新增对象列表元素发送 `list_append`（可对其中敏感字段单独附带或直接写入用户刚输入的新值）；删除元素发送 `list_remove`（同一次提交中若同时编辑和删除同一列表的元素，连接器按确定顺序应用：**先按旧下标应用所有元素内字段级改动，再按 `index` 从大到小执行 `list_remove`，最后执行 `list_append`**，彻底消除下标漂移）。
- 当用户把一个已知默认值的标量字段手动改回与 `default_value` 相等且原本有显式覆盖时，移动端仍可直接发 `set`（保留显式值），或由用户在 `ⓘ` 弹层点击「恢复默认」发送 `unset` 移除显式键（两者清晰区分，不擅自删用户显式写入的键）。

连接器处理流程：
1. **输入与边界校验**：
   - `revision` 必须为 64 位 hex；`changes` 为 1～200 条非空数组；
   - 每条 `path` 长度 1～12 段；`string` 段禁止原型污染键（`__proto__`、`constructor`、`prototype`）、控制字符、托管核心路径与 `_` 内部键；`number` 段必须为非负安全整数且仅可落在序列节点上；
   - 校验单值大小与总 payload 大小（遵守连接器上限与 `900 KiB` 响应限制）。
2. **并发冲突检测**：
   - 写入前再次 `GET /api/config/raw?profile=<ref>` 计算当前 `sha256`；
   - 若与入参 `revision` 不一致，立即返回 `409`（「主机上的配置文件已更新，请刷新后再保存。」），绝不静默覆盖主机修改。
3. **混合写回策略（方案 A）**：
   - **纯普通映射赋值路径**：仅当本批 `changes` 全为 `set` / `set_secret`、所有 `path` 段均为 `string`（不触碰任何 `object_list` 元素或数组增删）且不涉及未知键被上游过滤的风险时，构造最小局部嵌套对象调用 `PUT /api/config?profile=<ref>`（`{ config: partialPatch }`）。
   - **含删键 / 恢复默认 / `object_list` 变更路径**：在连接器使用注释保留 YAML AST 库（`yaml` 包的 `parseDocument`）直接编辑当前 `rawYaml` 文档：
     - 按「字段级更新 → 降序 `list_remove` → `list_append`」的确定顺序原地修改节点；
     - `unset` / `clear_secret`：删除目标键；若父对象因此变空且属于普通配置节，按需清理空父节，避免留下无效空映射；
     - 若目标路径落入带 YAML merge key（`<<`）的锚点映射，拒绝破坏性写回并返回 `409` 中文提示；
     - 序列化后通过 `PUT /api/config/raw?profile=<ref>`（请求体 `{ yaml }`）原子写回；若上游返回 `404`，返回明确中文错误提示升级 Hermes Agent。
4. **返回值**：
   - 重新读取最新 `revision`（或由写回后的 YAML 计算/复读确认），返回 `{ ok: true, revision, restart_required?: boolean }`。

### 3.6 档案级 `.env` 管理契约（`env.list` / `env.set` / `env.remove`）

- **连接器硬拦截的系统/主机安全键**（读写均拒绝，不展示也不允许写入）：
  - 前缀匹配：`HERMES_DASHBOARD_`、`HERMES_API_KEY`、`HERMES_WEBAPP_`、`HERMES_MOBILE_`、`CONNECTOR_`、`BFF_`、`HERMES_PROFILE`、`HERMES_CONFIG_`、`LD_`、`DYLD_`、`PYTHON`、`NODE_`、`SSH_`、`GIT_SSH`
  - 精确匹配：`PATH`、`HOME`、`USER`、`LOGNAME`、`SHELL`、`PWD`、`OLDPWD`、`TMPDIR`、`TEMP`、`TMP`、`HERMES_HOME`、`VIRTUAL_ENV`、`SSL_CERT_FILE`、`SSL_CERT_DIR`、`REQUESTS_CA_BUNDLE`、`CURL_CA_BUNDLE`
- **服务商密钥精确边界（设计决策）**：
  - 严格复用 `services/connector/src/management.ts` 中 `providerKeys()` 的判定条件（`row.category === "provider" && row.is_password === true && typeof row.provider === "string" && !!row.provider`）作为「模型设置 → API 密钥」托管集合；
  - `env.list` / `env.set` / `env.remove` 仅排除这一精确托管集合，从而避免 `category === "provider"` 但 `is_password === false` 的非密码类服务商环境变量（如区域、项目 ID、端点等）落入两处都无法编辑的死角（仍按统一策略脱敏只写）。
- **`env.list`**：
  - 并发读取 `GET /api/env?profile=<ref>` 与 `GET /api/config/raw?profile=<ref>`（仅提取 `${ENV_VAR}` 引用集合）。
  - 排除系统安全键与上述 `providerKeys()` 托管的服务商密钥。
  - 筛选展示集合：保留（1）所有 `is_set === true` 的变量、（2）所有被 `config.yaml` 以 `${ENV_VAR}` 引用的变量、（3）Hermes 返回的常用内置工具/平台分类变量（避免无关冷门项淹没，同时保留搜索快速定位）。
  - **永不下发任何值内容**（不含 `value`，也不含 `redacted_value`），每条仅返回 `{ key, category, label?, configured: boolean, referenced_in_config: boolean }`。
- **`env.set`**：
  - 校验 `key` 符合 `/^[A-Z_][A-Z0-9_]{0,127}$/u`，且不在系统安全键黑名单内、不属于上述 `providerKeys()` 托管集合；
  - 校验 `value` 为非空单行字符串（`<= 4096` 字节，禁止 NUL / CR / LF）；
  - 调用 `PUT /api/env?profile=<ref>`，返回 `{ ok: true }`。
- **`env.remove`**：
  - 校验 `key` 合法且不在系统安全键黑名单内、不属于上述 `providerKeys()` 托管集合；
  - 调用 `DELETE /api/env?profile=<ref>`，返回 `{ ok: true }`。

---

## 4. 移动端交互与界面设计

### 4.1 入口与导航

1. **「管理」菜单**（`apps/mobile/src/manage/index.tsx`）：
   - 在 `pages` 中新增 `config`（「配置文件」），与「定时任务」「日志」「技能」「MCP 服务器」并列，共用顶部 `ManagementProfileSelector`。
2. **「配置档案」快捷直达**（`apps/mobile/src/profiles/settings.tsx`）：
   - 在 `ProfileEditor` 弹窗底部（保存区旁或独立分组行）增加「编辑 Hermes 配置」入口；点击后关闭弹窗、切换到该 `profile_id` 并进入 `config` 页面，返回时回到「配置档案」页。
3. **跨专属页跳转**：
   - 在配置主页点「模型与辅助模型」→ 跳转至当前档案的「模型设置」页；
   - 点「MCP 服务器」→ 跳转至当前档案的「MCP 服务器」页；
   - 在「环境变量」页点「服务商 API 密钥」→ 跳转至「模型设置」并直达 API 密钥管理（或模型设置主页）。
4. **档案上下文**：
   - 配置主页顶部展示当前档案选择器（`ManagementProfileSelector`），与「模型设置」页体验一致，多档案核对或切换无需退出重进。

### 4.2 顶层配置主页布局

严格遵守「中文 UI，尽量避免二级描述，用布局表达」：

- **Header**：`ManagementHeader`（标题「配置文件」，右侧紧凑刷新按钮）。
- **档案切换条**：多档案时显示 `ManagementProfileSelector`，单档案显示当前档案名称。
- **搜索框**：支持即时模糊搜索，同时匹配中文分组名、中文字段名、原始 YAML 键路径（如输入 `max_turns`、`docker`、`wal`、`审批`）。
  - 输入关键词时直接显示匹配的字段结果列表（行内显示中文字段名 + 所属分组标签 + 当前值/已自定义标记），点击直接定位到对应分组/子页。
- **视图筛选条**：两段胶囊切换 `全部` / `已自定义 (N)`（选中「已自定义」时仅保留含自定义项的分组及字段，方便快速盘点该档案改过哪些配置）。
- **分组清单**（按清晰视觉分区排布，行内仅图标 + 中文分组名 + 右侧已自定义项数 + 箭头，不堆长说明）：
  1. **常用配置**（固定前置排序，存在即展示）：智能体（`agent`）、终端与沙箱（`terminal`）、审批与安全（`approvals` / `security` / `deny`）、记忆与压缩（`memory` / `compression`）、技能引擎（`skills`）、显示与交互（`display`）。
  2. **专属管理**：模型与辅助模型（右侧值「模型设置」）、MCP 服务器（右侧值「MCP 管理」）。
  3. **凭据与进阶**：环境变量（`.env`，右侧显示已设置项数）、日志（`logging`）、数据库（`database`）、平台网关（`platforms`）、快捷命令（`quick_commands`）以及其余 schema 分组（按稳定顺序排列）。
  4. **其他配置**（仅当 `config.yaml` 中存在 schema 外自定义/插件字段时显示）。

### 4.3 分组与递归子页编辑器

- **导航头**：沿用 `FormHeader`（左侧「取消」、居中当前分组/子对象中文名、右侧「保存」主按钮；无改动或提交中时「保存」置灰）。
- **未保存保护**：若本页存在未保存改动，点击「取消」或 Android 物理返回时弹出确认框（「放弃未保存的更改？」）。
- **控件映射规则**：
  - `boolean` → `Toggle` 开关
  - `enum` → ≤5 个选项用横向可换行胶囊按钮组（复用 `logs.tsx` 的 `Action selected` 样式）；>5 个选项用带右侧当前值与箭头的 `Row`，点击弹出 `ComposerSheet` 选择列表
  - `integer` / `number` → 数字输入框（`keyboardType="numeric"` / `"decimal-pad"`），占位符直接显示 `默认值（默认）`，输入非法数字时内联提示并禁用保存
  - `string` → 单行/多行 `Field`（路径、命令、URL 用等宽字体 `mono`），占位符直接显示默认值
  - `secret` → 展示当前状态（「已设置」/「未设置」或等宽 `${ENV_VAR}` 引用）；提供「设置新值」（密码框，支持输入明文或 `${ENV_VAR}`）与「清除」（已有值时显示）操作，不改动则不提交
  - `string_list` → 列表行逐条展示与删除，底部提供输入框 + 添加按钮；若 schema 带有候选项 `options`，同时提供快捷点选胶囊
  - `object` → 单行 `Row`（右侧显示「已自定义 N 项」或键数），点击进入下一层递归子页（保持本页草稿状态或子页独立保存；为降低心智负担，**子对象页统一共享或独立 `FormHeader` 保存——见下述约定**）
  - `map`（动态字典，如 `quick_commands`、`platforms`）→ 展示已有键列表，点击某键进入子页编辑；提供「添加条目」输入新键名并按 `item_schema`（或选择值类型：文本/数字/开关/列表/对象）初始化；子页底部提供 `Confirm` 删除该键
  - `object_list` → 展示元素列表（标题优先取对象内的 `name` / `id` / `title` / 首个字符串字段，否则显示「第 N 项」），点击进入子页编辑，支持新增元素与删除元素
- **子页编辑状态约定（Builder 细节落定）**：
  - 从分组页进入深层嵌套子页（`object` / `map` 条目 / `object_list` 元素）时，草稿统一托管在当前顶层分组的草稿树中；在子页内修改后点返回回到上一级保留草稿，最终在顶层分组页点「保存」一次增量提交本分组的全部修改（避免多层嵌套保存栈混淆，同时保证同一分组内的多层级联改动原子提交）。

### 4.4 中文化词典与 `ⓘ` 字段详情浮层

- **内置中文词典**（`apps/mobile/src/manage/config-i18n.ts`）：
  - 维护 Hermes 常见区块名、常用字段名、常用枚举值（如 `manual` → 手动确认、`smart` → 智能审批、`local` → 本机、`docker` → Docker 容器、`wal` → WAL、`delete` → DELETE 等）与 `.env` 分类的中文映射。
  - 遇到词典未收录的新版本上游字段或自定义/插件键时，自动把 `snake_case` 转为可读标题（或优先使用上游 `title`）兜底显示，不阻塞渲染。
- **极简行内标记**：
  - 默认**不展示**英文原始键名与 schema 长说明文字。
  - 已自定义的字段在标题旁显示柔和的主题色小圆点 `·`（视觉表达「已偏离默认」而非堆文字）。
  - 输入框未自定义且存在默认值时，直接通过 `placeholder` 呈现默认值（如 `180（默认）`）。
- **`ⓘ` 字段详情弹层**（`ComposerSheet`）：
  - 每个字段标题旁放置紧凑 `info` 图标按钮（带无障碍标签「查看字段详情」）。
  - 弹层展示：中文名、原始 YAML 键路径（等宽可选中，如 `terminal.container_memory`）、类型与范围约束、Hermes 默认值、上游 schema 说明（若有），以及当字段显式写入 `config.yaml`（`explicit === true`）时的「恢复默认」按钮（点后标记该字段为 `unset`，回到表单可随「保存」提交）。

### 4.5 环境变量（`.env`）子页

- 顶部操作区：搜索框 + 「新建变量」按钮 + 「刷新」按钮。
- 顶部快捷行：`服务商 API 密钥` → 跳转到模型设置的密钥管理。
- 列表内容：按分类分组（如「配置已引用」「工具与平台」「自定义」），每行展示等宽变量名、右侧状态（「已设置」/「未设置」）；不展示值预览。
- 点击某变量进入编辑页（复用 `ModelKeys` 风格 `FormHeader`）：
  - 展示变量名与分类；
  - 密码输入框（`secureTextEntry`、`autoComplete="off"`）用于只写设置/覆盖新值；
  - 已设置时底部提供 `Confirm`「移除变量」。
- 点击「新建变量」弹出/进入表单：
  - 输入大写变量名（实时校验 `^[A-Z_][A-Z0-9_]*$`，与系统黑名单错误由连接器统一兜底中文提示）+ 密码框输入值，保存调用 `env.set`。

### 4.6 状态、生效提示与兼容降级

- **保存成功反馈**：使用现有 `ActionState` 展示「配置已保存。」；若本次保存修改了 `restart_required` 字段或 Hermes 响应返回 `restart_required: true`，提示「配置已保存，重启相应的 Hermes 进程后生效。」。
- **并发冲突（409）**：显示提示并提供一键「刷新配置」按钮，拉取最新配置与 `revision`。
- **旧版 Hermes 控制台降级**：若 `/api/config/schema` 或 `/api/config/defaults` 返回 404，连接器自动切到内置基础 schema + 从 `/api/config/raw` 与 `/api/config` 推导类型，用户仍可正常可视化编辑全部已有配置项；若写回删键/列表变更时 `PUT /api/config/raw` 返回 404，连接器拒绝有损回退并返回明确升级提示。
- **旧版连接器降级**：BFF 返回 503 升级提示，页面通过现有 `DataState` 清晰展示。

---

## 5. 测试与验证范围

- **协议层**（`packages/protocol`）：类型检查覆盖新增操作与载荷结构。
- **BFF 层**（`services/bff`）：
  - `X-Hermes-Mobile-Profile-Config` 能力位存在/缺失时的转发与 503 拒绝测试；
  - `config.*` / `env.*` 路由鉴权与非法 profile（`all`/`current`）拦截测试。
- **连接器层**（`services/connector/test/`）：
  - `config.read`：原生 schema 聚合、旧版 404 降级推导、`${ENV_VAR}` 保留、敏感字段/含账密 URL 脱敏、托管区标注、未知/插件字段归入「其他配置」、`_config_version` 过滤；
  - `config.patch`：普通改动走 `PUT /api/config`、含删键/恢复默认走注释保留 YAML AST 写回 `/api/config/raw`（验证注释、格式、锚点及未触碰敏感字段完好无损）、`revision` 冲突返回 409、托管核心字段与原型污染路径被拒绝、错误详情不回显新写入的密钥；
  - `env.list` / `env.set` / `env.remove`：系统安全键硬拦截、服务商密钥隔离、永不下发值与 `redacted_value`、`referenced_in_config` 标注、非法变量名校验；
  - 保留既有断言：`"config.raw"` 管理操作仍被协议拒绝。
- **移动端**（`apps/mobile/test/` 与 `lint`/`typecheck`）：
  - 中文化词典与搜索/「已自定义」筛选逻辑单测；
  - 草稿 diff 生成（含 `set` / `unset` / `set_secret` / `clear_secret`、未改动敏感字段不发送）单测；
  - 导航入口（`管理`、`配置档案` 跳转、专属页跳转）与 `pnpm typecheck` / `pnpm test` / `pnpm --filter @hermes-mobile/mobile lint`。

---

## 6. 留给实施者的决定

以下实现细节不在规格中写死，由实施阶段结合上游实测与代码风格决定：

- 连接器引入的注释保留 YAML AST 依赖版本（推荐 `yaml` v2）及打包进 `dist/main.cjs` 的配置；
- 上游 Hermes `/api/config/schema` 具体响应结构差异的适配层（例如顶层扁平点号字典 vs 嵌套树结构的兼容归一化）；
- 内置中文词典与 fallback schema 的具体覆盖条目清单（以覆盖 Hermes 当前主流配置节与常用枚举为基准，可随上游增量扩展）；
- 移动端新增文件拆分方式（例如 `config.tsx`、`config-editor.tsx`、`config-env.tsx`、`config-i18n.ts` 等模块划分）与图标微调；
- 表单内草稿 diff 算法的具体数据结构实现。
