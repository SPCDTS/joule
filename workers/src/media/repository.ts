import { SANDBOX_FAILURES } from "../sandbox/client";
import { sha256Hex } from "../shared/hash";
import { BodyLimitError, readBoundedBytes } from "../shared/http-body";
import { ASSET_PREFIX, FILE_MAX_BYTES, cleanFileName, imageMime, parseAssetRef, safeMime, validScope, type AssetKind, type AssetRef } from "./model";
export type { AssetRef } from "./model";

type MediaStage = "authorize" | "repository" | "recall" | "send" | "lookup" | "metadata" | "get_msg" | "resolve_url" | "get_file" | "get_image" | "get_record" | "download" | "store" | "asset_get" | "object_write" | "workspace_write" | "export" | "deliver" | "audit";
const codes = new Set([
  ...SANDBOX_FAILURES,
  "agent_file_access_denied", "agent_credentials_forbidden", "media_access_denied", "media_not_found", "media_scope_denied", "media_message_mismatch", "media_reference_missing",
  "media_url_missing", "media_url_unavailable", "media_url_denied", "media_dns_failed", "media_redirect_denied", "media_download_failed", "message_recalled", "invalid_media",
  "invalid_scope", "invalid_asset", "invalid_message_id", "invalid_media_reference", "napcat_image_content_missing", "invalid_image_content", "napcat_file_content_missing",
  "invalid_file_content", "asset_not_found", "asset_scope_denied", "asset_corrupt", "unsupported_image", "attachment_path_ambiguous", "channel_down", "onebot_failed", "onebot_timeout", "onebot_disconnected",
]);
type MediaErrorDetail = { code: string; errorType: string; status?: number; retcode?: number };
export function mediaErrorDetail(error: unknown): MediaErrorDetail {
  try {
    if (!(error instanceof Error)) return { code: "media_unknown_error", errorType: "unknown" };
    const errorType = ["Error", "TypeError", "SyntaxError", "RangeError", "AbortError", "TimeoutError", "MediaDownloadError"].includes(error.name) ? error.name : "Error";
    const code = codes.has(error.message) ? error.message : /^onebot_failed:/.test(error.message) ? "onebot_failed" : /^onebot_timeout:/.test(error.message) ? "onebot_timeout" : /^onebot_disconnected:/.test(error.message) ? "onebot_disconnected" : errorType === "TimeoutError" ? "media_timeout" : errorType === "AbortError" ? "media_aborted" : errorType === "SyntaxError" ? "media_invalid_json" : errorType === "TypeError" ? "media_type_error" : "media_unexpected_error";
    const status = code === "media_download_failed" ? (error as Error & { status?: unknown }).status : undefined;
    const match = /^onebot_failed:retcode=(-?\d{1,10})$/.exec(error.message), retcode = match ? Number(match[1]) : undefined;
    return { code, errorType, ...(retcode !== undefined && Math.abs(retcode) <= 2_147_483_647 ? { retcode } : {}), ...(typeof status === "number" && Number.isInteger(status) && status >= 100 && status <= 599 ? { status } : {}) };
  } catch { return { code: "media_unknown_error", errorType: "unknown" }; }
}
export type MediaDiagnostic = { event: "media_stage"; traceId: string; scope: string; message_id?: string; ordinal?: number; stage: MediaStage; state: "start" | "success" | "failure"; ms: number; code?: string; errorType?: string; status?: number; retcode?: number };
export type MediaLog = (event: MediaDiagnostic) => void;
type TraceState = { traceId: string; scope: string; message_id?: string; failedStage?: MediaStage; failedOrdinal?: number };
export class MediaTrace {
  private readonly shared: TraceState; private readonly ordinal?: number;
  constructor(input: { messageId?: string; ordinal?: number } = {}, private readonly log: MediaLog = e => { if (e.state === "failure") console.warn(e); else console.info(e); }, shared?: TraceState) {
    this.shared = shared ?? { traceId: crypto.randomUUID(), scope: "unknown", ...(input.messageId === undefined ? {} : { message_id: /^-?\d{1,20}$/.test(input.messageId) ? input.messageId : "redacted" }) };
    this.ordinal = Number.isInteger(input.ordinal) && input.ordinal! >= 1 && input.ordinal! <= 100 ? input.ordinal : undefined;
  }
  get id() { return this.shared.traceId; }
  setScope(scope: string) { this.shared.scope = /^(owner|(?:private|group):[1-9]\d{0,15})$/.test(scope) ? scope : "redacted"; }
  forOrdinal(ordinal: number) { return new MediaTrace({ ordinal }, this.log, this.shared); }
  summary() { const { traceId, scope, message_id, failedStage } = this.shared, ordinal = this.ordinal ?? this.shared.failedOrdinal; return { traceId, scope, ...(message_id === undefined ? {} : { message_id }), ...(ordinal === undefined ? {} : { ordinal }), ...(failedStage ? { failedStage } : {}) }; }
  private emit(stage: MediaStage, state: MediaDiagnostic["state"], started: number, error?: MediaErrorDetail) {
    const { failedStage: _, ...identity } = this.summary();
    try { this.log({ event: "media_stage", ...identity, stage, state, ms: Math.min(86_400_000, Math.max(0, Date.now() - started)), ...error }); } catch {}
  }
  async run<T>(stage: MediaStage, work: () => Promise<T>): Promise<T> {
    const started = Date.now(); this.emit(stage, "start", started);
    try { const r = await work(); this.emit(stage, "success", started); return r; }
    catch (e) { if (stage !== "audit" && this.shared.failedStage === undefined) { this.shared.failedStage = stage; this.shared.failedOrdinal = this.ordinal; } this.emit(stage, "failure", started, mediaErrorDetail(e)); throw e; }
  }
}
export const mediaStage = <T>(trace: MediaTrace | undefined, stage: MediaStage, work: () => Promise<T>) => trace ? trace.run(stage, work) : work();

export class MediaDownloadError extends Error { constructor(readonly status: number, readonly hostname: string) { super("media_download_failed"); this.name = "MediaDownloadError"; } }
export type DownloadDeps = { trace?: MediaTrace; fetch?: typeof fetch; signal?: AbortSignal; resolve?: (hostname: string) => Promise<string[]> };
export function publicAddress(raw: string): boolean {
  const address = raw.toLowerCase().replace(/^\[|\]$/g, "");
  if (address.includes(":")) return /^[0-9a-f:]+$/.test(address) && /^[23][0-9a-f]{3}:/.test(address) && !address.startsWith("2001:db8:") && !address.startsWith("2001:0:") && !address.startsWith("2002:");
  if (!/^\d+\.\d+\.\d+\.\d+$/.test(address)) return false;
  const [a = -1, b = -1, c = -1, d = -1] = address.split(".").map(Number);
  return ![a, b, c, d].some(p => p < 0 || p > 255) && !(a === 0 || a === 10 || a === 127 || a >= 224 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && (b === 168 || b === 0 || (b === 0 && c === 2))) || (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) || (a === 203 && b === 0 && c === 113));
}
async function dns(hostname: string, signal: AbortSignal): Promise<string[]> {
  return (await Promise.all(["A", "AAAA"].map(async type => {
    const response = await fetch(`https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(hostname)}&type=${type}`, { headers: { Accept: "application/dns-json" }, signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]), redirect: "manual" });
    if (!response.ok) throw new Error("media_dns_failed");
    const body: unknown = await response.json();
    if (!body || typeof body !== "object" || !("Answer" in body) || !Array.isArray(body.Answer)) return [];
    return body.Answer.flatMap((e: unknown) => e && typeof e === "object" && "type" in e && "data" in e && (e.type === 1 || e.type === 28) && typeof e.data === "string" ? [e.data] : []);
  }))).flat();
}
async function checkedUrl(raw: string, resolve: NonNullable<DownloadDeps["resolve"]>): Promise<URL> {
  let url: URL; try { url = new URL(raw); } catch { throw new Error("media_url_denied"); }
  if (!["https:", "http:"].includes(url.protocol) || url.username || url.password || (url.port && !["80", "443"].includes(url.port))) throw new Error("media_url_denied");
  const host = url.hostname.toLowerCase();
  if (host === "localhost" || (!host.includes(".") && !host.includes(":")) || /\.(localhost|local|internal|lan|home|test|invalid)$/.test(host)) throw new Error("media_url_denied");
  const addresses = (/^[\d.]+$/.test(host) || host.includes(":")) ? [host] : await resolve(host);
  if (!addresses.length || addresses.some(a => !publicAddress(a))) throw new Error("media_url_denied");
  return url;
}
export function downloadMedia(raw: string, deps: DownloadDeps = {}): Promise<{ bytes: Uint8Array; mime: string; url: string }> {
  return mediaStage(deps.trace, "download", async () => {
    const deadline = AbortSignal.timeout(20_000), signal = deps.signal ? AbortSignal.any([deps.signal, deadline]) : deadline;
    const request = deps.fetch ?? fetch, resolve = deps.resolve ?? ((host: string) => dns(host, signal));
    let next = raw;
    for (let redirects = 0; redirects <= 3; redirects++) {
      signal.throwIfAborted(); const url = await checkedUrl(next, resolve); signal.throwIfAborted();
      const response = await request(url, { redirect: "manual", signal, headers: { Accept: "*/*" } });
      if ([301, 302, 303, 307, 308].includes(response.status)) {
        await response.body?.cancel(); const loc = response.headers.get("Location");
        if (!loc || redirects === 3) throw new Error("media_redirect_denied");
        next = new URL(loc, url).href; continue;
      }
      if (!response.ok || !response.body) { await response.body?.cancel(); throw new MediaDownloadError(response.status, url.hostname); }
      const mime = safeMime(response.headers.get("Content-Type") ?? undefined);
      let bytes: Uint8Array;
      try { bytes = await readBoundedBytes(response, { maxBytes: FILE_MAX_BYTES }); } catch (e) { if (e instanceof BodyLimitError && e.kind === "too_large") throw new Error("too_large"); throw e; }
      return { bytes, mime, url: url.href };
    }
    throw new Error("media_redirect_denied");
  });
}

export async function scopePrefix(scope: string): Promise<string> { return `${ASSET_PREFIX}/scopes/${sha256Hex(validScope(scope))}`; }
export class MediaRepository {
  readonly scope: string; private readonly bucket: R2Bucket;
  constructor(options: { bucket: R2Bucket; scope: string }) { this.bucket = options.bucket; this.scope = validScope(options.scope); }
  private async key(id: string) { if (!/^[a-f0-9]{64}$/.test(id)) throw new Error("invalid_asset"); return `${await scopePrefix(this.scope)}/assets/${id}`; }
  async put(input: { bytes: Uint8Array; name: string; mime?: string; kind?: AssetKind }): Promise<AssetRef> {
    if (input.bytes.byteLength > FILE_MAX_BYTES) throw new Error("too_large");
    const image = imageMime(input.bytes), kind = input.kind ?? (image ? "image" : "file");
    if (kind === "image" && !image) throw new Error("unsupported_image");
    const ref = { scope: this.scope, sha256: sha256Hex(input.bytes), bytes: input.bytes.byteLength, name: cleanFileName(input.name), mime: image ?? safeMime(input.mime), kind };
    const asset: AssetRef = { ...ref, id: sha256Hex(JSON.stringify(ref)) };
    await this.bucket.put(await this.key(asset.id), input.bytes, { httpMetadata: { contentType: asset.mime }, customMetadata: { ref: JSON.stringify(asset) } });
    return asset;
  }
  async get(id: string): Promise<{ ref: AssetRef; bytes: Uint8Array }> {
    const object = await this.bucket.get(await this.key(id));
    if (!object || !object.customMetadata?.ref) throw new Error("asset_not_found");
    const ref = parseAssetRef(JSON.parse(object.customMetadata.ref));
    if (ref.scope !== this.scope || ref.id !== id) throw new Error("asset_scope_denied");
    const bytes = new Uint8Array(await object.arrayBuffer());
    if (bytes.byteLength !== ref.bytes || sha256Hex(bytes) !== ref.sha256) throw new Error("asset_corrupt");
    return { ref, bytes };
  }
  async importRemote(input: { url?: string; name?: string; kind: AssetKind }, deps?: DownloadDeps): Promise<AssetRef> {
    if (!input.url) throw new Error("media_url_missing");
    const remote = await downloadMedia(input.url, deps);
    return mediaStage(deps?.trace, "store", () => this.put({ bytes: remote.bytes, name: input.name ?? input.kind, mime: remote.mime, kind: input.kind }));
  }
  async issueToken(id: string, ttlSeconds = 300): Promise<string> {
    const { ref } = await this.get(id), token = [...crypto.getRandomValues(new Uint8Array(32))].map(b => b.toString(16).padStart(2, "0")).join("");
    const expires = Date.now() + Math.max(1, Math.min(600, Math.trunc(ttlSeconds))) * 1000;
    await this.bucket.put(`${ASSET_PREFIX}/tickets/${sha256Hex(token)}`, JSON.stringify({ ref, expires }), { customMetadata: { expires: String(expires) } });
    return token;
  }
  async issueUrl(id: string, origin: string, ttlSeconds = 300): Promise<string> {
    const url = new URL("/media/object", origin); if (url.protocol !== "https:") throw new Error("invalid_media_origin");
    url.searchParams.set("token", await this.issueToken(id, ttlSeconds)); return url.href;
  }
}
export async function readMediaToken(bucket: R2Bucket, token: string): Promise<{ ref: AssetRef; bytes: Uint8Array }> {
  if (!/^[a-f0-9]{64}$/.test(token)) throw new Error("invalid_media_token");
  const object = await bucket.get(`${ASSET_PREFIX}/tickets/${sha256Hex(token)}`);
  if (!object) throw new Error("invalid_media_token");
  const value: unknown = await object.json();
  if (!value || typeof value !== "object" || !("expires" in value) || typeof value.expires !== "number" || value.expires <= Date.now() || !("ref" in value)) throw new Error("media_token_expired");
  const ref = parseAssetRef(value.ref); return new MediaRepository({ bucket, scope: ref.scope }).get(ref.id);
}
export async function gcMediaTickets(bucket: R2Bucket, options: { limit?: number; cursor?: string; dryRun?: boolean } = {}): Promise<{ scanned: number; deleted: number; cursor?: string }> {
  const listing = await bucket.list({ prefix: `${ASSET_PREFIX}/tickets/`, limit: Math.max(1, Math.min(1000, options.limit ?? 100)), cursor: options.cursor, include: ["customMetadata"] });
  const expired = listing.objects.filter(o => Number(o.customMetadata?.expires) <= Date.now()).map(o => o.key);
  if (!options.dryRun && expired.length) await bucket.delete(expired);
  return { scanned: listing.objects.length, deleted: options.dryRun ? 0 : expired.length, ...(listing.truncated && listing.cursor ? { cursor: listing.cursor } : {}) };
}
