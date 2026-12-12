import * as Crypto from "expo-crypto";
import { openDatabaseAsync } from "expo-sqlite";
import type { Session } from "../auth/session";

export interface Cache {
  get<T>(key: string): Promise<T | undefined>;
  list<T>(prefix: string): Promise<T[]>;
  addToSet(prefix: string, members: readonly string[]): Promise<void>;
  set(key: string, value: unknown): Promise<void>;
  batch(entries: readonly (readonly [string, unknown])[]): Promise<void>;
  historyBytes(): Promise<number>;
  clearHistory(): Promise<void>;
  remove(key: string): Promise<void>;
  clear(): Promise<void>;
  close(): Promise<void>;
}

export async function openCache(session: Session): Promise<Cache> {
  const scope = await Crypto.digestStringAsync(Crypto.CryptoDigestAlgorithm.SHA256, JSON.stringify([session.origin, session.token]));
  const db = await openDatabaseAsync(`hermes-${scope}.db`);
  try {
    await db.execAsync(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS cache (key TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL);
    `);
  } catch (error) {
    await db.closeAsync();
    throw error;
  }

  return {
    async get<T>(key: string) {
      const row = await db.getFirstAsync<{ value: string }>("SELECT value FROM cache WHERE key = ?", key);
      return row ? JSON.parse(row.value) as T : undefined;
    },
    async list<T>(prefix: string) {
      const rows = await db.getAllAsync<{ value: string }>(
        "SELECT value FROM cache WHERE substr(key, 1, length(?)) = ? ORDER BY key",
        prefix,
        prefix,
      );
      return rows.map((row) => JSON.parse(row.value) as T);
    },
    async addToSet(prefix, members) {
      await db.runAsync(
        "INSERT OR IGNORE INTO cache (key, value) SELECT ? || value, json_quote(value) FROM json_each(?)",
        prefix,
        JSON.stringify(members),
      );
    },
    async set(key, value) {
      await db.runAsync("INSERT OR REPLACE INTO cache (key, value) VALUES (?, ?)", key, JSON.stringify(value));
    },
    async batch(entries) {
      const encoded = entries.map(([key, value]) => [key, JSON.stringify(value)] as const);
      await db.withExclusiveTransactionAsync(async (tx) => {
        for (const [key, value] of encoded) {
          if (value === undefined) await tx.runAsync("DELETE FROM cache WHERE key = ?", key);
          else await tx.runAsync("INSERT OR REPLACE INTO cache (key, value) VALUES (?, ?)", key, value);
        }
      });
    },
    async historyBytes() {
      const row = await db.getFirstAsync<{ size: number }>(`SELECT coalesce(sum(length(cast(value AS blob))),0) AS size
        FROM cache WHERE key GLOB 'history-page:*' OR key GLOB 'inbox-detail:*' OR key GLOB 'submission-receipt:*'`);
      return row?.size ?? 0;
    },
    async clearHistory() {
      await db.runAsync("DELETE FROM cache WHERE key GLOB 'history-page:*' OR key GLOB 'inbox-detail:*' OR key GLOB 'submission-receipt:*'");
    },
    async remove(key) {
      await db.runAsync("DELETE FROM cache WHERE key = ?", key);
    },
    async clear() {
      await db.execAsync("DELETE FROM cache");
    },
    close: () => db.closeAsync(),
  };
}
