#!/usr/bin/env bash
set -euo pipefail

image="${RELEASE_POSTGRES_IMAGE:-postgres:16-alpine}"
name="hermes-release-$(node -p 'crypto.randomUUID()')"
export POSTGRES_PASSWORD="$(node -p 'crypto.randomBytes(24).toString("hex")')"
test -n "$POSTGRES_PASSWORD"
export CI=1 NO_COLOR=1
unset FORCE_COLOR

echo "准备隔离 PostgreSQL 测试实例 ($image)"
docker run --detach --rm --name "$name" -e POSTGRES_PASSWORD \
  --publish 127.0.0.1::5432 --tmpfs /var/lib/postgresql/data "$image" >/dev/null
trap 'docker rm -f "$name" >/dev/null' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
port="$(docker port "$name" 5432/tcp)"
[[ "$port" =~ ^127\.0\.0\.1:[0-9]+$ ]]
for attempt in {1..60}; do
  if docker exec "$name" pg_isready -h 127.0.0.1 -U postgres -q; then break; fi
  if [[ "$attempt" == 60 ]]; then echo "临时 PostgreSQL 未就绪" >&2; exit 1; fi
  sleep 1
done
docker exec "$name" createdb -U postgres bff_test
docker exec "$name" createdb -U postgres updates_test
export TEST_DATABASE_URL="postgresql://postgres:$POSTGRES_PASSWORD@$port/bff_test"
export TEST_UPDATES_DATABASE_URL="postgresql://postgres:$POSTGRES_PASSWORD@$port/updates_test"
unset POSTGRES_PASSWORD

pnpm typecheck
pnpm --filter @hermes-mobile/mobile lint
# pnpm 为各个子项目的 Node 测试摘要添加路径前缀。没有完整摘要也视为失败。
pnpm --reporter=append-only test 2>&1 | awk '
  { print }
  /^services\/(bff|updates) test: / {
    if ($(NF-1) == "tests" && $NF > 0) tests[$1] = 1
    if ($(NF-1) ~ /^(skipped|cancelled)$/ && $NF ~ /^[0-9]+$/) {
      summaries[$1, $(NF-1)]++
      if ($NF > 0) {
        print "数据库套件存在跳过或取消的测试", $0
        failed = 1
      }
    }
  }
  END {
    for (i = 1; i <= 2; i++) {
      suite = i == 1 ? "services/bff" : "services/updates"
      if (!tests[suite] || summaries[suite, "skipped"] != 1 || summaries[suite, "cancelled"] != 1) {
        print "未收到完整的数据库测试摘要", suite
        failed = 1
      }
    }
    exit failed
  }
'
PYTHONPATH=plugins/hermes-mobile-delivery/src python3 -W error::ResourceWarning \
  -m unittest discover -s plugins/hermes-mobile-delivery/tests
