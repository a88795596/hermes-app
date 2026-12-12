# 档案配置文件（config.yaml 与 .env）可视化编辑实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 在移动端 App 中为每个 Hermes 配置档案提供全量结构化 `config.yaml` 可视化编辑与 `.env` 环境变量管理能力，并保证凭据不出连接器主机且写回保留 YAML 注释与格式。

**Architecture:** 复用现有 `Mobile → BFF (/mobile/v1/profiles/:id/manage/:operation) → WebSocket Bridge → Connector → Hermes Dashboard` 管理通道，新增 `config.read`、`config.patch`、`env.list`、`env.set`、`env.remove` 五个管理操作与 `X-Hermes-Mobile-Profile-Config` 连接器能力位。连接器聚合 `/api/config/raw`、`/api/config/schema`、`/api/config/defaults` 与 `/api/env`，统一完成脱敏、托管区标注与未知键归类；写入采用混合策略（纯映射普通赋值走 `PUT /api/config`，删键/恢复默认/`object_list` 变更走 `yaml` v2 注释保留 AST 写回 `PUT /api/config/raw`），移动端按递归配置树渲染中文极简表单与 `.env` 面板。

**Tech Stack:** TypeScript 6, Node.js 24 (`node:test`, `tsx`), pnpm 10.14, Fastify (BFF), `js-yaml` + `yaml@2.9.1` (Connector AST), React Native / Expo Router (Mobile).

**Spec:** [docs/superpowers/specs/2026-12-12-profile-config-ui-design.md](../specs/2026-12-12-profile-config-ui-design.md)

## Global Constraints

- Hermes Agent 源码保持原版，全部通过 Hermes 控制台原生 HTTP 接口（`?profile=<profile_ref>`）接入。
- 项目内使用中文作为 UI 语言；尽量避免使用二级描述来表达功能，通过布局、占位符默认值、`·` 轻标记与按需 `ⓘ` 详情弹层表达。
- 凭据留在连接器主机侧：连接器永不下发 `config.yaml` 明文敏感值或 `.env` 任意值（含 `redacted_value`）；`${ENV_VAR}` 引用原样保留；禁止暴露 `"config.raw"` 管理操作。
- 仅修改现有档案，不做原始 YAML 文本编辑、不做档案新建/删除或跨档案复制；不重复渲染 `model` 核心四字段、`auxiliary`、`mcp_servers` 与 `providerKeys()` 托管的服务商密钥。
- 代码缩进 TypeScript 为 2 空格；共享协议包保持框架无关；提交前需通过 `pnpm typecheck`、`pnpm test`、`pnpm --filter @hermes-mobile/mobile lint` 与 `pnpm --filter @hermes-mobile/connector build`。

## Review Focus

- **空文件、纯注释 YAML 或 `null` 根节点**：新建档案 `config.yaml` 为空或仅含注释时，`config.read` 应视为 `{}` 而不报错，`config.patch` 首次写入须保留文件头注释。（锁定于 Task 3、Task 4 测试）
- **动态字典中的含点号键与纯数字字符串键**（如 `quick_commands["/deploy.prod"]`、`plugins["123"]`）：`path` 采用 `Array<string | number>`，读取、diff 与 AST 写回不得按 `.` 拆分或把字符串 `"123"` 误当数组下标。（锁定于 Task 3、Task 4、Task 5 测试）
- **同一批次内对 `object_list` 混合执行元素内字段修改、删除前序元素、追加新元素且保留未触碰 `secret`**：连接器须按「旧下标字段级更新 → 降序 `list_remove` → `list_append`」执行，绝不下标错位或抹掉兄弟/同元素未下发的明文密钥与注释。（锁定于 Task 4、Task 5 测试）
- **伪装敏感值与 `.env` 边界绕过**（含账密或 `?api_key=` 的 URL、大小写混写 `x-api-key` 请求头、非密码类 `category === "provider"` 变量、带空白或小写的系统保留键）：URL/请求头须正确脱敏且不破坏 `${ENV_VAR}`；非密码类 provider 变量进入 `env.*` 而非落入死角，系统键严格拦截。（锁定于 Task 2、Task 3 测试）
- **未保存返回、并发覆盖与重复提交**：分组或深层子页存在未保存改动时点取消或 Android 物理返回须二次确认；主机侧变更后保存返回 409 并提供一键刷新；提交期间禁止重复触发保存或误返回。（锁定于 Task 4、Task 6、Task 7 测试）

## File Structure

- `packages/protocol/src/index.ts` — 新增 5 个 `managementOperations` 及配置树、增量补丁、环境变量的共享线缆类型。
- `services/bff/src/bridge.ts` — 读取连接器握手头 `x-hermes-mobile-profile-config`，对 `config.*` / `env.*` 做 503 能力位校验。
- `services/bff/test/management.test.ts` — 覆盖新能力位的 503 拦截、鉴权与正常转发。
- `services/connector/package.json` — 添加 `yaml` (`2.9.1`，与 `pnpm-lock.yaml` 对齐) 供注释保留 YAML AST 写回。
- `services/connector/src/profile-env.ts` — `.env` 系统安全键黑名单、与 `model.keys` 共享的 `isManagedProviderKey`、`env.list` 过滤脱敏与 `env.set`/`env.remove` 校验。
- `services/connector/src/profile-config-schema.ts` — 上游 `/api/config/schema` 归一化（兼容扁平点号与嵌套树）、404 内置降级 schema、敏感字段/URL 脱敏、托管区标注、`explicit` 与 `customized` 计算、`extra` 字段归入「其他配置」。
- `services/connector/src/profile-config-patch.ts` — `config.patch` 路径与边界校验、`revision` 并发比对、纯映射走 `PUT /api/config` 与删键/`object_list` 走 `yaml` v2 `parseDocument` AST 写回 `PUT /api/config/raw`（含锚点保护与 404 升级提示）。
- `services/connector/src/management.ts` — 接入 `config.read` / `config.patch` / `env.list` / `env.set` / `env.remove`，把 `config.patch` 和 `env.set` 加入错误脱敏列表，复用 `isManagedProviderKey`。
- `services/connector/src/index.ts` — 连接器启用 `manage` 时发送 `X-Hermes-Mobile-Profile-Config: 1`。
- `services/connector/test/profile-config.test.ts` — 连接器侧配置读取、混合写回、AST 注释/密钥保护与 `.env` 全场景测试。
- `apps/mobile/src/manage/config-i18n.ts` — 中文分组排序/图标/标题、字段与枚举词典、兜底格式化、中英+键名搜索与「已自定义」筛选纯函数。
- `apps/mobile/src/manage/config-draft.ts` — 递归分组草稿状态机与最小增量 `ConfigPatchOperation[]` 生成器。
- `apps/mobile/src/manage/config-env.tsx` — 档案级 `.env` 环境变量页面（搜索、服务商密钥跳转、新建、只写覆盖/移除）。
- `apps/mobile/src/manage/config-editor.tsx` — 递归分组与嵌套子页表单编辑器（10 种节点控件、未保存拦截、`ⓘ` 字段详情与「恢复默认」弹层）。
- `apps/mobile/src/manage/config.tsx` — 配置文件顶层主页（档案切换、搜索、`全部/已自定义` 筛选、分区列表、409 冲突刷新、专属页跳转）。
- `apps/mobile/src/manage/models.tsx` — 增加可选 `initialView?: "keys"` 以支持从 `.env` 区块直达「服务商 API 密钥」。
- `apps/mobile/src/manage/index.tsx` — 在管理菜单注册 `config` 页面，并透传跨页跳转与 `initialView`。
- `apps/mobile/src/profiles/settings.tsx` — 在 `ProfileEditor` 弹窗增加「编辑 Hermes 配置」快捷入口。
- `apps/mobile/src/app/[page].tsx` — 路由白名单增加 `"config"`。
- `apps/mobile/src/workspace-screen.tsx` — 接入 `config` 页面、`profileSelector`、`ProfileSettings` 直达入口、跨页跳转（含 `models` keys 视图）与 Android 物理返回接管。
- `apps/mobile/test/profile-config.test.cjs` — 移动端词典/搜索/草稿 diff/UI 交互全量测试；同步更新 `management-haptics.test.cjs`、`navigation.test.cjs`、`profile-settings.test.cjs`。

---

### Task 1: Shared Protocol Types & BFF Capability Gate

**Files:**
- Modify: `packages/protocol/src/index.ts:389-424`
- Modify: `services/bff/src/bridge.ts:54-60,147-155`
- Test: `services/bff/test/management.test.ts`

**Interfaces:**
- Produces in `@hermes-mobile/protocol`:
  - `managementOperations` 新增 `"config.read": "read"`, `"config.patch": "write"`, `"env.list": "read"`, `"env.set": "write"`, `"env.remove": "write"`
  - `export type ConfigPathSegment = string | number;`
  - `export type ConfigNodeKind = "boolean" | "integer" | "number" | "string" | "enum" | "secret" | "string_list" | "object" | "map" | "object_list";`
  - `export type ConfigSecretState = "unset" | "set" | "env_ref";`
  - `export interface ConfigItemSchema { kind: Exclude<ConfigNodeKind, "object_list">; fields?: Omit<ConfigNode, "path" | "explicit" | "customized" | "value" | "secret_state" | "env_ref">[]; options?: string[]; }`
  - `export interface ConfigNode { path: ConfigPathSegment[]; key: string; kind: ConfigNodeKind; value?: unknown; default_value?: unknown; explicit: boolean; customized: boolean; secret_state?: ConfigSecretState; env_ref?: string; options?: string[]; min?: number; max?: number; description?: string; title?: string; restart_required?: boolean; delegated?: "models" | "mcp"; source: "schema" | "extra"; children?: ConfigNode[]; item_schema?: ConfigItemSchema; items?: ConfigNode[][]; anchor_readonly?: boolean; }`
  - `export interface ConfigSection { id: string; title?: string; delegated?: "models" | "mcp"; customized_count: number; nodes: ConfigNode[]; }`
  - `export interface ProfileConfigDocument { revision: string; schema_source: "hermes" | "fallback"; sections: ConfigSection[]; }`
  - `export type ConfigPatchOperation = { op: "set"; path: ConfigPathSegment[]; value: unknown } | { op: "unset"; path: ConfigPathSegment[] } | { op: "set_secret"; path: ConfigPathSegment[]; value: string } | { op: "clear_secret"; path: ConfigPathSegment[] } | { op: "list_append"; path: ConfigPathSegment[]; value: Record<string, unknown> } | { op: "list_remove"; path: ConfigPathSegment[]; index: number };`
  - `export interface ProfileConfigPatch { revision: string; changes: ConfigPatchOperation[]; }`
  - `export interface ProfileConfigPatchResult { ok: true; revision: string; restart_required?: boolean; }`
  - `export interface ProfileEnvEntry { key: string; category: string; label?: string; configured: boolean; referenced_in_config: boolean; }`
  - `export interface ProfileEnvList { entries: ProfileEnvEntry[]; }`
- Produces in `services/bff/src/bridge.ts`: WS 握手头 `x-hermes-mobile-profile-config` 校验（`config.*` 与 `env.*` 未声明能力时抛 `ApiError(503, "PROFILE_CONFIG_UNAVAILABLE", "请更新 Hermes 连接器后再使用配置编辑功能。")`）。

- [ ] **Step 1: 提交已批准的设计文档并确认工作区依赖就绪**

Run: `pnpm install --frozen-lockfile`（若工作树尚未安装 `node_modules`）

- [ ] **Step 2: 编写 BFF 失败测试（`services/bff/test/management.test.ts`）**

在 `setup()` 的 `connect` 辅助函数新增可选参数 `profileConfig = false`，附带请求头 `...(profileConfig && { "x-hermes-mobile-profile-config": "1" })`，并新增测试：

```ts
test("配置文件与环境变量管理仅转发给声明支持的连接器，拒绝未配对和越界档案", async (t) => {
  const { app, call, connect } = await setup();
  t.after(() => app.close());
  const old = await connect(true);
  t.after(() => old.terminate());
  for (const op of ["config.read", "config.patch", "env.list", "env.set", "env.remove"]) {
    assert.equal((await call(manage("work", op))).statusCode, 401);
    assert.equal((await call(manage("outside", op), {}, deviceToken)).statusCode, 404);
    assert.equal((await call(manage("work", op), {}, deviceToken)).statusCode, 503);
  }
  assert.equal((await call(manage("work", "config.raw"), {}, deviceToken)).statusCode, 404);
  old.terminate();
  await new Promise((resolve) => old.once("close", resolve));

  const socket = await connect(true, false, false, true);
  t.after(() => socket.terminate());
  socket.on("message", (raw) => {
    const frame = JSON.parse(String(raw));
    socket.send(JSON.stringify({
      type: "management_result", request_id: frame.request_id, ok: true,
      data: { op: frame.operation, profile: frame.profile_ref },
    }));
  });
  for (const op of ["config.read", "env.list"]) {
    const res = await call(manage("work", op), {}, deviceToken);
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json().data, { op, profile: "work" });
  }
});
```

- [ ] **Step 3: 运行测试确认失败**

Run: `pnpm --filter @hermes-mobile/bff test`
Expected: FAIL（`config.read` / `env.list` 返回 404 而非 503/200）。

- [ ] **Step 4: 在 `packages/protocol/src/index.ts` 添加 5 个管理操作与共享类型**

在 `managementOperations` 中加入 `"config.read": "read"`, `"config.patch": "write"`, `"env.list": "read"`, `"env.set": "write"`, `"env.remove": "write"`，并导出本任务 Interfaces 块列出的全部类型（严格不包含 `"config.raw"`）。

- [ ] **Step 5: 在 `services/bff/src/bridge.ts` 增加 `profileConfig` 能力位校验**

在 WS 连接处理处读取 `const profileConfig = request.headers["x-hermes-mobile-profile-config"] === "1";`；在 `manage(call)` 中检查 `(call.operation.startsWith("config.") || call.operation.startsWith("env.")) && !profileConfig`，抛 `new ApiError(503, "PROFILE_CONFIG_UNAVAILABLE", "请更新 Hermes 连接器后再使用配置编辑功能。")`。

- [ ] **Step 6: 运行协议类型检查与 BFF 测试**

Run: `pnpm --filter @hermes-mobile/protocol typecheck && pnpm --filter @hermes-mobile/bff typecheck && pnpm --filter @hermes-mobile/bff test`
Expected: PASS

- [ ] **Step 7: Commit**

```bash
git add docs/superpowers/specs/2026-12-12-profile-config-ui-design.md packages/protocol/src/index.ts services/bff/src/bridge.ts services/bff/test/management.test.ts
git commit -m "feat: add profile config protocol operations and BFF capability gate"
```

---

### Task 2: Connector `.env` Management (`env.list`, `env.set`, `env.remove`)

**Files:**
- Create: `services/connector/src/profile-env.ts`
- Modify: `services/connector/src/management.ts:97-105,216,309-610`
- Modify: `services/connector/src/index.ts:86`
- Create: `services/connector/test/profile-config.test.ts`

**Interfaces:**
- Consumes: `ProfileEnvEntry`, `ProfileEnvList` from `@hermes-mobile/protocol`; `object`, `JsonObject` from `./gateway.js`.
- Produces in `services/connector/src/profile-env.ts`:
  - `export function isManagedProviderKey(key: string, raw: unknown): boolean`
  - `export function isBlockedEnvKey(key: string): boolean`
  - `export function extractConfigEnvRefs(rawYaml: string): Set<string>`
  - `export function validateEnvKey(value: unknown, onInvalid: (message: string) => never): string`
  - `export function validateEnvValue(value: unknown, onInvalid: (message: string) => never): string`
  - `export function buildProfileEnvList(envMap: unknown, rawYaml: string): ProfileEnvList`

- [ ] **Step 1: 编写失败测试（`services/connector/test/profile-config.test.ts`）**

复用 `management.test.ts` 的本地 mock dashboard server 模式，覆盖以下断言：
1. `env.list`：
   - 永不下发 `value` 或 `redacted_value`（验证 `JSON.stringify(result)` 不含 `"secret-preview"` 或任意明文）；
   - 拦截系统安全键（`HERMES_DASHBOARD_SESSION_TOKEN`、`PATH`、`PYTHONPATH`、`LD_PRELOAD`、`HERMES_HOME`、`NODE_OPTIONS`、`SSH_AUTH_SOCK`、`CURL_CA_BUNDLE` 等）不出现在结果中；
   - 排除 `providerKeys()` 托管的服务商密码密钥（`OPENAI_API_KEY`: `{ category: "provider", provider: "openai", is_password: true, is_set: true }`）；
   - **保留**非密码类 `category === "provider"` 变量（如 `AWS_REGION`: `{ category: "provider", provider: "bedrock", is_password: false, is_set: true }`）且不下发其值（**Review Focus #4**）；
   - 保留所有 `is_set === true` 的变量、所有被 `config.yaml` 中 `${ENV_VAR}` 或 `${env:ENV_VAR}` 引用的变量（标记 `referenced_in_config: true`）以及常见内置工具/平台分类变量（如 `telegram`/`discord`/`slack`/`tools`/`search`/`voice`/`memory`/`custom`）。
2. `env.set` / `env.remove`：
   - 拒绝系统安全键（含小写/前后空白变体如 `" path "`、`"ld_preload"`、`"HERMES_DASHBOARD_SESSION_TOKEN"`）、拒绝 `providerKeys()` 托管密钥、拒绝含换行符/空值或超长值（`>4096` 字节），返回 `422` 且不向控制台发 `PUT`/`DELETE`；
   - 正常设置自定义变量 `MY_WEBHOOK_SECRET` 与非密码 provider 变量 `AWS_REGION` 调用 `PUT /api/env?profile=work`，响应仅 `{ ok: true }` 且控制台返回 422 详情时**不回显**写入的密钥值；
   - `env.remove` 调用 `DELETE /api/env?profile=work`。

- [ ] **Step 2: 运行连接器测试确认失败**

Run: `pnpm --filter @hermes-mobile/connector test`
Expected: FAIL（`env.list`/`env.set`/`env.remove` 尚未处理）。

- [ ] **Step 3: 实现 `services/connector/src/profile-env.ts`**

按设计文档 §3.6 落实精确的系统保留键前缀与完整名集合（大小写归一化为大写判断）、`isManagedProviderKey`（与原 `management.ts:97-105` 完全一致）、`${(?:env:)?([A-Za-z_][A-Za-z0-9_]*)}` 引用提取、`validateEnvKey`（正则 `/^[A-Z_][A-Z0-9_]{0,127}$/u` + 禁止前后空白绕过 + 拒绝系统键）、`validateEnvValue`（非空、无 `\0`/`\r`/`\n`、`<= 4096` 字节）与 `buildProfileEnvList`（仅输出 `{ key, category, label?, configured, referenced_in_config }`，绝不携带任何值或预览）。

- [ ] **Step 4: 在 `services/connector/src/management.ts` 与 `index.ts` 接线**

- `management.ts`：`providerKeys()` 复用 `isManagedProviderKey`；将 `'config.patch'` 和 `'env.set'` 加入 line 216 的 `secret` 列表；在 `perform()` 中实现 `env.list`（并发 `GET /env` + `GET /config/raw`）、`env.set`（校验 key/value、查 `GET /env` 拒绝 `isManagedProviderKey`、调 `PUT /env`）、`env.remove`（校验 key、查 `GET /env` 拒绝 `isManagedProviderKey`、调 `DELETE /env`）。
- `index.ts`：在 line 86 `manage && { ... }` 中增加 `'X-Hermes-Mobile-Profile-Config': '1'`。

- [ ] **Step 5: 运行连接器测试与类型检查**

Run: `pnpm --filter @hermes-mobile/connector typecheck && pnpm --filter @hermes-mobile/connector test`
Expected: PASS（含原有 `management.test.ts` 全部通过）。

- [ ] **Step 6: Commit**

```bash
git add services/connector/src/profile-env.ts services/connector/src/management.ts services/connector/src/index.ts services/connector/test/profile-config.test.ts
git commit -m "feat(connector): add profile env management operations"
```

---

### Task 3: Connector `config.read` Schema Aggregation, Redaction & Fallback

**Files:**
- Create: `services/connector/src/profile-config-schema.ts`
- Modify: `services/connector/src/management.ts:309-610`
- Test: `services/connector/test/profile-config.test.ts`

**Interfaces:**
- Consumes: `ConfigNode`, `ConfigPathSegment`, `ConfigSection`, `ProfileConfigDocument` from `@hermes-mobile/protocol`; `load` from `js-yaml`; `object`, `JsonObject` from `./gateway.js`.
- Produces in `services/connector/src/profile-config-schema.ts`:
  - `export const ENV_REF_PATTERN: RegExp`
  - `export function isDelegatedConfigPath(path: readonly ConfigPathSegment[]): "models" | "mcp" | undefined`
  - `export function isInternalConfigPath(path: readonly ConfigPathSegment[]): boolean`
  - `export function isSensitiveConfigKey(path: readonly ConfigPathSegment[], schemaMeta?: JsonObject): boolean`
  - `export function isCredentialedUrl(value: string): boolean`
  - `export function computeConfigRevision(rawYaml: string): string`
  - `export function buildProfileConfigDocument(input: { rawYaml: string; schemaPayload?: unknown; defaultsPayload?: unknown; effectiveConfigPayload?: unknown; anchorMergePaths?: Set<string> }): ProfileConfigDocument`

- [ ] **Step 1: 在 `services/connector/test/profile-config.test.ts` 追加 `config.read` 失败测试**

覆盖以下场景与断言：
1. **原生 schema 归一化（扁平点号字典 & 嵌套树双格式兼容）+ `explicit` vs `customized`**：
   - 当 `config.yaml` 显式写入 `terminal.timeout: 180` 且默认值为 `180` 时：`explicit === true`、`customized === false`；
   - 当 `config.yaml` 写入 `terminal.timeout: 300` 时：`explicit === true`、`customized === true`、`customized_count` 递增；
   - 返回正确的 64 位 hex `revision = sha256(rawYaml)` 与 `schema_source: "hermes"`。
2. **托管区与内部键隔离**：
   - `model.provider`、`model.default`、`model.base_url`、`model.api_key`、`auxiliary`、`mcp_servers` 标为 `delegated`（不返回敏感值）；
   - `model.api_mode` 与 `fallback_model` 正常返回可编辑节点；
   - `_config_version` 等下划线内部键被隐藏不返回。
3. **敏感字段与伪装凭据脱敏（Review Focus #4）**：
   - 明文 `platforms.telegram.bot_token: "123:secret"`、`headers["x-api-key"]: "sk-abc"`、以及含账密/密钥查询参数的 URL（`https://user:pass@proxy.example/v1`、`https://api.example/hook?api_key=xyz`）均返回 `kind: "secret"`, `secret_state: "set"`, `value: undefined`（响应 JSON 绝不含明文）；
   - `${TELEGRAM_TOKEN}` 与 `${env:MY_KEY}` 返回 `kind: "secret"`, `secret_state: "env_ref"`, `env_ref: "${TELEGRAM_TOKEN}"`。
4. **复杂结构、含点号/纯数字键与 `extra` 字段（Review Focus #2）**：
   - `quick_commands["/deploy.prod"]` 与 `plugins["123"]` 的 `path` 分别为 `["quick_commands", "/deploy.prod"]`、`["plugins", "123"]`（均为 `string` 段）；
   - `object_list` 元素的子节点 `path` 使用 `number` 下标段（如 `["hooks", 0, "url"]`），元素内敏感字段同样脱敏；
   - schema 未收录的自定义顶层键（如 `my_plugin: { retries: 3 }`）归入 `id: "extra"` 分组，`source: "extra"`，按值类型推导出 `integer`。
5. **空/纯注释 `config.yaml` 与旧版控制台 404 降级（Review Focus #1）**：
   - `rawYaml: "# profile config\n"` 时返回合法文档、`customized_count === 0`；
   - 当 `/api/config/schema` 和 `/api/config/defaults` 返回 `404` 时，自动回退读取 `/api/config` 并使用内置基础 schema，返回 `schema_source: "fallback"` 且仍能编辑所有已有字段。
6. **YAML merge key 锚点只读保护**：
   - 含 `<<: *http_defaults` 的节点标注 `anchor_readonly: true`。

- [ ] **Step 2: 运行测试确认失败**

Run: `pnpm --filter @hermes-mobile/connector test`
Expected: FAIL（`config.read` 尚未实现）。

- [ ] **Step 3: 实现 `services/connector/src/profile-config-schema.ts`**

关键实现要点：
- 内置一份精炼的 fallback schema（覆盖 `agent`、`terminal`、`approvals`、`security`/`deny`、`memory`/`compression`、`skills`、`display`、`logging`、`database`、`platforms`、`quick_commands`、`fallback_model` 常见字段与枚举）。
- 兼容解析上游 `/api/config/schema` 两种常见形态：顶层扁平点号字典（`{ "terminal.backend": { type, enum, default, category, description } }` 或包装在 `{ fields: ... }`）与嵌套树（`{ sections / properties }`）。
- 用 `js-yaml` `load` 解析 `rawYaml`（`null`/空文档视为 `{}`，非对象抛错）；检测原始文本中的 merge key 锚点路径（在 Task 4 引入 `yaml` AST 后亦可共用检测函数，或在当前先用轻量扫描/后续复用）。
- 脱敏优先级：先识别 `${ENV_VAR}`，再按 schema 敏感标记、大小写无关键名正则、headers 下认证键与 `isCredentialedUrl`（含 `username`/`password` 或敏感查询参数名 `api_key`/`token`/`secret`/`key`/`password`/`access_token`/`auth`）统一转为 `secret`。
- `customized` 按 `deepEqual(explicitValue, defaultValue)` 取反计算（无 `default_value`、`source === "extra"` 或明文 `secret_state === "set"` 时以 `explicit === true` 为准）；托管区（`models` / `mcp`）固定输出跳转节保证入口一致。

- [ ] **Step 4: 在 `services/connector/src/management.ts` 接入 `config.read`**

在 `perform()` 新增 `case 'config.read':`：校验 `fields(input, [])`，并发请求 `GET /config/raw`（必需）、`GET /config/schema`（404 吞为 `undefined`）、`GET /config/defaults`（404 时降级请求 `GET /config` 仅作有效值/默认参考），返回 `buildProfileConfigDocument(...)`。

- [ ] **Step 5: 运行连接器测试与类型检查**

Run: `pnpm --filter @hermes-mobile/connector typecheck && pnpm --filter @hermes-mobile/connector test`
Expected: PASS

- [ ] **Step 6: Commit**

```bash
git add services/connector/src/profile-config-schema.ts services/connector/src/management.ts services/connector/test/profile-config.test.ts
git commit -m "feat(connector): add profile config.read aggregation and redaction"
```

---

### Task 4: Connector `config.patch` Validation, Revision Conflict & Hybrid YAML AST Write-back

**Files:**
- Modify: `services/connector/package.json`（`devDependencies` 新增 `"yaml": "2.9.1"`）
- Create: `services/connector/src/profile-config-patch.ts`
- Modify: `services/connector/src/profile-config-schema.ts`（接入 `yaml` AST 精确检测 `<<` merge key 路径）
- Modify: `services/connector/src/management.ts:309-610`
- Test: `services/connector/test/profile-config.test.ts`

**Interfaces:**
- Consumes: `ConfigPatchOperation`, `ProfileConfigPatch`, `ProfileConfigPatchResult` from `@hermes-mobile/protocol`; `parseDocument`, `isMap`, `isSeq`, `isPair`, `isScalar`, `isAlias` from `yaml`; `isDelegatedConfigPath`, `isInternalConfigPath`, `computeConfigRevision` from `./profile-config-schema.js`.
- Produces in `services/connector/src/profile-config-patch.ts`:
  - `export function validateConfigPatch(input: unknown, onInvalid: (message: string) => never): ProfileConfigPatch`
  - `export function findAnchorMergePaths(rawYaml: string): Set<string>`
  - `export function shouldUseRawYamlWrite(changes: readonly ConfigPatchOperation[], rawYaml: string): boolean`
  - `export function buildPartialConfigMerge(changes: readonly ConfigPatchOperation[]): Record<string, unknown>`
  - `export function applyConfigPatchToYaml(rawYaml: string, changes: readonly ConfigPatchOperation[], onConflict: (message: string) => never, onInvalid: (message: string) => never): string`

- [ ] **Step 1: 为 `services/connector` 添加 `yaml@2.9.1` 依赖并离线链接**

在 `services/connector/package.json` 的 `devDependencies` 添加 `"yaml": "2.9.1"`（该版本已存在于根 `pnpm-lock.yaml`），运行：
Run: `pnpm install --offline`（若需更新 workspace 映射行则 `pnpm install --prefer-offline`）

- [ ] **Step 2: 在 `services/connector/test/profile-config.test.ts` 追加 `config.patch` 失败测试**

覆盖以下场景与断言：
1. **纯普通映射赋值走 `PUT /api/config?profile=work`**：
   - 修改 `terminal.timeout` 和 `agent.max_turns` 时仅调用 `PUT /api/config?profile=work`，请求体为 `{ config: { terminal: { timeout: 300 }, agent: { max_turns: 80 } } }`，返回 `{ ok: true, revision, restart_required }`。
2. **含 `unset` / `clear_secret` 走注释保留 YAML AST 写回 `PUT /api/config/raw?profile=work`**：
   - 原始 YAML 含头部注释、行尾注释、未触碰的 `platforms.telegram.bot_token: "raw-secret"` 与 `${ENV_VAR}`；
   - 执行 `unset` 恢复默认并同时 `set` 另一字段后，写回的 YAML 保留全部注释与未触碰明文密钥及 `${ENV_VAR}`，目标键已删除且空父映射被清理。
3. **空/纯注释 `config.yaml` 首次写入保留注释（Review Focus #1）**：
   - 原始 YAML 为 `# 我的配置\n`，写入 `display.compact: true` 后头部注释仍在且 YAML 合法。
4. **`object_list` 混合元素内更新 + 降序删除 + 追加且保护未触碰 `secret`（Review Focus #3）**：
   - 原始 YAML 的 `hooks` 数组含 3 个对象（第 0 项待删、第 1 项含未触碰 `token: "keep-me-1"`、第 2 项含 `token: "keep-me-2"` 与注释且修改 `timeout: 30`）；
   - 单次 `config.patch` 同时发 `{ op: "set", path: ["hooks", 2, "timeout"], value: 30 }`、`{ op: "list_remove", path: ["hooks"], index: 0 }`、`{ op: "list_append", path: ["hooks"], value: { name: "new", timeout: 10 } }`；
   - 验证走 `PUT /api/config/raw`，结果数组长度 3：原第 1 项保留 `keep-me-1`、原第 2 项 `timeout === 30` 且保留 `keep-me-2` 与注释、新项在末尾。
5. **含点号键与纯数字字符串键在动态映射中安全读写（Review Focus #2）**：
   - 写入 `path: ["quick_commands", "/deploy.prod", "type"]` 与 `path: ["plugins", "123", "enabled"]` 时生成正确嵌套映射，不拆点号、不把 `"123"` 当数组。
6. **并发冲突（409）、旧版 `PUT /api/config/raw` 返回 404、锚点只读保护与安全校验（Review Focus #5）**：
   - `revision` 不匹配当前文件 → 返回 `409` 且不发任何 `PUT`；
   - `PUT /api/config/raw` 返回 `404` → 返回明确中文升级提示（不静默降级有损写入）；
   - 修改依赖 `<<: *anchor` 的路径 → 返回 `409`；
   - 原型污染键（`__proto__`、`constructor`、`prototype`）、托管路径（`model.provider`、`auxiliary.vision.model`、`mcp_servers.weather.url`）、`_config_version` → 返回 `422`；
   - `set_secret` 遇到控制台 422 时错误详情不回显新密钥；
   - 确认 `management.test.ts` 中 `"config.raw"` 依然被拒绝。

- [ ] **Step 3: 运行测试确认失败**

Run: `pnpm --filter @hermes-mobile/connector test`
Expected: FAIL（`config.patch` 尚未实现）。

- [ ] **Step 4: 实现 `services/connector/src/profile-config-patch.ts` 并接入 `management.ts`**

关键实现要点：
- `validateConfigPatch`：校验 64 位 hex `revision`、`changes`（1～200 条）、路径深度（1～12）、字符串段禁止原型污染/NUL/托管路径/`_` 内部键、`number` 段必须为非负安全整数；`set_secret` 校验非空字符串且无 NUL（`<= 4096` 字节）；`list_remove` 校验非负安全整数 `index`。
- `findAnchorMergePaths`：使用 `yaml` v2 `parseDocument(rawYaml, { merge: false })` 遍历映射节点，收集包含 `<<` merge pair 的路径前缀集合（并在 `profile-config-schema.ts` 中复用）。
- `shouldUseRawYamlWrite`：当存在 `unset`、`clear_secret`、`list_append`、`list_remove`、含 `number` 下标段、或空/纯注释原文件（防止 `PUT /api/config` 丢失文件头注释）或存在自定义 `extra` 键时返回 `true`（纯标准映射 `set`/`set_secret` 走 `PUT /api/config`）。
- `applyConfigPatchToYaml`：用 `parseDocument(rawYaml, { merge: false, keepSourceTokens: true })` 解析，空文档初始化空 `YAMLMap`（保留 `doc.commentBefore` / `doc.comment`）；校验无操作命中 `<<` merge 节点；按「1. 所有字段级 `set`/`set_secret`/`unset`/`clear_secret` → 2. 按 `index` 降序执行 `list_remove` → 3. 按提交顺序执行 `list_append`」执行，删除键后向上清理因本次删除变空的普通中间映射；最终 `doc.toString()` 输出并验证可重新解析。
- 在 `management.ts` 接入 `case 'config.patch':`：校验入参 → 拉最新 `GET /config/raw` 比对 `revision`（不匹配抛 `Refusal(409, '主机上的配置文件已更新，请刷新后再保存。')`）→ 按 `shouldUseRawYamlWrite` 走 `PUT /config` 或 `PUT /config/raw`（404 抛 `Refusal(409, '当前 Hermes 控制台版本不支持删除配置键或恢复默认，请升级 Hermes Agent 后重试。')`）→ 复读 `GET /config/raw` 计算最新 `revision` 并汇总 `restart_required` 返回。

- [ ] **Step 5: 运行连接器类型检查、测试与打包验证**

Run: `pnpm --filter @hermes-mobile/connector typecheck && pnpm --filter @hermes-mobile/connector test && pnpm --filter @hermes-mobile/connector build`
Expected: PASS（且 `dist/main.cjs` 正常打包 `yaml` 无报错）。

- [ ] **Step 6: Commit**

```bash
git add services/connector/package.json pnpm-lock.yaml services/connector/src/profile-config-schema.ts services/connector/src/profile-config-patch.ts services/connector/src/management.ts services/connector/test/profile-config.test.ts
git commit -m "feat(connector): add config.patch with revision guard and YAML AST write-back"
```

---

### Task 5: Mobile Chinese Dictionary, Search/Filter & Recursive Draft Diff Engine

**Files:**
- Create: `apps/mobile/src/manage/config-i18n.ts`
- Create: `apps/mobile/src/manage/config-draft.ts`
- Create: `apps/mobile/test/profile-config.test.cjs`

**Interfaces:**
- Consumes: `ConfigNode`, `ConfigPatchOperation`, `ConfigPathSegment`, `ConfigSection`, `ProfileConfigDocument` from `@hermes-mobile/protocol`; `IconName` from `../ui/theme`.
- Produces in `apps/mobile/src/manage/config-i18n.ts`:
  - `export type SectionTier = "common" | "delegated" | "advanced" | "extra";`
  - `export function sectionDisplay(section: ConfigSection): { title: string; icon: IconName; tier: SectionTier; order: number }`
  - `export function fieldTitle(node: Pick<ConfigNode, "key" | "path" | "title">): string`
  - `export function optionLabel(node: Pick<ConfigNode, "key" | "path">, value: string): string`
  - `export function envCategoryLabel(category: string): string`
  - `export function formatConfigPath(path: readonly ConfigPathSegment[]): string`
  - `export function formatDefaultValue(node: ConfigNode): string | undefined`
  - `export function groupSectionsByTier(sections: readonly ConfigSection[], onlyCustomized: boolean): { tier: SectionTier; title: string; sections: ConfigSection[] }[]`
  - `export interface ConfigSearchHit { sectionId: string; sectionTitle: string; node: ConfigNode; breadcrumb: string[] }`
  - `export function searchConfigNodes(sections: readonly ConfigSection[], query: string, onlyCustomized: boolean): ConfigSearchHit[]`
- Produces in `apps/mobile/src/manage/config-draft.ts`:
  - `export interface SectionDraft { values: Map<string, unknown>; unsets: Set<string>; secrets: Map<string, { action: "set"; value: string } | { action: "clear" }>; addedMapKeys: Map<string, { key: string; node: ConfigNode }[]>; removedMapKeys: Set<string>; appendedItems: Map<string, Record<string, unknown>[]>; removedIndices: Map<string, Set<number>>; }`
  - `export function pathKey(path: readonly ConfigPathSegment[]): string`
  - `export function createSectionDraft(): SectionDraft`
  - `export function setDraftValue(draft: SectionDraft, path: readonly ConfigPathSegment[], value: unknown, original: ConfigNode): SectionDraft`
  - `export function markDraftUnset(draft: SectionDraft, path: readonly ConfigPathSegment[]): SectionDraft`
  - `export function setDraftSecret(draft: SectionDraft, path: readonly ConfigPathSegment[], value: string): SectionDraft`
  - `export function clearDraftSecret(draft: SectionDraft, path: readonly ConfigPathSegment[]): SectionDraft`
  - `export function addDraftMapEntry(draft: SectionDraft, mapPath: readonly ConfigPathSegment[], key: string, node: ConfigNode): SectionDraft`
  - `export function removeDraftMapEntry(draft: SectionDraft, mapPath: readonly ConfigPathSegment[], key: string, isOriginal: boolean): SectionDraft`
  - `export function appendDraftListItem(draft: SectionDraft, listPath: readonly ConfigPathSegment[], item: Record<string, unknown>): SectionDraft`
  - `export function removeDraftListItem(draft: SectionDraft, listPath: readonly ConfigPathSegment[], index: number, isOriginal: boolean): SectionDraft`
  - `export function hasDraftChanges(draft: SectionDraft): boolean`
  - `export function buildConfigPatchChanges(section: ConfigSection, draft: SectionDraft): ConfigPatchOperation[]`

- [ ] **Step 1: 编写纯逻辑失败测试（`apps/mobile/test/profile-config.test.cjs`）**

使用仓库统一的 `ts.transpileModule` 加载器，断言：
1. **中文化与排序分组**：高频区（`agent`、`terminal`、`approvals`、`memory`/`compression`、`skills`、`display`）归入 `common` 且排序前置；`models`/`mcp` 归入 `delegated`；`logging`/`database`/`platforms`/`quick_commands` 归入 `advanced`；`extra` 归入 `extra`；未收录字段如 `custom_retry_delay` 兜底格式化为可读标题。
2. **搜索与「已自定义」筛选**：搜 `"max_turns"` 与搜 `"最大轮数"` 均命中 `agent.max_turns`；开启 `onlyCustomized: true` 仅保留 `customized === true` 的分组和命中项。
3. **草稿 diff 精确性（Review Focus #2 & #3）**：
   - 未触碰的 `secret` 字段绝不生成任何 patch 操作；
   - 修改 `secret` 生成 `set_secret`；清除生成 `clear_secret`；点击恢复默认生成 `unset`；把标量改回原始值后 `hasDraftChanges === false`；
   - 动态字典新增含点号键 `"/deploy.prod"` 或纯数字键 `"123"`，生成精确 `string` 路径段；
   - `object_list` 同时修改原第 2 项的 `timeout`、删除原第 0 项、追加 1 个新元素时，生成元素级 `{ op: "set", path: ["hooks", 2, "timeout"], value: 30 }`、`{ op: "list_remove", path: ["hooks"], index: 0 }`、`{ op: "list_append", path: ["hooks"], value: ... }`，不整表覆盖且保留未触碰 `secret`。

- [ ] **Step 2: 运行移动端测试确认失败**

Run: `pnpm --filter @hermes-mobile/mobile test`
Expected: FAIL（模块不存在）。

- [ ] **Step 3: 实现 `apps/mobile/src/manage/config-i18n.ts` 与 `apps/mobile/src/manage/config-draft.ts`**

- `pathKey(path)` 使用 `JSON.stringify(path)` 严格区分 `["plugins", "123"]` 与 `["hooks", 123]` 及含点号键，杜绝字符串拼接碰撞。
- `config-i18n.ts` 收录 Hermes 主流分组、常用字段、常用枚举值（`manual`/`smart`/`deny`/`local`/`docker`/`modal`/`daytona`/`ssh`/`wal`/`delete`/`DEBUG`/`INFO`/`WARNING`/`ERROR` 等）和 `.env` 分类的中文词典；图标只使用 `apps/mobile/src/ui/theme.tsx` 已存在的 `IconName`。

- [ ] **Step 4: 运行移动端类型检查与测试**

Run: `pnpm --filter @hermes-mobile/mobile typecheck && pnpm --filter @hermes-mobile/mobile test`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add apps/mobile/src/manage/config-i18n.ts apps/mobile/src/manage/config-draft.ts apps/mobile/test/profile-config.test.cjs
git commit -m "feat(mobile): add profile config Chinese dictionary and draft diff engine"
```

---

### Task 6: Mobile `ProfileConfig`, `ConfigSectionEditor` & `ProfileEnvScreen` UI

**Files:**
- Create: `apps/mobile/src/manage/config-env.tsx`
- Create: `apps/mobile/src/manage/config-editor.tsx`
- Create: `apps/mobile/src/manage/config.tsx`
- Test: `apps/mobile/test/profile-config.test.cjs`

**Interfaces:**
- Consumes: `ProfileConfigDocument`, `ProfileConfigPatchResult`, `ProfileEnvEntry`, `ProfileEnvList` from `@hermes-mobile/protocol`; `config-i18n.ts`; `config-draft.ts`; `ManageCall`, `ManagementLayout`, `ManagementHeader`, `FormHeader`, `Group`, `Row`, `EditField`, `Toggle`, `Confirm`, `DataState`, `ActionState`, `useManagementData`, `useManagementAction`, `useManagementContext`, `mono` from `./shared`; `ComposerSheet`, `PickerRow` from `../chat/composer-menu`; `useAlert` from `../ui/alerts`; `Action`, `EmptyState`, `Field`, `Icon`, `Notice`, `SectionLabel`, `useTheme` from `../ui/theme`.
- Produces:
  - `export function ProfileEnvScreen(props: { call: ManageCall; onBack: () => void; onOpenProviderKeys?: () => void }): React.JSX.Element`
  - `export function ConfigSectionEditor(props: { call: ManageCall; revision: string; section: ConfigSection; initialPath?: ConfigPathSegment[]; onBack: () => void; onSaved: (result: ProfileConfigPatchResult) => Promise<void>; onConflict: () => Promise<void>; onOpenDelegated?: (target: "models" | "mcp") => void }): React.JSX.Element`
  - `export function ProfileConfig(props: { call: ManageCall; profileSelector?: ReactNode; onOpenPage?: (page: "models" | "mcp", options?: { view?: "keys" }) => void }): React.JSX.Element`

- [ ] **Step 1: 在 `apps/mobile/test/profile-config.test.cjs` 追加 UI 交互失败测试**

沿用 `model-management.test.cjs` 的轻量挂载风格，覆盖以下行为断言：
1. **主页面浏览、搜索与筛选**：
   - 渲染 `profileSelector`、搜索栏、`全部` / `已自定义 (N)` 筛选胶囊、常用配置/专属管理/凭据与进阶/其他配置分区；
   - 行内无冗长二级描述，仅展示中文名、计数与箭头；
   - 点击「模型与辅助模型」触发 `onOpenPage("models")`；点击「MCP 服务器」触发 `onOpenPage("mcp")`；
   - 搜索关键词 `max_turns` 直接展示匹配字段，点击可直达对应分组。
2. **分组编辑、极简 `ⓘ` 详情与恢复默认、未保存返回保护（Review Focus #5）**：
   - 进入「终端与沙箱」后，修改数值字段并打开某已显式字段的 `ⓘ` 浮层，确认展示原始 YAML 路径、默认值、Hermes 说明与「恢复默认」按钮；
   - 未保存时点击「取消」或触发 `onRequestBackChange` 返回处理器时弹出 `alert.alert("放弃未保存的更改？", ...)`，未确认前不退出；
   - 点击「保存」发送最小增量 `config.patch`（含 `revision`），保存成功触发 `haptic("success")`；若返回 `restart_required: true` 展示重启提示；
   - 遇到 `ApiError(409)` 时展示冲突提示与一键「刷新配置」按钮。
3. **递归钻取与 `secret` 控件**：
   - 嵌套 `object` / `map` / `object_list` 可点进子页修改并返回保留草稿，最终在顶层分组点「保存」一次提交；
   - `secret` 字段未设置/已设置均不展示明文，支持 `${ENV_VAR}` 展示与密码框只写覆盖/清除；`anchor_readonly` 节点只读不可编辑。
4. **`.env` 环境变量子页**：
   - 渲染「服务商 API 密钥」跳转行（点击触发 `onOpenPage("models", { view: "keys" })`）；
   - 按「配置已引用 / 工具与平台 / 自定义」展示键名与「已设置 / 未设置」；
   - 新建变量校验大写键名、值使用 `secureTextEntry`，保存调用 `env.set`；已有变量可只写覆盖或经 `Confirm` 调用 `env.remove`。

- [ ] **Step 2: 运行测试确认失败**

Run: `pnpm --filter @hermes-mobile/mobile test`
Expected: FAIL（UI 组件尚未创建）。

- [ ] **Step 3: 实现 `config-env.tsx`、`config-editor.tsx` 与 `config.tsx`**

关键 UI 规范：
- 严格遵循 `AGENTS.md`：全中文、主界面不堆二级描述，通过 `SectionLabel` 分区、`·` 已自定义轻标记、输入框 `placeholder` 默认值、枚举胶囊与 `ⓘ` 按需详情 `ComposerSheet` 表达信息。
- `ConfigSectionEditor` 注册 `onRequestBackChange`：深层子页返回上一级；顶层分组有脏草稿时弹 `useAlert()` 确认；提交中（`action.busy`）拦截返回与重复提交。
- `ProfileConfig` 加载 `config.read`（和用于计数展示的可选/按需 `env.list`），点击「环境变量」进入 `ProfileEnvScreen`；切换档案由外层 `key={profile.profile_id}` 重置状态；409 冲突时提示并提供「刷新配置」按钮。

- [ ] **Step 4: 运行移动端类型检查、Lint 与测试**

Run: `pnpm --filter @hermes-mobile/mobile typecheck && pnpm --filter @hermes-mobile/mobile test && pnpm --filter @hermes-mobile/mobile lint`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add apps/mobile/src/manage/config-env.tsx apps/mobile/src/manage/config-editor.tsx apps/mobile/src/manage/config.tsx apps/mobile/test/profile-config.test.cjs
git commit -m "feat(mobile): add visual profile config and env editor screens"
```

---

### Task 7: Mobile Navigation Integration, Profile Shortcut & Full-Repo Verification

**Files:**
- Modify: `apps/mobile/src/manage/models.tsx:28-36`
- Modify: `apps/mobile/src/manage/index.tsx:15-23,54-69`
- Modify: `apps/mobile/src/profiles/settings.tsx:14-31,33-95`
- Modify: `apps/mobile/src/app/[page].tsx:5`
- Modify: `apps/mobile/src/workspace-screen.tsx:36-43,134-138,194-229,513-518,606`
- Test: `apps/mobile/test/management-haptics.test.cjs`, `apps/mobile/test/navigation.test.cjs`, `apps/mobile/test/profile-settings.test.cjs`

**Interfaces:**
- Consumes: `ProfileConfig` from `./config`.
- Modifies:
  - `Models` props: 新增可选 `initialView?: "keys"`（默认 `undefined`，初始化 `credentials` 状态为 `initialView === "keys"`）。
  - `ManagementPage`: 包含 `"config"`。
  - `ManagementScreen` props: 新增可选 `initialView?: "keys"` 与 `onOpenPage?: (page: ManagementPage, options?: { view?: "keys" }) => void`。
  - `ProfileSettings` props: 新增可选 `onOpenConfig?: (profileId: string) => void`。

- [ ] **Step 1: 更新现有导航与配置档案测试（先写断言确认失败）**

1. `apps/mobile/test/navigation.test.cjs`：在有效二级页面数组加入 `{ page: "config" }`。
2. `apps/mobile/test/management-haptics.test.cjs`：在 mock 模块列表加入 `"./config"`，并在管理菜单测试中验证存在 `title === "配置文件"` 且点击回调 `"config"`。
3. `apps/mobile/test/profile-settings.test.cjs`：新增测试验证 `ProfileEditor` 在传入 `onOpenConfig` 时渲染「编辑 Hermes 配置」入口，点击后调用 `onOpenConfig("work")` 并关闭弹窗，且在保存/选图 `busy` 时禁用。

- [ ] **Step 2: 运行移动端测试确认失败**

Run: `pnpm --filter @hermes-mobile/mobile test`
Expected: FAIL（`"config"` 路由被重定向、`ManagementMenu` 尚无「配置文件」、`ProfileEditor` 尚无入口）。

- [ ] **Step 3: 完成移动端导航与入口接线**

- `apps/mobile/src/app/[page].tsx`：在 `pages` 数组加入 `"config"`。
- `apps/mobile/src/manage/models.tsx`：接受可选 `initialView?: "keys"` 并初始化 `useState(initialView === "keys")`。
- `apps/mobile/src/manage/index.tsx`：在 `pages` 注册 `config: { title: "配置文件", summary: "管理配置参数与环境变量", icon: "settings", Screen: ProfileConfig }`，并将 `pages` 的 `satisfies` 屏幕 props 类型扩展为 `{ call: ManageCall; profileSelector?: ReactNode; onOpenPage?: (page: "models" | "mcp", options?: { view?: "keys" }) => void }`；在 `ManagementScreen` 透传 `initialView` 与 `onOpenPage`。
- `apps/mobile/src/profiles/settings.tsx`：`ProfileSettings` 与 `ProfileEditor` 接受可选 `onOpenConfig?: (id: string) => void`，在表单底部（保存按钮下方分隔区）渲染「编辑 Hermes 配置」动作行（`busy` 时禁用，点击关闭弹窗并调用 `onOpenConfig(profile.profile_id)`）。
- `apps/mobile/src/workspace-screen.tsx`：
  - `WorkspaceParams` 新增 `view?: string`；`pageTitle` 补充 `settingsPage === "config" ? "配置文件" : ...`；
  - `closeManagement` 检查上一路由若为 `"manage"` 或 `"profiles"` 则 `router.back()`，使从「配置档案」直达后能自然退回「配置档案」；
  - 通用化 `modelPageBack` / `BackHandler` 以同时接管 `params.page === "models"` 和 `params.page === "config"` 的 Android 物理返回；
  - `ManagementScreen` 为 `"config"` 传入 `profileSelector` 与 `onOpenPage`（跳转到 `models` / `models?view=keys` / `mcp`），为 `"models"` 传入 `initialView={params.view === "keys" ? "keys" : undefined}`；
  - `ProfileSettings` 传入 `onOpenConfig={(id) => { setProfileId(id); showPage("config"); }}`。

- [ ] **Step 4: 运行全仓库验证**

Run:
- `pnpm typecheck`
- `pnpm test`
- `pnpm --filter @hermes-mobile/mobile lint`
- `pnpm --filter @hermes-mobile/connector build`

Expected: 全部命令 exit 0，无报错或未处理告警。

- [ ] **Step 5: Commit**

```bash
git add apps/mobile/src/manage/models.tsx apps/mobile/src/manage/index.tsx apps/mobile/src/profiles/settings.tsx apps/mobile/src/app/\[page\].tsx apps/mobile/src/workspace-screen.tsx apps/mobile/test/management-haptics.test.cjs apps/mobile/test/navigation.test.cjs apps/mobile/test/profile-settings.test.cjs
git commit -m "feat(mobile): wire profile config navigation and profile editor shortcut"
```
