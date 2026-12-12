import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createUUIDv7, toolingTargetOf } from "@hot-updater/plugin-core";
import { postgres } from "@hot-updater/postgres";
import { createHotUpdater } from "@hot-updater/server";
import pg from "pg";
import { maintainUpdates } from "../src/maintenance.js";
import { createFileStorage } from "../src/storage.js";

const url = process.env.TEST_UPDATES_DATABASE_URL;
test("预演与执行都保留在用包、停用后仍可回滚的包和清单引用的共享资源", { skip: !url }, async (t) => {
  const schema = "cleanup_" + randomUUID().replaceAll("-", "");
  const connection = new URL(url!);
  connection.searchParams.set("options", `-c search_path=${schema}`);
  const pool = new pg.Pool({ connectionString: connection.href });
  await pool.query(`CREATE SCHEMA ${schema}`);
  const dir = await mkdtemp(join(tmpdir(), "hermes-maintenance-"));
  const storage = createFileStorage(dir, "http://127.0.0.1", "test");
  const updater = createHotUpdater({ clientAccess: "public", database: postgres({ connectionString: connection.href }), storage: storage.adapter });
  t.after(async () => {
    await updater.database.dispose?.();
    await pool.query(`DROP SCHEMA ${schema} CASCADE`);
    await pool.end();
    await rm(dir, { recursive: true, force: true });
  });
  const migrator = updater.database.createMigrator!(toolingTargetOf(updater.plugins));
  await (await migrator.migrateToLatest()).execute();
  const hash = (text: string) => createHash("sha256").update(text).digest("hex");
  async function put(key: string, body = "data", old = true) {
    const tmp = join(dir, randomUUID());
    await writeFile(tmp, body);
    if (old) await utimes(tmp, 1, 1);
    return (await storage.commit(tmp, key)).storageUri;
  }
  const sharedHash = hash("shared");
  const shared = await put(`assets/sha256/${sharedHash.slice(0, 2)}/${sharedHash}.png`);
  const archives: string[] = [], manifests: string[] = [];
  for (const enabled of [true, false]) {
    const id = createUUIDv7();
    const manifest = JSON.stringify({ bundleId: id, assets: { "logo.png": { fileHash: sharedHash } } });
    const uri = await put(`bundles/${id}/manifest.json`, manifest);
    manifests.push(uri);
    archives.push(await put(`bundles/${id}/bundle.tar.br`));
    await updater.core.deploy([{
      bundle: { id, platform: "ios", gitCommitHash: null, manifestStorageUri: uri, manifestFileHash: hash(manifest),
        assetBaseStorageUri: "hermes-ota://bundles/assets" },
      release: { channel: "test", message: "回滚保留", enabled, fingerprintHash: hash("ios"), shouldForceUpdate: false, targetAppVersion: null },
    }]);
  }
  const old = await put(`bundles/${createUUIDv7()}/manifest.json`);
  const unusedHash = hash("unused");
  const unused = await put(`assets/sha256/${unusedHash.slice(0, 2)}/${unusedHash}.png`);
  const recent = await put(`bundles/${createUUIDv7()}/manifest.json`, "data", false);
  const unknown = await put("assets/sha256/private.txt");
  const cleanup = (apply: boolean) => maintainUpdates(pool, dir, storage.filePath, { days: 30, apply });
  const preview = await cleanup(false);
  assert.equal(preview.removed, 0);
  assert.equal(preview.usage.bundle.count, 4);
  assert.equal(preview.usage.asset.count, 1);
  assert.equal(preview.unreferenced.filter((entry) => entry.eligible).length, 2);
  const link = join(dir, "objects", "external");
  await symlink(tmpdir(), link);
  await assert.rejects(cleanup(true), /符号链接/);
  await rm(link);
  const path = storage.filePath(manifests[1]);
  const saved = await readFile(path);
  await writeFile(path, "{}");
  await assert.rejects(cleanup(true), /摘要不匹配/);
  await writeFile(path, saved);
  assert.ok(await readFile(storage.filePath(old)));
  assert.equal((await cleanup(true)).removed, 2);
  await assert.rejects(readFile(storage.filePath(old)), { code: "ENOENT" });
  await assert.rejects(readFile(storage.filePath(unused)), { code: "ENOENT" });
  for (const uri of [recent, unknown, shared, ...manifests, ...archives]) assert.ok(await readFile(storage.filePath(uri)));
  assert.equal((await cleanup(true)).removed, 0);
});
