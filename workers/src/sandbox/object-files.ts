import { ASSET_PREFIX, cleanFileName, FILE_MAX_BYTES } from "../media/model";
import { applyTextEdits, type FileEdit } from "./client";

const encoder = new TextEncoder(), decoder = new TextDecoder("utf-8", { ignoreBOM: true, fatal: false }), TEMP = ".tmp/", TEMP_ROOT = `${ASSET_PREFIX}/temporary-files/`, OUTPUT_LIFETIME = 7 * 86400_000;

export function fileKey(value: string): string {
  const key = value.startsWith("r2://") ? value.slice(5) : value;
  if (!key || key.split("/").some(p => !p || p === "." || p === "..") || /[\\\x00-\x1f]/.test(key)) throw new Error("invalid_request");
  return key;
}
export function persistentFileKey(value: string): string {
  const key = fileKey(value);
  if (key.startsWith(TEMP)) throw new Error("invalid_request");
  return key;
}
export const temporaryFileRef = (suffix: string, now = Date.now()): string => `r2://${TEMP}${now}/${suffix}`;
export function temporaryOutFileRef(rel: string, now = Date.now()): string {
  const leaf = cleanFileName(rel.split("/").at(-1) ?? rel);
  const safeLeaf = leaf === "." || leaf === ".." ? "attachment" : leaf;
  return temporaryFileRef(`out/${crypto.randomUUID()}/${safeLeaf}`, now);
}
export function temporaryTransferFileRef(filename?: string, now = Date.now()): string {
  const leaf = cleanFileName((filename ?? "").split("/").at(-1) ?? "");
  const safeLeaf = !leaf || leaf === "." || leaf === ".." ? "upload.bin" : leaf;
  return temporaryFileRef(`transfer/${crypto.randomUUID()}/${safeLeaf}`, now);
}
export function resolveObjectKey(scope: string, value: string): string {
  const key = fileKey(value);
  let full = `${ASSET_PREFIX}/object-files/${scope}/${key}`;
  if (key.startsWith(TEMP)) {
    const m = /^\.tmp\/(\d{13})\/(.+)$/s.exec(key);
    if (!m) throw new Error("invalid_request");
    full = `${ASSET_PREFIX}/temporary-files/${m[1]}/${scope}/${m[2]}`;
  }
  if (encoder.encode(full).length > 1024) throw new Error("invalid_request");
  return full;
}

export async function cleanupTemporaryObjects(bucket: R2Bucket, now: number): Promise<void> {
  const cutoff = TEMP_ROOT + String(now - OUTPUT_LIFETIME) + "/", page = await bucket.list({ prefix: TEMP_ROOT, limit: 1000 });
  const expired = page.objects.filter(o => o.key < cutoff);
  if (expired.length) await bucket.delete(expired.map(o => o.key));
}

export class ObjectFiles {
  constructor(private bucket: R2Bucket, private scope: string) {}
  private objectKey(value: string): string {
    return resolveObjectKey(this.scope, value);
  }
  async head(key: string): Promise<{ bytes: number; uploadedAt: number; contentType?: string } | null> {
    const object = await this.bucket.head(this.objectKey(key));
    if (!object) return null;
    const contentType = object.httpMetadata?.contentType;
    return { bytes: object.size, uploadedAt: object.uploaded.getTime(), ...(contentType ? { contentType } : {}) };
  }
  async read(key: string): Promise<Uint8Array> {
    const object = await this.bucket.get(this.objectKey(key));
    if (!object) throw new Error("not_found");
    if (object.size > FILE_MAX_BYTES) throw new Error("too_large");
    return new Uint8Array(await object.arrayBuffer());
  }
  async write(key: string, content: string | Uint8Array): Promise<{ bytes: number }> {
    const data = typeof content === "string" ? encoder.encode(content) : content;
    if (data.byteLength > FILE_MAX_BYTES) throw new Error("too_large");
    await this.bucket.put(this.objectKey(key), data);
    return { bytes: data.byteLength };
  }
  async edit(key: string, edits: FileEdit[]): Promise<{ replaced: number; bytes: number }> {
    const target = persistentFileKey(key);
    const original = await this.read(target);
    if (original.includes(0)) throw new Error("binary_file");
    const edited = applyTextEdits(decoder.decode(original), edits);
    const data = encoder.encode(edited.content);
    if (data.byteLength > FILE_MAX_BYTES) throw new Error("too_large");
    await this.bucket.put(this.objectKey(target), data);
    return { replaced: edited.replaced, bytes: data.byteLength };
  }
  async delete(key: string): Promise<void> { await this.bucket.delete(this.objectKey(key)); }
  async deleteAll(): Promise<{ deleted: number }> {
    const prefix = `${ASSET_PREFIX}/object-files/${this.scope}/`;
    let deleted = 0, cursor: string | undefined;
    for (let i = 0; i < 100; i++) {
      const page = await this.bucket.list({ prefix, limit: 500, ...(cursor ? { cursor } : {}) });
      if (page.objects.length) {
        await this.bucket.delete(page.objects.map(o => o.key));
        deleted += page.objects.length;
      }
      if (!page.truncated || !page.cursor) break;
      cursor = page.cursor;
    }
    return { deleted };
  }
  async list(prefix = "", limit = 500): Promise<{ files: Array<{ key: string; bytes: number; uploadedAt: number }>; totalBytes: number; truncated: boolean }> {
    if (/[\\\x00-\x1f]/.test(prefix)) throw new Error("invalid_request");
    const stripped = prefix.startsWith("r2://") ? prefix.slice(5) : prefix;
    const normalized = stripped === "/" || stripped === "." || stripped === "./" ? "" : stripped;
    const trailing = normalized.endsWith("/");
    const sub = normalized ? fileKey(trailing ? normalized.slice(0, -1) : normalized) + (trailing ? "/" : "") : "";
    if (sub === ".tmp" || sub.startsWith(TEMP)) throw new Error("invalid_request");
    const root = `${ASSET_PREFIX}/object-files/${this.scope}/`;
    if (encoder.encode(`${root}${sub}`).length > 1024) throw new Error("invalid_request");
    const capped = Number.isFinite(limit) ? Math.min(1000, Math.max(1, Math.trunc(limit))) : 500;
    const page = await this.bucket.list({ prefix: `${root}${sub}`, limit: capped });
    const files = page.objects.map(o => ({ key: o.key.slice(root.length), bytes: o.size, uploadedAt: o.uploaded.getTime() })).sort((a, b) => a.key.localeCompare(b.key));
    return { files, totalBytes: files.reduce((s, i) => s + i.bytes, 0), truncated: page.truncated };
  }
  outputPrefix(prefix: string, now = Date.now()): string {
    if (!/^[a-zA-Z0-9_-]{0,64}$/.test(prefix)) throw new Error("invalid_request");
    return temporaryFileRef(`codemode/${crypto.randomUUID()}-${prefix}`, now);
  }
}
