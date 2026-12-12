import type { Session } from "../auth/session";
import type { Cache } from "./cache";

export async function openCache(_session: Session): Promise<Cache> {
  const rows = new Map<string, unknown>();
  return {
    get: async <T>(key: string) => rows.get(key) as T | undefined,
    list: async <T>(prefix: string) => [...rows].filter(([key]) => key.startsWith(prefix)).map(([, value]) => value as T),
    async addToSet(prefix, members) {
      for (const member of members) rows.set(prefix + member, member);
    },
    set: async (key, value) => { rows.set(key, value); },
    async batch(entries) {
      for (const [key, value] of entries) {
        if (value === undefined) rows.delete(key);
        else rows.set(key, value);
      }
    },
    async historyBytes() {
      return [...rows].reduce((sum, [key, value]) => /^(history-page|inbox-detail|submission-receipt):/u.test(key)
        ? sum + new TextEncoder().encode(JSON.stringify(value)).length : sum, 0);
    },
    async clearHistory() {
      for (const key of rows.keys()) if (/^(history-page|inbox-detail|submission-receipt):/u.test(key)) rows.delete(key);
    },
    remove: async (key) => { rows.delete(key); },
    clear: async () => { rows.clear(); },
    close: async () => { rows.clear(); },
  };
}
