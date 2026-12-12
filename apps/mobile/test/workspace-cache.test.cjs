const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { DatabaseSync } = require("node:sqlite");
const test = require("node:test");
const ts = require("typescript");

// Run the native cache SQL in SQLite. Expo only supplies the asynchronous API.
async function open(t) {
  const database = new DatabaseSync(":memory:");
  const sqlite = {
    async execAsync(sql) { database.exec(sql); },
    async runAsync(sql, ...params) { database.prepare(sql).run(...params); },
    async getFirstAsync(sql, ...params) { return database.prepare(sql).get(...params); },
    async getAllAsync(sql, ...params) { return database.prepare(sql).all(...params); },
    async withExclusiveTransactionAsync(task) {
      database.exec("BEGIN");
      try { await task(sqlite); database.exec("COMMIT"); }
      catch (error) { database.exec("ROLLBACK"); throw error; }
    },
    async closeAsync() { database.close(); },
  };
  const bindings = {
    "expo-crypto": { CryptoDigestAlgorithm: {}, digestStringAsync: async () => "test" },
    "expo-sqlite": { openDatabaseAsync: async () => sqlite },
  };
  const module = {};
  const source = ts.transpileModule(readFileSync(require.resolve("../src/db/cache.ts"), "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS },
  }).outputText;
  new Function("exports", "require", source)(module, (name) => bindings[name]);
  const cache = await module.openCache({ origin: "https://example.test", token: "test" });
  t.after(cache.close);
  return { database, cache };
}

test("SQLite 入队和草稿清除为同一事务，删除失败保留文字及文件且无重复待发", async (t) => {
  const { database, cache } = await open(t);
  await cache.batch([["draft:a", "正文"], ["draft-files:a", ["附件"]]]);
  database.exec(`CREATE TRIGGER stop BEFORE DELETE ON cache WHEN old.key='draft-files:a'
    BEGIN SELECT RAISE(ABORT, '磁盘错误'); END`);
  await assert.rejects(cache.batch([["pending:1", "正文"], ["draft:a", undefined], ["draft-files:a", undefined]]), /磁盘错误/);
  assert.deepEqual(await cache.list("pending:"), []);
  assert.equal(await cache.get("draft:a"), "正文");
  assert.deepEqual(await cache.get("draft-files:a"), ["附件"]);
});

test("SQLite 按实际 UTF-8 字节统计并清除可恢复缓存，保留最近消息、待发、草稿、设置和已读标志", async (t) => {
  const { cache } = await open(t);
  const keep = ["draft:a", "draft-files:a", "pending:a", "recent-topic:a", "pinned-topics", "inbox-read:i", "directory"];
  const remove = ["inbox-detail:i", "history-page:x", "submission-receipt:a"];
  await cache.batch([...keep, ...remove].map((key) => [key, "消息"]));
  assert.equal(await cache.historyBytes(), remove.length * Buffer.byteLength(JSON.stringify("消息")));
  await cache.clearHistory();
  assert.equal(await cache.historyBytes(), 0);
  for (const key of keep) assert.equal(await cache.get(key), "消息");
  for (const key of remove) assert.equal(await cache.get(key), undefined);
});
