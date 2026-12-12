# 发布检查和存储维护

## 发布前检查

从仓库根目录运行。需要 Docker、Node.js 24、pnpm 10.14 和 Python 3.11 以上版本。

```sh
pnpm release:check
```

脚本在本机环回地址的随机端口启动临时 `postgres:16-alpine`，使用随机密码和内存数据目录，分别创建 BFF 和热更新测试库。脚本内部设置 `TEST_DATABASE_URL`、`TEST_UPDATES_DATABASE_URL`，覆盖本次进程继承的同名变量。正常结束、失败或收到中断信号时清除该容器。不使用 Compose 的业务数据卷。

检查依次运行类型检查、移动端 lint、`pnpm test` 和 Python 插件单元测试。BFF、热更新任一套件缺失、跳过或取消测试都会失败。[断线测试](../services/bff/test/connector-replay.test.ts) 使用真实 WebSocket，分别丢弃提交结果和终态事件的 ACK，重新打开 SQLite 后重发，验证消息唯一、进度结束和推送次数。测试拦截推送请求，无需真实 Hermes 主机或手机。

日常快速测试仍可使用 `pnpm test`。要复验其他 PostgreSQL 版本，可运行 `RELEASE_POSTGRES_IMAGE=postgres:17-alpine pnpm release:check`。发布前应按部署使用的版本复验。

## 维护约定

插件队列、BFF 附件和热更新文件清理命令默认只读预演，也可显式指定 `--dry-run`。使用 `--days 30` 设置保留天数，默认 30 天，最少 1 天。先检查 JSON 中的 `usage`、候选对象和 `eligible`，备份后在相同参数下追加 `--apply`。每次都会重新检查，执行结果中的容量统计是删除前的值。没有定时自动删除。

容量按逻辑字节计，数据库压缩、索引和空闲页会影响磁盘实占。删除后 SQLite 和 PostgreSQL 可能复用空闲页，文件大小未必立即减少。请将下列示例路径替换为本机绝对路径。清单仅供受信任的管理员在同一部署间传递，包含对象 ID 或会话标识，勿提交到 Git。

## 插件队列

使用 Hermes 进程所属用户。先让新版插件正常打开队列，旧失败和取消记录从升级时重新计时。

```sh
umask 077
queue=/absolute/path/mobile-delivery/queue.sqlite3
pnpm --silent storage:delivery --queue "$queue" --profile default --dry-run
pnpm --silent storage:delivery --queue "$queue" --profile default --apply > /private/path/delivery.json
```

已安装插件的主机或 Hermes 容器可用 `python3 -m hermes_mobile_delivery.maintenance` 代替上述 pnpm 命令。每次只处理指定档案。按状态统计正文和附件字节，列出终止记录。宽限期从取消或最终失败起算。默认只清理超期取消项。确认永久放弃失败记录的重试后，在预演和执行时都加 `--include-failed`。排队、退避、鉴权阻塞和投递中记录始终保留。

删除记录会一并移除本地附件快照。保存执行回执，其中的 `released_attachment_ids` 可用于后续 BFF 清理。预演回执无法授权删除 BFF 文件。

## BFF 附件

使用已完成迁移的业务库，在本地为命令提供 `DATABASE_URL`。可先单独查看分类和所有无引用附件。

```sh
pnpm --silent storage:bff
pnpm --silent storage:bff --delivery-report /private/path/delivery.json
```

BFF 使用数据库时间，重复上传会重置宽限期。归档与未归档消息、收件箱、命令回执、投递事件和旧待发队列都受保护。清理事务在写锁内重新核对引用。插件上传须匹配该档案的执行回执。旧版来源未知、混合来源、手机上传的文件只统计。缺少对应证明的无引用文件继续保留。

Connector 上传还可能出现在未确认的帧中。先停止该部署的唯一 Connector，在其主机上直接读取原 SQLite 队列，保持停机直至清理完成。跨主机时只传送生成的清单。清单有效期为 15 分钟，过期请重新生成。缺少匹配绑定的档案、在途事件和会话快照引用的文件都不会删除。

```sh
umask 077
node scripts/connector-inventory.mjs /absolute/path/connector.sqlite > /private/path/connector.json
pnpm --silent storage:bff --connector-report /private/path/connector.json
```

可同时传入两个报告。确认候选项后重新运行对应命令并追加 `--apply`，完成后再启动 Connector。

Compose 的 `app` 同时运行 BFF 和 Connector。插件回执可从标准输入读取。处理 Connector 时，先停掉 `app`，保持数据库在线，再通过一次性容器读取共享队列。以下仅预演，执行时把 `--apply` 加在对应的 `maintenance.mjs` 命令参数中。

```sh
docker compose exec -T app node services/bff/dist/maintenance.mjs --delivery-report - < /private/path/delivery.json

docker compose stop app
docker compose run --rm --no-deps -T app sh -ec '
  node scripts/connector-inventory.mjs "$CONNECTOR_DB_PATH" > /tmp/connector.json
  node services/bff/dist/maintenance.mjs --connector-report /tmp/connector.json
'
docker compose start app
```

## 历史消息回执

升级前先备份 BFF 数据库并验证恢复。新版 BFF 将新消息事件保存为摘要，消息表保留最新完整正文。旧版 BFF 不识别摘要，回退时需要配套的数据库备份。旧事件不会自动转换。

若需[分批压缩历史回执](../services/bff/src/ARCHITECTURE.md#压缩历史消息回执)，请确认 BFF 已初始化数据库表。仅处理已完成且存在对应投影的助手消息。下面两条命令分别用于设置了 `DATABASE_URL` 的本机和 Compose，默认预演。转换不可逆，核对预演和备份后追加 `--apply` 处理一批。

```sh
pnpm --silent storage:events --limit 1000
docker compose exec -T app node services/bff/dist/compact-events.mjs --limit 1000
```

## 热更新文件

执行前暂停发布和上传，确认数据库、更新卷和备份属于同一实例。清理期间不要启动新发布，以防已复用的共享资源还未写入新清单。使用和热更新服务相同的环境变量及数据目录。本机命令通过 `services/updates` 解析相对路径，建议显式设置绝对路径 `HOT_UPDATER_DATA_DIR`。

```sh
pnpm --silent storage:updates --dry-run
```

Compose 部署可使用临时容器挂载已有卷。保持数据库在线。

```sh
docker compose --profile updates stop updates
docker compose --profile updates run --rm --no-deps -T updates node services/updates/dist/maintenance.mjs --dry-run
docker compose --profile updates start updates
```

核对后在恢复服务前把 `--dry-run` 换成 `--apply`。所有已登记包都会保留，包括停用和可回滚版本的清单、归档、补丁及其引用的共享资源。仅处理管理目录下超过宽限期的无引用包文件、哈希资源和上传临时文件。空目录表或未知布局只统计。遇到缺失或损坏的清单、符号链接或特殊文件会中止。文件删除不可由数据库事务回滚，执行中断后请先重新预演。
