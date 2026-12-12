import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

test("发布检查创建独立数据库，未执行、跳过或取消数据库测试都失败并回收实例", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "hermes-release-check-"));
  t.after(() => rmSync(dir, { recursive: true }));
  for (const [name, script] of Object.entries({
    docker: `echo "$1" >> "$LOG"
if [ "$1" = port ]; then echo "127.0.0.1:54321"; fi
if [ "$1" = run ]; then echo "$*" >> "$LOG"; fi`,
    pnpm: `if [ "$2" = test ]; then
  case "$TEST_DATABASE_URL" in *@127.0.0.1:54321/bff_test) ;; *) exit 10;; esac
  case "$TEST_UPDATES_DATABASE_URL" in *@127.0.0.1:54321/updates_test) ;; *) exit 10;; esac
  for suite in bff updates; do
    if [ "$MODE" = missing ] && [ "$suite" = bff ]; then continue; fi
    echo "services/$suite test: ℹ tests 2"
    for key in skipped cancelled; do
      value=0
      if [ "$MODE" = "$key" ] && [ "$suite" = updates ]; then value=1; fi
      echo "services/$suite test: ℹ $key $value"
    done
  done
fi`,
    python3: 'echo python >> "$LOG"',
  })) {
    writeFileSync(join(dir, name), "#!/bin/sh\n" + script + "\n");
    chmodSync(join(dir, name), 0o755);
  }
  for (const mode of ["ok", "missing", "skipped", "cancelled"]) {
    const log = join(dir, mode);
    const env = { ...process.env, MODE: mode, LOG: log, PATH: dir + ":" + process.env.PATH,
      RELEASE_POSTGRES_IMAGE: "", TEST_DATABASE_URL: "existing", TEST_UPDATES_DATABASE_URL: "existing" };
    const check = spawnSync("bash", [fileURLToPath(new URL("../release-check.sh", import.meta.url))], { env, encoding: "utf8" });
    assert.equal(check.status, mode === "ok" ? 0 : 1, check.stdout + check.stderr);
    const calls = readFileSync(log, "utf8");
    assert.match(calls, /127\.0\.0\.1::5432.*postgres:16-alpine/);
    assert.equal(calls.includes("python"), mode === "ok");
    assert.match(calls, /rm\n$/);
  }
});
