import type { AttachmentUpload } from "@hermes-mobile/protocol";
import type { Cache } from "../db/cache";
import type { Pending } from "./outbox";

interface Draft {
  topic_id: string;
  profile_id?: string;
  text: string;
  fileKey?: string;
  updated_at: number;
}

const key = (id: string) => `draft:${id}`;
const fileKey = (id: string) => `draft-files:${id}`;

// Keep the file snapshot in a separate durable SQLite row. Typing only writes
// the text and the reference, and reopening the app need not decode every file.
export class Drafts {
  items: Record<string, Draft> = {};
  files: Record<string, AttachmentUpload[]> = {};
  private dirty = new Set<string>();
  private changedFiles = new Set<string>();
  private timer?: ReturnType<typeof setTimeout>;
  private tail = Promise.resolve();

  constructor(private cache: Cache, private notify: () => void, private report: (reason?: unknown) => void) {}

  async restore() {
    for (const row of await this.cache.list<Draft>("draft:")) this.items[row.topic_id] = row;
  }

  async loadFiles(id: string) {
    const draft = this.items[id];
    if (!draft?.fileKey || this.files[id]) return;
    const files = await this.cache.get<AttachmentUpload[]>(draft.fileKey);
    if (this.items[id] !== draft || this.files[id]) return;
    if (!files?.length) throw new Error("无法恢复草稿附件。");
    this.files[id] = files;
    this.notify();
  }

  change(id: string, update: { text?: string; files?: AttachmentUpload[] }, profileId?: string) {
    const old = this.items[id];
    const text = update.text ?? old?.text ?? "";
    const reference = update.files ? (update.files.length ? fileKey(id) : undefined) : old?.fileKey;
    if (update.files) {
      this.files[id] = update.files;
      this.changedFiles.add(id);
    }
    if (!text && !reference) delete this.items[id];
    else this.items[id] = { topic_id: id, text, profile_id: profileId ?? old?.profile_id, fileKey: reference, updated_at: Date.now() };
    this.dirty.add(id);
    this.notify();
    clearTimeout(this.timer);
    if (update.files || !text) void this.flush().catch(this.report);
    else this.timer = setTimeout(() => void this.flush().catch(this.report), 250);
  }

  private write(task: () => Promise<void>) {
    const next = this.tail.then(task);
    this.tail = next.catch(() => {});
    return next;
  }

  flush() {
    clearTimeout(this.timer);
    if (!this.dirty.size) return this.tail;
    const dirty = [...this.dirty];
    const files = [...this.changedFiles];
    this.dirty.clear();
    this.changedFiles.clear();
    return this.write(async () => {
      const entries: [string, unknown][] = dirty.map((id) => [key(id), this.items[id]]);
      for (const id of files) entries.push([fileKey(id), this.files[id]?.length ? this.files[id] : undefined]);
      try { await this.cache.batch(entries); this.report(); }
      catch (failure) {
        dirty.forEach((id) => this.dirty.add(id));
        files.forEach((id) => this.changedFiles.add(id));
        throw failure;
      }
    });
  }

  async enqueue(item: Pending) {
    const id = item.topic_id;
    const saved = this.items[id];
    // Capture the exact draft at send time. Edits made during a slow write
    // are queued after this transition and cannot be erased by its completion.
    await this.write(async () => {
      if (!saved || this.items[id] !== saved) {
        await this.cache.set(`pending:${item.submission_id}`, item);
        return;
      }
      await this.cache.batch([[`pending:${item.submission_id}`, item], [key(id), undefined], [fileKey(id), undefined]]);
      if (this.items[id] !== saved) {
        // An edit can reuse the same files while the transaction is in flight.
        // Its text-only flush must restore the file row removed by this transaction.
        if (this.items[id]?.fileKey && this.files[id]?.length) {
          this.dirty.add(id);
          this.changedFiles.add(id);
          void this.flush().catch(this.report);
        }
        return;
      }
      this.dirty.delete(id);
      this.changedFiles.delete(id);
      delete this.items[id];
      delete this.files[id];
      this.notify();
    });
  }

  async editPending(item: Pending) {
    if (!item.error) throw new Error("仅可修改已明确拒绝的消息。");
    const id = item.topic_id;
    const draft: Draft = { topic_id: id, profile_id: item.profile_id, text: item.text,
      fileKey: item.attachments?.length ? fileKey(id) : undefined, updated_at: Date.now() };
    const previous = this.items[id];
    await this.write(async () => {
      const pendingKey = `pending:${item.submission_id}`;
      const original = await this.cache.get<Pending>(pendingKey);
      if (!original?.error || original.topic_id !== id || original.submission_id !== item.submission_id) {
        throw new Error("待发送消息已变更。");
      }
      if (this.items[id] !== previous) throw new Error("草稿已变更，请重试。");
      await this.cache.batch([[key(id), draft], [fileKey(id), item.attachments], [pendingKey, undefined]]);
      this.dirty.delete(id);
      this.changedFiles.delete(id);
      this.items[id] = draft;
      this.files[id] = item.attachments ?? [];
      this.notify();
    });
  }
}
