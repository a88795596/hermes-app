import { createHash } from "node:crypto";
import { lstat, readFile, readdir, realpath, unlink } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  getBundleArchiveStorageUri, getManifestAssetDownloadPath, isContentAddressedAssetFileHash, resolveManifestAssetStorageUri,
} from "@hot-updater/plugin-core";
import pg from "pg";
import { readConfig } from "./config.js";
import { createFileStorage } from "./storage.js";

interface Bundle {
  id: string;
  manifest_storage_uri: string;
  asset_base_storage_uri: string;
  manifest_file_hash: string;
}

function managedFile(key: string) {
  const uuid = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;
  const parts = key.split("/");
  if (parts[0] === "uploads") return parts.length === 2 && uuid.test(parts[1]);
  if (parts[1] === "bundles" && uuid.test(parts[2])) {
    return parts[3] === "manifest.json" || parts[3] === "bundle.tar.br" || parts[3] === "patches";
  }
  return /^objects\/assets\/sha256\/[a-f\d]{2}\/[a-f\d]{64}(?:\.[^/]+)?$/.test(key);
}

async function collectFiles(dir: string) {
  const files = new Map<string, { size: number; mtimeMs: number; ino: number }>();
  async function visit(path: string) {
    const stat = await lstat(path);
    if (stat.isDirectory()) {
      for (const name of await readdir(path)) await visit(join(path, name));
    } else if (stat.isFile()) {
      files.set(path, stat);
    } else {
      throw new Error("文件目录中存在符号链接或特殊文件，已停止清理。");
    }
  }
  const entries = await readdir(dir);
  for (const name of ["objects", "uploads"]) if (entries.includes(name)) await visit(join(dir, name));
  return files;
}

// 按所有登记过的包解析共享资源。已停用的发布、未发布的包和历史回滚目标同样保留。
async function references(db: pg.PoolClient, filePath: (uri: string) => string, files: Awaited<ReturnType<typeof collectFiles>>) {
  const refs = new Map<string, string>();
  const { rows } = await db.query<Bundle>("SELECT id, manifest_storage_uri, asset_base_storage_uri, manifest_file_hash FROM bundles");
  for (const row of rows) {
    const manifestPath = filePath(row.manifest_storage_uri);
    if (!files.has(manifestPath)) throw new Error("登记的热更新清单缺失，已停止清理。");
    const raw = await readFile(manifestPath);
    if (createHash("sha256").update(raw).digest("hex") !== row.manifest_file_hash) {
      throw new Error("热更新清单摘要不匹配，已停止清理。");
    }
    const manifest = JSON.parse(raw.toString());
    if (manifest?.bundleId !== row.id || !manifest.assets || typeof manifest.assets !== "object" || Array.isArray(manifest.assets)) {
      throw new Error("热更新清单格式不正确，已停止清理。");
    }
    refs.set(manifestPath, "bundle");
    refs.set(filePath(getBundleArchiveStorageUri({ manifestStorageUri: row.manifest_storage_uri, bundleId: row.id })), "bundle");
    for (const [assetPath, asset] of Object.entries<{ fileHash: string; downloadFileHash?: string }>(manifest.assets)) {
      if (!isContentAddressedAssetFileHash(asset?.fileHash)
        || (asset.downloadFileHash !== undefined && !isContentAddressedAssetFileHash(asset.downloadFileHash))) {
        throw new Error("热更新资源摘要无效，已停止清理。");
      }
      const uri = resolveManifestAssetStorageUri({
        assetBaseStorageUri: row.asset_base_storage_uri, assetPath: getManifestAssetDownloadPath(assetPath),
        fileHash: asset.fileHash, downloadFileHash: asset.downloadFileHash,
      });
      refs.set(filePath(uri), "asset");
    }
  }
  const patches = await db.query<{ patch_storage_uri: string }>("SELECT patch_storage_uri FROM bundle_patches");
  for (const patch of patches.rows) refs.set(filePath(patch.patch_storage_uri), "patch");
  return refs;
}

export async function maintainUpdates(pool: pg.Pool, dataDir: string, filePath: (uri: string) => string,
  { days, apply }: { days: number; apply: boolean }) {
  if (!Number.isSafeInteger(days) || days < 1) throw new Error("保留时间至少为一天。");
  const dir = resolve(dataDir);
  if (!(await lstat(dir)).isDirectory()) throw new Error("更新目录无效。");
  const cutoff = Date.now() - days * 86_400_000;
  const db = await pool.connect();
  try {
    await db.query(apply ? "BEGIN" : "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    if (apply) await db.query("LOCK TABLE bundles, bundle_patches IN SHARE MODE NOWAIT");
    const files = await collectFiles(dir);
    const refs = await references(db, filePath, files);
    const usage: Record<string, { count: number; bytes: number }> = {};
    const unreferenced = [];
    for (const [path, info] of files) {
      const key = relative(dir, path);
      const type = refs.get(path) ?? (key.startsWith("uploads/") ? "temporary" : "unreferenced");
      const total = usage[type] ??= { count: 0, bytes: 0 };
      total.count++;
      total.bytes += info.size;
      if (refs.has(path)) continue;
      unreferenced.push({ key, bytes: info.size, modified: new Date(info.mtimeMs),
        eligible: managedFile(key) && info.mtimeMs <= cutoff && refs.size > 0 });
    }
    let removed = 0;
    if (apply) {
      const root = await realpath(dir);
      for (const { eligible, key } of unreferenced) {
        if (!eligible) continue;
        const path = join(dir, key);
        const before = files.get(path)!;
        const latest = await lstat(path);
        if (!latest.isFile() || latest.ino !== before.ino || latest.mtimeMs !== before.mtimeMs
          || latest.size !== before.size || await realpath(path) !== join(root, key)) {
          throw new Error("扫描后文件发生变化，已停止清理。");
        }
        await unlink(path);
        removed++;
      }
    }
    await db.query("COMMIT");
    return { applied: apply, days, usage, unreferenced, removed };
  } catch (error) {
    await db.query("ROLLBACK");
    throw error;
  } finally {
    db.release();
  }
}

if (import.meta.main) {
  const { values } = parseArgs({ options: {
    days: { type: "string", default: "30" }, apply: { type: "boolean", default: false }, "dry-run": { type: "boolean" },
  } });
  if (values["dry-run"] && values.apply) throw new Error("不能同时指定预演和执行。");
  const config = readConfig();
  const pool = new pg.Pool({ connectionString: config.databaseUrl });
  const storage = createFileStorage(config.dataDir, config.baseUrl, config.adminToken);
  try {
    console.log(JSON.stringify(await maintainUpdates(pool, config.dataDir, storage.filePath, {
      days: Number(values.days), apply: values.apply,
    }), null, 2));
  } finally {
    await pool.end();
  }
}
