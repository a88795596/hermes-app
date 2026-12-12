# Hermes 移动端个人版联调约定

首个可运行版本沿用 iOS／Android → Fastify BFF ← 出站连接器 → Hermes 网关。PostgreSQL 持久化云端数据，手机 SQLite 保存缓存与待发文本，连接器的 SQLite 保存命令结果。个人版 BFF 使用单账户和管理员配对令牌，按设备发放和撤销不透明会话凭据。移动端通过 WSS 接收变更通知，再通过 HTTP 拉取目录和话题最近页。应用回到前台或 WebSocket 重新连接时也会补拉。

以下 TypeScript 类型由 `@hermes-mobile/protocol` 导出，所有字段使用下划线命名法。UUID 由发起方生成并保持不变。上游标识按不透明字符串原样保存。

## 移动端 HTTP 接口

统一前缀 `/mobile/v1`。成功 `{data,request_id,server_time}`，错误 `{error:{code,message,retryable},request_id}`。除配对外用 `Authorization: Bearer <token>`。

| 请求 | 请求体或响应数据 |
| --- | --- |
| POST /pairings/redeem | `{pairing_token,device_name}` → `{token,device_id}` |
| DELETE /auth/session | 撤销自己的凭据，204 |
| GET /profiles | `Profile[]`，通过 BFF 的 `HERMES_PROFILES` 配置。值为逗号分隔的真实配置档案名称，默认为 `default` |
| PUT /profiles/:id/preferences | `{alias?:string\|null,avatar?:AttachmentUpload\|null,is_default?:boolean}` → 更新后的全部 `Profile[]`，省略字段保持原值 |
| GET /profiles/:id/avatar?v=… | 当前头像图片字节，需要设备令牌；URL 中的内容摘要随头像更换而变化 |
| GET /status | `connector_online` 与可用能力。存在 `directory_v2:true` 时使用以下目录、搜索、回执与诊断接口。 |
| GET /health | 设备鉴权后返回 `ServiceHealth`，含数据库、连接器心跳、待确认命令与推送队列。无前缀的 `/health` 和 `/ready` 分别检查进程、数据库就绪状态。 |
| GET /directory | `WorkspaceDirectory` 包含档案、未归档话题、归档 ID 列表、收件箱 ID 与档案 ID 索引。 |
| GET /directory/topics | 仅返回活动话题列表。可选的 `activity` 表示排队、运行、等待、失败或完成，`last_submission_id` 标识最近的用户提交。 |
| POST /directory/archives | `{ids}` → 按请求顺序返回可见归档，最多 40 个 ID。 |
| POST /inbox/summaries | `{ids}` → 按请求顺序返回最多 40 条可见摘要，正文截取前 240 个字符。 |
| GET /inbox/:id | 单条完整 `InboxItem`。 |
| GET /topics/:id/submissions/:submission | 按提交 ID 取用户消息投影，供窗口外重试确认。 |
| POST /messages/search | `{query,profile_id?,archived?,before?}` → `MessageSearchPage`。字面子串匹配，活动标题在客户端筛选。先返回归档标题，再按消息位置倒序返回正文片段。每类每页最多 40 条，`next_cursor` 原样用作下次的 `before`。 |
| GET /topics | `Topic[]` 按 `updated_at` 倒序。默认仅返回未归档话题，`?include_archived=true` 返回全部。 |
| POST /topics | `{request_id,profile_id,title?}` → `Topic`，幂等 202。省略标题时先显示首条消息的预览，再同步 Hermes 原生标题。 |
| GET /topics/:id | `{topic:Topic,messages:Message[],controls:Control[]}` |
| GET /topics/:id?recent=1 | 普通话题与无限会话流首屏。返回当前话题最近 40 条消息、控制请求和 `history_cursor`。游标为 `null` 表示已到最早记录。 |
| GET /topics/:id/history?before=… | 用上次响应的游标取当前话题更早的最多 40 条消息。返回 `{messages,next_cursor}`，每页从旧到新排列。到达本话题第一条消息时，`next_cursor` 为 `null`。 |
| PUT /topics/:id/archive | `{archived:boolean}` → `Topic`。重复设置同一状态安全，保留原会话和消息。 |
| POST /topics/:id/submissions | `{submission_id,text,attachments?:{name,mime,size,content_base64}[]}` → `Message` 用户气泡，幂等 202。有附件时可传空正文。 |
| POST /topics/:id/interrupt | `{request_id,submission_id}` → `{status:"accepted"}`，幂等 202 |
| GET /topics/:id/commands | 返回当前话题连接的命令目录，包含别名、参数提示、支持状态和不可用原因。 |
| POST /topics/:id/command-requests | `{request_id,command,approval?,confirmation_id?}` → `{status:"pending"}`，幂等 202。单次批准用新的 `request_id` 引用原确认请求。 |
| GET /topics/:id/command-requests/:requestId | 查询 `pending`、`ok`、`error` 或 `unknown`。成功回执的 `native_result` 包含命令输出及适用的确认提示或会话变更。 |
| POST /topics/:id/model-requests | `{request_id}` 请求目录，`{request_id,provider,model,global?,confirm?}` 选择模型。`global:true` 同时设为当前 profile 默认模型，省略或 `false` 仅影响当前会话。幂等 202 |
| GET /topics/:id/model-requests/:requestId | 查询模型请求的 `pending`、`ok`、`error` 或 `unknown` 状态。成功时返回目录、选择结果或 Hermes 确认提示 |
| POST /topics/:id/reasoning-requests | `{request_id,effort}` 切换思考强度；`effort:null` 恢复默认。幂等 202 |
| GET /topics/:id/reasoning-requests/:requestId | 查询切换的 `pending`、`ok`、`error` 或 `unknown` 状态 |
| POST /controls/:id/responses | `{response_id,answer}` → `{status:"responding"}`，幂等 202 |
| GET /inbox | `InboxItem[]` |
| GET/HEAD /attachments/:id | 已被可见消息或收件箱引用的文件字节，需要设备令牌。支持单个 `Range: bytes=…`，返回 206 或不可满足时的 416。 |
| PUT/DELETE /devices/current/push-registration | PUT 提交 `{token}` 注册 Expo 推送令牌，DELETE 移除，均返回 204 |
| POST /ws-tickets | `{ticket:string}`，短时单次 |
| GET /events?ticket=… | WS，服务端仅发 `{type:"changed",topic_id?:string}` 和连接就绪变更。移动端重新拉取受影响数据。握手 URL 不写日志。 |

Expo 通知载荷 `PushNotificationData` 为 `{inbox_id}` 或 `{topic_id,message_id}`。会话首次进入成功 `final` 时按提交和设备排队；发送时优先定位该轮可见的最终助手消息，没有可见回复则定位用户消息。收件箱与会话通知共用投递重试，点击后客户端在路由就绪、配对有效时读取目标并导航。打开收件箱详情会在当前配对设备记录已读，从推送进入详情也一样。“全部已读”标记当前档案筛选中的未读消息，顶栏和底部标签显示所有档案的未读总数。

话题 `Topic` 的结构为 `{topic_id,profile_id,title,status:"creating"|"ready"|"error",error?:string}`。配置档案 `Profile` 的结构为 `{profile_id,label,alias?:string,avatar_url?:string,is_default?:boolean}`，`label` 保留 Hermes 原始配置档案名。消息 `Message` 的结构为 `{message_id,role:"user"|"assistant",text,status:"accepted"|"queued"|"streaming"|"final"|"failed"|"unknown"|"cancelled",submission_id?:string,error?:string}`。交互 `Control` 的结构为 `{control_id,kind:"approval"|"clarify",prompt,choices:string[],status:"pending"|"responding"|"closed"|"unknown",submission_id?,after_message_id?,multi_select?,approval?,answer?,error?}`。收件箱条目 `InboxItem` 的结构为 `{inbox_id,profile_id,title,text,created_at}`。旧版服务端或移动端缓存可能缺少 `profile_id`、`title`；新版响应从已保存的配置档案补齐 `profile_id`，无标题时从正文首个非空行生成简短标题，原始 `text` 不变。

档案个性化设置只作用于 Hermes 移动端渠道，并在同一 BFF 的全部设备间共享。别名去除首尾空白后最多 64 个 Unicode 字符，空白字符串或 `null` 清除别名。头像请求复用 `AttachmentUpload` 的 `{name,mime,size,content_base64}`，支持 JPEG、PNG、GIF 和 WebP，最多 2 MiB；`avatar:null` 清除头像。设置 `is_default:true` 会原子取消其他档案的首页默认标记；`false` 只取消当前档案。没有有效默认档案时客户端选择首个可用档案。设置独立持久化于 BFF，Connector 同步和重启均不覆盖，写入后通过 `changed` 通知各设备刷新。

插件可调用 `PUT /internal/profiles/v1/avatar`，使用连接器令牌或独立收件箱投递令牌，JSON 为 `{profile_ref,avatar:AttachmentUpload}`，成功返回 `{data:Profile,request_id,server_time}`。目标必须在 `HERMES_PROFILES` 中；此接口仅更新头像，不改变别名或首页默认值。图片字节复用移动端上传校验，凭证不得传给图片 URL；设备读取头像仍使用自己的 Bearer 令牌。反向代理须转发此路径并允许约 3 MiB 的 JSON 请求。

话题包含 ISO 8601 格式的 `created_at`、`updated_at` 与布尔值 `archived`，旧缓存可能缺少这些字段。归档状态的变化不计入 `updated_at`。话题可附带已确认的 `reasoning_effort`（缺省时使用 Hermes 的默认设置），或 `reasoning_status:"pending"|"unknown"`。

`GET /status` 同时返回当前连接器是否声明 `reasoning_supported` 和 `attachments_supported`。消息与收件箱的 `attachments` 仅含 `{name,mime,size,attachment_id?}` 元数据。Hermes 发送的文件必须包含 `attachment_id`，历史用户上传的附件可缺省该字段。有附件时正文可为空，收件箱的自动标题和推送预览回退到首个附件名。

移动端只使用 `/submissions`，不发送模式、运行目标或代次。BFF 在内部 `submit` 命令中加入 `steer_if_running:true`；此策略标记不参与 HTTP 请求幂等比较或连接器命令摘要，旧请求重试不会因升级改变身份。前端保存正文和请求 ID，已有上传完成后立即发送新保存的消息。连接器通过原生快照判断如何提交，插话回执结束该条补充消息的待处理状态。插话进入模型请求时，原任务后续内容显示为新助手消息，执行仍归原受理记录。

## Hermes 文件上传

连接器或投递插件调用 `PUT /internal/attachments/v1/:id`，`id` 为稳定 UUID，使用连接器令牌或独立的收件箱投递令牌。JSON 请求体为 `{profile_ref,name,mime,size,content_base64}`，单个文件最多 50 MiB。服务端校验名称、MIME、内容长度与严格 base64 编码；图片支持 JPEG、PNG、GIF 和 WebP 签名。成功返回 `{data:{attachment_id,name,mime,size},request_id,server_time}`。相同 ID 的相同文件可安全重试，不同内容、元数据或配置档案返回 409。

上传成功后把返回的元数据加入 assistant message 或 `POST /internal/inbox/v1/deliveries` 的可选 `attachments`，每条最多 10 个。消息入库时验证引用确实存在且属于同一配置档案。上传字节存入独立持久表，WebSocket 仅发送引用。未被消息引用的文件不能由手机下载；当前不自动清理文件。反向代理须转发上传路径并允许约 67 MiB 的 JSON 请求。

`POST /internal/inbox/v1/deliveries` 的可选 `session_id` 指定同一 `profile_ref` 下已绑定的 Hermes 会话，按 `^[A-Za-z0-9][A-Za-z0-9_.-]{0,511}$` 校验。有 ID 时保存 `assistant/final` 消息并更新话题，无 ID 时保留收件箱及推送行为。不存在、未就绪或跨档案的目标返回 404，不回退收件箱。去重记录包含目标会话，相同 `delivery_id` 改投其他目标返回 409。会话投递不关联用户 submission，也不改动正在执行的回复。

## BFF 与连接器

连接器发起 WebSocket `/internal/connector/v1/events`，握手使用 `Authorization: Bearer <CONNECTOR_TOKEN>`。云端发送的命令结构为 `{type:"command",command_id,topic_id,profile_ref,session_id?,kind,body}`，其中 `session_id` 是绑定的 Hermes 会话 ID。所有使用已绑定会话的命令均须传入该字段。

- `create` 的请求体为 `{request_id}`。
- `submit` 的请求体为 `{submission_id,text,attachments?:{name,mime,size,sha256}[]}`。含附件的命令只发给声明 `X-Hermes-Mobile-Attachments: 1` 的连接器。连接器通过机器令牌调用 `GET /internal/connector/v1/submissions/:id/attachments/:position`（序号从 1 开始）获取原始字节并校验摘要。BFF 保存连接器命令结果后清理暂存字节。
- `interrupt` 的请求体为 `{submission_id}`。连接器核对该提交仍在运行后，按当前已验证的活动代次调用。
- `submit` 的内部可选 `steer_if_running:true` 开启自动判断。连接器对无附件输入读取 `session.resume`：运行中按返回的代次调用 `session.steer({session_id,text,execution_generation})`，否则使用 `prompt.submit`。含附件的输入、旧 HTTP Runs 和未携带标记的历史命令仍走普通提交。旧连接器忽略该内部标记，保持原提交行为。
- 原生 `session.steer` 没有幂等键、受理 ID 或可查询回执。连接器先持久保存命令以去重；确认同一代次、epoch 和文本的 `queued` 回执后返回 `command_result` 的 `steering:true,status:"ok"`，不附带 `admission_id`，BFF 将补充消息设为 `final`。`stale_generation`、方法不支持、明确 `rejected,delivered:false` 才允许安全转普通提交；其余拒绝、超时、断线和矛盾响应保留 `unknown`，不重复投递。BFF 只接受开启该策略的普通提交返回 `steering:true`。
- Hermes Mobile Delivery 通过 `pre_api_request` 观察请求，使用原生会话事件 `plugin.hermes-mobile-delivery.steering.applied` 标记首次包含新插话的请求。Connector 按事件序号结束旧助手消息，并在同一受理记录下保存新的助手消息 ID。分界与回放游标同事务落盘。BFF 仍接收普通 `message` 和 `submission` 帧。网关缺少会话插件事件时保持单条助手消息。
- `respond` 的请求体为 `{control_id,response_id,answer}`。澄清支持文本、复选标签数组的 JSON 字符串和空字符串跳过。连接器按上游请求类型转换。
- `model_options` 的请求体为 `{}`。`select_model` 接受 `{provider,model,global?,confirm?}`，`global` 仅接受布尔值。Canonical 会话使用 `session.mutate` 切换当前模型。设为默认时，连接器还通过 Hermes 控制台的 `POST /api/model/set?profile=当前档案`（`scope:main`）保存默认值。会话和控制台可分别要求确认。两步均确认成功后返回 `selected,global:true`。HTTP Runs 在默认值保存成功后记录会话模型。默认设置确认凭证绑定话题、档案、会话和模型，限时五分钟、单次使用。
- Canonical 的 `native_command` 使用绑定会话的 `slash.exec` 或带修订号、执行代次与原请求 ID 的 `session.mutate`。重置回执可保留原逻辑 `session_id`，此时保留会话思考设置。`confirmation_once_only:true` 随 `native_result.confirmation` 返回时，App 展示单次确认。用户批准后，App 使用新请求 ID，并以 `confirmation_id` 引用原请求。确认仅限原命令、会话和历史版本；会话发生变化时，需重新确认。`prefill` 随成功的撤回回执返回，可还原的原文进入输入框。
- `command_result.native_prompt:{text,display}` 是内部字段。BFF 只接受绑定话题上可产生后续回合的命令，在保存成功回执的同一事务中排入一次普通 `submit`。新提交携带供 Hermes 执行的 `text` 与供用户查看的 `display`，均不超过 64 KiB。升级时先更新 BFF，再更新 Connector。
- `native_result.branch` 携带同档案子会话 ID、标题和可选草稿。子话题 ID 等于原分支请求 ID。BFF 在同一事务创建子话题并写入网关返回的历史投影，已有回执重发时直接确认。App 通过子话题接口读取历史。来自网关的分支历史缺少原始时间时，消息省略 `created_at`。
- `native_result.queue_replacement` 关联旧提交、新受理 ID 和已核对的编辑正文，BFF 原子更新两条提交的状态。新受理已经由网关创建，BFF 将后续事件绑定到新提交。
- Nous 设备码使用声明 `nous_login_supported` 的连接器和即时管理请求 `nous.start`、`nous.poll`、`nous.cancel`。设备确认信息不写入会话消息或命令历史。
- `/moa 提示词` 会为下一轮临时切换模型。BFF 在话题空闲时受理，在对应提示词排入队列前暂停该话题的其他 App 写入。网关无法确认结果时，用户可重新发送 `/moa 提示词` 恢复。
- `select_reasoning` 的请求体为 `{effort}`，仅发给声明 `X-Hermes-Mobile-Reasoning: 1` 的连接器。
- `watch` 的请求体为 `{}`，使用独立的临时 `command_id`。重连时同步每个已绑定话题。连接器先登记作用域，再恢复上游。在途、待交互和最近打开的话题优先，归档仍恢复订阅。声明 `X-Hermes-Mobile-Watch-Receipts: 1` 的连接器使用连接内 `command_result` 通知订阅处理完毕，BFF 限制为 32 个未确认订阅。旧版按 250 毫秒间隔分批。临时命令与回执无需持久化或再次 ACK。

连接器返回 `{type:"command_result",command_id,status:"ok"|"error"|"unknown",session_id?,admission_id?,error?,control_status?}`。创建成功带 `session_id`，提交已接纳带 `admission_id`，确认交互关闭时带 `control_status`。BFF 持久化普通写命令的结果后，返回 `{type:"ack",id:command_id}`。重复命令只返回既有结果或 `unknown`，并沿用原 ID。无法确认交互响应时使用 `unknown`。连接关闭后，BFF 重派仍未结的原命令。

连接器异步帧含 `event_id`，话题相关的异步帧还含 `topic_id`。BFF 持久化后返回 `{type:"ack",id:event_id}`。

- `{type:"topic_title",event_id,topic_id,session_id,title}` 同步绑定会话的原生标题。BFF 只更新自动命名的话题。
- `{type:"message",event_id,topic_id,message_id,submission_id?,text,attachments?,status:"streaming"|"final"}`，同一响应使用稳定的 `message_id`，`text` 为当前完整的累计文本。`final` 优先于迟到的 `streaming` 更新。省略 `attachments` 时保留该回复已保存的文件，显式空数组清空引用。BFF 在消息投影保存正文，在新消息帧回执中仅保存规范化内容的 SHA-256 摘要。同 ID 同内容重放仍返回 ACK，同 ID 不同内容仍拒绝。
- `{type:"submission",event_id,topic_id,submission_id,status:"queued"|"streaming"|"final"|"failed"|"cancelled"|"unknown",error?}`，更新原用户气泡执行状态，禁止复活已知终态。
- `{type:"control",event_id,topic_id,control_id,kind,prompt,choices,status,submission_id?,multi_select?,approval?}`。完整的审批可带 `approval:{command,description,edit?:true}`，两个文本字段沿用 Hermes 提供的可展示内容。文件编辑只传标记，手机仅显示已有的拒绝选项。旧客户端继续使用 `prompt`。升级时先更新 BFF，再更新连接器。
- BFF 在会话详情中用 `after_message_id` 记录请求首次出现前的末条消息，`null` 表示请求出现在所有消息之前。同一位置按请求的首次入库顺序排列，答复和关闭沿用原位置。缺少位置的历史记录按关联提问展示，只有答复记录时按首次答复之前最近的提问估算，无依据的请求标为时间未知。BFF 收到明确的成功回执后才投影已提交的答案。
- `{type:"delivery",event_id,delivery_id,profile_ref,session_id?,title?,text,attachments?}` 供旧版连接器清空升级前的队列，可选标题最多 256 个 UTF-8 字节。可选会话 ID 与 HTTP 投递使用相同校验和路由。新版插件使用 `POST /internal/inbox/v1/deliveries`，HTTP 和旧连接器共用投递 ID 去重。 [投递 API](../../../plugins/hermes-mobile-delivery/README.md#投递-api)

连接器使用环境变量 `BFF_URL` 和 `CONNECTOR_TOKEN`，可选 `HERMES_BIN` 和 `CONNECTOR_DB_PATH`。容器部署使用 `HERMES_WEBAPP_URL` 和 `HERMES_DASHBOARD_SESSION_TOKEN` 换取原版 WebSocket 票据。已有 HTTP Runs 会话通过 `HERMES_API_URL` 和 `HERMES_API_KEY` 继续使用。BFF 使用环境变量 `DATABASE_URL`、`APP_PAIRING_TOKEN` 和 `CONNECTOR_TOKEN`，可选 `PORT`（3000）、`HOST`（127.0.0.1）、`HERMES_PROFILES`（`default`）和 `EXPO_ACCESS_TOKEN`。隔离开发可用本地 HTTP，远程连接使用 HTTPS／WSS。
