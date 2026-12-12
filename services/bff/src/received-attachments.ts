import { isDeepStrictEqual } from "node:util";
import { isAttachmentMime, isAttachmentName, MAX_ATTACHMENTS, MAX_RECEIVED_ATTACHMENT_BYTES, type Attachment } from "@hermes-mobile/protocol";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { PoolClient } from "pg";
import { attachmentUpload, storeAttachment } from "./attachments.js";
import { matchesToken, readBearer } from "./auth.js";
import type { Store } from "./store.js";
import { ApiError, invalid, missing, record, string, uuid } from "./validation.js";

export function receivedAttachmentReferences(value: unknown): Attachment[] {
  if (!Array.isArray(value) || value.length > MAX_ATTACHMENTS) invalid(`每条消息最多可添加 ${MAX_ATTACHMENTS} 个附件。`);
  return value.map((raw) => {
    const item = record(raw, ["attachment_id", "name", "mime", "size"]);
    const attachment_id = uuid(item.attachment_id, "附件 ID");
    const name = string(item.name, "附件名称", 200).trim();
    const mime = string(item.mime, "附件类型", 127).toLowerCase();
    const size = item.size;
    if (!isAttachmentName(name) || !isAttachmentMime(mime) || typeof size !== "number" ||
      !Number.isSafeInteger(size) || size < 1 || size > MAX_RECEIVED_ATTACHMENT_BYTES) invalid("附件信息无效。");
    return { attachment_id, name, mime, size };
  });
}

export async function validateReceivedAttachments(db: PoolClient, attachments: Attachment[] | undefined, profileRef: string) {
  if (!attachments?.length) return;
  const { rows } = await db.query<{ id: string; metadata: Attachment }>(
    "SELECT id, metadata FROM received_attachments WHERE id = ANY($1::uuid[]) AND profile_ref = $2",
    [attachments.map((attachment) => attachment.attachment_id), profileRef],
  );
  for (const attachment of attachments) {
    const stored = rows.find(({ id }) => id === attachment.attachment_id);
    if (!stored) missing("附件");
    if (!isDeepStrictEqual(stored.metadata, attachment)) invalid("附件信息与已上传的文件不一致。");
  }
}

// null 表示请求了无效区间。仍查询元数据，避免通过 416 泄露不可见附件。
function parseRange(range: string) {
  const match = /^bytes=(\d*)-(\d*)$/u.exec(range);
  if (!match || (!match[1] && !match[2])) return null;
  const limit = MAX_RECEIVED_ATTACHMENT_BYTES;
  const start = match[1] ? Number(match[1]) : null;
  const end = match[2] ? Number(match[2]) : limit - 1;
  if (!Number.isSafeInteger(end)) return null;
  if (start === null) return end > 0 ? { start, length: Math.min(end, limit) } : null;
  if (!Number.isSafeInteger(start) || start >= limit || start > end) return null;
  return { start, length: Math.min(end + 1, limit) - start };
}

export function registerReceivedAttachments(api: FastifyInstance, store: Store, refs: Set<string>,
  config: { connectorToken: string; inboxDeliveryToken?: string }, authenticate: (request: FastifyRequest) => Promise<string>) {
  api.put("/internal/attachments/v1/:id", {
    bodyLimit: 4 * Math.ceil(MAX_RECEIVED_ATTACHMENT_BYTES / 3) + 16 * 1024,
    onRequest: async (request) => {
      const token = readBearer(request);
      if (!matchesToken(token, config.connectorToken) && !(config.inboxDeliveryToken && matchesToken(token, config.inboxDeliveryToken))) {
        throw new ApiError(401, "UNAUTHORIZED", "附件上传凭证无效。");
      }
    },
  }, async (request) => {
    const id = uuid(record(request.params).id, "附件 ID");
    const { profile_ref, ...upload } = record(request.body, ["profile_ref", "name", "mime", "size", "content_base64"]);
    const profile = string(profile_ref, "配置档案名称", 64);
    if (!refs.has(profile)) missing("配置档案");
    const file = attachmentUpload(upload, MAX_RECEIVED_ATTACHMENT_BYTES);
    const source = matchesToken(readBearer(request), config.connectorToken) ? "connector" : "delivery";
    const metadata = await store.transaction((db) => storeAttachment(db, id, profile, file, source));
    return { data: metadata, request_id: request.id, server_time: new Date().toISOString() };
  });

  // Fastify 自动生成的 HEAD 会按实际响应体重算长度，需要显式保留原文件大小。
  api.route({ method: ["HEAD", "GET"], url: "/mobile/v1/attachments/:id", exposeHeadRoute: false,
    onRequest: async (request) => { await authenticate(request); },
    async handler(request, reply) {
      const id = uuid(record(request.params).id, "附件 ID");
      const head = request.method === "HEAD";
      const range = head || request.headers["if-range"] || request.headers.range === undefined
        ? undefined : parseRange(request.headers.range);
      const args: unknown[] = [id, [...refs], JSON.stringify([{ attachment_id: id }])];
      let bytes = head || range === null ? "NULL::bytea" : "a.content";
      if (range) {
        // 一个查询同时检查可见性、读取大小和截取字节。PostgreSQL 的 bytea 从 1 开始计数。
        bytes = "substring(a.content FROM COALESCE($4::int, GREATEST(0, octet_length(a.content) - $5::int)) + 1 FOR $5::int)";
        args.push(range.start, range.length);
      }
      const { rows: [attachment] } = await store.query<{ metadata: Attachment; size: number; content: Buffer | null }>(`
        SELECT a.metadata, octet_length(a.content) AS size, ${bytes} AS content FROM received_attachments a
        WHERE a.id = $1 AND a.profile_ref = ANY($2) AND (
          EXISTS (SELECT 1 FROM inbox i WHERE i.profile_ref = a.profile_ref AND i.data->'attachments' @> $3::jsonb)
          OR EXISTS (SELECT 1 FROM messages m JOIN topics t ON t.id = m.topic_id
            WHERE t.profile_ref = a.profile_ref AND m.data->'attachments' @> $3::jsonb)
        )`, args);
      if (!attachment) missing("附件");
      const { metadata, size, content } = attachment;
      const filename = encodeURIComponent(metadata.name).replace(/['()*]/gu, (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`);
      reply.type(metadata.mime).header("X-Content-Type-Options", "nosniff")
        .header("Content-Disposition", `attachment; filename="attachment"; filename*=UTF-8''${filename}`)
        .header("Content-Security-Policy", "sandbox; default-src 'none'")
        .header("Accept-Ranges", "bytes");
      if (head) return reply.header("Content-Length", size).send();
      if (!content?.length || range === null) {
        return reply.code(416).header("Content-Range", `bytes */${size}`).send();
      }
      if (range) {
        const start = range.start ?? size - content.length;
        reply.code(206).header("Content-Range", `bytes ${start}-${start + content.length - 1}/${size}`);
      }
      return reply.header("Content-Length", content.length).send(content);
    },
  });
}
