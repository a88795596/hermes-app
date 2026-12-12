// 转换、首次写入和重放共用 jsonb 规范化规则，忽略对象键顺序，保留数组顺序。
export function messageDigest(source: "payload" | "$3::jsonb") {
  return `jsonb_build_object('message_sha256', encode(sha256(convert_to((${source})::text, 'UTF8')), 'hex'))`;
}
