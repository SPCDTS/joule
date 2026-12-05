import { ASSET_PREFIX, FILE_MAX_BYTES } from "../media/model";

const encoder = new TextEncoder();
const TEMP = ".tmp/";
const TEMP_ROOT = `${ASSET_PREFIX}/temporary-files/`;
const OUTPUT_LIFETIME = 7 * 86400_000;

export function fileKey(value: string): string {
  const key = value.startsWith("r2://") ? value.slice(5) : value;
  if (!key || key.split("/").some(part => !part || part === "." || part === "..") || /[\\\x00-\x1f]/.test(key)) throw new Error("invalid_request");
  return key;
}

export function persistentFileKey(value: string): string {
  const key = fileKey(value);
  if (key.startsWith(TEMP)) throw new Error("invalid_request");
  return key;
}

export function temporaryFileRef(suffix: string, now = Date.now()): string {
  return `r2://${TEMP}${now}/${suffix}`;
}

/** R2 按 key 排序。每轮只列最早一页，资源退役后也会被回收。 */
export async function cleanupTemporaryObjects(bucket: R2Bucket, now: number): Promise<void> {
  const cutoff = TEMP_ROOT + String(now - OUTPUT_LIFETIME) + "/";
  const page = await bucket.list({ prefix: TEMP_ROOT, limit: 1000 });
  const expired = page.objects.filter(object => object.key < cutoff);
  if (expired.length) await bucket.delete(expired.map(object => object.key));
}

/** 前缀由宿主工作区身份决定，模型只能指定其中的对象 key。 */
export class ObjectFiles {
  constructor(private bucket: R2Bucket, private scope: string) {}
  private objectKey(value: string): string {
    const key = fileKey(value);
    let full = `${ASSET_PREFIX}/object-files/${this.scope}/${key}`;
    if (key.startsWith(TEMP)) {
      const match = /^\.tmp\/(\d{13})\/(.+)$/s.exec(key);
      if (!match) throw new Error("invalid_request");
      full = `${ASSET_PREFIX}/temporary-files/${match[1]}/${this.scope}/${match[2]}`;
    }
    if (encoder.encode(full).length > 1024) throw new Error("invalid_request");
    return full;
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
  async delete(key: string): Promise<void> {
    await this.bucket.delete(this.objectKey(key));
  }
  async list(prefix = "", limit = 500): Promise<{ files: Array<{ key: string; bytes: number; uploadedAt: number }>; totalBytes: number; truncated: boolean }> {
    const sub = prefix ? fileKey(prefix.endsWith("/") ? prefix.slice(0, -1) : prefix) : "";
    if (sub.startsWith(TEMP)) throw new Error("invalid_request");
    const capped = Math.min(1000, Math.max(1, Math.trunc(limit)));
    const root = `${ASSET_PREFIX}/object-files/${this.scope}/`;
    const page = await this.bucket.list({ prefix: sub ? `${root}${sub}` : root, limit: capped });
    const files = page.objects.map(obj => ({ key: obj.key.slice(root.length), bytes: obj.size, uploadedAt: obj.uploaded.getTime() }))
      .sort((a, b) => a.key.localeCompare(b.key));
    return { files, totalBytes: files.reduce((sum, item) => sum + item.bytes, 0), truncated: page.truncated };
  }
  outputPrefix(prefix: string, now = Date.now()): string {
    if (!/^[a-zA-Z0-9_-]{0,64}$/.test(prefix)) throw new Error("invalid_request");
    return temporaryFileRef(`codemode/${crypto.randomUUID()}-${prefix}`, now);
  }
}
